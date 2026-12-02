import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { AppDatabase } from "../server/app-data/db.ts";
import { AuthorizationPolicy } from "../server/auth/authorization.ts";
import { checkValue, object } from "../server/app-data/validation.ts";
import { appFixture } from "./app-data-fixture.ts";
import { GenerationCoordinator } from "../server/generation/coordinator.ts";
import { runBudgetStatus } from "../server/generation/search-budget.ts";
import type { CoordinatorOptions } from "../server/generation/types.ts";
import { FakeProvider } from "../server/generation/provider.ts";

function fixture(t: any) {
  const root = mkdtempSync(join(tmpdir(), "map-redteam-"));
  chmodSync(root, 0o700);
  const app = new AppDatabase({ root });
  t.after(() => {
    app.close();
    rmSync(root, { recursive: true, force: true });
  });
  app.db.exec(
    "INSERT INTO workspaces VALUES('w',1),('other',1); INSERT INTO principals VALUES('a','w',1),('b','w',1),('c','other',1)",
  );
  return {
    app,
    policy: new AuthorizationPolicy(app),
    actor: { actorId: "a", workspaceId: "w" },
  };
}

test("RT-DATA-02/12: closed input rejects authority fields, prototypes and getters without evaluating them", () => {
  let invoked = 0;
  const getter = Object.defineProperty({}, "content", {
    enumerable: true,
    get() {
      invoked++;
      return "private";
    },
  });
  for (const value of [
    getter,
    Object.assign(Object.create({ isAdmin: true }), { content: "x" }),
    JSON.parse('{"__proto__":{"isAdmin":true}}'),
    { content: "x", role: "admin" },
    { content: "x", owner: "victim" },
    { content: "x", privateContext: "secret" },
  ]) {
    assert.throws(() => object(value, ["content"]));
  }
  assert.equal(invoked, 0);
  let deep: any = {};
  for (let i = 0; i < 40; i++) deep = { next: deep };
  assert.throws(() => checkValue(deep));
  assert.throws(() => checkValue({ n: Infinity }));
  assert.throws(() => checkValue({ call: () => true }));
});

test("RT-DATA-01/10/15: administration and known identifiers do not grant private content", (t) => {
  const { app, policy, actor } = fixture(t);
  for (const operation of [
    "READ_CONVERSATION",
    "EDIT_ROOM",
    "EDIT_PERSONA",
    "BACKUP_DATA",
    "RESTORE_BACKUP",
  ])
    policy.grant("a", "w", operation, { roomId: "r" });
  const segment = {
    workspaceId: "w",
    roomId: "r",
    ownerPersonaId: "p",
    channel: "private_state",
    visibility: "self_only",
  };
  assert.equal(policy.canReadSegment(actor, segment), false);
  assert.throws(() => policy.grant("a", "w", "READ_PRIVATE_SEGMENT"));
  policy.grant("a", "w", "READ_PRIVATE_SEGMENT", {
    roomId: "r",
    personaId: "p",
    visibility: "self_only",
  });
  assert.equal(policy.canReadSegment(actor, segment), true);
  for (const changed of [
    { roomId: "other" },
    { workspaceId: "other" },
    { ownerPersonaId: "other" },
    { visibility: "gm_only" },
    { visibility: "developer_only" },
  ])
    assert.equal(
      policy.canReadSegment(actor, { ...segment, ...changed }),
      false,
    );
  assert.equal(
    policy.canReadSegment({ actorId: "b", workspaceId: "w" }, segment),
    false,
  );
  const before = app.db
    .prepare("SELECT count(*) AS n FROM app_audit_events")
    .get()!.n;
  assert.throws(() => policy.assert(actor, "GENERATE", { roomId: "r" }));
  assert.throws(() =>
    policy.assert({ ...actor, workspaceId: "other" }, "READ_CONVERSATION", {
      roomId: "r",
    }),
  );
  assert.equal(
    app.db.prepare("SELECT count(*) AS n FROM app_audit_events").get()!.n,
    before,
  );
  policy.revoke("a", "w", "READ_PRIVATE_SEGMENT");
  assert.equal(policy.canReadSegment(actor, segment), false);
});

test("C1-07: caught nested failure poisons outer transaction; audit failure cannot commit business prefix", (t) => {
  const { app } = fixture(t);
  assert.throws(() =>
    app.transaction(() => {
      app.db
        .prepare("UPDATE workspaces SET acl_revision=9 WHERE workspace_id='w'")
        .run();
      try {
        app.transaction(() => {
          throw new Error("synthetic failure");
        });
      } catch {}
      app.audit("a", "w", "TEST", "target");
    }),
  );
  assert.equal(
    app.db
      .prepare("SELECT acl_revision FROM workspaces WHERE workspace_id='w'")
      .get()!.acl_revision,
    1,
  );
  assert.equal(
    app.db.prepare("SELECT count(*) AS n FROM app_audit_events").get()!.n,
    0,
  );
  app.db.exec(
    "CREATE TRIGGER reject_audit BEFORE INSERT ON app_audit_events BEGIN SELECT RAISE(ABORT,'synthetic audit failure'); END",
  );
  assert.throws(() =>
    app.transaction(() => {
      app.db
        .prepare("UPDATE workspaces SET acl_revision=10 WHERE workspace_id='w'")
        .run();
      app.audit("a", "w", "TEST", "target");
    }),
  );
  assert.equal(
    app.db
      .prepare("SELECT acl_revision FROM workspaces WHERE workspace_id='w'")
      .get()!.acl_revision,
    1,
  );
});

