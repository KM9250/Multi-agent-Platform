import type { TurnContext } from "../../../shared/context-contracts.ts";
import type { SourceRef } from "../../../shared/search-sources.ts";

export type EvalSplit = "dev" | "heldout";
export type EvalCategory = "memory" | "archive" | "date" | "correction" | "insufficient" | "summary";
export type SummaryCheckpoint = "initial" | "reuse" | "corrected";
export interface FixtureSource {
  logicalId: string;
  target: "memory" | "archive";
  text: string;
  revision: number;
  /** ISO 8601 with an explicit numeric UTC offset. */
  recordedAt: string;
  speaker: string;
  /** Earlier text is imported then corrected through the repository. */
  previousText?: string;
}
export interface FixtureCorrection {
  logicalId: string;
  fromRevision: number;
  toRevision: number;
  text: string;
  recordedAt: string;
}
export interface EvalScenario {
  id: string;
  split: EvalSplit;
  title: string;
  sources: FixtureSource[];
  correction?: FixtureCorrection;
}
export interface GoldEvidence {
  logicalId: string;
  revision: number;
  /** Half-open UTF-16 offsets in fixture source text, matching SourceRef contracts. */
  start: number;
  end: number;
  quote: string;
}
/** OR across groups; AND across the sources inside one group. */
export interface EvidenceGroup { sources: GoldEvidence[] }
export interface GoldFact {
  id: string;
  statement: string;
  evidence: EvidenceGroup[];
  /** True means original source bytes, not a summary ancestor reference, are necessary. */
  requiresOriginal?: boolean;
}
export interface RelevanceJudgment {
  logicalId: string;
  revision: number;
  grade: 0 | 1 | 2;
}
export interface EvalCase {
  id: string;
  scenarioId: string;
  category: EvalCategory;
  split: EvalSplit;
  question: string;
  informationNeed: string;
  checkpoint?: SummaryCheckpoint;
  execution: {
    actor: string;
    room: string;
    persona: string;
    referenceTime: string;
    timeZone: "Asia/Tokyo";
    context: TurnContext;
    historyWindow: number;
    pinFirstMessage: boolean;
    summaryMode: "off" | "auto";
  };
  gold: {
    facts: GoldFact[];
    prohibitedAssertions: string[];
    expectedResponse: "answer" | "clarify" | "abstain";
    relevance: RelevanceJudgment[];
    exactQuoteRequired: boolean;
    /** Cases with no supporting evidence can require a clarification without facts. */
    responseCriterion: string;
  };
}
export interface EvalDataset {
  version: string;
  scoringVersion: string;
  createdAt: string;
  timeZone: "Asia/Tokyo";
  scenarios: EvalScenario[];
  cases: EvalCase[];
}
export interface ResolvedFixtureSource {
  logicalId: string;
  revision: number;
  ref: SourceRef;
  text: string;
}
export interface ResolvedGoldEvidence extends GoldEvidence { ref: SourceRef }
export interface ResolvedGoldFact extends Omit<GoldFact, "evidence"> {
  evidence: { sources: ResolvedGoldEvidence[] }[];
}
export interface ResolvedGold extends Omit<EvalCase["gold"], "facts" | "relevance"> {
  facts: ResolvedGoldFact[];
  relevance: (RelevanceJudgment & { ref: SourceRef })[];
}
