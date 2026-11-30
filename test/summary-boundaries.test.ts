import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { summaryFixture } from "./summary-fixture.ts";
import { GenerationCoordinator } from "../server/generation/coordinator.ts";
import { ContextCompiler } from "../server/generation/context.ts";
import { DEFAULT_GENERATION_LIMITS } from "../server/generation/types.ts";
import { AttachmentStore } from "../server/attachments/store.ts";

test("MEM-3B B-03 an older attachment-bearing Message remains entirely in raw Context", async t => {
  const f = summaryFixture({ messages: 0 }); t.after(f.close);
  const store = new AttachmentStore(f.app, f.policy);
  f.repository.appendMessage(f.actor, f.room.id, { role: "user", content: "Pinned first history" });
  const attachment = await store.upload(f.actor, f.room.id, { name: "original.txt", mimeType: "text/plain", data: Buffer.from("ATTACHMENT_BODY_CANARY") });
  const attached = f.repository.appendMessage(f.actor, f.room.id, { role: "user", content: "ATTACHED_MESSAGE_CANARY", attachmentIds: [attachment.id] });
  for (let n = 0; n < 30; n++) f.repository.appendMessage(f.actor, f.room.id, {
    role: "user", content: `Public original ${n}: ` + "Keep project evidence and the original plan. ".repeat(25),
  });
  const accepted = f.accept();
  const request = JSON.parse(String(f.app.db.prepare("SELECT request_json FROM app_generation_runs WHERE run_id=?").get(accepted.runId)!.request_json));
  const compiler = new ContextCompiler(f.app, f.repository, f.policy, DEFAULT_GENERATION_LIMITS, store);
  const prepared = await compiler.prepareSummary(f.actor, f.room.id, f.persona.id, "synthetic", "synthetic", request.inputBinding, "auto");
  assert(prepared.candidate);
  assert(!prepared.candidate.sources.some(source => source.id === attached.id));
  assert(!JSON.stringify(prepared.candidate.context.contents).includes("ATTACHMENT_BODY_CANARY"));
  assert(!JSON.stringify(prepared.candidate.context.contents).includes("ATTACHED_MESSAGE_CANARY"));
  const ordinary = await compiler.compile(f.actor, f.room.id, f.persona.id, "answer", "synthetic", "synthetic", undefined,
    { ...request.inputBinding, summaryPlan: prepared.plan });
  assert(ordinary.manifest.messages.some(source => source.id === attached.id));
  assert(ordinary.manifest.attachments.some(source => source.id === attachment.id));
  assert(JSON.stringify(ordinary.contents).includes("ATTACHED_MESSAGE_CANARY"));
  assert.equal(f.provider.calls.length, 0);
});

test("MEM-3B B-05 a partially expired history block is excluded whole and surviving originals remain raw", async t => {
  const f = summaryFixture({ messages: 30 });
  let limited: GenerationCoordinator | undefined;
  t.after(async () => { await limited?.shutdown(); await f.close(); });
  const first = await f.execute();
  assert.equal(first.receipt.status, "COMPLETED", JSON.stringify(first.receipt));
  const old = first.manifest.summaries[0];
  f.repository.updatePersona(f.actor, f.room.id, f.persona.id, { expectedRevision: 2, historyWindow: 20 });
  // Protect the sole answer slot so this assertion isolates fallback to selected raw history.
  limited = new GenerationCoordinator(f.app, f.repository, f.policy, {
    provider: f.provider, defaultModel: "synthetic", limits: { maxCalls: 1 },
  });
  const accepted = limited.accept(f.actor, f.room.id, {
    requestId: randomUUID(), expectedRoomRevision: f.repository.getRoom(f.actor, f.room.id).revision,
    content: "Continue inside the moving window.", context: { mode: "none" }, recipient: { type: "all" },
  });
  await limited.execute(accepted.runId);
  const result = limited.get(f.actor, f.room.id, accepted.runId), manifest = f.manifest(accepted.runId);
  assert.equal(result.status, "COMPLETED", JSON.stringify(result));
  assert(!manifest.summaries?.some((ref: any) => ref.summaryId === old.summaryId));
  assert.deepEqual(f.calls(accepted.runId).map(row => row.purpose), ["answer"]);
  const rawIds = manifest.messages.map((row: any) => row.id);
  assert(!rawIds.includes(old.sources[0].id), "window-expired source is not revived");
  assert(rawIds.includes(old.sources.at(-1).id), "still-selected source returns as its exact original");
  assert(f.app.db.prepare("SELECT body_json FROM app_rolling_summaries WHERE summary_id=?").get(old.summaryId)!.body_json,
    "old body remains as evidence of the prior answer");
});

