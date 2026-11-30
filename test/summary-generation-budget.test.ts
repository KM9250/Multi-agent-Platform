import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../server/app-data/db.ts";
import { BackupService, restoreBackup } from "../server/operations/backup.ts";
import { appFixture } from "./app-data-fixture.ts";
import { GenerationCoordinator } from "../server/generation/coordinator.ts";
import { FakeProvider, type ProviderResult } from "../server/generation/provider.ts";
import type { CoordinatorOptions } from "../server/generation/types.ts";

const complete = (text: string): ProviderResult => ({ text, finish: "STOP", usage: {
  completeness: "COMPLETE", inputTokens: 8, outputTokens: 4, totalTokens: 12, semantics: "synthetic-summary-budget",
} });

function fixture(t: any, options: Partial<CoordinatorOptions> = {}) {
  const f = appFixture();
  f.repository.updatePersona(f.actor, f.room.id, f.persona.id, {
    expectedRevision: f.persona.revision, summaryMode: "auto", pinFirstMessage: false,
  });
  // The oldest sixteen exceed the default threshold; eight latest messages stay raw.
  for (let i = 0; i < 24; i++) f.repository.appendMessage(f.actor, f.room.id, {
    role: "user", content: `Historical ${i}: ` + "Evidence for preserving the conversation. ".repeat(24),
  });
  const provider = options.provider ?? new FakeProvider();
  const generation = new GenerationCoordinator(f.app, f.repository, f.policy, {
    provider, defaultModel: "synthetic", ...options,
  });
  t.after(async () => { await generation.shutdown(); f.dispose(); });
  const accept = (extra: any = {}) => generation.accept(f.actor, f.room.id, {
    requestId: randomUUID(), expectedRoomRevision: f.room.revision,
    content: "Continue this conversation.", recipient: { type: "all" }, context: { mode: "none" }, ...extra,
  });
  return { ...f, provider, generation, accept };
}

test("MEM-3B summary cannot spend the only answer slot even without query embedding", async (t) => {
  const f = fixture(t, { limits: { maxCalls: 1 } });
  const run = f.accept();
  await f.generation.execute(run.runId);
  const result = f.generation.get(f.actor, f.room.id, run.runId);
  assert.equal(result.status, "COMPLETED");
  assert.deepEqual((f.provider as FakeProvider).calls.map(c => c.purpose), ["answer"]);
  assert.equal(result.summaries[0].reason, "SUMMARY_BUDGET_INSUFFICIENT");
  assert.equal(f.app.db.prepare("SELECT count(*) n FROM app_rolling_summaries").get()!.n, 0);
});

for (const kind of ["decision", "worker"] as const) test(`MEM-3B optional summary protects mandatory ${kind} and answer slots`, async (t) => {
  const f = fixture(t, { limits: { maxCalls: 2 } });
  if (kind === "worker") f.repository.updatePersona(f.actor, f.room.id, f.persona.id, {
    expectedRevision: 2, subAgentPolicy: { mode: "fixed_serial" },
    subAgents: [{ id: "worker", name: "Worker", provider: "synthetic", model: "synthetic", systemInstruction: "Review evidence", isEnabled: true }],
  });
  const run = f.accept(kind === "decision" ? { recipient: { type: "auto" } } : {});
  await f.generation.execute(run.runId);
  const result = f.generation.get(f.actor, f.room.id, run.runId);
  assert.equal(result.status, "COMPLETED");
  assert.deepEqual((f.provider as FakeProvider).calls.map(c => c.purpose), [kind === "worker" ? "subagent" : "decision", "answer"]);
  assert.equal(result.summaries[0].reason, "SUMMARY_BUDGET_INSUFFICIENT");
});

test("MEM-3B invalid mandatory worker model is rejected before optional summary spending", async (t) => {
  const f = fixture(t);
  f.repository.updatePersona(f.actor, f.room.id, f.persona.id, {
    expectedRevision: 2, subAgentPolicy: { mode: "fixed_serial" },
    subAgents: [{ id: "worker", name: "Worker", provider: "synthetic", model: "not-enabled", systemInstruction: "Review evidence", isEnabled: true }],
  });
  const run = f.accept();
  await f.generation.execute(run.runId);
  assert.equal(f.generation.get(f.actor, f.room.id, run.runId).errorCode, "MODEL_NOT_ALLOWED");
  assert.equal((f.provider as FakeProvider).calls.length, 0);
});

