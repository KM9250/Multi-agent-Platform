import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { readContextManifest } from "../server/generation/context-manifest.ts";
import { RETRIEVAL_INSTRUCTION } from "../server/generation/context-plan.ts";
import { boundTextInputTokens } from "../server/generation/input-bound.ts";
import { requestIndexUpdate, shutdownIndexWorkers } from "../server/search/index.ts";
import { GenerationCoordinator } from "../server/generation/coordinator.ts";
import { GeminiProvider, type ProviderAdapter } from "../server/generation/provider.ts";
import { AnthropicProvider, OpenAIProvider } from "../server/generation/text-providers.ts";
import type { CoordinatorOptions, Pricing } from "../server/generation/types.ts";
import { appFixture } from "./app-data-fixture.ts";

const hydrogen = "gemini-4-hydrogen";
const flash = "gemini-3.1-flash-lite";
const luna = "gpt-6-luna";
const terra = "gpt-6.1-terra";
const haiku = "claude-haiku-5-5";
const models = {
  [hydrogen]: "google", [flash]: "google", [luna]: "openai", [terra]: "openai", [haiku]: "anthropic",
} as const;
type Model = keyof typeof models;
type Post = { provider: string; model: string; url: string; payload: any };
type WorkerFailure = "401" | "429" | "503" | "socket-close" | "incomplete" | "partial-usage" | "invalid-usage" | "version-mismatch" | "unverified-revision";
const clockStart = Date.parse("2026-12-04T12:00:00Z");

function makeTransport(posts: Post[], failure?: WorkerFailure): typeof fetch {
  return async (url, init) => {
    const endpoint = new URL(String(url));
    const payload = JSON.parse(String(init?.body));
    const googlePath = /^\/v1beta\/models\/([^/]+):generateContent$/.exec(endpoint.pathname);
    const google = endpoint.origin === "https://generativelanguage.googleapis.com" && googlePath;
    const openai = endpoint.href === "https://api.openai.com/v1/responses";
    const anthropic = endpoint.href === "https://api.anthropic.com/v1/messages";
    assert.ok(google || openai || anthropic, "unexpected mock destination");
    assert.equal(init?.method, "POST");
    const model = google ? google[1] : payload.model;
    posts.push({ provider: google ? "google" : openai ? "openai" : "anthropic", url: endpoint.href, model, payload });
    const id = String(posts.length);
    const text = model === hydrogen ? "Fixture public answer" : `Private worker receipt ${id}`;
    if (google) return Response.json({
      modelVersion: failure === "version-mismatch" && model === flash ? hydrogen :
        failure === "unverified-revision" ? model + "-999" : model, responseId: "google-" + id,
      candidates: [{ finishReason: "STOP", content: { parts: [{ text }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    });
    if (anthropic) return Response.json({
      type: "message", role: "assistant", model, id: "msg_" + id, stop_reason: "end_turn",
      content: [{ type: "text", text }],
      usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, service_tier: "standard" },
    });
    if (failure === "socket-close") throw new TypeError("mock connection closed");
    if (failure && ["401", "429", "503"].includes(failure))
      return new Response("mock service error", { status: Number(failure) });
    return Response.json({
      object: "response", id: "resp_" + id, model: failure === "version-mismatch" ? terra : model,
      status: failure === "incomplete" ? "incomplete" : "completed", service_tier: "default",
      ...(failure === "incomplete" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
      output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text }] }],
      usage: {
        input_tokens: 10, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        ...(failure !== "partial-usage" ? { output_tokens: 5 } : {}),
        output_tokens_details: { reasoning_tokens: failure === "invalid-usage" ? 6 : 2 }, total_tokens: 15,
      },
    });
  };
}

