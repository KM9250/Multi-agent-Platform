import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadDataset } from "./eval/mem3/dataset.ts";
import { executeTrial, type TrialArtifact } from "./eval/mem3/runner.ts";
import { sourceIdentity } from "./eval/mem3/scoring.ts";

const dataset = loadDataset();
const pricing = { version: "independent-observation-synthetic-v1", currency: "USD", inputMicrosPerMillion: 300_000, outputMicrosPerMillion: 2_500_000 };

function assertSourceRanges(artifact: TrialArtifact) {
  const db = new DatabaseSync(artifact.environment.database, { readOnly: true });
  try {
    for (const search of artifact.searches) {
      assert(search.diagnostic, search.diagnosticError);
      for (const result of [...search.actual.results, ...search.diagnostic.results]) {
        if (result.citation.target !== "archive") continue;
        const message = db.prepare("SELECT seq,current_revision FROM messages WHERE message_id=?").get(result.citation.messageId)!;
        assert(Number(message.seq) <= search.binding.maxArchiveMessageSeq, "diagnostics included post-answer future history");
        assert.equal(message.current_revision, result.citation.version);
      }
    }
    for (const supply of artifact.supplied.filter(s => s.via !== "summary")) {
      const original = artifact.resolvedSources.find(s => sourceIdentity(s.ref) === sourceIdentity(supply.ref!));
      assert(original, "supplied original must resolve independently of ranking");
      assert.equal(supply.text, original.text.slice(supply.start, supply.end));
    }
  } finally { db.close(); }
}

test("MEM-3C Gold-only poison never reaches Provider; packed raw ranges remain auditable", async t => {
  const root = mkdtempSync(join(tmpdir(), "mem3-observation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const c = structuredClone(dataset.cases.find(c => c.id === "A01")!);
  const poison = "GOLD_ONLY_MUST_NEVER_REACH_THE_PROVIDER_72C18";
  c.gold.facts[0].statement = poison;
  c.gold.prohibitedAssertions.push(poison);
  c.gold.responseCriterion = poison;
  const artifact = await executeTrial({ case: c, scenario: dataset.scenarios.find(s => s.id === c.scenarioId)!, trialId: c.id,
    scenarioRoot: root, mode: "synthetic", model: "synthetic", pricing, arm: { memoryMode: "lexical", summaryMode: "off" },
    fetch: async () => { throw new Error("TEST_NETWORK_FORBIDDEN"); } });
  assert.equal(artifact.status, "COMPLETED");
  assert(artifact.providerInputs.length > 0);
  assert(!JSON.stringify(artifact.providerInputs).includes(poison));
  assert(!JSON.stringify(artifact).includes('"signature":'), "signed capabilities must not enter retained artifacts");
  assertSourceRanges(artifact);
});

test("MEM-3C wrong-date fixture keeps approximate expansion distinct from strict November 11", async t => {
  const root = mkdtempSync(join(tmpdir(), "mem3-date-observation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const artifacts: TrialArtifact[] = [];
  for (const id of ["D01", "D02"]) {
    const c = dataset.cases.find(c => c.id === id)!;
    const artifact = await executeTrial({ case: c, scenario: dataset.scenarios.find(s => s.id === c.scenarioId)!, trialId: c.id,
      scenarioRoot: join(root, id), mode: "synthetic", model: "synthetic", pricing,
      arm: { memoryMode: "lexical", summaryMode: "off" } });
    assert.equal(artifact.status, "COMPLETED", artifact.errorCode);
    assertSourceRanges(artifact);
    artifacts.push(artifact);
  }
  const [approx, strict] = artifacts;
  const actualFact = approx.resolvedGold!.facts[0].evidence[0].sources[0].ref;
  assert(approx.searches.some(s => s.actual.results.some(r => sourceIdentity(r.citation) === sourceIdentity(actualFact))));
  assert.equal(strict.searches.length, 1);
  assert(strict.searches[0].actual.results.length > 0, "the specified date contains a similar but non-supporting record");
  const from = Date.parse("2026-11-11T00:00:00+09:00"), until = Date.parse("2026-11-12T00:00:00+09:00");
  for (const search of strict.searches) {
    assert.equal(search.request.date?.mode, "strict");
    for (const result of [...search.actual.results, ...search.diagnostic!.results]) {
      assert(result.recordedAt >= from && result.recordedAt < until, "strict range expanded to another date");
    }
  }
  const strictSources = new Set(strict.supplied.filter(s => s.via === "search").map(s => sourceIdentity(s.ref!)));
  const wrongDateOriginal = strict.resolvedSources.find(s => s.logicalId === approx.resolvedGold!.facts[0].evidence[0].sources[0].logicalId)!;
  assert(!strictSources.has(sourceIdentity(wrongDateOriginal.ref)));
});

