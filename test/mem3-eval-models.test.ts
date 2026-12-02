import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GEMINI_MODEL_CAPABILITIES } from "../shared/model-capabilities.ts";
import { GeminiProvider } from "../server/generation/provider.ts";
import { GoogleEmbeddingProvider } from "../server/search/embedding.ts";
import { loadDataset } from "./eval/mem3/dataset.ts";
import { executePlan } from "./eval/mem3/cli.ts";
import { makePlan, readPlan, saveJson } from "./eval/mem3/plan.ts";
import { EvaluationLedger } from "./eval/mem3/budget.ts";
import { assertPriceSnapshotCurrent, costsFromArtifact, generationCostMicros, priceSnapshotHash, type PhysicalCostRecord, type PriceSnapshot } from "./eval/mem3/costs.ts";
import { createObservedFetch } from "./eval/mem3/transport.ts";
import { executeTrial } from "./eval/mem3/runner.ts";

const at = "2026-12-01T00:00:00Z";
function mockPrice(model = "gemini-3.8-flash"): PriceSnapshot {
  return { version: "offline-price-" + model, currency: "JPY", source: "offline mock only", retrievedAt: at, effectiveAt: at,
    generation: { model, inputMicrosPerMillion: 750000, outputMicrosPerMillion: 3750000, cachedInputMicrosPerMillion: 75000, unit: "million_tokens" },
    embedding: { model: "gemini-embedding-2", priceMicrosPerThousandTokens: 200, unit: "thousand_tokens" },
    fx: { jpyPerCurrency: "1", source: "JPY identity", referenceAt: at, retrievedAt: at }, taxesIncluded: false, paymentFeesIncluded: false, billingVerified: false };
}
function temp(t: any) {
  const root = mkdtempSync(join(tmpdir(), "mem3-models-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("MEM3 new model plans freeze level settings, six dev categories, exact identity and shared ledger", t => {
  const root = temp(t), dataset = loadDataset(), datasetBefore = JSON.stringify(dataset), ledgerDir = join(root, "shared-ledger");
  for (const model of Object.keys(GEMINI_MODEL_CAPABILITIES)) {
    const plan = makePlan({ dataset, mode: "live", outputRoot: join(root, model), ledgerDir, price: mockPrice(model), model,
      allowedModels: [model], scope: "dev-smoke" });
    assert.equal(plan.thinkingBudget, undefined);
    assert.equal(plan.thinkingLevel, "low");
    assert.equal(plan.ledgerDir, ledgerDir);
    assert.equal(plan.ledgerBinding, "explicit-shared-v1");
    assert.deepEqual(plan.expectedModelVersions, [model]);
    assert.equal(plan.limits.maxOutputTokens, 8192);
    assert.equal(plan.matrix.length, 6);
    assert.equal(plan.matrix.filter(t => t.phase === "S1").length, 1);
    assert(plan.matrix.every(t => t.split === "dev" && t.arm.name === "baseline"));
    assert.deepEqual(new Set(plan.matrix.map(t => t.category)), new Set(["memory", "archive", "date", "correction", "insufficient", "summary"]));
    const summary = plan.matrix.find(t => t.category === "summary")!;
    assert.equal(dataset.cases.find(c => c.id === summary.caseId)!.checkpoint, "initial");
    const path = join(plan.outputRoot, "plan.json"); saveJson(path, plan);
    assert.equal(readPlan(path).planHash, plan.planHash);
  }
  assert.equal(JSON.stringify(dataset), datasetBefore, "full fixture, Gold and heldout split stay unchanged");
});

test("MEM3 planning rejects numeric new-model overrides, unsupported levels, missing shared path and overlong REST output", t => {
  const root = temp(t), model = "gemini-4-carbon";
  const options = { dataset: loadDataset(), mode: "live" as const, outputRoot: join(root, "out"), ledgerDir: join(root, "ledger"), price: mockPrice(model), model, allowedModels: [model] };
  assert.throws(() => makePlan({ ...options, ledgerDir: undefined }), /EXPLICIT_SHARED_LEDGER_DIR_REQUIRED/);
  assert.throws(() => makePlan({ ...options, ledgerDir: join(root, "out", "new-ledger") }), /LEDGER_MUST_BE_SEPARATE/);
  assert.throws(() => makePlan({ ...options, thinkingBudget: 0 }), /THINKING_CONFIGURATION_UNSUPPORTED/);
  assert.throws(() => makePlan({ ...options, thinkingLevel: "xhigh" }), /THINKING_CONFIGURATION_UNSUPPORTED/);
  assert.throws(() => makePlan({ ...options, maxOutputTokens: 32769 }), /OUTPUT_TOKEN_LIMIT_UNSUPPORTED/);
  assert.throws(() => makePlan({ ...options, expectedModelVersions: ["gemini-4-carbon", "gemini-4-carbon"] }), /INVALID_EXPECTED_MODEL_VERSIONS/);
});

test("MEM3 prices count cached input once and include thoughts; future or expired snapshots cannot send", () => {
  const price = mockPrice(), usage = { completeness: "COMPLETE" as const, inputTokens: 1000, cachedInputTokens: 900, outputTokens: 50, thoughtsTokens: 50, totalTokens: 1100, semantics: "mock" };
  assert.equal(generationCostMicros(usage, price.generation), 518);
  assert.equal(generationCostMicros(usage, { ...price.generation, cachedInputMicrosPerMillion: undefined }), 1125);
  assert.throws(() => generationCostMicros({ ...usage, cachedInputTokens: 1001 }, price.generation), /USAGE_CACHED_MISMATCH/);
  const bounded = { ...price, validUntil: "2026-12-31T00:00:00Z" };
  assert.doesNotThrow(() => assertPriceSnapshotCurrent(bounded, Date.parse("2026-12-30T23:59:59Z")));
  assert.throws(() => assertPriceSnapshotCurrent(bounded, Date.parse(bounded.validUntil)), /PRICE_SNAPSHOT_EXPIRED/);
  assert.throws(() => assertPriceSnapshotCurrent(price, Date.parse("2026-11-30T23:59:59Z")), /PRICE_SNAPSHOT_NOT_EFFECTIVE/);
});

function physical(id: string, amount: number | null, reserved = 5_000_000): PhysicalCostRecord {
  return { origin: "original-db", id, kind: "generation", purpose: "answer", phase: "S1", trialId: id, state: amount === null ? "OUTCOME_UNKNOWN" : "COMPLETED",
    usage: amount === null ? null : { completeness: "COMPLETE", inputTokens: 100, outputTokens: 20, totalTokens: 120, semantics: "mock" },
    calculatedCostMicros: amount, reservedCostMicros: reserved, dispatched: true };
}
test("MEM3 model/FX changes retain prior costs, unknown holds, stop reason and lower shared cap", t => {
  const root = temp(t), ledgerDir = join(root, "ledger"), firstPrice = mockPrice();
  const secondPrice: PriceSnapshot = { ...mockPrice("gemini-4-hydrogen"), currency: "USD", fx: { ...firstPrice.fx, jpyPerCurrency: "160", source: "mock FX" } };
  let ledger = EvaluationLedger.open({ ledgerDir, evaluationId: "cross-model", mode: "live", priceSnapshot: firstPrice, limitJpy: 10 });
  ledger.registerCampaign("first", join(root, "first"));
  ledger.reserve({ unitId: "paid", campaignId: "first", phase: "S1", trialId: "paid", attemptId: "one", reservationJpyMicros: 3_000_000, maxPhysicalCalls: 1 });
  ledger.settle("paid", { outcome: "COMPLETED", calls: [physical("paid", 2_000_000)] });
  ledger.reserve({ unitId: "unknown", campaignId: "first", phase: "S1", trialId: "unknown", attemptId: "one", reservationJpyMicros: 3_000_000, maxPhysicalCalls: 1 });
  ledger.settle("unknown", { outcome: "OUTCOME_UNKNOWN", calls: [physical("unknown", null, 3_000_000)] });
  ledger.pause("TRANSPORT_OUTCOME_UNKNOWN");
  const historical = ledger.checkpoint(); ledger.releaseLock();
  // Simulate an original v1 checkpoint, with no per-unit/campaign hashes.
  const old = JSON.parse(readFileSync(join(ledgerDir, "evaluation.json"), "utf8"));
  for (const unit of Object.values(old.units) as any[]) delete unit.priceHash;
  for (const campaign of old.campaigns) delete campaign.priceHash;
  writeFileSync(join(ledgerDir, "evaluation.json"), JSON.stringify(old));
  ledger = EvaluationLedger.open({ ledgerDir, evaluationId: "cross-model", mode: "live", priceSnapshot: secondPrice });
  t.after(() => { try { ledger.releaseLock(); } catch {} });
  assert.deepEqual(ledger.checkpoint().units, old.units);
  assert.deepEqual(ledger.checkpoint().campaigns, old.campaigns);
  assert.equal(ledger.checkpoint().priceHash, historical.priceHash);
  assert.deepEqual(ledger.checkpoint().priceSnapshot, historical.priceSnapshot);
  assert.equal(ledger.checkpoint().limitJpyMicros, 10_000_000);
  assert.equal(ledger.availableJpyMicros(), 5_000_000);
  assert.equal(ledger.checkpoint().stop?.reason, "TRANSPORT_OUTCOME_UNKNOWN");
  assert.throws(() => ledger.assertCanDispatch(), /CAMPAIGN_PAUSED/);
  assert.throws(() => ledger.registerCampaign("first", join(root, "first")), /OUTPUT_ALREADY_BOUND/);
  ledger.registerCampaign("second", join(root, "second"));
  ledger.resume("offline test: original unknown hold retained; only subsequent trial allowed");
  ledger.reserve({ unitId: "second", campaignId: "second", phase: "S1", trialId: "second", attemptId: "one", reservationJpyMicros: 2_000_000, maxPhysicalCalls: 1 });
  ledger.settle("second", { outcome: "COMPLETED", calls: [physical("second", 10_000, 10_000)] });
  assert.equal(ledger.totals().confirmedJpyMicros, 3_600_000);
  assert.equal(ledger.totals().retainedJpyMicros, 3_000_000);
  assert.equal(ledger.availableJpyMicros(), 3_400_000);
  assert.equal(ledger.checkpoint().units.second.priceHash, priceSnapshotHash(secondPrice));
  assert.deepEqual(ledger.checkpoint().units.paid, old.units.paid);
  assert.deepEqual(ledger.checkpoint().units.unknown, old.units.unknown);
  ledger.releaseLock();
  assert.throws(() => EvaluationLedger.open({ ledgerDir, evaluationId: "cross-model", mode: "live", priceSnapshot: secondPrice, limitJpy: 1000 }), /BUDGET_LIMIT_CHANGED/);
});

test("MEM3 corrupted price registry cannot be substituted under an existing hash", t => {
  const root = temp(t), ledgerDir = join(root, "ledger"), first = mockPrice(), second = mockPrice("gemini-4-hydrogen");
  const one = EvaluationLedger.open({ ledgerDir, mode: "live", priceSnapshot: first }); one.releaseLock();
  const two = EvaluationLedger.open({ ledgerDir, mode: "live", priceSnapshot: second }); two.releaseLock();
  const path = join(ledgerDir, "evaluation.json"), state = JSON.parse(readFileSync(path, "utf8"));
  state.priceSnapshots[priceSnapshotHash(second)].generation.inputMicrosPerMillion += 1;
  writeFileSync(path, JSON.stringify(state));
  const before = readFileSync(path, "utf8");
  assert.throws(() => EvaluationLedger.open({ ledgerDir, mode: "live", priceSnapshot: second }), /PRICE_SNAPSHOT_INTEGRITY_FAILED/);
  assert.equal(readFileSync(path, "utf8"), before);
});

for (const responseModel of ["gemini-3.8-flash", "gemini-4-hydrogen", undefined]) {
  test(`MEM3 actual Coordinator preserves model/Usage and stops later sends on response identity ${responseModel ?? "missing"}`, async t => {
    const root = temp(t), price = mockPrice(), model = price.generation.model;
    const ledger = EvaluationLedger.open({ ledgerDir: join(root, "ledger"), evaluationId: "model-identity", mode: "live", priceSnapshot: price, limitJpy: 10 });
    t.after(() => { try { ledger.releaseLock(); } catch {} });
    ledger.registerCampaign("campaign", join(root, "campaign"));
    ledger.reserve({ unitId: "trial", campaignId: "campaign", phase: "S1", trialId: "trial", attemptId: "one", reservationJpyMicros: 5_000_000, maxPhysicalCalls: 20 });
    let external = 0; t.mock.method(globalThis, "fetch", async () => { external++; throw new Error("EXTERNAL_CALL_FORBIDDEN"); });
    const sent: string[] = [];
    const fetch = createObservedFetch({ ledger, unitId: "trial", fetch: async (url, init) => {
      if (String(url).endsWith(":generateContent")) {
        sent.push("generation");
        const body = JSON.parse(String(init!.body));
        assert.equal(body.generationConfig.maxOutputTokens, 8192);
        assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, "LOW");
        assert.equal(body.generationConfig.thinkingConfig.thinkingBudget, undefined);
        return Response.json({ ...(responseModel ? { modelVersion: responseModel } : {}), responseId: "mock-response",
          candidates: [{ content: { parts: [{ text: "原文の条件を確認しました。" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 20, candidatesTokenCount: 2, thoughtsTokenCount: 3, totalTokenCount: 105 } });
      }
      sent.push("embedding");
      return Response.json({ embedding: { values: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0) }, usageMetadata: { promptTokenCount: 12 } });
    } });
    const dataset = loadDataset(), c = dataset.cases.find(c => c.category === "memory" && c.split === "dev")!;
    const artifact = await executeTrial({ case: c, scenario: dataset.scenarios.find(s => s.id === c.scenarioId)!, trialId: "trial", scenarioRoot: join(root, "campaign", "environment"),
      mode: "live", model, thinkingLevel: "low", expectedModelVersions: [model], limits:{maxOutputTokens:8192}, arm: { memoryMode: "hybrid", summaryMode: "off" },
      pricing: { version: price.version, currency: price.currency, ...price.generation }, embeddingPriceMicrosPerThousandTokens: price.embedding.priceMicrosPerThousandTokens,
      provider: new GeminiProvider({ apiKey: "MOCK_ONLY", allowedModels: [model], fetch }), embeddingProvider: new GoogleEmbeddingProvider("MOCK_ONLY", fetch),
      assertCanDispatch: () => ledger.assertCanDispatch(), onModelIdentityError: () => ledger.pause("EVALUATION_INVALID") });
    const output = artifact.providerOutputs.find(out => out.purpose === "answer")!;
    assert(output, "answer passed through real Coordinator and Provider adapter");
    assert.equal(output.requestedModel, model); assert.equal(output.modelVersion, responseModel);
    assert.deepEqual(output.usage, { inputTokens: 100, outputTokens: 2, thoughtsTokens: 3, cachedInputTokens: 20, totalTokens: 105, completeness: "COMPLETE", semantics: "gemini-v1beta-usageMetadata: candidates excludes thoughts; cached is subset of prompt" });
    assert.equal(artifact.thinkingLevel, "low"); assert.equal(artifact.thinkingBudget, undefined);
    if (responseModel === model) {
      assert.equal(artifact.status, "COMPLETED"); assert.equal(output.modelVerification, "MATCH"); assert.equal(ledger.checkpoint().stop, null);
    } else {
      assert.equal(artifact.status, "EVALUATION_INVALID"); assert.equal(output.modelVerification, responseModel ? "MISMATCH" : "MISSING");
      assert.equal(ledger.checkpoint().stop?.reason, "EVALUATION_INVALID");
      assert.equal(sent.at(-1), "generation", "no diagnostic or subsequent call after unverifiable model");
      assert.equal(artifact.receipt.status, "COMPLETED", "raw successful answer receipt remains original");
      assert.equal(artifact.answer, "原文の条件を確認しました。");
    }
    const calls = costsFromArtifact(artifact, { phase: "S1", trialId: "trial", origin: artifact.environment.root });
    ledger.settle("trial", { outcome: artifact.status === "COMPLETED" ? "COMPLETED" : "FAILED", calls });
    assert(ledger.totals().confirmedJpyMicros > 0, "paid Usage preserved even for a mismatched response");
    assert.equal(sent.filter(kind => kind === "generation").length, 1);
    assert.equal(external, 0);
  });
}


test("MEM3 CLI model mismatch pauses a six-case dev campaign after the first trial and keeps its reserve", async t => {
  const root = temp(t), price = mockPrice(), ledgerDir = join(root, "ledger"), originalKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "MOCK_ONLY";
  t.after(() => { if (originalKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = originalKey; });
  let external = 0; t.mock.method(globalThis, "fetch", async () => { external++; throw new Error("EXTERNAL_CALL_FORBIDDEN"); });
  const plan = makePlan({ dataset: loadDataset(), mode: "live", model: price.generation.model, allowedModels: [price.generation.model],
    price, ledgerDir, outputRoot: join(root, "campaign"), budgetJpy: 10, scope: "dev-smoke" });
  saveJson(join(plan.outputRoot, "plan.json"), plan);
  let generations = 0;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (String(url).endsWith(":generateContent")) {
      generations++;
      assert.equal(JSON.parse(String(init!.body)).generationConfig.maxOutputTokens, 8192);
      return Response.json({ modelVersion: "gemini-4-hydrogen", candidates: [{ content: { parts: [{ text: "原文を確認しました。" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 2, thoughtsTokenCount: 3, totalTokenCount: 105 } });
    }
    return Response.json({ embedding: { values: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0) }, usageMetadata: { promptTokenCount: 12 } });
  };
  await executePlan(plan, { resume: false, mode: "live", through: "S2" }, { fetch });
  const cp = JSON.parse(readFileSync(join(plan.outputRoot, "checkpoint.json"), "utf8"));
  const budget = JSON.parse(readFileSync(join(ledgerDir, "evaluation.json"), "utf8"));
  assert.equal(generations, 1); assert.equal(external, 0);
  assert.equal(Object.keys(cp.trials).length, 1); assert.equal(budget.heldoutHistory.length, 0);
  const trial: any = Object.values(cp.trials)[0], unit = budget.units[trial.unitId];
  assert.equal(trial.status, "EVALUATION_INVALID"); assert.equal(trial.evaluationStopReason, "EVALUATION_INVALID");
  assert.equal(budget.stop.reason, "EVALUATION_INVALID"); assert.equal(unit.status, "OUTCOME_UNKNOWN");
  assert(unit.confirmedJpyMicros > 0); assert(unit.retainedJpyMicros > 0);
  assert.equal(unit.confirmedJpyMicros + unit.retainedJpyMicros, unit.reservationJpyMicros);
  const artifact = JSON.parse(readFileSync(trial.artifact, "utf8"));
  assert.equal(artifact.providerOutputs[0].modelVersion, "gemini-4-hydrogen");
  assert.equal(artifact.providerOutputs[0].usage.completeness, "COMPLETE");
});


test("MEM3 CLI postprocessing failure cannot release reservation after mismatched model with complete Usage", async t => {
  const root = temp(t), price = mockPrice(), ledgerDir = join(root, "ledger"), originalKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "MOCK_ONLY";
  t.after(() => { if (originalKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = originalKey; });
  let external = 0; t.mock.method(globalThis, "fetch", async () => { external++; throw new Error("EXTERNAL_CALL_FORBIDDEN"); });
  const plan = makePlan({ dataset: loadDataset(), mode: "live", model: price.generation.model, allowedModels: [price.generation.model],
    price, ledgerDir, outputRoot: join(root, "campaign"), budgetJpy: 10, scope: "dev-smoke" });
  let executions = 0;
  const usage = { completeness: "COMPLETE", inputTokens: 100, outputTokens: 20, totalTokens: 120, semantics: "mock" };
  const rawOutput = { purpose: "answer", requestedModel: plan.model, modelVersion: "gemini-4-hydrogen", modelVerification: "MISMATCH", text: "保存する回答", finish: "STOP", usage };
  await executePlan(plan, { resume: false, mode: "live", through: "S2" }, { executeTrial: async (options: any) => {
    executions++;
    // Exercise the real observed-transport/ledger path, but no external Provider.
    await options.fetch(`https://generativelanguage.googleapis.com/v1beta/models/${plan.model}:generateContent`, { method: "POST" });
    const error: any = new Error("POSTPROCESSING_FAILED");
    error.artifact = { contract: "mem3-failed-trial-v1", status: "FAILED", errorCode: "POSTPROCESSING_FAILED", providerOutputs: [rawOutput],
      providerCalls: [{ call_id: "completed-call", purpose: "answer", state: "COMPLETED", usage_state: "COMPLETE", usage_json: JSON.stringify(usage),
        actual_cost_micros: 500, reserved_cost_micros: 10000, dispatched_at: Date.now() }], searchOperations: [], environment: { root: options.scenarioRoot } };
    throw error;
  }, fetch: async () => Response.json({}) });
  const cp = JSON.parse(readFileSync(join(plan.outputRoot, "checkpoint.json"), "utf8")), budget = JSON.parse(readFileSync(join(ledgerDir, "evaluation.json"), "utf8"));
  const trial: any = Object.values(cp.trials)[0], unit = budget.units[trial.unitId];
  assert.equal(executions, 1); assert.equal(external, 0); assert.equal(Object.keys(cp.trials).length, 1);
  assert.equal(trial.status, "EVALUATION_INVALID"); assert.equal(trial.evaluationStopReason, "EVALUATION_INVALID");
  assert.equal(budget.stop.reason, "EVALUATION_INVALID"); assert.equal(unit.status, "OUTCOME_UNKNOWN");
  assert.equal(unit.confirmedJpyMicros, 500); assert(unit.retainedJpyMicros > 0);
  assert.equal(unit.confirmedJpyMicros + unit.retainedJpyMicros, unit.reservationJpyMicros);
  assert.equal(unit.uncertainCalls, 1);
  const saved = JSON.parse(readFileSync(trial.artifact, "utf8"));
  assert.deepEqual(saved.providerOutputs[0], rawOutput); assert.equal(saved.errorCode, "POSTPROCESSING_FAILED");
});