test("MEM-3B B-06 compression is considered before rejecting oversized ordinary history", async t => {
  const off = summaryFixture({ mode: "off", messages: 30, limits: { maxInputTokens: 12000 } }); t.after(off.close);
  const without = await off.execute();
  assert.equal(without.receipt.errorCode, "CONTEXT_LIMIT");
  assert.equal(off.provider.calls.length, 0);
  const auto = summaryFixture({ messages: 30, limits: { maxInputTokens: 12000 } }); t.after(auto.close);
  const withSummary = await auto.execute();
  assert.equal(withSummary.receipt.status, "COMPLETED", JSON.stringify(withSummary.receipt));
  assert.deepEqual(auto.provider.calls.map(call => call.purpose), ["summary", "answer"]);
  assert.equal(withSummary.manifest.summaries.length, 1);
  assert(withSummary.manifest.estimatedInputTokens <= 12000);
  assert(withSummary.manifest.messages.some((message: any) => message.id === withSummary.accepted.inputMessageId));
});

test("MEM-3B B-07 decision, fixed worker and answer use one fixed public Summary plan", async t => {
  const f = summaryFixture({ messages: 30 }); t.after(f.close);
  f.repository.updatePersona(f.actor, f.room.id, f.persona.id, {
    expectedRevision: 2, subAgentPolicy: { mode: "fixed_serial" },
    subAgents: [{ id: "summary-worker", name: "Fixed worker", provider: "synthetic", model: "synthetic",
      systemInstruction: "Privately check the public project plan.", isEnabled: true }],
  });
  const result = await f.execute("Consider whether to continue the project.", { recipient: { type: "auto" } });
  assert.equal(result.receipt.status, "COMPLETED", JSON.stringify(result.receipt));
  assert.deepEqual(f.provider.calls.map(call => call.purpose), ["summary", "decision", "subagent", "answer"]);
  const contexts = result.calls.filter(row => row.purpose !== "summary").map(row => JSON.parse(String(row.manifest_json)));
  assert.equal(contexts.length, 3);
  for (const manifest of contexts) {
    assert.equal(manifest.contract, "MAP-MEM-3:CONTEXT:2");
    assert.deepEqual(manifest.summaries, contexts[0].summaries);
    assert(manifest.messages.some((message: any) => message.id === result.accepted.inputMessageId));
    assert(manifest.summaries[0].sources.every((source: any) => !manifest.messages.some((message: any) => message.id === source.id)),
      "Summary dependencies are not recorded as supplied raw history");
  }
  assert.equal(f.app.db.prepare("SELECT COUNT(*) n FROM app_rolling_summary_uses WHERE summary_id=?").get(contexts[0].summaries[0].summaryId)!.n, 3);
});

test("MEM-3B another Persona reuses only with its current Provider permission", async t => {
  const f = summaryFixture({ messages: 30 }); t.after(f.close);
  const first = await f.execute();
  assert.equal(first.receipt.status, "COMPLETED", JSON.stringify(first.receipt));
  const other = f.repository.createPersona(f.actor, f.room.id, { name: "Second summary consumer", model: "synthetic",
    summaryMode: "auto", historyWindow: 100, pinFirstMessage: true, contextMode: "none" });
  const accepted = f.accept("A second reader continues.", { recipient: { type: "agent", agentIds: [other.id] } });
  const row = f.app.db.prepare("SELECT request_json FROM app_generation_runs WHERE run_id=?").get(accepted.runId)!;
  const binding = JSON.parse(String(row.request_json)).inputBinding;
  const compiler = new ContextCompiler(f.app, f.repository, f.policy, DEFAULT_GENERATION_LIMITS);
  const prepared = await compiler.prepareSummary(f.actor, f.room.id, other.id, "synthetic", "synthetic", binding, "auto");
  assert.equal(prepared.plan.refs[0].summaryId, first.manifest.summaries[0].summaryId);
  assert.equal(prepared.candidate, undefined);
  const context = await compiler.compile(f.actor, f.room.id, other.id, "answer", "synthetic", "synthetic", undefined,
    { ...binding, summaryPlan: prepared.plan });
  assert.equal(context.manifest.summaries![0].summaryId, prepared.plan.refs[0].summaryId);
  const calls = f.provider.calls.length;
  f.policy.revoke(f.actor.actorId, f.actor.workspaceId, "SEND_TO_PROVIDER");
  f.policy.grant(f.actor.actorId, f.actor.workspaceId, "SEND_TO_PROVIDER", { roomId: f.room.id, personaId: f.persona.id, provider: "synthetic" });
  await assert.rejects(compiler.compile(f.actor, f.room.id, other.id, "answer", "synthetic", "synthetic", undefined,
    { ...binding, summaryPlan: prepared.plan }), /FORBIDDEN/);
  await assert.rejects(compiler.prepareSummary(f.actor, f.room.id, other.id, "synthetic", "synthetic", binding, "auto"), /FORBIDDEN/);
  assert.equal(f.provider.calls.length, calls);
});

