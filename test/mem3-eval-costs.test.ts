import test from "node:test";
import assert from "node:assert/strict";
import { aggregateCosts, decimalRatio, embeddingCostMicros, generationCostMicros, nativeMicrosToJpyMicros, priceSnapshotHash, validatePriceSnapshot, type PhysicalCostRecord, type PriceSnapshot } from "./eval/mem3/costs.ts";

export const price: PriceSnapshot = {
  version: "test-usd-price-v1", currency: "USD", source: "https://example.invalid/official-price", retrievedAt: "2026-12-01T09:00:00+09:00", effectiveAt: "2026-12-01T00:00:00Z",
  generation: { model: "gemini-2.5-flash-lite", inputMicrosPerMillion: 100_000, outputMicrosPerMillion: 400_000, unit: "million_tokens" },
  embedding: { model: "gemini-embedding-2", priceMicrosPerThousandTokens: 200, unit: "thousand_tokens" },
  fx: { jpyPerCurrency: "159.638333027355", source: "https://example.invalid/ecb", referenceAt: "2026-11-30T00:00:00Z", retrievedAt: "2026-12-01T09:00:00+09:00" },
  taxesIncluded: false, paymentFeesIncluded: false, billingVerified: false,
};
const record = (extra: Partial<PhysicalCostRecord> = {}): PhysicalCostRecord => ({ origin: "db-one", id: "call-one", kind: "generation", purpose: "summary", phase: "S1", trialId: "trial-one", state: "COMPLETED",
  usage: { completeness: "COMPLETE", inputTokens: 10, outputTokens: 5, totalTokens: 15, semantics: "test" }, calculatedCostMicros: 3, reservedCostMicros: 1000, dispatched: true, ...extra });

test("MEM3 generation includes thoughts, uses per million, and leaves cache undiscounted as current host", () => {
  const usage = { completeness: "COMPLETE" as const, inputTokens: 1_000_000, outputTokens: 100_000, thoughtsTokens: 50_000, cachedInputTokens: 900_000, totalTokens: 1_150_000, semantics: "test" };
  assert.equal(generationCostMicros(usage, price.generation), 160_000);
  assert.equal(generationCostMicros({ ...usage, inputTokens: 1, outputTokens: 1, thoughtsTokens: 0, totalTokens: 2, cachedInputTokens: 0 }, price.generation), 1);
  assert.throws(() => generationCostMicros({ ...usage, totalTokens: 1 }, price.generation), /USAGE_TOTAL_MISMATCH/);
});
test("MEM3 embedding uses per thousand and rejects silently exchanged units", () => {
  assert.equal(embeddingCostMicros({ completeness: "COMPLETE", quantity: 1000, unit: "input_token" }, price.embedding), 200);
  assert.equal(embeddingCostMicros({ completeness: "COMPLETE", quantity: 1, unit: "input_token" }, price.embedding), 1);
  assert.throws(() => embeddingCostMicros({ completeness: "COMPLETE", quantity: 1000, unit: "input_token" }, { ...price.embedding, unit: "million_tokens" } as any), /EMBEDDING_PRICE_UNIT/);
  assert.throws(() => generationCostMicros({ completeness: "UNKNOWN", semantics: "test" }, { ...price.generation, unit: "thousand_tokens" } as any), /GENERATION_PRICE_UNIT/);
});
test("MEM3 absent or partial Usage is not manufactured as zero cost", () => {
  assert.equal(generationCostMicros({ completeness: "PARTIAL", inputTokens: 100, semantics: "test" }, price.generation), null);
  assert.equal(embeddingCostMicros({ completeness: "UNKNOWN", unit: "input_token" }, price.embedding), null);
  const total = aggregateCosts([record({ usage: null, calculatedCostMicros: null, state: "OUTCOME_UNKNOWN" })], price);
  assert.equal(total.confirmedJpyMicros, 0); assert.equal(total.uncertainCalls, 1); assert.ok(total.retainedJpyMicros > 0);
});
test("MEM3 FX retains sub-yen precision and JPY must use one", () => {
  assert.equal(nativeMicrosToJpyMicros(1_000_000, price), 159_638_334);
  assert.equal(nativeMicrosToJpyMicros(1, price), 160);
  assert.equal(nativeMicrosToJpyMicros(123, { ...price, currency: "JPY", fx: { ...price.fx, jpyPerCurrency: "1" } }), 123);
  assert.throws(() => nativeMicrosToJpyMicros(1, { ...price, currency: "JPY" }), /JPY_FX_MUST_BE_ONE/);
  assert.throws(() => decimalRatio("NaN")); assert.throws(() => decimalRatio("0"));
});
test("MEM3 physical origin dedupes reuse/snapshot/rescore without omitting rejected summary or diagnosis", () => {
  const first = record(), duplicate = { ...first, phase: "S2", trialId: "clone" };
  const diagnostic = record({ id: "query", kind: "embedding", purpose: "QUERY_EMBEDDING", calculatedCostMicros: 2, diagnostic: true });
  const rejected = record({ id: "bad-summary", state: "INVALID" });
  const total = aggregateCosts([first, duplicate, diagnostic, rejected], price);
  assert.equal(total.physicalCalls, 3); assert.equal(total.byPurpose.summary.calls, 2); assert.ok(total.diagnosticJpyMicros > 0);
  assert.equal(total.billingActual, "UNRECONCILED");
  assert.throws(() => aggregateCosts([first, { ...first, calculatedCostMicros: 30 }], price), /PHYSICAL_COST_CONFLICT/);
  assert.equal(aggregateCosts([first, { ...first, origin: "other-db" }], price).physicalCalls, 2);
});
test("MEM3 price snapshot requires version, unit, timestamps with zones and stable digest", () => {
  validatePriceSnapshot(price);
  assert.equal(priceSnapshotHash(price), priceSnapshotHash(JSON.parse(JSON.stringify(price))));
  assert.throws(() => validatePriceSnapshot({ ...price, effectiveAt: "2026-12-01T00:00:00" }), /PRICE_TIMEZONE_REQUIRED/);
  assert.throws(() => validatePriceSnapshot({ ...price, version: "" }), /INVALID_PRICE_SNAPSHOT/);
});

