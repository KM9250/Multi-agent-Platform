import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { AppDatabase } from "../../../server/app-data/db.ts";
import { AuthorizationPolicy, PUBLIC_USER_OPERATIONS } from "../../../server/auth/authorization.ts";
import { ConversationRepository } from "../../../server/app-data/repository.ts";
import { GenerationCoordinator } from "../../../server/generation/coordinator.ts";
import { selectHistory, speakerOf } from "../../../server/generation/history-selection.ts";
import { FakeProvider, GeminiProvider, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "../../../server/generation/provider.ts";
import { DEFAULT_GENERATION_LIMITS, type GenerationLimits, type Pricing } from "../../../server/generation/types.ts";
import type { ContextSearchObservation } from "../../../server/generation/context-plan.ts";
import { createAiSearchBinding } from "../../../server/search/ai-binding.ts";
import { searchAiContext, type AiSearchResponse } from "../../../server/search/service.ts";
import { acquireActiveIndex, requestIndexUpdate, shutdownIndexWorkers } from "../../../server/search/index.ts";
import { configureSearchProfile } from "../../../server/search/profile.ts";
import { buildDenseIndex } from "../../../server/search/dense.ts";
import { GoogleEmbeddingProvider, spaceId, unitVector, type EmbeddingProvider } from "../../../server/search/embedding.ts";
import { releaseAnswerHolds, reserveAnswerHold } from "../../../server/generation/search-budget.ts";
import { SearchSources } from "../../../server/search/sources.ts";
import { registerHandwrittenNote, scanVault, MEMORY_SETTLE_MS } from "../../../server/memory/importer.ts";
import { registerVault, setVaultPaused } from "../../../server/memory/vault.ts";
import { getGeminiModelCapability, type GeminiThinkingLevel } from "../../../shared/model-capabilities.ts";
import type { SourceRef, SearchCitation } from "../../../shared/search-sources.ts";
import type { EvalCase, EvalScenario, ResolvedFixtureSource, ResolvedGold } from "./types.ts";
import { resolveGold } from "./dataset.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const save = (path: string, value: unknown) => { const temp = path + ".tmp"; writeFileSync(temp, json(value), { mode: 0o600 }); renameSync(temp, path); };
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
export interface TrialArm { memoryMode: "lexical" | "hybrid"; summaryMode: "off" | "auto"; decision?: boolean; worker?: boolean }
export interface TrialOptions {
  case: EvalCase; scenario: EvalScenario; trialId: string; scenarioRoot: string;
  mode: "synthetic" | "live"; model: string; pricing: Pricing;
  arm: TrialArm; thinkingBudget?: number; thinkingLevel?: GeminiThinkingLevel; expectedModelVersions?: string[]; limits?: Partial<GenerationLimits>;
  fetch?: typeof fetch; provider?: ProviderAdapter; embeddingProvider?: EmbeddingProvider;
  embeddingPriceMicrosPerThousandTokens?: number;
  /** Stop gate is checked before any new operation, including diagnostic fallback. */
  assertCanDispatch?: () => void;
  onProviderError?: (reason: "TRANSPORT_OUTCOME_UNKNOWN") => void;
  onModelIdentityError?: (reason: "MODEL_VERSION_MISSING" | "MODEL_VERSION_MISMATCH") => void;
  /** Primary comparison removes only generated turn messages using ordinary delete semantics. */
  continuedConversation?: boolean;
  diagnostics?: boolean;
}
export interface TrialSupply {
  via: "search" | "history" | "summary"; text: string;
  ref?: SourceRef; start?: number; end?: number; alias?: string;
  summaryId?: string; sourceRefs?: SourceRef[];
}
export interface TrialArtifact {
  contract: "mem3-trial-v1"; trialId: string; caseId: string; scenarioId: string;
  category: EvalCase["category"]; split: EvalCase["split"]; mode: "synthetic" | "live";
  arm: TrialArm; model: string; thinkingBudget?: number; thinkingLevel?: GeminiThinkingLevel; referenceTime: string; timeZone: string;
  status: string; errorCode?: string; runId: string; answer: string; answerHash: string;
  inputDigest: string; inputDigestKind: "fixture-prefix-v1"; rawHistoryDigest: string;
  settingsDigest: string; comparison: "fixed_prefix" | "continued_conversation";
  resolvedSources: ResolvedFixtureSource[];
  resolvedGold?: ResolvedGold;
  searches: Array<{ target: "memory" | "archive"; request: ContextSearchObservation["request"]; actual: AiSearchResponse;
    diagnostic?: AiSearchResponse; diagnosticRunId?: string; diagnosticError?: string; diagnosticMs?: number;
    binding: Omit<ContextSearchObservation["binding"], "signature"> }>;
  supplied: TrialSupply[];
  providerInputs: Array<Omit<ProviderRequest, "signal"> & { digest: string }>;
  providerOutputs: Array<ProviderResult & { purpose: string; requestedModel: string; modelVerification?: "MATCH" | "MISSING" | "MISMATCH" }>;
  providerCalls: any[]; generationReceipts: any[]; searchOperations: any[];
  diagnosticOperationIds: string[]; indexOperationIds: string[];
  summaryRows: any[]; receipt: any;
  elapsedMs: number; e2eMs: number; indexMs: number; startedAt: string; completedAt: string;
  environment: { root: string; database: string; vault: string };
}
interface EnvironmentState {
  contract: "mem3-isolated-environment-v1"; scenarioId: string; arm: TrialArm; mode: string; model: string;
  actor: { actorId: string; workspaceId: string }; roomId: string; personaId: string;
  sourceIds: Record<string, string>; completedTrials: Record<string, string>;
  corrected: boolean; scenarioDigest: string; fixedPrefix: boolean; settingsDigest: string;
}

/** Deliberately non-semantic mock: Gold and scoring labels are never consulted. */
export function syntheticResponse(request: ProviderRequest): ProviderResult {
  let text = "合成実行の構造検証です。モデル品質は未評価です。";
  if (request.purpose === "decision") text = "RESPOND";
  else if (request.purpose === "summary") {
    const input = request.contents.flatMap(c => c.parts).filter((p): p is { text: string } => "text" in p)
      .map(p => { try { return JSON.parse(p.text); } catch { return null; } }).find(p => p?.type === "MAP_SUMMARY_INPUT");
    const sources = input?.sources ?? [];
    text = JSON.stringify({ items: sources.length ? sources.slice(0, 16).map((s: any) => ({ kind: "context",
      text: (s.segments?.map((x: any) => x.content).join("\n") || "合成要約").slice(0, 45), sourceAliases: [s.alias] }))
      : [{ kind: "context", text: "合成要約の構造検証です。", sourceAliases: ["H1"] }] });
  } else if (request.structured) text = JSON.stringify({ public_message: text });
  const inputTokens = Math.ceil(Buffer.byteLength(request.systemInstruction + JSON.stringify(request.contents)) / 3);
  const outputTokens = Math.ceil(Buffer.byteLength(text) / 3);
  return { text, finish: "STOP", usage: { completeness: "COMPLETE", inputTokens, outputTokens,
    totalTokens: inputTokens + outputTokens, semantics: "synthetic UTF8 bytes/3; not real Provider Usage" } };
}
function syntheticEmbedding(): EmbeddingProvider {
  return { spaceId, async embed({ text, signal }) { signal.throwIfAborted(); const v = new Array(768).fill(0);
    for (const char of text) v[char.charCodeAt(0) % v.length]++;
    return { vector: unitVector(v), usage: { completeness: "COMPLETE", unit: "input_token", quantity: Math.ceil(Buffer.byteLength(text) / 3) } }; } };
}
function safeId(value: string) { return "mem_" + hash(value).slice(0, 30); }
function originalRefs(app: AppDatabase, state: EnvironmentState): ResolvedFixtureSource[] {
  const sources: ResolvedFixtureSource[] = [];
  for (const [logicalId, id] of Object.entries(state.sourceIds)) {
    const memory = app.db.prepare("SELECT * FROM memory_documents WHERE note_id=?").get(id);
    if (memory) {
      const note = new SearchSources(app, new AuthorizationPolicy(app), state.actor, state.roomId).read({ target: "memory", workspaceId: state.actor.workspaceId,
        roomId: state.roomId, noteId: id, version: Number(memory.version), fileDigest: String(memory.digest), bodyDigest: String(memory.body_digest) });
      sources.push({ logicalId, revision: note.ref.version, ref: note.ref, text: note.text });
    } else {
      for (const row of app.db.prepare(`SELECT s.*,r.revision_id FROM message_segments s JOIN message_revisions r
        USING(workspace_id,room_id,message_id,revision) WHERE s.message_id=? AND s.visibility='public' ORDER BY s.revision`).all(id)) {
        const ref: SourceRef = { target: "archive", workspaceId: state.actor.workspaceId, roomId: state.roomId,
          messageId: id, revisionId: String(row.revision_id), segmentId: String(row.segment_id), segmentDigest: String(row.digest), version: Number(row.revision) };
        sources.push({ logicalId, revision: ref.version, ref, text: String(row.content) });
      }
    }
  }
  return sources;
}
async function setup(options: TrialOptions) {
  const root = resolve(options.scenarioRoot); mkdirSync(root, { recursive: true, mode: 0o700 });
  if (lstatSync(root).isSymbolicLink()) throw new Error("EVALUATION_ENVIRONMENT_SYMLINK");
  const statePath = join(root, "environment.json"), databaseRoot = join(root, "app"), vault = join(root, "vault");
  const prior: EnvironmentState | undefined = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : undefined;
  if (!prior && readdirSync(root).length) throw new Error("EVALUATION_ENVIRONMENT_ALREADY_EXISTS");
  const settingsDigest = hash(JSON.stringify({ model: options.model, mode: options.mode, arm: options.arm,
    thinkingBudget: options.thinkingBudget, thinkingLevel: options.thinkingLevel, expectedModelVersions: options.expectedModelVersions, pricing: options.pricing, embeddingPrice: options.embeddingPriceMicrosPerThousandTokens,
    limits: options.limits, historyWindow: options.case.execution.historyWindow, pinFirstMessage: options.case.execution.pinFirstMessage,
    persona: options.case.execution.persona, contextMode: options.case.execution.context.mode }));
  if (prior && (prior.contract !== "mem3-isolated-environment-v1" || prior.scenarioDigest !== hash(JSON.stringify(options.scenario)) ||
    prior.model !== options.model || prior.mode !== options.mode || JSON.stringify(prior.arm) !== JSON.stringify(options.arm) ||
    prior.fixedPrefix !== !options.continuedConversation || prior.settingsDigest !== settingsDigest)) throw new Error("EVALUATION_ENVIRONMENT_BINDING_MISMATCH");
  if (!prior && existsSync(join(databaseRoot, "app-data.sqlite"))) throw new Error("EVALUATION_ENVIRONMENT_ALREADY_EXISTS");
  const app = new AppDatabase({ root: databaseRoot }), policy = new AuthorizationPolicy(app), repository = new ConversationRepository(app, policy);
  if (prior) return { app, policy, repository, state: prior, statePath, root, vault };
  const actor = { actorId: options.case.execution.actor, workspaceId: "mem3-evaluation-workspace" };
  app.db.prepare("INSERT INTO workspaces VALUES(?,1)").run(actor.workspaceId);
  app.db.prepare("INSERT INTO principals VALUES(?,?,1)").run(actor.actorId, actor.workspaceId);
  for (const operation of PUBLIC_USER_OPERATIONS) policy.grant(actor.actorId, actor.workspaceId, operation);
  const room = repository.createRoom(actor, { title: options.scenario.title }, { roomId: "room-" + safeId(options.scenario.id) });
  const persona = repository.createPersona(actor, room.id, { name: options.case.execution.persona, model: options.model,
    systemInstruction: "日本語で、渡された会話と資料だけを根拠に回答してください。提案と確定事項、否定、例外、数値、単位、発言者、実際の日時を区別してください。根拠が足りないときは確認質問または回答保留をしてください。",
    contextMode: options.case.execution.context.mode ?? "auto", summaryMode: options.arm.summaryMode,
    historyWindow: options.case.execution.historyWindow, pinFirstMessage: options.case.execution.pinFirstMessage,
    ...(options.thinkingBudget === undefined ? {} : { thinkingBudget: options.thinkingBudget }),
    ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
    ...(options.arm.worker ? { subAgentPolicy: { mode: "fixed_serial" }, subAgents: [{ id: "eval-worker", name: "根拠確認担当", provider: options.mode === "synthetic" ? "synthetic" : "google", model: options.model,
      systemInstruction: "資料の否定、例外、期限を確認してください。", isEnabled: true, ...(options.thinkingBudget === undefined ? {} : { thinkingBudget: options.thinkingBudget }), ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }) }] } : {}),
  }, { personaId: "persona-" + safeId(options.scenario.id) });
  const scope = { roomId: room.id, personaId: persona.id, visibility: "room_shared" };
  for (const operation of ["READ_MEMORY", "REVIEW_MEMORY", "PUBLISH_MEMORY", "RETRACT_MEMORY", "CHANGE_MEMORY_SCOPE"]) policy.grant(actor.actorId, actor.workspaceId, operation, scope);
  policy.grant(actor.actorId, actor.workspaceId, "MANAGE_VAULT");
  mkdirSync(vault, { mode: 0o700 }); registerVault(app, vault); setVaultPaused(app, false);
  const state: EnvironmentState = { contract: "mem3-isolated-environment-v1", scenarioId: options.scenario.id, scenarioDigest: hash(JSON.stringify(options.scenario)),
    arm: copy(options.arm), model: options.model, mode: options.mode, actor, roomId: room.id, personaId: persona.id,
    sourceIds: {}, completedTrials: {}, corrected: false, fixedPrefix: !options.continuedConversation, settingsDigest };
  try {
    for (const source of options.scenario.sources) {
      if (source.target === "memory") {
        if (source.revision !== (source.previousText ? 2 : 1)) throw new Error("FIXTURE_MEMORY_REVISION_UNSUPPORTED");
        const noteId = safeId(source.logicalId), relativePath = noteId + ".md";
        const markdown = `---\nmap_id: "${noteId}"\nkind: "episodic"\nscope_hint: "room_shared"\n---\n${source.previousText ?? source.text}`;
        writeFileSync(join(vault, relativePath), markdown, { mode: 0o600 });
        await registerHandwrittenNote(app, policy, actor, { roomId: room.id, personaId: persona.id, scope: "room_shared", noteId, relativePath,
          expectedDigest: hash(markdown), requestId: noteId, trusted: true });
        state.sourceIds[source.logicalId] = noteId;
        if (source.previousText) {
          writeFileSync(join(vault, relativePath), markdown.slice(0, markdown.length - source.previousText.length) + source.text, { mode: 0o600 });
          await scanVault(app); await delay(MEMORY_SETTLE_MS + 20); await scanVault(app);
        }
      } else {
        const message = repository.appendMessage(actor, room.id, { messageId: "message-" + safeId(source.logicalId), role: "user",
          content: source.previousText ?? source.text, occurredAt: Date.parse(source.recordedAt) });
        if (source.previousText) repository.correctMessage(actor, room.id, message.id, { expectedRevision: 1, content: source.text });
        if ((source.previousText ? 2 : 1) !== source.revision) throw new Error("FIXTURE_ARCHIVE_REVISION_UNSUPPORTED");
        state.sourceIds[source.logicalId] = message.id;
      }
    }
    if (options.arm.memoryMode === "hybrid") configureSearchProfile(app, actor, room.id, {
      personaId: persona.id, scopes: ["room_shared"], purposes: ["DOCUMENT_EMBEDDING", "QUERY_EMBEDDING"],
      maxCalls: 1000, maxTokens: 1_000_000, maxCostMicros: Math.min(options.limits?.maxCostMicros ?? DEFAULT_GENERATION_LIMITS.maxCostMicros, 1_000_000),
      priceMicrosPerThousandTokens: options.embeddingPriceMicrosPerThousandTokens ?? 150,
      aiContext: { queryEmbedding: true, consumerPersonaIds: [persona.id], currency: options.pricing.currency },
    });
    save(statePath, state);
    return { app, policy, repository, state, statePath, root, vault };
  } catch (error) { app.close(); throw error; }
}

