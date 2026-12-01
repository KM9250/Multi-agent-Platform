import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import { loadDataset, resolveGold, contentHash, validateDataset } from "./eval/mem3/dataset.ts";
import { executeTrial } from "./eval/mem3/runner.ts";
import { artifactToScoringTrial, createTrialAnnotationTemplate } from "./eval/mem3/scoring.ts";
import { makePlan, readPlan, saveJson } from "./eval/mem3/plan.ts";
import { main } from "./eval/mem3/cli.ts";
import type { PriceSnapshot } from "./eval/mem3/costs.ts";
import { SCORER_VERSION } from "./eval/mem3/annotations.ts";
import { REPORT_VERSION } from "./eval/mem3/reports.ts";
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
  resolveGold(c, artifact.resolvedSources, dataset.scenarios.find(s => s.id === c.scenarioId)!);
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
      resolveGold(c, artifact.resolvedSources, dataset.scenarios.find(s => s.id === c.scenarioId)!);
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

// F-03: selected dataset execution and saved-plan-only offline rescoring.
const customDatasetPrice: PriceSnapshot = {
  version: "custom-dataset-offline-v1", currency: "JPY", source: "synthetic-only",
  retrievedAt: "2026-12-01T00:00:00+09:00", effectiveAt: "2026-12-01T00:00:00+09:00",
  generation: { model: "synthetic", inputMicrosPerMillion: 0, outputMicrosPerMillion: 0, unit: "million_tokens" },
  embedding: { model: "synthetic", priceMicrosPerThousandTokens: 0, unit: "thousand_tokens" },
  fx: { jpyPerCurrency: "1", source: "native-JPY", referenceAt: "2026-12-01T00:00:00+09:00", retrievedAt: "2026-12-01T00:00:00+09:00" },
  taxesIncluded: false, paymentFeesIncluded: false, billingVerified: false,
};
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
for (const renameScenario of [false, true]) test(`MEM-3C F3 custom source suffix${renameScenario ? " and renamed scenario" : ""} runs and rescoring survives removal of original file`, async t => {
  const root = mkdtempSync(join(tmpdir(), "mem3-custom-dataset-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const customFile = join(root, "selected-dataset.json"), dataset = loadDataset();
  const testCase = dataset.cases.find(c => c.id === "M01")!, originalScenarioId = testCase.scenarioId;
  const scenario = dataset.scenarios.find(s => s.id === originalScenarioId)!;
  const beforeGold = structuredClone(testCase.gold), primary = scenario.sources[0];
  primary.text += " 補足メモ。";
  if (renameScenario) {
    scenario.id = "custom-memory-scenario";
    for (const c of dataset.cases.filter(c => c.scenarioId === originalScenarioId)) {
      c.scenarioId = scenario.id; c.execution.room = scenario.id;
    }
    assert(!loadDataset().scenarios.some(s => s.id === scenario.id));
  }
  assert.deepEqual(testCase.gold, beforeGold, "unrelated suffix and rename do not change Gold ranges, quotes or labels");
  assert.equal(validateDataset(dataset).total, 60);
  writeFileSync(customFile, JSON.stringify(dataset));
  const selected = loadDataset(customFile);
  const plan = makePlan({ dataset: selected, mode: "synthetic", outputRoot: join(root, "output"), price: customDatasetPrice, model: "synthetic", allowedModels: ["synthetic"] });
  assert.equal(plan.matrix.length, 106, "standard finite matrix is retained");
  const plannedTrial = plan.matrix.find(trial => trial.caseId === testCase.id && trial.arm.name === "baseline")!;
  const planPath = join(plan.outputRoot, "plan.json"), artifactPath = join(plan.outputRoot, "trial.json");
  saveJson(planPath, plan);
  let externalCalls = 0;
  const priorFetch = globalThis.fetch;
  globalThis.fetch = async () => { externalCalls++; throw new Error("EXTERNAL_PROVIDER_FORBIDDEN"); };
  try {
    const selectedCase = plan.dataset.cases.find(c => c.id === plannedTrial.caseId)!;
    const selectedScenario = plan.dataset.scenarios.find(s => s.id === plannedTrial.scenarioId)!;
    const artifact = await executeTrial({ case: selectedCase, scenario: selectedScenario, trialId: plannedTrial.id,
      scenarioRoot: join(plan.outputRoot, "environment"), mode: "synthetic", model: "synthetic", arm: plannedTrial.arm,
      pricing: { version: customDatasetPrice.version, currency: customDatasetPrice.currency, inputMicrosPerMillion: 0, outputMicrosPerMillion: 0 },
      fetch: globalThis.fetch });
    assert.equal(artifact.status, "COMPLETED", artifact.errorCode);
    assert.equal(artifact.providerCalls.filter(c => c.purpose === "answer").length, 1,
      "both pre-send and accepted-input Gold checks passed before synthetic generation");
    assert.equal(artifact.scenarioId, scenario.id);
    const source = artifact.resolvedSources.find(s => s.logicalId === primary.logicalId && s.revision === primary.revision)!;
    assert.equal(source.text, primary.text);
    assert.equal(source.ref.target, "memory");
    if (source.ref.target === "memory") assert.equal(source.ref.bodyDigest, sha256(primary.text));
    assert(artifact.resolvedSources.some(s => s.logicalId === "@input" && s.text === testCase.question));
    saveJson(artifactPath, artifact);
    saveJson(join(plan.outputRoot, "checkpoint.json"), { version: "mem3-execution-v1", planHash: plan.planHash,
      trials: { [plannedTrial.id]: { status: artifact.status, artifact: artifactPath, unitId: "offline-trial",
        startedAt: artifact.startedAt, completedAt: artifact.completedAt } }, phases: {}, heldoutHistory: [] });
    const checkpointBefore = readFileSync(join(plan.outputRoot, "checkpoint.json"), "utf8");
    const artifactBefore = readFileSync(artifactPath, "utf8");
    const binding = { dataset: plan.dataset, datasetVersion: plan.dataset.version, datasetHash: plan.datasetHash };
    const scoringTrial = artifactToScoringTrial(artifact, binding);
    const annotation = createTrialAnnotationTemplate(scoringTrial);
    const annotationPath = join(plan.outputRoot, "annotations", `${plannedTrial.id}.json`);
    saveJson(annotationPath, annotation);
    await main(["score", "--plan", planPath]);
    const before = readFileSync(join(plan.outputRoot, "scores.json"), "utf8");
    const firstScores = JSON.parse(before);
    assert.equal(firstScores.scores.length, 1);
    assert.equal(firstScores.scorerVersion, SCORER_VERSION);
    assert.equal(firstScores.reportVersion, REPORT_VERSION);
    assert.equal(firstScores.datasetVersion, plan.dataset.version);
    assert.equal(firstScores.datasetHash, plan.datasetHash);
    assert.equal(firstScores.planHash, plan.planHash);
    assert.match(firstScores.processingCodeCommit, /^[a-f0-9]{40}$/);
    assert.match(firstScores.processingCodeHash, /^[a-f0-9]{64}$/);
    rmSync(customFile);
    assert.equal(existsSync(customFile), false);
    assert.throws(() => loadDataset(customFile), /ENOENT/);
    const saved = readPlan(planPath);
    assert.equal(saved.datasetHash, contentHash(saved.dataset));
    await main(["score", "--plan", planPath]);
    const rescored = JSON.parse(readFileSync(join(plan.outputRoot, "scores.json"), "utf8"));
    assert.deepEqual(rescored.scores, firstScores.scores,
      "saved plan.dataset + artifact + same annotation/scorer reproduces identical offline scores");
    const scoreHistory = join(plan.outputRoot, "analysis-history", "scores.json");
    assert(readdirSync(scoreHistory).some(name => readFileSync(join(scoreHistory, name), "utf8") === before),
      "re-scoring preserves the previous complete score file with its original provenance");
    assert.equal(readFileSync(annotationPath, "utf8"), JSON.stringify(annotation, null, 2) + "\n");
    const templateName = `annotation-templates/${plannedTrial.id}.json`;
    saveJson(join(plan.outputRoot, templateName), { version: "old-template-canary", note: "previous review packet must survive" });
    const oldTemplate = readFileSync(join(plan.outputRoot, templateName), "utf8");
    await main(["score", "--plan", planPath, "--annotations", join(root, "absent-annotations")]);
    const templateHistory = join(plan.outputRoot, "analysis-history", templateName);
    assert(readdirSync(templateHistory).some(name => readFileSync(join(templateHistory, name), "utf8") === oldTemplate));
    assert.equal(JSON.parse(readFileSync(join(plan.outputRoot, templateName), "utf8")).scorerVersion, SCORER_VERSION);
    assert.equal(readFileSync(join(plan.outputRoot, "checkpoint.json"), "utf8"), checkpointBefore);
    assert.equal(readFileSync(artifactPath, "utf8"), artifactBefore);
    assert.equal(externalCalls, 0);

    // F3-T4: selecting custom data never relaxes artifact identity or source proof.
    assert.throws(() => artifactToScoringTrial(artifact, { ...binding, datasetHash: "0".repeat(64) }), /DATASET_BINDING/);
    assert.throws(() => artifactToScoringTrial(artifact, { ...binding, dataset: undefined as any }), /DATASET_BINDING/);
    const wrongText = structuredClone(artifact); wrongText.resolvedSources[0].text += " 別の本文";
    assert.throws(() => artifactToScoringTrial(wrongText, binding), /content\/target mismatch/);
    const wrongDigest = structuredClone(artifact), wrongRef = wrongDigest.resolvedSources[0].ref;
    if (wrongRef.target === "memory") wrongRef.bodyDigest = "0".repeat(64); else wrongRef.segmentDigest = "0".repeat(64);
    assert.throws(() => artifactToScoringTrial(wrongDigest, binding), /digest mismatch/);
    const wrongRevision = structuredClone(artifact); wrongRevision.resolvedSources[0].ref.version++;
    assert.throws(() => artifactToScoringTrial(wrongRevision, binding), /revision mismatch/);
    assert.throws(() => artifactToScoringTrial({ ...artifact, scenarioId: "different-scenario" }, binding), /CASE_BINDING/);
    const missingScenario = structuredClone(plan.dataset);
    missingScenario.scenarios = missingScenario.scenarios.filter(s => s.id !== selectedScenario.id);
    assert.throws(() => artifactToScoringTrial(artifact, { ...binding, dataset: missingScenario, datasetHash: contentHash(missingScenario) }), /SCENARIO_BINDING/);
    assert.throws(() => resolveGold(selectedCase, artifact.resolvedSources, undefined as any), /unresolved scenario/);
    assert.throws(() => resolveGold(selectedCase, artifact.resolvedSources, { ...selectedScenario, id: "different-scenario" }), /unresolved scenario/);
    assert.throws(() => resolveGold(selectedCase, artifact.resolvedSources, { ...selectedScenario, split: "heldout" }), /unresolved scenario/);
    assert.throws(() => resolveGold({ ...selectedCase, execution: { ...selectedCase.execution, room: "different-room" } }, artifact.resolvedSources, selectedScenario), /unresolved scenario/);
  } finally { globalThis.fetch = priorFetch; }
});
