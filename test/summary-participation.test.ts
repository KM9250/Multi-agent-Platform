import test from "node:test";
import assert from "node:assert/strict";
import { FakeProvider, type ProviderRequest, type ProviderResult } from "../server/generation/provider.ts";
import { summaryFixture, summaryResponse } from "./summary-fixture.ts";

const usage = { completeness: "COMPLETE" as const, inputTokens: 8, outputTokens: 4, totalTokens: 12,
  semantics: "synthetic participation regression; fixed counters, not provider billing" };
const worker = (extra: Record<string, unknown> = {}) => ({ id: "worker-b", name: "Worker B",
  provider: "synthetic", model: "synthetic", systemInstruction: "Review the public evidence.", isEnabled: true, ...extra });

function fixture(t: any, options: {
  aMode?: "auto" | "off"; bMode?: "auto" | "off"; messages?: number;
  decision?: "IGNORE" | "RESPOND" | "STAMP:ACK"; workers?: ReturnType<typeof worker>[];
  rejectThinking?: boolean; limits?: NonNullable<Parameters<typeof summaryFixture>[0]>["limits"];
} = {}) {
  const provider = new FakeProvider((request: ProviderRequest): ProviderResult => ({
    ...summaryResponse(request),
    ...(request.purpose === "decision" ? { text: options.decision ?? "IGNORE" } : {}),
    usage: { ...usage },
  }));
  if (options.rejectThinking) provider.validateThinkingBudget = (_model, budget) => {
    if (budget) throw Error("Synthetic unsupported thinking configuration");
  };
  const f = summaryFixture({ provider, mode: options.aMode ?? "auto", messages: options.messages ?? 24,
    limits: options.limits });
  const b = f.repository.createPersona(f.actor, f.room.id, { name: "Persona B", model: "synthetic" });
  f.repository.updatePersona(f.actor, f.room.id, b.id, { expectedRevision: b.revision,
    summaryMode: options.bMode ?? "off", contextMode: "none", pinFirstMessage: true, historyWindow: 100,
    subAgentPolicy: { mode: "fixed_serial" },
    subAgents: options.workers ?? [worker({ model: "not-enabled" })],
  });
  t.after(f.close);
  const execute = (recipient: any = { type: "agent", agentIds: [f.persona.id] }) =>
    f.execute("Continue the public project plan.", { recipient });
  return { ...f, b, execute };
}

function assertUsage(f: ReturnType<typeof fixture>, result: Awaited<ReturnType<ReturnType<typeof fixture>["execute"]>>, purposes: string[]) {
  assert.deepEqual(f.provider.calls.map(call => call.purpose), purposes);
  assert.deepEqual(result.calls.map(call => call.purpose), purposes);
  const visiblePurposes = purposes.filter(purpose => purpose !== "subagent");
  assert.equal(result.receipt.callCount, visiblePurposes.length);
  assert.deepEqual(result.receipt.usage.map((call: any) => call.purpose), visiblePurposes);
  for (const call of result.receipt.usage) {
    assert.equal(call.state, "COMPLETED");
    assert.equal(call.completeness, "COMPLETE");
    assert.deepEqual(call.usage, usage);
    assert.equal(call.actualCostMicros, 16);
  }
  for (const call of result.calls) {
    assert.equal(call.state, "COMPLETED");
    assert.equal(call.usage_state, "COMPLETE");
    assert.deepEqual(JSON.parse(String(call.usage_json)), usage);
    assert.equal(call.actual_cost_micros, 16);
  }
  assert.equal(result.calls.reduce((sum, call) => sum + JSON.parse(String(call.usage_json)).totalTokens, 0), purposes.length * 12);
  assert.equal(result.calls.reduce((sum, call) => sum + Number(call.actual_cost_micros), 0), purposes.length * 16);
  assert.equal(f.app.db.prepare("SELECT count(*) n FROM app_generation_receipts WHERE run_id=?").get(result.accepted.runId)!.n, purposes.length);
}

