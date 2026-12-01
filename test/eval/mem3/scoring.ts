import type { SourceRef, SearchCitation, SearchTarget } from "../../../shared/search-sources.ts";
import type { ResolvedGold, ResolvedGoldEvidence, ResolvedGoldFact, EvalCategory, EvalSplit, EvalDataset } from "./types.ts";
import type { TrialArtifact } from "./runner.ts";
import { contentHash, resolveGold } from "./dataset.ts";
import { annotationTemplate, annotationBindingErrors, annotationStructureErrors, hashAnswer, SCORER_VERSION, type TrialAnnotation, type CitationAnnotation, type SemanticAssessment, type SemanticVerdict } from "./annotations.ts";

export { SCORER_VERSION, hashAnswer };
export type FailureClass = "routing" | "retrieval" | "packing" | "summary" | "answer" | "citation" | "source_unavailable" | "evaluation_invalid";
export interface Metric { value: number | null; status: "VALID" | "N/A" | "INVALID" | "NOT_OBSERVED"; numerator?: number; denominator: number; reasons: string[] }
export interface RetrievalObservation { target: SearchTarget; top5: SourceRef[]; diagnosticTop10?: SourceRef[]; methods?: string[]; coverage?: unknown }
export interface RetrievalScore { target: SearchTarget; recallAt5: Metric; ndcgAt10: Metric; actualSlots: number; diagnosticSlots: number; duplicateSlots: number; methods: string[]; coverage?: unknown }
export interface RawSupply { channel: "history" | "search"; citation: SearchCitation; text: string; alias?: string }
export interface SummarySupply { channel: "summary"; summaryId: string; text: string; sources: SourceRef[] }
export type SuppliedEvidence = RawSupply | SummarySupply;
export interface EvidenceScore {
  factId: string; retrieved: boolean; searchRaw: boolean; historyRaw: boolean; rawCombined: boolean;
  summaryLineage: boolean; summarySemantic: SemanticVerdict; requirementSatisfied: boolean;
  status: "SEARCH_RAW" | "HISTORY_RAW" | "MIXED_RAW" | "SUMMARY" | "SUMMARY_REVIEW_REQUIRED" | "NOT_SUPPLIED";
}
export interface SummaryObservation { summaryId: string; text: string; sources: SourceRef[]; action: "generated" | "reused" | "rejected" | "not_generated" | "invalidated_replanned"; reason?: string }
export interface ScoringTrial {
  trialId: string; caseId: string; category: EvalCategory; split: EvalSplit; mode: "synthetic" | "live";
  status: string; answer: string; datasetVersion: string; datasetHash: string;
  resolvedGold: ResolvedGold; searches: RetrievalObservation[]; supplies: SuppliedEvidence[];
  aliases: Array<{ alias: string; citation: SearchCitation }>;
  summaries: SummaryObservation[];
  routing?: { selected: SearchTarget[]; expected: SearchTarget[] };
  /** An unavailable original is distinguished from model answer errors. */
  sourceUnavailable?: string[];
}
export interface TrialScore {
  trialId: string; caseId: string; category: EvalCategory; split: EvalSplit; mode: "synthetic" | "live"; status: string;
  answerHash: string; scorerVersion: string; datasetVersion: string; datasetHash: string;
  retrieval: RetrievalScore[]; evidence: EvidenceScore[];
  semantic: { facts: Array<{ factId: string; verdict: SemanticVerdict }>; response: SemanticVerdict; prohibitions: Array<{ assertion: string; verdict: string }>; verdict: "PASS" | "FAIL" | "REVIEW_REQUIRED" };
  citations: { observed: number; structurallyValid: number; unresolvedAliases: string[]; missingOriginalFactIds: string[]; missingQuotedFactIds: string[]; citedEvidenceFactIds: string[]; supportedEvidenceFactIds: string[]; incompleteEvidenceFactIds: string[]; semantic: Array<{ alias: string; verdict: SemanticVerdict }>; verdict: "PASS" | "FAIL" | "REVIEW_REQUIRED" | "N/A" };
  summaries: Array<{ summaryId: string; action: SummaryObservation["action"]; reason?: string; eligibleFactIds: string[]; facts: Array<{ factId: string; verdict: SemanticVerdict }>; verdict: "PASS" | "FAIL" | "REVIEW_REQUIRED" | "N/A" }>;
  failureClasses: FailureClass[]; invalidReasons: string[]; scored: boolean; semanticPending: boolean;
  reviewer?: TrialAnnotation["reviewer"];
}

