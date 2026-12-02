import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { GeminiProvider } from "../server/generation/provider.ts";
import { GoogleEmbeddingProvider } from "../server/search/embedding.ts";
import { loadDataset } from "./eval/mem3/dataset.ts";
import { executeTrial } from "./eval/mem3/runner.ts";
import { EvaluationLedger } from "./eval/mem3/budget.ts";
import { createObservedFetch } from "./eval/mem3/transport.ts";
import { costsFromArtifact, type PriceSnapshot } from "./eval/mem3/costs.ts";
import { executePlan, main, trialStopReasons } from "./eval/mem3/cli.ts";
import { digest, makePlan, saveJson } from "./eval/mem3/plan.ts";

// "live" exercises the real adapters, transport observer, reservations, and
// Coordinator. Every adapter receives this mock fetch; no environment key is read.
const price: PriceSnapshot = {
  version: "transport-path-mock-v1", currency: "JPY", source: "mock-only", retrievedAt: "2026-12-01T00:00:00Z", effectiveAt: "2026-12-01T00:00:00Z",
  generation: { model: "gemini-2.5-flash-lite", inputMicrosPerMillion: 100_000, outputMicrosPerMillion: 400_000, unit: "million_tokens" },
  embedding: { model: "gemini-embedding-2", priceMicrosPerThousandTokens: 200, unit: "thousand_tokens" },
  fx: { jpyPerCurrency: "1", source: "native-JPY", referenceAt: "2026-12-01T00:00:00Z", retrievedAt: "2026-12-01T00:00:00Z" },
  taxesIncluded: false, paymentFeesIncluded: false, billingVerified: false,
};
const failures = [
  { name: "402", status: 402, reason: "PAYMENT_REQUIRED", operationState: "OUTCOME_UNKNOWN" },
  { name: "429", status: 429, reason: "RATE_OR_QUOTA_LIMIT", operationState: "OUTCOME_UNKNOWN" },
  { name: "401", status: 401, reason: "AUTHENTICATION_REJECTED", operationState: "REJECTED" },
  { name: "200 malformed body", status: 200, reason: "TRANSPORT_OUTCOME_UNKNOWN", operationState: "OUTCOME_UNKNOWN" },
] as const;
for (const failure of failures) test(`MEM-3C full Coordinator stops embedding fallback before generation after ${failure.name}`, async t => {
  const dir = mkdtempSync(join(tmpdir(), "mem3-transport-path-"));
  const ledgerDir = join(dir, "ledger"), outputRoot = join(dir, "campaign"), scenarioRoot = join(outputRoot, "environment");
  const ledger = EvaluationLedger.open({ ledgerDir, evaluationId: "mock-transport-path", mode: "live", priceSnapshot: price, limitJpy: 10 });
  ledger.registerCampaign("mock-campaign", outputRoot);
  ledger.reserve({ unitId: "mock-trial", campaignId: "mock-campaign", phase: "S2", trialId: "mock-trial", attemptId: "one", reservationJpyMicros: 5_000_000, maxPhysicalCalls: 30 });
  t.after(() => { ledger.releaseLock(); rmSync(dir, { recursive: true, force: true }); });
  const sent: Array<{ kind: "document" | "query" | "generation" }> = [];
  const fetch = createObservedFetch({ ledger, unitId: "mock-trial", fetch: async (url, init) => {
    assert.equal(new URL(String(url)).hostname, "generativelanguage.googleapis.com");
    if (String(url).endsWith(":generateContent")) {
      sent.push({ kind: "generation" });
      throw new Error("GENERATION_MUST_BE_BLOCKED_BEFORE_FETCH");
    }
    const body = JSON.parse(String(init!.body));
    const isQuery = body.content.parts[0].text.startsWith("task: search result | query:");
    sent.push({ kind: isQuery ? "query" : "document" });
    if (!isQuery) return Response.json({ embedding: { values: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0) }, usageMetadata: { promptTokenCount: 12 } });
    if (failure.status === 200) return Response.json({ embedding: { values: ["malformed"] }, usageMetadata: { promptTokenCount: 99 } });
    return new Response('{"error":{"message":"SECRET_RESPONSE_MUST_NOT_BE_LOGGED"}}', { status: failure.status });
  } });
  const dataset = loadDataset(), testCase = dataset.cases.find(c => c.category === "memory" && c.split === "dev")!;
  const options = { case: testCase, scenario: dataset.scenarios.find(s => s.id === testCase.scenarioId)!, trialId: "mock-trial", scenarioRoot,
    mode: "live" as const, model: price.generation.model, thinkingBudget: 0,
    pricing: { version: price.version, currency: price.currency, inputMicrosPerMillion: price.generation.inputMicrosPerMillion, outputMicrosPerMillion: price.generation.outputMicrosPerMillion },
    embeddingPriceMicrosPerThousandTokens: price.embedding.priceMicrosPerThousandTokens,
    arm: { memoryMode: "hybrid" as const, summaryMode: "off" as const },
    provider: new GeminiProvider({ apiKey: "SECRET_MOCK_KEY", allowedModels: [price.generation.model], fetch }),
    embeddingProvider: new GoogleEmbeddingProvider("SECRET_MOCK_KEY", fetch),
    assertCanDispatch: () => ledger.assertCanDispatch(),
    onProviderError: () => { if (!ledger.checkpoint().stop) ledger.pause("TRANSPORT_OUTCOME_UNKNOWN"); },
  };
  const artifact = await executeTrial(options);
  assert(sent.filter(s => s.kind === "document").length > 0, "real document adapter path completed before the query failure");
  assert.equal(sent.filter(s => s.kind === "query").length, 1);
  assert.equal(sent.filter(s => s.kind === "generation").length, 0, "lexical fallback must never cause a further fetch");
  assert.notEqual(artifact.status, "COMPLETED");
  assert.equal(artifact.answer, "");
  assert.equal(artifact.diagnosticOperationIds.length, 0, "no later diagnostic paid query starts");
  assert.equal(ledger.checkpoint().stop?.reason, failure.reason);
  const failedQuery = artifact.searchOperations.filter(o => o.purpose === "QUERY_EMBEDDING");
  assert.equal(failedQuery.length, 1);
  assert.equal(failedQuery[0].state, failure.operationState, "do not rewrite the existing adapter/ledger contract");
  assert.equal(failedQuery[0].estimated_cost_micros, null, "unknown Usage is not zero cost");
  assert(failedQuery[0].reserved_cost_micros > 0);
  assert(artifact.searchOperations.filter(o => o.purpose === "DOCUMENT_EMBEDDING").every(o => o.state === "SUCCEEDED" && JSON.parse(o.usage_json).completeness === "COMPLETE"));
  const database = new DatabaseSync(artifact.environment.database, { readOnly: true });
  try {
    const saved = database.prepare("SELECT state,estimated_cost_micros,reserved_cost_micros FROM search_operations WHERE operation_id=?").get(failedQuery[0].operation_id)!;
    assert.equal(saved.state, failedQuery[0].state); assert.equal(saved.estimated_cost_micros, null);
    assert.equal(database.prepare("SELECT count(*) n FROM app_context_answer_holds WHERE state='HELD'").get()!.n, 0);
  } finally { database.close(); }
  const calls = costsFromArtifact(artifact, { phase: "S2", trialId: "mock-trial", origin: artifact.environment.root });
  ledger.settle("mock-trial", { outcome: "OUTCOME_UNKNOWN", calls });
  assert(ledger.totals().confirmedJpyMicros > 0, "successful document Usage remains charged");
  assert(ledger.totals().retainedJpyMicros > 0, "unconfirmed query keeps its reservation");
  const beforeReplay = sent.length;
  assert.equal((await executeTrial(options)).runId, artifact.runId, "completed attempt evidence is reused even while campaign paused");
  assert.equal(sent.length, beforeReplay, "reopening the trial never resends the failed query");
  const checkpoint = readFileSync(join(ledgerDir, "evaluation.json"), "utf8"), evidence = JSON.stringify(artifact);
  assert(!checkpoint.includes("SECRET")); assert(!evidence.includes("SECRET"));
  assert(!checkpoint.includes("x-goog-api-key")); assert(!evidence.includes("x-goog-api-key"));
});

