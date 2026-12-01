import { mkdirSync, readFileSync, writeFileSync, openSync, closeSync, fsyncSync, renameSync, unlinkSync, existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { aggregateCosts, formatJpy, jpyToMicros, physicalIdentity, samePhysicalCost, priceSnapshotHash, type PhysicalCostRecord, type PriceSnapshot } from "./costs.ts";

/** Shared across output roots and campaign IDs. Never derive this directory from --output. */
export const DEFAULT_LEDGER_DIR = fileURLToPath(new URL("../../../work/mem3-eval-budget/", import.meta.url));
export const DEFAULT_EVALUATION_ID = "MEM-3C-2026-12-01";
export const DEFAULT_LIMIT_JPY = 1000;
export type StopReason = "KEY_UNAVAILABLE" | "AUTHENTICATION_REJECTED" | "PAYMENT_REQUIRED" | "RATE_OR_QUOTA_LIMIT" | "EVALUATION_BUDGET" | "TRANSPORT_OUTCOME_UNKNOWN" | "MODEL_OR_INPUT_REJECTED" | "PROVIDER_REJECTED" | "STORAGE_FAILURE" | "EVALUATION_INVALID";
export type UnitOutcome = "COMPLETED" | "FAILED" | "OUTCOME_UNKNOWN" | "UNSENT";
export interface ReservationInput {
  unitId: string; campaignId: string; phase: string; trialId: string; attemptId: string;
  reservationJpyMicros: number; maxPhysicalCalls: number;
  retryOf?: string;
}
export interface TransportObservation {
  transportId: string; unitId: string; campaignId: string; phase: string; trialId: string; attemptId: string;
  providerKind: "generation" | "embedding" | "judge";
  state: "DISPATCH_INTENT" | "RESPONSE_OBSERVED" | "OUTCOME_UNKNOWN";
  startedAt: string; observedAt?: string; httpStatus?: number; reason?: StopReason;
}
interface Unit extends ReservationInput {
  /** Missing only in historical v1 units, which use the original checkpoint snapshot. */
  priceHash?: string;
  status: "RESERVED" | "DISPATCH_INTENT" | UnitOutcome;
  createdAt: string; settledAt?: string; calls: PhysicalCostRecord[];
  confirmedJpyMicros: number; retainedJpyMicros: number; uncertainCalls: number;
}
export interface HeldoutUseInput {
  campaignId: string; datasetHash: string; splitHash: string; scoringHash: string; settingsHash: string;
  implementationHash?: string; codeCommit?: string; reason?: string;
}
export interface HeldoutUse extends HeldoutUseInput { at: string; previousExposure: boolean; evaluationId: string }
export interface EvaluationCheckpoint {
  version: "mem3-budget-v1"; evaluationId: string; mode: "synthetic" | "live";
  limitJpyMicros: number; limitOrigin: "provisional_default" | "explicit_config";
  priceSnapshot: PriceSnapshot; priceHash: string; createdAt: string; updatedAt: string;
  /** Append-only registry. Original snapshot and past units are never repriced. */
  priceSnapshots?: Record<string, PriceSnapshot>;
  providerBalance: "UNKNOWN";
  campaigns: Array<{ campaignId: string; outputRoot: string; registeredAt: string; priceHash?: string }>;
  units: Record<string, Unit>; transports: TransportObservation[];
  stop: { reason: StopReason; at: string } | null;
  resumes: Array<{ at: string; previousReason: StopReason; acknowledgement: string }>;
  heldoutHistory: HeldoutUse[];
}
export class EvaluationControlError extends Error {
  constructor(readonly code: string) { super(code); }
}
function integer(value: number, name: string) { if (!Number.isSafeInteger(value) || value < 0) throw new EvaluationControlError(`INVALID_${name}`); }
function label(value: string) { if (!value || value.length > 200 || !/^[A-Za-z0-9_.:/-]+$/.test(value)) throw new EvaluationControlError("INVALID_LEDGER_ID"); }
function atomicJson(path: string, object: unknown) {
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify(object, null, 2) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  try { renameSync(temp, path); const directory = openSync(dirname(path), "r"); try { fsyncSync(directory); } finally { closeSync(directory); } }
  catch (error) { try { unlinkSync(temp); } catch {} throw error; }
}
export interface LedgerOptions { ledgerDir?: string; evaluationId?: string; mode: "synthetic" | "live"; limitJpy?: number; priceSnapshot: PriceSnapshot; now?: () => string }
export class EvaluationLedger {
  readonly ledgerDir: string;
  private state!: EvaluationCheckpoint;
  private lockToken?: string;
  private failed = false;
  private readonly activeUnits = new Set<string>();
  private readonly now: () => string;
  private constructor(private readonly options: LedgerOptions) {
    this.ledgerDir = resolve(options.ledgerDir ?? DEFAULT_LEDGER_DIR);
    this.now = options.now ?? (() => new Date().toISOString());
  }
  static open(options: LedgerOptions): EvaluationLedger {
    const instance = new EvaluationLedger(options);
    instance.acquireLock();
    try { instance.initialize(); } catch (error) { instance.releaseLock(); throw error; }
    return instance;
  }
  private get path() { return join(this.ledgerDir, "evaluation.json"); }
  private get lockPath() { return join(this.ledgerDir, "worker.lock"); }
  private initialize() {
    const evaluationId = this.options.evaluationId ?? DEFAULT_EVALUATION_ID;
    label(evaluationId);
    const priceHash = priceSnapshotHash(this.options.priceSnapshot);
    if (existsSync(this.path)) {
      this.state = JSON.parse(readFileSync(this.path, "utf8"));
      if (this.state.version !== "mem3-budget-v1" || this.state.evaluationId !== evaluationId || this.state.mode !== this.options.mode) throw new EvaluationControlError("EVALUATION_IDENTITY_MISMATCH");
      if (priceSnapshotHash(this.state.priceSnapshot) !== this.state.priceHash) throw new EvaluationControlError("PRICE_SNAPSHOT_INTEGRITY_FAILED");
      for (const [hash, snapshot] of Object.entries(this.state.priceSnapshots ?? {})) {
        if (priceSnapshotHash(snapshot) !== hash) throw new EvaluationControlError("PRICE_SNAPSHOT_INTEGRITY_FAILED");
      }
      for (const unit of Object.values(this.state.units)) {
        if (unit.priceHash && unit.priceHash !== this.state.priceHash && !this.state.priceSnapshots?.[unit.priceHash]) throw new EvaluationControlError("UNIT_PRICE_SNAPSHOT_MISSING");
      }
      if (this.options.limitJpy !== undefined && jpyToMicros(this.options.limitJpy) !== this.state.limitJpyMicros) throw new EvaluationControlError("BUDGET_LIMIT_CHANGED");
      if (!Array.isArray(this.state.heldoutHistory)) this.change(s => { s.heldoutHistory = []; });
      if (priceHash !== this.state.priceHash && !this.state.priceSnapshots?.[priceHash]) {
        this.change(s => { (s.priceSnapshots ??= {})[priceHash] = structuredClone(this.options.priceSnapshot); });
      }
      // No automatic release/replay after process death, including unacknowledged dispatch intents.
      return;
    }
    const at = this.now();
    this.state = { version: "mem3-budget-v1", evaluationId, mode: this.options.mode,
      limitJpyMicros: jpyToMicros(this.options.limitJpy ?? DEFAULT_LIMIT_JPY), limitOrigin: this.options.limitJpy === undefined ? "provisional_default" : "explicit_config",
      priceSnapshot: structuredClone(this.options.priceSnapshot), priceHash, createdAt: at, updatedAt: at,
      providerBalance: "UNKNOWN", campaigns: [], units: {}, transports: [], stop: null, resumes: [], heldoutHistory: [] };
    atomicJson(this.path, this.state);
  }
  private acquireLock() {
    mkdirSync(this.ledgerDir, { recursive: true, mode: 0o700 });
    const token = randomUUID();
    let fd: number;
    try { fd = openSync(this.lockPath, "wx", 0o600); }
    catch { throw new EvaluationControlError("EVALUATION_WORKER_LOCKED"); }
    try { writeFileSync(fd, JSON.stringify({ token, pid: process.pid, host: hostname(), createdAt: this.now() })); fsyncSync(fd); }
    finally { closeSync(fd); }
    this.lockToken = token;
  }
  releaseLock() {
    if (!this.lockToken) return;
    const current = JSON.parse(readFileSync(this.lockPath, "utf8"));
    if (current.token !== this.lockToken) throw new EvaluationControlError("EVALUATION_LOCK_OWNERSHIP_LOST");
    unlinkSync(this.lockPath); this.lockToken = undefined;
  }
  /** Explicit operator action only; never guesses that an alive/remote worker is dead. */
  static recoverDeadWorkerLock(ledgerDir: string): void {
    const path = join(resolve(ledgerDir), "worker.lock");
    const owner = JSON.parse(readFileSync(path, "utf8"));
    if (owner.host !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new EvaluationControlError("LOCK_OWNER_UNVERIFIED");
    try { process.kill(owner.pid, 0); } catch (error: any) {
      if (error?.code === "ESRCH") { unlinkSync(path); return; }
      throw new EvaluationControlError("LOCK_OWNER_UNVERIFIED");
    }
    throw new EvaluationControlError("LOCK_OWNER_STILL_ALIVE");
  }
  private assertLock() {
    if (this.failed) throw new EvaluationControlError("LEDGER_STORAGE_FAILED");
    if (!this.lockToken || JSON.parse(readFileSync(this.lockPath, "utf8")).token !== this.lockToken) throw new EvaluationControlError("EVALUATION_LOCK_REQUIRED");
  }
  private change(action: (next: EvaluationCheckpoint) => void) {
    this.assertLock(); const next = structuredClone(this.state); action(next); next.updatedAt = this.now();
    try { atomicJson(this.path, next); } catch { this.failed = true; throw new EvaluationControlError("LEDGER_STORAGE_FAILED"); }
    this.state = next;
  }
  checkpoint(): EvaluationCheckpoint { return structuredClone(this.state); }
  registerCampaign(campaignId: string, outputRoot: string) {
    label(campaignId);
    mkdirSync(outputRoot, { recursive: true, mode: 0o700 });
    const root = realpathSync(outputRoot), bindingPath = join(root, "evaluation-binding.json");
    const activePriceHash = priceSnapshotHash(this.options.priceSnapshot);
    const binding = { evaluationId: this.state.evaluationId, ledgerDir: realpathSync(this.ledgerDir), priceHash: activePriceHash, mode: this.state.mode };
    if (existsSync(bindingPath) && JSON.stringify(JSON.parse(readFileSync(bindingPath, "utf8"))) !== JSON.stringify(binding)) throw new EvaluationControlError("OUTPUT_ALREADY_BOUND");
    const previous = this.state.campaigns.find(c => c.campaignId === campaignId);
    if (previous && previous.outputRoot !== root) throw new EvaluationControlError("CAMPAIGN_ROOT_CHANGED");
    if (previous && (previous.priceHash ?? this.state.priceHash) !== activePriceHash) throw new EvaluationControlError("CAMPAIGN_PRICE_CHANGED");
    if (!previous) this.change(s => s.campaigns.push({ campaignId, outputRoot: root, registeredAt: this.now(), priceHash: activePriceHash }));
    if (!existsSync(bindingPath)) atomicJson(bindingPath, binding);
  }
  /** Recorded before the first heldout send. New output roots never restore an unused split. */
  recordHeldoutUse(input: HeldoutUseInput): HeldoutUse {
    label(input.campaignId);
    if (!this.state.campaigns.some(c => c.campaignId === input.campaignId)) throw new EvaluationControlError("CAMPAIGN_NOT_REGISTERED");
    for (const hash of [input.datasetHash, input.splitHash, input.scoringHash, input.settingsHash, ...(input.implementationHash ? [input.implementationHash] : [])]) {
      if (!/^[0-9a-f]{64}$/.test(hash)) throw new EvaluationControlError("INVALID_HELDOUT_HASH");
    }
    if (input.codeCommit && !/^[0-9a-f]{40}$/.test(input.codeCommit)) throw new EvaluationControlError("INVALID_HELDOUT_COMMIT");
    if (input.reason !== undefined && (!input.reason.trim() || input.reason.length > 2000)) throw new EvaluationControlError("INVALID_HELDOUT_REASON");
    const previous = this.state.heldoutHistory.find(h => h.campaignId === input.campaignId);
    if (previous) {
      for (const key of ["datasetHash", "splitHash", "scoringHash", "settingsHash", "implementationHash"] as const) {
        if (previous[key] !== input[key]) throw new EvaluationControlError("HELDOUT_CAMPAIGN_CHANGED");
      }
      return structuredClone(previous);
    }
    const entry: HeldoutUse = { ...input, at: this.now(), evaluationId: this.state.evaluationId, previousExposure: this.state.heldoutHistory.length > 0 };
    this.change(s => { s.heldoutHistory.push(entry); });
    return structuredClone(entry);
  }
  /** Retains an audit record; a replacement attempt needs a new unit ID. */
  voidUnsentReservation(unitId: string): void {
    const unit = this.state.units[unitId];
    if (!unit || unit.status !== "RESERVED" || this.state.transports.some(t => t.unitId === unitId) || unit.calls.length) throw new EvaluationControlError("UNSENT_NOT_PROVEN");
    this.change(s => { const next = s.units[unitId]; next.status = "UNSENT"; next.settledAt = this.now(); next.retainedJpyMicros = 0; next.uncertainCalls = 0; });
    this.activeUnits.delete(unitId);
  }
  totals(phase?: string) {
    const units = Object.values(this.state.units).filter(unit => !phase || unit.phase === phase);
    return units.reduce((sum, unit) => ({ confirmedJpyMicros: sum.confirmedJpyMicros + unit.confirmedJpyMicros,
      retainedJpyMicros: sum.retainedJpyMicros + unit.retainedJpyMicros, uncertainCalls: sum.uncertainCalls + unit.uncertainCalls }),
      { confirmedJpyMicros: 0, retainedJpyMicros: 0, uncertainCalls: 0 });
  }
  availableJpyMicros() { const t = this.totals(); return Math.max(0, this.state.limitJpyMicros - t.confirmedJpyMicros - t.retainedJpyMicros); }
  assertCanDispatch() { this.assertLock(); if (this.state.stop) throw new EvaluationControlError(`CAMPAIGN_PAUSED:${this.state.stop.reason}`); }
  reserve(input: ReservationInput) {
    this.assertCanDispatch();
    for (const id of [input.unitId, input.campaignId, input.phase, input.trialId, input.attemptId]) label(id);
    integer(input.reservationJpyMicros, "RESERVATION"); integer(input.maxPhysicalCalls, "MAX_CALLS");
    if (!input.maxPhysicalCalls || (this.state.mode === "live" && input.reservationJpyMicros === 0)) throw new EvaluationControlError("EMPTY_PAID_RESERVATION");
    const campaign = this.state.campaigns.find(c => c.campaignId === input.campaignId);
    if (!campaign) throw new EvaluationControlError("CAMPAIGN_NOT_REGISTERED");
    const activePriceHash = priceSnapshotHash(this.options.priceSnapshot);
    if ((campaign.priceHash ?? this.state.priceHash) !== activePriceHash) throw new EvaluationControlError("CAMPAIGN_PRICE_CHANGED");
    const previous = this.state.units[input.unitId];
    if (previous) {
      if (previous.status !== "RESERVED") throw new EvaluationControlError("UNIT_ALREADY_DISPATCHED");
      if ((previous.priceHash ?? this.state.priceHash) !== activePriceHash) throw new EvaluationControlError("UNIT_PRICE_CHANGED");
      for (const key of Object.keys(input)) if (JSON.stringify(previous[key]) !== JSON.stringify(input[key])) throw new EvaluationControlError("RESERVATION_CHANGED");
      this.activeUnits.add(input.unitId);
      return structuredClone(previous);
    }
    if (input.retryOf && !this.state.units[input.retryOf]) throw new EvaluationControlError("RETRY_ORIGIN_MISSING");
    if (input.reservationJpyMicros > this.availableJpyMicros()) { this.pause("EVALUATION_BUDGET"); throw new EvaluationControlError("EVALUATION_BUDGET"); }
    this.change(s => { s.units[input.unitId] = { ...input, priceHash: activePriceHash, status: "RESERVED", createdAt: this.now(), calls: [], confirmedJpyMicros: 0, retainedJpyMicros: input.reservationJpyMicros, uncertainCalls: 0 }; });
    this.activeUnits.add(input.unitId);
    return structuredClone(this.state.units[input.unitId]);
  }
  /** Called synchronously immediately before fetch. An intent is durable before any bytes leave. */
  beginTransport(unitId: string, providerKind: TransportObservation["providerKind"]): TransportObservation {
    this.assertCanDispatch();
    const unit = this.state.units[unitId];
    if (!this.activeUnits.has(unitId)) throw new EvaluationControlError("DISPATCH_REQUIRES_CURRENT_RESERVATION");
    if (!unit || !["RESERVED", "DISPATCH_INTENT"].includes(unit.status)) throw new EvaluationControlError("NO_ACTIVE_RESERVATION");
    const existing = this.state.transports.filter(t => t.unitId === unitId);
    if (existing.some(t => t.state !== "RESPONSE_OBSERVED")) throw new EvaluationControlError("UNRESOLVED_DISPATCH_INTENT");
    if (existing.length >= unit.maxPhysicalCalls) throw new EvaluationControlError("RESERVED_CALL_LIMIT");
    const event: TransportObservation = { transportId: randomUUID(), unitId, campaignId: unit.campaignId, phase: unit.phase, trialId: unit.trialId,
      attemptId: unit.attemptId, providerKind, state: "DISPATCH_INTENT", startedAt: this.now() };
    this.change(s => { s.units[unitId].status = "DISPATCH_INTENT"; s.units[unitId].uncertainCalls++; s.transports.push(event); });
    return structuredClone(event);
  }
  observeTransport(transportId: string, result: { httpStatus?: number; reason?: StopReason; outcomeUnknown?: boolean }) {
    if (result.httpStatus !== undefined && (!Number.isInteger(result.httpStatus) || result.httpStatus < 100 || result.httpStatus > 599)) throw new EvaluationControlError("INVALID_HTTP_STATUS");
    this.change(s => {
      const event = s.transports.find(t => t.transportId === transportId);
      if (!event || event.state !== "DISPATCH_INTENT") throw new EvaluationControlError("TRANSPORT_NOT_PENDING");
      event.state = result.outcomeUnknown ? "OUTCOME_UNKNOWN" : "RESPONSE_OBSERVED";
      event.observedAt = this.now();
      if (result.httpStatus !== undefined) event.httpStatus = result.httpStatus;
      if (result.reason) { event.reason = result.reason; s.stop ??= { reason: result.reason, at: this.now() }; }
    });
  }
  settle(unitId: string, input: { outcome: UnitOutcome; calls: PhysicalCostRecord[] }) {
    const unit = this.state.units[unitId];
    if (!unit || ["COMPLETED", "FAILED", "OUTCOME_UNKNOWN", "UNSENT"].includes(unit.status)) throw new EvaluationControlError("UNIT_ALREADY_SETTLED");
    const transports = this.state.transports.filter(t => t.unitId === unitId);
    if (input.outcome === "UNSENT" && transports.length) throw new EvaluationControlError("DISPATCH_CANNOT_BE_UNSENT");
    // Cloned producer rows must not be charged again. A conflicting record fails closed.
    const earlier = new Map(Object.values(this.state.units).filter(u => u.unitId !== unitId).flatMap(u => u.calls).map(c => [physicalIdentity(c), c]));
    const fresh: PhysicalCostRecord[] = [];
    for (const record of input.calls) {
      const previous = earlier.get(physicalIdentity(record));
      if (previous) {
        if (!samePhysicalCost(previous, record)) throw new EvaluationControlError("PHYSICAL_COST_CONFLICT");
      } else fresh.push(record);
    }
    const unitPriceHash = unit.priceHash ?? this.state.priceHash;
    const unitPrice = unitPriceHash === this.state.priceHash ? this.state.priceSnapshot : this.state.priceSnapshots?.[unitPriceHash];
    if (!unitPrice) throw new EvaluationControlError("UNIT_PRICE_SNAPSHOT_MISSING");
    const costs = aggregateCosts(fresh, unitPrice);
    const missing = Math.max(0, transports.length - fresh.filter(c => c.dispatched).length);
    const unknown = input.outcome === "OUTCOME_UNKNOWN" || costs.uncertainCalls > 0 || missing > 0;
    const retained = unknown ? Math.max(costs.retainedJpyMicros, unit.reservationJpyMicros - costs.confirmedJpyMicros) : 0;
    this.change(s => { const next = s.units[unitId]; next.status = input.outcome; next.settledAt = this.now(); next.calls = fresh;
      next.confirmedJpyMicros = costs.confirmedJpyMicros; next.retainedJpyMicros = retained; next.uncertainCalls = Math.max(costs.uncertainCalls + missing, input.outcome === "OUTCOME_UNKNOWN" ? 1 : 0);
      if (costs.confirmedJpyMicros + retained > unit.reservationJpyMicros) s.stop ??= { reason: "EVALUATION_BUDGET", at: this.now() };
    });
  }
  pause(reason: StopReason) { this.change(s => { s.stop ??= { reason, at: this.now() }; }); }
  /** Must be invoked by explicit resume command after the operator has addressed the cause. */
  resume(acknowledgement: string) {
    if (!this.state.stop) return;
    if (!acknowledgement || acknowledgement.length > 200) throw new EvaluationControlError("EXPLICIT_RESUME_ACK_REQUIRED");
    this.change(s => { s.resumes.push({ at: this.now(), previousReason: s.stop!.reason, acknowledgement }); s.stop = null; });
  }
  phaseReport(phase: string, status: "COMPLETED" | "PAUSED" | "FAILED", resumeConditions = "none") {
    const stage = this.totals(phase), total = this.totals();
    return { phase, status, apiCalls: this.state.transports.filter(t => t.phase === phase).length,
      stageConfirmedJpyMicros: stage.confirmedJpyMicros, cumulativeConfirmedJpyMicros: total.confirmedJpyMicros,
      uncertainCalls: total.uncertainCalls, retainedJpyMicros: total.retainedJpyMicros,
      limitJpyMicros: this.state.limitJpyMicros, availableJpyMicros: this.availableJpyMicros(), limitOrigin: this.state.limitOrigin,
      priceVersion: this.options.priceSnapshot.version, originalCurrency: this.options.priceSnapshot.currency,
      jpyPerCurrency: this.options.priceSnapshot.fx.jpyPerCurrency, fxReferenceAt: this.options.priceSnapshot.fx.referenceAt,
      cumulativePriceHashes: [...new Set(Object.values(this.state.units).map(unit => unit.priceHash ?? this.state.priceHash))],
      billingActual: "UNRECONCILED", providerBalance: "UNKNOWN", stopReason: this.state.stop?.reason ?? null, resumeConditions };
  }
}
export function formatPhaseReport(report: ReturnType<EvaluationLedger["phaseReport"]>): string {
  return [`段階名：${report.phase}`, `状態：${report.status}`, "",
    `この段階の円換算費用推計：${formatJpy(report.stageConfirmedJpyMicros)}${report.apiCalls === 0 ? "（API費用0円）" : ""}`,
    `今回の評価の累計費用推計：${formatJpy(report.cumulativeConfirmedJpyMicros)}`,
    `Usageまたは結果が未確定の呼出し：${report.uncertainCalls}件`, `未確定分として保持する予約：${formatJpy(report.retainedJpyMicros)}`,
    `評価全体の上限：${formatJpy(report.limitJpyMicros)}`, `次の実行に利用可能な予算：${formatJpy(report.availableJpyMicros)}`,
    `価格表の版：${report.priceVersion}`, `元通貨：${report.originalCurrency}`, `円換算レート・基準日時：${report.jpyPerCurrency} JPY/${report.originalCurrency}・${report.fxReferenceAt}`,
    "累計は各試行で保存した価格・為替による推計を保持し、現在の価格で再計算しない。",
    "請求実額：未照合", "Provider残高：UNKNOWN", `停止理由：${report.stopReason ?? "なし"}`, `再開に必要な条件：${report.resumeConditions}`].join("\n");
}
