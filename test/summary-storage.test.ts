import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { summaryFixture } from "./summary-fixture.ts";

test("MEM-3B actual DB BUSY before summary reservation never dispatches or changes originals", async t => {
  let lock: DatabaseSync | undefined;
  let armed = false;
  const f = summaryFixture({ hooks: { afterContext() {
    if (armed) { armed = false; lock!.exec("BEGIN IMMEDIATE"); }
  } } });
  t.after(() => f.close());
  lock = new DatabaseSync(f.app.path);
  t.after(() => lock!.close());
  const accepted = f.accept();
  f.app.db.exec("PRAGMA busy_timeout=10");
  const before = f.app.db.prepare("SELECT * FROM message_revisions ORDER BY rowid").all();
  armed = true;
  let failure: unknown;
  try { await f.generation.execute(accepted.runId); } catch (error) { failure = error; }
  finally { if (lock.isTransaction) lock.exec("ROLLBACK"); }
  assert.match(String(failure), /locked|busy/i);
  assert.equal(f.provider.calls.length, 0);
  assert.equal(f.app.db.prepare("SELECT COUNT(*) n FROM app_provider_calls WHERE purpose='summary'").get()!.n, 0);
  assert.deepEqual(f.app.db.prepare("SELECT * FROM message_revisions ORDER BY rowid").all(), before);
  f.generation.recoverInterrupted();
  await f.generation.execute(accepted.runId);
  assert.equal(f.provider.calls.length, 0);
  assert.deepEqual(f.app.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("MEM-3B actual DB FULL after response keeps summary atomic and never resends unknown usage", async t => {
  let constrain = () => {};
  const f = summaryFixture({ messages: 0, hooks: { afterProviderResponse() { constrain(); } } });
  t.after(() => f.close());
  // Multiple public segments require overflow pages for the persisted SourceRefs;
  // this makes the result transaction itself exceed the real SQLite page limit.
  for (let index = 0; index < 32; index++) f.repository.appendMessage(f.actor, f.room.id, {
    role: "user", segments: Array.from({ length: 4 }, (_, segment) => ({
      channel: "public_message" as const, visibility: "public" as const,
      content: `Public ${index}/${segment}: ${"Synthetic evidence. ".repeat(14)}`,
    })),
  });
  const accepted = f.accept();
  const before = f.app.db.prepare("SELECT * FROM message_revisions ORDER BY rowid").all();
  constrain = () => {
    constrain = () => {};
    f.app.db.exec("VACUUM");
    assert.equal(f.app.db.prepare("PRAGMA freelist_count").get()!.freelist_count, 0);
    const pages = Number(f.app.db.prepare("PRAGMA page_count").get()!.page_count);
    f.app.db.exec(`PRAGMA max_page_count=${pages}`);
  };
  try { await f.generation.execute(accepted.runId); } catch (error) { assert.match(String(error), /full/i); }
  finally { f.app.db.exec("PRAGMA max_page_count=2147483646"); }
  assert.deepEqual(f.provider.calls.map(call => call.purpose), ["summary"]);
  assert.equal(f.app.db.prepare("SELECT COUNT(*) n FROM app_rolling_summaries").get()!.n, 0);
  assert.equal(f.app.db.prepare("SELECT COUNT(*) n FROM app_generation_receipts").get()!.n, 0);
  const call = f.app.db.prepare("SELECT * FROM app_provider_calls WHERE run_id=?").get(accepted.runId)!;
  // A completely full DB can also prevent the diagnostic state update. The
  // durable intent remains conservative until startup recovery has free space.
  assert(["DISPATCH_INTENT", "OUTCOME_UNKNOWN"].includes(String(call.state)));
  assert.equal(call.usage_state, "UNKNOWN");
  assert.equal(call.actual_cost_micros, null);
  assert(Number(call.reserved_cost_micros) > 0);
  assert.deepEqual(f.app.db.prepare("SELECT * FROM message_revisions ORDER BY rowid").all(), before);
  f.generation.recoverInterrupted();
  assert.equal(f.app.db.prepare("SELECT state FROM app_provider_calls WHERE run_id=?").get(accepted.runId)!.state, "OUTCOME_UNKNOWN");
  await f.generation.execute(accepted.runId);
  assert.equal(f.provider.calls.length, 1);
  assert.deepEqual(f.app.db.prepare("PRAGMA foreign_key_check").all(), []);
});