test("MEM-3C F4-T4 CLI persists real Coordinator query 429 independently of unknown outcome and global resume", async t => {
  const dir = mkdtempSync(join(tmpdir(), "mem3-cli-429-")), ledgerDir = join(dir, "ledger");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const originalKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "SECRET_MOCK_ONLY_NO_EXTERNAL_PROVIDER";
  t.after(() => { if (originalKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = originalKey; });
  let externalCalls = 0;
  t.mock.method(globalThis, "fetch", async () => { externalCalls++; throw new Error("EXTERNAL_PROVIDER_CALL_FORBIDDEN"); });
  const plan = makePlan({ dataset: loadDataset(), mode: "live", outputRoot: join(dir, "campaign"),
    price, model: price.generation.model, allowedModels: [price.generation.model], budgetJpy: 10, ledgerDir });
  // A one-trial mock-transport plan focuses on the already-defined hybrid arm.
  const hybrid = plan.matrix.find(trial => trial.arm.name === "memory-hybrid" && trial.split === "dev")!;
  plan.matrix = [{ ...hybrid, phase: "S1", sequence: 0 }];
  plan.planHash = digest({ ...plan, planHash: undefined });
  const planPath = join(plan.outputRoot, "plan.json"); saveJson(planPath, plan);
  const openLedger = () => EvaluationLedger.open({ ledgerDir, evaluationId: plan.evaluationId, mode: "live", priceSnapshot: price, limitJpy: 10 });
  const sent: string[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (String(url).endsWith(":generateContent")) { sent.push("generation"); throw new Error("GENERATION_MUST_NEVER_DISPATCH"); }
    const body = JSON.parse(String(init!.body)), isQuery = body.content.parts[0].text.startsWith("task: search result | query:");
    sent.push(isQuery ? "query" : "document");
    return isQuery ? new Response("{}", { status: 429 }) : Response.json({
      embedding: { values: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0) }, usageMetadata: { promptTokenCount: 12 } });
  };
  await executePlan(plan, { resume: false, mode: "live", through: "S1" }, { openLedger, fetch });
  const checkpointPath = join(plan.outputRoot, "checkpoint.json");
  const checkpoint = JSON.parse(readFileSync(checkpointPath, "utf8")), saved = checkpoint.trials[hybrid.id];
  assert.equal(saved.status, "NEEDS_REVIEW");
  assert.equal(saved.providerStopReason, "RATE_OR_QUOTA_LIMIT");
  assert.equal(saved.evaluationStopReason, "TRANSPORT_OUTCOME_UNKNOWN");
  assert.equal(saved.coordinatorErrorCode, "SEARCH_OUTCOME_UNKNOWN");
  assert.equal(saved.reservationState, "DISPATCHED");
  assert.deepEqual(sent, ["document", "document", "query"]);
  const artifact = JSON.parse(readFileSync(saved.artifact, "utf8"));
  assert.equal(artifact.errorCode, "SEARCH_OUTCOME_UNKNOWN"); assert.equal(artifact.diagnosticOperationIds.length, 0);
  await main(["report", "--plan", planPath]);
  const before = JSON.parse(readFileSync(join(plan.outputRoot, "report.json"), "utf8"));
  assert.equal(before.total.counts.providerError, 1); assert.equal(before.total.counts.outcomeUnknown, 1);
  assert.equal(before.total.counts.budgetStopped, 0);
  assert.match(readFileSync(join(plan.outputRoot, "report.md"), "utf8"), /RATE_OR_QUOTA_LIMIT/);
  const ledger = openLedger();
  let retained: number;
  try {
    assert.deepEqual(trialStopReasons(ledger.checkpoint(), saved.unitId), { providerStopReason: "RATE_OR_QUOTA_LIMIT" });
    assert.deepEqual(trialStopReasons(ledger.checkpoint(), "unrelated-trial"), {}, "global reason cannot be attributed to a different trial");
    retained = ledger.totals().retainedJpyMicros; assert(retained > 0);
  } finally { ledger.releaseLock(); }
  await executePlan(plan, { resume: true, mode: "live", through: "S1", ack: "mock quota resolved; keep original query unknown and do not retry it" }, { openLedger, fetch });
  await main(["report", "--plan", planPath]);
  const after = JSON.parse(readFileSync(join(plan.outputRoot, "report.json"), "utf8"));
  assert.equal(after.total.counts.providerError, 1); assert.equal(after.total.counts.outcomeUnknown, 1);
  const afterState = JSON.parse(readFileSync(checkpointPath, "utf8")).trials[hybrid.id];
  assert.equal(afterState.providerStopReason, "RATE_OR_QUOTA_LIMIT"); assert.equal(afterState.coordinatorErrorCode, "SEARCH_OUTCOME_UNKNOWN");
  assert.match(readFileSync(join(plan.outputRoot, "report.md"), "utf8"), /RATE_OR_QUOTA_LIMIT/);
  const resumed = openLedger();
  try { assert.equal(resumed.checkpoint().stop, null); assert.equal(resumed.totals().retainedJpyMicros, retained); }
  finally { resumed.releaseLock(); }
  assert.deepEqual(sent, ["document", "document", "query"]); assert.equal(externalCalls, 0);
  assert(!readFileSync(checkpointPath, "utf8").includes("SECRET"));
});

