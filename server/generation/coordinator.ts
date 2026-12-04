import { captureExports } from "../memory/sources.ts";
import { randomUUID } from "node:crypto";
import { securePolicy } from "../app-data/validation";
import { performance } from "node:perf_hooks";
import {
  ContextCompiler,
  digest,
  type CompiledContext,
  type PrivateReportRef,
} from "./context";
import {
  DEFAULT_GENERATION_LIMITS,
  MAX_GENERATION_OUTPUT_TOKENS,
  GenerationError,
  stable,
  exact,
  safeInput,
  type Actor,
  type AppDatabasePort,
  type PolicyPort,
  type RepositoryPort,
  type CoordinatorOptions,
  type GenerationLimits,
  type Pricing,
  type TurnRequest,
} from "./types";
import { ProviderError, type ProviderAdapter, type ProviderGenerationSettings, type ProviderRequest, type ProviderResult } from "./provider";
import { getGeminiModelCapability } from "../../shared/model-capabilities.ts";
import { validateGenerationPricing, validateMultiProviderPricing, reserveGenerationCost, confirmedGenerationCost } from "./pricing.ts";
import { applyInitialUserTurnFallback } from "../../utils/responseFallback";
import {
  normalizeTurnContext,
  interpretContextDate,
} from "./context-router.ts";
import {
  prepareContextPlan,
  revalidateContextPlan,
  withRevalidatedContextPlan,
  contextSearchPolicy,
} from "./context-plan.ts";
import type { ContextPlan } from "../../shared/context-contracts.ts";
import type { RollingSummaryPlan, SummaryRef } from "../../shared/summary-contracts.ts";
import {
  type SummaryCandidate,
  validateSummaryOutput,
  persistSummary,
} from "./rolling-summary.ts";
import { createAiSearchBinding } from "../search/ai-binding.ts";
import { getSearchProfile, OP_TOKEN_RESERVATION } from "../search/profile.ts";
import {
  reserveAnswerHold,
  consumeAnswerHold,
  releaseAnswerHolds,
  runBudgetStatus,
  getRunSearchUsage,
} from "./search-budget.ts";

const terminal = new Set([
  "COMPLETED",
  "PARTIAL",
  "FAILED",
  "CANCELLED",
  "NEEDS_REVIEW",
]);
const reactions = new Set([
  "ACK",
  "AGREE",
  "THINK",
  "AMUSED",
  "CARE",
  "DISAGREE",
]);
function immutable<T>(value: T): T {
  const copy = structuredClone(value);
  const freeze = (v: any) => {
    if (v && typeof v === "object") {
      for (const child of Object.values(v)) freeze(child);
      Object.freeze(v);
    }
  };
  freeze(copy);
  return copy;
}
function validId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
function outputSegments(
  raw: string,
  memory: boolean,
  separated: boolean,
): any[] {
  if (raw.length > 131072 || !raw.trim())
    throw new GenerationError("INVALID_OUTPUT");
  if (!memory && !separated) {
    if (raw.length > 32768) throw new GenerationError("INVALID_OUTPUT");
    return [{ channel: "public_message", visibility: "public", content: raw }];
  }
  let object: any;
  try {
    object = JSON.parse(raw);
  } catch {
    throw new GenerationError("INVALID_OUTPUT");
  }
  exact(
    object,
    memory
      ? ["memory_export"]
      : [
          "public_message",
          "private_state",
          "shared_summary",
          "debug_thoughts",
          "gm_log",
          "memory_export",
        ],
  );
  const segments: any[] = [];
  for (const [channel, visibility] of [
    ["public_message", "public"],
    ["private_state", "self_only"],
    ["shared_summary", "public"],
    ["debug_thoughts", "developer_only"],
    ["gm_log", "gm_only"],
  ]) {
    const value = object[channel];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > 65536)
      throw new GenerationError("INVALID_OUTPUT");
    if (value.trim()) segments.push({ channel, visibility, content: value });
  }
  if (!memory && !segments.some((s) => s.channel === "public_message"))
    throw new GenerationError("INVALID_OUTPUT");
  if (object.memory_export !== undefined) {
    if (
      !Array.isArray(object.memory_export) ||
      object.memory_export.length > 16
    )
      throw new GenerationError("INVALID_OUTPUT");
    for (const entry of object.memory_export) {
      exact(entry, ["visibility", "content"]);
      if (
        !["self_only", "self_and_gm", "gm_only"].includes(entry.visibility) ||
        (memory && entry.visibility !== "self_only") ||
        typeof entry.content !== "string" ||
        !entry.content.trim() ||
        entry.content.length > 65536
      )
        throw new GenerationError("INVALID_OUTPUT");
      segments.push({
        channel: "memory_export",
        visibility: entry.visibility,
        content: entry.content,
      });
    }
  }
  if (
    segments.length > 16 ||
    segments.reduce((sum, segment) => sum + segment.content.length, 0) > 32768
  )
    throw new GenerationError("INVALID_OUTPUT");
  if (memory && !segments.length) throw new GenerationError("INVALID_OUTPUT");
  return segments;
}
export class GenerationCoordinator {
  readonly limits: GenerationLimits;
  readonly compiler: ContextCompiler;
  private closing = false;
  private stopped = false;
  private readonly completions = new Map<
    string,
    { promise: Promise<void>; resolve: () => void }
  >();
  private readonly owner = randomUUID();
  private readonly pending = new Set<string>();
  private pendingTimer?: ReturnType<typeof setTimeout>;
  private readonly running = new Map<string, AbortController>();
  /** Fixed once before any participation decision; never selected anew by compile. */
  private readonly summaryPlans = new Map<string, Map<string, RollingSummaryPlan>>();
  private readonly wall: () => number;
  private readonly mono: () => number;
  private readonly searchPolicy: ReturnType<typeof contextSearchPolicy>;
  constructor(
    private app: AppDatabasePort,
    private repository: RepositoryPort,
    private policy: PolicyPort,
    private options: CoordinatorOptions,
  ) {
    this.searchPolicy = contextSearchPolicy(app, policy);
    this.policy = securePolicy(policy) as PolicyPort;
    this.limits = { ...DEFAULT_GENERATION_LIMITS, ...options.limits };
    for (const [key, value] of Object.entries(this.limits)) {
      if (
        !Number.isSafeInteger(value) ||
        value <= 0 ||
        value > (key === "maxOutputTokens" ? MAX_GENERATION_OUTPUT_TOKENS : (DEFAULT_GENERATION_LIMITS as any)[key])
      )
        throw new GenerationError("INVALID_LIMIT_CONFIGURATION");
    }
    if (!options.provider.supports(options.defaultModel))
      throw new GenerationError("MODEL_NOT_ALLOWED");
    if (options.providers && (options.providers.get(options.provider.name) !== options.provider ||
        [...options.providers].some(([id, adapter]) => id !== adapter.name)))
      throw new GenerationError("INVALID_PROVIDER_CONFIGURATION");
    try {
      const schedules = Object.values(options.pricingByModel ?? {});
      if (options.providers && (!options.pricingByModel || schedules.some(price => !price.currency)))
        throw new Error("INVALID_PRICING");
      for (const price of [...(options.pricing ? [options.pricing] : []), ...schedules])
        validateGenerationPricing(price);
      if (options.pricingByModel && (!Object.hasOwn(options.pricingByModel, options.defaultModel) ||
          new Set(schedules.map(price => price.currency ?? "")).size !== 1))
        throw new Error("INVALID_PRICING");
      // A call keeps its selected schedule even if a caller later mutates its configuration object.
      this.options = { ...options,
        ...(options.providers ? { providers: new Map(options.providers) } : {}),
        ...(options.pricing ? { pricing: Object.freeze({ ...options.pricing }) } : {}),
        ...(options.pricingByModel ? { pricingByModel: Object.freeze(Object.fromEntries(
          Object.entries(options.pricingByModel).map(([model, price]) => [model, Object.freeze({ ...price })]))) } : {}) };
    } catch { throw new GenerationError("INVALID_PRICING"); }
    this.wall = options.now ?? Date.now;
    this.mono = options.monotonic ?? (() => performance.now());
    this.compiler = new ContextCompiler(
      app,
      repository,
      this.searchPolicy,
      this.limits,
      options.attachmentStore,
    );
  }
  /** Persona/worker revisions bind explicit choices. Pin the remaining host defaults at acceptance. */
  private hostBinding() {
    return { multiProvider: !!this.options.providers,
      defaultProvider: this.options.provider.name, defaultModel: this.options.defaultModel };
  }

  private selectedProvider(persona: any, worker?: any): string {
    const selected = worker ? worker.provider : persona.provider;
    if (this.options.providers) {
      if (!selected) throw new GenerationError("PROVIDER_SELECTION_REQUIRED", 409);
      return selected;
    }
    // The legacy synthetic runner simulates a Google worker without sending any HTTP.
    if (worker && selected === "google" && this.options.provider.name === "synthetic")
      return "synthetic";
    if (worker || selected !== undefined) return selected;
    return this.options.provider.name;
  }

  private route(persona: any, worker?: any) {
    const id = this.selectedProvider(persona, worker);
    const provider = this.options.providers ? this.options.providers.get(id)
      : id === this.options.provider.name ? this.options.provider : undefined;
    if (!provider) throw new GenerationError("PROVIDER_NOT_ALLOWED", 409);
    const model = this.options.providers ? (worker ?? persona).model
      : worker?.model || persona.model || this.options.defaultModel;
    if (!model || !provider.supports(model)) throw new GenerationError("MODEL_NOT_ALLOWED", 409);
    if (!worker && (id === "openai" || id === "anthropic"))
      throw new GenerationError("MODEL_PURPOSE_UNSUPPORTED", 409);
    return { model: model as string, provider };
  }