/** Alias, rank, excerpt offsets and JSON property order are deliberately not identity. */
export function sourceIdentity(ref: SourceRef): string {
  if (!ref || !["memory", "archive"].includes(ref.target) || !Number.isSafeInteger(ref.version) || ref.version < 1)
    throw new Error("INVALID_SOURCE_REF");
  const fields = ref.target === "memory"
    ? [ref.target, ref.workspaceId, ref.roomId, ref.noteId, ref.version, ref.fileDigest, ref.bodyDigest]
    : [ref.target, ref.workspaceId, ref.roomId, ref.messageId, ref.version, ref.revisionId, ref.segmentId, ref.segmentDigest];
  if (fields.some(field => typeof field !== "number" && (typeof field !== "string" || !field))) throw new Error("INVALID_SOURCE_REF");
  return JSON.stringify(fields);
}
function metric(value: number | null, status: Metric["status"], denominator: number, reasons: string[] = [], numerator?: number): Metric {
  return { value, status, denominator, reasons, ...(numerator === undefined ? {} : { numerator }) };
}
export function scoreRetrieval(input: RetrievalObservation & { judgments: ResolvedGold["relevance"] }): RetrievalScore {
  const judgments = new Map<string, number>(), invalid: string[] = [];
  for (const item of input.judgments.filter(x => x.ref.target === input.target)) {
    const key = sourceIdentity(item.ref);
    if (![0, 1, 2].includes(item.grade) || (judgments.has(key) && judgments.get(key) !== item.grade)) invalid.push("CONFLICTING_RELEVANCE");
    judgments.set(key, item.grade);
  }
  const gold = [...judgments].filter(([, grade]) => grade === 2).map(([key]) => key);
  const slots = input.top5.slice(0, 5), diag = input.diagnosticTop10?.slice(0, 10);
  const keys = slots.map(sourceIdentity), diagKeys = diag?.map(sourceIdentity);
  const unknown = (items: SourceRef[]) => items.some(ref => ref.target !== input.target || !judgments.has(sourceIdentity(ref)));
  const recallInvalid = [...invalid, ...(unknown(slots) ? ["UNJUDGED_TOP5_SOURCE"] : [])];
  const retrieved = new Set(keys.filter(key => judgments.get(key) === 2)).size;
  const recallAt5 = recallInvalid.length ? metric(null, "INVALID", gold.length, recallInvalid)
    : gold.length ? metric(retrieved / gold.length, "VALID", gold.length, [], retrieved) : metric(null, "N/A", 0);
  const ideal = [...judgments.values()].sort((a, b) => b - a).slice(0, 10).reduce((sum, grade, i) => sum + (2 ** grade - 1) / Math.log2(i + 2), 0);
  let ndcgAt10: Metric;
  if (!diag) ndcgAt10 = metric(null, "NOT_OBSERVED", judgments.size, ["DIAGNOSTIC_SEARCH_NOT_OBSERVED"]);
  else if (invalid.length || unknown(diag)) ndcgAt10 = metric(null, "INVALID", judgments.size, [...invalid, ...(unknown(diag) ? ["UNJUDGED_DIAGNOSTIC_SOURCE"] : [])]);
  else if (!ideal) ndcgAt10 = metric(null, "N/A", 0);
  else {
    const seen = new Set<string>();
    const dcg = diagKeys!.reduce((sum, key, index) => {
      const grade = seen.has(key) ? 0 : judgments.get(key)!; seen.add(key);
      return sum + (2 ** grade - 1) / Math.log2(index + 2);
    }, 0);
    ndcgAt10 = metric(dcg / ideal, "VALID", judgments.size);
  }
  return { target: input.target, recallAt5, ndcgAt10, actualSlots: slots.length, diagnosticSlots: diag?.length ?? 0,
    duplicateSlots: keys.length - new Set(keys).size, methods: input.methods ?? [], ...(input.coverage === undefined ? {} : { coverage: input.coverage }) };
}
function covers(supply: RawSupply, needed: ResolvedGoldEvidence): boolean {
  return sourceIdentity(supply.citation) === sourceIdentity(needed.ref) && supply.citation.start <= needed.start && supply.citation.end >= needed.end
    && supply.text.slice(needed.start - supply.citation.start, needed.end - supply.citation.start) === needed.quote;
}
function groupMet(fact: ResolvedGoldFact, predicate: (source: ResolvedGoldEvidence) => boolean): boolean {
  return fact.evidence.some(group => group.sources.length > 0 && group.sources.every(predicate));
}
export function scoreEvidence(facts: ResolvedGoldFact[], supplies: SuppliedEvidence[], searched: SourceRef[], annotation?: TrialAnnotation): EvidenceScore[] {
  const raw = supplies.filter((x): x is RawSupply => x.channel !== "summary"), summaries = supplies.filter((x): x is SummarySupply => x.channel === "summary");
  const retrieved = new Set(searched.map(sourceIdentity));
  return facts.map(fact => {
    const searchRaw = groupMet(fact, needed => raw.some(supply => supply.channel === "search" && covers(supply, needed)));
    const historyRaw = groupMet(fact, needed => raw.some(supply => supply.channel === "history" && covers(supply, needed)));
    const rawCombined = groupMet(fact, needed => raw.some(supply => covers(supply, needed)));
    const summaryLineage = groupMet(fact, needed => summaries.some(s => s.sources.some(ref => sourceIdentity(ref) === sourceIdentity(needed.ref))));
    const relevantSummaries = summaries.filter(s => groupMet(fact, needed => s.sources.some(ref => sourceIdentity(ref) === sourceIdentity(needed.ref))));
    const judged = relevantSummaries.flatMap(s => annotation?.summaries.filter(a => a.summaryId === s.summaryId && a.bodyHash === hashAnswer(s.text)).flatMap(a => a.facts.filter(f => f.factId === fact.id).map(f => f.verdict)) ?? []);
    const summarySemantic = judged.includes("CONTRADICTED") ? "CONTRADICTED" : judged.includes("SUPPORTED") ? "SUPPORTED" : judged.includes("OMITTED") ? "OMITTED" : "REVIEW_REQUIRED";
    const requirementSatisfied = rawCombined || (!fact.requiresOriginal && summaryLineage && summarySemantic === "SUPPORTED");
    return { factId: fact.id, retrieved: groupMet(fact, needed => retrieved.has(sourceIdentity(needed.ref))), searchRaw, historyRaw, rawCombined,
      summaryLineage, summarySemantic, requirementSatisfied,
      status: searchRaw ? "SEARCH_RAW" : historyRaw ? "HISTORY_RAW" : rawCombined ? "MIXED_RAW" : summaryLineage && !fact.requiresOriginal && summarySemantic === "SUPPORTED" ? "SUMMARY" : summaryLineage ? "SUMMARY_REVIEW_REQUIRED" : "NOT_SUPPLIED" };
  });
}
function assessmentErrors(assessment: SemanticAssessment, text: string, allowed: ResolvedGoldEvidence[], allowNoGold = false): string[] {
  const errors: string[] = [];
  if (!["SUPPORTED", "CONTRADICTED", "OMITTED", "REVIEW_REQUIRED"].includes(assessment.verdict)) errors.push("INVALID_SEMANTIC_VERDICT");
  if (!assessment.rationale?.trim()) errors.push("ANNOTATION_RATIONALE_REQUIRED");
  if (["SUPPORTED", "CONTRADICTED"].includes(assessment.verdict) && !assessment.answerExcerpts?.length) errors.push("ANNOTATION_ANSWER_EVIDENCE_REQUIRED");
  if (["SUPPORTED", "CONTRADICTED"].includes(assessment.verdict) && !allowNoGold && !assessment.goldEvidence?.length) errors.push("ANNOTATION_GOLD_EVIDENCE_REQUIRED");
  for (const quote of assessment.answerExcerpts ?? []) {
    if (!Number.isSafeInteger(quote.start) || !Number.isSafeInteger(quote.end) || quote.start < 0 || quote.end <= quote.start || text.slice(quote.start, quote.end) !== quote.text)
      errors.push("ANNOTATION_ANSWER_EXCERPT_MISMATCH");
  }
  for (const source of assessment.goldEvidence ?? []) {
    try {
      if (!allowed.some(gold => sourceIdentity(gold.ref) === sourceIdentity(source.ref) && gold.logicalId === source.logicalId && gold.revision === source.revision && gold.start === source.start && gold.end === source.end && gold.quote === source.quote)) errors.push("ANNOTATION_GOLD_EVIDENCE_MISMATCH");
    } catch { errors.push("ANNOTATION_GOLD_EVIDENCE_MISMATCH"); }
  }
  return errors;
}
function semanticVerdict(values: SemanticVerdict[]): "PASS" | "FAIL" | "REVIEW_REQUIRED" {
  return values.some(v => v === "CONTRADICTED" || v === "OMITTED") ? "FAIL" : values.some(v => v === "REVIEW_REQUIRED") ? "REVIEW_REQUIRED" : "PASS";
}
/** Resolve one observed alias against its exact raw supply, never against matching text elsewhere. */
function citationSupply(trial: ScoringTrial, alias: string): RawSupply | undefined {
  const mappings = trial.aliases.filter(item => item.alias === alias);
  const supplied = trial.supplies.filter((item): item is RawSupply => item.channel === "search" && item.alias === alias);
  if (!/^S[1-9][0-9]*$/.test(alias) || mappings.length !== 1 || supplied.length !== 1) return undefined;
  const ref = mappings[0].citation, source = supplied[0];
  try {
    if (sourceIdentity(ref) !== sourceIdentity(source.citation) || ref.start !== source.citation.start || ref.end !== source.citation.end
      || !Number.isSafeInteger(ref.start) || !Number.isSafeInteger(ref.end) || ref.start < 0 || ref.end <= ref.start || source.text.length !== ref.end - ref.start) return undefined;
  } catch { return undefined; }
  return source;
}
function sameGoldEvidence(a: ResolvedGoldEvidence, b: ResolvedGoldEvidence): boolean {
  try { return sourceIdentity(a.ref) === sourceIdentity(b.ref) && a.logicalId === b.logicalId && a.revision === b.revision
    && a.start === b.start && a.end === b.end && a.quote === b.quote; } catch { return false; }
}
function citationAssessmentErrors(trial: ScoringTrial, citation: CitationAnnotation): string[] {
  const errors: string[] = [], source = citationSupply(trial, citation.alias);
  if (citation.verdict === "SUPPORTED" && (!source || citation.citedSourceExcerpts.length === 0)) errors.push("ANNOTATION_CITED_SOURCE_EVIDENCE_REQUIRED");
  for (const excerpt of citation.citedSourceExcerpts) {
    if (!source || !Number.isSafeInteger(excerpt.start) || !Number.isSafeInteger(excerpt.end) || excerpt.start < source.citation.start
      || excerpt.end > source.citation.end || excerpt.end <= excerpt.start
      || source.text.slice(excerpt.start - source.citation.start, excerpt.end - source.citation.start) !== excerpt.text)
      errors.push("ANNOTATION_CITED_SOURCE_EXCERPT_MISMATCH");
  }
  if (citation.verdict === "SUPPORTED" && citation.factId) {
    const fact = trial.resolvedGold.facts.find(item => item.id === citation.factId);
    const supporting = fact?.evidence.flatMap(group => group.sources).some(gold => citation.goldEvidence.some(item => sameGoldEvidence(item, gold))
      && source && covers(source, gold)
      && citation.citedSourceExcerpts.some(excerpt => excerpt.start <= gold.start && excerpt.end >= gold.end));
    if (!supporting) errors.push("ANNOTATION_CITATION_FACT_EVIDENCE_MISMATCH");
  }
  return errors;
}
export function scoreTrial(trial: ScoringTrial, annotation?: TrialAnnotation): TrialScore {
  const invalidReasons: string[] = [], failureClasses = new Set<FailureClass>();
  if (annotation) {
    // A v1 annotation remains a v1 review record. New fields/version cannot be inferred from its old verdict.
    if (annotation.scorerVersion !== SCORER_VERSION) invalidReasons.push("ANNOTATION_SCORER_VERSION_MISMATCH", "ANNOTATION_CITED_SOURCE_REVIEW_REQUIRED");
    const errors = annotationStructureErrors(annotation); invalidReasons.push(...errors); if (errors.length) annotation = undefined;
  }
  if (annotation) {
    invalidReasons.push(...annotationBindingErrors(annotation, trial));
    const allGold = trial.resolvedGold.facts.flatMap(f => f.evidence.flatMap(g => g.sources));
    const seen = new Set<string>();
    for (const item of annotation.facts) {
      const fact = trial.resolvedGold.facts.find(f => f.id === item.factId);
      if (!fact || seen.has(item.factId)) invalidReasons.push("ANNOTATION_FACT_INVALID");
      seen.add(item.factId);
      invalidReasons.push(...assessmentErrors(item, trial.answer, fact?.evidence.flatMap(g => g.sources) ?? []));
    }
    invalidReasons.push(...assessmentErrors(annotation.response, trial.answer, allGold, true));
    const annotationAliases = new Set<string>();
    for (const citation of annotation.citations) {
      if (annotationAliases.has(citation.alias) || !trial.answer.includes(`[[MAP_SOURCE:${citation.alias}]]`) || (citation.factId && !trial.resolvedGold.facts.some(f => f.id === citation.factId))) invalidReasons.push("ANNOTATION_CITATION_INVALID");
      annotationAliases.add(citation.alias);
      invalidReasons.push(...assessmentErrors(citation, trial.answer, allGold, true), ...citationAssessmentErrors(trial, citation));
    }
    const prohibited = new Set<string>();
    for (const prohibition of annotation.prohibitions) {
      if (!trial.resolvedGold.prohibitedAssertions.includes(prohibition.assertion) || prohibited.has(prohibition.assertion) || !["ABSENT", "PRESENT", "REVIEW_REQUIRED"].includes(prohibition.verdict)) invalidReasons.push("ANNOTATION_PROHIBITION_INVALID");
      prohibited.add(prohibition.assertion);
      if (!prohibition.rationale?.trim() || (prohibition.verdict === "PRESENT" && !prohibition.answerExcerpts.length)) invalidReasons.push("ANNOTATION_PROHIBITION_EVIDENCE_REQUIRED");
      for (const excerpt of prohibition.answerExcerpts) if (excerpt.start < 0 || excerpt.end <= excerpt.start || trial.answer.slice(excerpt.start, excerpt.end) !== excerpt.text) invalidReasons.push("ANNOTATION_ANSWER_EXCERPT_MISMATCH");
    }
    const annotatedSummaries = new Set<string>();
    for (const summary of annotation.summaries) {
      if (annotatedSummaries.has(summary.summaryId) || new Set(summary.facts.map(f => f.factId)).size !== summary.facts.length) invalidReasons.push("ANNOTATION_SUMMARY_DUPLICATE");
      annotatedSummaries.add(summary.summaryId);
      const observed = trial.summaries.find(s => s.summaryId === summary.summaryId);
      if (!observed || summary.bodyHash !== hashAnswer(observed.text)) { invalidReasons.push("ANNOTATION_SUMMARY_HASH_MISMATCH"); continue; }
      for (const fact of summary.facts) {
        const gold = trial.resolvedGold.facts.find(f => f.id === fact.factId);
        if (!gold || !groupMet(gold, e => observed.sources.some(s => sourceIdentity(s) === sourceIdentity(e.ref)))) invalidReasons.push("SUMMARY_FACT_NOT_COMPRESSED");
        invalidReasons.push(...assessmentErrors(fact, observed.text, gold?.evidence.flatMap(g => g.sources) ?? []));
      }
    }
  }
  const effectiveAnnotation = invalidReasons.length ? undefined : annotation;
  const retrieval = trial.searches.map(search => scoreRetrieval({ ...search, judgments: trial.resolvedGold.relevance }));
  for (const result of retrieval) {
    for (const score of [result.recallAt5, result.ndcgAt10]) if (score.status === "INVALID") invalidReasons.push(...score.reasons);
    if (result.recallAt5.status === "VALID" && result.recallAt5.value! < 1) failureClasses.add("retrieval");
  }
  const evidence = scoreEvidence(trial.resolvedGold.facts, trial.supplies, trial.searches.flatMap(s => s.top5.slice(0, 5)), effectiveAnnotation);
  if (evidence.some(e => e.retrieved && !e.rawCombined && !e.summaryLineage)) failureClasses.add("packing");
  if (trial.routing && trial.routing.expected.some(target => !trial.routing!.selected.includes(target))) failureClasses.add("routing");
  if (trial.sourceUnavailable?.length) failureClasses.add("source_unavailable");
  const facts = trial.resolvedGold.facts.map(f => ({ factId: f.id, verdict: effectiveAnnotation?.facts.find(a => a.factId === f.id)?.verdict ?? "REVIEW_REQUIRED" as SemanticVerdict }));
  const response = effectiveAnnotation?.response.verdict ?? "REVIEW_REQUIRED";
  const prohibitions = trial.resolvedGold.prohibitedAssertions.map(assertion => ({ assertion, verdict: effectiveAnnotation?.prohibitions.find(p => p.assertion === assertion)?.verdict ?? "REVIEW_REQUIRED" }));
  const verdict = semanticVerdict([...facts.map(f => f.verdict), response, ...prohibitions.map(p => p.verdict === "PRESENT" ? "CONTRADICTED" as const : p.verdict === "ABSENT" ? "SUPPORTED" as const : "REVIEW_REQUIRED" as const)]);
  if (verdict === "FAIL") failureClasses.add("answer");
  const mentioned = [...new Set([...trial.answer.matchAll(/\[\[MAP_SOURCE:([^\]]+)\]\]/g)].map(match => match[1]))];
  const unresolvedAliases: string[] = [], validAliases = new Map<string, SearchCitation>();
  for (const alias of mentioned) {
    const supply = citationSupply(trial, alias);
    if (!supply) unresolvedAliases.push(alias);
    else validAliases.set(alias, supply.citation);
  }
  const missingOriginalFactIds = trial.resolvedGold.facts.filter(f => f.requiresOriginal || trial.resolvedGold.exactQuoteRequired).filter(f => !groupMet(f, e => trial.supplies.some(s => s.channel !== "summary" && covers(s, e)))).map(f => f.id);
  const missingQuotedFactIds = trial.resolvedGold.facts.filter(f => f.requiresOriginal).filter(f => !groupMet(f, e => trial.answer.includes(e.quote))).map(f => f.id);
  const citedEvidenceFactIds = trial.resolvedGold.facts.filter(f => groupMet(f, e => [...validAliases.keys()].some(alias => covers(citationSupply(trial, alias)!, e)))).map(f => f.id);
  // A partial alias assignment is valid; the complete evidence group is evaluated across the citation SET.
  // OR groups cannot borrow missing members from each other, and supplemental unassigned citations add no semantic fact credit.
  const assignedFactIds = new Set(effectiveAnnotation?.citations.filter(c => c.verdict === "SUPPORTED" && c.factId).map(c => c.factId!) ?? []);
  const supportedEvidenceFactIds = trial.resolvedGold.facts.filter(fact => groupMet(fact, gold => effectiveAnnotation?.citations.some(citation =>
    citation.verdict === "SUPPORTED" && citation.factId === fact.id && citation.goldEvidence.some(evidence => sameGoldEvidence(evidence, gold))
    && !!citationSupply(trial, citation.alias) && covers(citationSupply(trial, citation.alias)!, gold)
    && citation.citedSourceExcerpts.some(excerpt => excerpt.start <= gold.start && excerpt.end >= gold.end)) ?? false)).map(fact => fact.id);
  // Pending meaning/assignment may defer a physically complete group, but never grants semantic fact credit.
  // Reviewed supplemental/other-fact aliases cannot fill a missing member; unfinished templates remain uncertainty.
  const potentiallyAssignedFactIds = trial.resolvedGold.facts.filter(fact => groupMet(fact, gold => [...validAliases.keys()].some(alias => {
    const citation = effectiveAnnotation?.citations.find(item => item.alias === alias);
    const compatible = citation?.factId === fact.id || !citation || (citation.verdict === "REVIEW_REQUIRED" && !citation.factId);
    return compatible && covers(citationSupply(trial, alias)!, gold);
  }))).map(fact => fact.id);
  const incompleteEvidenceFactIds = [...assignedFactIds].filter(factId => !potentiallyAssignedFactIds.includes(factId));
  const pendingEvidenceReview = [...assignedFactIds].some(factId => !supportedEvidenceFactIds.includes(factId));
  const citationSemantic = mentioned.map(alias => ({ alias, verdict: effectiveAnnotation?.citations.find(c => c.alias === alias)?.verdict ?? "REVIEW_REQUIRED" as SemanticVerdict }));
  const reviewedCitationVerdict = semanticVerdict(citationSemantic.map(c => c.verdict));
  const citationVerdict = invalidReasons.some(reason => reason.startsWith("ANNOTATION_")) ? "REVIEW_REQUIRED"
    : unresolvedAliases.length || missingOriginalFactIds.length || missingQuotedFactIds.length || incompleteEvidenceFactIds.length ? "FAIL"
    : mentioned.length ? reviewedCitationVerdict === "PASS" && pendingEvidenceReview ? "REVIEW_REQUIRED" : reviewedCitationVerdict : "N/A";
  if (citationVerdict === "FAIL") failureClasses.add("citation");
  const summaries = trial.summaries.map(summary => {
    const eligible = trial.resolvedGold.facts.filter(f => groupMet(f, e => summary.sources.some(s => sourceIdentity(s) === sourceIdentity(e.ref))));
    const annotated = effectiveAnnotation?.summaries.find(s => s.summaryId === summary.summaryId && s.bodyHash === hashAnswer(summary.text));
    const facts = eligible.map(f => ({ factId: f.id, verdict: annotated?.facts.find(a => a.factId === f.id)?.verdict ?? "REVIEW_REQUIRED" as SemanticVerdict }));
    const verdict = facts.length ? semanticVerdict(facts.map(f => f.verdict)) : "N/A" as const;
    if (verdict === "FAIL" || summary.action === "rejected") failureClasses.add("summary");
    return { summaryId: summary.summaryId, action: summary.action, reason: summary.reason, eligibleFactIds: eligible.map(f => f.id), facts, verdict };
  });
  if (invalidReasons.length) failureClasses.add("evaluation_invalid");
  return { trialId: trial.trialId, caseId: trial.caseId, category: trial.category, split: trial.split, mode: trial.mode, status: trial.status,
    answerHash: hashAnswer(trial.answer), scorerVersion: SCORER_VERSION, datasetVersion: trial.datasetVersion, datasetHash: trial.datasetHash,
    retrieval, evidence, semantic: { facts, response, prohibitions, verdict },
    citations: { observed: mentioned.length, structurallyValid: validAliases.size, unresolvedAliases, missingOriginalFactIds, missingQuotedFactIds, citedEvidenceFactIds, supportedEvidenceFactIds, incompleteEvidenceFactIds, semantic: citationSemantic, verdict: citationVerdict }, summaries,
    failureClasses: [...failureClasses], invalidReasons: [...new Set(invalidReasons)], scored: trial.status === "COMPLETED" && invalidReasons.length === 0,
    semanticPending: verdict === "REVIEW_REQUIRED" || citationVerdict === "REVIEW_REQUIRED" || summaries.some(s => s.verdict === "REVIEW_REQUIRED"),
    ...(effectiveAnnotation ? { reviewer: effectiveAnnotation.reviewer } : {}) };
}

