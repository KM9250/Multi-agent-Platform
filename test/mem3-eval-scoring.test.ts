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
  a.facts = [{ factId: "fact", ...checked }]; a.response = checked; a.citations = [{ alias: "S1", factId: "fact", ...checked, citedSourceExcerpts: [{ start: 0, end: text.length, text }] }];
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
  // F1-T3: persisted raw supply and manifest alias must still identify the actual original, beyond matching display text.
  const changedText = structuredClone(artifact); changedText.supplied[0].text = "別" + changedText.supplied[0].text.slice(1);
  assert.throws(() => artifactToScoringTrial(changedText, binding), /RAW_SUPPLY_SOURCE_MISMATCH/);
  const changedDigest = structuredClone(artifact); changedDigest.supplied[0].ref.segmentDigest = "substituted-digest";
  assert.throws(() => artifactToScoringTrial(changedDigest, binding), /RAW_SUPPLY_SOURCE_UNRESOLVED/);
  const changedAlias = structuredClone(artifact);
  changedAlias.providerCalls[0].manifest_json = JSON.stringify({ retrieval: { sources: [{ alias: "S1", citation: { ...resolvedSources[1].ref, start: 0, end: primary.text.length } }] } });
  assert.throws(() => artifactToScoringTrial(changedAlias, binding), /CITATION_SUPPLY_MISMATCH/);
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

function citationAuditFixture(groups: string[][] = [["A"]], cited: string[] = ["A"]) {
  const texts: Record<string, string> = { A: "上限は30件。", B: "会場は北館です。", C: "承認担当は佐伯です。", D: "締切は12月9日です。" };
  const refs = Object.fromEntries(Object.entries(texts).map(([id, text]) => [id, { ...archive(`audit-${id}`), segmentDigest: hashAnswer(text) } as SourceRef]));
  const evidence = Object.fromEntries(Object.entries(texts).map(([id, text]) => [id, { logicalId: id, revision: 1, ref: refs[id], start: 0, end: text.length, quote: text } as ResolvedGoldEvidence]));
  const answer = "上限は30件。" + cited.map((_, index) => `[[MAP_SOURCE:S${index + 1}]]`).join("");
  const gold: ResolvedGold = { facts: [{ id: "limit", statement: "原資料の条件を満たす。", evidence: groups.map(group => ({ sources: group.map(id => evidence[id]) })) }],
    expectedResponse: "answer", exactQuoteRequired: false, prohibitedAssertions: [], responseCriterion: "原資料の条件を説明する。",
    relevance: Object.keys(texts).map(id => ({ logicalId: id, revision: 1, ref: refs[id], grade: groups.flat().includes(id) ? 2 : 0 })) };
  const t = trial({ answer, resolvedGold: gold, searches: [], summaries: [],
    aliases: cited.map((id, index) => ({ alias: `S${index + 1}`, citation: { ...refs[id], start: 0, end: texts[id].length } })),
    supplies: Object.keys(texts).map(id => ({ channel: "history" as const, citation: { ...refs[id], start: 0, end: texts[id].length }, text: texts[id] })),
  });
  t.supplies.push(...cited.map((id, index) => ({ channel: "search" as const, citation: { ...refs[id], start: 0, end: texts[id].length }, text: texts[id], alias: `S${index + 1}` })));
  const annotation = createTrialAnnotationTemplate(t);
  function support(aliasIndex: number, goldIds: string[] = [cited[aliasIndex]], factId: string | undefined = "limit") {
    const id = cited[aliasIndex];
    return { alias: `S${aliasIndex + 1}`, ...(factId ? { factId } : {}), verdict: "SUPPORTED" as const, rationale: "回答の該当箇所とこのaliasの実供給原文を照合した。",
      answerExcerpts: [{ start: 0, end: "上限は30件。".length, text: "上限は30件。" }], goldEvidence: goldIds.map(id => evidence[id]),
      citedSourceExcerpts: [{ start: 0, end: texts[id].length, text: texts[id] }] };
  }
  return { t, texts, refs, evidence, annotation, support };
}