test("MEM3 collector takes provider/search SQL originals and never adds producerUsage or duplicate receipts", async () => {
  const { costsFromArtifact } = await import("./eval/mem3/costs.ts");
  const row = { call_id: "a", purpose: "summary", state: "INVALID", usage_json: JSON.stringify({ completeness: "COMPLETE", inputTokens: 10, outputTokens: 2, semantics: "test" }), usage_state: "COMPLETE", actual_cost_micros: 2, reserved_cost_micros: 100, dispatched_at: 1 };
  const artifact: any = { providerCalls: [row, row], generationReceipts: [{ call_id: "a" }, { call_id: "a" }], producerUsage: { actualCostMicros: 999 }, searchOperations: [
    { operation_id: "query", purpose: "QUERY_EMBEDDING", state: "OUTCOME_UNKNOWN", usage_json: null, estimated_cost_micros: null, reserved_cost_micros: 100, dispatched_at: 2 },
    { operation_id: "unsent", purpose: "DOCUMENT_EMBEDDING", state: "REJECTED", usage_json: null, estimated_cost_micros: 0, reserved_cost_micros: 100, dispatched_at: null },
  ], diagnosticOperationIds: ["query"] };
  const collected = costsFromArtifact(artifact, { origin: "original-db", phase: "S2", trialId: "t" });
  assert.equal(collected.length, 3); assert.equal(collected[0].calculatedCostMicros, 2);
  assert.equal(collected[1].calculatedCostMicros, null); assert.equal(collected[1].usage, null); assert.equal(collected[1].diagnostic, true);
  assert.equal(collected[2].dispatched, false);
  const totals = aggregateCosts(collected, price); assert.equal(totals.physicalCalls, 2); assert.equal(totals.uncertainCalls, 1);
});

// Audit fixtures below are mock yen amounts only. They never represent paid API charges.
const reportPrice: PriceSnapshot = { ...price, currency: "JPY", fx: { ...price.fx, jpyPerCurrency: "1" } };
const reportPlan = { trialId: "audit", caseId: "c", category: "summary" as const, split: "dev" as const, arm: "auto", phase: "S2", mode: "synthetic" as const, status: "COMPLETED" };
function auditCall(id: string, yen: number, extra: Partial<PhysicalCostRecord> = {}): PhysicalCostRecord {
  return record({ id, purpose: "answer", calculatedCostMicros: yen * 1_000_000, reservedCostMicros: yen * 1_000_000, ...extra });
}