function assertCompletedIgnore(f: ReturnType<typeof fixture>, result: Awaited<ReturnType<ReturnType<typeof fixture>["execute"]>>) {
  assert.equal(result.receipt.status, "COMPLETED", JSON.stringify(result.receipt));
  assert.equal(result.receipt.errorCode, undefined);
  assert.deepEqual(result.receipt.results.map((message: any) => message.agentId), [f.persona.id]);
  assert.equal(result.receipt.decisions.find((decision: any) => decision.agentId === f.b.id)?.outcome, "IGNORE");
  assert.equal(result.calls.filter(call => call.purpose === "subagent").length, 0);
  assert.equal(result.calls.filter(call => call.purpose === "decision" && call.persona_id === f.b.id).length, 1);
}

for (const bMode of ["off", "auto"] as const) for (const messages of [24, 4]) {
  test(`MEM-3B F-01 A responds and B ignores an unsupported unused worker (B ${bMode}, history ${messages})`, async t => {
    const f = fixture(t, { bMode, messages });
    const result = await f.execute();
    assertCompletedIgnore(f, result);
    assertUsage(f, result, messages === 24 ? ["summary", "decision", "answer"] : ["decision", "answer"]);
    if (messages === 24) {
      const aPlan = result.receipt.summaries.find((plan: any) => plan.personaId === f.persona.id)!;
      assert.equal(aPlan.status, "generated");
      assert.equal(aPlan.sources.length, 1);
      if (bMode === "auto") {
        const bPlan = result.receipt.summaries.find((plan: any) => plan.personaId === f.b.id)!;
        assert.equal(bPlan.status, "reused");
        assert.deepEqual(bPlan.sources, aPlan.sources);
        assert.equal(f.manifest(result.accepted.runId, "decision").summaries[0].summaryId, aPlan.sources[0].summaryId);
      }
    }
    const before = f.provider.calls.length;
    await f.generation.execute(result.accepted.runId);
    assert.equal(f.provider.calls.length, before, "Run replay does not repeat summary, decision, or answer");
  });
}

const invalidSettings = [
  { name: "model", worker: worker({ model: "not-enabled" }), code: "MODEL_NOT_ALLOWED" },
  { name: "provider", worker: worker({ provider: "not-enabled" }), code: "PROVIDER_NOT_ALLOWED" },
  { name: "thinking capability", worker: worker({ thinkingBudget: 128 }), code: "THINKING_BUDGET_UNSUPPORTED", rejectThinking: true },
  { name: "thinking output range", worker: worker({ thinkingBudget: 128, maxOutputTokens: 64 }), code: "THINKING_BUDGET_LIMIT" },
];

for (const invalid of invalidSettings) {
  test(`MEM-3B F-01 explicit B rejects mandatory worker ${invalid.name} before optional summary spending`, async t => {
    const f = fixture(t, { workers: [invalid.worker], rejectThinking: invalid.rejectThinking });
    const result = await f.execute({ type: "agent", agentIds: [f.persona.id, f.b.id] });
    assert.equal(result.receipt.status, "FAILED");
    assert.equal(result.receipt.errorCode, invalid.code);
    assert.equal(result.receipt.results.length, 0);
    assertUsage(f, result, []);
    assert.equal(f.app.db.prepare("SELECT count(*) n FROM app_rolling_summaries").get()!.n, 0);
  });
}

for (const invalid of invalidSettings.slice(1)) {
  test(`MEM-3B F-01 undecided B auto ignores unused worker ${invalid.name}`, async t => {
    const f = fixture(t, { bMode: "auto", workers: [invalid.worker], rejectThinking: invalid.rejectThinking });
    const result = await f.execute();
    assertCompletedIgnore(f, result);
    assertUsage(f, result, ["summary", "decision", "answer"]);
  });
}

