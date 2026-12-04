import test from "node:test";
import assert from "node:assert/strict";
import { devCases, renderInput } from "./dataset.ts";
import { runGenerationCase } from "./flow.ts";
import { roleFixture } from "./roles.ts";

for (const item of devCases) {
  test(`DATA-1 ${item.id}: actual worker, Supervisor and room-reader inputs`, async () => {
    const normalizedAnswerRequests: string[] = [];
    for (const variant of ["N0", "N1"] as const) {
      const run = await runGenerationCase(item, variant, "0".repeat(40));
      const { trace } = run;
      const { persona } = roleFixture(variant);
      assert.equal(run.failure, null);
      assert.deepEqual(trace.decisions, [{ agentId: "neutral-supervisor", outcome: "RESPOND", source: "recipient_target" }]);
      const workers = variant === "N1" ? ["task-analyst", "evidence-checker"] : [];
      assert.equal(run.workerCalls, workers.length);
      assert.deepEqual(run.workerOrder, workers);
      assert.deepEqual(run.workerInputs, variant === "N1" ? [
        { workerId: "task-analyst", priorReportIds: [] },
        { workerId: "evidence-checker", priorReportIds: ["task-analyst"] },
      ] : []);
      assert.deepEqual(trace.calls.map(call => call.purpose), [...workers.map(() => "subagent"), "answer"]);
      assert.equal(run.answerCalls, 1);
      assert.deepEqual(run.answerSourceIds, item.sources.map(source => source.id));
      assert.deepEqual(run.answerWorkerReportIds, []);
      assert.deepEqual(trace.seenReportIds, variant === "N1" ? [[], ["task-analyst"], []] : [[]]);
      assert.equal(run.publicAnswer, "構造試験の応答を受領しました。");
      assert.deepEqual(trace.publicReportIds, []);
      assert.deepEqual(trace.publicPurposes, ["answer"]);
      assert.equal(trace.internalSegments, 0);

      // Require positive receipt evidence for every negative delivery assertion.
      assert.deepEqual(trace.workerReceipts.map(row => row.workerId), workers);
      assert.equal(new Set(trace.workerReceipts.map(row => row.messageId)).size, workers.length);
      for (const row of trace.workerReceipts) {
        assert.ok(row.messageId);
        assert.equal(row.channel, "debug_thoughts");
        assert.equal(row.visibility, "developer_only");
        assert.equal(row.matchesResponse, true);
      }
      for (const [index, call] of trace.calls.entries()) {
        assert.equal(call.model, "synthetic");
        assert.equal(call.thinkingBudget, 0);
        const original = {
          type: "MAP_HISTORY_MESSAGE", messageId: trace.inputId, speaker: { kind: "human" },
          segments: [{ channel: "public_message", visibility: "public", content: renderInput(item) }],
        };
        assert.equal(call.contents.length, 1);
        assert.equal(call.contents[0].role, "user");
        assert.equal(call.contents[0].parts.length, 1);
        const part = call.contents[0].parts[0];
        assert.ok("text" in part);
        assert.deepEqual(JSON.parse(part.text), original);

        const isWorker = call.purpose === "subagent";
        if (isWorker) assert.ok(call.systemInstruction.includes(persona.subAgents[index].systemInstruction));
        else assert.ok(call.systemInstruction.includes(persona.systemInstruction));
        for (const source of item.sources) assert.ok(!call.systemInstruction.includes(source.text));
        const manifest = trace.manifests[index];
        assert.equal(manifest.personaId, "neutral-supervisor");
        assert.equal(manifest.audience, isWorker ? "private" : "room");
        const dependencyIds = manifest.messages.map((message: {id: string}) => message.id);
        assert.deepEqual(dependencyIds, isWorker && index === 1
          ? [trace.inputId, trace.workerReceipts[0].messageId]
          : [trace.inputId]);
      }
      // Compare the entire dispatched public request, normalizing only the real
      // per-database message ID. This also detects new context beyond our markers.
      normalizedAnswerRequests.push(JSON.stringify(trace.calls.at(-1)).replaceAll(trace.inputId, "<current-input>"));
    }
    assert.equal(normalizedAnswerRequests[0], normalizedAnswerRequests[1]);
  });
}
