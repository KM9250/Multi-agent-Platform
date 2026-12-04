import { DATASET_HASH, DATASET_VERSION, devCases } from "./dataset.ts";
import { caseGold, GOLD_HASH, GOLD_VERSION } from "./gold.ts";
import { prepareOutputReview } from "./output.ts";
import { roleFixture, type Variant } from "./roles.ts";

/** The DATA-1 capture point supplies these observations. Counts and order may
 * reflect a partial run. Null means a measurement was unavailable. */
export interface SyntheticObservation {
  caseId: string;
  variant: Variant;
  codeSha: string;
  workerCalls: number;
  workerOrder: string[];
  workerInputs: { workerId: string; priorReportIds: string[] }[];
  answerSourceIds: string[];
  answerWorkerReportIds: string[];
  answerCalls: number;
  answerInstructionHash: string | null;
  publicAnswer: string | null;
  modelId: string | null;
  thinkingBudget: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number;
  failure: string | null;
}

export function recordSyntheticRun(observed: SyntheticObservation) {
  const item = devCases.find(item => item.id === observed.caseId);
  const gold = caseGold.find(gold => gold.caseId === observed.caseId);
  if (!item || !gold) throw new Error(`Unknown baseline case: ${observed.caseId}`);
  if (!/^[a-f0-9]{40}$/.test(observed.codeSha)) throw new Error("Expected full execution HEAD");
  const fixture = roleFixture(observed.variant);
  return {
    mode: "synthetic" as const,
    case_id: item.id,
    variant: observed.variant,
    dataset_version: DATASET_VERSION,
    dataset_hash: DATASET_HASH,
    gold_version: GOLD_VERSION,
    gold_hash: GOLD_HASH,
    prompt_hash: fixture.promptHash,
    code_sha: observed.codeSha,
    configured_model_id: fixture.persona.model,
    configured_thinking_budget: fixture.persona.thinkingBudget,
    // Model and thinking were observed on the answer adapter input. No LLM ran.
    model_id: observed.modelId,
    model_version: null,
    thinking: observed.thinkingBudget,
    worker_calls: observed.workerCalls,
    worker_order: observed.workerOrder,
    worker_inputs: observed.workerInputs.map(input => ({
      worker_id: input.workerId, prior_report_ids: input.priorReportIds,
    })),
    answer_calls: observed.answerCalls,
    answer_instruction_hash: observed.answerInstructionHash,
    answer_source_ids: observed.answerSourceIds,
    answer_worker_report_ids: observed.answerWorkerReportIds,
    handoff_delivered: observed.answerCalls ? observed.answerWorkerReportIds.length > 0 : null,
    public_output: prepareOutputReview(item, gold, observed.publicAnswer),
    semantic_status: "not_measured_synthetic" as const,
    claim_support: null,
    contradictions: null,
    unverified_assertions: null,
    unknown_handling: null,
    citations: null,
    token_usage_basis: "synthetic_adapter" as const,
    input_tokens: observed.inputTokens,
    output_tokens: observed.outputTokens,
    estimated_cost: 0,
    cost_currency: "USD" as const,
    latency_ms: observed.latencyMs,
    failure: observed.failure,
  };
}
