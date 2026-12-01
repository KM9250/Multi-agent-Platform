import test from "node:test";
import assert from "node:assert/strict";
import type { SourceRef, SearchCitation } from "../shared/search-sources.ts";
import type { ResolvedGold, ResolvedGoldEvidence } from "./eval/mem3/types.ts";
import { annotationTemplate, hashAnswer, type TrialAnnotation } from "./eval/mem3/annotations.ts";
import { scoreRetrieval, scoreEvidence, scoreTrial, sourceIdentity, artifactToScoringTrial, createTrialAnnotationTemplate, type ScoringTrial } from "./eval/mem3/scoring.ts";
import { loadDataset, contentHash } from "./eval/mem3/dataset.ts";
import { buildReport, reportMarkdown, summaryCumulativeDifference } from "./eval/mem3/reports.ts";

const archive = (id: string, version = 1): SourceRef => ({ target: "archive", workspaceId: "w", roomId: "r", messageId: id, version, revisionId: `${id}-r${version}`, segmentId: `${id}-s${version}`, segmentDigest: `${id}-digest-${version}` });
const memory = (id: string): SourceRef => ({ target: "memory", workspaceId: "w", roomId: "r", noteId: id, version: 1, fileDigest: `${id}-file`, bodyDigest: `${id}-body` });
const ref = archive("a"), text = "田中は締切を12月9日、上限を30件と確定した。例外は承認済みの障害対応だけ。";
const evidence: ResolvedGoldEvidence = { logicalId: "source-a", revision: 1, start: 0, end: text.length, quote: text, ref };
const citation = (r = ref): SearchCitation => ({ ...r, start: 0, end: text.length });
const gold: ResolvedGold = { facts: [{ id: "fact", statement: "上限は30件で障害対応のみ例外。", evidence: [{ sources: [evidence] }] }],
  relevance: [{ logicalId: "source-a", revision: 1, grade: 2, ref }], prohibitedAssertions: ["上限は300件。"], expectedResponse: "answer", exactQuoteRequired: false, responseCriterion: "上限と例外を保持する" };
const trial = (overrides: Partial<ScoringTrial> = {}): ScoringTrial => ({ trialId: "t1", caseId: "c1", category: "archive", split: "dev", mode: "synthetic", status: "COMPLETED",
  answer: "上限は30件で、承認済み障害対応だけが例外です。[[MAP_SOURCE:S1]]", datasetVersion: "v1", datasetHash: "dataset-hash", resolvedGold: gold,
  searches: [{ target: "archive", top5: [ref], diagnosticTop10: [ref], methods: ["lexical"] }], supplies: [{ channel: "search", citation: citation(), text, alias: "S1" }],
  aliases: [{ alias: "S1", citation: citation() }], summaries: [], ...overrides });
function review(t: ScoringTrial): TrialAnnotation {
  const a = annotationTemplate({ ...t, factIds: ["fact"], prohibitedAssertions: gold.prohibitedAssertions });
  a.reviewer = { kind: "agent_review", id: "test-reviewer" };
  const answerExcerpts = [{ start: 0, end: t.answer.indexOf("[["), text: t.answer.slice(0, t.answer.indexOf("[[")) }];
  const checked = { verdict: "SUPPORTED" as const, rationale: "原文の30件と障害対応のみの例外を照合。", answerExcerpts, goldEvidence: [evidence] };
  a.facts = [{ factId: "fact", ...checked }]; a.response = checked; a.citations = [{ alias: "S1", factId: "fact", ...checked }];
  a.prohibitions = [{ assertion: gold.prohibitedAssertions[0], verdict: "ABSENT", rationale: "300件とは述べていない。", answerExcerpts: [] }];
  return a;
}