/** Converts only persisted evidence. No repository read, API request, or retrieval-derived Gold. */
export function artifactToScoringTrial(artifact: TrialArtifact, binding: { datasetVersion: string; datasetHash: string; dataset: EvalDataset }): ScoringTrial {
  const dataset = binding.dataset;
  if (!dataset || dataset.version !== binding.datasetVersion || contentHash(dataset) !== binding.datasetHash) throw new Error("SCORING_DATASET_BINDING_MISMATCH");
  const testCase = dataset.cases.find(c => c.id === artifact.caseId);
  if (!testCase || testCase.scenarioId !== artifact.scenarioId || testCase.category !== artifact.category || testCase.split !== artifact.split) throw new Error("SCORING_CASE_BINDING_MISMATCH");
  if (hashAnswer(artifact.answer) !== artifact.answerHash) throw new Error("ARTIFACT_ANSWER_HASH_MISMATCH");
  const scenario = dataset.scenarios.find(s => s.id === testCase.scenarioId);
  if (!scenario) throw new Error("SCORING_SCENARIO_BINDING_MISMATCH");
  const resolvedGold = resolveGold(testCase, artifact.resolvedSources, scenario);
  const supplies: SuppliedEvidence[] = artifact.supplied.map(item => {
    if (item.via === "summary") {
      if (!item.summaryId || !Array.isArray(item.sourceRefs)) throw new Error("ARTIFACT_SUMMARY_SUPPLY_INVALID");
      return { channel: "summary", summaryId: item.summaryId, text: item.text, sources: item.sourceRefs };
    }
    if (!item.ref || !Number.isSafeInteger(item.start) || !Number.isSafeInteger(item.end) || item.start! < 0 || item.end! <= item.start! || item.text.length !== item.end! - item.start!) throw new Error("ARTIFACT_RAW_SUPPLY_INVALID");
    const original = artifact.resolvedSources.find(source => sourceIdentity(source.ref) === sourceIdentity(item.ref!));
    if (original) {
      if (item.end! > original.text.length || original.text.slice(item.start, item.end) !== item.text) throw new Error("ARTIFACT_RAW_SUPPLY_SOURCE_MISMATCH");
    } else if (item.via !== "history" || item.ref.target !== "archive" || item.start !== 0 || hashAnswer(item.text) !== item.ref.segmentDigest) {
      // Continuation histories can contain prior generated turns outside fixture Gold; their complete original segment still binds its bytes.
      throw new Error("ARTIFACT_RAW_SUPPLY_SOURCE_UNRESOLVED");
    }
    return { channel: item.via, citation: { ...item.ref, start: item.start!, end: item.end! }, text: item.text, ...(item.alias ? { alias: item.alias } : {}) };
  });
  const parseManifest = (row: any) => row.manifest ?? JSON.parse(String(row.manifest_json));
  const answer = artifact.providerCalls.find(row => row.purpose === "answer"), answerManifest = answer && parseManifest(answer);
  for (const alias of answerManifest?.retrieval?.sources ?? []) {
    const matching = supplies.filter((supply): supply is RawSupply => supply.channel === "search" && supply.alias === alias.alias);
    if (matching.length !== 1 || sourceIdentity(matching[0].citation) !== sourceIdentity(alias.citation)
      || matching[0].citation.start !== alias.citation.start || matching[0].citation.end !== alias.citation.end) throw new Error("ARTIFACT_CITATION_SUPPLY_MISMATCH");
  }
  const sourcesFromSummary = (sources: any[]): SourceRef[] => sources.flatMap(source => source.segments.map((segment: any) => ({
    target: "archive" as const, workspaceId: artifact.resolvedSources[0].ref.workspaceId, roomId: artifact.resolvedSources[0].ref.roomId,
    messageId: source.id, revisionId: source.revisionId, version: source.revision, segmentId: segment.id, segmentDigest: segment.digest,
  })));
  const used = new Map<string, any>((answerManifest?.summaries ?? []).map((summary: any) => [summary.summaryId, summary]));
  const summaries: SummaryObservation[] = [];
  for (const row of artifact.summaryRows) {
    const producer = artifact.providerCalls.find(call => call.call_id === row.producer_call_id);
    const reference = used.get(String(row.summary_id));
    if (!producer && !reference) continue;
    const producedNow = !!producer;
    const rawSources = reference?.sources ?? (producer && parseManifest(producer).summaryGeneration?.sources) ?? [];
    const producerIndex = artifact.providerCalls.filter(call => call.purpose === "summary").findIndex(call => call.call_id === row.producer_call_id);
    const output = producer && artifact.providerOutputs.filter(output => output.purpose === "summary")[producerIndex];
    const text = row.body_json === null ? output?.text ?? "" : String(row.body_json);
    const invalidated = producedNow && testCase.checkpoint === "corrected" && artifact.summaryRows.some(prior => prior.state === "INVALIDATED");
    summaries.push({ summaryId: String(row.summary_id), text, sources: sourcesFromSummary(rawSources),
      action: row.state === "REJECTED" ? "rejected" : invalidated ? "invalidated_replanned" : producedNow ? "generated" : "reused",
      ...(row.reason ? { reason: String(row.reason) } : {}) });
  }
  if (!summaries.length) {
    const reason = artifact.receipt?.summaries?.map((s: any) => s.reason).filter(Boolean).join(",") || (artifact.arm.summaryMode === "off" ? "SUMMARY_OFF" : "SUMMARY_NOT_GENERATED");
    summaries.push({ summaryId: `${artifact.runId}:none`, text: "", sources: [], action: "not_generated", reason });
  }
  const expected = testCase.execution.context.mode === "both" ? ["memory", "archive"] as SearchTarget[]
    : ["memory", "archive"].includes(testCase.execution.context.mode ?? "") ? [testCase.execution.context.mode as SearchTarget] : [];
  return { trialId: artifact.trialId, caseId: artifact.caseId, category: artifact.category, split: artifact.split, mode: artifact.mode,
    status: artifact.status, answer: artifact.answer, datasetVersion: binding.datasetVersion, datasetHash: binding.datasetHash,
    resolvedGold, supplies,
    searches: artifact.searches.map(search => ({ target: search.target, top5: search.actual.results.map(result => result.citation),
      ...(search.diagnostic ? { diagnosticTop10: search.diagnostic.results.map(result => result.citation) } : {}),
      methods: search.actual.methods, coverage: { actual: search.actual.coverage, diagnostic: search.diagnostic?.coverage, status: search.actual.status, reasons: search.actual.reasons,
        ...(search.diagnosticError ? { diagnosticError: search.diagnosticError } : {}) } })),
    aliases: (answerManifest?.retrieval?.sources ?? []).map((source: any) => ({ alias: source.alias, citation: source.citation })),
    summaries, routing: { expected, selected: artifact.searches.map(search => search.target) },
    ...(/SOURCE_(CHANGED|UNAVAILABLE)|NOT_FOUND/.test(artifact.errorCode ?? "") ? { sourceUnavailable: [artifact.errorCode!] } : {}) };
}

