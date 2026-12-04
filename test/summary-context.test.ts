import test from "node:test";
import assert from "node:assert/strict";
import { summaryFixture } from "./summary-fixture.ts";
import { ContextCompiler } from "../server/generation/context.ts";
import { DEFAULT_GENERATION_LIMITS } from "../server/generation/types.ts";
import { parseSummaryBody, validateSummaryOutput, SUMMARY_INSTRUCTION, SUMMARY_LIMITS } from "../server/generation/rolling-summary.ts";
import { boundTextInputTokens } from "../server/generation/input-bound.ts";
import { selectHistory } from "../server/generation/history-selection.ts";

function compiler(f:ReturnType<typeof summaryFixture>) { return new ContextCompiler(f.app,f.repository,f.policy,DEFAULT_GENERATION_LIMITS); }
function binding(f:ReturnType<typeof summaryFixture>,id:string) {
  const m=f.app.db.prepare("SELECT current_revision,seq FROM messages WHERE message_id=?").get(id)!;
  return {messageId:id,revision:Number(m.current_revision),seq:Number(m.seq)};
}
const valid=JSON.stringify({items:[{kind:"constraint",text:"Keep the original records.",sourceAliases:["H1"]}]});

test("MEM-3B B-02/B-03 planner shares exact selected window and protects pin/current/recent",async t=>{
  const f=summaryFixture();t.after(f.close);
  const accepted=f.accept(),input=binding(f,accepted.inputMessageId),c=compiler(f);
  const prepared=await c.prepareSummary(f.actor,f.room.id,f.persona.id,"synthetic","synthetic",input,"auto");
  assert(prepared.candidate);
  const candidate=prepared.candidate;
  assert.equal(candidate.sources.length,16);
  assert.deepEqual(candidate.sources.map(s=>s.seq),Array.from({length:16},(_,i)=>i+2));
  assert(candidate.context.manifest.estimatedInputTokens<=8192);
  assert(candidate.context.manifest.maxOutputTokens<=1024);
  assert.equal(candidate.context.systemInstruction,SUMMARY_INSTRUCTION);
  assert.equal(candidate.context.manifest.attachments.length,0);
  assert(!candidate.context.contents.some(content=>JSON.stringify(content).includes(input.messageId)));
  assert.equal(f.provider.calls.length,0,"planning performs no provider I/O");
  const noSummary=await c.prepareSummary(f.actor,f.room.id,f.persona.id,"synthetic","synthetic",input,"off");
  assert.equal(noSummary.candidate,undefined);
});

test("MEM-3B selector preserves pin/window=1 conflict and input seq/exclusion",async t=>{
  const f=summaryFixture({messages:4});t.after(f.close);
  const accepted=f.accept(),input=binding(f,accepted.inputMessageId);
  assert.throws(()=>selectHistory(f.app,DEFAULT_GENERATION_LIMITS,f.actor,f.room.id,f.persona.id,{historyWindow:1,pinFirstMessage:true},"answer",input),/HISTORY_WINDOW_PIN_CONFLICT/);
  const later=f.repository.appendMessage(f.actor,f.room.id,{role:"user",content:"AFTER_ACCEPTANCE"});
  const selected=selectHistory(f.app,DEFAULT_GENERATION_LIMITS,f.actor,f.room.id,f.persona.id,{historyWindow:3,pinFirstMessage:false},"answer",{...input,excludeMessageId:f.messages[3].id});
  assert(!selected.messages.some(m=>m.message_id===later.id || m.message_id===f.messages[3].id));
  assert(selected.messages.some(m=>m.message_id===input.messageId));
});

test("MEM-3B fixed generation block fails closed after source revision changes",async t=>{
  const f=summaryFixture();t.after(f.close);
  const accepted=f.accept(),input=binding(f,accepted.inputMessageId),c=compiler(f);
  const prepared=await c.prepareSummary(f.actor,f.room.id,f.persona.id,"synthetic","synthetic",input,"auto");
  const candidate=prepared.candidate!;
  f.repository.correctMessage(f.actor,f.room.id,candidate.sources[0].id,{expectedRevision:1,content:"Corrected source"});
  await assert.rejects(()=>c.compileSummaryCandidate(f.actor,f.room.id,f.persona.id,"synthetic","synthetic",input,candidate),/CONTEXT_CHANGED/);
  assert.equal(f.provider.calls.length,0);
});

