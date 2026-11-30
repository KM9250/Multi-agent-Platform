import { randomUUID } from "node:crypto";
import type { lineageFixture } from "./memory-lineage-fixture.ts";
import { digest } from "../server/app-data/validation.ts";
import { stable } from "../server/generation/types.ts";
import { SUMMARY_CONTRACT, SUMMARY_CONTEXT_CONTRACT, SUMMARY_POLICY_VERSION, SUMMARY_PROMPT_VERSION,
  SUMMARY_FORMAT_VERSION, SUMMARY_ESTIMATOR_VERSION, type SummarySource, type SummaryRef } from "../shared/summary-contracts.ts";

type Fixture = ReturnType<typeof lineageFixture>;
export function summarySources(f: Fixture, ids: string[]): SummarySource[] {
  return ids.map(id => {
    const row = f.app.db.prepare(`SELECT m.*,r.revision_id FROM messages m JOIN message_revisions r
      ON r.workspace_id=m.workspace_id AND r.room_id=m.room_id AND r.message_id=m.message_id AND r.revision=m.current_revision
      WHERE m.workspace_id=? AND m.room_id=? AND m.message_id=?`).get(f.actor.workspaceId, f.room.id, id)!;
    return { id, revision: Number(row.current_revision), revisionId: String(row.revision_id), seq: Number(row.seq), recordedAt: Number(row.occurred_at),
      segments: f.app.db.prepare("SELECT segment_id AS id,digest,channel FROM message_segments WHERE message_id=? AND revision=? AND visibility='public'")
        .all(id, row.current_revision) as SummarySource["segments"] };
  });
}
/** Independent synthetic receipt fixture, not a provider or generation path substitute. */
export async function answerUsingSummary(f: Fixture, ids: string[]) {
  const sources = summarySources(f, ids);
  const producerRun = await f.turn("要約の生成条件を固定");
  const producerTemplate = f.app.db.prepare("SELECT * FROM app_provider_calls WHERE run_id=? AND purpose='answer'").get(producerRun)!;
  const summaryId = randomUUID(), producerCallId = randomUUID(), sourceDigest = digest(stable(sources));
  const body = stable({ items: [{ kind: "context", text: "会話継続用の要約", sourceAliases: ["H1"] }] });
  const bodyDigest = digest(body), settingsDigest = digest(stable({policyVersion:SUMMARY_POLICY_VERSION,promptVersion:SUMMARY_PROMPT_VERSION,formatVersion:SUMMARY_FORMAT_VERSION,estimatorVersion:SUMMARY_ESTIMATOR_VERSION,maxOutputTokens:1024,provider:producerTemplate.provider,model:producerTemplate.model}));
  const manifest = JSON.parse(String(producerTemplate.manifest_json));
  delete manifest.retrieval; delete manifest.thinkingBudget;
  Object.assign(manifest, { contract: SUMMARY_CONTRACT, purpose: "summary", audience: "room", attachments: [],
    maxOutputTokens: 1024, estimatedInputTokens: 100, payloadDigest: digest("synthetic-summary-input"),
    messages: sources.map(({id,revision,revisionId,segments}) => ({id,revision,revisionId,segments:segments.map(({id,digest})=>({id,digest}))})),
    summaryGeneration: { sources,sourceDigest,settingsDigest,policyVersion:SUMMARY_POLICY_VERSION,promptVersion:SUMMARY_PROMPT_VERSION,
      formatVersion:SUMMARY_FORMAT_VERSION,estimatorVersion:SUMMARY_ESTIMATOR_VERSION } });
  const json = stable(manifest);
  f.app.db.prepare(`INSERT INTO app_provider_calls(workspace_id,room_id,run_id,call_id,ordinal,persona_id,purpose,worker_id,
    provider,model,state,owner_id,manifest_json,manifest_digest,reserved_input_tokens,reserved_output_tokens,reserved_cost_micros,
    pricing_version,usage_state,usage_json,actual_cost_micros,reserved_at,dispatched_at,completed_at,response_digest)
    SELECT workspace_id,room_id,run_id,?,ordinal+10,persona_id,'summary',NULL,provider,model,'COMPLETED',owner_id,?,?,100,1024,100,
      pricing_version,usage_state,usage_json,actual_cost_micros,reserved_at,dispatched_at,completed_at,?
    FROM app_provider_calls WHERE call_id=?`).run(producerCallId,json,digest(json),bodyDigest,producerTemplate.call_id);
  f.app.db.prepare(`INSERT INTO app_generation_receipts(workspace_id,room_id,run_id,call_id,message_id,revision,status,created_at)
    VALUES(?,?,?,?,NULL,NULL,'COMPLETED',?)`).run(f.actor.workspaceId,f.room.id,producerRun,producerCallId,Date.now());
  f.app.db.prepare(`INSERT INTO app_rolling_summaries(workspace_id,room_id,summary_id,version,actor_id,persona_id,purpose,visibility,
    run_id,producer_call_id,provider,model,prompt_version,policy_version,format_version,estimator_version,source_digest,settings_digest,
    body_json,body_digest,state,created_at) VALUES(?,?,?,1,?,?,'summary','public',?,?,?,?,?,?,?,?,?,?,?,?,'AVAILABLE',?)`).run(
      f.actor.workspaceId,f.room.id,summaryId,f.actor.actorId,f.persona.id,producerRun,producerCallId,producerTemplate.provider,producerTemplate.model,
      SUMMARY_PROMPT_VERSION,SUMMARY_POLICY_VERSION,SUMMARY_FORMAT_VERSION,SUMMARY_ESTIMATOR_VERSION,sourceDigest,settingsDigest,body,bodyDigest,Date.now());
  sources.forEach((source,ordinal)=>f.app.db.prepare(`INSERT INTO app_rolling_summary_sources
    (workspace_id,room_id,summary_id,version,ordinal,message_id,revision,revision_id,seq,recorded_at,speaker_json,segments_json)
    VALUES(?,?,?,1,?,?,?,?,?,?,NULL,?)`).run(f.actor.workspaceId,f.room.id,summaryId,ordinal,source.id,source.revision,
      source.revisionId,source.seq,source.recordedAt,stable(source.segments)));
  const answerRun = await f.turn("要約を参照した公開回答");
  const answer = f.app.db.prepare("SELECT call_id,manifest_json FROM app_provider_calls WHERE run_id=? AND purpose='answer'").get(answerRun)!;
  const accepted = f.app.db.prepare("SELECT request_json FROM app_generation_runs WHERE run_id=?").get(answerRun)!;
  const answerManifest = JSON.parse(String(answer.manifest_json));
  const ref: SummaryRef = { summaryId, version:1,digest:bodyDigest,sourceDigest,producerCallId,sources };
  Object.assign(answerManifest,{contract:SUMMARY_CONTEXT_CONTRACT,summaries:[ref],payloadDigest:digest("synthetic-summary-consumer")});
  answerManifest.messages = answerManifest.messages.filter((message:any)=>message.id===JSON.parse(String(accepted.request_json)).inputBinding.messageId);
  const answerJson=stable(answerManifest);
  f.app.db.prepare("UPDATE app_provider_calls SET manifest_json=?,manifest_digest=? WHERE call_id=?").run(answerJson,digest(answerJson),answer.call_id);
  f.app.db.prepare(`INSERT INTO app_rolling_summary_uses(workspace_id,room_id,call_id,summary_id,version,body_digest,source_digest,created_at)
    VALUES(?,?,?,?,1,?,?,?)`).run(f.actor.workspaceId,f.room.id,answer.call_id,summaryId,bodyDigest,sourceDigest,Date.now());
  const output=f.app.db.prepare("SELECT message_id FROM app_generation_receipts WHERE call_id=?").get(answer.call_id)!;
  return {ref,producerCallId,answerCallId:String(answer.call_id),answerMessageId:String(output.message_id)};
}