/** Review packet with no automatic semantic labels; citations and compressed facts remain pending. */
export function createTrialAnnotationTemplate(trial: ScoringTrial): TrialAnnotation {
  const template = annotationTemplate({ ...trial, factIds: trial.resolvedGold.facts.map(f => f.id), prohibitedAssertions: trial.resolvedGold.prohibitedAssertions });
  template.facts = template.facts.map(f => ({ ...f, goldEvidence: trial.resolvedGold.facts.find(g => g.id === f.factId)?.evidence[0]?.sources ?? [] }));
  const aliases = [...new Set([...trial.answer.matchAll(/\[\[MAP_SOURCE:([^\]]+)\]\]/g)].map(match => match[1]))];
  template.citations = aliases.map(alias => ({ alias, verdict: "REVIEW_REQUIRED", rationale: "主張と引用先の支持関係は未判定", answerExcerpts: [], goldEvidence: [], citedSourceExcerpts: [] }));
  template.summaries = trial.summaries.filter(s => s.action !== "not_generated").map(summary => ({ summaryId: summary.summaryId, bodyHash: hashAnswer(summary.text),
    facts: trial.resolvedGold.facts.filter(f => groupMet(f, e => summary.sources.some(source => sourceIdentity(source) === sourceIdentity(e.ref)))).map(fact => ({
      factId: fact.id, verdict: "REVIEW_REQUIRED", rationale: "実際に圧縮されたSourceの必要事実。要約の意味は未判定", answerExcerpts: [], goldEvidence: fact.evidence[0]?.sources ?? [],
    })) }));
  return template;
}