test("F1-T1 unrelated Gold cannot certify an actually cited source, with or without its valid excerpt", () => {
  const { t, annotation, support } = citationAuditFixture([["A"]], ["B"]);
  for (const hasExcerpt of [false, true]) {
    annotation.citations = [{ ...support(0, ["A"]), ...(hasExcerpt ? {} : { citedSourceExcerpts: [] }) }];
    const result = scoreTrial(t, annotation);
    assert(result.invalidReasons.includes("ANNOTATION_CITATION_FACT_EVIDENCE_MISMATCH"));
    if (!hasExcerpt) assert(result.invalidReasons.includes("ANNOTATION_CITED_SOURCE_EVIDENCE_REQUIRED"));
    assert.equal(result.citations.verdict, "REVIEW_REQUIRED");
    assert.equal(result.semantic.verdict, "REVIEW_REQUIRED");
    assert(result.failureClasses.includes("evaluation_invalid"));
    assert(!result.failureClasses.includes("answer"));
    assert.deepEqual(result.citations.citedEvidenceFactIds, []);
  }
});

test("F1-T2 correct alias/source/version/range and reviewed excerpt receives citation credit", () => {
  const { t, annotation, support } = citationAuditFixture(); annotation.citations = [support(0)];
  const result = scoreTrial(t, annotation);
  assert.deepEqual(result.invalidReasons, []); assert.equal(result.citations.verdict, "PASS");
  assert.deepEqual(result.citations.citedEvidenceFactIds, ["limit"]);
  assert.deepEqual(result.citations.incompleteEvidenceFactIds, []);
  assert.equal(result.semantic.verdict, "REVIEW_REQUIRED", "citation review does not invent answer fact review");
});

test("F1-T3 Source identity, revision and digest substitutions fail even for identical text", () => {
  for (const mutation of ["source", "revision", "digest", "range", "alias-source", "alias-revision", "alias-digest", "same-text-source"] as const) {
    const { t, annotation, support, refs, texts } = citationAuditFixture(); annotation.citations = [support(0)];
    const cited = annotation.citations[0], original = cited.goldEvidence[0];
    if (mutation === "source") cited.goldEvidence = [{ ...original, ref: refs.B }];
    if (mutation === "revision") cited.goldEvidence = [{ ...original, revision: 2, ref: { ...original.ref, version: 2 } }];
    if (mutation === "digest") cited.goldEvidence = [{ ...original, ref: { ...original.ref, segmentDigest: "another-digest" } as SourceRef }];
    if (mutation === "range") cited.goldEvidence = [{ ...original, start: 1, quote: original.quote.slice(1) }];
    if (mutation === "alias-source") t.aliases[0].citation = { ...t.aliases[0].citation, messageId: "another-source" } as SearchCitation;
    if (mutation === "alias-revision") t.aliases[0].citation = { ...t.aliases[0].citation, version: 2 };
    if (mutation === "alias-digest") t.aliases[0].citation = { ...t.aliases[0].citation, segmentDigest: "another-digest" } as SearchCitation;
    if (mutation === "same-text-source") {
      const separateSource = { ...refs.B, segmentDigest: hashAnswer(texts.A) } as SourceRef;
      t.aliases[0].citation = { ...separateSource, start: 0, end: texts.A.length };
      const supply = t.supplies.find(s => s.channel === "search")!;
      if (supply.channel !== "summary") { supply.citation = t.aliases[0].citation; supply.text = texts.A; }
    }
    const result = scoreTrial(t, annotation);
    assert(result.invalidReasons.length > 0, mutation); assert.notEqual(result.citations.verdict, "PASS", mutation);
    assert(!result.failureClasses.includes("answer"), mutation);
  }
});