test("MEM-3C R2-T1/T3 completed answer retains diagnostic 429 uncertainty through read-only report after stop clears", async t => {
  const dir = mkdtempSync(join(tmpdir(), "mem3-cli-diagnostic-429-")), ledgerDir = join(dir, "ledger");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const originalKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "SECRET_MOCK_ONLY_NO_EXTERNAL_PROVIDER";
  t.after(() => { if (originalKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = originalKey; });
  let externalCalls = 0;
  t.mock.method(globalThis, "fetch", async () => { externalCalls++; throw new Error("EXTERNAL_PROVIDER_CALL_FORBIDDEN"); });
  const plan = makePlan({ dataset: loadDataset(), mode: "live", outputRoot: join(dir, "campaign"),
    price, model: price.generation.model, allowedModels: [price.generation.model], budgetJpy: 10, ledgerDir });
  const hybrid = plan.matrix.find(trial => trial.arm.name === "memory-hybrid" && trial.split === "dev")!;
  plan.matrix = [{ ...hybrid, phase: "S1", sequence: 0 }];
  plan.planHash = digest({ ...plan, planHash: undefined });
  const planPath = join(plan.outputRoot, "plan.json"); saveJson(planPath, plan);
  const openLedger = () => EvaluationLedger.open({ ledgerDir, evaluationId: plan.evaluationId, mode: "live", priceSnapshot: price, limitJpy: 10 });
  const sent: string[] = [], answer = "承認済みの原文を確認しました。";
  let queries = 0;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    assert.equal(new URL(String(url)).hostname, "generativelanguage.googleapis.com");
    if (String(url).endsWith(":generateContent")) {
      sent.push("answer");
      return Response.json({ candidates: [{ content: { role: "model", parts: [{ text: answer }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 } });
    }
    const body = JSON.parse(String(init!.body)), isQuery = body.content.parts[0].text.startsWith("task: search result | query:");
    if (isQuery) queries++;
    sent.push(!isQuery ? "document" : queries === 1 ? "normal-query" : "diagnostic-query");
    if (queries === 2) return new Response("{}", { status: 429 });
    return Response.json({ embedding: { values: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0) }, usageMetadata: { promptTokenCount: 12 } });
  };
  await executePlan(plan, { resume: false, mode: "live", through: "S1" }, { openLedger, fetch });
  const expectedSends = ["document", "document", "normal-query", "answer", "diagnostic-query"];
  assert.deepEqual(sent, expectedSends);
  const checkpointPath = join(plan.outputRoot, "checkpoint.json"), ledgerPath = join(ledgerDir, "evaluation.json");
  const saved = JSON.parse(readFileSync(checkpointPath, "utf8")).trials[hybrid.id];
  assert.equal(saved.status, "COMPLETED"); assert.equal(saved.providerStopReason, "RATE_OR_QUOTA_LIMIT");
  assert.equal(saved.evaluationStopReason, "TRANSPORT_OUTCOME_UNKNOWN"); assert.equal(saved.reservationState, "DISPATCHED");
  assert.equal(saved.coordinatorErrorCode, undefined, "diagnostic failure must not replace the successful answer's result");
  const artifact = JSON.parse(readFileSync(saved.artifact, "utf8"));
  assert.equal(artifact.status, "COMPLETED"); assert.equal(artifact.answer, answer);
  assert.equal(artifact.diagnosticOperationIds.length, 1);
  const diagnostic = artifact.searchOperations.find(operation => operation.operation_id === artifact.diagnosticOperationIds[0]);
  assert.equal(diagnostic.purpose, "QUERY_EMBEDDING"); assert.equal(diagnostic.state, "OUTCOME_UNKNOWN");
  assert.equal(diagnostic.estimated_cost_micros, null); assert.equal(diagnostic.usage_json, null);
  assert(diagnostic.reserved_cost_micros > 0);
  const unitBefore = JSON.parse(readFileSync(ledgerPath, "utf8")).units[saved.unitId];
  assert.equal(unitBefore.status, "OUTCOME_UNKNOWN"); assert.equal(unitBefore.uncertainCalls, 1); assert(unitBefore.retainedJpyMicros > 0);
  const assertReport = async () => {
    await main(["report", "--plan", planPath]);
    const report = JSON.parse(readFileSync(join(plan.outputRoot, "report.json"), "utf8"));
    for (const [key, value] of Object.entries({ planned: 1, completed: 1, failed: 0, providerError: 1, outcomeUnknown: 1 })) assert.equal(report.total.counts[key], value, key);
    assert.equal(report.total.stops.provider.RATE_OR_QUOTA_LIMIT, 1);
    assert.equal(report.total.stops.evaluation.TRANSPORT_OUTCOME_UNKNOWN, 1);
    const markdown = readFileSync(join(plan.outputRoot, "report.md"), "utf8");
    assert.match(markdown, /\|all\|all\|all\|all\|live\|1\|1\|0\|/);
    assert.match(markdown, /\|all \/ all \/ all \/ all \/ live\|0\|1\|1\|0\|/);
    assert.match(markdown, /RATE_OR_QUOTA_LIMIT\|TRANSPORT_OUTCOME_UNKNOWN/);
  };
  await assertReport();
  const ledger = openLedger();
  try {
    assert.equal(ledger.checkpoint().stop?.reason, "RATE_OR_QUOTA_LIMIT");
    ledger.resume("mock quota resolved; retain unknown diagnostic attempt without resending it");
    assert.equal(ledger.checkpoint().stop, null);
    assert.deepEqual(ledger.checkpoint().units[saved.unitId], unitBefore);
  } finally { ledger.releaseLock(); }
  const evidenceFiles = [saved.artifact, checkpointPath, ledgerPath, join(plan.outputRoot, "cost-checkpoint.json")];
  const bytesBeforeReport = evidenceFiles.map(path => readFileSync(path));
  await assertReport();
  evidenceFiles.forEach((path, index) => assert.deepEqual(readFileSync(path), bytesBeforeReport[index], `offline report must not modify ${path}`));
  assert.deepEqual(sent, expectedSends); assert.equal(externalCalls, 0);
  assert(!readFileSync(checkpointPath, "utf8").includes("SECRET"));
});