test("MEM-3B unsupported mandatory thinking configuration is rejected before summary spending", async (t) => {
  const provider = new FakeProvider();
  provider.validateThinkingBudget = (_model, budget) => { if (budget) throw new Error("unsupported"); };
  const f = fixture(t, { provider });
  f.repository.updatePersona(f.actor, f.room.id, f.persona.id, { expectedRevision: 2, thinkingBudget: 128 });
  const run = f.accept();
  await f.generation.execute(run.runId);
  assert.equal(f.generation.get(f.actor, f.room.id, run.runId).errorCode, "THINKING_BUDGET_UNSUPPORTED");
  assert.equal(provider.calls.length, 0);
});

test("MEM-3B malformed summary preserves usage and suppresses an identical block on later turns", async (t) => {
  const provider = new FakeProvider(request => complete(request.purpose === "summary"
    ? JSON.stringify({ items: [{ kind: "context", text: "Invented source", sourceAliases: ["H999"] }] })
    : "Answer from original public history."));
  const f = fixture(t, { provider });
  const run = f.accept();
  await f.generation.execute(run.runId);
  let result = f.generation.get(f.actor, f.room.id, run.runId);
  assert.equal(result.status, "COMPLETED");
  assert.deepEqual(provider.calls.map(c => c.purpose), ["summary", "answer"]);
  const call = result.usage.find((c: any) => c.purpose === "summary");
  assert.equal(call.state, "INVALID");
  assert.equal(call.completeness, "COMPLETE");
  assert.equal(call.usage.totalTokens, 12);
  assert.equal(f.app.db.prepare("SELECT state FROM app_rolling_summaries").get()!.state, "REJECTED");
  assert.equal(f.app.db.prepare(`SELECT message_id FROM app_generation_receipts
    WHERE call_id=?`).get(call.callId)!.message_id, null);
  const repeat = f.accept();
  await f.generation.execute(repeat.runId);
  result = f.generation.get(f.actor, f.room.id, repeat.runId);
  assert.equal(result.status, "COMPLETED");
  const attempts = f.app.db.prepare(`SELECT json_extract(manifest_json,'$.summaryGeneration.sourceDigest') source
    FROM app_provider_calls WHERE purpose='summary'`).all();
  assert.equal(new Set(attempts.map(row => row.source)).size, attempts.length);
  assert.equal(f.app.db.prepare(`SELECT count(*) n FROM app_provider_calls WHERE purpose='summary'
    AND json_extract(manifest_json,'$.summaryGeneration.sourceDigest')=(SELECT source_digest FROM app_rolling_summaries WHERE producer_call_id=?)`)
    .get(call.callId)!.n, 1);
});

test("MEM-3B unknown summary usage retains its reservation and prevents a subsequent answer", async (t) => {
  const provider = new FakeProvider(request => ({ ...complete(request.purpose === "summary"
    ? JSON.stringify({ items: [{ kind: "context", text: "Conversation context.", sourceAliases: ["H1"] }] })
    : "Unexpected answer"), usage: { completeness: "UNKNOWN", semantics: "synthetic-unknown" } }));
  const f = fixture(t, { provider, pricing: { version: "test", inputMicrosPerMillion: 1000000, outputMicrosPerMillion: 1000000 } });
  const run = f.accept();
  await f.generation.execute(run.runId);
  const result = f.generation.get(f.actor, f.room.id, run.runId);
  assert.equal(result.errorCode, "USAGE_INCOMPLETE");
  assert.deepEqual(provider.calls.map(c => c.purpose), ["summary"]);
  assert.equal(result.usage[0].actualCostMicros, null);
  assert.ok(result.usage[0].reservedCostMicros > 0);
  assert.equal(result.usage[0].usage.inputTokens, undefined);
  await f.generation.execute(run.runId);
  assert.equal(provider.calls.length, 1);
});

