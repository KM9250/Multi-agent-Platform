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
  const recordedUsage = { ...usage, costBasis: "TOKEN_USAGE_ESTIMATE",
    modelProvenance: { requestedModel: "synthetic", modelVersion: null, responseId: null, providerFinishReason: null },
    pricingSnapshot: { version: "synthetic-summary-meter-v1", currency: "USD", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000 } };
  assert.equal(result.receipt.callCount, visiblePurposes.length);
  assert.deepEqual(result.receipt.usage.map((call: any) => call.purpose), visiblePurposes);
  for (const call of result.receipt.usage) {
    assert.equal(call.state, "COMPLETED");
    assert.equal(call.completeness, "COMPLETE");
    assert.deepEqual(call.usage, recordedUsage);
    assert.equal(call.actualCostMicros, 16);
  }
  for (const call of result.calls) {
    assert.equal(call.state, "COMPLETED");
    assert.equal(call.usage_state, "COMPLETE");
    assert.deepEqual(JSON.parse(String(call.usage_json)), recordedUsage);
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

function thinkingFixture(t: any, options: {
  aMode?: "auto" | "off"; bMode?: "auto" | "off"; messages?: number;
  decision?: "IGNORE" | "RESPOND" | "STAMP:ACK"; thinkingBudget?: number;
  rejectThinking?: boolean; limits?: NonNullable<Parameters<typeof summaryFixture>[0]>["limits"];
} = {}) {
  const f = fixture(t, { ...options, workers: [], rejectThinking: options.rejectThinking ?? true });
  const b = f.repository.getPersona(f.actor, f.room.id, f.b.id);
  f.repository.updatePersona(f.actor, f.room.id, b.id, {
    expectedRevision: b.revision, thinkingBudget: options.thinkingBudget ?? 128,
  });
  return f;
}

function assertThinkingDecision(f: ReturnType<typeof fixture>, result: Awaited<ReturnType<ReturnType<typeof fixture>["execute"]>>, outcome: string) {
  assert.equal(result.receipt.decisions.find((entry: any) => entry.agentId === f.b.id)?.outcome, outcome);
  const index = result.calls.findIndex(call => call.persona_id === f.b.id && call.purpose === "decision");
  assert(index >= 0);
  assert.equal(f.provider.calls[index].thinkingBudget, undefined, "decision never sends the Persona's answer-only Thinking setting");
  assert.equal(JSON.parse(String(result.calls[index].manifest_json)).thinkingBudget, undefined);
  assert.equal(result.calls.filter(call => call.persona_id === f.b.id && call.purpose === "subagent").length, 0);
}

function assertThinkingPlan(f: ReturnType<typeof fixture>, result: Awaited<ReturnType<ReturnType<typeof fixture>["execute"]>>, expected: "off" | "reused" | "generated") {
  const plan = JSON.parse(String(f.app.db.prepare("SELECT plan_json FROM app_summary_plans WHERE run_id=? AND persona_id=?")
    .get(result.accepted.runId, f.b.id)!.plan_json));
  assert.equal(plan.mode, expected === "off" ? "off" : "auto");
  assert.equal(result.receipt.summaries.find((entry: any) => entry.personaId === f.b.id)?.status, expected);
  if (expected !== "off") assert.equal(plan.refs.length, 1);
  for (const call of result.calls.filter(call => call.persona_id === f.b.id && ["decision", "answer"].includes(String(call.purpose))))
    assert.deepEqual(JSON.parse(String(call.manifest_json)).summaries ?? [], plan.refs,
      "B consumes its fixed plan without replacing or regenerating the summary after decision");
}

for (const bMode of ["off", "auto"] as const) for (const decision of ["IGNORE", "STAMP:ACK", "RESPOND"] as const) {
  test(`MEM-3B F-02 unsupported answer Thinking is conditional on B ${decision} with summary ${bMode}`, async t => {
    const f = thinkingFixture(t, { bMode, decision });
    const result = await f.execute();
    assertThinkingDecision(f, result, decision === "STAMP:ACK" ? "STAMP" : decision);
    assertThinkingPlan(f, result, bMode === "auto" ? "reused" : "off");
    assert.equal(result.calls.filter(call => call.persona_id === f.b.id && call.purpose === "answer").length, 0);
    if (decision === "RESPOND") {
      // Existing Generation validates every responding answer before sending any.
      assert.equal(result.receipt.status, "FAILED");
      assert.equal(result.receipt.errorCode, "THINKING_BUDGET_UNSUPPORTED");
      assert.equal(result.receipt.results.length, 0);
      assertUsage(f, result, ["summary", "decision"]);
    } else {
      assert.equal(result.receipt.status, "COMPLETED", JSON.stringify(result.receipt));
      assert.equal(result.receipt.errorCode, undefined);
      assert.deepEqual(result.receipt.results.map((message: any) => message.agentId), [f.persona.id]);
      if (decision === "STAMP:ACK") assert.equal(result.receipt.reactions.find((entry: any) => entry.agentId === f.b.id)?.semantic, "ACK");
      assertUsage(f, result, ["summary", "decision", "answer"]);
    }
    const sent = f.provider.calls.length;
    await f.generation.execute(result.accepted.runId);
    assert.equal(f.provider.calls.length, sent, "completed and failed runs never replay their paid calls");
  });
}

for (const bMode of ["off", "auto"] as const) {
  test(`MEM-3B F-02 short history ignores unused answer Thinking with B summary ${bMode}`, async t => {
    const f = thinkingFixture(t, { bMode, messages: 4 });
    const result = await f.execute();
    assertCompletedIgnore(f, result);
    assertThinkingDecision(f, result, "IGNORE");
    assertUsage(f, result, ["decision", "answer"]);
    if (bMode === "auto") assert.equal(result.receipt.summaries.find((entry: any) => entry.personaId === f.b.id)?.reason, "NO_ELIGIBLE_HISTORY");
  });
}

for (const bMode of ["off", "auto"] as const) for (const decision of ["IGNORE", "STAMP:ACK", "RESPOND"] as const) {
  test(`MEM-3B F-02 supported Thinking above answer output limit is conditional on B ${decision} with summary ${bMode}`, async t => {
    const f = thinkingFixture(t, { bMode, decision, rejectThinking: false, limits: { maxOutputTokens: 64 } });
    const result = await f.execute();
    assertThinkingDecision(f, result, decision === "STAMP:ACK" ? "STAMP" : decision);
    assertThinkingPlan(f, result, bMode === "auto" ? "reused" : "off");
    assert.equal(result.calls.filter(call => call.persona_id === f.b.id && call.purpose === "answer").length, 0);
    if (decision === "RESPOND") {
      assert.equal(result.receipt.status, "FAILED");
      assert.equal(result.receipt.errorCode, "THINKING_BUDGET_LIMIT");
      assert.equal(result.receipt.results.length, 0);
      assertUsage(f, result, ["summary", "decision"]);
    } else {
      assert.equal(result.receipt.status, "COMPLETED", JSON.stringify(result.receipt));
      assert.equal(result.receipt.errorCode, undefined);
      assert.deepEqual(result.receipt.results.map((message: any) => message.agentId), [f.persona.id]);
      if (decision === "STAMP:ACK") assert.equal(result.receipt.reactions.find((entry: any) => entry.agentId === f.b.id)?.semantic, "ACK");
      assertUsage(f, result, ["summary", "decision", "answer"]);
    }
  });
}

for (const bMode of ["off", "auto"] as const) for (const invalid of ["capability", "output limit"] as const) {
  test(`MEM-3B F-02 explicit B rejects answer Thinking ${invalid} before optional spending with summary ${bMode}`, async t => {
    const f = thinkingFixture(t, { bMode, rejectThinking: invalid === "capability",
      limits: invalid === "output limit" ? { maxOutputTokens: 64 } : undefined });
    const result = await f.execute({ type: "agent", agentIds: [f.persona.id, f.b.id] });
    assert.equal(result.receipt.status, "FAILED");
    assert.equal(result.receipt.errorCode, invalid === "capability" ? "THINKING_BUDGET_UNSUPPORTED" : "THINKING_BUDGET_LIMIT");
    assert.equal(result.receipt.results.length, 0);
    assert.equal(result.receipt.decisions.length, 0);
    assertUsage(f, result, []);
    assert.equal(f.app.db.prepare("SELECT count(*) n FROM app_rolling_summaries").get()!.n, 0);
  });
}

for (const recipientKind of ["all", "group", "mention"] as const) {
  test(`MEM-3B F-02 ${recipientKind} recipient keeps mandatory answer Thinking validation before summary`, async t => {
    const f = thinkingFixture(t, { bMode: "auto" });
    if (recipientKind === "group") {
      const b = f.repository.getPersona(f.actor, f.room.id, f.b.id);
      f.repository.updatePersona(f.actor, f.room.id, b.id, { expectedRevision: b.revision, groups: ["reviewers"] });
    }
    const recipient = recipientKind === "mention" ? { type: "auto" }
      : recipientKind === "group" ? { type: "group", groupId: "reviewers" } : { type: "all" };
    const accepted = f.accept(recipientKind === "mention" ? "@Persona B continue the public plan." : "Continue the public plan.", { recipient });
    await f.generation.execute(accepted.runId);
    const result = { accepted, receipt: f.generation.get(f.actor, f.room.id, accepted.runId), calls: f.calls(accepted.runId), manifest: f.manifest(accepted.runId) };
    assert.equal(result.receipt.status, "FAILED");
    assert.equal(result.receipt.errorCode, "THINKING_BUDGET_UNSUPPORTED");
    assertUsage(f, result, []);
  });
}

for (const aMode of ["off", "auto"] as const) for (const decision of ["IGNORE", "RESPOND"] as const) {
  test(`MEM-3B F-02 valid positive Thinking survives B ${decision} with summaries ${aMode}`, async t => {
    const f = thinkingFixture(t, { aMode, bMode: aMode, decision, rejectThinking: false });
    const result = await f.execute();
    assert.equal(result.receipt.status, "COMPLETED", JSON.stringify(result.receipt));
    assertThinkingDecision(f, result, decision);
    assertThinkingPlan(f, result, aMode === "auto" ? "reused" : "off");
    const purposes = [...(aMode === "auto" ? ["summary"] : []), "decision", "answer", ...(decision === "RESPOND" ? ["answer"] : [])];
    assertUsage(f, result, purposes);
    const bAnswers = result.calls.map((call, index) => ({ call, index })).filter(({ call }) => call.persona_id === f.b.id && call.purpose === "answer");
    assert.equal(bAnswers.length, decision === "RESPOND" ? 1 : 0);
    for (const { call, index } of bAnswers) {
      assert.equal(f.provider.calls[index].thinkingBudget, 128);
      assert.equal(JSON.parse(String(call.manifest_json)).thinkingBudget, 128);
    }
    assert.equal(f.repository.getPersona(f.actor, f.room.id, f.b.id).thinkingBudget, 128);
  });
}

test("MEM-3B F-02 undecided B can generate its own summary while answer Thinking exceeds its output limit", async t => {
  const f = thinkingFixture(t, { aMode: "off", bMode: "auto", rejectThinking: false, limits: { maxOutputTokens: 64 } });
  const result = await f.execute();
  assertCompletedIgnore(f, result);
  assertThinkingDecision(f, result, "IGNORE");
  assertThinkingPlan(f, result, "generated");
  assertUsage(f, result, ["summary", "decision", "answer"]);
  assert.equal(result.calls.find(call => call.purpose === "summary")!.persona_id, f.b.id);
  assert.equal(f.provider.calls[0].thinkingBudget, undefined, "summary does not send the unused answer Thinking setting");
});

test("MEM-3B F-02 insufficient summary budget falls back to raw decision without validating unused answer Thinking", async t => {
  const f = thinkingFixture(t, { bMode: "auto", rejectThinking: false, limits: { maxOutputTokens: 64, maxCalls: 3 } });
  const result = await f.execute();
  assertCompletedIgnore(f, result);
  assertThinkingDecision(f, result, "IGNORE");
  assertUsage(f, result, ["decision", "answer"]);
  assert(result.receipt.summaries.every((entry: any) => entry.reason === "SUMMARY_BUDGET_INSUFFICIENT"));
  for (const call of f.provider.calls) assert(JSON.stringify(call.contents).includes("Public history 2."));
});

test("MEM-3B F-02 summary planning still rejects mandatory decision input above capacity", async t => {
  const f = thinkingFixture(t, { aMode: "off", bMode: "auto", rejectThinking: false,
    limits: { maxOutputTokens: 64, maxInputTokens: 1024 } });
  const result = await f.execute();
  assert.equal(result.receipt.status, "FAILED");
  assert.equal(result.receipt.errorCode, "CONTEXT_LIMIT");
  assertUsage(f, result, []);
});

test("MEM-3B F-02 late answer Thinking rejection preserves an already completed A answer and paid usage", async t => {
  const f = thinkingFixture(t, { bMode: "auto", decision: "RESPOND", rejectThinking: false });
  f.provider.validateThinkingBudget = (_model, budget) => {
    if (budget && f.provider.calls.some(call => call.purpose === "answer")) throw new Error("Synthetic capability withdrawn after A answer");
  };
  const result = await f.execute();
  assert.equal(result.receipt.status, "PARTIAL");
  assert.equal(result.receipt.errorCode, "THINKING_BUDGET_UNSUPPORTED");
  assert.deepEqual(result.receipt.results.map((entry: any) => entry.agentId), [f.persona.id]);
  assertThinkingDecision(f, result, "RESPOND");
  assertThinkingPlan(f, result, "reused");
  assertUsage(f, result, ["summary", "decision", "answer"]);
  assert.equal(result.calls.filter(call => call.persona_id === f.b.id && call.purpose === "answer").length, 0);
  await f.generation.execute(result.accepted.runId);
  assert.equal(f.provider.calls.length, 3);
});

test("MEM-3B F-02 size-only summary planning never authorizes an actual answer with invalid Thinking", async t => {
  const f = thinkingFixture(t, { aMode: "off", bMode: "auto", rejectThinking: false, limits: { maxOutputTokens: 64 } });
  const accepted = f.accept("Continue the public project plan.", { recipient: { type: "agent", agentIds: [f.persona.id] } });
  const request = JSON.parse(String(f.app.db.prepare("SELECT request_json FROM app_generation_runs WHERE run_id=?").get(accepted.runId)!.request_json));
  const binding = { ...request.inputBinding, recipient: request.recipient, runId: accepted.runId, requiresDecision: true };
  const compiler = f.generation.compiler;
  const prepared = await compiler.prepareSummary(f.actor, f.room.id, f.b.id, "synthetic", "synthetic", binding, "auto");
  assert(prepared.candidate, "undecided B can estimate its answer size and prepare a decision summary");
  assert.equal(prepared.candidate.context.manifest.purpose, "summary");
  assert.equal(prepared.candidate.context.manifest.thinkingBudget, undefined);
  assert.equal(f.provider.calls.length, 0, "planning grants no dispatch authority");
  await assert.rejects(compiler.compile(f.actor, f.room.id, f.b.id, "answer", "synthetic", "synthetic", undefined,
    binding, { omit: new Set(), allowOverLimit: true }), { code: "THINKING_BUDGET_LIMIT" });
  await assert.rejects(compiler.prepareSummary(f.actor, f.room.id, f.b.id, "synthetic", "synthetic",
    { ...binding, requiresDecision: false }, "auto"), { code: "THINKING_BUDGET_LIMIT" });
  assert.equal(f.provider.calls.length, 0);
});

test("MEM-3B F-02 regeneration validates mandatory answer Thinking before optional summary", async t => {
  const f = thinkingFixture(t, { aMode: "off", bMode: "off", decision: "RESPOND", rejectThinking: false });
  const first = await f.execute({ type: "all" });
  assert.equal(first.receipt.status, "COMPLETED");
  assertUsage(f, first, ["answer", "answer"]);
  const original = first.receipt.results.find((entry: any) => entry.agentId === f.b.id)!;
  const b = f.repository.getPersona(f.actor, f.room.id, f.b.id);
  f.repository.updatePersona(f.actor, f.room.id, b.id, { expectedRevision: b.revision, summaryMode: "auto" });
  f.provider.validateThinkingBudget = (_model, budget) => { if (budget) throw new Error("unsupported"); };
  const accepted = f.generation.regenerate(f.actor, f.room.id, original.id, { requestId: "f02-regenerate", expectedRevision: original.revision });
  await f.generation.execute(accepted.runId);
  const result = f.generation.get(f.actor, f.room.id, accepted.runId);
  assert.equal(result.status, "FAILED");
  assert.equal(result.errorCode, "THINKING_BUDGET_UNSUPPORTED");
  assert.equal(result.callCount, 0);
  assert.equal(result.usage.length, 0);
  assert.equal(result.results.length, 0);
  assert.equal(f.calls(accepted.runId).length, 0);
  assert.equal(f.app.db.prepare("SELECT count(*) n FROM app_generation_receipts WHERE run_id=?").get(accepted.runId)!.n, 0);
  assert.equal(f.provider.calls.length, 2, "regeneration does not add any summary or answer dispatch");
  assert.equal(f.repository.getMessage(f.actor, f.room.id, original.id, original.revision).content, original.content);
});