function fixture(t: TestContext, workers: Model[], failure?: WorkerFailure) {
  const f = appFixture();
  t.after(() => f.dispose());
  const posts: Post[] = [];
  const fetch = makeTransport(posts, failure);
  const apiKey = "unit-test-fixture";
  const google = new GeminiProvider({ apiKey, allowedModels: [hydrogen, flash], fetch });
  const providers = new Map<string, ProviderAdapter>([
    ["google", google],
    ["openai", new OpenAIProvider({ apiKey, allowedModels: [luna, terra], fetch })],
    ["anthropic", new AnthropicProvider({ apiKey, allowedModels: [haiku], fetch })],
  ]);
  const room = f.repository.createRoom(f.actor, { title: "Provider routing fixture", summaryMode: "off", contextMode: "none" });
  const persona = f.repository.createPersona(f.actor, room.id, {
    name: "Supervisor", model: hydrogen, provider: "google",
    subAgentPolicy: { mode: "fixed_serial" }, subAgents: workers.map((model, i) => ({
      id: "worker-" + i, name: "Worker " + i, systemInstruction: "Inspect the fixture.",
      isEnabled: true, provider: models[model], model, maxCallsPerTurn: 1, maxOutputTokens: 512,
      ...(models[model] === "google" ? {} : { effort: "low" }),
    })),
  });
  const input = {
    requestId: randomUUID(), expectedRoomRevision: room.revision,
    recipient: { type: "agent" as const, agentIds: [persona.id] }, content: "Source text for the fixture.",
  };
  const prices: Record<string, Pricing> = JSON.parse(readFileSync(
    new URL("../docs/multi-provider-pricing-2026-12-04.json", import.meta.url), "utf8"));
  const options: CoordinatorOptions = { provider: google, providers, defaultModel: hydrogen,
    pricingByModel: prices, now: () => clockStart };
  function coordinator(overrides?: Partial<CoordinatorOptions>) {
    return new GenerationCoordinator(f.app, f.repository, f.policy, { ...options, ...overrides });
  }
  const rows = () => f.app.db.prepare(`SELECT c.*, r.message_id, s.channel, s.visibility, s.content
    FROM app_provider_calls c LEFT JOIN app_generation_receipts r USING(workspace_id,room_id,run_id,call_id)
    LEFT JOIN message_segments s ON s.workspace_id=r.workspace_id AND s.room_id=r.room_id
      AND s.message_id=r.message_id AND s.revision=r.revision ORDER BY c.ordinal`).all();
  function diagnose() {
    t.diagnostic(JSON.stringify({ mockPosts: posts.map(p => p.model), ledger: rows().map(r =>
      ({ provider: r.provider, model: r.model, state: r.state, usage: r.usage_state, actualMicros: r.actual_cost_micros })) }));
  }
  return { ...f, room, persona, input, posts, prices, providers, coordinator, rows, diagnose };
}

