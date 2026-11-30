import type { AppDatabase } from "../app-data/db.ts";
import type { Actor, AppDatabasePort } from "../generation/types.ts";
import type { SummarySource } from "../../shared/summary-contracts.ts";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { AppError } from "../../shared/app-contracts/index.ts";
import { digest } from "../app-data/validation.ts";
import { stable } from "../generation/types.ts";
import { AuthorizationPolicy } from "../auth/authorization.ts";
import { inspectCallLineage, verifyCurrentNoteFile, Unverifiable, LINEAGE_CALLS_PER_SLICE,
  LINEAGE_AUTHORITIES_PER_NOTE_SLICE, type NoteDependency } from "./lineage.ts";
import { NoteVerificationPending } from "./verification-state.ts";
import { withVaultDirectory, validVaultPath } from "./vault.ts";
import { dirname, basename } from "node:path";

const changed = (): never => { throw new AppError("SOURCE_CHANGED", 409); };
function prove(value: unknown): asserts value { if (!value) throw new Unverifiable(); }
function epoch(app: AppDatabasePort, workspaceId: string): string {
  return stable(app.db.prepare(`SELECT w.acl_revision,
    (SELECT coalesce(max(change_id),0) FROM app_changes WHERE workspace_id=?) AS changes,
    (SELECT incomplete FROM memory_scan_state WHERE singleton=1) AS scan
    FROM workspaces w WHERE w.workspace_id=?`).get(workspaceId, workspaceId));
}
function stamp(app: AppDatabase, path: string): string {
  try {
    prove(validVaultPath(path));
    const parent = dirname(path);
    return withVaultDirectory(app, parent === "." ? "" : parent, directory => {
      const value = lstatSync(join(directory, basename(path)), { bigint: true });
      prove(value.isFile() && value.nlink === 1n);
      return [value.dev, value.ino, value.size, value.ctimeNs, value.mtimeNs].join(":");
    });
  } catch (error) {
    if (error instanceof NoteVerificationPending) throw error;
    if (["EIO", "EAGAIN", "EBUSY", "EACCES"].includes((error as any)?.code)) throw new NoteVerificationPending();
    throw new Unverifiable();
  }
}
interface NoteWork extends NoteDependency { after?: string[]; authorities?: number }

/** Verify one current Note and at most 32 inherited authorities. The producer becomes
 * another CALL frontier item, not a recursive call or a manufactured memory candidate. */
