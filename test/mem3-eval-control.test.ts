import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EvaluationLedger, formatPhaseReport } from "./eval/mem3/budget.ts";
import { createObservedFetch } from "./eval/mem3/transport.ts";
import { GeminiProvider } from "../server/generation/provider.ts";
import { GoogleEmbeddingProvider } from "../server/search/embedding.ts";
import type { PhysicalCostRecord, PriceSnapshot } from "./eval/mem3/costs.ts";

const price: PriceSnapshot = { version: "control-price-v1", currency: "JPY", source: "test", retrievedAt: "2026-12-01T00:00:00Z", effectiveAt: "2026-12-01T00:00:00Z",
  generation: { model: "gemini-2.5-flash-lite", inputMicrosPerMillion: 100000, outputMicrosPerMillion: 400000, unit: "million_tokens" },
  embedding: { model: "gemini-embedding-2", priceMicrosPerThousandTokens: 200, unit: "thousand_tokens" }, fx: { jpyPerCurrency: "1", source: "native", referenceAt: "2026-12-01T00:00:00Z", retrievedAt: "2026-12-01T00:00:00Z" },
  taxesIncluded: false, paymentFeesIncluded: false, billingVerified: false };
function fixture(t: any, limitJpy = 10) {
  const dir = mkdtempSync(join(tmpdir(), "mem3-budget-test-")), ledgerDir = join(dir, "shared-ledger");
  const ledger = EvaluationLedger.open({ ledgerDir, evaluationId: "test-evaluation", mode: "live", priceSnapshot: price, limitJpy });
  ledger.registerCampaign("campaign-one", join(dir, "outputs-one"));
  t.after(() => { try { ledger.releaseLock(); } catch {} rmSync(dir, { recursive: true, force: true }); });
  const reserve = (unitId = "unit-one", reservation = 5_000_000, maxPhysicalCalls = 4) => ledger.reserve({ unitId, campaignId: "campaign-one", phase: "S1", trialId: unitId, attemptId: "attempt-one", reservationJpyMicros: reservation, maxPhysicalCalls });
  return { dir, ledgerDir, ledger, reserve };
}
function call(extra: Partial<PhysicalCostRecord> = {}): PhysicalCostRecord { return { origin: "db-one", id: "physical-one", kind: "generation", purpose: "answer", phase: "S1", trialId: "unit-one", state: "COMPLETED", usage: { completeness: "COMPLETE", inputTokens: 100, outputTokens: 20, totalTokens: 120, semantics: "mock" }, calculatedCostMicros: 2_000_000, reservedCostMicros: 5_000_000, dispatched: true, ...extra }; }
const endpoint = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent";
const request = () => ({ model: "gemini-2.5-flash-lite", purpose: "answer" as const, systemInstruction: "test", contents: [{ role: "user" as const, parts: [{ text: "test" }] }], maxOutputTokens: 10, thinkingBudget: 0, signal: new AbortController().signal, structured: false });