for (const workers of [[luna], [terra], [haiku], [flash], [luna, haiku]] as Model[][]) {
  test(`physical wire, ledger and source manifests: ${workers.join(", ")} then Hydrogen`, async t => {
    const f = fixture(t, workers);
    const generation = f.coordinator();
    const run = generation.accept(f.actor, f.room.id, f.input);
    await generation.execute(run.runId);
    const receipt = generation.get(f.actor, f.room.id, run.runId);
    assert.equal(receipt.status, "COMPLETED", JSON.stringify(receipt));
    const rows = f.rows();
    const expected = [...workers, hydrogen];
    assert.deepEqual(f.posts.map(p => p.model), expected);
    assert.equal(rows.length, expected.length);
    for (const [i, model] of expected.entries()) {
      const row = rows[i], post = f.posts[i];
      const worker = i < workers.length;
      const provider = models[model];
      assert.equal(post.provider, provider);
      assert.equal(row.provider, provider);
      assert.equal(row.model, model);
      assert.equal(row.purpose, worker ? "subagent" : "answer");
      assert.equal(row.worker_id, worker ? "worker-" + i : null);
      assert.equal(row.state, "COMPLETED");
      const usage = JSON.parse(String(row.usage_json));
      assert.equal(usage.completeness, "COMPLETE");
      assert.equal(usage.modelProvenance.requestedModel, model);
      assert.equal(usage.modelProvenance.modelVersion, model);
      assert.ok(usage.modelProvenance.responseId);
      assert.deepEqual(usage.pricingSnapshot, f.prices[model]);
      assert.equal(row.pricing_version, f.prices[model].version);
      // The wire fixture reports 10 input + 5 output; the two reasoning tokens are already included.
      assert.equal(row.actual_cost_micros, Math.ceil(
        (10 * f.prices[model].inputMicrosPerMillion + 5 * f.prices[model].outputMicrosPerMillion) / 1_000_000));
      assert.ok(Number(row.reserved_cost_micros) >= Number(row.actual_cost_micros));
      const manifest = readContextManifest(String(row.manifest_json));
      assert.equal(manifest.provider, row.provider);
      assert.equal(manifest.model, row.model);
      assert.equal(manifest.audience, worker ? "private" : "room");
      if (provider === "google") {
        const level = worker ? "minimal" : "high";
        assert.equal(manifest.thinkingLevel, level);
        assert.deepEqual(post.payload.generationConfig.thinkingConfig, { thinkingLevel: level.toUpperCase() });
      } else {
        assert.equal(manifest.effort, "low");
        const { effort: _effort, ...missingSetting } = manifest;
        assert.throws(() => readContextManifest(missingSetting), { code: "CONTEXT_MANIFEST_INVALID" });
        assert.equal(provider === "openai" ? post.payload.reasoning.effort : post.payload.output_config.effort, "low");
      }
      assert.deepEqual(manifest.messages.map((ref: {id: string}) => ref.id),
        worker && i === 1 ? [run.inputMessageId, rows[0].message_id] : [run.inputMessageId]);
      assert.equal(row.channel, worker ? "debug_thoughts" : "public_message");
      assert.equal(row.visibility, worker ? "developer_only" : "public");
      assert.equal(row.content, worker ? "Private worker receipt " + (i + 1) : "Fixture public answer");
      assert.equal(JSON.stringify(post.payload).includes("Private worker receipt"), worker && i === 1);
    }
    const history = f.repository.listMessages(f.actor, f.room.id);
    assert.ok(!JSON.stringify([history, receipt]).includes("Private worker receipt"));
    assert.deepEqual(receipt.usage.map((entry: {purpose: string}) => entry.purpose), ["answer"]);
    await generation.execute(run.runId);
    assert.equal(f.posts.length, expected.length);
    f.diagnose();
  });
}

for (const [failure, state, usage] of [
  ["401", "REJECTED", "UNKNOWN"], ["429", "REJECTED", "UNKNOWN"],
  ["503", "OUTCOME_UNKNOWN", "UNKNOWN"], ["socket-close", "OUTCOME_UNKNOWN", "UNKNOWN"],
  ["incomplete", "INVALID", "COMPLETE"], ["version-mismatch", "INVALID", "PARTIAL"],
  ["partial-usage", "INVALID", "PARTIAL"], ["invalid-usage", "INVALID", "PARTIAL"],
] as const) {
  test(`worker ${failure} persists ${state}/${usage} after one mock POST`, async t => {
    const f = fixture(t, [luna], failure);
    const generation = f.coordinator();
    const run = generation.accept(f.actor, f.room.id, f.input);
    await generation.execute(run.runId);
    generation.recoverInterrupted();
    assert.equal(generation.accept(f.actor, f.room.id, f.input).newlyAccepted, false);
    await generation.execute(run.runId);
    assert.deepEqual(f.posts.map(p => p.model), [luna]);
    const [row] = f.rows();
    assert.equal(row.state, state);
    assert.equal(row.provider, "openai");
    assert.equal(row.model, luna);
    assert.equal(row.usage_state, usage);
    assert.ok(Number(row.reserved_cost_micros) > 0);
    if (usage !== "COMPLETE") assert.equal(row.actual_cost_micros, null);
    assert.equal(row.message_id, null);
    if (failure === "version-mismatch")
      assert.equal(JSON.parse(String(row.usage_json)).modelProvenance.modelVersion, terra);
    assert.equal(generation.get(f.actor, f.room.id, run.runId).results.length, 0);
    f.diagnose();
  });
}