function notePage(app: AppDatabase, actor: Actor, roomId: string, proofId: string, note: NoteWork,
  observed: Map<string, string>): boolean {
  const db = app.db;
  const row = db.prepare(`SELECT d.* FROM memory_documents d JOIN personas p
    ON p.workspace_id=d.workspace_id AND p.persona_id=d.owner_persona_id
    WHERE d.note_id=? AND d.workspace_id=? AND d.room_id=? AND p.deleted_at IS NULL`).get(
      note.noteId, actor.workspaceId, roomId);
  prove(row && row.state === "PUBLISHED" && row.version === note.version && row.digest === note.fileDigest &&
    row.body_digest === note.bodyDigest && row.owner_persona_id === note.ownerPersonaId && row.scope === note.scope);
  const path = String(row.relative_path), before = stamp(app, path);
  verifyCurrentNoteFile(app, row);
  prove(stamp(app, path) === before && (!observed.has(path) || observed.get(path) === before));
  observed.set(path, before);
  const consumer = db.prepare(`SELECT p.reserved_at,t.rowid AS receipt_order FROM app_provider_calls p
    JOIN app_generation_receipts t USING(workspace_id,room_id,run_id,call_id)
    WHERE p.workspace_id=? AND p.room_id=? AND p.call_id=?`).get(actor.workspaceId, roomId, note.consumerCallId);
  prove(consumer);
  let authorities: Record<string, any>[];
  if (row.candidate_id) {
    const origin = db.prepare(`SELECT c.*,j.operation_id,j.revision AS approved_revision,j.file_digest,j.prepared,j.status,
      receipt.file_digest AS receipt_digest,receipt.created_at AS published_at,first.digest AS first_digest,
      proof.status AS proof_status,producer.rowid AS producer_order
      FROM memory_candidates c JOIN memory_jobs j ON j.candidate_id=c.candidate_id AND j.note_id=c.target_note_id
      JOIN memory_receipts receipt ON receipt.operation_id=j.operation_id AND receipt.note_id=j.note_id
      JOIN memory_versions first ON first.note_id=j.note_id AND first.version=1
      LEFT JOIN memory_lineage_work proof ON proof.candidate_id=c.candidate_id
      LEFT JOIN app_generation_receipts producer ON producer.workspace_id=c.workspace_id AND producer.room_id=c.room_id
        AND producer.call_id=c.call_id AND producer.status='COMPLETED'
      WHERE c.candidate_id=?`).get(row.candidate_id);
    prove(origin && origin.state === "PUBLISHED" && origin.status === "PUBLISHED" && origin.prepared === 1 &&
      origin.workspace_id === actor.workspaceId && origin.room_id === roomId && origin.target_note_id === row.note_id &&
      origin.owner_persona_id === row.owner_persona_id && origin.current_revision === origin.approved_revision &&
      origin.file_digest === origin.receipt_digest && origin.file_digest === origin.first_digest &&
      origin.call_id && origin.proof_status === "DONE" && Number(origin.published_at) <= Number(consumer.reserved_at) &&
      Number(origin.producer_order) < Number(consumer.receipt_order));
    db.prepare(`INSERT OR IGNORE INTO app_summary_lineage_items(proof_id,kind,item_id,payload_json)
      VALUES(?,'CALL',?,'{}')`).run(proofId, origin.call_id);
    const cursor = note.after ?? [];
    prove(cursor.length === 0 || cursor.length === 5);
    authorities = db.prepare(`SELECT * FROM memory_authorities WHERE candidate_id=?
      AND (actor_id,operation,room_id,persona_id,visibility)>(?,?,?,?,?)
      ORDER BY actor_id,operation,room_id,persona_id,visibility LIMIT ?`).all(
        row.candidate_id, ...(cursor.length ? cursor : ["", "", "", "", ""]), LINEAGE_AUTHORITIES_PER_NOTE_SLICE);
    const last = authorities.at(-1);
    if (last) note.after = [last.actor_id, last.operation, last.room_id, last.persona_id, last.visibility];
  } else {
    const registrar = db.prepare(`SELECT h.*,p.active FROM memory_handwritten h JOIN principals p
      ON p.workspace_id=h.workspace_id AND p.actor_id=h.registrar_id WHERE h.note_id=?`).get(note.noteId);
    prove(registrar && registrar.active === 1 && registrar.workspace_id === actor.workspaceId &&
      Number(registrar.registered_at) <= Number(consumer.reserved_at));
    const cursor = note.after ?? [];
    prove(cursor.length === 0 || cursor.length === 1);
    authorities = db.prepare(`SELECT s.grant_id AS cursor_grant,g.* FROM memory_handwritten_grants s
      JOIN access_grants g USING(grant_id) WHERE s.note_id=? AND s.grant_id>? ORDER BY s.grant_id LIMIT ?`)
      .all(note.noteId, cursor[0] ?? "", LINEAGE_AUTHORITIES_PER_NOTE_SLICE);
    prove(authorities.length > 0 || (note.authorities ?? 0) > 0);
    for (const grant of authorities) prove(grant.revoked_at === null && grant.actor_id === registrar.registrar_id &&
      grant.workspace_id === actor.workspaceId);
    const last = authorities.at(-1);
    if (last) note.after = [last.cursor_grant];
  }
  const policy = new AuthorizationPolicy(app);
  for (const grant of authorities) {
    try { policy.assert({ workspaceId: actor.workspaceId, actorId: grant.actor_id }, grant.operation,
      { roomId: grant.room_id, personaId: grant.persona_id, visibility: grant.visibility }); }
    catch (error) { if ((error as any)?.code === "FORBIDDEN") throw new Unverifiable(); throw error; }
  }
  note.authorities = (note.authorities ?? 0) + authorities.length;
  return authorities.length < LINEAGE_AUTHORITIES_PER_NOTE_SLICE;
}