test("MEM3 insufficient reservation stops before actual fetch", async t => {
  const f = fixture(t, 1); let calls = 0;
  const http = createObservedFetch({ ledger: f.ledger, unitId: "unit-one", fetch: async () => { calls++; return new Response("{}"); } });
  assert.throws(() => f.reserve(), /EVALUATION_BUDGET/);
  await assert.rejects(http(endpoint), /CAMPAIGN_PAUSED/); assert.equal(calls, 0);
});
test("MEM3 dispatch intent is durable before fetch and lock enforces single worker", async t => {
  const f = fixture(t); f.reserve();
  assert.throws(() => EvaluationLedger.open({ ledgerDir: f.ledgerDir, mode: "live", evaluationId: "test-evaluation", priceSnapshot: price }), /WORKER_LOCKED/);
  const response = new Response("original");
  const http = createObservedFetch({ ledger: f.ledger, unitId: "unit-one", fetch: async () => {
    const saved = JSON.parse(readFileSync(join(f.ledgerDir, "evaluation.json"), "utf8"));
    assert.equal(saved.transports[0].state, "DISPATCH_INTENT"); assert.equal(saved.units["unit-one"].retainedJpyMicros, 5_000_000); return response;
  } });
  assert.equal(await http(endpoint), response);
  f.ledger.settle("unit-one", { outcome: "COMPLETED", calls: [call()] });
  assert.equal(f.ledger.availableJpyMicros(), 8_000_000);
  assert.throws(() => f.reserve(), /UNIT_ALREADY_DISPATCHED/);
});
for (const [status, reason] of [[402, "PAYMENT_REQUIRED"], [429, "RATE_OR_QUOTA_LIMIT"], [401, "AUTHENTICATION_REJECTED"], [403, "AUTHENTICATION_REJECTED"], [400, "MODEL_OR_INPUT_REJECTED"]] as const) {
  test(`MEM3 HTTP ${status} latches immediately and suppresses embedding fallback to generation`, async t => {
    const f = fixture(t); f.reserve(); let calls = 0;
    const http = createObservedFetch({ ledger: f.ledger, unitId: "unit-one", fetch: async () => { calls++; return new Response('{"error":{"message":"SECRET-not-logged"}}', { status }); } });
    const embedding = new GoogleEmbeddingProvider("SECRET-api-key", http);
    await assert.rejects(embedding.embed({ purpose: "QUERY_EMBEDDING", text: "query", signal: new AbortController().signal }));
    const provider = new GeminiProvider({ apiKey: "SECRET-api-key", allowedModels: ["gemini-2.5-flash-lite"], fetch: http });
    await assert.rejects(provider.generate(request()), /CAMPAIGN_PAUSED/);
    assert.equal(calls, 1); assert.equal(f.ledger.checkpoint().stop?.reason, reason);
    const persisted = readFileSync(join(f.ledgerDir, "evaluation.json"), "utf8");
    assert(!persisted.includes("SECRET")); assert(!persisted.includes("x-goog-api-key"));
  });
}
test("MEM3 observer preserves generation adapter's 402 unknown and 429 rejected contracts", async t => {
  for (const status of [402, 429]) {
    const f = fixture(t); f.reserve();
    const provider = new GeminiProvider({ apiKey: "test", allowedModels: ["gemini-2.5-flash-lite"], fetch: createObservedFetch({ ledger: f.ledger, unitId: "unit-one", fetch: async () => new Response("{}", { status }) }) });
    if (status === 402) await assert.rejects(provider.generate(request()), /PROVIDER_OUTCOME_UNKNOWN/);
    else assert.equal((await provider.generate(request())).finish, "REJECTED");
  }
});
test("MEM3 timeout keeps reservation, no automatic resend after restart, explicit retry costs extra", async t => {
  const f = fixture(t); f.reserve(); let calls = 0;
  const http = createObservedFetch({ ledger: f.ledger, unitId: "unit-one", fetch: async () => { calls++; throw new Error("secret-url-and-body"); } });
  await assert.rejects(http(endpoint), /TRANSPORT_OUTCOME_UNKNOWN/);
  f.ledger.settle("unit-one", { outcome: "OUTCOME_UNKNOWN", calls: [call({ state: "OUTCOME_UNKNOWN", usage: null, calculatedCostMicros: null })] });
  assert.equal(f.ledger.availableJpyMicros(), 5_000_000); f.ledger.releaseLock();
  const reopened = EvaluationLedger.open({ ledgerDir: f.ledgerDir, evaluationId: "test-evaluation", mode: "live", priceSnapshot: price });
  try {
    assert.equal(reopened.checkpoint().stop?.reason, "TRANSPORT_OUTCOME_UNKNOWN");
    reopened.resume("operator checked original attempt; remaining budget only");
    await assert.rejects(createObservedFetch({ ledger: reopened, unitId: "unit-one", fetch: async () => { calls++; return new Response("{}"); } })(endpoint), /DISPATCH_REQUIRES_CURRENT_RESERVATION/);
    reopened.reserve({ unitId: "retry-one", campaignId: "campaign-one", phase: "S1", trialId: "unit-one", attemptId: "attempt-two", retryOf: "unit-one", reservationJpyMicros: 5_000_000, maxPhysicalCalls: 1 });
    assert.equal(reopened.availableJpyMicros(), 0); assert.equal(calls, 1);
  } finally { reopened.releaseLock(); }
});
test("MEM3 a response seen before crash also cannot be replayed or continued implicitly", async t => {
  const f = fixture(t); f.reserve();
  await createObservedFetch({ ledger: f.ledger, unitId: "unit-one", fetch: async () => new Response("{}") })(endpoint);
  f.ledger.releaseLock();
  const reopened = EvaluationLedger.open({ ledgerDir: f.ledgerDir, evaluationId: "test-evaluation", mode: "live", priceSnapshot: price });
  try { assert.throws(() => reopened.beginTransport("unit-one", "generation"), /DISPATCH_REQUIRES_CURRENT_RESERVATION/); assert.equal(reopened.availableJpyMicros(), 5_000_000); }
  finally { reopened.releaseLock(); }
});
test("MEM3 different output roots and campaign recreation never reset cumulative budget", t => {
  const f = fixture(t); f.reserve(); f.ledger.settle("unit-one", { outcome: "COMPLETED", calls: [call()] });
  f.ledger.registerCampaign("campaign-two", join(f.dir, "outputs-two"));
  f.ledger.reserve({ unitId: "unit-two", campaignId: "campaign-two", phase: "S2", trialId: "unit-two", attemptId: "one", reservationJpyMicros: 8_000_000, maxPhysicalCalls: 1 });
  assert.equal(f.ledger.availableJpyMicros(), 0);
  f.ledger.releaseLock();
  assert.throws(() => EvaluationLedger.open({ ledgerDir: f.ledgerDir, evaluationId: "replacement-evaluation", mode: "live", priceSnapshot: price }), /IDENTITY_MISMATCH/);
  assert.throws(() => EvaluationLedger.open({ ledgerDir: f.ledgerDir, evaluationId: "test-evaluation", mode: "live", priceSnapshot: price, limitJpy: 1000 }), /BUDGET_LIMIT_CHANGED/);
});
test("MEM3 cloned producer costs are deduped but incomplete Usage keeps full remaining reservation", t => {
  const f = fixture(t); f.reserve(); f.ledger.settle("unit-one", { outcome: "COMPLETED", calls: [call()] });
  f.reserve("unit-two"); f.ledger.settle("unit-two", { outcome: "COMPLETED", calls: [call({ phase: "S2", trialId: "unit-two" })] });
  assert.equal(f.ledger.totals().confirmedJpyMicros, 2_000_000);
  f.reserve("unit-three"); f.ledger.settle("unit-three", { outcome: "FAILED", calls: [call({ id: "partial", state: "OUTCOME_UNKNOWN", usage: { completeness: "PARTIAL", inputTokens: 2, semantics: "test" }, calculatedCostMicros: null })] });
  assert.equal(f.ledger.totals().retainedJpyMicros, 5_000_000); assert.equal(f.ledger.totals().uncertainCalls, 1);
  const report = f.ledger.phaseReport("S1", "PAUSED", "verify provider settings");
  const output = formatPhaseReport(report);
  assert.match(output, /未照合/); assert.match(output, /UNKNOWN/); assert.match(output, /¥2.000000/); assert.match(output, /¥5.000000/);
});
test("MEM3 output binding cannot point a saved campaign to a replacement ledger", t => {
  const f = fixture(t), other = EvaluationLedger.open({ ledgerDir: join(f.dir, "another-ledger"), evaluationId: "test-evaluation", mode: "live", priceSnapshot: price });
  try { assert.throws(() => other.registerCampaign("campaign-other", join(f.dir, "outputs-one")), /OUTPUT_ALREADY_BOUND/); }
  finally { other.releaseLock(); }
});
test("MEM3 live zero reservation and unexpected endpoint cannot send", async t => {
  const f = fixture(t); assert.throws(() => f.reserve("empty", 0), /EMPTY_PAID_RESERVATION/); f.reserve();
  let calls = 0; const http = createObservedFetch({ ledger: f.ledger, unitId: "unit-one", fetch: async () => { calls++; return new Response("{}"); } });
  await assert.rejects(http("https://example.invalid/?key=SECRET"), /UNEXPECTED_PROVIDER_ENDPOINT/); assert.equal(calls, 0);
});

