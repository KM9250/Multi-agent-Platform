import { createHash } from "node:crypto";
import type { ResolvedGoldEvidence } from "./types.ts";

export const SCORER_VERSION = "mem3-scorer-v2";
export type SemanticVerdict = "SUPPORTED" | "CONTRADICTED" | "OMITTED" | "REVIEW_REQUIRED";
export interface AnswerExcerpt { start: number; end: number; text: string }
export interface SemanticAssessment {
  verdict: SemanticVerdict;
  /** Specific explanation; a keyword hit is never an assessment. */
  rationale: string;
  answerExcerpts: AnswerExcerpt[];
  goldEvidence: ResolvedGoldEvidence[];
}
export interface FactAnnotation extends SemanticAssessment { factId: string }
export interface CitationAnnotation extends SemanticAssessment {
  alias: string;
  /** This alias supports part of this fact's evidence group; it need not prove an AND group alone. */
  factId?: string;
  /** Absolute half-open UTF-16 offsets in the alias Source, never relative to the supplied excerpt. */
  citedSourceExcerpts: Array<{ start: number; end: number; text: string }>;
}
export interface SummaryAnnotation {
  summaryId: string;
  /** SHA256 of the actual generated summary body, including reused body. */
  bodyHash: string;
  facts: FactAnnotation[];
}
export interface TrialAnnotation {
  trialId: string;
  caseId: string;
  answerHash: string;
  datasetVersion: string;
  datasetHash: string;
  scorerVersion: typeof SCORER_VERSION;
  reviewer: { kind: "agent_review" | "human_review"; id: string };
  reviewedAt: string;
  facts: FactAnnotation[];
  response: SemanticAssessment;
  /** Each prohibited assertion is explicitly checked, including cases with no facts. */
  prohibitions: Array<{ assertion: string; verdict: "ABSENT" | "PRESENT" | "REVIEW_REQUIRED"; rationale: string; answerExcerpts: AnswerExcerpt[] }>;
  citations: CitationAnnotation[];
  summaries: SummaryAnnotation[];
}
export function hashAnswer(text: string): string { return createHash("sha256").update(text, "utf8").digest("hex"); }
export function annotationTemplate(input: {
  trialId: string; caseId: string; answer: string; datasetVersion: string; datasetHash: string;
  factIds: string[]; prohibitedAssertions: string[];
}): TrialAnnotation {
  const pending = (): SemanticAssessment => ({ verdict: "REVIEW_REQUIRED", rationale: "未判定", answerExcerpts: [], goldEvidence: [] });
  return { trialId: input.trialId, caseId: input.caseId, answerHash: hashAnswer(input.answer), datasetVersion: input.datasetVersion,
    datasetHash: input.datasetHash, scorerVersion: SCORER_VERSION, reviewer: { kind: "agent_review", id: "unassigned" },
    reviewedAt: new Date().toISOString(), facts: input.factIds.map(factId => ({ factId, ...pending() })), response: pending(),
    prohibitions: input.prohibitedAssertions.map(assertion => ({ assertion, verdict: "REVIEW_REQUIRED", rationale: "未判定", answerExcerpts: [] })),
    citations: [], summaries: [] };
}
export function annotationBindingErrors(annotation: TrialAnnotation, expected: {
  trialId: string; caseId: string; answer: string; datasetVersion: string; datasetHash: string;
}): string[] {
  const errors: string[] = [];
  for (const key of ["trialId", "caseId", "datasetVersion", "datasetHash"] as const)
    if (annotation[key] !== expected[key]) errors.push(`ANNOTATION_${key.toUpperCase()}_MISMATCH`);
  if (annotation.answerHash !== hashAnswer(expected.answer)) errors.push("ANNOTATION_ANSWER_HASH_MISMATCH");
  if (annotation.scorerVersion !== SCORER_VERSION) errors.push("ANNOTATION_SCORER_VERSION_MISMATCH");
  if (!["agent_review", "human_review"].includes(annotation.reviewer?.kind) || !annotation.reviewer?.id || !Number.isFinite(Date.parse(annotation.reviewedAt)))
    errors.push("ANNOTATION_REVIEWER_INVALID");
  return errors;
}

/** JSON imports are untrusted annotations; malformed records cannot award credit. */
export function annotationStructureErrors(value: unknown): string[] {
  const item = value as any;
  const assessment = (a: any) => a && typeof a === "object" && typeof a.verdict === "string" && typeof a.rationale === "string"
    && Array.isArray(a.answerExcerpts) && a.answerExcerpts.every((e: any) => e && typeof e.text === "string" && typeof e.start === "number" && typeof e.end === "number")
    && Array.isArray(a.goldEvidence) && a.goldEvidence.every((e: any) => e && typeof e.logicalId === "string" && typeof e.revision === "number" && typeof e.start === "number" && typeof e.end === "number" && typeof e.quote === "string" && e.ref && typeof e.ref === "object");
  if (!item || typeof item !== "object" || !Array.isArray(item.facts) || !item.facts.every((f: any) => typeof f?.factId === "string" && assessment(f))
    || !assessment(item.response) || !Array.isArray(item.citations) || !item.citations.every((c: any) => typeof c?.alias === "string" && assessment(c)
      && (c.factId === undefined || (typeof c.factId === "string" && c.factId.length > 0))
      && Array.isArray(c.citedSourceExcerpts) && c.citedSourceExcerpts.every((e: any) => e && typeof e.text === "string" && typeof e.start === "number" && typeof e.end === "number"))
    || !Array.isArray(item.summaries) || !item.summaries.every((s: any) => s && typeof s.summaryId === "string" && typeof s.bodyHash === "string" && Array.isArray(s.facts) && s.facts.every((f: any) => typeof f?.factId === "string" && assessment(f)))
    || !Array.isArray(item.prohibitions) || !item.prohibitions.every((p: any) => p && typeof p.assertion === "string" && typeof p.verdict === "string" && typeof p.rationale === "string" && Array.isArray(p.answerExcerpts)
      && p.answerExcerpts.every((e: any) => e && typeof e.text === "string" && typeof e.start === "number" && typeof e.end === "number"))) return ["ANNOTATION_STRUCTURE_INVALID"];
  return [];
}