export interface SummaryAncestryFence { readonly noteFileCount: number; assertCurrent(): void }
const fences = new WeakMap<object, Map<string, SummaryAncestryFence>>();
function key(actor: Actor, roomId: string, sources: readonly SummarySource[], producerCallId?: string) { return digest(stable([actor.workspaceId, roomId, digest(stable(sources)), producerCallId ?? null])); }
/** Checks only the freshly verified graph's epoch and file identities at a synchronous send/commit boundary. */
export function assertSummaryAncestorsCurrent(app: AppDatabasePort, actor: Actor, roomId: string, sources: readonly SummarySource[], producerCallId?: string): void {
  const fence = fences.get(app)?.get(key(actor, roomId, sources, producerCallId));
  if (!fence) throw new NoteVerificationPending();
  fence.assertCurrent();
}
export async function withVerifiedSummaryAncestors<T>(app: AppDatabasePort, actor: Actor, roomId: string,
  sources: readonly SummarySource[], callback: () => T, signal?: AbortSignal, producerCallId?: string): Promise<T> {
  const fence = await verifySummaryAncestors(app, actor, roomId, sources, signal, producerCallId);
  fence.assertCurrent();
  return callback();
}
const running = new WeakMap<object, Map<string, Promise<SummaryAncestryFence>>>();

/** All generated-message ancestors are walked through a durable CALL/NOTE frontier.
 * There is no network/search/embedding activity. Every invocation rechecks completed
 * evidence; interrupted pending work resumes only under the same source/ACL epoch.
 * A live Vault read is always repeated, including after a resumed proof. */
export async function verifySummaryAncestors(
  app: AppDatabasePort, actor: Actor, roomId: string, sources: readonly SummarySource[], signal?: AbortSignal, producerCallId?: string,
): Promise<SummaryAncestryFence> {
  signal?.throwIfAborted();
  const sourceDigest = digest(stable(sources));
  const proofId = key(actor, roomId, sources, producerCallId);
  let active = running.get(app);
  if (!active) { active = new Map(); running.set(app, active); }
  // One shared proof mutates at a time. A caller's cancellation does not cancel another caller.
  while (active.has(proofId)) {
    try { await active.get(proofId); } catch { /* The durable state is rechecked below. */ }
    signal?.throwIfAborted();
  }
  signal?.throwIfAborted();
  const work = verify(app, actor, roomId, sources, proofId, sourceDigest, signal, producerCallId);
  active.set(proofId, work);
  try { return await work; }
  catch (error) {
    if (error instanceof Unverifiable) {
      app.db.prepare("UPDATE app_summary_lineage_work SET status='INVALID',reason='SOURCE_CHANGED' WHERE proof_id=?").run(proofId);
      changed();
    }
    throw error;
  } finally { if (active.get(proofId) === work) active.delete(proofId); }
}

