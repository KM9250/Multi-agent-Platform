import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { appFixture } from "./app-data-fixture.ts";
import { c01Query, c01Sources } from "./search-short-query-fixture.ts";
import { SearchSources } from "../server/search/sources.ts";
import { createAiSearchBinding } from "../server/search/ai-binding.ts";
import { reserveAnswerHold, releaseAnswerHolds } from "../server/generation/search-budget.ts";
import { searchAiContext } from "../server/search/service.ts";
import { searchInput } from "../server/search/input.ts";
import { acquireActiveIndex, requestIndexUpdate, shutdownIndexWorkers } from "../server/search/index.ts";
import { SQLiteSearchBackend } from "../server/search/backend.ts";
import { ReferenceSearchBackend } from "../server/search/backend-reference.ts";
import type { ArchiveRef, SearchSource } from "../shared/search-sources.ts";

function allArchive(reader: SearchSources) {
  const out: SearchSource[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = reader.archivePage(cursor); out.push(...page.upserts); cursor = page.cursor;
    if (!page.hasMore) return out;
  }
}
function activate(f: ReturnType<typeof appFixture>, query: string) {
  const run = f.generation.accept(f.actor, f.room.id, { requestId: randomUUID(),
    expectedRoomRevision: f.repository.getRoom(f.actor, f.room.id).revision, content: query,
    recipient: { type: "agent", agentIds: [f.persona.id] } });
  f.app.db.prepare("UPDATE app_generation_runs SET state='RUNNING' WHERE run_id=?").run(run.runId);
  const binding = createAiSearchBinding(f.app, f.policy, f.actor, { runId: run.runId,
    planId: randomUUID(), consumerPersonaId: f.persona.id, provider: "synthetic", model: "synthetic" });
  reserveAnswerHold(f.app, f.actor, { binding, reservedInputTokens: 1, reservedOutputTokens: 1,
    reservedCostMicros: 0, pricingVersion: "offline-no-dispatch", currency: "JPY" });
  return binding;
}

test("C01 real AI worker: Top5/10 original refs, lagging vs ready and compatible index generation", async (t) => {
  const f = appFixture();
  let runId: string | undefined;
  t.after(async () => {
    if (runId) {
      f.app.db.prepare("UPDATE app_generation_runs SET state='COMPLETED',completed_at=? WHERE run_id=?").run(Date.now(), runId);
      releaseAnswerHolds(f.app, runId);
    }
    await shutdownIndexWorkers(f.app); f.dispose();
  });
  const originals = c01Sources.filter(s => s.groupId !== "input").map(s => ({ logicalId: s.groupId,
    message: f.repository.appendMessage(f.actor, f.room.id, { role: "user", content: s.text }) }));
  for (let i = 0; i < 140; i++) f.repository.appendMessage(f.actor, f.room.id, { role: "user",
    content: i % 2 ? "会議で現行の決定を確認した。別の資料。" : "菖蒲展示チームは別の会議に出席した。" });
  // This index contains the correction, but not the subsequently bound input.
  await requestIndexUpdate(f.app, f.policy, f.actor, f.room.id, { force: true });
  const index = acquireActiveIndex(f.app, f.policy, f.actor, f.room.id);
  assert.equal(index.state, "ACTIVE");
  const binding = activate(f, c01Query); runId = binding.runId;
  f.repository.appendMessage(f.actor, f.room.id, { role: "user", content: c01Query + "入力後の未来" });
  const reader = new SearchSources(f.app, f.policy, f.actor, f.room.id, binding);
  const gold = allArchive(new SearchSources(f.app, f.policy, f.actor, f.room.id))
    .find(s => s.groupId === originals.find(o => o.logicalId === "correct")!.message.id)!;
  const findGold = (r: Awaited<ReturnType<typeof searchAiContext>>) => {
    const found = r.results.find(h => (h.citation as ArchiveRef).segmentId === (gold.ref as ArchiveRef).segmentId);
    assert(found, JSON.stringify(r));
    const { start, end, ...ref } = found.citation;
    assert.deepEqual(ref, gold.ref);
    assert.equal(reader.resolve(found.citation).text, gold.text.slice(start, end));
    assert.deepEqual(r.external, { status: "none", calls: 0 });
    assert.equal(r.verification.excluded, 0);
  };
  const request = (limit: number) => searchInput({ requestId: randomUUID(), target: "archive", query: c01Query, limit });
  const lagging = await searchAiContext(f.app, f.policy, f.actor, f.room.id, request(5), binding);
  assert.equal(lagging.status, "partial"); assert(lagging.reasons.includes("INDEX_LAGGING")); findGold(lagging);
  await requestIndexUpdate(f.app, f.policy, f.actor, f.room.id, { force: true });
  const ready5 = await searchAiContext(f.app, f.policy, f.actor, f.room.id, request(5), binding);
  const ready10 = await searchAiContext(f.app, f.policy, f.actor, f.room.id, request(10), binding);
  assert.equal(ready5.status, "ready"); assert.equal(ready10.status, "ready"); findGold(ready5); findGold(ready10);
  assert.equal((acquireActiveIndex(f.app, f.policy, f.actor, f.room.id) as any).generationId, (index as any).generationId);
  assert.equal(f.provider.calls.length, 0);
  assert.equal(f.app.db.prepare("SELECT COUNT(*) n FROM app_provider_calls").get()!.n, 0);
  assert.equal(f.app.db.prepare("SELECT COUNT(*) n FROM search_operations").get()!.n, 0);
});

