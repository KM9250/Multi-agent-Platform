import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { appFixture } from "./app-data-fixture.ts";
import { AppDatabase } from "../server/app-data/db.ts";
import { AuthorizationPolicy } from "../server/auth/authorization.ts";
import { ConversationRepository } from "../server/app-data/repository.ts";
import { GenerationCoordinator } from "../server/generation/coordinator.ts";
import { FakeProvider } from "../server/generation/provider.ts";

async function killAt(root: string, boundary: string, runId: string) {
  const child = spawn(process.execPath, ["--experimental-transform-types", "--loader", "./test/ts-loader.mjs",
    "test/summary-crash-child.ts", root, boundary, runId], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "", errors = "";
  child.stderr.on("data", data => { errors += data; });
  const exit = once(child, "exit");
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Summary boundary timeout ${boundary}: ${errors}`)), 25000);
      child.stdout.on("data", data => {
        output += data;
        if (output.includes("BOUNDARY")) { clearTimeout(timer); resolve(); }
      });
      child.on("exit", code => { clearTimeout(timer); reject(new Error(`Summary child exited ${code}: ${errors}`)); });
      child.on("error", error => { clearTimeout(timer); reject(error); });
    });
    child.kill("SIGKILL");
    assert.equal((await exit)[1], "SIGKILL");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

for (const boundary of ["beforeIntentCommit", "afterIntentCommit", "providerSent", "afterProviderResponse", "beforeResultCommit", "afterResultCommit"]) {
  test(`MEM-3B actual SIGKILL ${boundary}: no summary redispatch or partial publication`, async t => {
    const f = appFixture();
    t.after(() => f.dispose());
    f.repository.updatePersona(f.actor, f.room.id, f.persona.id, {
      expectedRevision: 1, summaryMode: "auto", historyWindow: 100, pinFirstMessage: false,
    });
    for (let index = 0; index < 24; index++) f.repository.appendMessage(f.actor, f.room.id, {
      role: "user", content: `History ${index}: ${"Synthetic public history. ".repeat(48)}`,
    });
    const accepted = f.generation.accept(f.actor, f.room.id, {
      requestId: "summary-crash", expectedRoomRevision: f.room.revision,
      content: "Continue the conversation.", context: { mode: "none" }, recipient: { type: "all" },
    });
    f.app.close();
    await killAt(f.root, boundary, accepted.runId);
    const app = new AppDatabase({ root: f.root });
    const policy = new AuthorizationPolicy(app), repository = new ConversationRepository(app, policy), provider = new FakeProvider();
    const generation = new GenerationCoordinator(app, repository, policy, { provider, defaultModel: "synthetic" });
    t.after(async () => { await generation.shutdown(); app.close(); });
    const calls = app.db.prepare("SELECT * FROM app_provider_calls WHERE run_id=?").all(accepted.runId);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].purpose, "summary", "the stopped call must be summary, not answer");
    const file = join(f.root, "summary-dispatch-count");
    const sends = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
    assert.deepEqual(sends, ["beforeIntentCommit", "afterIntentCommit"].includes(boundary) ? [] : ["summary"]);
    const committed = boundary === "afterResultCommit";
    assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM app_generation_receipts WHERE run_id=?").get(accepted.runId)!.n, Number(committed));
    assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM app_rolling_summaries WHERE state='AVAILABLE'").get()!.n, Number(committed));
    if (committed) {
      assert.equal(app.db.prepare("SELECT message_id FROM app_generation_receipts WHERE run_id=?").get(accepted.runId)!.message_id, null);
      assert.equal(calls[0].usage_state, "COMPLETE");
    }
    assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE role='model'").get()!.n, 0);
    generation.recoverInterrupted();
    await generation.execute(accepted.runId);
    assert.equal(provider.calls.length, 0, "saved intents cannot recreate send authority");
    assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM app_provider_calls WHERE run_id=?").get(accepted.runId)!.n, 1);
    const recovered = app.db.prepare("SELECT state,usage_state FROM app_provider_calls WHERE run_id=?").get(accepted.runId)!;
    if (!["beforeIntentCommit", "afterResultCommit"].includes(boundary)) {
      assert.equal(recovered.state, "OUTCOME_UNKNOWN");
      assert.equal(recovered.usage_state, "UNKNOWN");
    }
    assert.deepEqual(app.db.prepare("PRAGMA foreign_key_check").all(), []);
  });
}