async function verify(app: AppDatabasePort, actor: Actor, roomId: string, sources: readonly SummarySource[],
  proofId: string, sourceDigest: string, signal?: AbortSignal, producerCallId?: string): Promise<SummaryAncestryFence> {
  const db = app.db;
  if (db.isTransaction) throw new AppError("ASYNC_SOURCE_TRANSACTION", 409);
  const operational = db.prepare("SELECT maintenance,restored FROM app_operational_state WHERE singleton=1").get();
  if (operational?.maintenance || operational?.restored) throw new NoteVerificationPending();
  const initial = epoch(app, actor.workspaceId);
  fences.get(app)?.delete(proofId);
  app.transaction(() => {
    db.prepare(`INSERT OR IGNORE INTO app_summary_lineage_work(proof_id,workspace_id,room_id,source_digest,status,snapshot_json)
      VALUES(?,?,?,?,'PENDING',?)`).run(proofId, actor.workspaceId, roomId, sourceDigest, stable({ epoch: initial, phase: 'VERIFY' }));
    const old = db.prepare("SELECT * FROM app_summary_lineage_work WHERE proof_id=?").get(proofId)!;
    if (old.status === "INVALID") changed();
    const snapshot = JSON.parse(String(old.snapshot_json));
    if (old.status === "DONE" || snapshot.epoch !== initial) {
      db.prepare("UPDATE app_summary_lineage_work SET status='PENDING',snapshot_json=?,reason=NULL WHERE proof_id=?")
        .run(stable({ epoch: initial, phase: "RESET", afterKind: "", afterId: "" }), proofId);
    }
    if (producerCallId) db.prepare(`INSERT OR IGNORE INTO app_summary_lineage_items(proof_id,kind,item_id,payload_json)
      VALUES(?,'CALL',?,'{}')`).run(proofId, producerCallId);
    for (const source of sources) {
      const row = db.prepare(`SELECT m.role,r.reason FROM messages m JOIN message_revisions r
        ON r.workspace_id=m.workspace_id AND r.room_id=m.room_id AND r.message_id=m.message_id AND r.revision=?
        WHERE m.workspace_id=? AND m.room_id=? AND m.message_id=? AND m.current_revision=? AND m.deleted_at IS NULL`)
        .get(source.revision, actor.workspaceId, roomId, source.id, source.revision);
      prove(row);
      if (row.role !== "model") continue;
      const producers = db.prepare(`SELECT call_id FROM app_generation_receipts
        WHERE workspace_id=? AND room_id=? AND message_id=? AND revision=? LIMIT 2`)
        .all(actor.workspaceId, roomId, source.id, source.revision);
      prove(producers.length <= 1);
      if (!producers.length) { prove(row.reason === "IMPORT" || row.reason === "correction"); continue; }
      db.prepare(`INSERT OR IGNORE INTO app_summary_lineage_items(proof_id,kind,item_id,payload_json)
        VALUES(?,'CALL',?,'{}')`).run(proofId, producers[0].call_id);
    }
  });
  // Reset completed observations in durable pages; neither a large NOTE graph nor
  // restarting it can create an unbounded writer transaction.
  for (;;) {
    signal?.throwIfAborted();
    const snapshot = JSON.parse(String(db.prepare("SELECT snapshot_json FROM app_summary_lineage_work WHERE proof_id=?").get(proofId)!.snapshot_json));
    if (snapshot.phase !== "RESET") break;
    app.transaction(() => {
      const page = db.prepare(`SELECT kind,item_id,payload_json FROM app_summary_lineage_items WHERE proof_id=?
        AND (kind,item_id)>(?,?) ORDER BY kind,item_id LIMIT ?`).all(proofId, snapshot.afterKind, snapshot.afterId, LINEAGE_AUTHORITIES_PER_NOTE_SLICE);
      for (const item of page) {
        const payload = JSON.parse(String(item.payload_json));
        if (item.kind === "NOTE") { delete payload.after; delete payload.authorities; }
        db.prepare("UPDATE app_summary_lineage_items SET checked=0,payload_json=? WHERE proof_id=? AND kind=? AND item_id=?")
          .run(stable(payload), proofId, item.kind, item.item_id);
      }
      const last = page.at(-1);
      db.prepare("UPDATE app_summary_lineage_work SET snapshot_json=? WHERE proof_id=?")
        .run(stable(page.length < LINEAGE_AUTHORITIES_PER_NOTE_SLICE ? { epoch: initial, phase: "VERIFY" } :
          { epoch: initial, phase: "RESET", afterKind: last!.kind, afterId: last!.item_id }), proofId);
    });
    await yieldTurn(undefined, { signal });
  }
  const observed = new Map<string, string>();
  const inspect = inspectCallLineage(db, actor.workspaceId, roomId);
  const next = db.prepare(`SELECT * FROM app_summary_lineage_items WHERE proof_id=? AND checked=0 ORDER BY kind,item_id LIMIT 1`);
  try {
    while (next.get(proofId)) {
      signal?.throwIfAborted();
      if (epoch(app, actor.workspaceId) !== initial) throw new NoteVerificationPending();
      app.transaction(() => {
        for (let step = 0; step < LINEAGE_CALLS_PER_SLICE; step++) {
          const item = next.get(proofId); if (!item) break;
          if (item.kind === "CALL") {
            const proof = inspect(String(item.item_id));
            for (const parent of proof.parents) db.prepare(`INSERT OR IGNORE INTO app_summary_lineage_items
              (proof_id,kind,item_id,payload_json) VALUES(?,'CALL',?,'{}')`).run(proofId, parent);
            for (const note of proof.notes) {
              const old = db.prepare("SELECT payload_json FROM app_summary_lineage_items WHERE proof_id=? AND kind='NOTE' AND item_id=?")
                .get(proofId, note.noteId);
              const prior: NoteWork | undefined = old ? JSON.parse(String(old.payload_json)) : undefined;
              prove(!prior || (prior.version === note.version && prior.fileDigest === note.fileDigest && prior.bodyDigest === note.bodyDigest &&
                prior.ownerPersonaId === note.ownerPersonaId && prior.scope === note.scope));
              if (!prior) db.prepare(`INSERT INTO app_summary_lineage_items(proof_id,kind,item_id,payload_json)
                VALUES(?,'NOTE',?,?)`).run(proofId, note.noteId, stable(note));
              else {
                const previous = db.prepare("SELECT rowid AS receipt_order FROM app_generation_receipts WHERE call_id=?").get(prior.consumerCallId);
                prove(previous);
                if (note.receiptBefore < Number(previous.receipt_order)) db.prepare(`UPDATE app_summary_lineage_items
                  SET checked=0,payload_json=? WHERE proof_id=? AND kind='NOTE' AND item_id=?`).run(stable(note), proofId, note.noteId);
              }
            }
            db.prepare(`UPDATE app_summary_lineage_items SET checked=1,payload_json=? WHERE proof_id=? AND kind='CALL' AND item_id=?`)
              .run(stable({ dependencies: [...proof.dependencies.values()], grants: [...proof.grants.values()] }), proofId, item.item_id);
          } else {
            const note: NoteWork = JSON.parse(String(item.payload_json));
            const done = notePage(app as AppDatabase, actor, roomId, proofId, note, observed);
            db.prepare("UPDATE app_summary_lineage_items SET checked=?,payload_json=? WHERE proof_id=? AND kind='NOTE' AND item_id=?")
              .run(Number(done), stable(note), proofId, item.item_id);
          }
          db.prepare("UPDATE app_summary_lineage_work SET last_step=last_step+1 WHERE proof_id=?").run(proofId);
        }
      });
      if (next.get(proofId)) await yieldTurn(undefined, { signal });
    }
    // A resumed proof may have checked Notes before this invocation. Reopen every
    // Note in bounded pages before success; a saved DONE bit is never permission.
    let after = "";
    for (;;) {
      signal?.throwIfAborted();
      const notes = db.prepare(`SELECT item_id,payload_json FROM app_summary_lineage_items WHERE proof_id=?
        AND kind='NOTE' AND item_id>? ORDER BY item_id LIMIT ?`).all(proofId, after, LINEAGE_AUTHORITIES_PER_NOTE_SLICE);
      for (const item of notes) {
        const payload = JSON.parse(String(item.payload_json));
        const row = db.prepare("SELECT * FROM memory_documents WHERE note_id=?").get(item.item_id);
        prove(row && row.state === "PUBLISHED" && row.version === payload.version && row.digest === payload.fileDigest);
        const path = String(row.relative_path), before = stamp(app as AppDatabase, path);
        verifyCurrentNoteFile(app as AppDatabase, row);
        prove(stamp(app as AppDatabase, path) === before && (!observed.has(path) || observed.get(path) === before));
        observed.set(path, before); after = String(item.item_id);
      }
      if (notes.length < LINEAGE_AUTHORITIES_PER_NOTE_SLICE) break;
      await yieldTurn(undefined, { signal });
    }
    for (const [path, saved] of observed) prove(stamp(app as AppDatabase, path) === saved);
    if (epoch(app, actor.workspaceId) !== initial) throw new NoteVerificationPending();
    db.prepare("UPDATE app_summary_lineage_work SET status='DONE',reason=NULL WHERE proof_id=?").run(proofId);
    const fence: SummaryAncestryFence = { noteFileCount: observed.size, assertCurrent() {
      if (epoch(app, actor.workspaceId) !== initial) changed();
      try { for (const [path, saved] of observed) prove(stamp(app as AppDatabase, path) === saved); }
      catch (error) { if (error instanceof Unverifiable) changed(); throw error; }
    } };
    let current = fences.get(app); if (!current) { current = new Map(); fences.set(app, current); }
    current.set(proofId, fence);
    return fence;
  } catch (error) {
    if (error instanceof Unverifiable) {
      db.prepare("UPDATE app_summary_lineage_work SET status='INVALID',reason='SOURCE_CHANGED' WHERE proof_id=?").run(proofId);
      changed();
    }
    // Transient Vault/DB issues, deadlines and cancellations preserve the frontier.
    throw error;
  }
}
