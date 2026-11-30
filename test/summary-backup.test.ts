import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { summaryFixture, summaryResponse } from "./summary-fixture.ts";
import { FakeProvider } from "../server/generation/provider.ts";
import { AppDatabase, identifyAppSchema } from "../server/app-data/db.ts";
import { BackupService, restoreBackup, resumeRestore } from "../server/operations/backup.ts";
import { SessionService } from "../server/auth/sessions.ts";

function temporary(t: any) {
  const root = mkdtempSync(join(tmpdir(), "map-summary-backup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const rows = (app: AppDatabase, sql: string) => JSON.parse(JSON.stringify(app.db.prepare(sql).all()));

test("MEM-3B rejected Summary suppression requires its original null-message Receipt", async t => {
  const provider = new FakeProvider(request => ({ ...summaryResponse(request),
    ...(request.purpose === "summary" ? { text: '{"items":[{"kind":"context","text":"invalid source","sourceAliases":["H999"]}]}' } : {}),
  }));
  const f = summaryFixture({ messages: 25, provider }), temp = temporary(t);
  t.after(() => f.close());
  const result = await f.execute();
  assert.equal(result.receipt.status, "COMPLETED");
  assert.equal(f.app.db.prepare("SELECT state FROM app_rolling_summaries").get()!.state, "REJECTED");
  await new BackupService(f.app).backup(join(temp, "rejected-valid"));
  f.app.db.prepare(`DELETE FROM app_generation_receipts WHERE call_id IN
    (SELECT producer_call_id FROM app_rolling_summaries)`).run();
  await assert.rejects(new BackupService(f.app).backup(join(temp, "rejected-missing-receipt")), /BACKUP_SUMMARY_INVALID/);
});

test("MEM-3B backup retains Summary use evidence for a consumer with unknown transport outcome", async t => {
  const provider = new FakeProvider(request => {
    if (request.purpose !== "summary") throw Error("synthetic transport outcome unknown");
    return summaryResponse(request);
  });
  const f = summaryFixture({ messages: 25, provider }), temp = temporary(t);
  t.after(() => f.close());
  const result = await f.execute();
  assert.equal(result.receipt.status, "NEEDS_REVIEW");
  const uses = rows(f.app, "SELECT * FROM app_rolling_summary_uses ORDER BY call_id");
  assert.equal(uses.length, 1);
  const backup = join(temp, "backup"), restored = join(temp, "restored");
  await new BackupService(f.app).backup(backup);
  await restoreBackup(backup, restored);
  const app = new AppDatabase({ root: restored });
  try {
    assert.deepEqual(rows(app, "SELECT * FROM app_rolling_summary_uses ORDER BY call_id"), uses);
    assert.equal(app.db.prepare("SELECT state FROM app_provider_calls WHERE purpose='answer'").get()!.state, "OUTCOME_UNKNOWN");
    assert.equal(provider.calls.length, 2);
  } finally { app.close(); }
});

test("MEM-3B backup preserves used and invalidated summaries and durable proof work without replay", async t => {
  const f = summaryFixture({ messages: 25 }), temp = temporary(t);
  t.after(() => f.close());
  f.app.db.prepare("INSERT INTO auth_accounts VALUES(?,'summary-backup-host','synthetic',1,1)").run(f.actor.actorId);
  const generated = await f.execute();
  assert.equal(generated.receipt.status, "COMPLETED", generated.receipt.errorCode);
  assert.ok(generated.manifest.summaries?.length);
  const reused = await f.execute();
  assert.equal(reused.receipt.status, "COMPLETED", reused.receipt.errorCode);
  assert.equal(f.provider.calls.filter(c => c.purpose === "summary").length, 1);
  f.app.db.prepare("UPDATE app_rolling_summaries SET state='INVALIDATED',reason='SOURCE_CHANGED'").run();
  const before = Object.fromEntries(["app_rolling_summaries", "app_rolling_summary_sources", "app_rolling_summary_uses",
    "app_summary_plans", "app_summary_lineage_work", "app_summary_lineage_items", "app_provider_calls", "app_generation_receipts"]
    .map(table => [table, rows(f.app, `SELECT * FROM ${table} ORDER BY rowid`)]));
  const backup = join(temp, "backup"), restored = join(temp, "restored");
  const manifest = await new BackupService(f.app).backup(backup);
  assert.equal(manifest.appSchema, 8);
  await restoreBackup(backup, restored);
  const app = new AppDatabase({ root: restored });
  try {
    for (const [table, expected] of Object.entries(before)) assert.deepEqual(rows(app, `SELECT * FROM ${table} ORDER BY rowid`), expected, table);
    const report = JSON.parse(readFileSync(join(restored, "restore-report.json"), "utf8"));
    assert.equal(report.schema, "MAP-MEM-3:RESTORE:8");
    assert.equal(report.summaryGenerationPaused, true);
    assert.match(report.summaryControlDigest, /^[a-f0-9]{64}$/);
    await new SessionService(app).resetPassword(f.actor.actorId, "synthetic-summary-restored-password");
    await resumeRestore(restored);
    assert.equal(app.db.prepare("SELECT state FROM app_rolling_summaries").get()!.state, "INVALIDATED");
    assert.equal(f.provider.calls.length, 3, "restore/resume performs no Provider calls");
  } finally { app.close(); }
});

test("MEM-3B backup rejects missing dependency/use records and resume detects altered summary proof state", async t => {
  const f = summaryFixture({ messages: 25 }), temp = temporary(t);
  t.after(() => f.close());
  f.app.db.prepare("INSERT INTO auth_accounts VALUES(?,'summary-tamper-host','synthetic',1,1)").run(f.actor.actorId);
  const result = await f.execute();
  assert.equal(result.receipt.status, "COMPLETED", result.receipt.errorCode);
  const backup = join(temp, "valid"), restored = join(temp, "restored");
  await new BackupService(f.app).backup(backup);
  await restoreBackup(backup, restored);
  const app = new AppDatabase({ root: restored });
  try {
    await new SessionService(app).resetPassword(f.actor.actorId, "synthetic-summary-proof-password");
    app.db.prepare("UPDATE app_summary_lineage_work SET reason='changed-after-restore'").run();
    assert.ok(app.db.prepare("SELECT 1 FROM app_summary_lineage_work").get());
    await assert.rejects(resumeRestore(restored), /RESTORE_REFERENCE_MISMATCH/);
  } finally { app.close(); }
  f.app.db.prepare("DELETE FROM app_rolling_summary_uses").run();
  await assert.rejects(new BackupService(f.app).backup(join(temp, "missing-use")), /BACKUP_SUMMARY_INVALID/);
  const ref = result.manifest.summaries[0];
  f.app.db.prepare(`INSERT INTO app_rolling_summary_uses VALUES(?,?,?,?,?,?,?,?)`).run(f.actor.workspaceId, f.room.id,
    result.calls.find(c => c.purpose === "answer")!.call_id, ref.summaryId, ref.version, ref.digest, ref.sourceDigest, Date.now());
  f.app.db.prepare("DELETE FROM app_rolling_summary_sources WHERE ordinal=0").run();
  await assert.rejects(new BackupService(f.app).backup(join(temp, "missing-source")), /BACKUP_SUMMARY_INVALID/);
});

test("MEM-3B reads released Schema 7 backup and paused RESTORE:7 report without rewriting their evidence", async t => {
  const temp = temporary(t), old = join(temp, "release");
  mkdirSync(old);
  const archive = execFileSync("git", ["archive", "f39086e2e4b189e3a503e886c51f526c76d61c1c", "server", "shared", "services", "utils",
    "constants.ts", "types.ts", "package.json", "test/ts-loader.mjs", "test/app-data-fixture.ts"], { maxBuffer: 32 * 1024 * 1024 });
  execFileSync("tar", ["-xf", "-", "-C", old], { input: archive });
  symlinkSync(resolve("node_modules"), join(old, "node_modules"), "dir");
  const backup = join(temp, "old-backup"), paused = join(temp, "old-paused");
  const fixture = JSON.parse(execFileSync(process.execPath, ["--experimental-transform-types", "--loader", "./test/ts-loader.mjs", "--input-type=module", "-e", `
    import {randomUUID} from 'node:crypto';
    import {appFixture} from './test/app-data-fixture.ts';
    import {BackupService,restoreBackup} from './server/operations/backup.ts';
    const f=appFixture();
    try {
      f.app.db.prepare("INSERT INTO auth_accounts VALUES(?,'old-summary-host','synthetic',1,1)").run(f.actor.actorId);
      const run=f.generation.accept(f.actor,f.room.id,{requestId:randomUUID(),expectedRoomRevision:f.room.revision,content:'Old evidence',recipient:{type:'all'},context:{mode:'none'}});
      await f.generation.execute(run.runId);
      const calls=f.app.db.prepare('SELECT * FROM app_provider_calls ORDER BY call_id').all();
      const manifest=await new BackupService(f.app).backup(process.argv[1]);
      await restoreBackup(process.argv[1],process.argv[2]);
      console.log(JSON.stringify({actorId:f.actor.actorId,calls,schema:manifest.appSchema}));
    } finally {await f.generation.shutdown();f.dispose();}
  `, backup, paused], { cwd: old, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } }));
  assert.equal(fixture.schema, 7);
  const backupBytes = readFileSync(join(backup, "app-data.sqlite"));
  const oldReport = readFileSync(join(paused, "restore-report.json"), "utf8");
  assert.equal(JSON.parse(oldReport).schema, "MAP-MEM-3:RESTORE:7");
  for (const root of [paused, join(temp, "new-restored")]) {
    if (root !== paused) await restoreBackup(backup, root);
    const app = new AppDatabase({ root });
    try {
      assert.equal(identifyAppSchema(app.db), 8);
      assert.deepEqual(rows(app, "SELECT * FROM app_provider_calls ORDER BY call_id"), fixture.calls);
      assert.equal(app.db.prepare("SELECT count(*) n FROM app_rolling_summaries").get()!.n, 0);
      await new SessionService(app).resetPassword(fixture.actorId, "synthetic-old-summary-reset-password");
      await resumeRestore(root);
    } finally { app.close(); }
  }
  assert.equal(readFileSync(join(paused, "restore-report.json"), "utf8"), oldReport);
  assert.deepEqual(readFileSync(join(backup, "app-data.sqlite")), backupBytes);
});