test("F1-T4 source excerpts use absolute UTF16 offsets and reject outside, partial-relative or altered bytes", () => {
  const { t, annotation, support, evidence } = citationAuditFixture();
  const prefix = "😀前置き。", sourceText = prefix + evidence.A.quote + "付記。";
  const ref = { ...evidence.A.ref, segmentDigest: hashAnswer(sourceText) } as SourceRef;
  const required = { ...evidence.A, ref, start: prefix.length, end: prefix.length + evidence.A.quote.length };
  t.resolvedGold.facts[0].evidence = [{ sources: [required] }];
  annotation.facts[0].goldEvidence = [required];
  t.aliases[0].citation = { ...ref, start: required.start, end: required.end };
  t.supplies = [{ channel: "search", alias: "S1", citation: t.aliases[0].citation, text: required.quote }];
  annotation.citations = [{ ...support(0), goldEvidence: [required], citedSourceExcerpts: [{ start: required.start, end: required.end, text: required.quote }] }];
  assert.equal(scoreTrial(t, annotation).citations.verdict, "PASS");
  for (const excerpt of [
    { start: 0, end: required.quote.length, text: required.quote },
    { start: required.start - 1, end: required.end, text: "." + required.quote },
    { start: required.start, end: required.end + 1, text: required.quote + "付" },
    { start: required.start, end: required.end, text: "上限は300件。" },
    { start: required.start + .5, end: required.end, text: required.quote },
  ]) {
    annotation.citations[0].citedSourceExcerpts = [excerpt];
    const result = scoreTrial(t, annotation);
    assert(result.invalidReasons.includes("ANNOTATION_CITED_SOURCE_EXCERPT_MISMATCH")); assert.notEqual(result.citations.verdict, "PASS");
  }
});

test("F1-T5 empty pending templates remain review-required; v1 reviews are not relabeled", () => {
  const { t, annotation } = citationAuditFixture();
  assert.deepEqual(annotation.citations[0].citedSourceExcerpts, []);
  assert.deepEqual(scoreTrial(t, annotation).invalidReasons, []); assert.equal(scoreTrial(t, annotation).citations.verdict, "REVIEW_REQUIRED");
  const legacy = structuredClone(annotation) as any; legacy.scorerVersion = "mem3-scorer-v1"; delete legacy.citations[0].citedSourceExcerpts;
  const result = scoreTrial(t, legacy);
  assert(result.invalidReasons.includes("ANNOTATION_SCORER_VERSION_MISMATCH"));
  assert(result.invalidReasons.includes("ANNOTATION_CITED_SOURCE_REVIEW_REQUIRED"));
  assert.equal(result.citations.verdict, "REVIEW_REQUIRED"); assert.equal(legacy.scorerVersion, "mem3-scorer-v1");
});

test("F1-T6 separate aliases may each support part of an AND evidence group", () => {
  const { t, annotation, support } = citationAuditFixture([["A", "B"]], ["A", "B"]);
  annotation.citations = [support(0), support(1)];
  const result = scoreTrial(t, annotation);
  assert.deepEqual(result.invalidReasons, []); assert.equal(result.citations.verdict, "PASS");
  assert.deepEqual(result.citations.citedEvidenceFactIds, ["limit"]); assert.deepEqual(result.citations.incompleteEvidenceFactIds, []);
});

test("F1-T7 A and D cannot fulfill the OR groups (A AND B) OR (C AND D)", () => {
  const { t, annotation, support } = citationAuditFixture([["A", "B"], ["C", "D"]], ["A", "D"]);
  annotation.citations = [support(0), support(1)];
  const result = scoreTrial(t, annotation);
  assert.deepEqual(result.invalidReasons, [], "each annotation correctly supports its own partial Gold");
  assert.deepEqual(result.citations.citedEvidenceFactIds, []); assert.deepEqual(result.citations.incompleteEvidenceFactIds, ["limit"]);
  assert.equal(result.citations.verdict, "FAIL", "citation set is structurally incomplete");
  assert.equal(result.semantic.verdict, "REVIEW_REQUIRED", "structural citation coverage is not answer meaning");
});