test("F2-T1 mock runtime5/index7/diagnostic5 remain distinct and reconcile to17 in trial/group/total JSON and Markdown", async () => {
  const { costBreakdownFromUnit } = await import("./eval/mem3/costs.ts");
  const { buildReport, reportMarkdown } = await import("./eval/mem3/reports.ts");
  const unit = { calls: [auditCall("answer", 3), auditCall("query", 2, { kind: "embedding", purpose: "QUERY_EMBEDDING" }),
    auditCall("document", 7, { kind: "embedding", purpose: "DOCUMENT_EMBEDDING" }), auditCall("diagnostic", 5, { kind: "embedding", purpose: "QUERY_EMBEDDING", diagnostic: true })],
    confirmedJpyMicros: 17_000_000, retainedJpyMicros: 0, uncertainCalls: 0 };
  const before = structuredClone(unit), breakdown = costBreakdownFromUnit(unit, reportPrice);
  const report = buildReport([{ ...reportPlan, costBreakdown: breakdown }], []);
  for (const costs of [report.rows[0].costs, report.total.costs, report.trials[0].costBreakdown]) {
    assert.deepEqual([costs.buckets.runtime.confirmedJpyMicros, costs.buckets.indexing.confirmedJpyMicros, costs.buckets.diagnostic.confirmedJpyMicros, costs.buckets.unclassified.confirmedJpyMicros], [5_000_000, 7_000_000, 5_000_000, 0]);
    assert.equal(costs.confirmedJpyMicros, 17_000_000);
  }
  assert.equal(report.total.costs.byPurpose["diagnostic:QUERY_EMBEDDING"].confirmedJpyMicros, 5_000_000);
  assert.match(reportMarkdown(report), /\|¥5\.000000\|¥7\.000000\|¥5\.000000\|¥0\.000000\|¥17\.000000\|/);
  assert.match(reportMarkdown(report), /trial別費用内訳/);
  assert.deepEqual(unit, before, "report derivation never changes amounts, reservations or ledger state");
  assert.throws(() => costBreakdownFromUnit({ ...unit, confirmedJpyMicros: 16_000_000 }, reportPrice), /UNIT_COST_TOTAL_MISMATCH/);
});
test("F2-T2 duplicate physical calls, receipts and producerUsage do not inflate categories; diagnostic wins over indexing", async () => {
  const { costsFromArtifact, costBreakdownFromUnit, costCategory } = await import("./eval/mem3/costs.ts");
  const row = { operation_id: "both", purpose: "DOCUMENT_EMBEDDING", state: "SUCCEEDED", usage_json: JSON.stringify({ completeness: "COMPLETE", unit: "input_token", quantity: 50 }), estimated_cost_micros: 7_000_000, reserved_cost_micros: 7_000_000, dispatched_at: 1 };
  const artifact: any = { searchOperations: [row, row], diagnosticOperationIds: ["both"], indexOperationIds: ["both"], generationReceipts: [{ call_id: "producer" }], producerUsage: { actualCostMicros: 50_000_000 } };
  const calls = costsFromArtifact(artifact, { origin: "original-snapshot", phase: "S2", trialId: "trial" });
  const copied = { ...calls[0], trialId: "cloned-trial", phase: "S4" };
  const cost = costBreakdownFromUnit({ calls: [...calls, copied], confirmedJpyMicros: 7_000_000, retainedJpyMicros: 0 }, reportPrice);
  assert.equal(cost.physicalIdentities.length, 1); assert.equal(cost.buckets.diagnostic.physicalCalls, 1);
  assert.equal(cost.buckets.diagnostic.confirmedJpyMicros, 7_000_000); assert.equal(cost.buckets.indexing.confirmedJpyMicros, 0);
  assert.equal(cost.buckets.runtime.confirmedJpyMicros, 0); assert.equal(cost.confirmedJpyMicros, 7_000_000);
  assert.equal(costCategory(auditCall("unknown-purpose", 4, { purpose: "future_unknown_purpose" })), "unclassified");
});
test("F2-T3 partial Usage, unknown outcomes, unallocated hold and legacy missing breakdown never become zero-cost success", async () => {
  const { costBreakdownFromUnit, runtimeComparisonCost } = await import("./eval/mem3/costs.ts");
  const { buildReport, reportMarkdown } = await import("./eval/mem3/reports.ts");
  const partial = costBreakdownFromUnit({ calls: [auditCall("partial", 1, { state: "OUTCOME_UNKNOWN", usage: { completeness: "PARTIAL", inputTokens: 3, semantics: "mock" }, reservedCostMicros: 5_000_000 })], confirmedJpyMicros: 1_000_000, retainedJpyMicros: 9_000_000, uncertainCalls: 2 }, reportPrice);
  assert.equal(partial.status, "COMPLETE", "classification evidence is complete even though Usage and outcome are not");
  assert.equal(partial.buckets.runtime.confirmedJpyMicros, 1_000_000); assert.equal(partial.buckets.runtime.retainedJpyMicros, 4_000_000);
  assert.equal(partial.unallocatedRetainedJpyMicros, 5_000_000); assert.equal(partial.uncertainCalls, 2); assert.equal(runtimeComparisonCost(partial), null);
  const legacy = costBreakdownFromUnit({ confirmedJpyMicros: 11_000_000, retainedJpyMicros: 3_000_000 }, reportPrice);
  assert.equal(legacy.status, "UNKNOWN"); assert.equal(legacy.confirmedJpyMicros, 11_000_000); assert.equal(legacy.buckets.runtime.confirmedJpyMicros, null);
  assert.equal(legacy.buckets.unclassified.confirmedJpyMicros, 11_000_000); assert.equal(legacy.unallocatedRetainedJpyMicros, 3_000_000); assert.equal(runtimeComparisonCost(legacy), null);
  const unknown = costBreakdownFromUnit(undefined, reportPrice); assert.equal(unknown.confirmedJpyMicros, null); assert.equal(unknown.retainedJpyMicros, null);
  const report = buildReport([{ ...reportPlan, costBreakdown: partial, uncertain: true }, { ...reportPlan, trialId: "legacy", costBreakdown: legacy }], []);
  assert.equal(report.total.costs.confirmedJpyMicros, 12_000_000); assert.equal(report.total.costs.buckets.unclassified.knownConfirmedJpyMicros, 11_000_000);
  assert.equal(report.total.costs.unallocatedRetainedJpyMicros, 8_000_000); assert.equal(report.total.costs.retainedJpyMicros, 12_000_000);
  assert.equal(report.total.costs.unknownCostTrials, 0, "known totals differ from unknown attribution"); assert.equal(report.total.costs.breakdownUnknownTrials, 1);
  const md = reportMarkdown(report); assert.match(md, /未配分保持予約/); assert.match(md, /不明（確認分¥1\.000000）/); assert.match(md, /¥11\.000000/);
});
test("F2-T4 diagnostics change campaign cost but not Summary runtime delta; synthetic is no observed break-even", async () => {
  const { costBreakdownFromUnit, runtimeComparisonCost } = await import("./eval/mem3/costs.ts");
  const { buildReport, summaryCumulativeDifference } = await import("./eval/mem3/reports.ts");
  const auto = costBreakdownFromUnit({ calls: [auditCall("summary-rejected", 2, { purpose: "summary", state: "INVALID" }), auditCall("auto-answer", 1), auditCall("auto-diag", 5, { diagnostic: true })], confirmedJpyMicros: 8_000_000, retainedJpyMicros: 0 }, reportPrice);
  const off = costBreakdownFromUnit({ calls: [auditCall("off-answer", 3), auditCall("off-diag", 7, { diagnostic: true })], confirmedJpyMicros: 10_000_000, retainedJpyMicros: 0 }, reportPrice);
  const point = { checkpoint: "initial", autoJPY: runtimeComparisonCost(auto), offJPY: runtimeComparisonCost(off), autoCompleted: true, offCompleted: true };
  assert.equal(summaryCumulativeDifference([{ ...point, mode: "live" }])[0].deltaRuntimeJPY, 0);
  assert.equal(summaryCumulativeDifference([{ ...point, mode: "live" }])[0].costBasis, "runtime_only");
  const report = buildReport([{ ...reportPlan, costBreakdown: auto }, { ...reportPlan, trialId: "off", arm: "off", costBreakdown: off }], []);
  assert.equal(report.total.costs.confirmedJpyMicros, 18_000_000); assert.equal(report.total.costs.buckets.diagnostic.confirmedJpyMicros, 12_000_000);
  const synthetic = summaryCumulativeDifference([{ ...point, mode: "synthetic" }])[0]; assert.equal(synthetic.deltaRuntimeJPY, null); assert.equal(synthetic.atOrBelowZero, null);
});
test("F04 report preserves independent trial Provider cause and unknown outcome after global stop is absent", async () => {
  const { buildReport, reportMarkdown } = await import("./eval/mem3/reports.ts");
  const report = buildReport([
    { ...reportPlan, trialId: "quota", status: "NEEDS_REVIEW", coordinatorErrorCode: "SEARCH_OUTCOME_UNKNOWN", providerStopReason: "RATE_OR_QUOTA_LIMIT", evaluationStopReason: null },
    { ...reportPlan, trialId: "budget", status: "BUDGET_PAUSED", evaluationStopReason: "EVALUATION_BUDGET" },
    { ...reportPlan, trialId: "storage", status: "EVALUATION_INVALID", evaluationStopReason: "STORAGE_FAILURE" },
    { ...reportPlan, trialId: "old-unknown", status: "NEEDS_REVIEW", errorCode: "SEARCH_OUTCOME_UNKNOWN" },
    { ...reportPlan, trialId: "untouched", status: "NOT_RUN" },
  ], []);
  assert.equal(report.total.counts.providerError, 1); assert.equal(report.total.counts.outcomeUnknown, 2); assert.equal(report.total.counts.budgetStopped, 1);
  assert.equal(report.total.stops.provider.RATE_OR_QUOTA_LIMIT, 1); assert.equal(report.trials[3].providerStopReason, null);
  const md = reportMarkdown(report); assert.match(md, /RATE_OR_QUOTA_LIMIT/); assert.match(md, /SEARCH_OUTCOME_UNKNOWN/); assert.match(md, /予算停止\|Provider停止\|結果不明/);
});

