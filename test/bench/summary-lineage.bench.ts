/** Synthetic mixed SUMMARY/CALL/NOTE provenance; authenticated HTTP shares the event loop. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { lineageFixture } from "../memory-lineage-fixture.ts";
import { permissions, share, answerUsing } from "../memory-context-fixture.ts";
import { answerUsingSummary, summarySources } from "../summary-lineage-fixture.ts";
import { advanceLineage } from "../../server/memory/lineage.ts";
import { verifySummaryAncestors } from "../../server/memory/summary-lineage.ts";
import { SessionService } from "../../server/auth/sessions.ts";
import { createAppHandler } from "../../server/http/server.ts";
import { shutdownIndexWorkers } from "../../server/search/index.ts";

const depth = Number(process.argv[2] ?? 40), notes = Number(process.argv[3] ?? 3);
assert(Number.isSafeInteger(depth) && depth >= 12 && depth <= 120);
assert(Number.isSafeInteger(notes) && notes >= 1 && notes <= 6);
const f = lineageFixture(), server = createServer();
let running = false, reader: Promise<void> | undefined;
function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0;
  return { count: values.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1) };
}
try {
  permissions(f);
  const original = f.original(); let id = original;
  for (let n = 0; n < depth; n++) id = (await answerUsingSummary(f, [id])).answerMessageId;
  for (let n = 0; n < notes; n++) {
    const candidate = await f.memory(); share(f, candidate.candidate.id);
    const call = await answerUsing(f, candidate.noteId);
    const row = f.app.db.prepare("SELECT message_id FROM app_generation_receipts WHERE call_id=?").get(call)!;
    id = (await answerUsingSummary(f, [String(row.message_id)])).answerMessageId;
  }
  const target = await f.memory(), sources = summarySources(f, [id]);
  const sessions = new SessionService(f.app);
  const username = "summary-lineage-reader", password = "synthetic summary lineage password";
  await sessions.createAccount({ username, password, workspaceId: f.actor.workspaceId });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  server.on("request", createAppHandler({ app: f.app, sessions, policy: f.policy, repository: f.repository,
    attachments: f.attachmentStore, origin, development: true }));
  const login = await fetch(origin + "/api/app/v1/session/login", { method: "POST", headers: { origin, "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) });
  assert.equal(login.status, 200); await login.json();
  const headers = { origin, Cookie: login.headers.get("set-cookie")!.split(";")[0] };
  const endpoint = origin + `/api/app/v1/rooms/${f.room.id}/messages?limit=20`;
  const http: number[] = [], slices: number[] = [], increments: number[] = [], transactions: number[] = [];
  const nativeTransaction = f.app.transaction.bind(f.app);
  (f.app as any).transaction = (fn: () => unknown, phase?: string) => {
    const started = performance.now();
    try { return nativeTransaction(fn, phase); } finally { transactions.push(performance.now() - started); }
  };
  const loop = monitorEventLoopDelay({ resolution: 10 }); loop.enable(); running = true;
  reader = (async () => {
    while (running) {
      const started = performance.now(), response = await fetch(endpoint, { headers });
      assert.equal(response.status, 200); await response.json(); http.push(performance.now() - started); await yieldTurn();
    }
  })();
  const work = f.app.db.prepare("SELECT calls_done,notes_done,status FROM memory_lineage_work WHERE candidate_id=?");
  let before = Number(work.get(target.candidate.id)!.calls_done);
  const started = performance.now();
  while (true) {
    const tick = performance.now();
    if (!advanceLineage(f.app)) break;
    slices.push(performance.now() - tick);
    const now = Number(work.get(target.candidate.id)!.calls_done); increments.push(now - before); before = now;
    await yieldTurn();
  }
  const memoryDurationMs = performance.now() - started;
  const memoryFinal = work.get(target.candidate.id)!;
  assert.equal(memoryFinal.status, "DONE"); assert(increments.every(value => value >= 0 && value <= 4));
  const summaryStart = performance.now(); const fence = await verifySummaryAncestors(f.app, f.actor, f.room.id, sources);
  const summaryValidationMs = performance.now() - summaryStart;
  const fenceStarted = performance.now(); fence.assertCurrent();
  const synchronousLiveFileFenceMs = performance.now() - fenceStarted;
  const summaryFinal = f.app.db.prepare("SELECT status,last_step FROM app_summary_lineage_work ORDER BY rowid DESC LIMIT 1").get()!;
  assert.equal(summaryFinal.status, "DONE");
  f.correct(original);
  const invalidationStart = performance.now();
  await assert.rejects(verifySummaryAncestors(f.app, f.actor, f.room.id, sources), /SOURCE_CHANGED/);
  const invalidationMs = performance.now() - invalidationStart;
  running = false; await reader; loop.disable();
  assert(http.length > 0);
  process.stdout.write(JSON.stringify({
    kind: "MEM-3B synthetic mixed SUMMARY/CALL/NOTE frontier with authenticated loopback HTTP",
    node: process.version, summaryDepth: depth, noteDepth: notes, realExternalProviderCalls: 0,
    memoryDurationMs, memoryFinal, memoryWriterSlices: distribution(slices), maxCallsPerSlice: Math.max(...increments),
    summaryValidationMs, summaryFinal, synchronousLiveFileFenceMs, ancestorNoteFiles: fence.noteFileCount,
    invalidationMs, synchronousTransactions: distribution(transactions),
    httpReads: distribution(http), eventLoop: { p95Ms: loop.percentile(95) / 1e6, maxMs: loop.max / 1e6 },
    limitations: "Summary receipts are constructed by an explicit synthetic lineage fixture; ordinary generation is measured separately. Final synchronous file-identity validation is linear in unique ancestor Note files, not constant IO. One local sample, not real provider quality, billing, or target-device performance.",
  }, null, 2) + "\n");
} finally {
  running = false; await reader?.catch(() => {});
  if (server.listening) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  await shutdownIndexWorkers(f.app); f.close();
}
