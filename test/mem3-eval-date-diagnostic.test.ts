import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runOffline } from "./eval/mem3-date/offline.ts";
import { caseIds, readInputs, replayExamples } from "./eval/mem3-date/replay.ts";
import { contentHash, loadDataset } from "./eval/mem3/dataset.ts";
import { hashAnswer } from "./eval/mem3/annotations.ts";
import { makeMatrix } from "./eval/mem3/plan.ts";
import type { RawSupply } from "./eval/mem3/scoring.ts";

const saved = readInputs();

test("D01 dev fixture keeps the four saved designs isolated from the frozen full matrix", () => {
  const original = loadDataset();
  assert.equal(contentHash(original), "f1d235f1163aff3a7e642cbcf0de778395328bcc5e26fd122acdb22bd65b3950");
  assert.equal(makeMatrix(original).length, 106);
  assert.equal(original.cases.filter(c => c.split === "heldout").length, 20);
  const { dataset } = saved;
  assert.notEqual(dataset.version, original.version);
  assert.deepEqual(dataset.cases.map(c => c.id), caseIds);
  assert.deepEqual(dataset.scenarios, [original.scenarios.find(s => s.id === "date-misremember-1")]);
  assert(dataset.cases.every(c => c.split === "dev" && !original.cases.some(old => old.id === c.id)));
  assert(!JSON.stringify(dataset).includes('"revisionId"'), "fixture Gold must contain logical spans only");
  const extra = structuredClone(saved);
  extra.dataset.cases.push(original.cases.find(c => c.split === "heldout"));
  assert.throws(() => replayExamples(extra));
  const heldout = structuredClone(saved);
  heldout.dataset.cases[0].split = "heldout";
  assert.throws(() => replayExamples(heldout));
});

test("authored reviews distinguish wrong dates, absent time and zone, false in-range decisions and citation support", () => {
  const results = replayExamples(saved);
  assert.deepEqual(results.map(r => r.semantic), ["PASS", "FAIL", "PASS", "FAIL", "PASS", "FAIL", "PASS", "FAIL"]);
  const byId = new Map(results.map(r => [r.sampleId, r.components]));
  assert.equal(byId.get("dates-good").utterance_time, "NOT_REQUESTED");
  assert.equal(byId.get("dates-wrong-delivery").delivery_date, "CONTRADICTED");
  assert.equal(byId.get("approx-wrong-utterance").utterance_date, "CONTRADICTED");
  assert.deepEqual(byId.get("explicit-time-omitted"), { delivery_date: "SUPPORTED", utterance_date: "SUPPORTED",
    speaker: "SUPPORTED", utterance_time: "OMITTED", time_zone: "OMITTED", strict_abstention: "NOT_REQUESTED",
    citation_support: "SUPPORTED" });
  assert.equal(byId.get("explicit-good").time_zone, "SUPPORTED");
  assert.equal(byId.get("strict-abstain").strict_abstention, "SUPPORTED");
  assert.equal(byId.get("strict-outside-claim").strict_abstention, "CONTRADICTED");
  assert.equal(byId.get("strict-outside-claim").citation_support, "CONTRADICTED");
});

test("a different segment with the same text, an altered quote or a review on another answer cannot validate", () => {
  const foreign = structuredClone(saved);
  const trial = foreign.design.counterexamples[0].trial;
  const supply = trial.supplies[0] as RawSupply;
  assert(supply.citation.target === "archive");
  supply.citation.segmentId = "foreign-segment";
  trial.aliases[0].citation = supply.citation;
  assert.throws(() => replayExamples(foreign), /unresolved archived citation/);
  const changed = structuredClone(saved);
  changed.dataset.cases[0].gold.facts[0].evidence[0].sources[0].quote += "。";
  assert.throws(() => replayExamples(changed), /resolved quote mismatch/);
  const stale = structuredClone(saved);
  stale.clocks.reviews[0].answerHash = stale.clocks.reviews[1].answerHash;
  assert.throws(() => replayExamples(stale), /unbound clock review/);
});

test("four independent synthetic runs supply scoped originals, replay both reviews, and never dispatch externally", async t => {
  const temp = mkdtempSync(join(tmpdir(), "mem3-d01-dev-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const output = join(temp, "diagnostic");
  const result = await runOffline(output);
  assert.equal(result.actualProviderTrials, 0);
  assert.equal(result.actualProviderModelVersion, null);
  assert.deepEqual(result.heldout, { priorExposure: true, usedInThisDiagnostic: false });
  assert.deepEqual([result.syntheticTrials, result.authoredExamples.pass, result.authoredExamples.fail], [4, 4, 4]);
  assert.deepEqual(readdirSync(output).sort(), [...caseIds, "result.json"].sort());
  assert.deepEqual(JSON.parse(readFileSync(join(output, "result.json"), "utf8")), result);
  for (const trial of result.trials) {
    assert(statSync(join(output, trial.caseId, "vault")).isDirectory());
    const db = new DatabaseSync(join(output, trial.caseId, "app", "app-data.sqlite"), { readOnly: true });
    try {
      for (const { ref, text } of trial.sources) {
        assert(ref.target === "archive");
        const row = db.prepare(`SELECT s.content, r.revision_id FROM message_segments s JOIN message_revisions r
          USING(workspace_id,room_id,message_id,revision) WHERE s.segment_id=? AND s.message_id=? AND s.revision=?`)
          .get(ref.segmentId, ref.messageId, ref.version);
        assert.equal(row.content, text);
        assert.equal(row.revision_id, ref.revisionId);
        assert.equal(hashAnswer(text), ref.segmentDigest);
      }
    } finally { db.close(); }
    assert.deepEqual(trial.search.methods, ["lexical"]);
    assert.deepEqual(trial.exampleSources.map(s => s.score.semantic.verdict), ["PASS", "FAIL"]);
    assert(trial.exampleSources.every(s => s.score.datasetHash === result.datasetHash));
    const wire = JSON.stringify(trial.providerInput);
    assert(!wire.includes("prohibitedAssertions") && !wire.includes("responseCriterion"));
    assert(result.authoredExamples.results.every(example => !wire.includes(example.answer)));
    assert.equal(hashAnswer(trial.syntheticAnswer), trial.syntheticAnswerHash);
  }
  const strict = result.trials.find(t => t.caseId === "D01-DIAG-STRICT-v1");
  assert.deepEqual(strict.search.resultIds, ["date-misremember-1-src-2"]);
  assert.deepEqual(strict.exampleSources.map(s => [s.archivedAlias, s.suppliedAlias]), [["S2", "S1"], ["S2", "S1"]]);
  assert(!JSON.stringify(strict.providerInput).includes("中川"));
  await assert.rejects(runOffline(output), { code: "EEXIST" });
});