test("MEM-3B F-01 B can STAMP without validating an unused worker", async t => {
  const f = fixture(t, { bMode: "auto", decision: "STAMP:ACK" });
  const result = await f.execute();
  assert.equal(result.receipt.status, "COMPLETED", JSON.stringify(result.receipt));
  assert.equal(result.receipt.decisions.find((decision: any) => decision.agentId === f.b.id)?.outcome, "STAMP");
  assert.equal(result.receipt.reactions.find((reaction: any) => reaction.agentId === f.b.id)?.semantic, "ACK");
  assert.deepEqual(result.receipt.results.map((message: any) => message.agentId), [f.persona.id]);
  assertUsage(f, result, ["summary", "decision", "answer"]);
});

for (const decision of ["IGNORE", "RESPOND"] as const) {
  test(`MEM-3B F-01 B with excess fixed workers keeps the limit conditional on ${decision}`, async t => {
    const f = fixture(t, { bMode: "auto", decision, workers: [worker({ id: "one" }), worker({ id: "two" })],
      limits: { maxSubAgents: 1 } });
    const result = await f.execute();
    if (decision === "IGNORE") assertCompletedIgnore(f, result);
    else {
      assert.equal(result.receipt.status, "PARTIAL");
      assert.deepEqual(result.receipt.results.map((message: any) => message.agentId), [f.persona.id]);
      assert.equal(result.receipt.errorCode, "SUBAGENT_LIMIT");
      assert.equal(result.receipt.decisions.find((entry: any) => entry.agentId === f.b.id)?.outcome, "RESPOND");
    }
    assertUsage(f, result, ["summary", "decision", "answer"]);
    assert.equal(result.calls.filter(call => call.persona_id === f.b.id && call.purpose === "subagent").length, 0);
  });
}

test("MEM-3B F-01 broadcast B exceeding the worker limit fails before optional summary spending", async t => {
  const f = fixture(t, { workers: [worker({ id: "one" }), worker({ id: "two" })], limits: { maxSubAgents: 1 } });
  const result = await f.execute({ type: "all" });
  assert.equal(result.receipt.status, "FAILED");
  assert.equal(result.receipt.errorCode, "SUBAGENT_LIMIT");
  assertUsage(f, result, []);
});

for (const invalid of [invalidSettings[0], invalidSettings[3]]) {
  test(`MEM-3B F-01 B RESPOND validates worker ${invalid.name} after decision and preserves paid usage`, async t => {
    const f = fixture(t, { bMode: "auto", decision: "RESPOND", workers: [invalid.worker] });
    const result = await f.execute();
    assert.equal(result.receipt.status, "PARTIAL");
    assert.deepEqual(result.receipt.results.map((message: any) => message.agentId), [f.persona.id]);
    assert.equal(result.receipt.errorCode, invalid.code);
    assert.equal(result.receipt.decisions.find((entry: any) => entry.agentId === f.b.id)?.outcome, "RESPOND");
    assertUsage(f, result, ["summary", "decision", "answer"]);
  });
}

for (const explicit of [false, true]) {
  test(`MEM-3B F-01 valid B ${explicit ? "explicit" : "decision RESPOND"} executes its worker with the fixed summary`, async t => {
    const f = fixture(t, { bMode: "auto", decision: "RESPOND", workers: [worker()] });
    const result = await f.execute(explicit ? { type: "all" } : undefined);
    assert.equal(result.receipt.status, "COMPLETED", JSON.stringify(result.receipt));
    assert.deepEqual(new Set(result.receipt.results.map((message: any) => message.agentId)), new Set([f.persona.id, f.b.id]));
    assertUsage(f, result, explicit ? ["summary", "answer", "subagent", "answer"] : ["summary", "decision", "answer", "subagent", "answer"]);
    const bCalls = result.calls.filter(call => call.persona_id === f.b.id);
    assert.deepEqual(bCalls.map(call => call.purpose), explicit ? ["subagent", "answer"] : ["decision", "subagent", "answer"]);
    const plan = JSON.parse(String(f.app.db.prepare("SELECT plan_json FROM app_summary_plans WHERE run_id=? AND persona_id=?")
      .get(result.accepted.runId, f.b.id)!.plan_json));
    assert.equal(plan.refs.length, 1);
    for (const call of bCalls) assert.deepEqual(JSON.parse(String(call.manifest_json)).summaries, plan.refs,
      "decision, worker, and answer consume the accepted fixed summary without replacement");
    assert.equal(result.calls.filter(call => call.purpose === "summary").length, 1);
  });
}

