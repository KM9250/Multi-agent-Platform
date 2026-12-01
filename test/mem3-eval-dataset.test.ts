import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { loadDataset, validateDataset, datasetHashes, sourceTextAtRevision, resolveGold, contentHash, SCORING_RULES_PATH } from "./eval/mem3/dataset.ts";
import type { EvalDataset, EvalCase, ResolvedFixtureSource, EvalScenario } from "./eval/mem3/types.ts";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
function mutation(f: (d: EvalDataset) => void) { const d = loadDataset(); f(d); return () => validateDataset(d); }
function resolved(c: EvalCase, s: EvalScenario): ResolvedFixtureSource[] {
  return c.gold.relevance.map(r => {
    const text = r.logicalId === "@input" ? c.question : sourceTextAtRevision(s, r.logicalId, r.revision);
    const target = s.sources.find(s => s.logicalId === r.logicalId)?.target ?? "archive";
    const base = { workspaceId: "test-workspace", roomId: s.id, version: r.revision };
    return { logicalId: r.logicalId, revision: r.revision, text, ref: target === "archive"
      ? { ...base, target, messageId: r.logicalId, revisionId: `${r.logicalId}-r${r.revision}`, segmentId: `${r.logicalId}-segment`, segmentDigest: digest(text) }
      : { ...base, target, noteId: r.logicalId, bodyDigest: digest(text), fileDigest: digest(`frontmatter\n${text}`) } };
  });
}
test("MEM-3C collection has frozen 60 / 40 / 20 counts and six whole summary scenarios", () => {
  const d = loadDataset(), validated = validateDataset(d);
  assert.deepEqual([validated.total, validated.dev, validated.heldout], [60, 40, 20]);
  assert.deepEqual(validated.counts, { memory: { dev: 8, heldout: 4 }, archive: { dev: 8, heldout: 4 }, date: { dev: 4, heldout: 2 }, correction: { dev: 4, heldout: 2 }, insufficient: { dev: 4, heldout: 2 }, summary: { dev: 12, heldout: 6 } });
  const hashes = datasetHashes(d);
  assert.match(hashes.datasetHash, /^[a-f0-9]{64}$/);
  assert.notEqual(hashes.datasetHash, hashes.scoringHash);
  assert.equal(hashes.scoringHash, contentHash(JSON.parse(readFileSync(SCORING_RULES_PATH, "utf8"))));
  assert.equal(contentHash({ a: 1, b: 2 }), contentHash({ b: 2, a: 1 }));
  d.cases[0].question += "変更";
  assert.notEqual(datasetHashes(d).datasetHash, hashes.datasetHash);
  assert.equal(datasetHashes(d).splitHash, hashes.splitHash);
});
test("MEM-3C rejects wrong case/category counts, scenario leakage, and repeated cross-split facts", () => {
  assert.throws(mutation(d => d.cases.pop()), /exactly 60/);
  assert.throws(mutation(d => d.cases[0].category = "archive"), /category count/);
  assert.throws(mutation(d => d.cases[0].split = "heldout"), /scenario split leakage/);
  assert.throws(mutation(d => d.cases.find(c => c.split === "heldout")!.gold.facts[0].statement = d.cases[0].gold.facts[0].statement), /fact leaks/);
});
test("MEM-3C rejects unresolved source/revision, invalid range, and Gold quote drift before generation", () => {
  assert.throws(mutation(d => d.cases[0].gold.facts[0].evidence[0].sources[0].logicalId = "retrieved-but-not-gold"), /unknown source/);
  assert.throws(mutation(d => d.cases[0].gold.facts[0].evidence[0].sources[0].revision = 99), /unavailable fixture revision/);
  assert.throws(mutation(d => d.cases[0].gold.facts[0].evidence[0].sources[0].end = 99999), /invalid range/);
  assert.throws(mutation(d => d.cases[0].gold.facts[0].evidence[0].sources[0].quote = "上限30箱"), /quote mismatch/);
  assert.throws(mutation(d => d.cases[0].gold.relevance.pop()), /input judgment/);
  assert.throws(mutation(d => d.cases[0].gold.relevance[0].grade = 0), /must be grade2/);
});
test("MEM-3C Gold resolves all 60 cases to independently supplied identities, revisions and digests", () => {
  const dataset = loadDataset();
  for (const c of dataset.cases) {
    const scenario = dataset.scenarios.find(s => s.id === c.scenarioId)!;
    const gold = resolveGold(c, resolved(c, scenario), scenario);
    assert.equal(gold.facts.length, c.gold.facts.length);
    assert.equal(gold.relevance.length, c.gold.relevance.length);
    for (const f of gold.facts) for (const g of f.evidence) for (const e of g.sources) assert.equal(e.ref.version, e.revision);
  }
});
test("MEM-3C resolution failures are evaluator errors and never silently scored as wrong answers", () => {
  const dataset = loadDataset(), c = dataset.cases[0], scenario = dataset.scenarios.find(s => s.id === c.scenarioId)!;
  assert.throws(() => resolveGold(c, resolved(c, scenario).slice(1), scenario), /unresolved gold/);
  const revision = resolved(c, scenario); revision[0].ref.version++;
  assert.throws(() => resolveGold(c, revision, scenario), /revision mismatch/);
  const digestMismatch = resolved(c, scenario); (digestMismatch[0].ref as any).bodyDigest = "0".repeat(64);
  assert.throws(() => resolveGold(c, digestMismatch, scenario), /digest mismatch/);
  const textMismatch = resolved(c, scenario); textMismatch[0].text += "捏造";
  assert.throws(() => resolveGold(c, textMismatch, scenario), /source content\/target mismatch/);
  const duplicate = resolved(c, scenario); duplicate.push(duplicate[0]);
  assert.throws(() => resolveGold(c, duplicate, scenario), /duplicate resolved/);
});
test("MEM-3C wrong-date pair includes same-day distractor and strict has no direct Gold", () => {
  const d = loadDataset(), approx = d.cases.find(c => c.id === "D01")!, strict = d.cases.find(c => c.id === "D02")!;
  assert.equal(approx.scenarioId, strict.scenarioId); assert.equal(approx.split, strict.split);
  assert.equal(approx.execution.context.date?.mode, "approx"); assert.equal(strict.execution.context.date?.mode, "strict");
  assert.equal(strict.gold.expectedResponse, "abstain"); assert.equal(strict.gold.facts.length, 0);
  const s = d.scenarios.find(s => s.id === approx.scenarioId)!;
  assert(s.sources.some(s => s.recordedAt.startsWith("2026-11-09")));
  assert(s.sources.some(s => s.recordedAt.startsWith("2026-11-11") && s.text.includes("決めていない")));
});
test("MEM-3C summary facts cannot move into protected recent history; corrected checkpoint binds revision2", () => {
  const d = loadDataset(), c = d.cases.find(c => c.id === "S01-3")!, scenario = d.scenarios.find(s => s.id === c.scenarioId)!;
  assert.equal(c.gold.facts[0].evidence[0].sources[0].revision, 2);
  assert.equal(scenario.correction?.toRevision, 2);
  assert.throws(mutation(d => {
    const s = d.scenarios.find(s => s.id === "summary-01")!;
    const source = s.sources.splice(1, 1)[0]; s.sources.push(source);
  }), /protected\/late/);
  assert.throws(mutation(d => d.cases.find(c => c.id === "S01-1")!.execution.pinFirstMessage = true), /must exercise compression/);
});
