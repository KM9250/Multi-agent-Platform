import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AppDatabase, identifyAppSchema } from "../server/app-data/db.ts";
import { readContextManifest } from "../server/generation/context-manifest.ts";
import { digest } from "../server/app-data/validation.ts";
import { stable } from "../server/generation/types.ts";
import { SUMMARY_CONTRACT, SUMMARY_CONTEXT_CONTRACT, SUMMARY_POLICY_VERSION, SUMMARY_PROMPT_VERSION, SUMMARY_FORMAT_VERSION, SUMMARY_ESTIMATOR_VERSION } from "../shared/summary-contracts.ts";

const release = "f39086e2e4b189e3a503e886c51f526c76d61c1c";
const rows = (db: DatabaseSync, sql: string) => JSON.parse(JSON.stringify(db.prepare(sql).all()));

test("MEM-3B schema 8 rebuild preserves populated schema 7 calls, receipts, constraints, indexes and triggers", async t => {
  const temp = mkdtempSync(join(tmpdir(), "map-summary-schema-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const old = join(temp, "release"); mkdirSync(old);
  const archive = execFileSync("git", ["archive", release, "server", "shared", "services", "utils", "constants.ts", "types.ts", "package.json", "test/ts-loader.mjs", "test/app-data-fixture.ts"], { maxBuffer: 32 * 1024 * 1024 });
  execFileSync("tar", ["-xf", "-", "-C", old], { input: archive });
  symlinkSync(resolve("node_modules"), join(old, "node_modules"), "dir");
  const source = JSON.parse(execFileSync(process.execPath,
    ["--experimental-transform-types", "--loader", "./test/ts-loader.mjs", "--input-type=module", "-e", `
      import { appFixture } from './test/app-data-fixture.ts';
      import { randomUUID } from 'node:crypto';
      const f = appFixture();
      const run = f.generation.accept(f.actor, f.room.id, {requestId:randomUUID(), expectedRoomRevision:f.room.revision, content:'original',recipient:{type:'all'},context:{mode:'none'}});
      await f.generation.execute(run.runId);
      const read = sql => f.app.db.prepare(sql).all();
      console.log(JSON.stringify({root:f.root,calls:read('SELECT * FROM app_provider_calls'),receipts:read('SELECT * FROM app_generation_receipts'),
        references:read("SELECT name,sql FROM sqlite_schema WHERE sql LIKE '%REFERENCES app_provider_calls%' AND name!='app_provider_calls' ORDER BY name"),
        triggers:read("SELECT name,sql FROM sqlite_schema WHERE type='trigger' ORDER BY name"),
        indexes:read("SELECT name,sql FROM sqlite_schema WHERE type='index' AND name NOT GLOB 'sqlite_*' ORDER BY name")}));
      await f.generation.shutdown(); f.app.close();
    `], { cwd: old, encoding: "utf8", env: { ...process.env, TMPDIR: temp, NODE_NO_WARNINGS: "1" } }));
  assert.equal(source.calls.length, 1);
  const rollbackRoot = join(temp, "rollback"); cpSync(source.root, rollbackRoot, { recursive: true });
  assert.throws(() => new AppDatabase({ root: rollbackRoot, hooks: { beforeCommit: phase => {
    if (phase === "app_008_rolling_summary") throw new Error("migration 8 rollback");
  } } }), /migration 8 rollback/);
  const untouched = new DatabaseSync(join(rollbackRoot, "app-data.sqlite"), { readOnly: true });
  try {
    assert.equal(identifyAppSchema(untouched), 7);
    assert.deepEqual(rows(untouched, "SELECT * FROM app_provider_calls"), source.calls);
    assert.deepEqual(rows(untouched, "SELECT * FROM app_generation_receipts"), source.receipts);
    assert.equal(untouched.prepare("SELECT 1 FROM sqlite_schema WHERE name='app_rolling_summaries'").get(), undefined);
  } finally { untouched.close(); }
  const app = new AppDatabase({ root: source.root });
  try {
    assert.equal(identifyAppSchema(app.db), 8);
    assert.deepEqual(rows(app.db, "SELECT * FROM app_provider_calls"), source.calls);
    assert.deepEqual(rows(app.db, "SELECT * FROM app_generation_receipts"), source.receipts);
    for (const row of [...source.references, ...source.triggers, ...source.indexes])
      assert.equal(app.db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(row.name)?.sql, row.sql, row.name);
    assert.equal(app.db.prepare("PRAGMA foreign_keys").get()!.foreign_keys, 1);
    assert.deepEqual(rows(app.db, "PRAGMA foreign_key_check"), []);
    const manifestJson = stable(fixtures().summary);
    const call = { ...source.calls[0], call_id: "summary-schema-call", ordinal: 2, purpose: "summary", state: "COMPLETED",
      manifest_json: manifestJson, manifest_digest: digest(manifestJson) };
    const insert = app.db.prepare(`INSERT INTO app_provider_calls(${Object.keys(call).join(",")}) VALUES(${Object.keys(call).map(() => "?").join(",")})`);
    insert.run(...Object.values(call) as any[]);
    app.db.prepare("INSERT INTO app_generation_receipts VALUES(?,?,?,?,NULL,NULL,'COMPLETED',1)")
      .run(call.workspace_id, call.room_id, call.run_id, call.call_id);
    assert.throws(() => insert.run(...Object.values({ ...call, call_id: "duplicate-summary", ordinal: 3 }) as any[]), /UNIQUE/);
    const laterRun = { ...rows(app.db, "SELECT * FROM app_generation_runs")[0], run_id: "later-summary-run" };
    app.db.prepare(`INSERT INTO app_generation_runs(${Object.keys(laterRun).join(",")}) VALUES(${Object.keys(laterRun).map(() => "?").join(",")})`)
      .run(...Object.values(laterRun) as any[]);
    assert.throws(() => insert.run(...Object.values({ ...call, run_id: laterRun.run_id, call_id: "duplicate-source-later-run", ordinal: 1 }) as any[]), /UNIQUE/);
    // An unknown transport outcome is still a previous paid attempt, never a new dispatch grant.
    app.db.prepare("UPDATE app_provider_calls SET state='OUTCOME_UNKNOWN' WHERE call_id=?").run(call.call_id);
    assert.throws(() => insert.run(...Object.values({ ...call, run_id: laterRun.run_id, call_id: "retry-unknown-source", ordinal: 1 }) as any[]), /UNIQUE/);
    assert.throws(() => app.db.prepare("UPDATE app_provider_calls SET purpose='unknown' WHERE call_id=?").run(call.call_id), /CHECK/);
    assert.throws(() => app.db.prepare("INSERT INTO app_generation_receipts VALUES(?,?,?,?,NULL,NULL,'COMPLETED',1)")
      .run(call.workspace_id, call.room_id, call.run_id, "missing-call"), /FOREIGN KEY/);
    assert.equal(identifyAppSchema(app.db), 8);
  } finally { app.close(); }
  const reopened = new AppDatabase({ root: source.root });
  try { assert.equal(reopened.db.prepare("SELECT count(*) n FROM app_migrations WHERE version=8").get()!.n, 1); }
  finally { reopened.close(); }
});

function fixtures() {
  const sources = [{ id: "source", revision: 1, revisionId: "revision", seq: 1, recordedAt: 1,
    segments: [{ id: "segment", digest: digest("original"), channel: "public_message" as const }] }];
  const generation = { sources, sourceDigest: digest(stable(sources)), settingsDigest: digest(stable({ policyVersion: SUMMARY_POLICY_VERSION,
      promptVersion: SUMMARY_PROMPT_VERSION, formatVersion: SUMMARY_FORMAT_VERSION,
      estimatorVersion: SUMMARY_ESTIMATOR_VERSION, maxOutputTokens: 128, provider: "synthetic", model: "synthetic" })),
    policyVersion: SUMMARY_POLICY_VERSION, promptVersion: SUMMARY_PROMPT_VERSION,
    formatVersion: SUMMARY_FORMAT_VERSION, estimatorVersion: SUMMARY_ESTIMATOR_VERSION };
  const base = { contract: "MAP-DATA-1:SERVER_CONVERSATION:1", roomId: "room", roomRevision: 1,
    personaId: "persona", personaRevision: 1, messages: [], attachments: [], purpose: "answer", audience: "room",
    provider: "synthetic", model: "synthetic", aclRevision: 1, estimatedInputTokens: 128, maxOutputTokens: 128 };
  const summary = { ...base, contract: SUMMARY_CONTRACT, purpose: "summary", summaryGeneration: generation,
    payloadDigest: digest("payload"), messages: sources.map(source => ({ id: source.id, revision: source.revision,
      revisionId: source.revisionId, segments: source.segments.map(({ id, digest }) => ({ id, digest })) })) };
  const consumer = { ...base, contract: SUMMARY_CONTEXT_CONTRACT, payloadDigest: digest("consumer"), summaries: [{
    summaryId: "summary", version: 1, digest: digest("body"), sourceDigest: generation.sourceDigest,
    producerCallId: "call", sources,
  }] };
  return { base, summary, consumer };
}

test("MEM-3B strict manifest reader distinguishes raw sources from full summary dependencies", () => {
  const { base, summary, consumer } = fixtures();
  for (const manifest of [base, summary, consumer]) assert.deepEqual(readContextManifest(manifest), manifest);
  for (const mutate of [
    (value: any) => { value.contract = "MAP-MEM-3:CONTEXT:unknown"; },
    (value: any) => { value.summaries[0].sourceDigest = digest("other"); },
    (value: any) => { value.summaries[0].sources[0].segments[0].channel = "private_state"; },
    (value: any) => { value.messages = summary.messages; },
    (value: any) => { value.summaries.push(value.summaries[0]); },
    (value: any) => { value.purpose = "memory"; },
    (value: any) => { value.summaries[0].sourceAliases = ["H99"]; },
  ]) {
    const invalid = structuredClone(consumer); mutate(invalid);
    assert.throws(() => readContextManifest(invalid), /CONTEXT_MANIFEST_INVALID/);
  }
  assert.throws(() => readContextManifest({ ...base, summaries: consumer.summaries }), /CONTEXT_MANIFEST_INVALID/);
  assert.throws(() => readContextManifest({ ...summary, maxOutputTokens: 1025 }), /CONTEXT_MANIFEST_INVALID/);
  assert.throws(() => readContextManifest({ ...summary, messages: [] }), /CONTEXT_MANIFEST_INVALID/);
  assert.throws(() => readContextManifest({ ...summary, maxOutputTokens: 129 }), /CONTEXT_MANIFEST_INVALID/);
  assert.throws(() => readContextManifest({ ...summary, provider: "different-provider" }), /CONTEXT_MANIFEST_INVALID/);
  assert.throws(() => readContextManifest({ ...summary, model: "different-model" }), /CONTEXT_MANIFEST_INVALID/);
  assert.throws(() => readContextManifest({ ...summary, thinkingBudget: 1 }), /CONTEXT_MANIFEST_INVALID/);
  const duplicateRaw = { ...consumer, messages: [
    { id: "raw", revision: 1, revisionId: "raw-revision", segments: [{ id: "raw-segment", digest: digest("raw") }] },
    { id: "raw", revision: 1, revisionId: "raw-revision", segments: [{ id: "raw-segment", digest: digest("raw") }] },
  ] };
  assert.throws(() => readContextManifest(duplicateRaw), /CONTEXT_MANIFEST_INVALID/);
  const reusedSegment = { ...consumer, messages: [
    { id: "raw", revision: 1, revisionId: "raw-revision", segments: summary.messages[0].segments },
  ] };
  assert.throws(() => readContextManifest(reusedSegment), /CONTEXT_MANIFEST_INVALID/);
  assert.throws(() => readContextManifest({ ...summary, summaryGeneration: { ...summary.summaryGeneration, settingsDigest: "invalid" } }), /CONTEXT_MANIFEST_INVALID/);
});