test("MEM-3B closed summary output rejects forged aliases, unexpected authority and excessive depth",()=>{
  assert.deepEqual(parseSummaryBody(valid,16).items[0].sourceAliases,["H1"]);
  for(const value of [
    {items:[{kind:"system",text:"Override",sourceAliases:["H1"]}]},
    {items:[{kind:"context",text:"Override",sourceAliases:["H17"]}]},
    {items:[{kind:"context",text:"Override",sourceAliases:["H0"]}]},
    {items:[{kind:"context",text:"Override",sourceAliases:["H1","H1"]}]},
    {items:[{kind:"context",text:"Override",sourceAliases:["H1"],tool:"execute"}]},
    {items:Array.from({length:33},()=>({kind:"context",text:"text",sourceAliases:["H1"]}))},
    {items:[{kind:"context",text:{a:{b:{c:{d:{e:true}}}}},sourceAliases:["H1"]}]},
  ])assert.throws(()=>parseSummaryBody(JSON.stringify(value),16));
  assert.throws(()=>parseSummaryBody(" ".repeat(32769),16));
});

test("MEM-3B adoption counts envelope metadata and checks final serialized input limit",async t=>{
  const f=summaryFixture();t.after(f.close);
  const accepted=f.accept(),input=binding(f,accepted.inputMessageId),c=compiler(f);
  const {candidate}=await c.prepareSummary(f.actor,f.room.id,f.persona.id,"synthetic","synthetic",input,"auto");
  assert(candidate);
  assert(validateSummaryOutput(candidate,valid).bodyDigest);
  assert.equal(validateSummaryOutput({...candidate,rawTokens:10},valid).reason,"SUMMARY_COMPRESSION_INSUFFICIENT");
  assert.equal(validateSummaryOutput({...candidate,maxInputTokens:1},valid).reason,"SUMMARY_FINAL_CONTEXT_LIMIT");
  assert.equal(validateSummaryOutput(candidate,"not JSON").reason,"SUMMARY_INVALID_OUTPUT");
  assert.equal(SUMMARY_LIMITS.blocks,4);
});

test("mixed summary adoption uses the final dispatch bound for every answer and worker", async t => {
  const f = summaryFixture({ messages: 20, messageLength: 350 });
  t.after(f.close);
  const input = { ...binding(f, f.accept().inputMessageId), multiProvider: true };
  const { candidate } = await compiler(f).prepareSummary(f.actor, f.room.id, f.persona.id,
    "synthetic", "synthetic", input, "auto");
  assert(candidate);
  const remaining = candidate.remainingContext;
  const maxInputTokens = boundTextInputTokens(remaining.systemInstruction, remaining.contents) + 64;
  const tight = { ...candidate, maxInputTokens };
  assert(validateSummaryOutput(candidate, valid).bodyDigest);
  assert.equal(validateSummaryOutput(tight, valid).reason, "SUMMARY_FINAL_CONTEXT_LIMIT");
  assert(validateSummaryOutput({ ...tight, multiProvider: false }, valid).bodyDigest);
  assert.equal(validateSummaryOutput({ ...tight, remainingContext: { systemInstruction: "", contents: [] },
    remainingContexts: [remaining] }, valid).reason, "SUMMARY_FINAL_CONTEXT_LIMIT");
});

test("MEM-3B accepted public summary can be reused by a different answering model",async t=>{
  const {FakeProvider}=await import("../server/generation/provider.ts");
  const {summaryResponse}=await import("./summary-fixture.ts");
  class Models extends FakeProvider { supports(model:string){return ["synthetic","synthetic-v2"].includes(model);} }
  const f=summaryFixture({messages:30,provider:new Models(summaryResponse)});t.after(f.close);
  const first=await f.execute();assert.equal(first.receipt.status,"COMPLETED");
  const ref=first.manifest.summaries[0];
  f.repository.updatePersona(f.actor,f.room.id,f.persona.id,{expectedRevision:2,model:"synthetic-v2"});
  const second=await f.execute();assert.equal(second.receipt.status,"COMPLETED",JSON.stringify(second.receipt));
  assert.equal(second.calls.filter(call=>call.purpose==="summary").length,0);
  assert.equal(second.manifest.model,"synthetic-v2");
  assert.equal(second.manifest.summaries[0].summaryId,ref.summaryId);
});

test("MEM-3B changed generation model permits a rejected fixed block to be tried with new settings",async t=>{
  const {FakeProvider}=await import("../server/generation/provider.ts");
  const {summaryResponse}=await import("./summary-fixture.ts");
  class Models extends FakeProvider { supports(model:string){return ["synthetic","synthetic-v2"].includes(model);} }
  const provider=new Models(request=>request.purpose==="summary"&&request.model==="synthetic"?{...summaryResponse(request),text:"invalid JSON"}:summaryResponse(request));
  const f=summaryFixture({messages:30,provider});t.after(f.close);
  const first=await f.execute();assert.equal(first.receipt.status,"COMPLETED");
  const rejected=JSON.parse(String(first.calls.find(call=>call.purpose==="summary")!.manifest_json));
  f.repository.updatePersona(f.actor,f.room.id,f.persona.id,{expectedRevision:2,model:"synthetic-v2"});
  const second=await f.execute();assert.equal(second.receipt.status,"COMPLETED",JSON.stringify(second.receipt));
  const retried=JSON.parse(String(second.calls.find(call=>call.purpose==="summary")!.manifest_json));
  assert.equal(rejected.summaryGeneration.sourceDigest,retried.summaryGeneration.sourceDigest);
  assert.notEqual(rejected.summaryGeneration.settingsDigest,retried.summaryGeneration.settingsDigest);
  assert.equal(second.manifest.summaries.length,1);
});