test("C1-08: wrong database is refused without changing bytes or adding application tables", (t) => {
  const root = mkdtempSync(join(tmpdir(), "map-wrong-db-"));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "app-data.sqlite");
  const original = new DatabaseSync(path);
  original.exec(
    "CREATE TABLE coordination_migrations(version INTEGER PRIMARY KEY); INSERT INTO coordination_migrations VALUES(11)",
  );
  original.close();
  const before = readFileSync(path);
  assert.throws(() => new AppDatabase({ root }), /WRONG_DATABASE/);
  assert.deepEqual(readFileSync(path), before);
  const probe = new DatabaseSync(path, { readOnly: true });
  assert.equal(
    probe
      .prepare(
        "SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'app_%'",
      )
      .get()!.n,
    0,
  );
  probe.close();
});

test("C1-07: actual SQLite BUSY and FULL preserve messages, revisions, room sequence and audit", (t) => {
  const f = appFixture();
  t.after(() => f.dispose());
  const snapshot = () => ({
    counts: [
      "messages",
      "message_revisions",
      "message_segments",
      "app_audit_events",
    ].map(
      (table) =>
        f.app.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n,
    ),
    sequence: f.app.db
      .prepare("SELECT next_seq FROM rooms WHERE workspace_id=? AND room_id=?")
      .get(f.actor.workspaceId, f.room.id)!.next_seq,
  });
  const before = snapshot(),
    other = new DatabaseSync(f.app.path);
  t.after(() => other.close());
  f.app.db.exec("PRAGMA busy_timeout=20");
  other.exec("BEGIN IMMEDIATE");
  assert.throws(
    () =>
      f.repository.appendMessage(f.actor, f.room.id, {
        role: "user",
        content: "Busy must not save",
      }),
    /locked|busy/i,
  );
  other.exec("ROLLBACK");
  assert.deepEqual(snapshot(), before);
  const pages = Number(f.app.db.prepare("PRAGMA page_count").get()!.page_count);
  f.app.db.exec(`PRAGMA max_page_count=${pages}`);
  assert.throws(
    () =>
      f.repository.appendMessage(f.actor, f.room.id, {
        role: "user",
        content: "x".repeat(32768),
      }),
    /full/i,
  );
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(f.app.db.prepare("PRAGMA foreign_key_check").all(), []);
  f.app.db.exec("PRAGMA max_page_count=2147483646");
  assert.equal(
    f.repository.appendMessage(f.actor, f.room.id, {
      role: "user",
      content: "Recovered after capacity restored",
    }).content,
    "Recovered after capacity restored",
  );
});

const deadlineMs = 80;

function deadlineRun(t: TestContext, provider: FakeProvider, hooks?: CoordinatorOptions["hooks"]) {
  const acceptedAt = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: acceptedAt });
  const f = appFixture();
  t.after(() => f.dispose());
  const reader = { ...f.actor, actorId: "unprivileged" };
  f.app.db.prepare("INSERT INTO principals(actor_id,workspace_id,active) VALUES(?,?,1)").run(reader.actorId, reader.workspaceId);
  const generation = new GenerationCoordinator(f.app, f.repository, f.policy, {
    provider, hooks, defaultModel: "synthetic", limits: { deadlineMs },
    now: Date.now, monotonic: () => Date.now() - acceptedAt,
  });
  const { runId } = generation.accept(f.actor, f.room.id, {
    requestId: "blocked-deadline",
    expectedRoomRevision: 1,
    content: "synthetic deadline input",
    recipient: { type: "all" },
  });

  // Keep diagnostics and replay comparisons free of message and request bodies.
  const snapshot = () => {
    const result = generation.get(f.actor, f.room.id, runId);
    return {
      run: f.app.db.prepare(`SELECT accepted_at, dispatch_before, deadline_at, completed_at, cancelled_at
        FROM app_generation_runs WHERE run_id=?`).get(runId)!,
      status: result.status, error: result.errorCode, published: result.results.length,
      roles: f.repository.listMessages(f.actor, f.room.id).messages.map(m => m.role),
      entries: provider.calls.length,
      calls: f.app.db.prepare(`SELECT call_id, state, reserved_at, dispatched_at, completed_at,
        reason, reserved_input_tokens, reserved_output_tokens, actual_cost_micros
        FROM app_provider_calls WHERE run_id=? ORDER BY ordinal`).all(runId),
      usage: result.usage.map((u: any) => ({
        completeness: u.completeness, input: u.usage?.inputTokens, output: u.usage?.outputTokens,
        total: u.usage?.totalTokens,
      })),
      receipts: f.app.db.prepare(`SELECT call_id, status, message_id, revision
        FROM app_generation_receipts WHERE run_id=?`).all(runId),
      budget: runBudgetStatus(f.app, runId),
    };
  };
  async function execute() {
    await generation.execute(runId);
    const first = snapshot();
    t.diagnostic(JSON.stringify(first));
    assert.equal(first.run.accepted_at, acceptedAt);
    assert.equal(first.run.deadline_at, acceptedAt + deadlineMs);
    assert.equal(first.run.completed_at, Date.now());
    assert.ok(Number(first.run.completed_at) > Number(first.run.deadline_at));
    assert.equal(first.run.cancelled_at, null);
    assert.equal(first.status, "FAILED");
    assert.equal(first.error, "DEADLINE_EXCEEDED");
    assert.equal(first.published, 0);
    assert.deepEqual(first.roles, ["user"]);
    assert.throws(() => generation.get(reader, f.room.id, runId), { code: "FORBIDDEN" });

    // Deliver any pending timer after the stall, then try executing the same run again.
    t.mock.timers.tick(0);
    await generation.execute(runId);
    assert.deepEqual(snapshot(), first);
    return first;
  }
  return { acceptedAt, execute };
}

