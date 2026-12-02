import { createHash } from "node:crypto";
import type { ProviderUsage } from "../../../server/generation/provider.ts";

export const COST_VERSION = "mem3-costs-v1";
export interface PriceSnapshot {
  version: string;
  currency: string;
  source: string;
  retrievedAt: string;
  effectiveAt: string;
  /** Exclusive tariff cutoff; old snapshots without a published cutoff remain readable. */
  validUntil?: string;
  generation: { model: string; inputMicrosPerMillion: number; outputMicrosPerMillion: number; cachedInputMicrosPerMillion?: number; unit: "million_tokens" };
  embedding: { model: string; priceMicrosPerThousandTokens: number; unit: "thousand_tokens" };
  fx: { jpyPerCurrency: string; source: string; referenceAt: string; retrievedAt: string };
  taxesIncluded: boolean;
  paymentFeesIncluded: boolean;
  billingVerified: false;
}
export interface PhysicalCostRecord {
  /** Original database identity, preserved across clones/snapshots. */
  origin: string;
  id: string;
  kind: "generation" | "embedding" | "judge";
  purpose: string;
  phase: string;
  trialId: string;
  state: string;
  usage: ProviderUsage | { completeness: "COMPLETE" | "PARTIAL" | "UNKNOWN"; quantity?: number; unit: string } | null;
  /** Host-computed amount, never an invoice amount. Null remains null. */
  calculatedCostMicros: number | null;
  reservedCostMicros: number;
  dispatched: boolean;
  diagnostic?: boolean;
  indexing?: boolean;
}
function integer(value: number, label: string): bigint {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`INVALID_COST_${label}`);
  return BigInt(value);
}
function safe(value: bigint): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error("COST_OVERFLOW");
  return n;
}
export function decimalRatio(value: string): { numerator: bigint; denominator: bigint } {
  if (!/^(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,12})?$/.test(value)) throw new Error("INVALID_FX_RATE");
  const [whole, fraction = ""] = value.split(".");
  const numerator = BigInt(whole + fraction);
  if (numerator <= 0n) throw new Error("INVALID_FX_RATE");
  return { numerator, denominator: 10n ** BigInt(fraction.length) };
}
function ceilDivide(n: bigint, d: bigint) { return (n + d - 1n) / d; }
export function generationCostMicros(usage: ProviderUsage, price: PriceSnapshot["generation"]): number | null {
  if (price.unit !== "million_tokens") throw new Error("GENERATION_PRICE_UNIT");
  const inputPrice = integer(price.inputMicrosPerMillion, "INPUT_PRICE");
  const outputPrice = integer(price.outputMicrosPerMillion, "OUTPUT_PRICE");
  if (usage.completeness !== "COMPLETE" || usage.inputTokens === undefined || usage.outputTokens === undefined) return null;
  const input = integer(usage.inputTokens, "INPUT");
  const output = integer(usage.outputTokens, "OUTPUT");
  const thoughts = integer(usage.thoughtsTokens ?? 0, "THOUGHTS");
  if (usage.totalTokens !== undefined && integer(usage.totalTokens, "TOTAL") !== input + output + thoughts) throw new Error("USAGE_TOTAL_MISMATCH");
  const cached = integer(usage.cachedInputTokens ?? 0, "CACHED");
  if (cached > input) throw new Error("USAGE_CACHED_MISMATCH");
  const cachedPrice = price.cachedInputMicrosPerMillion === undefined ? inputPrice : integer(price.cachedInputMicrosPerMillion, "CACHED_PRICE");
  if (cachedPrice > inputPrice) throw new Error("INVALID_COST_CACHED_PRICE");
  return safe(ceilDivide((input - cached) * inputPrice + cached * cachedPrice + (output + thoughts) * outputPrice, 1_000_000n));
}
export function embeddingCostMicros(usage: { completeness: string; quantity?: number; unit: string }, price: PriceSnapshot["embedding"]): number | null {
  if (price.unit !== "thousand_tokens" || usage.unit !== "input_token") throw new Error("EMBEDDING_PRICE_UNIT");
  const p = integer(price.priceMicrosPerThousandTokens, "EMBEDDING_PRICE");
  if (usage.completeness !== "COMPLETE" || usage.quantity === undefined) return null;
  return safe(ceilDivide(integer(usage.quantity, "EMBEDDING_TOKENS") * p, 1_000n));
}
/** All ledger money is integer micro-yen. Rounding is upwards below one-millionth yen. */
export function nativeMicrosToJpyMicros(nativeMicros: number, snapshot: PriceSnapshot): number {
  const ratio = decimalRatio(snapshot.fx.jpyPerCurrency);
  if (snapshot.currency === "JPY" && ratio.numerator !== ratio.denominator) throw new Error("JPY_FX_MUST_BE_ONE");
  return safe(ceilDivide(integer(nativeMicros, "NATIVE") * ratio.numerator, ratio.denominator));
}
export function jpyToMicros(jpy: number): number {
  if (!Number.isFinite(jpy) || jpy < 0) throw new Error("INVALID_JPY");
  const n = Math.ceil(jpy * 1_000_000);
  integer(n, "JPY");
  return n;
}
export function formatJpy(micros: number): string { integer(micros, "JPY"); return `¥${(micros / 1_000_000).toFixed(6)}`; }
export function validatePriceSnapshot(snapshot: PriceSnapshot): void {
  if (!snapshot || !snapshot.version || !/^[A-Z]{3}$/.test(snapshot.currency) || !snapshot.source || !snapshot.fx?.source || snapshot.billingVerified !== false) throw new Error("INVALID_PRICE_SNAPSHOT");
  for (const date of [snapshot.retrievedAt, snapshot.effectiveAt, snapshot.fx.referenceAt, snapshot.fx.retrievedAt]) {
    if (!/(?:Z|[+-]\d\d:\d\d)$/.test(date) || !Number.isFinite(Date.parse(date))) throw new Error("PRICE_TIMEZONE_REQUIRED");
  }
  if (snapshot.validUntil !== undefined && (!/(?:Z|[+-]\d\d:\d\d)$/.test(snapshot.validUntil) || !Number.isFinite(Date.parse(snapshot.validUntil)) || Date.parse(snapshot.validUntil) <= Date.parse(snapshot.effectiveAt))) throw new Error("INVALID_PRICE_VALID_UNTIL");
  if (typeof snapshot.taxesIncluded !== "boolean" || typeof snapshot.paymentFeesIncluded !== "boolean") throw new Error("PRICE_TAX_SCOPE_REQUIRED");
  generationCostMicros({ completeness: "COMPLETE", inputTokens: 0, outputTokens: 0, semantics: "validation" }, snapshot.generation);
  embeddingCostMicros({ completeness: "COMPLETE", quantity: 0, unit: "input_token" }, snapshot.embedding);
  nativeMicrosToJpyMicros(0, snapshot);
}
/** Rechecked immediately before every physical dispatch; never silently use an expired tariff. */
export function assertPriceSnapshotCurrent(snapshot: PriceSnapshot, now = Date.now()): void {
  validatePriceSnapshot(snapshot);
  if (now < Date.parse(snapshot.effectiveAt)) throw new Error("PRICE_SNAPSHOT_NOT_EFFECTIVE");
  if (snapshot.validUntil && now >= Date.parse(snapshot.validUntil)) throw new Error("PRICE_SNAPSHOT_EXPIRED");
}
export function priceSnapshotHash(snapshot: PriceSnapshot): string {
  validatePriceSnapshot(snapshot);
  const canonical = (v: any): string => v && typeof v === "object" ? Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}` : JSON.stringify(v);
  return createHash("sha256").update(canonical(snapshot)).digest("hex");
}
export function physicalIdentity(record: PhysicalCostRecord) { return JSON.stringify([record.origin, record.kind, record.id]); }
export function samePhysicalCost(a: PhysicalCostRecord, b: PhysicalCostRecord): boolean {
  const { phase: ap, trialId: at, ...left } = a;
  const { phase: bp, trialId: bt, ...right } = b;
  return JSON.stringify(left) === JSON.stringify(right);
}
export function aggregateCosts(records: PhysicalCostRecord[], snapshot: PriceSnapshot) {
  const unique = new Map<string, PhysicalCostRecord>();
  for (const record of records) {
    if (!record.origin || !record.id) throw new Error("PHYSICAL_ORIGIN_REQUIRED");
    const key = physicalIdentity(record), previous = unique.get(key);
    if (previous && !samePhysicalCost(previous, record)) throw new Error("PHYSICAL_COST_CONFLICT");
    unique.set(key, record);
  }
  let confirmedMicros = 0, retainedMicros = 0, uncertainCalls = 0, diagnosticMicros = 0;
  const byPurpose: Record<string, { calls: number; confirmedJpyMicros: number; uncertainCalls: number; retainedJpyMicros: number }> = {};
  for (const record of unique.values()) {
    integer(record.reservedCostMicros, "RESERVATION");
    const group = byPurpose[record.diagnostic ? `diagnostic:${record.purpose}` : record.purpose] ??= { calls: 0, confirmedJpyMicros: 0, uncertainCalls: 0, retainedJpyMicros: 0 };
    group.calls++;
    const uncertain = record.dispatched && (record.calculatedCostMicros === null || record.usage?.completeness !== "COMPLETE" || ["DISPATCH_INTENT", "OUTCOME_UNKNOWN"].includes(record.state));
    if (record.calculatedCostMicros !== null) {
      const amount = nativeMicrosToJpyMicros(record.calculatedCostMicros, snapshot);
      confirmedMicros += amount; group.confirmedJpyMicros += amount;
      if (record.diagnostic) diagnosticMicros += amount;
    }
    if (uncertain) {
      uncertainCalls++; group.uncertainCalls++;
      // A known partial charge and its remaining conservative reserve are separate.
      const remaining = nativeMicrosToJpyMicros(Math.max(0, record.reservedCostMicros - (record.calculatedCostMicros ?? 0)), snapshot);
      retainedMicros += remaining; group.retainedJpyMicros += remaining;
    }
  }
  return { confirmedJpyMicros: confirmedMicros, retainedJpyMicros: retainedMicros, uncertainCalls, physicalCalls: [...unique.values()].filter(r => r.dispatched).length, ledgerEntries: unique.size, diagnosticJpyMicros: diagnosticMicros, byPurpose, billingActual: "UNRECONCILED" as const };
}

/** Extract only original call/operation ledgers; receipts and producerUsage are evidence, never extra charges. */
export function costsFromArtifact(artifact: {
  providerCalls?: any[]; generationReceipts?: any[]; searchOperations?: any[];
  diagnosticOperationIds?: string[]; indexOperationIds?: string[];
}, context: { phase: string; trialId: string; origin: string }): PhysicalCostRecord[] {
  if (!context.origin) throw new Error("PHYSICAL_ORIGIN_REQUIRED");
  const diagnostics = new Set(artifact.diagnosticOperationIds ?? []);
  const indexes = new Set(artifact.indexOperationIds ?? []);
  const parseUsage = (value: unknown): any => {
    if (value === null || value === undefined) return null;
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("INVALID_LEDGER_USAGE");
    if (!["COMPLETE", "PARTIAL", "UNKNOWN"].includes(parsed.completeness)) throw new Error("INVALID_LEDGER_USAGE");
    return structuredClone(parsed);
  };
  const amount = (value: unknown, nullable: boolean): number | null => {
    if (nullable && (value === null || value === undefined)) return null;
    const number = typeof value === "bigint" ? Number(value) : value;
    if (typeof number !== "number") throw new Error("INVALID_LEDGER_COST");
    integer(number, "LEDGER_AMOUNT"); return number;
  };
  const records: PhysicalCostRecord[] = [];
  for (const row of artifact.providerCalls ?? []) {
    if (typeof row.call_id !== "string" || !row.call_id || typeof row.state !== "string") throw new Error("INVALID_PROVIDER_LEDGER_ROW");
    const usage = parseUsage(row.usage_json);
    if (usage && row.usage_state !== undefined && row.usage_state !== usage.completeness) throw new Error("LEDGER_USAGE_STATE_MISMATCH");
    records.push({ origin: context.origin, id: row.call_id, kind: "generation", purpose: String(row.purpose), ...context,
      state: row.state, usage, calculatedCostMicros: amount(row.actual_cost_micros, true),
      reservedCostMicros: amount(row.reserved_cost_micros, false)!, dispatched: row.dispatched_at !== null && row.dispatched_at !== undefined });
  }
  for (const row of artifact.searchOperations ?? []) {
    if (typeof row.operation_id !== "string" || !row.operation_id || typeof row.state !== "string") throw new Error("INVALID_SEARCH_LEDGER_ROW");
    records.push({ origin: context.origin, id: row.operation_id, kind: "embedding", purpose: String(row.purpose), ...context,
      state: row.state, usage: parseUsage(row.usage_json), calculatedCostMicros: amount(row.estimated_cost_micros, true),
      reservedCostMicros: amount(row.reserved_cost_micros, false)!, dispatched: row.dispatched_at !== null && row.dispatched_at !== undefined,
      ...(diagnostics.has(row.operation_id) ? { diagnostic: true } : {}),
      ...(indexes.has(row.operation_id) ? { indexing: true } : {}) });
  }
  const unique = new Map<string, PhysicalCostRecord>();
  for (const record of records) {
    const key = physicalIdentity(record), previous = unique.get(key);
    if (previous && !samePhysicalCost(previous, record)) throw new Error("PHYSICAL_COST_CONFLICT");
    unique.set(key, record);
  }
  return [...unique.values()];
}

export const COST_BREAKDOWN_VERSION = "mem3-cost-breakdown-v1";
export const COST_CATEGORIES = ["runtime", "indexing", "diagnostic", "unclassified"] as const;
export type CostCategory = typeof COST_CATEGORIES[number];
export interface CostBucket {
  /** Null means the allocation cannot be fully reconstructed, not zero expenditure. */
  confirmedJpyMicros: number | null;
  knownConfirmedJpyMicros: number;
  retainedJpyMicros: number;
  uncertainCalls: number;
  physicalCalls: number;
}
export interface CostBreakdown {
  version: typeof COST_BREAKDOWN_VERSION;
  status: "COMPLETE" | "PARTIAL" | "UNKNOWN";
  confirmedJpyMicros: number | null;
  retainedJpyMicros: number | null;
  uncertainCalls: number;
  unallocatedRetainedJpyMicros: number | null;
  /** Unknown amounts and unknown allocation are independent. */
  buckets: Record<CostCategory, CostBucket>;
  byPurpose: ReturnType<typeof aggregateCosts>["byPurpose"];
  physicalIdentities: string[];
  missingBreakdownEvidence: boolean;
}
export interface CostUnitEvidence {
  calls?: PhysicalCostRecord[];
  confirmedJpyMicros?: number;
  retainedJpyMicros?: number;
  uncertainCalls?: number;
}
export function costCategory(record: PhysicalCostRecord): CostCategory {
  if (record.diagnostic === true) return "diagnostic";
  if (record.indexing === true || (record.kind === "embedding" && record.purpose === "DOCUMENT_EMBEDDING")) return "indexing";
  if (record.kind === "generation" && ["answer", "decision", "subagent", "summary", "memory"].includes(record.purpose)) return "runtime";
  if (record.kind === "embedding" && ["QUERY_EMBEDDING", "RERANK"].includes(record.purpose)) return "runtime";
  return "unclassified";
}
function blankBuckets(known: boolean): Record<CostCategory, CostBucket> {
  return Object.fromEntries(COST_CATEGORIES.map(category => [category, { confirmedJpyMicros: known ? 0 : null,
    knownConfirmedJpyMicros: 0, retainedJpyMicros: 0, uncertainCalls: 0, physicalCalls: 0 }])) as Record<CostCategory, CostBucket>;
}
/** Legacy totals stay known; unavailable attribution is explicitly unclassified/unknown. */
export function unknownCostBreakdown(confirmedJpyMicros: number | null = null, retainedJpyMicros: number | null = null, uncertainCalls = 0): CostBreakdown {
  if (confirmedJpyMicros !== null) integer(confirmedJpyMicros, "CONFIRMED_JPY");
  if (retainedJpyMicros !== null) integer(retainedJpyMicros, "RETAINED_JPY");
  integer(uncertainCalls, "UNCERTAIN_CALLS");
  const buckets = blankBuckets(false);
  buckets.unclassified.confirmedJpyMicros = confirmedJpyMicros;
  buckets.unclassified.knownConfirmedJpyMicros = confirmedJpyMicros ?? 0;
  return { version: COST_BREAKDOWN_VERSION, status: "UNKNOWN", confirmedJpyMicros, retainedJpyMicros, uncertainCalls,
    unallocatedRetainedJpyMicros: retainedJpyMicros, buckets, byPurpose: {}, physicalIdentities: [], missingBreakdownEvidence: true };
}
/** Read-only derivation from the original unit calls. Never modifies/reconciles the budget ledger. */
export function costBreakdownFromUnit(unit: CostUnitEvidence | undefined, snapshot: PriceSnapshot): CostBreakdown {
  if (!unit || !Array.isArray(unit.calls)) return unknownCostBreakdown(unit?.confirmedJpyMicros ?? null, unit?.retainedJpyMicros ?? null, unit?.uncertainCalls ?? 0);
  const unique = new Map<string, PhysicalCostRecord>();
  for (const record of unit.calls) {
    const identity = physicalIdentity(record), previous = unique.get(identity);
    if (previous && !samePhysicalCost(previous, record)) throw new Error("PHYSICAL_COST_CONFLICT");
    unique.set(identity, record);
  }
  const records = [...unique.values()], total = aggregateCosts(records, snapshot);
  const confirmed = unit.confirmedJpyMicros ?? total.confirmedJpyMicros;
  integer(confirmed, "UNIT_CONFIRMED");
  if (confirmed < total.confirmedJpyMicros) throw new Error("UNIT_COST_TOTAL_MISMATCH");
  const retained = unit.retainedJpyMicros ?? null;
  if (retained !== null) {
    integer(retained, "UNIT_RETAINED");
    if (retained < total.retainedJpyMicros) throw new Error("UNIT_RESERVATION_TOTAL_MISMATCH");
  }
  const missingAmount = confirmed - total.confirmedJpyMicros, buckets = blankBuckets(true);
  for (const category of COST_CATEGORIES) {
    const grouped = aggregateCosts(records.filter(record => costCategory(record) === category), snapshot);
    buckets[category] = { confirmedJpyMicros: grouped.confirmedJpyMicros, knownConfirmedJpyMicros: grouped.confirmedJpyMicros,
      retainedJpyMicros: grouped.retainedJpyMicros, uncertainCalls: grouped.uncertainCalls, physicalCalls: grouped.physicalCalls };
  }
  if (missingAmount) {
    buckets.unclassified.knownConfirmedJpyMicros += missingAmount;
    buckets.unclassified.confirmedJpyMicros = buckets.unclassified.knownConfirmedJpyMicros;
    for (const category of ["runtime", "indexing", "diagnostic"] as const) buckets[category].confirmedJpyMicros = null;
  }
  const classified = COST_CATEGORIES.reduce((sum, category) => sum + buckets[category].knownConfirmedJpyMicros, 0);
  if (classified !== confirmed) throw new Error("COST_BREAKDOWN_SUM_MISMATCH");
  return { version: COST_BREAKDOWN_VERSION, status: missingAmount || records.some(r => costCategory(r) === "unclassified") ? "PARTIAL" : "COMPLETE",
    confirmedJpyMicros: confirmed, retainedJpyMicros: retained,
    uncertainCalls: Math.max(total.uncertainCalls, unit.uncertainCalls ?? 0),
    unallocatedRetainedJpyMicros: retained === null ? null : retained - total.retainedJpyMicros,
    buckets, byPurpose: total.byPurpose, physicalIdentities: [...unique.keys()], missingBreakdownEvidence: missingAmount > 0 };
}
/** Runtime comparison excludes indexing/diagnosis, but never turns unknown allocation into zero. */
export function runtimeComparisonCost(cost: CostBreakdown | undefined): number | null {
  if (!cost || cost.missingBreakdownEvidence || cost.buckets.runtime.confirmedJpyMicros === null ||
    cost.buckets.runtime.uncertainCalls || cost.buckets.runtime.retainedJpyMicros ||
    cost.buckets.unclassified.physicalCalls || cost.buckets.unclassified.knownConfirmedJpyMicros ||
    cost.unallocatedRetainedJpyMicros === null || cost.unallocatedRetainedJpyMicros > 0) return null;
  return cost.buckets.runtime.confirmedJpyMicros / 1_000_000;
}
