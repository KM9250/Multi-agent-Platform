import test from "node:test";
import assert from "node:assert/strict";
import { lineageFixture } from "./memory-lineage-fixture.ts";
import { finish, permissions, share, answerUsing } from "./memory-context-fixture.ts";
import { answerUsingSummary, summarySources } from "./summary-lineage-fixture.ts";
import { verifySummaryAncestors } from "../server/memory/summary-lineage.ts";
import { readSummaryLineageRecord } from "../server/memory/lineage.ts";
import { NoteVerificationPending } from "../server/memory/verification-state.ts";
import { digest } from "../server/app-data/validation.ts";
import { AppDatabase } from "../server/app-data/db.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

test("MEM-3B Summary NULL receipt preserves every source through answer and later memory, including uncited messages", async t => {
  const f=lineageFixture();t.after(f.close);
  const first=f.original(),second=f.original();
  const summary=await answerUsingSummary(f,[first,second]);
  assert.equal(readSummaryLineageRecord(f.app.db,f.actor.workspaceId,f.room.id,summary.ref).message_id,null);
  const next=await f.memory();finish(f);
  assert.equal(f.candidates.get(f.actor,f.room.id,next.candidate.id).state,"PENDING_REVIEW");
  for(const id of [first,second]) assert.ok(f.app.db.prepare("SELECT 1 FROM memory_dependencies WHERE candidate_id=? AND resource_type='MESSAGE' AND resource_id=?").get(next.candidate.id,id));
  assert.ok(f.app.db.prepare("SELECT 1 FROM memory_lineage_queue WHERE candidate_id=? AND call_id=? AND checked=1").get(next.candidate.id,summary.producerCallId));
  f.correct(second);
  assert.equal(f.candidates.get(f.actor,f.room.id,next.candidate.id).state,"NEEDS_REVIEW");
});

test("MEM-3B unknown Summary version, receipt/body mismatch, missing use and causal cycle fail closed", async t => {
  for(const mutation of ["version","receipt","use","cycle"] as const) await t.test(mutation,async t=>{
    const f=lineageFixture();t.after(f.close);const original=f.original();
    const summary=await answerUsingSummary(f,[original]);
    if(mutation==="receipt") f.app.db.prepare("UPDATE app_provider_calls SET response_digest=? WHERE call_id=?").run("0".repeat(64),summary.producerCallId);
    if(mutation==="use") f.app.db.prepare("DELETE FROM app_rolling_summary_uses WHERE call_id=?").run(summary.answerCallId);
    if(mutation==="cycle") f.app.db.prepare("UPDATE app_generation_receipts SET rowid=1000000 WHERE call_id=?").run(summary.producerCallId);
    if(mutation==="version") {
      const row=f.app.db.prepare("SELECT manifest_json FROM app_provider_calls WHERE call_id=?").get(summary.answerCallId)!;
      const m=JSON.parse(String(row.manifest_json));m.summaries[0].version++;
      const json=JSON.stringify(m);f.app.db.prepare("UPDATE app_provider_calls SET manifest_json=?,manifest_digest=? WHERE call_id=?").run(json,digest(json),summary.answerCallId);
    }
    const next=await f.memory();finish(f);
    assert.equal(f.candidates.get(f.actor,f.room.id,next.candidate.id).state,"NEEDS_REVIEW");
  });
});

test("MEM-3B Summary ancestry validates current Note files and keeps unavailable Vault evidence pending",async t=>{
  const f=lineageFixture();t.after(f.close);permissions(f);f.original();
  const memory=await f.memory();share(f,memory.candidate.id);
  const answer=await answerUsing(f,memory.noteId);
  const output=f.app.db.prepare("SELECT message_id FROM app_generation_receipts WHERE call_id=?").get(answer)!;
  const sources=summarySources(f,[String(output.message_id)]);
  f.app.db.prepare("UPDATE memory_scan_state SET incomplete=1 WHERE singleton=1").run();
  await assert.rejects(verifySummaryAncestors(f.app,f.actor,f.room.id,sources),NoteVerificationPending);
  assert.equal(f.app.db.prepare("SELECT status FROM app_summary_lineage_work").get()?.status,"PENDING");
  f.app.db.prepare("UPDATE memory_scan_state SET incomplete=0 WHERE singleton=1").run();
  await verifySummaryAncestors(f.app,f.actor,f.room.id,sources);
  assert.equal(f.app.db.prepare("SELECT status FROM app_summary_lineage_work").get()?.status,"DONE");
  f.policy.revoke(f.actor.actorId,f.actor.workspaceId,"READ_MEMORY");
  await assert.rejects(verifySummaryAncestors(f.app,f.actor,f.room.id,sources),/SOURCE_CHANGED/);
});