for (const mode of ["single-host", "provider-disabled", "model-disabled", "missing-price", "currency-mismatch", "worker-acl"] as const) {
  test(`configuration ${mode} blocks the fixed chain before its first reservation`, async t => {
    const f = fixture(t, [flash, luna]);
    const overrides: Partial<CoordinatorOptions> = {};
    if (mode === "single-host") overrides.providers = undefined;
    if (mode === "provider-disabled") f.providers.delete("openai");
    if (mode === "model-disabled") f.providers.set("openai", new OpenAIProvider({
      apiKey: "unit-test-fixture", allowedModels: [terra], fetch: makeTransport(f.posts),
    }));
    if (mode === "missing-price") delete f.prices[luna];
    if (mode === "currency-mismatch") f.prices[luna] = { ...f.prices[luna], currency: "JPY" };
    if (mode === "worker-acl") {
      f.policy.revoke(f.actor.actorId, f.actor.workspaceId, "SEND_TO_PROVIDER");
      f.policy.grant(f.actor.actorId, f.actor.workspaceId, "SEND_TO_PROVIDER", { provider: "google" });
    }
    // Host validation, accept and run preflight are all before provider reservation.
    let failure = "";
    try {
      const generation = f.coordinator(overrides);
      const run = generation.accept(f.actor, f.room.id, f.input);
      await generation.execute(run.runId);
      failure = generation.get(f.actor, f.room.id, run.runId).errorCode ?? "";
    } catch (error) { failure = (error as Error).message; }
    if (mode === "worker-acl") {
      const resource = { roomId: f.room.id, personaId: f.persona.id };
      assert.equal(f.policy.can(f.actor, "SEND_TO_PROVIDER", { ...resource, provider: "google" }), true);
      assert.equal(f.policy.can(f.actor, "SEND_TO_PROVIDER", { ...resource, provider: "openai" }), false);
      assert.match(failure, /GENERATION_FAILED|FORBIDDEN|AUTHORIZ/);
    } else assert.match(failure, /PROVIDER|PRICING|MODEL_/);
    assert.equal(f.rows().length, 0);
    assert.equal(f.posts.length, 0);
    f.diagnose();
  });
}

for (const mode of ["intent-ack-lost", "result-ack-lost", "acl-after-response", "dispatch-expired"] as const) {
  test(`mixed Worker ${mode} keeps the original destination and never retries`, async t => {
    const f = fixture(t, [luna]);
    let clock = clockStart;
    const generation = f.coordinator({ now: () => clock, hooks: {
      afterIntentCommit() {
        if (mode === "intent-ack-lost") throw new Error("lost mock intent acknowledgement");
        if (mode === "dispatch-expired") clock += 30001;
      },
      afterProviderResponse() {
        if (mode === "acl-after-response") f.policy.revoke(f.actor.actorId, f.actor.workspaceId, "SEND_TO_PROVIDER");
      },
      afterResultCommit() {
        if (mode === "result-ack-lost") throw new Error("lost mock result acknowledgement");
      },
    } });
    const run = generation.accept(f.actor, f.room.id, f.input);
    await generation.execute(run.runId);
    const restarted = f.coordinator({ providers: undefined });
    restarted.recoverInterrupted();
    await restarted.execute(run.runId);
    assert.equal(f.rows().length, 1);
    const [row] = f.rows();
    assert.equal(row.provider, "openai");
    assert.equal(row.model, luna);
    const wasSent = mode === "result-ack-lost" || mode === "acl-after-response";
    assert.deepEqual(f.posts.map(p => p.model), wasSent ? [luna] : []);
    assert.equal(row.state, !wasSent ? "OUTCOME_UNKNOWN" : mode === "result-ack-lost" ? "COMPLETED" : "DISCARDED");
    if (!wasSent) {
      assert.equal(row.usage_state, "UNKNOWN");
      assert.equal(row.actual_cost_micros, null);
      assert.ok(Number(row.reserved_cost_micros) > 0);
    }
    f.diagnose();
  });
}

