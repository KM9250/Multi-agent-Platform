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