test("MEM-3C recall counts unique sources within original top five slots without promotion", () => {
  const b = archive("b"), misses = [archive("x"), archive("y"), archive("z")];
  const scored = scoreRetrieval({ target: "archive", top5: [ref, ref, ...misses, b], diagnosticTop10: [ref, ref, ...misses, b], judgments: [
    ...gold.relevance, { logicalId: "b", revision: 1, grade: 2, ref: b }, ...misses.map((ref, i) => ({ logicalId: `m${i}`, revision: 1, grade: 0 as const, ref }))] });
  assert.equal(scored.recallAt5.value, .5); assert.equal(scored.duplicateSlots, 1); assert.equal(scored.actualSlots, 5);
  assert.equal(scored.ndcgAt10.value, (3 + 3 / Math.log2(7)) / (3 + 3 / Math.log2(3)));
});
test("MEM-3C nDCG uses gain2^grade-1, rank discount and each source once", () => {
  const b = archive("b");
  const scored = scoreRetrieval({ target: "archive", top5: [b, ref], diagnosticTop10: [b, ref, ref], judgments: [
    ...gold.relevance, { logicalId: "b", revision: 1, grade: 1, ref: b }] });
  assert.equal(scored.ndcgAt10.value, (1 + 3 / Math.log2(3)) / (3 + 1 / Math.log2(3)));
  assert.equal(scored.recallAt5.value, 1);
});
test("MEM-3C wrong revision is distinct; unjudged never silently becomes zero", () => {
  const old = archive("a", 2);
  assert.notEqual(sourceIdentity(ref), sourceIdentity(old));
  const unknown = scoreRetrieval({ target: "archive", top5: [old], diagnosticTop10: [old], judgments: gold.relevance });
  assert.equal(unknown.recallAt5.status, "INVALID"); assert.equal(unknown.ndcgAt10.status, "INVALID");
  const known = scoreRetrieval({ target: "archive", top5: [old], diagnosticTop10: [old], judgments: [...gold.relevance, { logicalId: "old", revision: 2, grade: 0, ref: old }] });
  assert.equal(known.recallAt5.value, 0); assert.equal(known.ndcgAt10.value, 0);
});
test("MEM-3C no positive gold makes recall and ideal-zero nDCG N/A", () => {
  const scored = scoreRetrieval({ target: "archive", top5: [ref], diagnosticTop10: [ref], judgments: [{ ...gold.relevance[0], grade: 0 }] });
  assert.equal(scored.recallAt5.status, "N/A"); assert.equal(scored.ndcgAt10.status, "N/A");
});
test("MEM-3C Memory and Archive evaluate separate five-slot rankings", () => {
  const m = memory("m");
  const scored = scoreRetrieval({ target: "memory", top5: [m], diagnosticTop10: [m], judgments: [...gold.relevance, { logicalId: "m", revision: 1, grade: 2, ref: m }] });
  assert.equal(scored.recallAt5.denominator, 1); assert.equal(scored.recallAt5.value, 1);
});
test("MEM-3C absent diagnostic data does not masquerade as nDCG@10", () => {
  assert.equal(scoreRetrieval({ target: "archive", top5: [ref], judgments: gold.relevance }).ndcgAt10.status, "NOT_OBSERVED");
});
test("MEM-3C history de-duplication is supplied evidence, while truncated packing is not", () => {
  const history = scoreEvidence(gold.facts, [{ channel: "history", citation: citation(), text }], [ref])[0];
  assert.equal(history.retrieved, true); assert.equal(history.historyRaw, true); assert.equal(history.searchRaw, false); assert.equal(history.requirementSatisfied, true);
  const packed = scoreEvidence(gold.facts, [{ channel: "search", citation: { ...citation(), end: 4 }, text: text.slice(0, 4) }], [ref])[0];
  assert.equal(packed.retrieved, true); assert.equal(packed.requirementSatisfied, false);
});
test("MEM-3C summary ancestry alone cannot prove fact supply or original quotation", () => {
  const scored = scoreEvidence([{ ...gold.facts[0], requiresOriginal: true }], [{ channel: "summary", summaryId: "s", text: "概要", sources: [ref] }], [ref])[0];
  assert.equal(scored.summaryLineage, true); assert.equal(scored.requirementSatisfied, false); assert.equal(scored.rawCombined, false);
});
test("MEM-3C evidence alternatives are OR groups containing AND sources", () => {
  const b = archive("b"), c = archive("c");
  const facts = [{ ...gold.facts[0], evidence: [{ sources: [evidence, { ...evidence, ref: b }] }, { sources: [{ ...evidence, ref: c }] }] }];
  assert.equal(scoreEvidence(facts, [{ channel: "history", citation: citation(c), text }], [])[0].historyRaw, true);
  assert.equal(scoreEvidence(facts, [{ channel: "history", citation: citation(), text }], [])[0].historyRaw, false);
});
test("MEM-3C keywords, negation, number and correction mistakes never auto-pass", () => {
  for (const answer of ["上限は300件で例外はありません。", "訂正前の値30件が今も確定事項です。", "上限30件ではない。障害対応は例外ではない。"])
    assert.equal(scoreTrial(trial({ answer })).semantic.verdict, "REVIEW_REQUIRED");
  const t = trial(), annotation = review(t);
  annotation.facts[0].verdict = "CONTRADICTED";
  assert.equal(scoreTrial(t, annotation).semantic.verdict, "FAIL");
});
test("MEM-3C explicit agent review retains evidence and is not represented as human review", () => {
  const t = trial(), result = scoreTrial(t, review(t));
  assert.equal(result.semantic.verdict, "PASS"); assert.equal(result.citations.verdict, "PASS"); assert.equal(result.reviewer?.kind, "agent_review");
});
test("MEM-3C reusing annotations for a different answer, dataset or scorer is invalid", () => {
  const t = trial();
  for (const key of ["answerHash", "datasetHash", "datasetVersion", "scorerVersion"] as const) {
    const a = review(t); (a as any)[key] = "changed";
    const scored = scoreTrial(t, a); assert.equal(scored.scored, false); assert(scored.failureClasses.includes("evaluation_invalid"));
  }
  const a = review(t); a.facts[0].answerExcerpts[0].text = "偽の回答";
  assert(scoreTrial(t, a).invalidReasons.includes("ANNOTATION_ANSWER_EXCERPT_MISMATCH"));
});
test("MEM-3C citation alias resolves only to an actually supplied raw range", () => {
  assert.equal(scoreTrial(trial({ answer: "30件。[[MAP_SOURCE:S999]]" })).citations.verdict, "FAIL");
  assert.equal(scoreTrial(trial({ supplies: [{ channel: "summary", summaryId: "s", text: "30件", sources: [ref] }] })).citations.verdict, "FAIL");
  assert.equal(scoreTrial(trial({ aliases: [{ alias: "S1", citation: citation(archive("a", 2)) }] })).citations.verdict, "FAIL");
});
test("MEM-3C summary meaning checks only genuinely compressed sources", () => {
  const t = trial({ summaries: [{ summaryId: "s", text: "上限30件。", action: "generated", sources: [archive("other")] }] }), a = review(t);
  a.summaries = [{ summaryId: "s", bodyHash: hashAnswer("上限30件。"), facts: [{ ...a.facts[0], answerExcerpts: [{ start: 0, end: 6, text: "上限30件。" }] }] }];
  assert(scoreTrial(t, a).invalidReasons.includes("SUMMARY_FACT_NOT_COMPRESSED"));
  const result = scoreTrial(t); assert.equal(result.summaries[0].verdict, "N/A"); assert.deepEqual(result.summaries[0].eligibleFactIds, []);
});
test("MEM-3C offline rescoring is deterministic, never calls fetch, and keeps all planned denominators", () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("NO_NETWORK_ALLOWED"); };
  try {
    const t = trial(), score = scoreTrial(t, review(t));
    assert.deepEqual(scoreTrial(t, review(t)), score);
    const report = buildReport([
      { trialId: "t1", caseId: "c1", category: "archive", split: "dev", arm: "baseline", phase: "S2", mode: "synthetic", status: "COMPLETED", e2eMs: 40, costJPY: 1 },
      { trialId: "t2", caseId: "c2", category: "archive", split: "dev", arm: "baseline", phase: "S2", mode: "synthetic", status: "PROVIDER_ERROR", costJPY: null, uncertain: true },
      { trialId: "t3", caseId: "c3", category: "archive", split: "dev", arm: "baseline", phase: "S2", mode: "synthetic", status: "BUDGET_PAUSED" },
    ], [score], "2026-12-01T00:00:00Z");
    assert.deepEqual([report.total.counts.planned, report.total.counts.completed, report.total.counts.failed, report.total.counts.notRun, report.total.counts.scored], [3, 1, 1, 1, 1]);
    assert.equal(report.total.costs.unknownCostTrials, 2); assert.equal(report.total.latency.measured, 1);
    assert.match(reportMarkdown(report), /2026-12-01 09:00:00 JST/);
  } finally { globalThis.fetch = oldFetch; }
});
test("MEM-3C cumulative summary costs include regeneration and unknown/failed off is never free success", () => {
  const result = summaryCumulativeDifference([
    { checkpoint: "initial", autoJPY: 3, offJPY: 2, autoCompleted: true, offCompleted: true },
    { checkpoint: "reuse", autoJPY: 1, offJPY: 3, autoCompleted: true, offCompleted: true },
    { checkpoint: "corrected", autoJPY: 4, offJPY: 2, autoCompleted: true, offCompleted: true },
    { checkpoint: "uncertain", autoJPY: null, offJPY: 2, autoCompleted: false, offCompleted: true },
  ]);
  assert.deepEqual(result.map(p => p.deltaJPY), [1, -1, 1, null]);
  assert.equal(summaryCumulativeDifference([{ checkpoint: "failed-off", autoJPY: 1, offJPY: 0, autoCompleted: true, offCompleted: false }])[0].atOrBelowZero, null);
});

