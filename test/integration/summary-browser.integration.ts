/** MEM-3B uses real auth/HTTP/SQLite/Chromium and a synthetic, never paid Provider. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { AppDatabase } from "../../server/app-data/db.ts";
import { ConversationRepository } from "../../server/app-data/repository.ts";
import { AuthorizationPolicy } from "../../server/auth/authorization.ts";
import { SessionService } from "../../server/auth/sessions.ts";
import { AttachmentStore } from "../../server/attachments/store.ts";
import { GenerationCoordinator } from "../../server/generation/coordinator.ts";
import { FakeProvider } from "../../server/generation/provider.ts";
import { createAppHandler } from "../../server/http/server.ts";

delete process.env.GEMINI_API_KEY;
const root = mkdtempSync(join(tmpdir(), "map-summary-browser-"));
const app = new AppDatabase({ root }), policy = new AuthorizationPolicy(app), sessions = new SessionService(app);
const repository = new ConversationRepository(app, policy), attachments = new AttachmentStore(app, policy);
const provider = new FakeProvider(request => ({
  text: request.purpose === "summary" ? JSON.stringify({ items: [{ kind: "context", text: "Summary browser synthetic evidence <img src='https://example.invalid/leak'>", sourceAliases: ["H1"] }] })
    : request.structured ? JSON.stringify({ public_message: "Synthetic summary-backed answer" }) : "Synthetic summary-backed answer",
  finish: "STOP", usage: { completeness: "COMPLETE", inputTokens: 80, outputTokens: 40, totalTokens: 120, semantics: "synthetic-v1" },
}));
const generation = new GenerationCoordinator(app, repository, policy, { provider, defaultModel: "synthetic", attachmentStore: attachments });
const server = createServer();
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const errors: string[] = [], external: string[] = [];
try {
  const password = "summary browser synthetic password";
  const actor = await sessions.createAccount({ username: "summary-reader", password });
  const other = repository.createRoom(actor, { title: "Other summary room" });
  const room = repository.createRoom(actor, { title: "Summary browser fixture", summaryMode: "auto", contextMode: "none" });
  const persona = repository.createPersona(actor, room.id, { name: "Summary Persona", model: "synthetic", historyWindow: 50 });
  repository.appendMessage(actor, room.id, { role: "user", content: "Pinned introduction" });
  for (let index = 0; index < 24; index++) repository.appendMessage(actor, room.id, {
    role: "user", content: `Source ${index + 1}: ` + "Public historical evidence remains available. ".repeat(24),
  });
  const runIds: string[] = [];
  for (let index = 0; index < 2; index++) {
    const accepted = generation.accept(actor, room.id, { requestId: randomUUID(), expectedRoomRevision: room.revision,
      content: "Continue this conversation.", recipient: { type: "all" }, context: { mode: "none" } });
    await generation.execute(accepted.runId);
    const result = generation.get(actor, room.id, accepted.runId);
    assert.equal(result.status, "COMPLETED", result.errorCode);
    runIds.push(accepted.runId);
  }
  assert.equal(provider.calls.filter(call => call.purpose === "summary").length, 1);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  server.on("request", createAppHandler({ app, policy, sessions, repository, attachments, generation,
    origin, development: true, staticRoot: resolve("dist"), allowedModels: ["synthetic"] }));
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", args: ["--no-sandbox"] });
  const context = await browser.newContext();
  context.on("request", request => { if (!request.url().startsWith(origin) && !request.url().startsWith("data:") && !request.url().startsWith("blob:")) external.push(request.url()); });
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(origin);
  await page.getByLabel("Username", { exact: true }).fill("summary-reader");
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("heading", { level: 4, name: room.title, exact: true }).click();

  await page.getByRole("button", { name: "Room settings", exact: true }).click();
  assert.equal(await page.getByLabel("Room summary mode").inputValue(), "auto");
  await page.getByLabel("Room summary mode").selectOption("off");
  await page.getByRole("button", { name: "Save Changes", exact: true }).click();
  await page.getByLabel("Room summary mode").waitFor({ state: "detached" });
  assert.equal(repository.getRoom(actor, room.id).summaryMode, "off");
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await page.getByRole("button", { name: "Edit Agent", exact: true }).click();
  assert.equal(await page.getByLabel("Persona summary mode").inputValue(), "");
  await page.getByLabel("Persona summary mode").selectOption("auto");
  await page.getByRole("button", { name: "Save Changes", exact: true }).click();
  await page.getByLabel("Persona summary mode").waitFor({ state: "detached" });
  assert.equal(repository.getPersona(actor, room.id, persona.id).summaryMode, "auto");

  await page.locator("summary").filter({ hasText: "Generation, decisions and usage" }).click();
  const first = page.locator(`[data-run-id="${runIds[0]}"]`), reused = page.locator(`[data-run-id="${runIds[1]}"]`);
  await first.getByText("履歴要約: 新規生成", { exact: true }).waitFor();
  await reused.getByText(/^履歴要約: 再利用/).waitFor();
  assert.match(await reused.getByLabel("要約生成のUsage").innerText(), /COMPLETE/);
  assert.equal(await reused.locator("img").count(), 0);
  assert.equal((await reused.innerText()).includes("Summary browser synthetic evidence"), false, "summary body is absent from ordinary DTO/details");
  await reused.getByRole("button", { name: "要約の原文 1 を開く", exact: true }).click();
  await reused.getByLabel("要約に使用した原文").waitFor();
  assert.match(await reused.getByLabel("要約に使用した原文").innerText(), /Public historical evidence/);
  await page.reload();
  await page.getByRole("button", { name: "Logout", exact: true }).waitFor();
  assert.equal(await page.getByLabel("要約に使用した原文").count(), 0);
  await page.locator("summary").filter({ hasText: "Generation, decisions and usage" }).click();

  let release!: () => void, arrived!: () => void, finished!: () => void;
  const held = new Promise<void>(done => { release = done; });
  const intercepted = new Promise<void>(done => { arrived = done; });
  const completed = new Promise<void>(done => { finished = done; });
  await page.route("**/messages/*/revisions/*", async route => {
    const response = await route.fetch(); arrived(); await held;
    try { await route.fulfill({ response }); } catch { /* Scope change aborts the old read. */ }
    finished();
  }, { times: 1 });
  await reused.getByRole("button", { name: "要約の原文 1 を開く", exact: true }).click();
  await intercepted;
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  await page.getByRole("heading", { level: 4, name: other.title, exact: true }).click();
  release(); await completed;
  assert.equal(await page.getByLabel("要約に使用した原文").count(), 0);
  assert.equal(await page.getByLabel("履歴要約の利用状況").count(), 0);
  await page.getByRole("heading", { level: 4, name: room.title, exact: true }).click();
  await page.locator("summary").filter({ hasText: "Generation, decisions and usage" }).click();
  await reused.getByText(/^履歴要約: 再利用/).waitFor();
  await reused.getByRole("button", { name: "要約の原文 1 を開く", exact: true }).click();
  await reused.getByLabel("要約に使用した原文").waitFor();
  // A denied source refresh must clear every Room detail, including other open source panels.
  await page.route("**/messages/*/revisions/*", route => route.fulfill({
    status: 403, contentType: "application/json", body: JSON.stringify({ error: { code: "FORBIDDEN" } }),
  }), { times: 1 });
  await first.getByRole("button", { name: "要約の原文 1 を開く", exact: true }).click();
  await page.getByLabel("履歴要約の利用状況").first().waitFor({ state: "detached" });
  assert.equal(await page.getByLabel("要約に使用した原文").count(), 0);
  await page.getByRole("heading", { level: 4, name: room.title, exact: true }).click();
  await page.locator("summary").filter({ hasText: "Generation, decisions and usage" }).click();
  await reused.getByRole("button", { name: "要約の原文 1 を開く", exact: true }).click();
  await reused.getByLabel("要約に使用した原文").waitFor();
  await page.getByRole("button", { name: "Logout", exact: true }).click();
  await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
  assert.equal(await page.getByLabel("要約に使用した原文").count(), 0);
  assert.deepEqual(await page.evaluate(async () => ({ local: localStorage.length, session: sessionStorage.length,
    databases: await indexedDB.databases() })), { local: 0, session: 0, databases: [] });
  assert.deepEqual(errors, []); assert.deepEqual(external, []);
  console.log(JSON.stringify({ suite: "summary-browser", passed: true, syntheticProviderCalls: provider.calls.length, realProviderCalls: 0 }));
} finally {
  await browser?.close(); await generation.shutdown();
  await new Promise<void>(done => server.listening ? server.close(() => done()) : done());
  app.close(); rmSync(root, { recursive: true, force: true });
}