test("F1-T8 extra explanatory Gold is allowed and supplemental citations never auto-complete required facts", () => {
  const a = citationAuditFixture([["A"]], ["A"]);
  a.t.resolvedGold.facts.push({ id: "place", statement: a.texts.B, evidence: [{ sources: [a.evidence.B] }] });
  a.annotation.citations = [a.support(0, ["A", "B"])];
  assert.deepEqual(scoreTrial(a.t, a.annotation).invalidReasons, []);
  assert.equal(scoreTrial(a.t, a.annotation).citations.verdict, "PASS");
  const b = citationAuditFixture([["A"]], ["B"]);
  const supplemental = b.support(0, []); delete supplemental.factId;
  b.annotation.citations = [supplemental];
  const result = scoreTrial(b.t, b.annotation);
  assert.deepEqual(result.invalidReasons, []); assert.equal(result.citations.verdict, "PASS");
  assert.deepEqual(result.citations.citedEvidenceFactIds, []);
  assert.equal(result.semantic.facts[0].verdict, "REVIEW_REQUIRED");
});

test("F1-T9 matching raw excerpts cannot create a semantic PASS without review; no transport is invoked", () => {
  const previous = globalThis.fetch; let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("EXTERNAL_PROVIDER_FORBIDDEN"); };
  try {
    const { t, annotation, support } = citationAuditFixture();
    annotation.citations = [{ ...support(0), verdict: "REVIEW_REQUIRED" }];
    const result = scoreTrial(t, annotation);
    assert.deepEqual(result.invalidReasons, []); assert.equal(result.citations.verdict, "REVIEW_REQUIRED");
    assert.equal(result.semantic.verdict, "REVIEW_REQUIRED"); assert.equal(calls, 0);
  } finally { globalThis.fetch = previous; }
});


test("F1-T8 required citation groups cannot borrow supplemental or other-fact reviews", () => {
  for (const assignment of ["supplemental", "other-fact"] as const) {
    const { t, annotation, support, evidence } = citationAuditFixture([["A", "B"]], ["A", "B"]);
    const second = support(1);
    if (assignment === "supplemental") delete second.factId;
    else { second.factId = "place"; t.resolvedGold.facts.push({ id: "place", statement: evidence.B.quote, evidence: [{ sources: [evidence.B] }] }); }
    annotation.citations = [support(0), second];
    const result = scoreTrial(t, annotation);
    assert.deepEqual(result.invalidReasons, [], assignment);
    assert(result.citations.citedEvidenceFactIds.includes("limit"), "raw structural coverage stays independently visible");
    assert(!result.citations.supportedEvidenceFactIds.includes("limit"), assignment);
    assert.deepEqual(result.citations.incompleteEvidenceFactIds, ["limit"], assignment);
    assert.equal(result.citations.verdict, "FAIL", assignment);
    assert.equal(result.semantic.facts[0].verdict, "REVIEW_REQUIRED", assignment);
  }
});


test("F1-T6/T9 a pending member of a complete assigned AND group stays review-required", () => {
  for (const hasExcerpts of [true, false]) for (const assignment of ["same-fact", "untouched-template", "unannotated"] as const) {
    const { t, annotation, support } = citationAuditFixture([["A", "B"]], ["A", "B"]);
    const pending = { ...support(1), verdict: "REVIEW_REQUIRED" as const, ...(hasExcerpts ? {} : { citedSourceExcerpts: [], goldEvidence: [] }) };
    if (assignment === "untouched-template") delete pending.factId;
    annotation.citations = assignment === "unannotated" ? [support(0)] : [support(0), pending];
    const result = scoreTrial(t, annotation);
    assert.deepEqual(result.invalidReasons, []);
    assert.deepEqual(result.citations.citedEvidenceFactIds, ["limit"]);
    assert.deepEqual(result.citations.supportedEvidenceFactIds, []);
    assert.deepEqual(result.citations.incompleteEvidenceFactIds, []);
    assert.equal(result.citations.verdict, "REVIEW_REQUIRED");
    assert(!result.failureClasses.includes("citation"));
  }
});
