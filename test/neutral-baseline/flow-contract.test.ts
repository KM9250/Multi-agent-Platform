import assert from "node:assert/strict";
import test from "node:test";
import { runFixedSerialPipeline } from "../../services/subagents/fixedSerialPipeline.ts";
import { extractPublicTaskInputs } from "../../services/subagents/privateContext.ts";
import { SubAgentProviderRegistry } from "../../services/subagents/providers/providerRegistry.ts";
import type { SubAgentProviderRequest } from "../../services/subagents/providers/types.ts";
import type { SubAgentTaskContract, SubAgentTaskResult } from "../../services/subagents/types.ts";
import { devCases, renderInput, type DevCase } from "./dataset.ts";
import { roleFixture, type Variant } from "./roles.ts";

// Inspect the contract serialized by SA-1 at its provider boundary. DATA-1's
// public answer request is observed separately in the generation tests.
async function observePipeline(item: DevCase, variant: Variant, wrongId?: "taskId" | "subAgentId") {
  const { persona, personaId } = roleFixture(variant);
  const agent = { ...persona, id: personaId };
  const calls: { request: SubAgentProviderRequest; task: SubAgentTaskContract }[] = [];
  const registry = new SubAgentProviderRegistry();
  registry.registerProvider({
    id: "synthetic",
    async generate(request) {
      const task: SubAgentTaskContract = JSON.parse(request.prompt.split("\n\n").at(-1)!);
      calls.push({ request, task });
      const receipt: SubAgentTaskResult = {
        taskId: task.taskId,
        subAgentId: task.subAgentId,
        status: "completed",
        summary: `receipt/${item.id}/${task.taskId}`,
      };
      if (wrongId) receipt[wrongId] = "different-id";
      return { provider: "synthetic", model: request.model, latencyMs: 0, text: JSON.stringify(receipt) };
    },
  });

  const inputs = extractPublicTaskInputs([
    { id: "prior", role: "model", timestamp: 1, content: "", segments: [
      { id: "private", channel: "private_state", visibility: "self_only", content: "OTHER_PRIVATE_STATE" },
    ] },
    { id: item.id, role: "user", timestamp: 2, content: renderInput(item) },
  ]);
  const outcome = await runFixedSerialPipeline(agent, { sessionId: item.id, inputs, registry });
  return { calls, outcome, agent };
}

for (const item of devCases) {
  test(`SA-1 ${item.id}: only N1 dispatches bound tasks and passes the analyst receipt to the checker`, async () => {
    const solo = await observePipeline(item, "N0");
    assert.equal(solo.outcome.status, "not_configured");
    assert.deepEqual(solo.calls, []);
    assert.deepEqual(solo.outcome.reports, []);

    const { calls, outcome, agent } = await observePipeline(item, "N1");
    assert.equal(outcome.status, "completed");
    const expectedOrder = ["task-analyst", "evidence-checker"];
    assert.deepEqual(calls.map(({ task }) => task.subAgentId), expectedOrder);
    assert.deepEqual(outcome.reports.map(report => report.workerId), expectedOrder);
    assert.notEqual(calls[0].task.taskId, calls[1].task.taskId);

    const original = { name: "user_request", content: renderInput(item), mimeType: "text/plain" };
    const analystReport = {
      workerId: "task-analyst", workerName: agent.subAgents[0].name, status: "completed",
      summary: `receipt/${item.id}/${calls[0].task.taskId}`,
    };
    assert.deepEqual(calls[0].task.inputs, [original]);
    const checkerInputs = calls[1].task.inputs;
    assert.equal(checkerInputs.length, 2);
    assert.deepEqual(checkerInputs[0], original);
    assert.equal(checkerInputs[1].name, "previous_subagent_result_1");
    assert.equal(checkerInputs[1].mimeType, "application/json");
    assert.deepEqual(JSON.parse(checkerInputs[1].content), analystReport);

    calls.forEach(({ task, request }, index) => {
      const worker = agent.subAgents[index];
      assert.ok(task.taskId);
      assert.equal(task.parentAgentId, agent.id);
      assert.equal(task.goal, worker.description);
      assert.equal(task.taskType, worker.capabilities[0]);
      assert.ok(task.constraints?.includes("Use only the explicit task inputs."));
      assert.ok(task.acceptanceCriteria?.includes("Return a valid structured SubAgentTaskResult."));
      assert.equal(request.systemInstruction, worker.systemInstruction);
      assert.equal(request.model, worker.model);
      assert.equal(request.thinkingBudget, worker.thinkingBudget);
      assert.equal(request.maxOutputTokens, worker.maxOutputTokens);
      assert.doesNotMatch(request.prompt, /OTHER_PRIVATE_STATE/);
      assert.equal(outcome.reports[index].summary, `receipt/${item.id}/${task.taskId}`);
    });
  });
}

for (const wrongId of ["taskId", "subAgentId"] as const) {
  test(`SA-1 rejects a mismatched ${wrongId} before the checker receives any input`, async () => {
    const { calls, outcome } = await observePipeline(devCases[0], "N1", wrongId);
    assert.deepEqual(calls.map(({ task }) => task.subAgentId), ["task-analyst"]);
    assert.equal(outcome.status, "failed");
    assert.deepEqual(outcome.reports, []);
    assert.deepEqual(outcome.diagnostics.map(({ errorCode }) => errorCode), ["INVALID_TASK_RESULT"]);
  });
}