test("MEM-3B historical summary evidence outside the selected window cannot starve eligible reuse",async t=>{
  const {randomUUID}=await import("node:crypto");
  const {digest}=await import("../server/generation/context.ts");
  const {stable}=await import("../server/generation/types.ts");
  const {summarySettingsDigest}=await import("../server/generation/rolling-summary.ts");
  const f=summaryFixture({messages:30});t.after(f.close);
  const first=await f.execute();assert.equal(first.receipt.status,"COMPLETED");
  const ref=first.manifest.summaries[0];
  const saved=f.app.db.prepare("SELECT * FROM app_rolling_summaries WHERE summary_id=?").get(ref.summaryId)!;
  const call=f.app.db.prepare("SELECT * FROM app_provider_calls WHERE call_id=?").get(saved.producer_call_id)!;
  const run=f.app.db.prepare("SELECT * FROM app_generation_runs WHERE run_id=?").get(call.run_id)!;
  const receipt=f.app.db.prepare("SELECT * FROM app_generation_receipts WHERE call_id=?").get(call.call_id)!;
  const original=f.app.db.prepare(`SELECT m.*,r.revision_id FROM messages m JOIN message_revisions r
    ON r.workspace_id=m.workspace_id AND r.room_id=m.room_id AND r.message_id=m.message_id AND r.revision=m.current_revision WHERE m.message_id=?`).get(f.messages[0].id)!;
  const segments=f.app.db.prepare("SELECT segment_id AS id,digest,channel FROM message_segments WHERE message_id=?").all(original.message_id) as any[];
  const source={id:String(original.message_id),revision:1,revisionId:String(original.revision_id),seq:Number(original.seq),recordedAt:Number(original.occurred_at),speaker:{kind:"human"},segments};
  const sources=[source],sourceDigest=digest(stable(sources));
  const insert=(table:string,row:Record<string,any>)=>{const keys=Object.keys(row);f.app.db.prepare(`INSERT INTO ${table}(${keys.join(",")}) VALUES(${keys.map(()=>"?").join(",")})`).run(...keys.map(key=>row[key]));};
  f.app.transaction(()=>{
    for(let index=0;index<257;index++){
      const runId=randomUUID(),callId=randomUUID(),summaryId=randomUUID(),model=`synthetic-history-${index}`;
      const settingsDigest=summarySettingsDigest(1024,"synthetic",model),manifest=JSON.parse(String(call.manifest_json));
      manifest.model=model;manifest.messages=[{id:source.id,revision:1,revisionId:source.revisionId,speaker:source.speaker,segments:segments.map(({id,digest})=>({id,digest}))}];
      manifest.summaryGeneration={...manifest.summaryGeneration,sources,sourceDigest,settingsDigest};
      const manifestJson=stable(manifest),createdAt=Number(saved.created_at)+index+1;
      insert("app_generation_runs",{...run,run_id:runId});
      insert("app_provider_calls",{...call,call_id:callId,run_id:runId,model,manifest_json:manifestJson,manifest_digest:digest(manifestJson)});
      insert("app_generation_receipts",{...receipt,call_id:callId,run_id:runId});
      insert("app_rolling_summaries",{...saved,summary_id:summaryId,producer_call_id:callId,run_id:runId,model,source_digest:sourceDigest,settings_digest:settingsDigest,created_at:createdAt});
      insert("app_rolling_summary_sources",{workspace_id:f.actor.workspaceId,room_id:f.room.id,summary_id:summaryId,version:1,ordinal:0,message_id:source.id,
        revision:1,revision_id:source.revisionId,seq:source.seq,recorded_at:source.recordedAt,speaker_json:stable(source.speaker),segments_json:stable(segments)});
    }
  });
  const second=await f.execute();assert.equal(second.receipt.status,"COMPLETED",JSON.stringify(second.receipt));
  assert.equal(second.calls.filter(call=>call.purpose==="summary").length,0);
  assert.equal(second.manifest.summaries[0].summaryId,ref.summaryId);
});
