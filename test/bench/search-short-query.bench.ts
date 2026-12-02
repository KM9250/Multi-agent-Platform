/** Offline, single worker, same deterministic dev sources on both revisions. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { cpus, platform, release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { SQLiteSearchBackend } from "../../server/search/backend.ts";
import { ReferenceSearchBackend } from "../../server/search/backend-reference.ts";
import { analyzeQuery, contentScore, normalizeSearch } from "../../server/search/lexical.ts";
import * as lexical from "../../server/search/lexical.ts";
import { SHORT_QUERY_FIXTURE_VERSION, shortQueryCases } from "../search-short-query-fixture.ts";

const [label, destination] = process.argv.slice(2);
if (!label || !destination) throw Error("usage: <label> <new-output.json>");
assert(!existsSync(destination), "refuse to overwrite a diagnosis");
mkdirSync(dirname(resolve(destination)), { recursive: true });
const noiseCount = Number(process.env.SHORT_QUERY_NOISE ?? 140);
const iterations = Number(process.env.SHORT_QUERY_TRIALS ?? 30);
assert(Number.isSafeInteger(noiseCount) && noiseCount >= 100 && noiseCount <= 100000);
assert(Number.isSafeInteger(iterations) && iterations >= 5 && iterations <= 1000);
const root = mkdtempSync(join(dirname(resolve(destination)), "derived-"));
const hash = (x: string) => createHash("sha256").update(x).digest("hex");
const cases = shortQueryCases(noiseCount);
const results = [];
for (const c of cases) {
  for (const source of c.sources) assert([0, 1, 2].includes(c.grades[source.groupId]), "fixture has an unjudged source");
  const path = join(root, c.id + ".sqlite");
  const db = new SQLiteSearchBackend(path, { create: true });
  const reference = new ReferenceSearchBackend();
  db.applyPage({ upserts: c.sources, deletes: [], cursor: { stream: "archive", value: "fixed-dev-prefix" } });
  reference.applyPage({ upserts: c.sources, deletes: [] });
  const beforeBytes = statSync(path).size;
  let eligibleChecks = 0;
  const filter = { target: "archive" as const, query: c.query, scopeLocalRanking: true,
    allowsScope: () => true, eligible: () => { eligibleChecks++; return true; } };
  const cpuStart = process.cpuUsage(), times: number[] = [];
  let page: ReturnType<typeof db.query>;
  for (let n = 0; n <= iterations; n++) {
    const start = performance.now();
    page = db.query(filter);
    times.push(performance.now() - start);
  }
  const cpu = process.cpuUsage(cpuStart);
  const sqliteEligibilityChecksPerQuery = eligibleChecks / (iterations + 1);
  eligibleChecks = 0;
  const refs = reference.query(filter);
  const referenceEligibilityChecks = eligibleChecks;
  assert.deepEqual(page!.hits, refs.hits, c.id + " SQLite/reference mismatch");
  for (const hit of page!.hits) {
    const { start, end, ...ref } = hit.citation;
    assert.equal(ref.target, "archive");
    const source = c.sources.find(s => s.groupId === (ref as any).messageId);
    assert(source, "result is outside the judged fixture");
    assert.deepEqual(ref, source.ref, "identity includes revision and digest");
    assert(start >= 0 && end > start && end <= source.text.length, "invalid original range");
  }
  const ids = page!.hits.map(h => h.citation.target === "archive" ? h.citation.messageId : "memory");
  assert.equal(new Set(ids).size, ids.length, "unexpected duplicate source");
  const terms = analyzeQuery(c.query);
  const matchedSources = c.sources.filter(s => terms.probes.some(p => normalizeSearch(s.text).includes(p)) || terms.whole.includes(s.groupId));
  const grade = (id: string) => {
    const value = (c.grades as Record<string, number>)[id];
    assert([0, 1, 2].includes(value), "unjudged result: " + id);
    return value;
  };
  const dcg = (g: number[]) => g.reduce((sum, n, i) => sum + (2 ** n - 1) / Math.log2(i + 2), 0);
  const ideal = dcg(Object.values(c.grades).sort((a, b) => b - a));
  const warm = times.slice(1).sort((a, b) => a - b);
  results.push({ case: c.id, query: c.query, sources: c.sources.length, inputDigest: hash(JSON.stringify(c)),
    correctCandidate: ids.includes("correct"), rank: ids.includes("correct") ? ids.indexOf("correct") + 1 : null,
    recall5: ids.slice(0, 5).includes("correct") ? 1 : 0, ndcg10: dcg(ids.slice(0, 10).map(grade)) / ideal,
    coverage: "ready", verificationExcluded: 0, verificationKind: "synthetic eligible predicate; real AI resolution measured separately",
    rawMatchedSources: matchedSources.length, candidates: ids.length, limited: page!.limited,
    unnecessaryCandidates: ids.filter(id => grade(id) === 0).length,
    sqliteEligibilityChecksPerQuery, referenceEligibilityChecks,
    analysis: terms, top10: page!.hits.slice(0, 10).map(h => ({ id: h.citation.target === "archive" ? h.citation.messageId : "memory", score: h.score,
      matchingProbes: terms.probes.filter(p => normalizeSearch(c.sources.find(s => s.sourceId === (h.citation as any).segmentId)!.text).includes(p)) })),
    goldScore: contentScore(normalizeSearch(c.sources.find(s => s.groupId === "correct")!.text), terms),
    timing: { firstQueryMs: times[0], warmSamples: iterations, p50Ms: warm[Math.ceil(iterations * .5) - 1], p95Ms: warm[Math.ceil(iterations * .95) - 1],
      cpuUserMs: cpu.user / 1000, cpuSystemMs: cpu.system / 1000 },
    indexBytes: beforeBytes, queryFileGrowthBytes: statSync(path).size - beforeBytes,
  });
  db.validate(); db.close(); reference.close();
}
mkdirSync(resolve(destination, ".."), { recursive: true });
writeFileSync(destination, JSON.stringify({ version: SHORT_QUERY_FIXTURE_VERSION, label, recordedAt: new Date().toISOString(),
  queryVersion: lexical.QUERY_ANALYZER_VERSION ?? "legacy-trigram-query-v1",
  commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  lexicalHash: hash(readFileSync(new URL("../../server/search/lexical.ts", import.meta.url), "utf8")),
  fixtureHash: hash(JSON.stringify(cases)), machine: { platform: platform(), release: release(), cpu: cpus()[0]?.model, cpus: cpus().length, node: process.version },
  concurrency: 1, paidCalls: 0, providerCostJPY: 0, indexRoot: root, results,
}, null, 2) + "\n", { flag: "wx" });
console.log(JSON.stringify(results.map(r => ({ case: r.case, rank: r.rank, recall5: r.recall5, candidates: r.candidates, p50Ms: r.timing.p50Ms }))));
