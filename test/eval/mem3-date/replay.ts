import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { TrialAnnotation, AnswerExcerpt, SemanticAssessment, SemanticVerdict } from "../mem3/annotations.ts";
import { hashAnswer } from "../mem3/annotations.ts";
import { resolveGold } from "../mem3/dataset.ts";
import type { TrialArtifact } from "../mem3/runner.ts";
import { scoreTrial, sourceIdentity, type RawSupply, type ScoringTrial, type TrialScore } from "../mem3/scoring.ts";
import type { EvalDataset, GoldEvidence, ResolvedGoldFact } from "../mem3/types.ts";

export const version = "mem3-d01-dev-diagnostics-v1";
export const caseIds = ["D01-DIAG-DATES-v1", "D01-DIAG-EXPLICIT-v1", "D01-DIAG-STRICT-v1", "D01-DIAG-APPROX-v1"];
const sampleIds = [
  ["dates-good", "dates-wrong-delivery"], ["explicit-good", "explicit-time-omitted"],
  ["strict-abstain", "strict-outside-claim"], ["approx-good", "approx-wrong-utterance"],
];

interface Design {
  id: string; question: string; dateMode: "strict" | "approx"; split: string; sourceScenario: string;
  timeZone: string; dateRange: { startInclusive: string; endExclusive: string };
  facts: ResolvedGoldFact[]; prohibitedAssertions: string[]; expectedResponse: string;
}
interface Example {
  sampleId: string; kind: string; trial: ScoringTrial; annotation: TrialAnnotation; score: TrialScore;
}
interface SavedDesign {
  version: string; datasetHash: string; originalAnswerHash: string; designs: Design[]; counterexamples: Example[];
}
interface ClockReview {
  sampleId: string; answerHash: string; answerExcerpt: AnswerExcerpt;
  utterance_time: SemanticVerdict; time_zone: SemanticVerdict; rationale: string;
}

function readJson<T>(relative: string): T {
  return JSON.parse(readFileSync(new URL(relative, import.meta.url), "utf8"));
}

export function readInputs() {
  const dataset = readJson<EvalDataset>("../../fixtures/mem3-d01-dev/dataset.json");
  const design = readJson<SavedDesign>("../../../docs/benchmarks/map-mem3-d01-diagnostic-design.json");
  const clocks = readJson<{ reviewer: TrialAnnotation["reviewer"]; source: GoldEvidence; reviews: ClockReview[] }>(
    "../../fixtures/mem3-d01-dev/clock-reviews.json");
  // Only this dev-smoke artifact owns the alias and SourceRef namespace of the authored examples.
  const archive = fileURLToPath(new URL("../../../docs/benchmarks/artifacts/mem3-full-20261202-01.tar.gz", import.meta.url));
  const member = "mem3c-evaluation/campaigns/pr44-dev-smoke-20261202-proxy-recovery-01/trials/D01--baseline--1.json";
  const smoke: TrialArtifact = JSON.parse(execFileSync("tar", ["-xOzf", archive, member], {
    encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  }));
  return { dataset, design, clocks, smoke };
}