test("MEM3 heldout exposure is global across recreated campaigns/output roots and restart", t => {
  const f = fixture(t), hashes = { datasetHash: "a".repeat(64), splitHash: "b".repeat(64), scoringHash: "c".repeat(64), settingsHash: "d".repeat(64), implementationHash: "e".repeat(64) };
  const first = f.ledger.recordHeldoutUse({ campaignId: "campaign-one", ...hashes });
  assert.equal(first.previousExposure, false);
  assert.equal(f.ledger.recordHeldoutUse({ campaignId: "campaign-one", ...hashes }).at, first.at);
  assert.throws(() => f.ledger.recordHeldoutUse({ campaignId: "campaign-one", ...hashes, settingsHash: "f".repeat(64) }), /HELDOUT_CAMPAIGN_CHANGED/);
  f.ledger.releaseLock();
  const reopened = EvaluationLedger.open({ ledgerDir: f.ledgerDir, mode: "live", evaluationId: "test-evaluation", priceSnapshot: price });
  try {
    reopened.registerCampaign("campaign-two", join(f.dir, "recreated-output"));
    const reused = reopened.recordHeldoutUse({ campaignId: "campaign-two", ...hashes, settingsHash: "f".repeat(64), reason: "explicit follow-up after final split exposure" });
    assert.equal(reused.previousExposure, true); assert.equal(reopened.checkpoint().heldoutHistory.length, 2);
  } finally { reopened.releaseLock(); }
});
test("MEM3 only a proven unsent reservation can be voided; intent keeps hold", t => {
  const f = fixture(t); f.reserve(); f.ledger.voidUnsentReservation("unit-one");
  assert.equal(f.ledger.availableJpyMicros(), 10_000_000); assert.equal(f.ledger.checkpoint().units["unit-one"].status, "UNSENT");
  assert.throws(() => f.reserve(), /UNIT_ALREADY_DISPATCHED/);
  f.reserve("unit-two"); f.ledger.beginTransport("unit-two", "generation");
  assert.throws(() => f.ledger.voidUnsentReservation("unit-two"), /UNSENT_NOT_PROVEN/);
  assert.equal(f.ledger.availableJpyMicros(), 5_000_000);
});
