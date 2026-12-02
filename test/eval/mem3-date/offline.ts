import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { validateGeminiThinking } from "../../../shared/model-capabilities.ts";
import { contentHash } from "../mem3/dataset.ts";
import { executeTrial, syntheticResponse, type TrialArtifact } from "../mem3/runner.ts";
import { artifactToScoringTrial, sourceIdentity, type RawSupply } from "../mem3/scoring.ts";
import type { EvalCase, EvalDataset } from "../mem3/types.ts";
import type { TrialAnnotation } from "../mem3/annotations.ts";
import { readInputs, replayExamples, replayWithFreshSource, type ReviewedExample } from "./replay.ts";

const model = "gemini-3.8-flash";
const thinkingLevel = "low";
const maxOutputTokens = 8192;
const arm = { memoryMode: "lexical", summaryMode: "off", decision: false, worker: false } as const;
const referenceTime = "2026-11-30T18:00:00+09:00";

function checkContext(artifact: TrialArtifact, c: EvalCase, dataset: EvalDataset, examples: ReviewedExample[],
  annotations: Map<string, TrialAnnotation>) {
  assert.equal(artifact.status, "COMPLETED", artifact.errorCode);
  assert.deepEqual(artifact.providerCalls.map(call => call.purpose), ["answer"]);
  assert.equal(artifact.providerInputs.length, 1);
  assert.equal(artifact.providerOutputs.length, 1);
  assert.equal(artifact.searchOperations.length, 0, "unexpected embedding");
  assert.equal(artifact.summaryRows.length, 0);
  assert.deepEqual(artifact.searches.map(search => search.target), ["archive"]);
  const search = artifact.searches[0];
  const strict = c.execution.context.date.mode === "strict";
  const range = search.actual.scope.date;
  assert.equal(range.mode, c.execution.context.date.mode);
  assert.equal(range.timeZone, c.execution.timeZone);
  assert.deepEqual([range.firstDate, range.lastDate], strict ? ["2026-11-11", "2026-11-11"] : ["2026-11-04", "2026-11-18"]);
  assert.equal(range.startInclusive, Date.parse((strict ? "2026-11-11" : "2026-11-04") + "T00:00:00+09:00"));
  assert.equal(range.endExclusive, Date.parse((strict ? "2026-11-12" : "2026-11-19") + "T00:00:00+09:00"));
  const scoring = artifactToScoringTrial(artifact, { dataset, datasetHash: contentHash(dataset), datasetVersion: dataset.version });
  const history = scoring.supplies.filter(s => s.channel === "history");
  assert.deepEqual(history.map(s => s.text), [c.question]);
  const supplied = scoring.supplies.filter((s): s is RawSupply => s.channel === "search");
  const logicalSource = (ref: RawSupply["citation"]) => {
    const s = artifact.resolvedSources.find(s => sourceIdentity(s.ref) === sourceIdentity(ref));
    assert(s, "citation is outside the trial database");
    const fixture = dataset.scenarios[0].sources.find(source => source.logicalId === s.logicalId);
    assert(fixture && fixture.revision === ref.version);
    const at = Date.parse(fixture.recordedAt);
    assert(at >= range.startInclusive && at < range.endExclusive, "out-of-range source");
    return { logicalId: s.logicalId, recordedAt: at };
  };
  const resultIds = search.actual.results.map(result => logicalSource(result.citation).logicalId);
  const wire = artifact.providerInputs[0];
  const envelopes = wire.contents.flatMap(message => message.parts.map(part => {
    assert("text" in part);
    return JSON.parse(part.text);
  }));
  assert.deepEqual(envelopes.map(e => e.type), ["MAP_RETRIEVED_CONTEXT", "MAP_HISTORY_MESSAGE"]);
  assert.deepEqual(envelopes[1].segments.map(s => s.content), [c.question]);
  const references = supplied.map(s => ({ alias: s.alias, ...logicalSource(s.citation), citation: s.citation, text: s.text }));
  assert.deepEqual(envelopes[0].references, references.map(({ alias, recordedAt, text }) => ({ alias, recordedAt, text, type: "Archive" })));
  // The saved answer keeps its historical alias namespace. Join by logical source, revision,
  // digest and actual supplied excerpt, since S2 in dev-smoke can be S1 in today's strict run.
  const exampleSources = examples.map(example => {
    const { cited } = example;
    const match = references.find(r => r.logicalId === cited.logicalId && r.citation.version === cited.revision);
    assert(match && match.citation.target === "archive" && cited.citation.target === "archive");
    assert.equal(match.citation.segmentDigest, cited.citation.segmentDigest);
    assert.notEqual(sourceIdentity(match.citation), sourceIdentity(cited.citation), "reused archived SourceRef");
    for (const excerpt of cited.reviewedExcerpts) {
      assert(excerpt.start >= match.citation.start && excerpt.end <= match.citation.end);
      assert.equal(match.text.slice(excerpt.start - match.citation.start, excerpt.end - match.citation.start), excerpt.text);
    }
    const score = replayWithFreshSource(scoring, example, annotations.get(example.sampleId),
      supplied.find(s => s.alias === match.alias));
    return { sampleId: example.sampleId, archivedAlias: cited.alias, suppliedAlias: match.alias, score };
  });
  return {
    caseId: c.id, split: c.split, runId: artifact.runId, settingsDigest: artifact.settingsDigest,
    search: { request: search.request, range, methods: search.actual.methods, status: search.actual.status, reasons: search.actual.reasons, resultIds },
    question: c.question, sources: artifact.resolvedSources, references, exampleSources,
    providerInput: wire, syntheticAnswer: artifact.answer, syntheticAnswerHash: artifact.answerHash,
  };
}