test("MEM-3B F-01 summary off preserves ordinary decisions and worker execution", async t => {
  const f = fixture(t, { aMode: "off", bMode: "off", decision: "RESPOND", workers: [worker()] });
  const result = await f.execute();
  assert.equal(result.receipt.status, "COMPLETED", JSON.stringify(result.receipt));
  assertUsage(f, result, ["decision", "answer", "subagent", "answer"]);
});

test("MEM-3B F-01 summary off ignores an unused unsupported worker", async t => {
  const f = fixture(t, { aMode: "off" });
  const result = await f.execute();
  assertCompletedIgnore(f, result);
  assertUsage(f, result, ["decision", "answer"]);
});

// Before B's decision, protect A's answer and B's decision, worker, and answer.
// Each future call allows 16,384 input / 2,048 output tokens. The fixture prices
// input at 1 micro/token and output at 2, independently of its synthetic Usage.
const mandatoryFloors = { maxCalls: 4, maxTotalTokens: 73_728, maxCostMicros: 81_920 };

for (const dimension of ["maxCalls", "maxTotalTokens", "maxCostMicros"] as const) {
  test(`MEM-3B F-01 ${dimension} preserves future worker reservations and falls back to originals after IGNORE`, async t => {
    const f = fixture(t, { bMode: "auto", limits: { [dimension]: mandatoryFloors[dimension] } });
    const result = await f.execute();
    assertCompletedIgnore(f, result);
    assertUsage(f, result, ["decision", "answer"]);
    assert.equal(result.receipt.summaries.length, 2);
    assert(result.receipt.summaries.every((plan: any) => plan.reason === "SUMMARY_BUDGET_INSUFFICIENT"));
    for (const call of f.provider.calls) assert(JSON.stringify(call.contents).includes("Public history 2."),
      "both decision and answer retain the eligible original history");
    for (const call of result.calls) assert.equal(JSON.parse(String(call.manifest_json)).summaries?.length ?? 0, 0);
    assert.equal(f.app.db.prepare("SELECT count(*) n FROM app_rolling_summaries").get()!.n, 0);
  });

  test(`MEM-3B F-01 ${dimension} permits one summary at the exact mandatory plus summary reservation`, async t => {
    // Obtain the optional call's actual reservation from a normal run; do not
    // bake the summary payload estimator or serialized source size into this test.
    const control = fixture(t, { bMode: "auto", workers: [worker()] });
    const ordinary = await control.execute();
    assertCompletedIgnore(control, ordinary);
    assertUsage(control, ordinary, ["summary", "decision", "answer"]);
    const quote = ordinary.calls.find(call => call.purpose === "summary")!;
    const optional = {
      maxCalls: 1,
      maxTotalTokens: Number(quote.reserved_input_tokens) + Number(quote.reserved_output_tokens),
      maxCostMicros: Number(quote.reserved_cost_micros),
    };
    const limit = mandatoryFloors[dimension] + optional[dimension];
    const f = fixture(t, { bMode: "auto", workers: [worker()], limits: { [dimension]: limit } });
    const result = await f.execute();
    assertCompletedIgnore(f, result);
    assertUsage(f, result, ["summary", "decision", "answer"]);
    const summary = result.calls.find(call => call.purpose === "summary")!;
    for (const field of ["reserved_input_tokens", "reserved_output_tokens", "reserved_cost_micros"] as const)
      assert.equal(summary[field], quote[field], "the positive control uses exactly the measured reservation");
    assert.equal(result.receipt.summaries.find((plan: any) => plan.personaId === f.persona.id)?.status, "generated");
    assert.equal(result.receipt.summaries.find((plan: any) => plan.personaId === f.b.id)?.status, "reused");
    assert.equal(f.app.db.prepare("SELECT count(*) n FROM app_rolling_summaries").get()!.n, 1);
  });
}