test("new short-probe route cannot bypass real AI ACL, seq, revisions, digest or deletion on either backend", async (t) => {
  const f = appFixture();
  let diagnosticRun: string | undefined;
  t.after(() => {
    if (diagnosticRun) {
      f.app.db.prepare("UPDATE app_generation_runs SET state='COMPLETED',completed_at=? WHERE run_id=?").run(Date.now(), diagnosticRun);
      releaseAnswerHolds(f.app, diagnosticRun);
    }
    f.dispose();
  });
  const other = f.repository.createPersona(f.actor, f.room.id, { name: "Other", model: "synthetic" });
  for (const persona of [f.persona, other]) f.policy.grant(f.actor.actorId, f.actor.workspaceId, "READ_PRIVATE_SEGMENT", {
    roomId: f.room.id, personaId: persona.id, visibility: "self_only" });
  for (let i = 0; i < 110; i++) f.repository.appendMessage(f.actor, f.room.id, { role: "model", personaId: i % 2 ? f.persona.id : other.id,
    segments: [{ channel: "private_state", visibility: "self_only", content: "菖蒲について" }] });
  const valid = f.repository.appendMessage(f.actor, f.room.id, { role: "user", content: "菖蒲の上限は12人。" });
  const corrected = f.repository.appendMessage(f.actor, f.room.id, { role: "user", content: "菖蒲の旧版" });
  f.repository.correctMessage(f.actor, f.room.id, corrected.id, { expectedRevision: 1, content: "菖蒲の訂正版" });
  const deleted = f.repository.appendMessage(f.actor, f.room.id, { role: "user", content: "菖蒲の削除予定" });
  const secondRoom = f.repository.createRoom(f.actor, { title: "Other room" });
  f.repository.appendMessage(f.actor, secondRoom.id, { role: "user", content: "菖蒲について" });
  const binding = activate(f, "以前の履歴を探して");
  diagnosticRun = binding.runId;
  const future = f.repository.appendMessage(f.actor, f.room.id, { role: "user", content: "菖蒲について" });
  const records = [...allArchive(new SearchSources(f.app, f.policy, f.actor, f.room.id)),
    ...allArchive(new SearchSources(f.app, f.policy, f.actor, secondRoom.id))];
  f.repository.deleteMessage(f.actor, f.room.id, deleted.id, { expectedRevision: 1 });
  const ai = new SearchSources(f.app, f.policy, f.actor, f.room.id, binding);
  const gold = records.find(s => s.groupId === valid.id)!;
  const forged = { ...gold.ref, segmentDigest: "0".repeat(64) } as ArchiveRef;
  assert.equal(ai.eligible(forged), false);
  assert.throws(() => ai.resolve({ ...forged, start: 0, end: 1 }), /SOURCE_CHANGED/);
  const observed = [];
  for (const db of [new SQLiteSearchBackend(":memory:", { create: true }), new ReferenceSearchBackend()]) {
    try {
      db.applyPage({ upserts: records, deletes: [] });
      const hits = ai.withCandidateSnapshot("archive", () => db.query({ query: "菖蒲について", target: "archive",
        includeHistory: true, scopeLocalRanking: true, limit: 5,
        allowsScope: ai.allowsScope.bind(ai), eligible: ai.eligible.bind(ai) }).hits);
      observed.push(hits);
      assert.equal(hits.length, 2);
      assert(hits.every(h => h.current && h.visibility === "public"));
      assert(hits.every(h => ![deleted.id, future.id].includes((h.citation as ArchiveRef).messageId)));
      for (const h of hits) assert.match(ai.resolve(h.citation).text, /菖蒲の/);
    } finally { db.close(); }
  }
  assert.deepEqual(observed[0], observed[1]);
  f.policy.revoke(f.actor.actorId, f.actor.workspaceId, "READ_CONVERSATION");
  assert.throws(() => ai.resolve({ ...gold.ref, start: 0, end: 1 }), /FORBIDDEN|RESYNC/);
  assert.equal(f.provider.calls.length, 0);
});