export async function runOffline(output: string) {
  const inputs = readInputs();
  const { dataset } = inputs;
  const examples = replayExamples(inputs);
  const annotations = new Map(inputs.design.counterexamples.map(e => [e.sampleId, e.annotation]));
  assert.equal(examples.length, 8);
  const root = resolve(output);
  mkdirSync(dirname(root), { recursive: true });
  mkdirSync(root, { mode: 0o700 }); // An existing campaign or partially completed attempt cannot be overwritten.
  const trials = [];
  for (const c of dataset.cases) {
    assert.equal(c.execution.referenceTime, referenceTime);
    assert.deepEqual([c.execution.historyWindow, c.execution.pinFirstMessage, c.execution.summaryMode], [1, false, "off"]);
    let calls = 0;
    const artifact = await executeTrial({
      case: c, scenario: dataset.scenarios[0], trialId: c.id, scenarioRoot: join(root, c.id),
      mode: "synthetic", model, arm, thinkingLevel, limits: { maxCalls: 1, maxOutputTokens }, diagnostics: false,
      pricing: { version: "offline-only", currency: "USD", inputMicrosPerMillion: 1, outputMicrosPerMillion: 1 },
      provider: {
        name: "synthetic", supports: candidate => candidate === model,
        validateGenerationSettings: validateGeminiThinking,
        async generate(request) {
          assert.equal(++calls, 1);
          assert.deepEqual([request.model, request.purpose, request.thinkingLevel, request.maxOutputTokens],
            [model, "answer", thinkingLevel, maxOutputTokens]);
          return syntheticResponse(request);
        },
      },
    });
    const pair = examples.filter(example => example.caseId === c.id);
    assert.deepEqual(pair.map(e => e.semantic).sort(), ["FAIL", "PASS"]);
    trials.push(checkContext(artifact, c, dataset, pair, annotations));
  }

  const scenarioSource = dataset.scenarios[0].sources[0].logicalId;
  const refs = trials.map(t => t.sources.find(s => s.logicalId === scenarioSource).ref);
  assert.equal(new Set(refs.map(sourceIdentity)).size, trials.length, "shared database identity across cases");
  const result = {
    version: "mem3-d01-dev-offline-result-v1", datasetVersion: dataset.version, datasetHash: contentHash(dataset),
    savedDesignHash: inputs.design.datasetHash, heldout: { priorExposure: true, usedInThisDiagnostic: false },
    settings: { requestedModel: model, thinkingLevel, maxOutputTokens, arm, referenceTime, historyWindow: 1, pinFirstMessage: false },
    actualProviderTrials: 0, actualProviderModelVersion: null, syntheticTrials: trials.length,
    authoredExamples: { count: examples.length, pass: examples.filter(e => e.semantic === "PASS").length,
      fail: examples.filter(e => e.semantic === "FAIL").length, results: examples }, trials,
  };
  writeFileSync(join(root, "result.json"), JSON.stringify(result, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--output" || !args[1] || args[1].startsWith("-")) {
    throw new Error("Usage: offline.ts --output <new-directory>");
  }
  const result = await runOffline(args[1]);
  console.log(JSON.stringify({ syntheticTrials: result.syntheticTrials, authoredPass: result.authoredExamples.pass,
    authoredFail: result.authoredExamples.fail, actualProviderTrials: result.actualProviderTrials }));
}