test("MEM-3C original quotation requires the actual supplied range and actual quotation", () => {
  const t = trial({ resolvedGold: { ...gold, facts: [{ ...gold.facts[0], requiresOriginal: true }], exactQuoteRequired: true } });
  const absent = scoreTrial(t);
  assert.deepEqual(absent.citations.missingOriginalFactIds, []);
  assert.deepEqual(absent.citations.missingQuotedFactIds, ["fact"]);
  assert.equal(absent.citations.verdict, "FAIL");
  assert.deepEqual(scoreTrial({ ...t, answer: text + "[[MAP_SOURCE:S1]]" }).citations.missingQuotedFactIds, []);
});

test("MEM-3C malformed annotation and duplicate citation assessments cannot award credit", () => {
  assert(scoreTrial(trial(), {} as TrialAnnotation).invalidReasons.includes("ANNOTATION_STRUCTURE_INVALID"));
  const t = trial(), a = review(t); a.citations.push(a.citations[0]);
  assert(scoreTrial(t, a).invalidReasons.includes("ANNOTATION_CITATION_INVALID"));
});


test("MEM-3C persisted runner artifacts resolve fixed Gold offline and bind answer/dataset hashes", () => {
  const dataset = loadDataset(), c = dataset.cases.find(c => c.id === "A01")!, scenario = dataset.scenarios.find(s => s.id === c.scenarioId)!;
  const resolvedSources = [...scenario.sources.map(source => ({ logicalId: source.logicalId, revision: source.revision, text: source.text,
    ref: { ...archive(source.logicalId, source.revision), segmentDigest: hashAnswer(source.text) } as SourceRef })),
    { logicalId: "@input", revision: 1, text: c.question, ref: { ...archive("input"), segmentDigest: hashAnswer(c.question) } as SourceRef }];
  const primary = resolvedSources[0], ref = { ...primary.ref, start: 0, end: primary.text.length };
  const artifact: any = { trialId: "artifact-trial", caseId: c.id, scenarioId: c.scenarioId, category: c.category, split: c.split, mode: "synthetic", status: "COMPLETED",
    answer: "未判定の実出力", answerHash: hashAnswer("未判定の実出力"), resolvedSources, arm: { summaryMode: "auto" },
    supplied: [{ via: "search", ref, start: 0, end: primary.text.length, text: primary.text, alias: "S1" }],
    searches: [{ target: "archive", actual: { results: [{ citation: ref }], methods: ["lexical"], coverage: {}, status: "ready", reasons: [] }, diagnostic: { results: [{ citation: ref }], coverage: {} } }],
    providerCalls: [{ purpose: "answer", manifest_json: JSON.stringify({ retrieval: { sources: [{ alias: "S1", citation: ref }] } }) }], summaryRows: [], providerOutputs: [], receipt: { summaries: [] }, runId: "run" };
  const binding = { dataset, datasetVersion: dataset.version, datasetHash: contentHash(dataset) };
  const input = artifactToScoringTrial(artifact, binding), scored = scoreTrial(input);
  assert.equal(scored.retrieval[0].recallAt5.value, 1);
  assert.equal(scored.semantic.verdict, "REVIEW_REQUIRED");
  assert.equal(input.resolvedGold.facts[0].evidence[0].sources[0].logicalId, scenario.sources[0].logicalId);
  assert.throws(() => artifactToScoringTrial({ ...artifact, answer: "別回答" }, binding), /ANSWER_HASH/);
  assert.throws(() => artifactToScoringTrial(artifact, { ...binding, datasetHash: "different" }), /DATASET_BINDING/);
});


