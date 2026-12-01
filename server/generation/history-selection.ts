import type { Actor, AppDatabasePort, GenerationLimits } from "./types.ts";
import { GenerationError } from "./types.ts";

export interface HistoryBinding {
  messageId: string;
  revision: number;
  seq: number;
  excludeMessageId?: string;
}
/** The released selector is shared verbatim by rendering and compression planning.
 * Result order is newest first; pin replacement and the window=1 conflict are preserved. */
export function selectHistory(app: AppDatabasePort, limits: GenerationLimits, actor: Actor,
  roomId: string, personaId: string, persona: any, purpose: string, binding?: HistoryBinding) {
    const historyLimit =
      Number.isSafeInteger(persona.historyWindow) && persona.historyWindow > 0
        ? Math.min(persona.historyWindow, limits.maxHistory)
        : limits.maxHistory;
    if (binding) {
      const source = app.db
        .prepare(
          "SELECT current_revision,seq,deleted_at FROM messages WHERE workspace_id=? AND room_id=? AND message_id=?",
        )
        .get(actor.workspaceId, roomId, binding.messageId) as any;
      if (
        !source ||
        source.deleted_at !== null ||
        Number(source.current_revision) !== binding.revision ||
        Number(source.seq) !== binding.seq
      )
        throw new GenerationError("INPUT_REVISION_CHANGED", 409);
    }
    const historySql = `SELECT m.message_id,m.seq,m.occurred_at,m.role,m.persona_id,m.current_revision,r.revision_id,sp.revision AS speaker_revision,sp.config_json AS speaker_config FROM messages m JOIN message_revisions r ON r.workspace_id=m.workspace_id AND r.room_id=m.room_id AND r.message_id=m.message_id AND r.revision=m.current_revision LEFT JOIN room_personas srp ON srp.workspace_id=m.workspace_id AND srp.room_id=m.room_id AND srp.persona_id=m.persona_id LEFT JOIN persona_revisions sp ON sp.workspace_id=srp.workspace_id AND sp.persona_id=srp.persona_id AND sp.revision=srp.persona_revision WHERE m.workspace_id=? AND m.room_id=? AND EXISTS(SELECT 1 FROM message_segments visible WHERE visible.workspace_id=m.workspace_id AND visible.room_id=m.room_id AND visible.message_id=m.message_id AND visible.revision=m.current_revision AND (visible.visibility='public' OR (?='memory' AND visible.owner_persona_id=?))) AND m.seq<=? AND m.message_id<>? AND m.deleted_at IS NULL AND (m.persona_id IS NULL OR EXISTS(SELECT 1 FROM personas p WHERE p.workspace_id=m.workspace_id AND p.persona_id=m.persona_id AND p.deleted_at IS NULL)) ORDER BY m.seq DESC LIMIT ?`;
    const historyParams = [
      actor.workspaceId,
      roomId,
      purpose,
      personaId,
      binding?.seq ?? Number.MAX_SAFE_INTEGER,
      binding?.excludeMessageId ?? "",
    ];
    const messages = app.db
      .prepare(historySql)
      .all(...historyParams, historyLimit) as any[];
    let pinnedId: string | undefined;
    if (persona.pinFirstMessage ?? true) {
      const first = app.db
        .prepare(
          historySql.replace(
            "ORDER BY m.seq DESC LIMIT ?",
            "AND m.role='user' ORDER BY m.seq ASC LIMIT ?",
          ),
        )
        .get(...historyParams, 1) as any;
      pinnedId = first?.message_id;
      // A pin must never evict the accepted input, including its attachments.
      // Use the effective Host-bounded window and stable Message identity.
      if (
        first &&
        binding &&
        historyLimit === 1 &&
        first.message_id !== binding.messageId
      )
        throw new GenerationError("HISTORY_WINDOW_PIN_CONFLICT", 409);
      if (first && !messages.some((m) => m.message_id === first.message_id)) {
        if (messages.length >= historyLimit) messages.pop();
        messages.push(first);
      }
    }
    return { messages, pinnedId };
}
export const speakerOf = (message: any) =>
      message.role === "user"
        ? { kind: "human" as const }
        : {
            kind: "persona" as const,
            ...(message.persona_id
              ? { personaId: String(message.persona_id) }
              : {}),
            name: message.speaker_config
              ? JSON.parse(message.speaker_config).name
              : "Unknown legacy Persona",
            ...(message.speaker_revision
              ? { revision: Number(message.speaker_revision) }
              : {}),
          };
