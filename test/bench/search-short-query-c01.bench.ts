/** Read a stopped, checkpointed C01 snapshot; write ONLY a fresh dev clone. No Provider dispatch. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { AppDatabase } from "../../server/app-data/db.ts";
import { AuthorizationPolicy } from "../../server/auth/authorization.ts";
import { SQLiteSearchBackend } from "../../server/search/backend.ts";
import { ReferenceSearchBackend } from "../../server/search/backend-reference.ts";
import { SearchSources } from "../../server/search/sources.ts";
import * as lexical from "../../server/search/lexical.ts";
import { createAiSearchBinding } from "../../server/search/ai-binding.ts";
import { searchAiContext } from "../../server/search/service.ts";
import { acquireActiveIndex, requestIndexUpdate, shutdownIndexWorkers } from "../../server/search/index.ts";
import { reserveAnswerHold, releaseAnswerHolds } from "../../server/generation/search-budget.ts";
import { scoreRetrieval, sourceIdentity } from "../eval/mem3/scoring.ts";
import type { SearchResponse } from "../../shared/search-contracts.ts";
import type { SearchSource } from "../../shared/search-sources.ts";

const [campaignArg, destinationArg, label] = process.argv.slice(2);
if (!campaignArg || !destinationArg || !/^[a-z0-9-]+$/.test(label ?? ""))
  throw Error("usage: <stopped-smoke-campaign> <new-output-directory> <label>");
const campaign = resolve(campaignArg), destination = resolve(destinationArg);
assert(!destination.startsWith(campaign + sep) && destination !== campaign, "output must be outside the original campaign");
assert(!existsSync(destination), "refuse to overwrite a diagnosis");
const source = join(campaign, "environments/C01--baseline");
// Never open or checkpoint the original SQLite. Require a quiescent snapshot supplied by the operator.
function assertCheckpointed(dir: string) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    assert(!entry.isSymbolicLink(), "snapshot must not contain symbolic links");
    if (entry.isDirectory()) assertCheckpointed(path);
    else if (entry.name.endsWith("-wal") || entry.name.endsWith("-journal"))
      assert.equal(statSync(path).size, 0, "snapshot must be stopped and checkpointed");
  }
}
assertCheckpointed(source);
const artifactPath = join(campaign, "trials/C01--baseline--1.json");
const artifactBytes = readFileSync(artifactPath), artifact = JSON.parse(artifactBytes.toString());
assert.equal(artifact.caseId, "C01"); assert.equal(artifact.split, "dev");
mkdirSync(destination, { recursive: true });
const root = join(destination, "environment"); cpSync(source, root, { recursive: true });
const state = JSON.parse(readFileSync(join(root, "environment.json"), "utf8"));
const app = new AppDatabase({ root: join(root, "app") }), policy = new AuthorizationPolicy(app), actor = state.actor;
// Relocate only the clone's registered Vault, retaining source content and revisions.
const vault = join(root, "vault"), vaultStat = statSync(vault);
app.db.prepare("UPDATE memory_vault SET root=?,dev=?,ino=?").run(vault, String(vaultStat.dev), String(vaultStat.ino));
const search = artifact.searches.find((s: any) => s.target === "archive");
const gold = artifact.resolvedSources.find((s: any) => s.logicalId === "correction-01-src-3");
const main = app.db.prepare("SELECT * FROM app_generation_runs WHERE run_id=?").get(artifact.runId)!;
const now = Date.now(), runId = randomUUID(), planId = randomUUID(), limits = JSON.parse(String(main.limits_json));
let record: unknown;
try {
  app.db.prepare(`INSERT INTO app_generation_runs(workspace_id,room_id,run_id,turn_id,actor_id,session_id,state,request_json,parent_run_id,owner_id,accepted_at,dispatch_before,deadline_at,collect_before,limits_json)
    VALUES(?,?,?,?,?,?,'RUNNING',?,?,?,?,?,?,?,?)`).run(actor.workspaceId, state.roomId, runId, main.turn_id,
      actor.actorId, main.session_id, main.request_json, artifact.runId, "issue46-offline-diagnostic", main.accepted_at,
      now + 120000, now + 180000, now + 240000, main.limits_json);
  const binding = createAiSearchBinding(app, policy, actor, { runId, planId, consumerPersonaId: state.personaId,
    provider: "google", model: artifact.model });
  reserveAnswerHold(app, actor, { binding, reservedInputTokens: limits.maxInputTokens, reservedOutputTokens: limits.maxOutputTokens,
    reservedCostMicros: 31539, pricingVersion: "offline-no-dispatch", currency: "USD" });
  const reader = new SearchSources(app, policy, actor, state.roomId, binding);
  const before = acquireActiveIndex(app, policy, actor, state.roomId); assert.equal(before.state, "ACTIVE");
  if (before.state !== "ACTIVE") throw Error("INDEX_NOT_ACTIVE");
  const indexHashBefore = createHash("sha256").update(readFileSync(before.path)).digest("hex");
  const backend = new SQLiteSearchBackend(before.path, { readOnly: true }), reference = new ReferenceSearchBackend();
  const records: SearchSource[] = [];
  const human = new SearchSources(app, policy, actor, state.roomId);
  let cursor: string | undefined;
  for (;;) { const p = human.archivePage(cursor); records.push(...p.upserts); cursor = p.cursor; if (!p.hasMore) break; }
  reference.applyPage({ upserts: records, deletes: [] });
  const filter = { query: search.request.query, target: "archive" as const, includeHistory: false, scopeLocalRanking: true,
    limit: 100, allowsScope: reader.allowsScope.bind(reader), eligible: reader.eligible.bind(reader) };
  const candidates = reader.withCandidateSnapshot("archive", () => backend.query(filter));
  const refCandidates = reader.withCandidateSnapshot("archive", () => reference.query(filter));
  assert.deepEqual(candidates.hits, refCandidates.hits, "saved prefix: SQLite/reference parity");
  backend.close(); reference.close();
  assert.equal(createHash("sha256").update(readFileSync(before.path)).digest("hex"), indexHashBefore);
  const perform = (limit: number) => searchAiContext(app, policy, actor, state.roomId, { ...search.request, requestId: randomUUID(), limit }, binding);
  const beforeResponse = await perform(5);
  await requestIndexUpdate(app, policy, actor, state.roomId, { force: true });
  const after = acquireActiveIndex(app, policy, actor, state.roomId); assert.equal(after.state, "ACTIVE");
  const actual = await perform(5), diagnostic = await perform(10);
  const samples: SearchResponse[] = [];
  const cpuStart = process.cpuUsage();
  for (let i = 0; i < 30; i++) samples.push(await perform(5));
  const cpu = process.cpuUsage(cpuStart), ms = samples.map(r => r.elapsedMs).sort((a, b) => a - b);
  for (const r of [beforeResponse, actual, diagnostic, ...samples]) {
    assert.equal(r.external.calls, 0);
    for (const hit of r.results) assert.equal(reader.resolve(hit.citation).text, hit.snippet);
  }
  const goldKey = sourceIdentity(gold.ref);
  const rank = (items: { citation: any }[]) => { const i = items.findIndex(x => sourceIdentity(x.citation) === goldKey); return i < 0 ? null : i + 1; };
  const judgments = artifact.resolvedGold.relevance;
  const { signature: _signature, ...safeBinding } = binding;
  record = { version: "issue46-c01-dev-v2", label, recordedAt: new Date().toISOString(), timeZone: "Asia/Tokyo",
    commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    lexicalHash: createHash("sha256").update(readFileSync(new URL("../../server/search/lexical.ts", import.meta.url))).digest("hex"),
    originalArtifactHash: createHash("sha256").update(artifactBytes).digest("hex"), query: search.request.query,
    inputDigest: artifact.inputDigest, settingsDigest: artifact.settingsDigest, originalArtifact: artifactPath,
    queryVersion: lexical.QUERY_ANALYZER_VERSION ?? "legacy-trigram-query-v1",
    queryAnalysis: lexical.analyzeQuery(search.request.query), originalSource: gold, aiBinding: safeBinding,
    sourceReadable: reader.read(gold.ref).text === gold.text, candidateRank: rank(candidates.hits), candidates,
    before: { generationId: before.generationId, manifest: before.manifest, response: beforeResponse, rank: rank(beforeResponse.results) },
    after: { generationId: (after as any).generationId, manifest: (after as any).manifest, actual, diagnostic,
      rank: rank(actual.results), score: scoreRetrieval({ target: "archive", top5: actual.results.map(h => h.citation),
        diagnosticTop10: diagnostic.results.map(h => h.citation), judgments, methods: actual.methods, coverage: actual.coverage }) },
    timing: { concurrency: 1, firstQueryMs: beforeResponse.elapsedMs, warmSamples: samples.length, p50Ms: ms[14], p95Ms: ms[28],
      parentCpuUserMs: cpu.user / 1000, parentCpuSystemMs: cpu.system / 1000, workerCpuIncluded: false,
      verificationChecks: samples.map(r => r.verification.checked) },
    paidCalls: 0, providerCostJPY: 0,
  };
  assert.equal(app.db.prepare("SELECT COUNT(*) n FROM app_provider_calls WHERE run_id=?").get(runId)!.n, 0);
} finally {
  app.db.prepare("UPDATE app_generation_runs SET state='COMPLETED',completed_at=? WHERE run_id=?").run(Date.now(), runId);
  releaseAnswerHolds(app, runId); await shutdownIndexWorkers(app); app.close();
}
writeFileSync(join(destination, "diagnosis.json"), JSON.stringify(record, null, 2) + "\n", { flag: "wx" });
console.log(JSON.stringify({ label, result: join(destination, "diagnosis.json"), paidCalls: 0, providerCostJPY: 0 }));