test("MEM-3B a later Run cannot automatically repeat an unknown summary source dispatch", async (t) => {
  const provider = new FakeProvider(request => {
    if (request.purpose === "summary") throw new Error("transport outcome unknown");
    return complete("Continue with verified original history.");
  });
  const f = fixture(t, { provider });
  const first = f.accept();
  await f.generation.execute(first.runId);
  assert.equal(f.generation.get(f.actor, f.room.id, first.runId).status, "NEEDS_REVIEW");
  const next = f.accept();
  await f.generation.execute(next.runId);
  assert.equal(f.generation.get(f.actor, f.room.id, next.runId).status, "COMPLETED");
  assert.equal(provider.calls.filter(call => call.purpose === "summary").length, 1);
  assert.equal(f.app.db.prepare("SELECT state FROM app_provider_calls WHERE purpose='summary'").get()!.state, "OUTCOME_UNKNOWN");
});

for (const initial of ["off", "auto"] as const) test(`MEM-3B regeneration snapshots current settings after ${initial} mode`, async (t) => {
  const f = fixture(t);
  let persona = f.repository.getPersona(f.actor, f.room.id, f.persona.id);
  f.repository.updatePersona(f.actor, f.room.id, f.persona.id, { expectedRevision: persona.revision, summaryMode: initial });
  const first = f.accept();
  await f.generation.execute(first.runId);
  const result = f.generation.get(f.actor, f.room.id, first.runId);
  assert.equal(result.status, "COMPLETED");
  const nextMode = initial === "off" ? "auto" : "off";
  persona = f.repository.getPersona(f.actor, f.room.id, f.persona.id);
  f.repository.updatePersona(f.actor, f.room.id, f.persona.id, { expectedRevision: persona.revision, summaryMode: nextMode });
  const regen = f.generation.regenerate(f.actor, f.room.id, result.results[0].id, {
    requestId: randomUUID(), expectedRevision: result.results[0].revision,
  });
  const readMode = (id: string) => JSON.parse(String(f.app.db.prepare("SELECT request_json FROM app_generation_runs WHERE run_id=?")
    .get(id)!.request_json)).summaryModes[f.persona.id];
  assert.equal(readMode(first.runId), initial);
  assert.equal(readMode(regen.runId), nextMode);
  await f.generation.execute(regen.runId);
  assert.equal(f.generation.get(f.actor, f.room.id, regen.runId).status, "COMPLETED");
});

test("MEM-3B unknown consumer dispatch retains summary uses through Backup/Restore", async (t) => {
  const provider = new FakeProvider(request => {
    if (request.purpose === "answer") throw new Error("answer outcome unknown");
    return complete(JSON.stringify({ items: [{ kind: "context", text: "Synthetic summarized evidence.", sourceAliases: ["H1"] }] }));
  });
  const f = fixture(t, { provider });
  const temp = mkdtempSync(join(tmpdir(), "map-summary-unknown-backup-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  f.app.db.prepare("INSERT INTO auth_accounts VALUES(?,'summary-host','synthetic',1,1)").run(f.actor.actorId);
  const run = f.accept();
  await f.generation.execute(run.runId);
  assert.equal(f.generation.get(f.actor, f.room.id, run.runId).status, "NEEDS_REVIEW");
  const answer = f.app.db.prepare("SELECT call_id,state FROM app_provider_calls WHERE purpose='answer'").get()!;
  assert.equal(answer.state, "OUTCOME_UNKNOWN");
  assert.equal(f.app.db.prepare("SELECT count(*) n FROM app_rolling_summary_uses WHERE call_id=?").get(answer.call_id)!.n, 1);
  const backup = join(temp, "backup"), restored = join(temp, "restored");
  await new BackupService(f.app).backup(backup);
  await restoreBackup(backup, restored);
  const app = new AppDatabase({ root: restored });
  try {
    assert.equal(app.db.prepare("SELECT state FROM app_provider_calls WHERE call_id=?").get(answer.call_id)!.state, "OUTCOME_UNKNOWN");
    assert.equal(app.db.prepare("SELECT count(*) n FROM app_rolling_summary_uses WHERE call_id=?").get(answer.call_id)!.n, 1);
    assert.equal(app.db.prepare("SELECT count(*) n FROM app_rolling_summaries WHERE state='AVAILABLE'").get()!.n, 1);
  } finally { app.close(); }
  assert.equal(provider.calls.length, 2);
});