test("MEM-3C review templates include citations and only compressed summary facts, all pending", () => {
  const t = trial({ summaries: [{ summaryId: "s", text: "上限は30件。", action: "generated", sources: [ref] }] });
  const template = createTrialAnnotationTemplate(t);
  assert.equal(template.citations.length, 1); assert.equal(template.citations[0].verdict, "REVIEW_REQUIRED");
  assert.equal(template.summaries.length, 1); assert.equal(template.summaries[0].bodyHash, hashAnswer("上限は30件。"));
  assert.deepEqual(template.summaries[0].facts.map(f => [f.factId, f.verdict]), [["fact", "REVIEW_REQUIRED"]]);
  assert.equal(scoreTrial(t, template).semantic.verdict, "REVIEW_REQUIRED");
  const report = buildReport([{ trialId: t.trialId, caseId: t.caseId, category: t.category, split: t.split, arm: "summary-auto", phase: "S2", mode: "synthetic", status: "COMPLETED", costJPY: null, uncertain: true }], [scoreTrial(t, template)]);
  assert.equal(report.total.evidence.facts, 1); assert.equal(report.total.summary.eligibleFacts, 1); assert.equal(report.total.summary.pendingFacts, 1);
  assert.equal(report.total.citation.observedAliases, 1); assert.equal(report.total.citation.pendingAliases, 1);
  assert.match(reportMarkdown(report), /Summary系譜/); assert.match(reportMarkdown(report), /未確定/);
});


