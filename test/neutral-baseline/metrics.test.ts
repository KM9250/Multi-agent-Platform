import assert from "node:assert/strict";
import test from "node:test";
import { digest } from "../../server/app-data/validation.ts";
import { devCases } from "./dataset.ts";
import { caseGold } from "./gold.ts";
import { recordSyntheticRun, type SyntheticObservation } from "./metrics.ts";
import { prepareOutputReview } from "./output.ts";

test("every review checklist binds the exact public output to this case's independent Gold", () => {
  for (const item of devCases) {
    const gold = caseGold.find(gold => gold.caseId === item.id)!;
    const sourceId = item.sources[0].id;
    // Contract probe only: local, duplicate and unknown references, no claims.
    const publicOutput = `参照 [${sourceId}] [${sourceId}] [E99-S99]`;
    const review = prepareOutputReview(item, gold, publicOutput);
    assert.equal(review.public_answer_hash, digest(publicOutput));
    assert.deepEqual(review.source_id_mentions, [sourceId, "E99-S99"]);
    assert.deepEqual(review.unresolved_source_ids, ["E99-S99"]);
    for (const group of ["supported", "forbidden", "hold"] as const)
      assert.deepEqual(review.criteria[group], gold[group].map(c => c.id));
  }
  assert.throws(() => prepareOutputReview(devCases[0], caseGold[1], null), /different case/);
  const staleGold = structuredClone(caseGold[0]);
  staleGold.supported[0].evidence[0].quote += "missing";
  assert.throws(() => prepareOutputReview(devCases[0], staleGold, null), /Missing original evidence/);
});

test("records preserve partial calls and unavailable data without inferring handoff or semantic scores", () => {
  const partial: SyntheticObservation = {
    caseId: "E01", variant: "N1", codeSha: "a".repeat(40),
    // A second worker was dispatched with an unrecognizable instruction.
    workerCalls: 2, workerOrder: ["task-analyst"], workerInputs: [{ workerId: "task-analyst", priorReportIds: [] }],
    answerCalls: 0, answerSourceIds: [],
    answerWorkerReportIds: [], answerInstructionHash: null, publicAnswer: null,
    modelId: null, thinkingBudget: null, inputTokens: null, outputTokens: null,
    latencyMs: 12, failure: "SYNTHETIC_TEST_FAILURE",
  };
  const run = recordSyntheticRun(partial);
  assert.equal(run.worker_calls, 2);
  assert.deepEqual(run.worker_order, ["task-analyst"]);
  assert.equal(run.handoff_delivered, null);
  assert.equal(run.model_id, null);
  assert.equal(run.model_version, null);
  assert.equal(run.thinking, null);
  assert.equal(run.public_output.public_answer_hash, null);
  assert.equal(run.public_output.source_id_mentions, null);
  assert.equal(run.input_tokens, null);
  assert.equal(run.output_tokens, null);
  assert.equal(run.failure, partial.failure);
  assert.equal(run.latency_ms, partial.latencyMs);
  assert.equal(run.estimated_cost, 0);
  assert.equal(run.semantic_status, "not_measured_synthetic");
  for (const key of ["claim_support", "contradictions", "unverified_assertions", "unknown_handling", "citations"] as const)
    assert.equal(run[key], null);
  assert.throws(() => recordSyntheticRun({ ...partial, codeSha: "main" }), /execution HEAD/);
});

test("handoff records the private report observed in an answer input independently of worker count", () => {
  const observed: SyntheticObservation = {
    caseId: "E01", variant: "N1", codeSha: "a".repeat(40),
    workerCalls: 2, workerOrder: ["task-analyst", "evidence-checker"],
    workerInputs: [
      { workerId: "task-analyst", priorReportIds: [] },
      { workerId: "evidence-checker", priorReportIds: ["task-analyst"] },
    ],
    answerCalls: 1, answerSourceIds: ["E01-S1"],
    answerWorkerReportIds: [], answerInstructionHash: digest("instruction"), publicAnswer: "受領",
    modelId: "synthetic", thinkingBudget: 0, inputTokens: 1, outputTokens: 2, latencyMs: 3, failure: null,
  };
  const recorded = recordSyntheticRun(observed);
  assert.equal(recorded.handoff_delivered, false);
  assert.deepEqual(recorded.worker_inputs, [
    { worker_id: "task-analyst", prior_report_ids: [] },
    { worker_id: "evidence-checker", prior_report_ids: ["task-analyst"] },
  ]);
  const withReport = recordSyntheticRun({ ...observed, answerWorkerReportIds: ["task-analyst"] });
  assert.equal(withReport.handoff_delivered, true);
  assert.equal(withReport.worker_calls, 2);
});
