import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AppDatabase } from "../server/app-data/db.ts";
import { ConversationRepository } from "../server/app-data/repository.ts";
import { AuthorizationPolicy, PUBLIC_USER_OPERATIONS } from "../server/auth/authorization.ts";
import { GenerationCoordinator } from "../server/generation/coordinator.ts";
import { GeminiProvider } from "../server/generation/provider.ts";
import type { Pricing, CoordinatorOptions } from "../server/generation/types.ts";
import { confirmedGenerationCost, reserveGenerationCost } from "../server/generation/pricing.ts";
import { hostConfiguration } from "../server/main.ts";

const flash = "gemini-3.8-flash", hydrogen = "gemini-4-hydrogen", carbon = "gemini-4-carbon";
const prices: Record<string, Pricing> = {
  [flash]: { version: "flash-test", currency: "USD", inputMicrosPerMillion: 750_000, outputMicrosPerMillion: 3_750_000, cachedInputMicrosPerMillion: 75_000 },
  [hydrogen]: { version: "hydrogen-test", currency: "USD", inputMicrosPerMillion: 1_500_000, outputMicrosPerMillion: 7_500_000, cachedInputMicrosPerMillion: 75_000 },
  [carbon]: { version: "carbon-test", currency: "USD", inputMicrosPerMillion: 4_000_000, outputMicrosPerMillion: 20_000_000, cachedInputMicrosPerMillion: 200_000 },
};
const usage = { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 100, thoughtsTokens: 50,
  totalTokens: 1150, completeness: "COMPLETE" as const, semantics: "fixture" };

test("model prices charge cached input once and include thinking; reservations assume no cache", () => {
  assert.equal(confirmedGenerationCost(usage, prices[flash]), 1178);
  assert.equal(confirmedGenerationCost(usage, prices[hydrogen]), 2340);
  assert.equal(confirmedGenerationCost(usage, prices[carbon]), 6240);
  assert.equal(reserveGenerationCost(1000, 150, prices[carbon]), 7000);
  assert.equal(confirmedGenerationCost({ ...usage, completeness: "PARTIAL" }, prices[carbon]), null);
  assert.equal(confirmedGenerationCost({ ...usage, cachedInputTokens: 1001 }, prices[carbon]), null);
});

test("mixed-model host requires complete model-bound prices in one currency", () => {
  const env = { MAP_DATA_ROOT: "/tmp/map-gemini-config-only", MAP_ORIGIN: "http://127.0.0.1:3000",
    MAP_DEV_HTTP: "1", GEMINI_API_KEY: "mock-key", MAP_PROVIDER: "gemini",
    MAP_MODELS: `${flash},${hydrogen},${carbon}`, MAP_DEFAULT_MODEL: flash };
  assert.throws(() => hostConfiguration(env), { code: "MODEL_PRICING_REQUIRED" });
  assert.throws(() => hostConfiguration({ ...env, MAP_MODEL_PRICING_JSON: JSON.stringify({ [flash]: prices[flash] }) }),
    { code: "INVALID_MODEL_PRICING" });
  assert.throws(() => hostConfiguration({ ...env, MAP_MODEL_PRICING_JSON: JSON.stringify({ ...prices,
    [carbon]: { ...prices[carbon], currency: "JPY" } }) }), { code: "INVALID_MODEL_PRICING" });
  const configuration = hostConfiguration({ ...env, MAP_MODEL_PRICING_JSON: JSON.stringify(prices) });
  assert.deepEqual(configuration.pricingByModel, prices);
  assert.deepEqual(configuration.pricing, prices[flash]);
});