  private validateSettings(provider: ProviderAdapter, model: string, settings: ProviderGenerationSettings) {
    const { thinkingBudget: budget, thinkingLevel: level, maxOutputTokens } = settings;
    if (budget !== undefined && (!Number.isSafeInteger(budget) || budget < 0 || budget > maxOutputTokens))
      throw new GenerationError("THINKING_BUDGET_LIMIT", 409);
    try {
      if (provider.validateGenerationSettings) provider.validateGenerationSettings(model, settings);
      else if (settings.effort !== undefined) throw new ProviderError("EFFORT_UNSUPPORTED");
      else if (level !== undefined) throw new ProviderError("THINKING_LEVEL_UNSUPPORTED");
      else if (provider.validateThinkingBudget) provider.validateThinkingBudget(model, budget);
      else if (budget !== undefined && budget > 0) throw new ProviderError("THINKING_BUDGET_UNSUPPORTED");
    } catch (error) {
      throw new GenerationError(error instanceof ProviderError ? error.code : "THINKING_BUDGET_UNSUPPORTED", 409);
    }
  }
  private assert(
    actor: Actor,
    operation: string,
    roomId: string,
    personaId?: string,
  ) {
    this.policy.assert(
      immutable(actor),
      operation,
      immutable({ workspaceId: actor.workspaceId, roomId, personaId }),
    );
  }
  private audit(actor: Actor, roomId: string, event: string, target: string) {
    // Fixed codes and references only. Owned schema separate from conversation audit.
    this.app.db
      .prepare(
        "INSERT INTO app_generation_audit(audit_id,workspace_id,room_id,actor_id,event,target_id,created_at) VALUES(?,?,?,?,?,?,?)",
      )
      .run(
        randomUUID(),
        actor.workspaceId,
        roomId,
        actor.actorId,
        event,
        target,
        this.wall(),
      );
  }
  private normalizeRequest(input: TurnRequest): TurnRequest {
    safeInput(input);
    exact(input, [
      "requestId",
      "expectedRoomRevision",
      "content",
      "attachmentIds",
      "recipient",
      "context",
    ]);
    if (
      !validId(input.requestId) ||
      !Number.isSafeInteger(input.expectedRoomRevision) ||
      input.expectedRoomRevision < 1 ||
      typeof input.content !== "string" ||
      input.content.length > 32768 ||
      (!input.content.trim() && !input.attachmentIds?.length)
    )
      throw new GenerationError("INVALID_INPUT");
    if (
      input.attachmentIds !== undefined &&
      (!Array.isArray(input.attachmentIds) ||
        input.attachmentIds.length > 8 ||
        input.attachmentIds.some((id) => !validId(id)) ||
        new Set(input.attachmentIds).size !== input.attachmentIds.length)
    )
      throw new GenerationError("INVALID_INPUT");
    if (input.recipient) {
      exact(input.recipient, ["type", "agentIds", "groupId"]);
      if (
        !["auto", "agent", "group", "all"].includes(input.recipient.type) ||
        (input.recipient.agentIds !== undefined &&
          (!Array.isArray(input.recipient.agentIds) ||
            input.recipient.agentIds.length > 8 ||
            input.recipient.agentIds.some((id) => !validId(id)))) ||
        (input.recipient.groupId !== undefined &&
          (typeof input.recipient.groupId !== "string" ||
            input.recipient.groupId.length > 80))
      )
        throw new GenerationError("INVALID_INPUT");
    }
    const normalized = structuredClone(input);
    const context = normalizeTurnContext(input.context);
    if (context !== undefined) normalized.context = context;
    else delete normalized.context;
    return normalized;
  }
  accept(actor: Actor, roomId: string, input: TurnRequest): any {
    if (this.closing) throw new GenerationError("SERVER_STOPPING", 503);
    input = this.normalizeRequest(input);
    this.assert(actor, "WRITE_MESSAGE", roomId);
    this.assert(actor, "READ_CONVERSATION", roomId);
    this.assert(actor, "GENERATE", roomId);
    const payloadDigest = digest(stable({ roomId, ...input }));
    let newlyAccepted = false;
    const runId = this.app.transaction(() => {
      const old = this.app.db
        .prepare(
          "SELECT t.input_digest,r.run_id FROM app_turns t JOIN app_generation_runs r USING(workspace_id,room_id,turn_id) WHERE t.workspace_id=? AND t.actor_id=? AND t.operation=? AND t.request_id=?",
        )
        .get(actor.workspaceId, actor.actorId, "turn", input.requestId) as any;
      if (old) {
        if (old.input_digest !== payloadDigest)
          throw new GenerationError("REQUEST_CONFLICT", 409);
        return old.run_id;
      }
      const room = this.repository.getRoom(actor, roomId);
      if (room.revision !== input.expectedRoomRevision)
        throw new GenerationError("REVISION_CONFLICT", 409);
      const personas = room.agents;
      if (personas.length > this.limits.maxPersonas)
        throw new GenerationError("PERSONA_LIMIT", 413);
      const active = personas.filter(
        (p: any) => p.isEnabled !== false && !p.historicalIdentity,
      );

      for (const persona of active) {
        const { provider } = this.route(persona);
        this.assert(actor, "GENERATE", roomId, persona.id);
        this.policy.assert(
          immutable(actor),
          "SEND_TO_PROVIDER",
          immutable({
            workspaceId: actor.workspaceId,
            roomId,
            personaId: persona.id,
            provider: provider.name,
          }),
        );
      }
      const recipient = input.recipient ?? { type: "auto" };
      if (recipient.type === "group") {
        const group = active.filter((p) =>
          p.groups?.includes(recipient.groupId),
        );
        if (!group.length)
          throw new GenerationError("RECIPIENT_NOT_FOUND", 404);
        recipient.agentIds = group.map((p) => p.id);
      }
      if (recipient.type === "all")
        recipient.agentIds = active.map((p) => p.id);
      if (
        recipient.type === "agent" &&
        (!recipient.agentIds?.length ||
          recipient.agentIds.some((id) => !active.some((p) => p.id === id)))
      )
        throw new GenerationError("RECIPIENT_NOT_FOUND", 404);
      const outstanding = this.app.db
        .prepare(
          "SELECT COUNT(*) n FROM app_generation_runs WHERE workspace_id=? AND state IN ('QUEUED','RUNNING')",
        )
        .get(actor.workspaceId) as any;
      if (Number(outstanding.n) >= 64)
        throw new GenerationError("QUEUE_FULL", 429);
      const now = this.wall();
      const id = randomUUID();
      const turnId = randomUUID();
      const message = this.repository.appendMessage(actor, roomId, {
        role: "user",
        content: input.content,
        attachmentIds: input.attachmentIds ?? [],
      });
      const source = this.app.db
        .prepare(
          "SELECT seq,current_revision FROM messages WHERE workspace_id=? AND room_id=? AND message_id=?",
        )
        .get(actor.workspaceId, roomId, message.id) as any;
      this.app.db
        .prepare("INSERT INTO app_turns VALUES(?,?,?,?,?,?,?,?,?)")
        .run(
          actor.workspaceId,
          roomId,
          turnId,
          actor.actorId,
          input.requestId,
          "turn",
          payloadDigest,
          message.id,
          now,
        );
      this.app.db
        .prepare(
          `INSERT INTO app_generation_runs(workspace_id,room_id,run_id,turn_id,actor_id,session_id,state,request_json,accepted_at,dispatch_before,deadline_at,collect_before,limits_json) VALUES(?,?,?,?,?,?,'QUEUED',?,?,?,?,?,?)`,
        )
        .run(
          actor.workspaceId,
          roomId,
          id,
          turnId,
          actor.actorId,
          actor.sessionId ?? null,
          stable({
            ...input,
            recipient,
            contextDateInterpretation: interpretContextDate(
              input.content,
              input.context,
              now,
            ),
            hostBinding: this.hostBinding(),
            personaIds: active.map((p) => p.id),
            personaRevisions: Object.fromEntries(
              active.map((p) => [p.id, p.revision]),
            ),
            summaryModes: Object.fromEntries(
              active.map((p) => [p.id, p.summaryMode ?? room.summaryMode ?? "off"]),
            ),
            inputBinding: {
              messageId: message.id,
              revision: Number(source.current_revision),
              seq: Number(source.seq),
            },
          }),
          now,
          now + this.limits.dispatchMs,
          now + this.limits.deadlineMs,
          now + this.limits.collectionMs,
          stable(this.limits),
        );
      this.audit(actor, roomId, "TURN_ACCEPTED", id);
      this.options.hooks?.beforeAcceptCommit?.();
      newlyAccepted = true;
      return id;
    });
    if (newlyAccepted) this.options.hooks?.afterAcceptCommit?.();
    return { ...this.get(actor, roomId, runId), newlyAccepted };
  }
  get(actor: Actor, roomId: string, runId: string): any {
    this.assert(actor, "READ_CONVERSATION", roomId);
    this.repository.getRoom(actor, roomId);
    const outputAcl = this.policy.revision(actor);
    const run = this.app.db
      .prepare(
        "SELECT r.*,t.input_message_id FROM app_generation_runs r JOIN app_turns t USING(workspace_id,room_id,turn_id) WHERE r.workspace_id=? AND r.room_id=? AND r.run_id=?",
      )
      .get(actor.workspaceId, roomId, runId) as any;
    if (!run) throw new GenerationError("NOT_FOUND", 404);
    // The same public output reader serves first acknowledgement, polls and repeats.
    const canSeePersona = (personaId: string) => {
      try {
        this.repository.getPersona(actor, roomId, personaId);
        return true;
      } catch {
        return false;
      }
    };
    const calls = (
      this.app.db
        .prepare(
          "SELECT call_id,persona_id,purpose,provider,model,state,usage_state,usage_json,reserved_input_tokens,reserved_output_tokens,reserved_cost_micros,actual_cost_micros,pricing_version,reason FROM app_provider_calls WHERE workspace_id=? AND room_id=? AND run_id=? ORDER BY ordinal",
        )
        .all(actor.workspaceId, roomId, runId) as any[]
    ).filter(
      (c) =>
        canSeePersona(c.persona_id) &&
        ((c.purpose !== "subagent" && c.purpose !== "memory") ||
          this.policy.canReadSegment(
            immutable(actor),
            immutable({
              workspaceId: actor.workspaceId,
              roomId,
              ownerPersonaId: c.persona_id,
              channel:
                c.purpose === "memory" ? "memory_export" : "debug_thoughts",
              visibility:
                c.purpose === "memory" ? "self_only" : "developer_only",
            }),
          )),
    );
    const results: any[] = [];
    for (const row of this.app.db
      .prepare(
        "SELECT message_id,revision FROM app_generation_receipts WHERE workspace_id=? AND room_id=? AND run_id=? AND message_id IS NOT NULL",
      )
      .all(actor.workspaceId, roomId, runId) as any[]) {
      try {
        results.push(
          this.repository.getMessage(
            actor,
            roomId,
            row.message_id,
            row.revision,
          ),
        );
      } catch (error) {
        if (
          (error as any).status !== 404 &&
          !["NOT_FOUND", "FORBIDDEN"].includes((error as any).code)
        )
          throw error;
      }
    }
    const decisions = (
      this.app.db
        .prepare(
          "SELECT decision_id,persona_id,outcome,source,reaction,created_at FROM app_decisions WHERE workspace_id=? AND room_id=? AND run_id=?",
        )
        .all(actor.workspaceId, roomId, runId) as any[]
    )
      .filter((d) => canSeePersona(d.persona_id))
      .map((d) => ({
        id: d.decision_id,
        agentId: d.persona_id,
        outcome: d.outcome,
        source: d.source,
        reaction: d.reaction,
        timestamp: d.created_at,
        turnId: run.turn_id,
      }));
    const stamps = (
      this.app.db
        .prepare(
          "SELECT reaction_id,message_id,persona_id,semantic,created_at FROM app_reactions WHERE workspace_id=? AND room_id=? AND run_id=?",
        )
        .all(actor.workspaceId, roomId, runId) as any[]
    )
      .filter((r) => canSeePersona(r.persona_id))
      .map((r) => ({
        id: r.reaction_id,
        messageId: r.message_id,
        agentId: r.persona_id,
        semantic: r.semantic,
        timestamp: r.created_at,
        turnId: run.turn_id,
      }));
    const summaries = this.app.db.prepare(`SELECT persona_id,mode,plan_json,reason FROM app_summary_plans
      WHERE workspace_id=? AND room_id=? AND run_id=? ORDER BY persona_id`)
      .all(actor.workspaceId, roomId, runId).filter((row) => canSeePersona(String(row.persona_id)))
      .map((row) => {
        const plan = JSON.parse(String(row.plan_json)) as RollingSummaryPlan;
        return {
          personaId: String(row.persona_id), mode: plan.mode,
          status: plan.mode === "off" ? "off" : !plan.refs.length ? "unused" : plan.generated ? "generated" : "reused",
          ...(plan.reason ? { reason: plan.reason } : {}),
          sources: plan.refs.map((ref) => {
            const messages = ref.sources.filter((source) => {
              try { this.repository.getMessage(actor, roomId, source.id, source.revision); return true; }
              catch (error) {
                if (["NOT_FOUND", "FORBIDDEN"].includes((error as any).code) || (error as any).status === 404) return false;
                throw error;
              }
            }).map((source) => ({ id: source.id, revision: source.revision }));
            const producer = this.app.db.prepare(`SELECT state,usage_state,usage_json,reserved_input_tokens,
              reserved_output_tokens,reserved_cost_micros,actual_cost_micros FROM app_provider_calls
              WHERE workspace_id=? AND room_id=? AND call_id=?`).get(actor.workspaceId, roomId, ref.producerCallId);
            return { summaryId: ref.summaryId, version: ref.version, producerCallId: ref.producerCallId,
              firstSeq: ref.sources[0]?.seq, lastSeq: ref.sources.at(-1)?.seq, messages,
              messageIds: messages.map((source) => source.id),
              ...(producer ? { producerUsage: { state: producer.state, completeness: producer.usage_state,
                usage: producer.usage_json ? JSON.parse(String(producer.usage_json)) : null,
                reservedInputTokens: producer.reserved_input_tokens, reservedOutputTokens: producer.reserved_output_tokens,
                reservedCostMicros: producer.reserved_cost_micros, actualCostMicros: producer.actual_cost_micros } } : {}),
            };
          }),
        };
      });
    this.assert(actor, "READ_CONVERSATION", roomId);
    if (this.policy.revision(actor) !== outputAcl)
      throw new GenerationError("AUTHORIZATION_CHANGED", 409);
    return immutable({
      id: runId,
      runId,
      turnId: run.turn_id,
      roomId,
      inputMessageId: run.input_message_id,
      status: run.state,
      newlyAccepted: false,
      errorCode: run.error_code ?? undefined,
      callCount: calls.length,
      summaries,
      searchUsage: getRunSearchUsage(this.app, actor, runId).filter((entry) =>
        canSeePersona(entry.consumerPersonaId),
      ),
      usage: calls.map((c) => ({
        callId: c.call_id,
        personaId: c.persona_id,
        purpose: c.purpose,
        provider: c.provider,
        model: c.model,
        state: c.state,
        completeness: c.usage_state,
        usage: c.usage_json ? JSON.parse(c.usage_json) : null,
        reservedInputTokens: c.reserved_input_tokens,
        reservedOutputTokens: c.reserved_output_tokens,
        reservedCostMicros: c.reserved_cost_micros,
        actualCostMicros: c.actual_cost_micros,
        pricingVersion: c.pricing_version,
        reason: c.reason,
      })),
      results,
      decisions,
      reactions: stamps,
    });
  }
  readInternal(actor: Actor, roomId: string, runId: string) {
    this.assert(actor, "READ_CONVERSATION", roomId);
    this.repository.getRoom(actor, roomId);
    const acl = this.policy.revision(actor);
    const run = this.app.db
      .prepare(
        "SELECT 1 FROM app_generation_runs WHERE workspace_id=? AND room_id=? AND run_id=?",
      )
      .get(actor.workspaceId, roomId, runId);
    if (!run) throw new GenerationError("NOT_FOUND", 404);
    const rows = this.app.db
      .prepare(
        `SELECT s.*,r.revision_id FROM app_generation_receipts receipt JOIN messages m ON m.workspace_id=receipt.workspace_id AND m.room_id=receipt.room_id AND m.message_id=receipt.message_id JOIN message_revisions r ON r.workspace_id=receipt.workspace_id AND r.room_id=receipt.room_id AND r.message_id=receipt.message_id AND r.revision=receipt.revision JOIN message_segments s ON s.workspace_id=r.workspace_id AND s.room_id=r.room_id AND s.message_id=r.message_id AND s.revision=r.revision JOIN personas p ON p.workspace_id=m.workspace_id AND p.persona_id=m.persona_id WHERE receipt.workspace_id=? AND receipt.room_id=? AND receipt.run_id=? AND m.deleted_at IS NULL AND p.deleted_at IS NULL AND s.visibility<>'public' LIMIT 641`,
      )
      .all(actor.workspaceId, roomId, runId) as any[];
    if (rows.length > 640) throw new GenerationError("RESULT_LIMIT", 413);
    const segments = rows
      .filter((s) =>
        this.policy.canReadSegment(
          immutable(actor),
          immutable({
            workspaceId: actor.workspaceId,
            roomId,
            ownerPersonaId: s.owner_persona_id,
            channel: s.channel,
            visibility: s.visibility,
          }),
        ),
      )
      .map((s) => ({
        id: s.segment_id,
        messageId: s.message_id,
        revision: s.revision,
        revisionId: s.revision_id,
        ownerPersonaId: s.owner_persona_id,
        channel: s.channel,
        visibility: s.visibility,
        content: s.content,
        digest: s.digest,
      }));
    this.assert(actor, "READ_CONVERSATION", roomId);
    if (this.policy.revision(actor) !== acl)
      throw new GenerationError("AUTHORIZATION_CHANGED", 409);
    return immutable({ runId, segments });
  }
  list(actor: Actor, roomId: string) {
    this.assert(actor, "READ_CONVERSATION", roomId);
    return (
      this.app.db
        .prepare(
          "SELECT run_id FROM app_generation_runs WHERE workspace_id=? AND room_id=? ORDER BY accepted_at DESC LIMIT 50",
        )
        .all(actor.workspaceId, roomId) as any[]
    ).map((r) => this.get(actor, roomId, r.run_id));
  }
  cancel(actor: Actor, roomId: string, runId: string) {
    this.assert(actor, "CANCEL_GENERATION", roomId);
    this.assert(actor, "READ_CONVERSATION", roomId);
    this.repository.getRoom(actor, roomId);
    this.app.transaction(() => {
      const run = this.app.db
        .prepare(
          "SELECT state FROM app_generation_runs WHERE workspace_id=? AND room_id=? AND run_id=?",
        )
        .get(actor.workspaceId, roomId, runId) as any;
      if (!run) throw new GenerationError("NOT_FOUND", 404);
      if (!terminal.has(run.state)) {
        this.app.db
          .prepare(
            "UPDATE app_generation_runs SET state='CANCELLED',cancelled_at=? WHERE workspace_id=? AND room_id=? AND run_id=?",
          )
          .run(this.wall(), actor.workspaceId, roomId, runId);
        this.audit(actor, roomId, "GENERATION_CANCELLED", runId);
        releaseAnswerHolds(this.app, runId);
      }
    });
    this.running.get(runId)?.abort();
    return this.get(actor, roomId, runId);
  }
  regenerate(
    actor: Actor,
    roomId: string,
    messageId: string,
    input: { requestId: string; expectedRevision: number },
  ) {
    if (this.closing) throw new GenerationError("SERVER_STOPPING", 503);
    safeInput(input);
    exact(input, ["requestId", "expectedRevision"]);
    if (
      !validId(input.requestId) ||
      !Number.isSafeInteger(input.expectedRevision)
    )
      throw new GenerationError("INVALID_INPUT");
    this.assert(actor, "GENERATE", roomId);
    let newlyAccepted = false;
    const requestDigest = digest(stable({ roomId, messageId, ...input }));
    const id = this.app.transaction(() => {
      const prior = this.app.db
        .prepare(
          "SELECT t.input_digest,r.run_id FROM app_turns t JOIN app_generation_runs r USING(workspace_id,room_id,turn_id) WHERE t.workspace_id=? AND t.actor_id=? AND t.operation=? AND t.request_id=?",
        )
        .get(
          actor.workspaceId,
          actor.actorId,
          "regenerate",
          input.requestId,
        ) as any;
      if (prior) {
        if (prior.input_digest !== requestDigest)
          throw new GenerationError("REQUEST_CONFLICT", 409);
        return prior.run_id;
      }
      const outstanding = this.app.db
        .prepare(
          "SELECT COUNT(*) n FROM app_generation_runs WHERE workspace_id=? AND state IN ('QUEUED','RUNNING')",
        )
        .get(actor.workspaceId) as any;
      if (Number(outstanding.n) >= 64)
        throw new GenerationError("QUEUE_FULL", 429);
      const message = this.repository.getMessage(actor, roomId, messageId);
      if (
        message.role !== "model" ||
        message.revision !== input.expectedRevision
      )
        throw new GenerationError("REVISION_CONFLICT", 409);
      const row = this.app.db
        .prepare(
          "SELECT persona_id FROM messages WHERE workspace_id=? AND room_id=? AND message_id=? AND deleted_at IS NULL",
        )
        .get(actor.workspaceId, roomId, messageId) as any;
      if (!row?.persona_id) throw new GenerationError("NOT_FOUND", 404);
      this.assert(actor, "GENERATE", roomId, row.persona_id);
      const parent = this.app.db
        .prepare(
          "SELECT run_id FROM app_generation_receipts WHERE workspace_id=? AND room_id=? AND message_id=? ORDER BY created_at DESC LIMIT 1",
        )
        .get(actor.workspaceId, roomId, messageId) as any;
      const priorRun = parent ? this.runRow(parent.run_id) : undefined;
      const priorRequest = priorRun
        ? JSON.parse(priorRun.request_json)
        : undefined;
      const source = this.app.db
        .prepare(
          "SELECT message_id,current_revision,seq FROM messages WHERE workspace_id=? AND room_id=? AND role='user' AND deleted_at IS NULL AND seq<(SELECT seq FROM messages WHERE workspace_id=? AND room_id=? AND message_id=?) ORDER BY seq DESC LIMIT 1",
        )
        .get(
          actor.workspaceId,
          roomId,
          actor.workspaceId,
          roomId,
          messageId,
        ) as any;
      const original = priorRequest?.inputBinding
        ? (this.app.db
            .prepare(
              "SELECT message_id,current_revision,seq FROM messages WHERE workspace_id=? AND room_id=? AND message_id=? AND deleted_at IS NULL",
            )
            .get(
              actor.workspaceId,
              roomId,
              priorRequest.inputBinding.messageId,
            ) as any)
        : source;
      const inputBinding = original
        ? {
            messageId: original.message_id,
            revision: Number(original.current_revision),
            seq: Number(original.seq),
          }
        : undefined;
      if (!inputBinding)
        throw new GenerationError("ORIGINAL_INPUT_NOT_FOUND", 409);
      const currentInput = this.repository.getMessage(
        actor,
        roomId,
        inputBinding.messageId,
      );
      const turnId = randomUUID(),
        runId = randomUUID(),
        now = this.wall();
      this.app.db
        .prepare("INSERT INTO app_turns VALUES(?,?,?,?,?,?,?,?,?)")
        .run(
          actor.workspaceId,
          roomId,
          turnId,
          actor.actorId,
          input.requestId,
          "regenerate",
          requestDigest,
          messageId,
          now,
        );
      this.app.db
        .prepare(
          `INSERT INTO app_generation_runs(workspace_id,room_id,run_id,turn_id,actor_id,session_id,state,request_json,target_message_id,parent_run_id,accepted_at,dispatch_before,deadline_at,collect_before,limits_json) VALUES(?,?,?,?,?,?,'QUEUED',?,?,?,?,?,?,?,?)`,
        )
        .run(
          actor.workspaceId,
          roomId,
          runId,
          turnId,
          actor.actorId,
          actor.sessionId ?? null,
          stable({
            ...input,
            content: currentInput.content,
            ...(priorRequest?.context ? { context: priorRequest.context } : {}),
            contextDateInterpretation:
              priorRequest?.inputBinding?.revision === inputBinding.revision &&
              priorRequest?.contextDateInterpretation
                ? priorRequest.contextDateInterpretation
                : interpretContextDate(
                    currentInput.content,
                    priorRequest?.context,
                    now,
                  ),
            expectedRoomRevision: this.repository.getRoom(actor, roomId)
              .revision,
            personaRevisions: {
              [row.persona_id]: this.repository.getPersona(
                actor,
                roomId,
                row.persona_id,
              ).revision,
            },
            inputBinding: { ...inputBinding, excludeMessageId: messageId },
            hostBinding: this.hostBinding(),
            personaIds: [row.persona_id],
            summaryModes: {
              [row.persona_id]: this.repository.getPersona(actor, roomId, row.persona_id).summaryMode ??
                this.repository.getRoom(actor, roomId).summaryMode ?? "off",
            },
            recipient: { type: "agent", agentIds: [row.persona_id] },
          }),
          messageId,
          parent?.run_id ?? null,
          now,
          now + this.limits.dispatchMs,
          now + this.limits.deadlineMs,
          now + this.limits.collectionMs,
          stable(this.limits),
        );
      this.audit(actor, roomId, "REGENERATION_ACCEPTED", runId);
      newlyAccepted = true;
      return runId;
    });
    return { ...this.get(actor, roomId, id), newlyAccepted };
  }
  async shutdown(waitMs = 5000): Promise<void> {
    if (this.stopped) return;
    this.closing = true;
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    this.pendingTimer = undefined;
    this.pending.clear();
    for (const controller of this.running.values()) controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([...this.completions.values()].map((item) => item.promise)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(1, Math.min(waitMs, 10000)));
      }),
    ]);
    if (timer) clearTimeout(timer);
    this.stopped = true;
    this.app.transaction(() => {
      this.app.db
        .prepare(
          "UPDATE app_provider_calls SET state='OUTCOME_UNKNOWN',reason='SERVER_STOPPED' WHERE owner_id=? AND state='DISPATCH_INTENT'",
        )
        .run(this.owner);
      this.app.db
        .prepare(
          "UPDATE app_generation_runs SET state='NEEDS_REVIEW',error_code='SERVER_STOPPED',completed_at=? WHERE (owner_id=? OR state='QUEUED') AND state IN ('RUNNING','QUEUED')",
        )
        .run(this.wall(), this.owner);
      for (const row of this.app.db
        .prepare(
          "SELECT DISTINCT h.run_id FROM app_context_answer_holds h JOIN app_generation_runs r USING(run_id) WHERE h.state='HELD' AND (r.owner_id=? OR r.state<>'RUNNING')",
        )
        .all(this.owner))
        releaseAnswerHolds(this.app, String(row.run_id), this.wall());
    });
  }
  /** Host startup diagnosis only. It never rebuilds send authority from saved intent. */
  recoverInterrupted() {
    this.app.transaction(() => {
      this.app.db
        .prepare(
          "UPDATE app_provider_calls SET state='OUTCOME_UNKNOWN',reason='PROCESS_INTERRUPTED' WHERE state='DISPATCH_INTENT'",
        )
        .run();
      this.app.db
        .prepare(
          "UPDATE app_generation_runs SET state='NEEDS_REVIEW',error_code='PROCESS_INTERRUPTED',completed_at=? WHERE state IN ('RUNNING','QUEUED')",
        )
        .run(this.wall());
      for (const row of this.app.db
        .prepare(
          "SELECT DISTINCT run_id FROM app_context_answer_holds WHERE state='HELD'",
        )
        .all())
        releaseAnswerHolds(this.app, String(row.run_id), this.wall());
    });
  }
  private runRow(runId: string): any {
    return this.app.db
      .prepare(
        "SELECT r.*,t.input_message_id FROM app_generation_runs r JOIN app_turns t USING(workspace_id,room_id,turn_id) WHERE r.run_id=?",
      )
      .get(runId);
  }
  private verifyManifest(actor: Actor, context: CompiledContext): void {
    const m = context.manifest;
    // Async provenance/Vault checks may yield. Recheck the local immutable
    // references inside the final dispatch/collection transaction as well.
    this.compiler.verifySummaryManifest(actor, m);
    if (m.retrieval)
      revalidateContextPlan(this.app, this.searchPolicy, actor, m.retrieval);
    const room = this.app.db
      .prepare(
        "SELECT revision,deleted_at FROM rooms WHERE workspace_id=? AND room_id=?",
      )
      .get(actor.workspaceId, m.roomId) as any;
    if (
      !room ||
      room.deleted_at !== null ||
      Number(room.revision) !== m.roomRevision
    )
      throw new GenerationError("CONTEXT_CHANGED", 409);
    const persona = this.app.db
      .prepare(
        "SELECT p.deleted_at,rp.persona_revision FROM personas p JOIN room_personas rp USING(workspace_id,persona_id) WHERE p.workspace_id=? AND rp.room_id=? AND p.persona_id=?",
      )
      .get(actor.workspaceId, m.roomId, m.personaId) as any;
    if (
      !persona ||
      persona.deleted_at !== null ||
      Number(persona.persona_revision) !== m.personaRevision
    )
      throw new GenerationError("CONTEXT_CHANGED", 409);
    for (const ref of m.messages) {
      const source = this.app.db
        .prepare(
          "SELECT current_revision,deleted_at FROM messages m WHERE workspace_id=? AND room_id=? AND message_id=? AND (persona_id IS NULL OR EXISTS(SELECT 1 FROM personas p WHERE p.workspace_id=m.workspace_id AND p.persona_id=m.persona_id AND p.deleted_at IS NULL))",
        )
        .get(actor.workspaceId, m.roomId, ref.id) as any;
      if (
        !source ||
        source.deleted_at !== null ||
        Number(source.current_revision) !== ref.revision
      )
        throw new GenerationError("CONTEXT_CHANGED", 409);
      if (ref.speaker?.personaId) {
        const speaker = this.app.db
          .prepare(
            "SELECT rp.persona_revision FROM room_personas rp JOIN personas p USING(workspace_id,persona_id) WHERE rp.workspace_id=? AND rp.room_id=? AND rp.persona_id=? AND p.deleted_at IS NULL",
          )
          .get(actor.workspaceId, m.roomId, ref.speaker.personaId);
        if (Number(speaker?.persona_revision) !== ref.speaker.revision)
          throw new GenerationError("CONTEXT_CHANGED", 409);
      }
      for (const segment of ref.segments) {
        const saved = this.app.db
          .prepare(
            "SELECT digest FROM message_segments WHERE workspace_id=? AND room_id=? AND message_id=? AND revision=? AND segment_id=?",
          )
          .get(actor.workspaceId, m.roomId, ref.id, ref.revision, segment.id);
        if (saved?.digest !== segment.digest)
          throw new GenerationError("CONTEXT_CHANGED", 409);
      }
    }
    for (const ref of m.attachments) {
      const attachment = this.app.db
        .prepare(
          "SELECT digest FROM attachments WHERE workspace_id=? AND room_id=? AND attachment_id=? AND state='AVAILABLE' AND deleted_at IS NULL",
        )
        .get(actor.workspaceId, m.roomId, ref.id);
      if (attachment?.digest !== ref.digest)
        throw new GenerationError("CONTEXT_CHANGED", 409);
    }
  }
  private async withManifest<T>(
    actor: Actor,
    context: CompiledContext,
    callback: () => T,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.compiler.withRevalidatedSummary(actor, context.manifest, async () => {
      if (context.manifest.retrieval) return withRevalidatedContextPlan(
        this.app,
        this.searchPolicy,
        actor,
        context.manifest.retrieval,
        callback,
        signal,
      );
      signal?.throwIfAborted();
      return callback();
    }, signal);
  }
  private active(run: any, actor: Actor, started: number) {
    const current = this.runRow(run.run_id);
    if (
      current.state !== "RUNNING" ||
      current.owner_id !== this.owner ||
      current.cancelled_at
    )
      throw new GenerationError("CANCELLED", 409);
    if (
      this.wall() > run.deadline_at ||
      this.mono() - started > this.limits.deadlineMs
    )
      throw new GenerationError("DEADLINE_EXCEEDED", 409);
    this.assert(actor, "GENERATE", run.room_id);
  }
  private pricing(model: string, providerId: string): Pricing {
    const price = this.options.pricingByModel
      ? (Object.hasOwn(this.options.pricingByModel, model) ? this.options.pricingByModel[model] : undefined)
      : this.options.pricing;
    if (this.options.pricingByModel && !price)
      throw new GenerationError("MODEL_PRICING_REQUIRED");
    if (!this.options.pricingByModel && model !== this.options.defaultModel &&
        (getGeminiModelCapability(model) || getGeminiModelCapability(this.options.defaultModel)))
      throw new GenerationError("MODEL_PRICING_REQUIRED");
    if (this.options.providers && price) {
      try { validateMultiProviderPricing(providerId, model, price); }
      catch { throw new GenerationError("MODEL_PRICING_REQUIRED"); }
    }
    if (providerId !== "synthetic" && !price)
      throw new GenerationError("PRICING_REQUIRED");
    if (price && ((price.validFrom && this.wall() < Date.parse(price.validFrom)) ||
        (price.validUntil && this.wall() >= Date.parse(price.validUntil))))
      throw new GenerationError("PRICE_SNAPSHOT_EXPIRED");
    return (
      price ?? {
        version: "synthetic-v1",
        inputMicrosPerMillion: 0,
        outputMicrosPerMillion: 0,
      }
    );
  }
  private async preflight(
    run: any,
    actor: Actor,
    persona: any,
    purpose: ProviderRequest["purpose"],
    start: number,
    worker?: any,
    privateReports: PrivateReportRef[] = [],
  ) {
    this.active(run, actor, start);
    if (this.wall() > run.dispatch_before)
      throw new GenerationError("DISPATCH_EXPIRED", 409);
    const { provider, model } = this.route(persona, worker);
    if (provider.available === false) throw new GenerationError("PROVIDER_NOT_CONFIGURED", 503);
    this.pricing(model, provider.name);
    const accepted = JSON.parse(run.request_json);
    const binding = {
      ...accepted.inputBinding,
      ...(run.target_message_id
        ? { excludeMessageId: run.target_message_id }
        : {}),
      recipient: accepted.recipient,
      runId: run.run_id,
      multiProvider: !!this.options.providers,
      privateReports,
      summaryPlan: this.summaryPlans.get(run.run_id)?.get(persona.id),
    };
    const context = await this.compiler.compile(
      actor,
      run.room_id,
      persona.id,
      purpose,
      provider.name,
      model,
      worker,
      binding,
    );
    if (
      context.manifest.roomRevision !== accepted.expectedRoomRevision ||
      context.manifest.personaRevision !==
        accepted.personaRevisions?.[persona.id]
    )
      throw new GenerationError("CONFIGURATION_REVISION_CHANGED", 409);
    this.validateSettings(provider, model, context.manifest);
    this.active(run, actor, start);
    return { context, binding, model, provider };
  }
  /** Match the existing recipient and mention rules before any decision call. */
  private requiresDecision(run: any, request: any, persona: any): boolean {
    return !(run.target_message_id ||
      (request.recipient?.type !== "auto" && request.recipient?.agentIds?.includes(persona.id)) ||
      (request.recipient?.type === "auto" && String(request.content).toLowerCase().replace(/\s/g, "")
        .includes("@" + persona.name.toLowerCase().replace(/\s/g, ""))));
  }
  /** The optional summary reservation and this conservative floor are checked in
   * one transaction. Estimating a possible worker does not make it mandatory;
   * worker settings and limits are validated only once its Persona must respond. */
  private summaryMandatoryBudget(run: any, personas: any[]) {
    const request = JSON.parse(run.request_json);
    let calls = 0, tokens = 0, costMicros = 0;
    const reserve = (model: string, providerId: string, output = this.limits.maxOutputTokens) => {
      const pricing = this.pricing(model, providerId);
      output = Math.min(output, this.limits.maxOutputTokens);
      calls++;
      tokens += this.limits.maxInputTokens + output;
      costMicros += reserveGenerationCost(this.limits.maxInputTokens, output, pricing);
    };
    for (const persona of personas) {
      // Even an undecided Persona may respond; protect its answer and fixed workers.
      const model = persona.model || this.options.defaultModel;
      const providerId = this.selectedProvider(persona);
      reserve(model, providerId);
      const workers = persona.subAgentPolicy?.mode === "fixed_serial"
        ? (persona.subAgents ?? []).filter((worker: any) => worker.isEnabled !== false) : [];
      for (const worker of workers) {
        const workerProvider = this.options.providers ? this.selectedProvider(persona, worker) : providerId;
        reserve(worker.model || model, workerProvider, worker.maxOutputTokens);
      }
      if (this.requiresDecision(run, request, persona)) reserve(model, providerId);
    }
    return { calls, tokens, costMicros };
  }
  private validateMandatorySettings(run: any, actor: Actor, personas: any[], memory: boolean): void {
    const request = JSON.parse(run.request_json);
    const check = (persona: any, worker?: any, decision = false) => {
      const { model, provider } = this.route(persona, worker);
      if (provider.available === false) throw new GenerationError("PROVIDER_NOT_CONFIGURED", 503);
      this.pricing(model, provider.name);
      this.policy.assert(immutable(actor), "SEND_TO_PROVIDER", immutable({
        workspaceId: actor.workspaceId, roomId: run.room_id, personaId: persona.id, provider: provider.name,
      }));
      const owner = decision ? {} : worker ?? persona;
      this.validateSettings(provider, model, {
        thinkingBudget: owner.thinkingBudget,
        thinkingLevel: decision && getGeminiModelCapability(model) ? "low" : owner.thinkingLevel,
        effort: owner.effort,
        maxOutputTokens: Math.min(this.limits.maxOutputTokens, worker?.maxOutputTokens ?? this.limits.maxOutputTokens),
      });
    };
    for (const persona of personas) {
      const requiresDecision = !memory && this.requiresDecision(run, request, persona);
      check(persona, undefined, requiresDecision);
      if (memory || persona.subAgentPolicy?.mode !== "fixed_serial") continue;
      const workers = (persona.subAgents ?? []).filter((worker: any) => worker.isEnabled !== false);
      // An explicitly configured external destination must resolve before the run spends anything.
      // Preserve deferred validation of unused legacy workers when participation is undecided.
      if (requiresDecision && !this.options.providers) {
        for (const worker of workers)
          if (worker.provider === "openai" || worker.provider === "anthropic") this.route(persona, worker);
        continue;
      }
      if (workers.length > this.limits.maxSubAgents) throw new GenerationError("SUBAGENT_LIMIT");
      for (const worker of workers) check(persona, worker);
    }
  }
  private async prepareSummaries(run: any, actor: Actor, personas: any[], start: number, signal: AbortSignal) {
    const request = JSON.parse(run.request_json);
    const fixed = new Map<string, RollingSummaryPlan>();
    this.summaryPlans.set(run.run_id, fixed);
    const enabled = personas.some((persona) => request.summaryModes?.[persona.id] === "auto");
    const mandatory = enabled ? this.summaryMandatoryBudget(run, personas) : { calls: 0, tokens: 0, costMicros: 0 };
    for (const persona of personas) {
      this.active(run, actor, start);
      signal.throwIfAborted();
      const mode = request.summaryModes?.[persona.id] ?? "off";
      let plan: RollingSummaryPlan = { mode, refs: [] };
      if (mode === "auto") {
        const { provider, model } = this.route(persona);
        const requiresDecision = this.requiresDecision(run, request, persona);
        const binding = {
          multiProvider: !!this.options.providers,
          ...request.inputBinding,
          ...(run.target_message_id ? { excludeMessageId: run.target_message_id } : {}),
          recipient: request.recipient, runId: run.run_id, signal,
          requiresDecision,
        };
        if (this.wall() > run.dispatch_before) throw new GenerationError("DISPATCH_EXPIRED", 409);
        const prepared = await this.compiler.prepareSummary(actor, run.room_id, persona.id,
          provider.name, model, binding, mode);
        plan = prepared.plan;
        if (prepared.candidate) {
          const manifest = prepared.candidate.context.manifest;
          if (manifest.roomRevision !== request.expectedRoomRevision ||
              manifest.personaRevision !== request.personaRevisions?.[persona.id])
            throw new GenerationError("CONFIGURATION_REVISION_CHANGED", 409);
          try {
            const result = await this.call(run, actor, persona, "summary", start, signal,
              undefined, [], undefined, { candidate: prepared.candidate, mandatory });
            if (result.summaryRef) plan = { ...plan, refs: [...plan.refs, result.summaryRef], generated: true, reason: undefined };
            else plan = { ...plan, reason: result.summaryReason ?? "SUMMARY_NOT_ADOPTED" };
          } catch (error) {
            if (!(error instanceof GenerationError) ||
                !["BUDGET_EXCEEDED", "SUMMARY_PREVIOUSLY_ATTEMPTED"].includes(error.code)) throw error;
            plan = { ...plan, reason: error.code === "BUDGET_EXCEEDED"
              ? "SUMMARY_BUDGET_INSUFFICIENT" : error.code };
          }
        }
      }
      fixed.set(persona.id, immutable(plan));
      this.app.transaction(() => {
        this.active(run, actor, start);
        this.app.db.prepare(`INSERT INTO app_summary_plans
          (workspace_id,room_id,run_id,persona_id,mode,plan_json,reason,created_at) VALUES(?,?,?,?,?,?,?,?)`)
          .run(actor.workspaceId, run.room_id, run.run_id, persona.id, mode, stable(plan), plan.reason ?? null, this.wall());
      });
    }
  }
  private retryPending() {
    if (this.closing || this.pendingTimer || !this.pending.size) return;
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = undefined;
      const next = this.pending.values().next().value;
      if (next) {
        this.pending.delete(next);
        void this.execute(next).catch(() => {});
      }
    }, 100);
    this.pendingTimer.unref();
  }
  async execute(runId: string): Promise<void> {
    if (this.closing) return;
    if (this.running.size >= this.limits.maxConcurrentRuns) {
      if (this.pending.size < 64) this.pending.add(runId);
      this.retryPending();
      return;
    }
    const claimed = this.app.transaction(() => {
      // A retry can schedule an unstarted acceptance, never a saved call intent.
      // Any call record makes a QUEUED run inconsistent and requires host review.
      this.app.db
        .prepare(
          "UPDATE app_generation_runs SET state='NEEDS_REVIEW',error_code='QUEUED_CALL_REQUIRES_REVIEW',completed_at=? WHERE run_id=? AND state='QUEUED' AND EXISTS(SELECT 1 FROM app_provider_calls c WHERE c.run_id=app_generation_runs.run_id)",
        )
        .run(this.wall(), runId);
      const active = this.app.db
        .prepare(
          "SELECT COUNT(*) n FROM app_generation_runs WHERE state='RUNNING'",
        )
        .get() as any;
      if (Number(active.n) >= this.limits.maxConcurrentRuns) {
        if (this.pending.size < 64) this.pending.add(runId);
        return false;
      }
      const result = this.app.db
        .prepare(
          "UPDATE app_generation_runs SET state='RUNNING',owner_id=? WHERE run_id=? AND state='QUEUED' AND cancelled_at IS NULL",
        )
        .run(this.owner, runId);
      return Number(result.changes) === 1;
    });
    if (!claimed) {
      this.retryPending();
      return;
    }
    let resolveCompletion: () => void = () => {};
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    this.completions.set(runId, {
      promise: completion,
      resolve: resolveCompletion,
    });
    const run = this.runRow(runId);
    const actor: Actor = {
      actorId: run.actor_id,
      workspaceId: run.workspace_id,
      ...(run.session_id ? { sessionId: run.session_id } : {}),
    };
    const request = JSON.parse(run.request_json);
    const controller = new AbortController();
    this.running.set(runId, controller);
    const start = this.mono();
    const timer = setTimeout(
      () => controller.abort(),
      Math.max(1, run.deadline_at - this.wall()),
    );
    timer.unref();
    try {
      this.active(run, actor, start);
      if (this.wall() > run.dispatch_before)
        throw new GenerationError("DISPATCH_EXPIRED", 409);
      if (stable(request.hostBinding ?? null) !== stable(this.hostBinding()))
        throw new GenerationError("PROVIDER_BINDING_CHANGED", 409);
      const personas = request.personaIds.map((id: string) =>
        this.repository.getPersona(actor, run.room_id, id),
      );
      const memory =
        request.content?.trim() === "/memory" &&
        !!this.repository.getRoom(actor, run.room_id).internalStateSettings
          ?.enabled;
      this.validateMandatorySettings(run, actor, personas, memory);
      if (!memory) await this.prepareSummaries(run, actor, personas, start, controller.signal);
      let decisions: any[] = [];
      const decisionCallIds = new Map<string, string>();
      for (const persona of personas) {
        this.active(run, actor, start);
        let decision: any;
        const target = request.recipient;
        if (memory) decision = { outcome: "RESPOND", source: "broadcast" };
        else if (
          run.target_message_id ||
          (target?.type !== "auto" && target?.agentIds?.includes(persona.id))
        )
          decision = { outcome: "RESPOND", source: "recipient_target" };
        else if (
          target?.type === "auto" &&
          String(request.content)
            .toLowerCase()
            .replace(/\s/g, "")
            .includes("@" + persona.name.toLowerCase().replace(/\s/g, ""))
        )
          decision = { outcome: "RESPOND", source: "mentioned" };
        else {
          const result = await this.call(
            run,
            actor,
            persona,
            "decision",
            start,
            controller.signal,
          );
          decisionCallIds.set(persona.id, result.callId);
          const text = result.text.trim();
          const stamp = text.match(
            /^STAMP:(ACK|AGREE|THINK|AMUSED|CARE|DISAGREE)$/,
          );
          if (text === "RESPOND" || text === "IGNORE")
            decision = { outcome: text, source: "llm_decision" };
          else if (stamp)
            decision = {
              outcome: "STAMP",
              source: "llm_decision",
              reaction: stamp[1],
            };
          else throw new GenerationError("INVALID_DECISION");
        }
        decisions.push({ agent: persona, decision });
      }
      decisions = applyInitialUserTurnFallback(
        decisions,
        [
          {
            id: run.input_message_id,
            role: "user",
            content: request.content ?? "",
            attachments: request.attachmentIds?.map((id: string) => ({ id })),
            timestamp: this.wall(),
          } as any,
        ],
        0,
      );
      this.app.transaction(() => {
        for (const { agent, decision } of decisions) {
          this.app.db
            .prepare("INSERT INTO app_decisions VALUES(?,?,?,?,?,?,?,?,?,?)")
            .run(
              run.workspace_id,
              run.room_id,
              runId,
              randomUUID(),
              agent.id,
              decision.outcome,
              decision.source,
              decision.reaction ?? null,
              decisionCallIds.get(agent.id) ?? null,
              this.wall(),
            );
          if (decision.outcome === "STAMP" && reactions.has(decision.reaction))
            this.app.db
              .prepare("INSERT INTO app_reactions VALUES(?,?,?,?,?,?,?,?)")
              .run(
                run.workspace_id,
                run.room_id,
                runId,
                randomUUID(),
                run.input_message_id,
                agent.id,
                decision.reaction,
                this.wall(),
              );
        }
      });
      const answerPlans = new Map<string, string>();
      if (!memory) {
        const responding = decisions.filter(
          ({ decision }) => decision.outcome === "RESPOND",
        );
        // Validate every mandatory answer before reserving or dispatching optional search.
        const preflights = [];
        for (const { agent } of responding) {
          const baseline = await this.preflight(
            run,
            actor,
            agent,
            "answer",
            start,
          );
          const planId = randomUUID();
          answerPlans.set(agent.id, planId);
          preflights.push({ agent, baseline, planId });
        }
        const searchCurrency = preflights.length ? this.pricing(preflights[0].baseline.model, preflights[0].baseline.provider.name).currency : undefined;
        let paidSearchPossible = false;
        let optionalQueryCalls = 0;
        let optionalQueryCost = 0;
        try {
          const profile = getSearchProfile(this.app as any, actor, run.room_id);
          const roomMode = this.repository.getRoom(
            actor,
            run.room_id,
          ).contextMode;
          paidSearchPossible =
            !!profile?.aiContext?.queryEmbedding &&
            !!searchCurrency &&
            profile.aiContext.currency === searchCurrency &&
            profile.purposes.includes("QUERY_EMBEDDING") &&
            profile.scopes.includes("room_shared") &&
            responding.some(({ agent }) => {
              const mode =
                request.context?.mode ??
                agent.contextMode ??
                roomMode ??
                "auto";
              return (
                !["none", "archive"].includes(mode) &&
                profile.aiContext!.consumerPersonaIds.includes(agent.id)
              );
            });
          if (paidSearchPossible) {
            // Include every potentially paid query when protecting later mandatory workers.
            optionalQueryCalls = responding.filter(({ agent }) => {
              const mode =
                request.context?.mode ??
                agent.contextMode ??
                roomMode ??
                "auto";
              return (
                !["none", "archive"].includes(mode) &&
                profile!.aiContext!.consumerPersonaIds.includes(agent.id)
              );
            }).length;
            optionalQueryCost =
              optionalQueryCalls *
              Math.ceil(
                (OP_TOKEN_RESERVATION * profile!.priceMicrosPerThousandTokens) /
                  1000,
              );
          }
        } catch {
          // An unavailable optional profile cannot prevent ordinary local retrieval.
        }
        try {
          if (paidSearchPossible)
            this.app.transaction(() => {
              for (const { agent, baseline, planId } of preflights) {
                const answerPricing = this.pricing(baseline.model, baseline.provider.name);
                const binding = createAiSearchBinding(
                  this.app as any,
                  this.searchPolicy,
                  actor,
                  {
                    runId,
                    planId,
                    consumerPersonaId: agent.id,
                    provider: baseline.provider.name,
                    model: baseline.model,
                  },
                );
                reserveAnswerHold(this.app, actor, {
                  binding,
                  reservedInputTokens: this.limits.maxInputTokens,
                  reservedOutputTokens:
                    baseline.context.manifest.maxOutputTokens,
                  reservedCostMicros: reserveGenerationCost(this.limits.maxInputTokens,
                    baseline.context.manifest.maxOutputTokens, answerPricing),
                  pricingVersion: answerPricing.version,
                  currency: answerPricing.currency,
                  now: this.wall(),
                });
              }
              // Holds must also leave room for every mandatory fixed worker that precedes answers.
              const workerSettings = responding.flatMap(({ agent }) =>
                agent.subAgentPolicy?.mode === "fixed_serial"
                  ? (agent.subAgents ?? []).filter((worker: any) => worker.isEnabled !== false)
                    .map((worker: any) => ({ ...this.route(agent, worker), maxOutputTokens: worker.maxOutputTokens }))
                  : []);
              const workers = workerSettings.length;
              const reserved = runBudgetStatus(this.app, runId);
              const workerTokens = workerSettings.reduce((total, worker) => total + this.limits.maxInputTokens +
                Math.min(this.limits.maxOutputTokens, worker.maxOutputTokens ?? this.limits.maxOutputTokens), 0);
              const workerCost = workerSettings.reduce((total, worker) => total + reserveGenerationCost(
                this.limits.maxInputTokens,
                Math.min(this.limits.maxOutputTokens, worker.maxOutputTokens ?? this.limits.maxOutputTokens),
                this.pricing(worker.model, worker.provider.name)), 0);
              if (
                reserved.calls + workers + (workers ? optionalQueryCalls : 0) >
                  this.limits.maxCalls ||
                reserved.tokens +
                  workerTokens +
                  (workers ? optionalQueryCalls * OP_TOKEN_RESERVATION : 0) >
                  this.limits.maxTotalTokens ||
                reserved.costMicros +
                  workerCost +
                  (workers ? optionalQueryCost : 0) >
                  this.limits.maxCostMicros
              )
                throw new GenerationError("BUDGET_EXCEEDED");
            });
        } catch (error) {
          // The outer transaction rolls every hold back. No hold means no paid search.
          if (
            !(error instanceof GenerationError) ||
            error.code !== "BUDGET_EXCEEDED"
          )
            throw error;
        }
      }
      for (const { agent, decision } of decisions) {
        if (decision.outcome !== "RESPOND") continue;
        this.active(run, actor, start);
        if (!memory && agent.subAgentPolicy?.mode === "fixed_serial") {
          const workers = (agent.subAgents ?? []).filter(
            (w: any) => w.isEnabled !== false,
          );
          if (workers.length > this.limits.maxSubAgents)
            throw new GenerationError("SUBAGENT_LIMIT");
          const privateReports: PrivateReportRef[] = [];
          for (const worker of workers) {
            const report = await this.call(
              run,
              actor,
              agent,
              "subagent",
              start,
              controller.signal,
              worker,
              privateReports,
            );
            if (report.privateSource) privateReports.push(report.privateSource);
          }
        }
        await this.call(
          run,
          actor,
          agent,
          memory ? "memory" : "answer",
          start,
          controller.signal,
          undefined,
          [],
          answerPlans.get(agent.id),
        );
      }
      this.app.transaction(() => {
        this.active(run, actor, start);
        this.app.db
          .prepare(
            "UPDATE app_generation_runs SET state='COMPLETED',completed_at=? WHERE run_id=? AND state='RUNNING'",
          )
          .run(this.wall(), runId);
        this.audit(actor, run.room_id, "GENERATION_COMPLETED", runId);
      });
    } catch (error) {
      if (this.stopped) return;
      const knownCode = (error as any)?.code;
      const code = error instanceof GenerationError ||
        ["CONTEXT_CHANGED", "SEARCH_OUTCOME_UNKNOWN"].includes(knownCode) ||
        (this.options.providers && knownCode === "FORBIDDEN") ? knownCode : "GENERATION_FAILED";
      this.app.transaction(() => {
        const current = this.runRow(runId);
        if (current.state === "CANCELLED") return;
        const unknown =
          current.state === "NEEDS_REVIEW" ||
          this.app.db
            .prepare(
              "SELECT 1 FROM app_provider_calls WHERE run_id=? AND state IN ('DISPATCH_INTENT','OUTCOME_UNKNOWN') LIMIT 1",
            )
            .get(runId);
        const saved = this.app.db
          .prepare(
            "SELECT 1 FROM app_generation_receipts WHERE run_id=? AND message_id IS NOT NULL LIMIT 1",
          )
          .get(runId);
        this.app.db
          .prepare(
            "UPDATE app_provider_calls SET state='OUTCOME_UNKNOWN',reason='COLLECTION_INTERRUPTED' WHERE run_id=? AND state='DISPATCH_INTENT'",
          )
          .run(runId);
        this.app.db
          .prepare(
            "UPDATE app_generation_runs SET state=?,error_code=?,completed_at=? WHERE run_id=?",
          )
          .run(
            unknown ? "NEEDS_REVIEW" : saved ? "PARTIAL" : "FAILED",
            current.state === "NEEDS_REVIEW"
              ? (current.error_code ?? code)
              : code,
            this.wall(),
            runId,
          );
        this.audit(actor, run.room_id, "GENERATION_STOPPED", runId);
      });
    } finally {
      clearTimeout(timer);
      try {
        releaseAnswerHolds(this.app, runId, this.wall());
      } finally {
        // A busy/full database must not strand the in-memory execution lease.
        // Storage failures still propagate; no call or failed COMMIT is replayed.
        this.running.delete(runId);
        this.summaryPlans.delete(runId);
        this.completions.get(runId)?.resolve();
        this.completions.delete(runId);
        const next = this.closing
          ? undefined
          : this.pending.values().next().value;
        if (next) {
          this.pending.delete(next);
          queueMicrotask(() => void this.execute(next).catch(() => {}));
        }
      }
    }
  }
  private async call(
    run: any,
    actor: Actor,
    persona: any,
    purpose: ProviderRequest["purpose"],
    start: number,
    signal: AbortSignal,
    worker?: any,
    privateReports: PrivateReportRef[] = [],
    planId?: string,
    summary?: { candidate: SummaryCandidate; mandatory: { calls: number; tokens: number; costMicros: number } },
  ): Promise<
    ProviderResult & { callId: string; privateSource?: PrivateReportRef; summaryRef?: SummaryRef; summaryReason?: string }
  > {
    const request = JSON.parse(run.request_json);
    const prepared = summary ? {
      context: summary.candidate.context,
      ...this.route(persona),
      binding: {
        ...request.inputBinding,
        multiProvider: !!this.options.providers,
        ...(run.target_message_id ? { excludeMessageId: run.target_message_id } : {}),
        recipient: request.recipient, runId: run.run_id, privateReports,
      },
    } : await this.preflight(
      run,
      actor,
      persona,
      purpose,
      start,
      worker,
      privateReports,
    );
    const { model, provider } = prepared;
    const binding: typeof prepared.binding & {
      contextPlan?: ContextPlan;
      signal?: AbortSignal;
    } = { ...prepared.binding, signal };
    let context = prepared.context;
    if (purpose === "answer") {
      signal.throwIfAborted();
      const accepted = JSON.parse(run.request_json);
      const plan = await prepareContextPlan(
        this.app,
        this.searchPolicy,
        actor,
        {
          runId: run.run_id,
          roomId: run.room_id,
          personaId: persona.id,
          provider: provider.name,
          model,
          planId,
          baseline: context,
          context: accepted.context,
          dateInterpretation: accepted.contextDateInterpretation,
          limits: this.limits,
          signal,
          embeddingProvider: this.options.searchEmbeddingProvider,
          observeSearch: this.options.hooks?.observeContextSearch,
        },
      );
      this.active(run, actor, start);
      signal.throwIfAborted();
      binding.contextPlan = plan;
      context = await this.compiler.compile(
        actor,
        run.room_id,
        persona.id,
        purpose,
        provider.name,
        model,
        worker,
        binding,
      );
    }
    const providerInput = immutable<Omit<ProviderRequest, "signal">>({
      model, purpose,
      systemInstruction: context.systemInstruction,
      contents: context.contents,
      maxOutputTokens: context.manifest.maxOutputTokens,
      ...(context.manifest.thinkingBudget !== undefined ? { thinkingBudget: context.manifest.thinkingBudget } : {}),
      ...(context.manifest.thinkingLevel !== undefined ? { thinkingLevel: context.manifest.thinkingLevel } : {}),
      ...(context.manifest.effort !== undefined ? { effort: context.manifest.effort } : {}),
      structured: purpose === "summary" || purpose === "memory" ||
        (purpose === "answer" && !!context.persona.separationEnabled),
    });
    if (context.manifest.provider !== provider.name || context.manifest.model !== model)
      throw new GenerationError("PROVIDER_BINDING_CHANGED", 409);
    try { provider.validateRequest?.(providerInput); }
    catch (error) {
      throw new GenerationError(error instanceof ProviderError ? error.code : "PROVIDER_REQUEST_UNSUPPORTED", 409);
    }
    this.options.hooks?.afterContext?.();
    const callId = randomUUID();
    const pricing = this.pricing(model, provider.name);
    const reservedInputTokens = this.options.providers ? this.limits.maxInputTokens : context.manifest.estimatedInputTokens;
    if (context.manifest.estimatedInputTokens > reservedInputTokens)
      throw new GenerationError("CONTEXT_LIMIT", 413);
    const reserveCost = reserveGenerationCost(reservedInputTokens,
      context.manifest.maxOutputTokens, pricing);
    this.app.transaction(() => {
      this.active(run, actor, start);
      if (summary && this.app.db.prepare(`SELECT 1 FROM app_provider_calls
        WHERE workspace_id=? AND room_id=? AND purpose='summary'
          AND json_extract(manifest_json,'$.summaryGeneration.sourceDigest')=?
          AND json_extract(manifest_json,'$.summaryGeneration.settingsDigest')=? LIMIT 1`)
        .get(actor.workspaceId, run.room_id, summary.candidate.sourceDigest, summary.candidate.settingsDigest))
        throw new GenerationError("SUMMARY_PREVIOUSLY_ATTEMPTED", 409);
      const used = runBudgetStatus(this.app, run.run_id, {
        excludePlanId: planId,
      });
      if (
        Number(used.calls) + (summary?.mandatory.calls ?? 0) >= this.limits.maxCalls ||
        Number(used.tokens) +
          (summary?.mandatory.tokens ?? 0) +
          reservedInputTokens +
          context.manifest.maxOutputTokens >
          this.limits.maxTotalTokens ||
        used.costMicros + (summary?.mandatory.costMicros ?? 0) + reserveCost > this.limits.maxCostMicros
      )
        throw new GenerationError("BUDGET_EXCEEDED");
      this.app.db
        .prepare(
          `INSERT INTO app_provider_calls(workspace_id,room_id,run_id,call_id,ordinal,persona_id,purpose,worker_id,provider,model,state,owner_id,manifest_json,manifest_digest,reserved_input_tokens,reserved_output_tokens,reserved_cost_micros,pricing_version,usage_state,usage_json,reserved_at) VALUES(?,?,?,?,?,?,?,?,?,?,'RESERVED',?,?,?,?,?,?,?,'UNKNOWN',?,?)`,
        )
        .run(
          run.workspace_id,
          run.room_id,
          run.run_id,
          callId,
          used.providerCalls + 1,
          persona.id,
          purpose,
          worker?.id ?? null,
          provider.name,
          model,
          this.owner,
          stable(context.manifest),
          context.fingerprint,
          reservedInputTokens,
          context.manifest.maxOutputTokens,
          reserveCost,
          pricing.version,
          this.options.providers ? stable({ completeness: "UNKNOWN", pricingSnapshot: pricing }) : null,
          this.wall(),
        );
      if (planId) consumeAnswerHold(this.app, planId, callId, this.wall());
      // Persist input dependencies with the call reservation, including calls
      // whose later dispatch outcome is unknown or whose collection is interrupted.
      for (const ref of context.manifest.summaries ?? []) {
        this.app.db.prepare(`INSERT INTO app_rolling_summary_uses
          (workspace_id,room_id,call_id,summary_id,version,body_digest,source_digest,created_at)
          VALUES(?,?,?,?,?,?,?,?)`).run(actor.workspaceId, run.room_id, callId,
            ref.summaryId, ref.version, ref.digest, ref.sourceDigest, this.wall());
      }
    });
    // Compile again immediately before send; reference changes/ACL changes invalidate prepared bytes.
    const fresh = summary
      ? await this.compiler.compileSummaryCandidate(actor, run.room_id, persona.id,
        provider.name, model, binding, summary.candidate)
      : await this.compiler.compile(
      actor,
      run.room_id,
      persona.id,
      purpose,
      provider.name,
      model,
      worker,
      binding,
    );
    if (fresh.fingerprint !== context.fingerprint)
      throw new GenerationError("CONTEXT_CHANGED", 409);
    this.options.hooks?.beforeIntentCommit?.();
    await this.withManifest(
      actor,
      context,
      () =>
        this.app.transaction(() => {
          this.active(run, actor, start);
          this.policy.assert(
            immutable(actor),
            "SEND_TO_PROVIDER",
            immutable({
              workspaceId: actor.workspaceId,
              roomId: run.room_id,
              personaId: persona.id,
              provider: provider.name,
            }),
          );
          if (this.policy.revision(actor) !== context.manifest.aclRevision)
            throw new GenerationError("AUTHORIZATION_CHANGED", 409);
          this.verifyManifest(actor, context);
          this.pricing(model, provider.name);
          const result = this.app.db
            .prepare(
              "UPDATE app_provider_calls SET state='DISPATCH_INTENT',dispatched_at=? WHERE call_id=? AND state='RESERVED' AND owner_id=? AND provider=? AND model=? AND manifest_digest=?",
            )
            .run(this.wall(), callId, this.owner, provider.name, model, context.fingerprint);
          if (Number(result.changes) !== 1)
            throw new GenerationError("CALL_CONFLICT", 409);
        }),
      signal,
    );
    // A throwing/lost COMMIT acknowledgement produces no permit and no HTTP call.
    this.options.hooks?.afterIntentCommit?.();
    let result: ProviderResult;
    let dispatched = false;
    try {
      const pending = await this.withManifest(
        actor,
        context,
        () => {
          this.active(run, actor, start);
          if (this.closing || this.wall() > run.dispatch_before)
            throw new GenerationError("DISPATCH_EXPIRED");
          this.policy.assert(
            immutable(actor),
            "SEND_TO_PROVIDER",
            immutable({
              workspaceId: actor.workspaceId,
              roomId: run.room_id,
              personaId: persona.id,
              provider: provider.name,
            }),
          );
          if (this.policy.revision(actor) !== context.manifest.aclRevision)
            throw new GenerationError("AUTHORIZATION_CHANGED");
          this.verifyManifest(actor, context);
          this.pricing(model, provider.name);
          const permit = this.app.db.prepare(`SELECT 1 FROM app_provider_calls
            WHERE call_id=? AND owner_id=? AND state='DISPATCH_INTENT' AND provider=? AND model=? AND manifest_digest=?`)
            .get(callId, this.owner, provider.name, model, context.fingerprint);
          if (!permit) throw new GenerationError("CALL_CONFLICT", 409);
          dispatched = true;
          return { response: provider.generate({ ...providerInput, signal }) };
        },
        signal,
      );
      result = await pending.response;
    } catch (error) {
      if (!dispatched) throw error;
      if (this.stopped) throw new GenerationError("SERVER_STOPPED");
      this.app.transaction(() => {
        this.app.db
          .prepare(
            "UPDATE app_provider_calls SET state='OUTCOME_UNKNOWN',reason='TRANSPORT_OUTCOME_UNKNOWN',completed_at=? WHERE call_id=? AND state='DISPATCH_INTENT'",
          )
          .run(this.wall(), callId);
      });
      throw new GenerationError("PROVIDER_OUTCOME_UNKNOWN");
    }
    if (this.stopped) throw new GenerationError("SERVER_STOPPED");
    this.options.hooks?.afterProvider?.();
    this.options.hooks?.afterProviderResponse?.();
    // Collection capability belongs only to this started call; authorization is not needed to retain usage.
    let segments: any[] = [];
    let failure: string | undefined;
    const version = result.modelVersion;
    const versionMismatch = this.options.providers && result.finish !== "REJECTED" &&
      (version !== model && !(provider.name === "google" && version?.startsWith(model + "-") &&
        /^\d{3}$/.test(version.slice(model.length + 1))));
    if (versionMismatch) {
      // A different (or absent) response version cannot be priced at this model's tariff.
      result = { ...result, text: "", finish: "INCOMPLETE",
        usage: { ...result.usage, completeness: result.usage?.completeness === "UNKNOWN" ? "UNKNOWN" : "PARTIAL" } };
    }
    let summaryValidation: ReturnType<typeof validateSummaryOutput> | undefined;
    try {
      if (versionMismatch) throw new GenerationError("MODEL_VERSION_MISMATCH");
      if (result.finish !== "STOP")
        throw new GenerationError(
          result.finish === "REJECTED"
            ? "PROVIDER_REJECTED"
            : result.finish === "SAFETY"
              ? "PROVIDER_SAFETY"
              : "INCOMPLETE_OUTPUT",
        );
      if (purpose === "answer" || purpose === "memory")
        segments = outputSegments(
          result.text,
          purpose === "memory",
          context.persona.separationEnabled,
        );
      if (summary) summaryValidation = validateSummaryOutput(summary.candidate, result.text);
      if (purpose === "subagent") {
        if (
          typeof result.text !== "string" ||
          !result.text.trim() ||
          result.text.length > 32768
        )
          throw new GenerationError("INVALID_OUTPUT");
        segments = [
          {
            channel: "debug_thoughts",
            visibility: "developer_only",
            content: result.text,
          },
        ];
      }
      await this.withManifest(
        actor,
        context,
        () => {
          this.active(run, actor, start);
          this.assert(actor, "READ_CONVERSATION", run.room_id);
          if (this.wall() > run.collect_before)
            throw new GenerationError("COLLECTION_EXPIRED");
          if (this.policy.revision(actor) !== context.manifest.aclRevision)
            throw new GenerationError("AUTHORIZATION_CHANGED");
          this.verifyManifest(actor, context);
        },
        signal,
      );
    } catch (error) {
      failure =
        error instanceof GenerationError ? error.code : "OUTPUT_NOT_AUTHORIZED";
    }
    if (
      result.usage?.completeness === "COMPLETE" &&
      [
        result.usage.inputTokens,
        result.usage.outputTokens,
        result.usage.totalTokens,
      ].some((value) => !Number.isSafeInteger(value) || Number(value) < 0)
    )
      result = {
        ...result,
        usage: { ...result.usage, completeness: "PARTIAL" },
      };
    const usage = result.usage;
    const validUsage =
      usage &&
      ["UNKNOWN", "PARTIAL", "COMPLETE"].includes(usage.completeness) &&
      [
        "inputTokens",
        "outputTokens",
        "thoughtsTokens",
        "cachedInputTokens",
        "cacheCreationInputTokens",
        "cacheCreation1hInputTokens",
        "includedReasoningTokens",
        "totalTokens",
      ].every(
        (k) =>
          (usage as any)[k] === undefined ||
          (Number.isSafeInteger((usage as any)[k]) && (usage as any)[k] >= 0),
      );
    if (!validUsage) {
      failure = "INVALID_USAGE";
      result = {
        ...result,
        usage: { completeness: "UNKNOWN", semantics: "invalid-provider-usage" },
      };
    }
    const mixed = !!this.options.providers;
    if (mixed && ((result.usage.inputTokens ?? 0) > reservedInputTokens ||
        (result.usage.outputTokens ?? 0) + (result.usage.thoughtsTokens ?? 0) > context.manifest.maxOutputTokens))
      result = { ...result, usage: { ...result.usage, completeness: "PARTIAL" } };
    const actual = confirmedGenerationCost(result.usage, pricing);
    if (actual === null && result.usage.completeness === "COMPLETE")
      result = { ...result, usage: { ...result.usage, completeness: "PARTIAL" } };
    if (mixed && actual === null && !failure)
      failure = "USAGE_INCOMPLETE";
    // Preserve provider observations in the existing JSON receipt; old rows stay unknown.
    // No schema change or fabricated backfill is needed for additional receipt metadata.
    const recordedUsage = { ...result.usage,
      modelProvenance: {
        requestedModel: model,
        modelVersion: result.modelVersion ?? null,
        responseId: result.responseId ?? null,
        providerFinishReason: result.providerFinishReason ?? null,
      },
      pricingSnapshot: pricing,
      costBasis: result.usage.cachedInputTokens && pricing.cachedInputMicrosPerMillion === undefined
        ? "CONSERVATIVE_CACHE_UNDISCOUNTED" : "TOKEN_USAGE_ESTIMATE",
    };
    let privateSource: PrivateReportRef | undefined;
    let summaryRef: SummaryRef | undefined;
    let summaryReason = summaryValidation?.reason;
    let collectionError: string | undefined;
    this.options.hooks?.beforeResultCommit?.();
    const commitCollection = () =>
      this.app.transaction(() => {
        const call = this.app.db
          .prepare(
            "SELECT state,owner_id FROM app_provider_calls WHERE call_id=?",
          )
          .get(callId) as any;
        if (call.state !== "DISPATCH_INTENT" || call.owner_id !== this.owner)
          throw new GenerationError("CALL_CONFLICT", 409);
        let message: any;
        if (!failure) {
          try {
            this.active(run, actor, start);
            this.assert(actor, "READ_CONVERSATION", run.room_id);
            if (this.policy.revision(actor) !== context.manifest.aclRevision)
              throw new GenerationError("AUTHORIZATION_CHANGED");
            this.verifyManifest(actor, context);
          } catch (error) {
            failure =
              error instanceof GenerationError
                ? error.code
                : "OUTPUT_NOT_AUTHORIZED";
          }
        }
        if (!failure && run.target_message_id && purpose !== "subagent" && purpose !== "summary") {
          const target = this.app.db
            .prepare(
              "SELECT current_revision,persona_id,deleted_at FROM messages WHERE workspace_id=? AND room_id=? AND message_id=?",
            )
            .get(actor.workspaceId, run.room_id, run.target_message_id) as any;
          if (!target || target.deleted_at !== null) failure = "TARGET_DELETED";
          else if (target.persona_id !== persona.id)
            failure = "OUTPUT_NOT_AUTHORIZED";
          else if (
            Number(target.current_revision) !==
            JSON.parse(run.request_json).expectedRevision
          )
            failure = "REVISION_CONFLICT";
        }
        if (!failure && segments.length) {
          if (run.target_message_id && purpose !== "subagent")
            message = this.repository.appendRevision(
              actor,
              run.room_id,
              run.target_message_id,
              {
                expectedRevision: JSON.parse(run.request_json).expectedRevision,
                segments,
                reason: "regeneration",
              },
            );
          else
            message = this.repository.appendMessage(actor, run.room_id, {
              role: "model",
              personaId: persona.id,
              segments,
              reason: purpose,
            });
        }
        if (message && purpose === "subagent") {
          const segment = this.app.db
            .prepare(
              "SELECT segment_id,digest FROM message_segments WHERE workspace_id=? AND room_id=? AND message_id=? AND revision=? AND channel='debug_thoughts'",
            )
            .get(
              actor.workspaceId,
              run.room_id,
              message.id,
              message.revision,
            ) as any;
          privateSource = {
            messageId: message.id,
            revision: message.revision,
            revisionId: message.revisionId,
            segmentId: segment.segment_id,
            digest: segment.digest,
          };
        }
        this.app.db
          .prepare(
            "UPDATE app_provider_calls SET state=?,usage_state=?,usage_json=?,actual_cost_micros=?,reason=?,completed_at=?,response_digest=? WHERE call_id=?",
          )
          .run(
            failure
              ? result.finish === "REJECTED"
                ? "REJECTED"
                : result.finish === "STOP" && !(mixed && ["INVALID_USAGE", "USAGE_INCOMPLETE"].includes(failure))
                  ? "DISCARDED"
                  : "INVALID"
              : "COMPLETED",
            result.usage.completeness,
            stable(recordedUsage),
            actual,
            failure ?? null,
            this.wall(),
            summaryValidation?.bodyDigest ?? digest(result.text ?? ""),
            callId,
          );
        this.app.db
          .prepare(
            "INSERT INTO app_generation_receipts VALUES(?,?,?,?,?,?,?,?)",
          )
          .run(
            run.workspace_id,
            run.room_id,
            run.run_id,
            callId,
            message?.id ?? null,
            message?.revision ?? null,
            failure ?? "COMPLETED",
            this.wall(),
          );
        if (summary && !failure) {
          // Transient provenance or authorization failures are receipts, not
          // permanent structural rejection records for this source set.
          const validation = summaryValidation ?? { reason: "SUMMARY_INVALID_OUTPUT" };
          summaryReason = validation.reason;
          summaryRef = persistSummary(this.app, summary.candidate, validation, {
            actor, roomId: run.room_id, personaId: persona.id, runId: run.run_id,
            callId, provider: provider.name, model, now: this.wall(),
          });
          if (validation.reason && !failure) {
            this.app.db.prepare("UPDATE app_provider_calls SET state='INVALID',reason=? WHERE call_id=?")
              .run(validation.reason, callId);
            this.app.db.prepare("UPDATE app_generation_receipts SET status=? WHERE call_id=?")
              .run(validation.reason, callId);
          }
        }
        const totals = runBudgetStatus(this.app, run.run_id);
        if (
          totals.costMicros > this.limits.maxCostMicros ||
          Number(totals.tokens) > this.limits.maxTotalTokens
        )
          collectionError = "ACTUAL_BUDGET_EXCEEDED";
        else if (result.usage.completeness !== "COMPLETE")
          collectionError = "USAGE_INCOMPLETE";
        if (message && !failure && !collectionError && purpose === "memory")
          captureExports(
            this.app,
            this.policy,
            actor,
            callId,
            context.manifest,
          );
        this.audit(actor, run.room_id, "PROVIDER_RESULT_RECORDED", callId);
      });
    if (failure) commitCollection();
    else {
      let commitStarted = false;
      try {
        await this.withManifest(
          actor,
          context,
          () => {
            commitStarted = true;
            commitCollection();
          },
          signal,
        );
      } catch (error) {
        // A validation failure discards output, while a failed storage transaction is never replayed.
        if (commitStarted) throw error;
        failure =
          error instanceof GenerationError
            ? error.code
            : "OUTPUT_NOT_AUTHORIZED";
        commitCollection();
      }
    }
    this.options.hooks?.afterResultCommit?.();
    if (failure) throw new GenerationError(failure);
    if (collectionError) throw new GenerationError(collectionError);
    return { ...result, callId, ...(privateSource ? { privateSource } : {}),
      ...(summaryRef ? { summaryRef } : {}), ...(summaryReason ? { summaryReason } : {}) };
  }
}