test("R2-T2 diagnostic evaluation cause joins existing unknown conditions once per trial", async () => {
  const { buildReport, reportMarkdown, REPORT_VERSION } = await import("./eval/mem3/reports.ts");
  assert.equal(REPORT_VERSION, "mem3-report-v3");
  const cases = [
    { trialId: "diagnostic-only", status: "COMPLETED", providerStopReason: "RATE_OR_QUOTA_LIMIT", evaluationStopReason: "TRANSPORT_OUTCOME_UNKNOWN", coordinatorErrorCode: null },
    { trialId: "three-unknown-signals", status: "COMPLETED", providerStopReason: "TRANSPORT_OUTCOME_UNKNOWN", evaluationStopReason: "TRANSPORT_OUTCOME_UNKNOWN", coordinatorErrorCode: "SEARCH_OUTCOME_UNKNOWN" },
    { trialId: "existing-normal-query-429", status: "NEEDS_REVIEW", providerStopReason: "RATE_OR_QUOTA_LIMIT", evaluationStopReason: null, coordinatorErrorCode: "SEARCH_OUTCOME_UNKNOWN" },
  ];
  for (const signals of cases) {
    const planned = [{ ...reportPlan, ...signals }], before = structuredClone(planned), report = buildReport(planned, []);
    const counts = report.total.counts;
    assert.equal(counts.planned, 1); assert.equal(counts.providerError, 1); assert.equal(counts.outcomeUnknown, 1);
    assert.equal(counts.completed, signals.status === "COMPLETED" ? 1 : 0);
    assert.equal(counts.failed, signals.status === "COMPLETED" ? 0 : 1);
    assert.equal(report.trials[0].status, signals.status, "unknown diagnostics do not rewrite a completed answer");
    assert.match(reportMarkdown(report), /\|all \/ all \/ all \/ all \/ synthetic\|0\|1\|1\|/);
    if (signals.evaluationStopReason) assert.equal(report.total.stops.evaluation.TRANSPORT_OUTCOME_UNKNOWN, 1);
    assert.deepEqual(planned, before, "aggregation does not rewrite stored causes or outcomes");
  }
});