test("MEM-3C unscored terminal failures retain provider, evaluator, budget and unknown reason counters", () => {
  const base = { caseId: "c1", category: "archive" as const, split: "dev" as const, arm: "baseline", phase: "S2", mode: "synthetic" as const };
  const invalidScore = scoreTrial(trial({ status: "NEEDS_REVIEW" }), {} as TrialAnnotation);
  const report = buildReport([
    { ...base, trialId: "provider", status: "FAILED", errorCode: "PROVIDER_REJECTED" },
    { ...base, trialId: "invalid-unscored", status: "NEEDS_REVIEW", errorCode: "EVALUATION_INVALID" },
    { ...base, trialId: invalidScore.trialId, status: "NEEDS_REVIEW", errorCode: "EVALUATION_INVALID" },
    { ...base, trialId: "budget", status: "PAUSED", errorCode: "EVALUATION_BUDGET_EXHAUSTED" },
    { ...base, trialId: "unknown", status: "NEEDS_REVIEW", errorCode: "TRANSPORT_OUTCOME_UNKNOWN" },
  ], [invalidScore]);
  assert.equal(report.total.counts.providerError, 1);
  assert.equal(report.total.counts.evaluationInvalid, 2, "scored and checkpoint invalid reason are counted once per trial");
  assert.equal(report.total.failures.evaluation_invalid, 2);
  assert.equal(report.total.counts.budgetStopped, 1);
  assert.equal(report.total.counts.outcomeUnknown, 1);
  assert.deepEqual([report.total.counts.planned, report.total.counts.failed, report.total.counts.notRun], [5, 4, 1]);
});