function safeError(error: unknown): string {
  const code = String((error as any)?.code ?? (error as any)?.message ?? "EVALUATION_ERROR");
  return /^[A-Z_a-z0-9: -]{1,120}$/.test(code) ? code : "EVALUATION_ERROR";
}
function refFromSegment(app: AppDatabase, state: EnvironmentState, messageId: string, revision: number, segmentId: string): SearchCitation {
  const row = app.db.prepare("SELECT s.*,r.revision_id FROM message_segments s JOIN message_revisions r USING(workspace_id,room_id,message_id,revision) WHERE s.message_id=? AND s.revision=? AND s.segment_id=?")
    .get(messageId, revision, segmentId)!;
  if (!row) throw new Error("SUPPLIED_SOURCE_UNAVAILABLE");
  return { target: "archive", workspaceId: state.actor.workspaceId, roomId: state.roomId, messageId, version: revision,
    revisionId: String(row.revision_id), segmentId, segmentDigest: String(row.digest), start: 0, end: String(row.content).length };
}
/** Runs only a saved, explicitly chosen evaluation arm. No Gold is passed to any Provider. */
export async function executeTrial(options: TrialOptions): Promise<TrialArtifact> {
  if (options.mode !== "synthetic" && options.mode !== "live") throw new Error("EXPLICIT_EXECUTION_MODE_REQUIRED");
  if (options.mode === "live" && !options.provider && !process.env.GEMINI_API_KEY) throw new Error("PROVIDER_KEY_UNAVAILABLE");
  const f = await setup(options), { app, policy, repository, state } = f;
  const artifactPath = join(f.root, safeId(options.trialId) + ".json");
  const priorCallIds = new Set(app.db.prepare("SELECT call_id FROM app_provider_calls").all().map(r => String(r.call_id)));
  const priorOperationIds = new Set(app.db.prepare("SELECT operation_id FROM search_operations").all().map(r => String(r.operation_id)));
  let generation: GenerationCoordinator | undefined;
  const providerInputs: TrialArtifact["providerInputs"] = [], providerOutputs: TrialArtifact["providerOutputs"] = [];
  let identityFailure: "MODEL_VERSION_MISSING" | "MODEL_VERSION_MISMATCH" | undefined;
  const expectedVersions = options.expectedModelVersions ?? (options.mode === "live" && getGeminiModelCapability(options.model) ? [options.model] : undefined);
  const assertDispatch = () => { if (identityFailure) throw new Error(identityFailure); options.assertCanDispatch?.(); };
  try {
    if (state.completedTrials[options.trialId]) return JSON.parse(readFileSync(state.completedTrials[options.trialId], "utf8"));
    if (options.case.checkpoint === "initial" && Object.keys(state.completedTrials).length) throw new Error("SUMMARY_INITIAL_ENVIRONMENT_NOT_EMPTY");
    if (["reuse", "corrected"].includes(options.case.checkpoint ?? "") && !Object.keys(state.completedTrials).length) throw new Error("SUMMARY_PREVIOUS_CHECKPOINT_REQUIRED");
    if (options.case.checkpoint === "corrected" && !state.corrected) {
      const correction = options.scenario.correction;
      if (!correction) throw new Error("FIXTURE_CORRECTION_REQUIRED");
      const sourceId = state.sourceIds[correction.logicalId], current = repository.getMessage(state.actor, state.roomId, sourceId);
      if (current.revision === correction.fromRevision) repository.correctMessage(state.actor, state.roomId, sourceId, { expectedRevision: correction.fromRevision, content: correction.text });
      else if (current.revision !== correction.toRevision || current.segments.map(s => s.content).join("\n") !== correction.text)
        throw new Error("FIXTURE_CORRECTION_STATE_MISMATCH");
      state.corrected = true; save(f.statePath, state);
    }
    const inner: ProviderAdapter = options.provider ?? (options.mode === "synthetic" ? new FakeProvider(syntheticResponse)
      : new GeminiProvider({ apiKey: process.env.GEMINI_API_KEY!, allowedModels: [options.model], fetch: options.fetch }));
    if (!inner.supports(options.model)) throw new Error("MODEL_NOT_ALLOWED");
    if(inner.validateGenerationSettings)inner.validateGenerationSettings(options.model,{thinkingBudget:options.thinkingBudget,thinkingLevel:options.thinkingLevel,maxOutputTokens:options.limits?.maxOutputTokens??DEFAULT_GENERATION_LIMITS.maxOutputTokens});
    else inner.validateThinkingBudget?.(options.model, options.thinkingBudget);
    const provider: ProviderAdapter = { name: inner.name, available: inner.available, supports: inner.supports.bind(inner),
      validateThinkingBudget: inner.validateThinkingBudget?.bind(inner), validateGenerationSettings: inner.validateGenerationSettings?.bind(inner), async generate(request) {
        assertDispatch();
        const { signal, ...input } = request;
        providerInputs.push({ ...copy(input), digest: hash(JSON.stringify(input)) });
        let output: ProviderResult;
        try { output = await inner.generate(request); }
        catch (error) { options.onProviderError?.("TRANSPORT_OUTCOME_UNKNOWN"); throw error; }
        const modelVerification = expectedVersions ? !output.modelVersion ? "MISSING" as const : expectedVersions.includes(output.modelVersion) ? "MATCH" as const : "MISMATCH" as const : undefined;
        providerOutputs.push({ ...copy(output), purpose: request.purpose, requestedModel: request.model, ...(modelVerification ? { modelVerification } : {}) });
        if (output.finish !== "REJECTED" && modelVerification && modelVerification !== "MATCH") {
          identityFailure = modelVerification === "MISSING" ? "MODEL_VERSION_MISSING" : "MODEL_VERSION_MISMATCH";
          options.onModelIdentityError?.(identityFailure);
        }
        return output;
      } };
    const embeddingInner = options.embeddingProvider ?? (options.mode === "synthetic" ? syntheticEmbedding()
      : new GoogleEmbeddingProvider(process.env.GEMINI_API_KEY!, options.fetch));
    const embedding: EmbeddingProvider = { spaceId: embeddingInner.spaceId, async embed(request) {
      assertDispatch();
      try { return await embeddingInner.embed(request); }
      catch (error) { options.onProviderError?.("TRANSPORT_OUTCOME_UNKNOWN"); throw error; }
    } };
    // Source/Gold errors are evaluator failures, detected before document embedding or generation.
    resolveGold({ ...options.case, gold: { ...options.case.gold, relevance: options.case.gold.relevance.filter(r => r.logicalId !== "@input") } }, originalRefs(app, state), options.scenario);
    const beforeOps = new Set(app.db.prepare("SELECT operation_id FROM search_operations").all().map(r => String(r.operation_id)));
    const start = performance.now(), startedAt = new Date().toISOString(), indexStart = performance.now();
    await requestIndexUpdate(app, policy, state.actor, state.roomId, { force: true });
    if (options.arm.memoryMode === "hybrid") {
      options.assertCanDispatch?.();
      const active = acquireActiveIndex(app, policy, state.actor, state.roomId);
      if (active.state !== "ACTIVE") throw new Error("EVALUATION_INDEX_UNAVAILABLE");
      await buildDenseIndex(app, policy, state.actor, state.roomId, active.path, undefined, embedding, { dispatchDocuments: true });
    }
    const indexMs = performance.now() - indexStart;
    const indexOperationIds = app.db.prepare("SELECT operation_id FROM search_operations").all().map(r => String(r.operation_id)).filter(id => !beforeOps.has(id));
    const observed: ContextSearchObservation[] = [];
    let accepting = true;
    generation = new GenerationCoordinator(app, repository, policy, { provider, defaultModel: options.model,
      pricing: options.pricing, limits: options.limits, searchEmbeddingProvider: embedding,
      now: () => accepting ? Date.parse(options.case.execution.referenceTime) : Date.now(),
      hooks: { observeContextSearch(event) { observed.push(copy(event)); } } });
    options.assertCanDispatch?.();
    const accepted = generation.accept(state.actor, state.roomId, { requestId: safeId(options.trialId),
      expectedRoomRevision: repository.getRoom(state.actor, state.roomId).revision, content: options.case.question,
      context: options.case.execution.context, recipient: options.arm.decision ? { type: "auto" } : { type: "agent", agentIds: [state.personaId] } });
    accepting = false;
    // Civil reference time is fixed; operational deadlines use the actual dispatch clock.
    const realNow = Date.now(), limits = { ...DEFAULT_GENERATION_LIMITS, ...options.limits };
    app.db.prepare("UPDATE app_generation_runs SET dispatch_before=?,deadline_at=?,collect_before=? WHERE run_id=? AND state='QUEUED'")
      .run(realNow + limits.dispatchMs, realNow + limits.deadlineMs, realNow + limits.collectionMs, accepted.runId);
    const acceptedRequest = JSON.parse(String(app.db.prepare("SELECT request_json FROM app_generation_runs WHERE run_id=?").get(accepted.runId)!.request_json));
    const acceptedSegment = app.db.prepare("SELECT segment_id FROM message_segments WHERE message_id=? AND revision=? AND visibility='public'").get(acceptedRequest.inputBinding.messageId, acceptedRequest.inputBinding.revision)!;
    const acceptedRef = refFromSegment(app, state, acceptedRequest.inputBinding.messageId, acceptedRequest.inputBinding.revision, String(acceptedSegment.segment_id));
    const resolvedGold = resolveGold(options.case, [...originalRefs(app, state), { logicalId: "@input", revision: acceptedRef.version, ref: acceptedRef, text: options.case.question }], options.scenario);
    // This is the actual selected history BEFORE compression, normalized only by
    // omitting generated database IDs. It includes continued answers and their seq.
    // Exact wire input (including IDs and derived summary text) is separately hashed
    // in providerInputs[].digest; neither digest claims a deterministic model output.
    const selectedHistory = selectHistory(app, limits, state.actor, state.roomId, state.personaId,
      repository.getPersona(state.actor, state.roomId, state.personaId), "answer", acceptedRequest.inputBinding);
    const rawHistoryDigest = hash(JSON.stringify(selectedHistory.messages.slice().reverse().map(message => ({
      seq: Number(message.seq), revision: Number(message.current_revision), role: message.role,
      speaker: speakerOf(message), segments: app.db.prepare("SELECT channel,visibility,content FROM message_segments WHERE message_id=? AND revision=? AND visibility='public' ORDER BY rowid")
        .all(message.message_id, message.current_revision),
    }))));
    const generationStart = performance.now();
    await generation.execute(accepted.runId);
    const e2eMs = performance.now() - generationStart;
    const receipt: any = generation.get(state.actor, state.roomId, accepted.runId);
    const providerCalls = app.db.prepare("SELECT * FROM app_provider_calls WHERE run_id=? ORDER BY ordinal").all(accepted.runId);
    const generationReceipts = app.db.prepare("SELECT * FROM app_generation_receipts WHERE run_id=? ORDER BY created_at,call_id").all(accepted.runId);
    const mainRun = app.db.prepare("SELECT * FROM app_generation_runs WHERE run_id=?").get(accepted.runId)!;
    const inputBinding = JSON.parse(String(mainRun.request_json)).inputBinding;
    const inputSegment = app.db.prepare("SELECT segment_id FROM message_segments WHERE message_id=? AND revision=? AND visibility='public'").get(inputBinding.messageId, inputBinding.revision)!;
    const inputRef = refFromSegment(app, state, inputBinding.messageId, inputBinding.revision, String(inputSegment.segment_id));
    const resolvedSources = originalRefs(app, state);
    resolvedSources.push({ logicalId: "@input", revision: inputBinding.revision, ref: inputRef, text: options.case.question });
    const searches: TrialArtifact["searches"] = observed.map(item => { const { signature, ...binding } = item.binding;
      return { target: item.request.target, request: item.request, actual: item.response, binding }; });
    // Dedicated diagnostic runs reference the same accepted turn: no extra input, changed seq cap, or normal-answer budget consumption.
    for (let i = 0; i < observed.length && options.diagnostics !== false && receipt.status === "COMPLETED"; i++) {
      const item = observed[i], output = searches[i], diagnosticRunId = randomUUID(), diagnosticStart = performance.now();
      try {
        options.assertCanDispatch?.();
        const now = Date.now();
        app.db.prepare(`INSERT INTO app_generation_runs(workspace_id,room_id,run_id,turn_id,actor_id,session_id,state,request_json,parent_run_id,owner_id,
          accepted_at,dispatch_before,deadline_at,collect_before,limits_json)
          VALUES(?,?,?,?,?,?,'RUNNING',?,?,?,?,?,?,?,?)`).run(state.actor.workspaceId, state.roomId, diagnosticRunId, mainRun.turn_id,
            state.actor.actorId, mainRun.session_id, mainRun.request_json, accepted.runId, "mem3-diagnostic", mainRun.accepted_at,
            now + limits.dispatchMs, now + limits.deadlineMs, now + limits.collectionMs, mainRun.limits_json);
        const binding = createAiSearchBinding(app, policy, state.actor, { runId: diagnosticRunId, planId: randomUUID(), consumerPersonaId: state.personaId,
          provider: inner.name, model: options.model });
        reserveAnswerHold(app, state.actor, { binding, reservedInputTokens: limits.maxInputTokens, reservedOutputTokens: limits.maxOutputTokens,
          reservedCostMicros: Math.ceil((limits.maxInputTokens * options.pricing.inputMicrosPerMillion + limits.maxOutputTokens * options.pricing.outputMicrosPerMillion) / 1_000_000),
          pricingVersion: options.pricing.version, currency: options.pricing.currency });
        output.diagnosticRunId = diagnosticRunId;
        output.diagnostic = await searchAiContext(app, policy, state.actor, state.roomId, { ...item.request, requestId: randomUUID(), limit: 10 }, binding, undefined, embedding);
        app.db.prepare("UPDATE app_generation_runs SET state='COMPLETED',completed_at=? WHERE run_id=? AND state='RUNNING'").run(Date.now(), diagnosticRunId);
      } catch (error) {
        output.diagnosticError = safeError(error);
        app.db.prepare("UPDATE app_generation_runs SET state='FAILED',error_code=?,completed_at=? WHERE run_id=? AND state='RUNNING'").run(output.diagnosticError, Date.now(), diagnosticRunId);
      } finally { releaseAnswerHolds(app, diagnosticRunId); output.diagnosticMs = performance.now() - diagnosticStart; }
    }
    const answerCall = providerCalls.find(row => row.purpose === "answer"), manifest = answerCall ? JSON.parse(String(answerCall.manifest_json)) : undefined;
    const supplied: TrialSupply[] = [];
    const sourceReader = new SearchSources(app, policy, state.actor, state.roomId);
    if (manifest) {
      for (const source of manifest.retrieval?.sources ?? []) {
        const excerpt = sourceReader.resolve(source.citation, { includeHistory: true });
        supplied.push({ via: "search", ref: source.citation, start: source.citation.start, end: source.citation.end, alias: source.alias, text: excerpt.text });
      }
      for (const message of manifest.messages ?? []) for (const segment of message.segments ?? []) {
        const ref = refFromSegment(app, state, message.id, message.revision, segment.id);
        const content = app.db.prepare("SELECT content FROM message_segments WHERE segment_id=? AND revision=?").get(segment.id, message.revision)!;
        supplied.push({ via: "history", ref, start: ref.start, end: ref.end, text: String(content.content) });
      }
      for (const ref of manifest.summaries ?? []) {
        const row = app.db.prepare("SELECT body_json FROM app_rolling_summaries WHERE summary_id=? AND version=?").get(ref.summaryId, ref.version)!;
        const sourceRefs = ref.sources.flatMap((m: any) => m.segments.map((s: any) => refFromSegment(app, state, m.id, m.revision, s.id)));
        supplied.push({ via: "summary", summaryId: ref.summaryId, text: String(row.body_json), sourceRefs });
      }
    }
    const answer = receipt.results.flatMap((r: any) => r.segments ?? []).filter((s: any) => s.visibility === "public" && s.channel === "public_message").map((s: any) => s.content).join("\n");
    const searchOperations = app.db.prepare("SELECT * FROM search_operations ORDER BY created_at,operation_id").all().filter(r => !beforeOps.has(String(r.operation_id)));
    const diagnosticOperationIds = searches.flatMap(s => s.diagnosticRunId ? app.db.prepare(`SELECT b.operation_id FROM search_operation_bindings b JOIN app_context_answer_holds h USING(plan_id) WHERE h.run_id=?`)
      .all(s.diagnosticRunId).map(r => String(r.operation_id)) : []);
    const artifact: TrialArtifact = { contract: "mem3-trial-v1", trialId: options.trialId, caseId: options.case.id, scenarioId: options.scenario.id,
      category: options.case.category, split: options.case.split, mode: options.mode, arm: options.arm, model: options.model,
      ...(options.thinkingBudget === undefined ? {} : { thinkingBudget: options.thinkingBudget }), ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }), referenceTime: options.case.execution.referenceTime, timeZone: options.case.execution.timeZone,
      status: identityFailure ? "EVALUATION_INVALID" : receipt.status, ...(identityFailure ? { errorCode: identityFailure } : receipt.errorCode ? { errorCode: receipt.errorCode } : {}), runId: accepted.runId, answer, answerHash: hash(answer),
      inputDigest: hash(JSON.stringify({ sources: options.scenario.sources.map(s => ({ ...s, ...(state.corrected && s.logicalId === options.scenario.correction?.logicalId ? { text: options.scenario.correction.text, revision: options.scenario.correction.toRevision } : {}) })),
        question: options.case.question, referenceTime: options.case.execution.referenceTime })),
      inputDigestKind: "fixture-prefix-v1", rawHistoryDigest,
      settingsDigest: hash(JSON.stringify({ arm: options.arm, model: options.model, thinkingBudget: options.thinkingBudget, thinkingLevel: options.thinkingLevel, expectedModelVersions: options.expectedModelVersions, limits, execution: options.case.execution })),
      comparison: options.continuedConversation ? "continued_conversation" : "fixed_prefix", resolvedSources, resolvedGold, searches, supplied, providerInputs, providerOutputs, providerCalls, generationReceipts,
      searchOperations, diagnosticOperationIds, indexOperationIds,
      summaryRows: app.db.prepare("SELECT * FROM app_rolling_summaries ORDER BY created_at,summary_id").all().map(row => ({ ...row,
        sources: app.db.prepare("SELECT * FROM app_rolling_summary_sources WHERE summary_id=? ORDER BY ordinal").all(row.summary_id)
          .flatMap(source => JSON.parse(String(source.segments_json)).map((segment: any) => refFromSegment(app, state, String(source.message_id), Number(source.revision), segment.id))) })), receipt,
      elapsedMs: performance.now() - start, e2eMs, indexMs, startedAt, completedAt: new Date().toISOString(),
      environment: { root: f.root, database: app.path, vault: f.vault } };
    save(artifactPath, artifact);
    // Generated answers are preserved in receipts/artifact, but excluded from the next fixed-prefix checkpoint.
    if (!options.continuedConversation && options.case.category === "summary") {
      for (const id of [inputBinding.messageId, ...generationReceipts.map(r => r.message_id).filter(Boolean)]) {
        const message = app.db.prepare("SELECT current_revision,deleted_at FROM messages WHERE message_id=?").get(id)!;
        if (message && message.deleted_at === null) repository.deleteMessage(state.actor, state.roomId, String(id), { expectedRevision: Number(message.current_revision) });
      }
    }
    state.completedTrials[options.trialId] = artifactPath; save(f.statePath, state);
    return copy(artifact);
  } catch (error) {
    // Even setup/index failures retain all original financial rows. The outer ledger
    // keeps the reservation until it can reconcile this bounded failure evidence.
    const artifact = {
      contract: "mem3-failed-trial-v1", trialId: options.trialId, caseId: options.case.id, scenarioId: options.scenario.id,
      providerInputs, providerOutputs, model: options.model, ...(options.thinkingLevel ? {thinkingLevel:options.thinkingLevel} : {}),
      status: identityFailure ? "EVALUATION_INVALID" : "FAILED", errorCode: identityFailure ?? safeError(error),
      ...(identityFailure ? { modelIdentityError: identityFailure, executionErrorCode: safeError(error) } : {}), mode: options.mode, arm: options.arm,
      providerCalls: app.db.prepare("SELECT * FROM app_provider_calls ORDER BY reserved_at,ordinal").all().filter(r => !priorCallIds.has(String(r.call_id))),
      searchOperations: app.db.prepare("SELECT * FROM search_operations ORDER BY created_at,operation_id").all().filter(r => !priorOperationIds.has(String(r.operation_id))),
      diagnosticOperationIds: [], indexOperationIds: app.db.prepare("SELECT operation_id FROM search_operations WHERE purpose='DOCUMENT_EMBEDDING'").all().filter(r => !priorOperationIds.has(String(r.operation_id))).map(r => String(r.operation_id)),
      generationReceipts: app.db.prepare("SELECT * FROM app_generation_receipts").all().filter(r => !priorCallIds.has(String(r.call_id))),
      environment: { root: f.root, database: app.path, vault: f.vault }, completedAt: new Date().toISOString(),
    };
    save(join(f.root, "failed-" + safeId(options.trialId) + ".json"), artifact);
    const failure = new Error(identityFailure ?? safeError(error)) as Error & { artifact: typeof artifact }; failure.artifact = artifact; throw failure;
  } finally {
    await generation?.shutdown(); await shutdownIndexWorkers(app);
    app.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); app.close();
  }
}
