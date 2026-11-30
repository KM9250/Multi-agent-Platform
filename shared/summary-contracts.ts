/** Browser-safe, immutable references for derived public conversation summaries. */
export const SUMMARY_CONTRACT = "MAP-MEM-3:ROLLING_SUMMARY:1" as const;
export const SUMMARY_CONTEXT_CONTRACT = "MAP-MEM-3:CONTEXT:2" as const;
export const SUMMARY_POLICY_VERSION = "map-rolling-summary-policy-v1" as const;
export const SUMMARY_PROMPT_VERSION = "map-rolling-summary-prompt-v1" as const;
export const SUMMARY_FORMAT_VERSION = SUMMARY_CONTRACT;
export const SUMMARY_ESTIMATOR_VERSION = "utf8-bytes-div3-v1" as const;
export type SummaryMode = "off" | "auto";
export interface SummarySource {
  id: string;
  revision: number;
  revisionId: string;
  seq: number;
  recordedAt: number;
  segments: Array<{ id: string; digest: string; channel: "public_message" | "shared_summary" }>;
  speaker?: { kind: "human" | "persona"; personaId?: string; name?: string; revision?: number };
}
export interface SummaryRef {
  summaryId: string;
  version: number;
  digest: string;
  sourceDigest: string;
  producerCallId: string;
  sources: SummarySource[];
}
export interface RollingSummaryPlan {
  refs: SummaryRef[];
  mode: SummaryMode;
  reason?: string;
  generated?: boolean;
}
export interface SummaryGeneration {
  sources: SummarySource[];
  sourceDigest: string;
  settingsDigest: string;
  policyVersion: typeof SUMMARY_POLICY_VERSION;
  promptVersion: typeof SUMMARY_PROMPT_VERSION;
  formatVersion: typeof SUMMARY_FORMAT_VERSION;
  estimatorVersion: typeof SUMMARY_ESTIMATOR_VERSION;
}
export interface SummaryBody {
  items: Array<{
    kind: "decision" | "constraint" | "open_issue" | "hypothesis" | "revision" | "context";
    text: string;
    sourceAliases: string[];
  }>;
}
