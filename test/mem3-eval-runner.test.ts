import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { loadDataset, resolveGold } from "./eval/mem3/dataset.ts";
import { executeTrial } from "./eval/mem3/runner.ts";
import { appFixture } from "./app-data-fixture.ts";
import { GenerationCoordinator } from "../server/generation/coordinator.ts";
import { FakeProvider } from "../server/generation/provider.ts";
import { requestIndexUpdate, shutdownIndexWorkers } from "../server/search/index.ts";

const pricing = { version: "synthetic-v1", currency: "USD", inputMicrosPerMillion: 300_000, outputMicrosPerMillion: 2_500_000 };
const dataset = loadDataset();
for (const category of ["memory", "archive", "date", "correction", "insufficient"] as const) test(`MEM-3C actual generation and AI search path ${category}, no network`, async t => {
  const root = mkdtempSync(join(tmpdir(), "mem3-runner-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const c = dataset.cases.find(c => c.category === category)!;
  const artifact = await executeTrial({ case: c, scenario: dataset.scenarios.find(s => s.id === c.scenarioId)!, trialId: c.id, scenarioRoot: root,
    mode: "synthetic", model: "synthetic", pricing, arm: { memoryMode: "lexical", summaryMode: c.execution.summaryMode },
    fetch: async () => { throw new Error("TEST_NETWORK_FORBIDDEN"); } });
  assert.equal(artifact.status, "COMPLETED", artifact.errorCode);
  assert(artifact.providerCalls.some(c => c.purpose === "answer"));
  assert(artifact.answer.length);
  assert(artifact.searches.every(s => s.request.limit === 5 && s.actual.results.length <= 5 && s.diagnostic && s.diagnostic.results.length <= 10), JSON.stringify(artifact.searches));
  assert(artifact.searches.every(s => s.diagnosticRunId !== artifact.runId));
  const db = new DatabaseSync(artifact.environment.database, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT COUNT(*) n FROM app_context_answer_holds WHERE state='HELD'").get()!.n, 0);
    const main = db.prepare("SELECT request_json,accepted_at FROM app_generation_runs WHERE run_id=?").get(artifact.runId)!;
    for (const search of artifact.searches) {
      const diagnostic = db.prepare("SELECT request_json,accepted_at,state FROM app_generation_runs WHERE run_id=?").get(search.diagnosticRunId)!;
      assert.equal(diagnostic.state, "COMPLETED");
      assert.equal(diagnostic.request_json, main.request_json, "same actor, Persona, original input revision and seq ceiling");
      assert.equal(diagnostic.accepted_at, main.accepted_at, "same civil reference time");
    }
  } finally { db.close(); }
  resolveGold(c, artifact.resolvedSources);
  assert(!JSON.stringify(artifact.providerInputs).includes("prohibitedAssertions"));
});

test("MEM-3C fixed-prefix summary generates, reuses, then invalidates with raw originals protected from arm contamination", async t => {
  const root = mkdtempSync(join(tmpdir(), "mem3-summary-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = dataset.cases.find(c => c.category === "summary")!;
  const cases = dataset.cases.filter(c => c.scenarioId === first.scenarioId), scenario = dataset.scenarios.find(s => s.id === first.scenarioId)!;
  const arms: Record<string, any[]> = {};
  for (const summaryMode of ["auto", "off"] as const) {
    arms[summaryMode] = [];
    for (const c of cases) {
      const options = { case: c, scenario, trialId: c.id, scenarioRoot: join(root, summaryMode), mode: "synthetic" as const, model: "synthetic", pricing,
        arm: { memoryMode: "lexical" as const, summaryMode } };
      const artifact = await executeTrial(options); arms[summaryMode].push(artifact);
      assert.equal(artifact.status, "COMPLETED", artifact.errorCode);
      resolveGold(c, artifact.resolvedSources);
      assert.deepEqual(await executeTrial(options), artifact, "completed replay returns saved result without send");
    }
  }
  assert.equal(arms.auto[0].providerCalls.filter((c: any) => c.purpose === "summary").length, 1);
  assert.equal(arms.auto[1].providerCalls.filter((c: any) => c.purpose === "summary").length, 0);
  assert.equal(arms.auto[2].providerCalls.filter((c: any) => c.purpose === "summary").length, 1);
  assert(arms.auto[1].supplied.some((s: any) => s.via === "summary"));
  for (const fact of first.gold.facts) for (const evidence of fact.evidence.flatMap(g => g.sources)) {
    const source = arms.auto[0].resolvedSources.find((s: any) => s.logicalId === evidence.logicalId && s.revision === evidence.revision)!;
    const call = arms.auto[0].providerCalls.find((c: any) => c.purpose === "summary");
    const compressed = JSON.parse(call.manifest_json).summaryGeneration.sources;
    assert(compressed.some((s: any) => s.id === source.ref.messageId), "required fact really entered compressed block");
    assert(!arms.auto[0].supplied.some((s: any) => s.via === "history" && s.ref?.messageId === source.ref.messageId), "fact is not merely protected raw history");
  }
  for (let i = 0; i < cases.length; i++) {
    assert.equal(arms.auto[i].inputDigest, arms.off[i].inputDigest);
    assert.equal(arms.auto[i].rawHistoryDigest, arms.off[i].rawHistoryDigest, "actual selected uncompressed history matches between arms");
  }
  for (const artifact of arms.off) assert.equal(artifact.providerCalls.filter((c: any) => c.purpose === "summary").length, 0);
});

test("MEM-3C hybrid records real search operations and diagnostic holds separately without network", async t => {
  const root = mkdtempSync(join(tmpdir(), "mem3-hybrid-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const c = dataset.cases.find(c => c.category === "memory")!;
  const artifact = await executeTrial({ case: c, scenario: dataset.scenarios.find(s => s.id === c.scenarioId)!, trialId: "hybrid-" + c.id, scenarioRoot: root,
    mode: "synthetic", model: "synthetic", pricing, arm: { memoryMode: "hybrid", summaryMode: "off" },
    fetch: async () => { throw new Error("TEST_NETWORK_FORBIDDEN"); } });
  assert.equal(artifact.status, "COMPLETED", artifact.errorCode);
  assert(artifact.indexOperationIds.length > 0);
  assert(artifact.diagnosticOperationIds.length > 0, JSON.stringify(artifact.searches));
  assert(artifact.searches[0].actual.methods.includes("dense"), JSON.stringify(artifact.searches[0].actual));
  assert(artifact.searchOperations.some(o => o.purpose === "QUERY_EMBEDDING" && !artifact.diagnosticOperationIds.includes(o.operation_id)));
  assert(artifact.searchOperations.every(o => JSON.parse(o.usage_json).completeness === "COMPLETE"));
});

test("MEM-3C refuses an unbound operational database without modifying its bytes", async t => {
  const root = mkdtempSync(join(tmpdir(), "mem3-protected-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "app"));
  const path = join(root, "app", "app-data.sqlite"), original = Buffer.from("USER DATABASE MUST NOT BE OPENED OR MIGRATED");
  writeFileSync(path, original);
  const c = dataset.cases[0];
  await assert.rejects(executeTrial({ case: c, scenario: dataset.scenarios.find(s => s.id === c.scenarioId)!, trialId: c.id, scenarioRoot: root,
    mode: "synthetic", model: "synthetic", pricing, arm: { memoryMode: "lexical", summaryMode: "off" } }), /EVALUATION_ENVIRONMENT_ALREADY_EXISTS/);
  assert.deepEqual(readFileSync(path), original);
});

test("MEM-3C ranking observer receives an immutable copy and cannot change packing", async t => {
  const f = appFixture();
  f.repository.updatePersona(f.actor, f.room.id, f.persona.id, { expectedRevision: 1, historyWindow: 1, pinFirstMessage: false });
  const original = f.repository.appendMessage(f.actor, f.room.id, { role: "user", content: "観測用契約の上限は12人です。" });
  await requestIndexUpdate(f.app, f.policy, f.actor, f.room.id, { force: true });
  let observations = 0;
  const provider = new FakeProvider(), generation = new GenerationCoordinator(f.app, f.repository, f.policy, {
    provider, defaultModel: "synthetic", hooks: { observeContextSearch(event) {
      observations++; assert.equal(event.request.limit, 5);
      assert(Object.isFrozen(event)); assert(Object.isFrozen(event.response.results));
      assert.throws(() => event.response.results.splice(0));
      assert(!JSON.stringify(event).includes("apiKey"));
    } },
  });
  t.after(async () => { await generation.shutdown(); await f.generation.shutdown(); await shutdownIndexWorkers(f.app); f.dispose(); });
  const accepted = generation.accept(f.actor, f.room.id, { requestId: randomUUID(), expectedRoomRevision: f.room.revision,
    content: "観測用契約の上限を確認して", context: { mode: "archive" }, recipient: { type: "all" } });
  await generation.execute(accepted.runId);
  assert.equal(generation.get(f.actor, f.room.id, accepted.runId).status, "COMPLETED");
  assert.equal(observations, 1); assert.equal(provider.calls.length, 1);
  const call = f.app.db.prepare("SELECT manifest_json FROM app_provider_calls WHERE run_id=? AND purpose='answer'").get(accepted.runId)!;
  assert(JSON.parse(String(call.manifest_json)).retrieval.sources.some((s: any) => s.citation.messageId === original.id));
});
