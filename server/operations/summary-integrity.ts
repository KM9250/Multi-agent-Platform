import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readContextManifest, validateSummaryRef } from "../generation/context-manifest.ts";
import { parseSummaryBody } from "../generation/rolling-summary.ts";
import { safeInput, stable } from "../generation/types.ts";
import { OperationError } from "./legacy.ts";
import type { SummaryRef, SummarySource } from "../../shared/summary-contracts.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const invalid = (): never => { throw new OperationError("BACKUP_SUMMARY_INVALID", 409); };
const pause = () => new Promise<void>(resolve => setImmediate(resolve));

/** Inspect historical evidence only: current revisions, ACL and invalidation may have changed. */
export async function verifySummaryIntegrity(db: DatabaseSync): Promise<void> {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='app_rolling_summaries'").get()) return;
  let checked = 0;
  const sourceRows = db.prepare(`SELECT * FROM app_rolling_summary_sources
    WHERE workspace_id=? AND room_id=? AND summary_id=? AND version=? ORDER BY ordinal`);
  const sourceRevision = db.prepare(`SELECT m.seq,m.occurred_at,r.revision_id FROM message_revisions r JOIN messages m
    USING(workspace_id,room_id,message_id) WHERE r.workspace_id=? AND r.room_id=? AND r.message_id=? AND r.revision=?`);
  const sourceSegments = db.prepare(`SELECT segment_id AS id,digest,channel,visibility FROM message_segments
    WHERE workspace_id=? AND room_id=? AND message_id=? AND revision=? ORDER BY rowid`);
  const summaryRow = db.prepare(`SELECT * FROM app_rolling_summaries WHERE workspace_id=? AND room_id=? AND summary_id=? AND version=?`);
  const useRows = db.prepare(`SELECT * FROM app_rolling_summary_uses WHERE workspace_id=? AND room_id=? AND call_id=? ORDER BY summary_id,version`);
  function readSources(row: any): SummarySource[] {
    return sourceRows.all(row.workspace_id, row.room_id, row.summary_id, row.version).map((source: any, ordinal) => {
      if (source.ordinal !== ordinal) invalid();
      const original = sourceRevision.get(source.workspace_id, source.room_id, source.message_id, source.revision);
      if (!original || original.revision_id !== source.revision_id || original.seq !== source.seq || original.occurred_at !== source.recorded_at) invalid();
      const actual = sourceSegments.all(source.workspace_id, source.room_id, source.message_id, source.revision);
      let segments: SummarySource["segments"], speaker: SummarySource["speaker"];
      try {
        segments = JSON.parse(source.segments_json);
        speaker = source.speaker_json === null ? undefined : JSON.parse(source.speaker_json);
      } catch { invalid(); }
      if (!Array.isArray(segments) || !segments.length || actual.length !== segments.length || segments.some((segment, index) =>
        actual[index].id !== segment.id || actual[index].digest !== segment.digest || actual[index].channel !== segment.channel || actual[index].visibility !== "public")) invalid();
      return { id: source.message_id, revision: source.revision, revisionId: source.revision_id,
        seq: source.seq, recordedAt: source.recorded_at, segments, ...(speaker ? { speaker } : {}) };
    });
  }
  function refFor(row: any): SummaryRef {
    const ref: SummaryRef = { summaryId: row.summary_id, version: row.version, digest: row.body_digest,
      sourceDigest: row.source_digest, producerCallId: row.producer_call_id, sources: readSources(row) };
    try { validateSummaryRef(ref); } catch { invalid(); }
    return ref;
  }
  for (const row of db.prepare(`SELECT s.*,c.manifest_json,c.state AS call_state,c.purpose AS call_purpose,
      c.provider AS call_provider,c.model AS call_model,c.response_digest,c.reason AS call_reason,r.actor_id AS run_actor,
      t.message_id AS receipt_message,t.revision AS receipt_revision,t.status AS receipt_status
    FROM app_rolling_summaries s JOIN app_provider_calls c ON c.call_id=s.producer_call_id
    JOIN app_generation_runs r ON r.run_id=s.run_id
    LEFT JOIN app_generation_receipts t ON t.call_id=s.producer_call_id`).iterate()) {
    if (row.call_purpose !== "summary" || row.call_provider !== row.provider || row.call_model !== row.model || row.run_actor !== row.actor_id) invalid();
    let manifest: ReturnType<typeof readContextManifest>;
    try { manifest = readContextManifest(String(row.manifest_json)); } catch { invalid(); }
    const generation = manifest.summaryGeneration;
    const sources = readSources(row);
    if (!generation || !sources.length || sources.length > 16 || hash(stable(sources)) !== row.source_digest
      || stable(generation.sources) !== stable(sources) || generation.sourceDigest !== row.source_digest
      || generation.settingsDigest !== row.settings_digest || generation.promptVersion !== row.prompt_version
      || generation.policyVersion !== row.policy_version || generation.formatVersion !== row.format_version
      || generation.estimatorVersion !== row.estimator_version) invalid();
    if (row.body_json !== null) {
      if (hash(String(row.body_json)) !== row.body_digest) invalid();
      refFor(row);
      try {
        const body = parseSummaryBody(String(row.body_json), sources.length);
        if (stable(body) !== row.body_json) invalid();
      } catch { invalid(); }
    }
    if (row.state !== "REJECTED" && (row.body_json === null || row.call_state !== "COMPLETED" || row.receipt_status !== "COMPLETED"
      || row.receipt_message !== null || row.receipt_revision !== null || row.response_digest !== row.body_digest)) invalid();
    if (row.state === "REJECTED" && (!["INVALID", "REJECTED", "DISCARDED"].includes(String(row.call_state))
      || !row.reason || row.call_reason !== row.reason || row.receipt_status !== row.reason
      || row.receipt_message !== null || row.receipt_revision !== null)) invalid();
    if (++checked % 32 === 0) await pause();
  }
  for (const call of db.prepare("SELECT workspace_id,room_id,call_id,manifest_json FROM app_provider_calls").iterate()) {
    let manifest: ReturnType<typeof readContextManifest>;
    try { manifest = readContextManifest(String(call.manifest_json)); } catch { invalid(); }
    const refs = manifest.summaries ?? [], uses = useRows.all(call.workspace_id, call.room_id, call.call_id);
    if (refs.length !== uses.length) invalid();
    for (const ref of refs) {
      const row = summaryRow.get(call.workspace_id, call.room_id, ref.summaryId, ref.version);
      const use = uses.find(use => use.summary_id === ref.summaryId && use.version === ref.version);
      if (!row || !use || use.body_digest !== ref.digest || use.source_digest !== ref.sourceDigest || stable(refFor(row)) !== stable(ref)) invalid();
    }
    if (++checked % 64 === 0) await pause();
  }
  for (const row of db.prepare(`SELECT p.*,r.request_json FROM app_summary_plans p
    JOIN app_generation_runs r USING(workspace_id,room_id,run_id)`).iterate()) {
    try {
      const plan = JSON.parse(String(row.plan_json)), accepted = JSON.parse(String(row.request_json));
      safeInput(plan);
      if (Object.keys(plan).some(key => !["mode", "refs", "reason", "generated"].includes(key)) || plan.mode !== row.mode
        || plan.mode !== (accepted.summaryModes?.[String(row.persona_id)] ?? "off")
        || !Array.isArray(plan.refs) || plan.refs.length > 4 || (plan.mode === "off" && plan.refs.length)
        || (plan.generated !== undefined && typeof plan.generated !== "boolean")
        || (plan.reason ?? null) !== row.reason) invalid();
      const messages = new Set<string>(), ids = new Set<string>();
      for (const value of plan.refs) {
        const ref = validateSummaryRef(value);
        const summary = summaryRow.get(row.workspace_id, row.room_id, ref.summaryId, ref.version);
        if (!summary || stable(refFor(summary)) !== stable(ref) || ids.has(ref.summaryId)) invalid();
        ids.add(ref.summaryId);
        for (const source of ref.sources) { if (messages.has(source.id)) invalid(); messages.add(source.id); }
      }
    } catch { invalid(); }
    if (++checked % 64 === 0) await pause();
  }
  for (const row of db.prepare("SELECT * FROM app_summary_lineage_work").iterate()) {
    try {
      const snapshot = JSON.parse(String(row.snapshot_json));
      safeInput(snapshot);
      if (!/^[a-f0-9]{64}$/.test(String(row.proof_id))
        || !/^[a-f0-9]{64}$/.test(String(row.source_digest)) || !["VERIFY", "RESET"].includes(snapshot.phase)
        || typeof snapshot.epoch !== "string"
        || (snapshot.phase === "RESET" && (typeof snapshot.afterKind !== "string" || typeof snapshot.afterId !== "string"))) invalid();
      if (row.status === "DONE" && db.prepare("SELECT 1 FROM app_summary_lineage_items WHERE proof_id=? AND checked=0 LIMIT 1").get(row.proof_id)) invalid();
    } catch { invalid(); }
    if (++checked % 64 === 0) await pause();
  }
  for (const row of db.prepare(`SELECT i.*,w.workspace_id,w.room_id FROM app_summary_lineage_items i
    JOIN app_summary_lineage_work w USING(proof_id)`).iterate()) {
    try {
      const payload = JSON.parse(String(row.payload_json));
      safeInput(payload);
      if (!payload || Array.isArray(payload) || typeof payload !== "object") invalid();
      if (row.kind === "CALL") {
        if (!db.prepare("SELECT 1 FROM app_provider_calls WHERE workspace_id=? AND room_id=? AND call_id=?")
          .get(row.workspace_id, row.room_id, row.item_id)) invalid();
      } else if (payload.noteId !== row.item_id || !Number.isSafeInteger(payload.version) || payload.version < 1
        || !/^[a-f0-9]{64}$/.test(payload.fileDigest) || !/^[a-f0-9]{64}$/.test(payload.bodyDigest)
        || payload.scope !== "room_shared" || typeof payload.consumerCallId !== "string"
        || (payload.after !== undefined && (!Array.isArray(payload.after) || ![0, 1, 5].includes(payload.after.length)
          || payload.after.some((value: unknown) => typeof value !== "string")))) invalid();
    } catch { invalid(); }
    if (++checked % 64 === 0) await pause();
  }
}