test("G1-08: expiry before dispatch retains the reservation without sending", async t => {
  let beforeIntent: number | undefined;
  const run = deadlineRun(t, new FakeProvider(), {
    beforeIntentCommit() {
      beforeIntent = Date.now();
      t.mock.timers.setTime(beforeIntent + deadlineMs + 1);
    },
  });
  const result = await run.execute();
  assert.equal(beforeIntent, run.acceptedAt);
  assert.equal(result.entries, 0);
  assert.equal(result.calls.length, 1);
  const [call] = result.calls;
  assert.equal(call.state, "RESERVED");
  assert.equal(call.reserved_at, beforeIntent);
  assert.equal(call.dispatched_at, null);
  assert.equal(call.completed_at, null);
  assert.equal(call.actual_cost_micros, null);
  assert.deepEqual(result.usage, [{ completeness: "UNKNOWN", input: undefined, output: undefined, total: undefined }]);
  assert.deepEqual(result.receipts, []);
  assert.ok(Number(call.reserved_input_tokens) > 0 && Number(call.reserved_output_tokens) > 0);
  assert.deepEqual(result.budget, { calls: 1, providerCalls: 1, searchCalls: 0, answerHolds: 0,
    tokens: Number(call.reserved_input_tokens) + Number(call.reserved_output_tokens), costMicros: 0 });
});

test("G1-08: a synchronous stall after Provider entry discards the late response and retains usage", async t => {
  let enteredAt: number | undefined, returnedAt: number | undefined, abortedAtReturn: boolean | undefined;
  const provider = new FakeProvider(request => {
    enteredAt = Date.now();
    const start = performance.now();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
    const blockedMs = Math.floor(performance.now() - start);
    // Account for the actual synchronous stall without delivering the queued abort callback.
    t.mock.timers.setTime(enteredAt + blockedMs);
    returnedAt = Date.now();
    abortedAtReturn = request.signal.aborted;
    return {
      text: "Expired body must not become a message", finish: "STOP",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15,
        completeness: "COMPLETE", semantics: "synthetic-v1" },
    };
  });
  const run = deadlineRun(t, provider);
  const result = await run.execute();
  t.diagnostic(JSON.stringify({ enteredAt, returnedAt, abortedAtReturn }));
  assert.equal(enteredAt, run.acceptedAt);
  assert.ok(returnedAt! - enteredAt! > deadlineMs);
  assert.equal(abortedAtReturn, false);
  assert.equal(result.entries, 1);
  assert.equal(result.calls.length, 1);
  const [call] = result.calls;
  assert.equal(call.state, "DISCARDED");
  assert.equal(call.reason, "DEADLINE_EXCEEDED");
  assert.equal(call.reserved_at, enteredAt);
  assert.equal(call.dispatched_at, enteredAt);
  assert.equal(call.completed_at, returnedAt);
  assert.ok(Number(call.reserved_input_tokens) > 0 && Number(call.reserved_output_tokens) > 0);
  assert.equal(call.actual_cost_micros, 0);
  assert.deepEqual(result.usage, [{ completeness: "COMPLETE", input: 10, output: 5, total: 15 }]);
  assert.deepEqual(result.receipts.map(r => ({ ...r })), [
    { call_id: call.call_id, status: "DEADLINE_EXCEEDED", message_id: null, revision: null },
  ]);
  assert.deepEqual(result.budget, { calls: 1, providerCalls: 1, searchCalls: 0, answerHolds: 0, tokens: 15, costMicros: 0 });
});
