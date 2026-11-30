/** Public-history generation/reuse/invalidation with synthetic usage and authenticated HTTP. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { summaryFixture, summaryResponse } from "../summary-fixture.ts";
import { FakeProvider } from "../../server/generation/provider.ts";
import { ContextCompiler } from "../../server/generation/context.ts";
import { DEFAULT_GENERATION_LIMITS } from "../../server/generation/types.ts";
import { SessionService } from "../../server/auth/sessions.ts";
import { createAppHandler } from "../../server/http/server.ts";
import { runBudgetStatus } from "../../server/generation/search-budget.ts";

const messages = Number(process.argv[2] ?? 30), messageLength = Number(process.argv[3] ?? 1050);
assert(Number.isSafeInteger(messages) && messages >= 25 && messages <= 30,
  "Use 25–30 initial messages so the second turn isolates reuse below the next-block threshold.");
assert(Number.isSafeInteger(messageLength) && messageLength >= 850 && messageLength <= 1100);
const f = summaryFixture({ messages, messageLength,
  provider: new FakeProvider(async request => { await yieldTurn(); return summaryResponse(request); }),
});
const server = createServer();
const statementTimes: number[] = [], transactionTimes: number[] = [];
function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (fraction: number) => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
  return { count: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1) };
}
// Instrument only this fixture instance. Native receivers and all original failures are retained.
const nativePrepare = f.app.db.prepare.bind(f.app.db);
(f.app.db as any).prepare = (sql: string) => {
  const prepareStarted = performance.now(), statement = nativePrepare(sql);
  statementTimes.push(performance.now() - prepareStarted);
  for (const method of ["all", "get", "run"] as const) {
    const original = statement[method].bind(statement);
    (statement as any)[method] = (...args: any[]) => {
      const started = performance.now();
      try { return original(...args); } finally { statementTimes.push(performance.now() - started); }
    };
  }
  return statement;
};
const nativeTransaction = f.app.transaction.bind(f.app);
(f.app as any).transaction = (fn: () => unknown, phase?: string) => {
  const started = performance.now();
  try { return nativeTransaction(fn, phase); } finally { transactionTimes.push(performance.now() - started); }
};
let running = false, reader: Promise<void> | undefined;
try {
  const sessions = new SessionService(f.app);
  const username = "summary-benchmark-reader", password = "synthetic summary benchmark password";
  await sessions.createAccount({ username, password, workspaceId: f.actor.workspaceId });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  server.on("request", createAppHandler({ app: f.app, sessions, policy: f.policy, repository: f.repository, origin, development: true } as any));
  const login = await fetch(origin + "/api/app/v1/session/login", {
    method: "POST", headers: { origin, "Content-Type": "application/json" }, body: JSON.stringify({ username, password }),
  });
  assert.equal(login.status, 200); await login.json();
  const headers = { origin, Cookie: login.headers.get("set-cookie")!.split(";")[0] };
  const endpoint = origin + `/api/app/v1/rooms/${f.room.id}/messages?limit=20`;
  const http: number[] = [], loop = monitorEventLoopDelay({ resolution: 10 });
  const phaseResults: any[] = [];
  const compiler = new ContextCompiler(f.app, f.repository, f.policy, { ...DEFAULT_GENERATION_LIMITS });
  async function phase(name: string) {
    const accepted = f.accept();
    const row = f.app.db.prepare("SELECT request_json FROM app_generation_runs WHERE run_id=?").get(accepted.runId)!;
    const binding = JSON.parse(String(row.request_json)).inputBinding;
    let uncompressedInputTokens: number | null = null;
    try {
      uncompressedInputTokens = (await compiler.compile(f.actor, f.room.id, f.persona.id, "answer", "synthetic", "synthetic", undefined, binding)).manifest.estimatedInputTokens;
    } catch (error) {
      assert.match(String(error), /CONTEXT_LIMIT/);
    }
    const before = f.provider.calls.length, started = performance.now();
    await f.generation.execute(accepted.runId);
    const elapsedMs = performance.now() - started;
    const receipt = f.generation.get(f.actor, f.room.id, accepted.runId);
    assert.equal(receipt.status, "COMPLETED", JSON.stringify(receipt));
    const calls = f.calls(accepted.runId), manifest = f.manifest(accepted.runId);
    const result = {
      phase: name, durationMs: elapsedMs, additionalProviderCalls: f.provider.calls.length - before,
      summaryCalls: calls.filter(call => call.purpose === "summary").length,
      inputTokens: { uncompressedEstimate: uncompressedInputTokens, compressedEstimate: manifest.estimatedInputTokens,
        estimatedReduction: uncompressedInputTokens === null ? null : uncompressedInputTokens - manifest.estimatedInputTokens },
      calls: calls.map(call => ({ purpose: call.purpose, state: call.state,
        reservedInputTokens: call.reserved_input_tokens, reservedOutputTokens: call.reserved_output_tokens,
        usage: call.usage_json === null ? null : JSON.parse(String(call.usage_json)),
        reservedCostMicros: call.reserved_cost_micros, syntheticActualCostMicros: call.actual_cost_micros })),
      budget: runBudgetStatus(f.app, accepted.runId), summaryDiagnostics: receipt.summaries,
    };
    phaseResults.push(result);
    return result;
  }
  // Exclude setup/KDF/seed insertion from the synchronous database timing sample.
  statementTimes.length = 0; transactionTimes.length = 0;
  loop.enable(); running = true;
  reader = (async () => {
    while (running) {
      const start = performance.now(), response = await fetch(endpoint, { headers });
      assert.equal(response.status, 200); await response.json(); http.push(performance.now() - start);
      await yieldTurn();
    }
  })();
  const generated = await phase("generate"); assert.equal(generated.summaryCalls, 1);
  const reused = await phase("reuse"); assert.equal(reused.summaryCalls, 0);
  const corrected = f.messages[2];
  const correctionStarted = performance.now();
  f.repository.correctMessage(f.actor, f.room.id, corrected.id, { expectedRevision: 1,
    content: "Corrected public historical project decision. " + "The corrected source remains authoritative. ".repeat(25),
  });
  const correctionMs = performance.now() - correctionStarted;
  const invalidated = await phase("invalidate-and-replan");
  running = false; await reader; loop.disable();
  assert(http.length > 0);
  process.stdout.write(JSON.stringify({
    kind: "MEM-3B synthetic summary generation/reuse/invalidation with authenticated loopback HTTP",
    node: process.version, platform: process.platform, seededMessages: messages, messageBodyCharacters: messageLength,
    phases: phaseResults, sourceCorrectionMs: correctionMs,
    sourceInvalidationAndNextRunMs: invalidated.durationMs,
    synchronousStatementCalls: distribution(statementTimes), synchronousTransactions: distribution(transactionTimes),
    httpReads: distribution(http), eventLoop: { p95Ms: loop.percentile(95) / 1e6, maxMs: loop.max / 1e6 },
    realExternalProviderCalls: 0, realProviderUsage: null, actualProviderBill: null,
    limitations: "One local synthetic sample; statement/transaction durations include instrumentation overhead. Usage and cost are deterministic synthetic counters and tariffs. No semantic-quality, actual-tokenizer, invoice, or target-device latency claim.",
  }, null, 2) + "\n");
} finally {
  running = false;
  await reader?.catch(() => {});
  if (server.listening) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  await f.close();
}