function fixture(t: any, schedules = prices, responseVersion = true, overrides: Partial<CoordinatorOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "map-gemini-pricing-"));
  const app = new AppDatabase({ root });
  t.after(() => { app.close(); rmSync(root, { recursive: true, force: true }); });
  const actor = { actorId: "actor", workspaceId: "workspace" };
  app.db.prepare("INSERT INTO workspaces VALUES(?,1)").run(actor.workspaceId);
  app.db.prepare("INSERT INTO principals(actor_id,workspace_id,active) VALUES(?,?,1)").run(actor.actorId, actor.workspaceId);
  const policy = new AuthorizationPolicy(app);
  for (const operation of PUBLIC_USER_OPERATIONS) policy.grant(actor.actorId, actor.workspaceId, operation);
  const repository = new ConversationRepository(app, policy);
  const room = repository.createRoom(actor, { title: "Mixed models" });
  const calls: Array<{ model: string; payload: any }> = [];
  const provider = new GeminiProvider({ apiKey: "mock-key", allowedModels: [flash, hydrogen, carbon, "gemini-2.5-flash-lite"],
    fetch: async (url, init) => {
      const model = decodeURIComponent(String(url).split("/models/")[1].split(":")[0]);
      const payload = JSON.parse(String(init?.body)); calls.push({ model, payload });
      return new Response(JSON.stringify({ ...(responseVersion ? { modelVersion: `${model}-001`, responseId: "test-response" } : {}),
        candidates: [{ content: { parts: [{ text: "A bounded mock answer." }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: usage.inputTokens, cachedContentTokenCount: usage.cachedInputTokens,
          candidatesTokenCount: usage.outputTokens, thoughtsTokenCount: usage.thoughtsTokens, totalTokenCount: usage.totalTokens },
      }), { status: 200 });
    } });
  const coordinator = new GenerationCoordinator(app, repository, policy, {
    provider, defaultModel: flash, pricingByModel: structuredClone(schedules),
    ...overrides,
  });
  const execute = async () => {
    const accepted = coordinator.accept(actor, room.id, { requestId: randomUUID(), expectedRoomRevision: room.revision,
      content: "Compare the supplied facts.", recipient: { type: "all" } });
    await coordinator.execute(accepted.runId);
    return coordinator.get(actor, room.id, accepted.runId);
  };
  return { app, actor, repository, room, coordinator, calls, execute };
}

test("Coordinator binds mixed Persona and Worker reservations, settlement and model provenance to the actual model", async t => {
  const f = fixture(t);
  f.repository.createPersona(f.actor, f.room.id, { name: "Flash", model: flash, thinkingLevel: "low",
    subAgentPolicy: { mode: "fixed_serial" }, subAgents: [{ id: "worker", name: "Carbon worker", provider: "google",
      model: carbon, systemInstruction: "Check evidence.", isEnabled: true, thinkingLevel: "medium", maxOutputTokens: 1024 }] });
  f.repository.createPersona(f.actor, f.room.id, { name: "Hydrogen", model: hydrogen, thinkingLevel: "xhigh" });
  const receipt = await f.execute();
  assert.equal(receipt.status, "COMPLETED");
  assert.equal(f.calls.length, 3);
  const rows = f.app.db.prepare("SELECT model, purpose, manifest_json, usage_json, reserved_input_tokens, reserved_output_tokens, reserved_cost_micros, actual_cost_micros, pricing_version FROM app_provider_calls").all() as any[];
  assert.equal(rows.length, 3);
  for (const row of rows) {
    const schedule = prices[row.model], recorded = JSON.parse(row.usage_json), manifest = JSON.parse(row.manifest_json);
    assert.equal(row.pricing_version, schedule.version);
    assert.equal(row.reserved_cost_micros, reserveGenerationCost(row.reserved_input_tokens, row.reserved_output_tokens, schedule));
    assert.equal(row.actual_cost_micros, confirmedGenerationCost(usage, schedule));
    assert.deepEqual(recorded.pricingSnapshot, schedule);
    assert.equal(recorded.modelProvenance.requestedModel, row.model);
    assert.equal(recorded.modelProvenance.modelVersion, `${row.model}-001`);
    assert.equal(recorded.modelProvenance.responseId, "test-response");
    assert.equal(recorded.modelProvenance.providerFinishReason, "STOP");
    const sent = f.calls.find(call => call.model === row.model)!;
    assert.equal(sent.payload.generationConfig.thinkingConfig.thinkingLevel, manifest.thinkingLevel.toUpperCase());
    assert.equal(Object.hasOwn(sent.payload.generationConfig.thinkingConfig, "thinkingBudget"), false);
  }
});

test("missing returned modelVersion remains unknown in persisted receipts", async t => {
  const f = fixture(t, prices, false);
  f.repository.createPersona(f.actor, f.room.id, { name: "Flash", model: flash, thinkingLevel: "low" });
  const receipt = await f.execute();
  assert.equal(receipt.status, "COMPLETED");
  assert.equal(receipt.usage[0].usage.modelProvenance.requestedModel, flash);
  assert.equal(receipt.usage[0].usage.modelProvenance.modelVersion, null);
});

test("an expired model price prevents a paid send", async t => {
  const f = fixture(t, { ...prices, [flash]: { ...prices[flash], validUntil: "2020-01-01T00:00:00Z" } });
  f.repository.createPersona(f.actor, f.room.id, { name: "Flash", model: flash, thinkingLevel: "low" });
  const receipt = await f.execute();
  assert.equal(receipt.errorCode, "PRICE_SNAPSHOT_EXPIRED");
  assert.equal(f.calls.length, 0);
});

test("an unused default model expiry does not block an independently priced active model", async t => {
  const f = fixture(t, { ...prices, [flash]: { ...prices[flash], validUntil: "2020-01-01T00:00:00Z" } });
  f.repository.createPersona(f.actor, f.room.id, { name: "Hydrogen", model: hydrogen, thinkingLevel: "low" });
  assert.equal((await f.execute()).status, "COMPLETED");
  assert.deepEqual(f.calls.map(call => call.model), [hydrogen]);
});

test("price validity is checked again at the last dispatch boundary", async t => {
  let now = Date.now();
  const f = fixture(t, { ...prices, [flash]: { ...prices[flash], validUntil: new Date(now + 1000).toISOString() } }, true,
    { now: () => now, hooks: { afterIntentCommit: () => { now += 1500; } } });
  f.repository.createPersona(f.actor, f.room.id, { name: "Flash", model: flash, thinkingLevel: "low" });
  const receipt = await f.execute();
  assert.equal(receipt.errorCode, "PRICE_SNAPSHOT_EXPIRED");
  assert.equal(f.calls.length, 0);
});

test("a legacy worker cannot silently borrow a new default model price", async t => {
  const f = fixture(t, prices, true, { pricingByModel: undefined, pricing: prices[flash] });
  f.repository.createPersona(f.actor, f.room.id, { name: "Legacy", model: "gemini-2.5-flash-lite", thinkingBudget: 0 });
  assert.equal((await f.execute()).errorCode, "MODEL_PRICING_REQUIRED");
  assert.equal(f.calls.length, 0);
});