for (const mode of ["pre-binding-plan", "changed-host", "changed-persona"] as const) {
  test(`queued ${mode} cannot switch a physical destination before dispatch`, async t => {
    const f = fixture(t, [luna]);
    const accepted = f.coordinator().accept(f.actor, f.room.id, f.input);
    if (mode === "pre-binding-plan") {
      // Recreate the stored request shape from PR #52 in the disposable database.
      f.app.db.prepare("UPDATE app_generation_runs SET request_json=json_remove(request_json,'$.hostBinding') WHERE run_id=?")
        .run(accepted.runId);
    } else if (mode === "changed-persona") {
      f.repository.updatePersona(f.actor, f.room.id, f.persona.id, {
        expectedRevision: f.persona.revision, model: flash, thinkingLevel: "minimal",
      });
    }
    const generation = f.coordinator(mode === "changed-host" ? { providers: undefined } : {});
    await generation.execute(accepted.runId);
    const receipt = generation.get(f.actor, f.room.id, accepted.runId);
    assert.match(receipt.errorCode, /BINDING_CHANGED|REVISION_CHANGED|CONTEXT_CHANGED/);
    assert.equal(f.rows().length, 0);
    assert.equal(f.posts.length, 0);
    f.diagnose();
  });
}

for (const [failure, observed] of [["version-mismatch", hydrogen], ["unverified-revision", flash + "-999"]] as const) {
  test(`Google Flash-Lite ${failure} preserves the actual model and leaves the price unconfirmed`, async t => {
    const f = fixture(t, [flash], failure);
    const generation = f.coordinator();
    const run = generation.accept(f.actor, f.room.id, f.input);
    await generation.execute(run.runId);
    const [row] = f.rows();
    assert.deepEqual(f.posts.map(p => p.model), [flash]);
    assert.equal(row.state, "INVALID");
    assert.equal(row.reason, "MODEL_VERSION_MISMATCH");
    assert.equal(row.model, flash);
    assert.equal(JSON.parse(String(row.usage_json)).modelProvenance.modelVersion, observed);
    assert.equal(row.actual_cost_micros, null);
    assert.ok(Number(row.reserved_cost_micros) > 0);
    assert.equal(row.message_id, null);
    f.diagnose();
  });
}

test("deleting the first provider's report invalidates the source for the second provider", async t => {
  const f = fixture(t, [luna, haiku]);
  const generation = f.coordinator({ hooks: {
    afterResultCommit() {
      const [first] = f.rows();
      f.repository.deleteMessage(f.actor, f.room.id, String(first.message_id), { expectedRevision: 1 });
    },
  } });
  const run = generation.accept(f.actor, f.room.id, f.input);
  await generation.execute(run.runId);
  assert.deepEqual(f.posts.map(p => p.model), [luna]);
  assert.equal(generation.get(f.actor, f.room.id, run.runId).errorCode, "PRIVATE_SOURCE_CHANGED");
  assert.equal(f.rows().length, 1);
  assert.equal(f.rows()[0].state, "COMPLETED");
  f.diagnose();
});

for (const [model, historySize] of [[haiku, 100_001], [luna, 272_001]] as const) {
  test(`${model} rejects oversized text history before reserving a short-tier call`, async t => {
    const f = fixture(t, [model]);
    for (let offset = 0; offset < historySize; offset += 16_000) {
      f.repository.appendMessage(f.actor, f.room.id, {
        role: "user", content: "x".repeat(Math.min(16_000, historySize - offset)),
      });
    }
    const generation = f.coordinator();
    const run = generation.accept(f.actor, f.room.id, f.input);
    await generation.execute(run.runId);
    assert.equal(generation.get(f.actor, f.room.id, run.runId).errorCode, "CONTEXT_LIMIT");
    assert.equal(f.posts.length, 0);
    assert.equal(f.rows().length, 0);
    f.diagnose();
  });
}