test("MEM-3B long Summary/CALL frontier yields, survives cancellation and resumes after database reopen",async t=>{
  const f=lineageFixture();t.after(f.close);let id=f.original();
  for(let n=0;n<12;n++) id=(await answerUsingSummary(f,[id])).answerMessageId;
  const sources=summarySources(f,[id]);
  const controller=new AbortController();setImmediate(()=>controller.abort(new Error("synthetic restart")));
  await assert.rejects(verifySummaryAncestors(f.app,f.actor,f.room.id,sources,controller.signal),(error:any)=>error.name==="AbortError" && error.cause?.message==="synthetic restart");
  const before=f.app.db.prepare("SELECT last_step,status FROM app_summary_lineage_work").get()!;
  assert.ok(Number(before.last_step)>0);assert.equal(before.status,"PENDING");
  const complete=f.app.db.prepare("SELECT count(*) AS n FROM app_summary_lineage_items WHERE checked=1").get()!;
  assert.ok(Number(complete.n)<=4);
  f.app.close();const reopened=new AppDatabase({root:f.root});t.after(()=>reopened.close());
  let yielded=false;setImmediate(()=>yielded=true);
  await verifySummaryAncestors(reopened,f.actor,f.room.id,sources);
  assert.ok(yielded);assert.equal(reopened.db.prepare("SELECT status FROM app_summary_lineage_work").get()?.status,"DONE");
});


test("MEM-3B final Summary fence detects deep file edits and source corrections after asynchronous proof", async t => {
  const f=lineageFixture();t.after(f.close);permissions(f);const original=f.original();
  const memory=await f.memory();share(f,memory.candidate.id);
  const answer=await answerUsing(f,memory.noteId);
  const output=f.app.db.prepare("SELECT message_id FROM app_generation_receipts WHERE call_id=?").get(answer)!;
  const sources=summarySources(f,[String(output.message_id)]);
  const fence=await verifySummaryAncestors(f.app,f.actor,f.room.id,sources);
  assert.equal(fence.noteFileCount,1);fence.assertCurrent();
  const row=f.app.db.prepare("SELECT relative_path FROM memory_documents WHERE note_id=?").get(memory.noteId)!;
  const path=join(f.vault,String(row.relative_path));
  writeFileSync(path,readFileSync(path,"utf8").replace("月曜","火曜"));
  assert.throws(()=>fence.assertCurrent(),/SOURCE_CHANGED/);
  f.correct(original);
  assert.throws(()=>fence.assertCurrent(),/SOURCE_CHANGED/);
});


test("MEM-3B reused human-only Summary retains its producing actor's grant continuity", async t => {
  const f=lineageFixture();t.after(f.close);
  const summary=await answerUsingSummary(f,[f.original()]);
  await verifySummaryAncestors(f.app,f.actor,f.room.id,summary.ref.sources,undefined,summary.producerCallId);
  f.policy.revoke(f.actor.actorId,f.actor.workspaceId,"READ_CONVERSATION");
  await assert.rejects(verifySummaryAncestors(f.app,f.actor,f.room.id,summary.ref.sources,undefined,summary.producerCallId),/SOURCE_CHANGED/);
  f.policy.grant(f.actor.actorId,f.actor.workspaceId,"READ_CONVERSATION");
  await assert.rejects(verifySummaryAncestors(f.app,f.actor,f.room.id,summary.ref.sources,undefined,summary.producerCallId),/SOURCE_CHANGED/);
});