for (const boundary of ["beforeIntentCommit", "afterProviderResponse"] as const) {
  test(`MEM-3B a fixed summary ancestor corrected at ${boundary} discards the answer without replacement`, async t => {
    let change = () => {};
    const f = summaryFixture({ messages: 30, hooks: { [boundary]: () => change() } }); t.after(f.close);
    let changed = false;
    change = () => {
      const atAnswerBoundary = boundary === "beforeIntentCommit"
        ? f.provider.calls.length === 1
        : f.provider.calls.at(-1)?.purpose === "answer";
      if (changed || !atAnswerBoundary) return;
      changed = true;
      f.repository.correctMessage(f.actor, f.room.id, f.messages[2].id, { expectedRevision: 1, content: "Changed after the public Summary plan was frozen." });
    };
    const result = await f.execute();
    assert(changed);
    assert.equal(result.receipt.errorCode, "CONTEXT_CHANGED", JSON.stringify(result.receipt));
    assert.equal(result.receipt.results.length, 0);
    const sent = boundary === "afterProviderResponse";
    assert.deepEqual(f.provider.calls.map(call => call.purpose), sent ? ["summary", "answer"] : ["summary"]);
    const summary = result.calls.find(call => call.purpose === "summary")!;
    assert.equal(summary.usage_state, "COMPLETE");
    assert(f.app.db.prepare("SELECT body_json FROM app_rolling_summaries WHERE producer_call_id=?").get(summary.call_id)!.body_json);
    if (sent) {
      const answer = result.calls.find(call => call.purpose === "answer")!;
      assert.equal(answer.usage_state, "COMPLETE");
      assert.notEqual(answer.actual_cost_micros, null);
    }
    await f.generation.execute(result.accepted.runId);
    assert.equal(f.provider.calls.length, sent ? 2 : 1);
  });
}

test("MEM-3B B-09 deleting an original excludes the whole old Summary while preserving its evidence", async t => {
  const f = summaryFixture({ messages: 30 }); t.after(f.close);
  const first = await f.execute();
  assert.equal(first.receipt.status, "COMPLETED", JSON.stringify(first.receipt));
  const ref = first.manifest.summaries[0];
  const original = ref.sources[1];
  const body = f.app.db.prepare("SELECT body_json,body_digest FROM app_rolling_summaries WHERE summary_id=?").get(ref.summaryId)!;
  f.repository.deleteMessage(f.actor, f.room.id, original.id, { expectedRevision: original.revision });
  const next = await f.execute();
  assert.equal(next.receipt.status, "COMPLETED", JSON.stringify(next.receipt));
  assert(!next.manifest.summaries?.some((candidate: any) => candidate.summaryId === ref.summaryId));
  assert(!next.manifest.messages.some((message: any) => message.id === original.id));
  assert(next.manifest.summaries?.every((candidate: any) => candidate.sources.every((source: any) => source.id !== original.id)) ?? true);
  assert.deepEqual(f.app.db.prepare("SELECT body_json,body_digest FROM app_rolling_summaries WHERE summary_id=?").get(ref.summaryId), body);
  assert.equal(f.app.db.prepare("SELECT COUNT(*) n FROM app_rolling_summary_uses WHERE summary_id=?").get(ref.summaryId)!.n, 1);
});