test("cancelling an in-flight worker aborts its single HTTP call and preserves the reservation", async t => {
  const f = fixture(t, [luna, haiku]);
  let cancel: () => void;
  let aborted = false;
  const record = makeTransport(f.posts);
  f.providers.set("openai", new OpenAIProvider({
    apiKey: "unit-test-fixture", allowedModels: [luna],
    fetch: async (url, init) => {
      await record(url, init);
      cancel();
      aborted = init?.signal?.aborted === true;
      init?.signal?.throwIfAborted();
      throw new Error("mock reached an unexpected send path");
    },
  }));
  const generation = f.coordinator();
  const run = generation.accept(f.actor, f.room.id, f.input);
  cancel = () => generation.cancel(f.actor, f.room.id, run.runId);
  await generation.execute(run.runId);
  const receipt = generation.get(f.actor, f.room.id, run.runId);
  assert.equal(receipt.status, "CANCELLED");
  assert.equal(aborted, true);
  assert.equal(receipt.results.length, 0);
  generation.recoverInterrupted();
  await generation.execute(run.runId);
  assert.deepEqual(f.posts.map(p => p.model), [luna]);
  const [row] = f.rows();
  assert.equal(row.state, "OUTCOME_UNKNOWN");
  assert.equal(row.actual_cost_micros, null);
  assert.ok(Number(row.reserved_cost_micros) > 0);
  f.diagnose();
});

test("mixed retrieval fits optional excerpts into the complete request and retains the v1 snippet estimator", async t => {
  const f = fixture(t, []);
  const limit = 4_500;
  const generation = f.coordinator({ limits: { maxInputTokens: limit } });
  f.repository.updatePersona(f.actor, f.room.id, f.persona.id, {
    expectedRevision: f.persona.revision, historyWindow: 1, pinFirstMessage: false,
  });
  for (let i = 0; i < 6; i++)
    f.repository.appendMessage(f.actor, f.room.id, { role: "user", content: "cedar " + i + "資料".repeat(240) });
  const run = generation.accept(f.actor, f.room.id, { ...f.input, content: "cedar", context: { mode: "archive" } });
  try {
    await requestIndexUpdate(f.app, f.policy, f.actor, f.room.id, { force: true });
    await generation.execute(run.runId);
    const receipt = generation.get(f.actor, f.room.id, run.runId);
    assert.equal(receipt.status, "COMPLETED", receipt.errorCode);
    assert.deepEqual(f.posts.map(p => p.model), [hydrogen]);
    const payload = f.posts[0].payload;
    const bound = boundTextInputTokens(payload.systemInstruction.parts[0].text, payload.contents);
    const manifest = readContextManifest(String(f.rows()[0].manifest_json));
    assert.equal(manifest.estimatedInputTokens, bound);
    assert.ok(bound <= limit);
    const plan = manifest.retrieval!;
    assert.ok(plan.sources.length > 0);
    assert.ok(plan.searches[0].reasons.some(r => r === "CONTEXT_CAPACITY" || r === "EXCERPT_TRUNCATED"));
    const envelope = payload.contents.flatMap((turn: {parts: {text: string}[]}) => turn.parts)
      .map((part: {text: string}) => part.text).find((text: string) => JSON.parse(text).type === "MAP_RETRIEVED_CONTEXT");
    assert.ok(envelope);
    assert.equal(plan.estimatorVersion, "utf8-bytes-div3-v1");
    assert.equal(plan.estimatedTokens, Math.ceil(Buffer.byteLength(envelope + RETRIEVAL_INSTRUCTION) / 3));
    f.diagnose();
  } finally { await shutdownIndexWorkers(f.app); }
});