export function replayExamples({ dataset, design, clocks, smoke }: ReturnType<typeof readInputs>) {
  assert.equal(dataset.version, version);
  assert.equal(design.version, version);
  assert.deepEqual(dataset.cases.map(c => c.id), caseIds);
  assert.deepEqual(design.designs.map(d => d.id), caseIds);
  assert.deepEqual(design.counterexamples.map(s => s.sampleId), sampleIds.flat());
  assert.deepEqual(dataset.scenarios.map(s => [s.id, s.split]), [["date-misremember-1", "dev"]]);
  assert.equal(smoke.caseId, "D01");
  assert.equal(hashAnswer(smoke.answer), design.originalAnswerHash);
  assert.equal(clocks.reviewer.kind, "agent_review");
  assert.deepEqual(clocks.reviews.map(r => r.sampleId), sampleIds[1]);

  const originals = smoke.resolvedSources.filter(s => s.logicalId !== "@input");
  return dataset.cases.flatMap((c, i) => {
    const d = design.designs[i];
    assert.deepEqual([c.category, c.split, c.scenarioId, c.question, c.execution.timeZone],
      ["date", "dev", d.sourceScenario, d.question, d.timeZone]);
    assert.equal(d.split, "dev");
    assert.deepEqual(c.execution.context, { mode: "archive", timeZone: "Asia/Tokyo", date: { mode: d.dateMode, anchorDate: "2026-11-11" } });
    assert.deepEqual(d.dateRange, { startInclusive: "2026-11-11T00:00:00+09:00", endExclusive: "2026-11-12T00:00:00+09:00" });
    // The authored packets have no retrieval run. The E2E fixture also judges retrieval slots.
    const historicalGold = resolveGold({ ...c, gold: { ...c.gold, relevance: [] } }, originals, dataset.scenarios[0]);
    assert.deepEqual(historicalGold.facts, d.facts);
    assert.deepEqual(historicalGold.prohibitedAssertions, d.prohibitedAssertions);
    assert.equal(historicalGold.expectedResponse, d.expectedResponse);
    return design.counterexamples.filter(example => example.trial.caseId === c.id).map(example => {
      assert(sampleIds[i].includes(example.sampleId));
      assert.equal(example.kind, "authored_counterexample_not_model_output");
      const { trial, annotation } = example;
      assert.deepEqual([trial.split, trial.mode, trial.datasetVersion, trial.datasetHash],
        ["dev", "synthetic", version, design.datasetHash]);
      assert.deepEqual(trial.resolvedGold, historicalGold);
      assert.equal(annotation.reviewer.kind, "agent_review");
      // A self-consistent but foreign alias/SourceRef in a saved trial is insufficient.
      assert.equal(trial.supplies.length, 1);
      const supply = trial.supplies[0] as RawSupply;
      assert.equal(supply.channel, "search");
      assert.deepEqual(trial.aliases, [{ alias: supply.alias, citation: supply.citation }]);
      const original = originals.find(s => sourceIdentity(s.ref) === sourceIdentity(supply.citation));
      assert(original, "unresolved archived citation");
      assert(smoke.supplied.some(s => s.via === "search" && s.alias === supply.alias && s.ref
        && sourceIdentity(s.ref) === sourceIdentity(original.ref) && s.start === supply.citation.start
        && s.end === supply.citation.end && s.text === supply.text), "alias was not supplied in dev-smoke");
      assert.equal(original.text.slice(supply.citation.start, supply.citation.end), supply.text);
      const score = scoreTrial(trial, annotation);
      assert.deepEqual(score.invalidReasons, []);
      assert(score.scored && !score.semanticPending);
      assert.deepEqual(score, example.score, "independent score differs from archived score");
      assert.equal(score.citations.observed, 1);
      const facts = new Map(score.semantic.facts.map(f => [f.factId, f.verdict]));
      const clock = clocks.reviews.find(r => r.sampleId === example.sampleId);
      if (facts.has("utterance_time")) {
        assert(clock && clock.answerHash === score.answerHash, "unbound clock review");
        const { start, end, text } = clock.answerExcerpt;
        assert(start >= 0 && end > start && end <= trial.answer.length && trial.answer.slice(start, end) === text);
        assert.equal(clocks.source.logicalId, original.logicalId);
        assert.equal(clocks.source.revision, original.revision);
        assert.equal(original.text.slice(clocks.source.start, clocks.source.end), clocks.source.quote);
      }
      return {
        sampleId: example.sampleId, caseId: c.id, kind: example.kind, answer: trial.answer, answerHash: score.answerHash,
        reviewer: annotation.reviewer, scorerVersion: score.scorerVersion, semantic: score.semantic.verdict,
        response: score.semantic.response, prohibitions: score.semantic.prohibitions, citationVerdict: score.citations.verdict,
        components: {
          delivery_date: facts.get("delivery_date") ?? "NOT_REQUESTED", utterance_date: facts.get("utterance_date") ?? "NOT_REQUESTED",
          speaker: facts.get("speaker") ?? "NOT_REQUESTED", utterance_time: clock?.utterance_time ?? "NOT_REQUESTED",
          time_zone: clock?.time_zone ?? "NOT_REQUESTED",
          strict_abstention: c.gold.expectedResponse === "abstain" ? score.semantic.response : "NOT_REQUESTED",
          citation_support: score.citations.semantic[0].verdict,
        },
        ...(clock ? { clockReview: { ...clock, reviewer: clocks.reviewer, source: clocks.source } } : {}),
        cited: { logicalId: original.logicalId, revision: original.revision, alias: supply.alias, citation: supply.citation,
          text: supply.text, reviewedExcerpts: annotation.citations[0].citedSourceExcerpts },
      };
    });
  });
}

export type ReviewedExample = ReturnType<typeof replayExamples>[number];

/** Score the unchanged authored answer using only the excerpt supplied by the fresh DB.
 * Keep the authored alias as a local label so that the answer hash and review offsets stay valid. */
export function replayWithFreshSource(trial: ScoringTrial, example: ReviewedExample, annotation: TrialAnnotation, supply: RawSupply) {
  const alias = example.cited.alias;
  const packet: ScoringTrial = { ...trial, trialId: annotation.trialId, answer: example.answer,
    supplies: [{ ...supply, alias }], aliases: [{ alias, citation: supply.citation }] };
  const gold = trial.resolvedGold.facts.flatMap(f => f.evidence.flatMap(group => group.sources));
  function bind<T extends SemanticAssessment>(assessment: T): T {
    return { ...assessment, goldEvidence: assessment.goldEvidence.map(e => {
      const fresh = gold.find(s => s.logicalId === e.logicalId && s.revision === e.revision &&
        s.start === e.start && s.end === e.end && s.quote === e.quote);
      assert(fresh, "authored review excerpt is absent from the trial Gold");
      return fresh;
    }) };
  }
  const bound = { ...annotation, datasetHash: trial.datasetHash, facts: annotation.facts.map(bind),
    response: bind(annotation.response), citations: annotation.citations.map(bind) };
  const score = scoreTrial(packet, bound);
  assert.deepEqual(score.invalidReasons, []);
  assert(score.scored && !score.semanticPending);
  assert.equal(score.answerHash, example.answerHash);
  assert.equal(score.semantic.verdict, example.semantic);
  assert.equal(score.citations.verdict, example.citationVerdict);
  return { answerHash: score.answerHash, datasetHash: score.datasetHash, semantic: score.semantic, citations: score.citations };
}
