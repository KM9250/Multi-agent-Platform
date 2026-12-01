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
