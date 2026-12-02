import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync, openSync, fsyncSync, closeSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EvalDataset, EvalCase } from "./types.ts";
import { datasetHashes } from "./dataset.ts";
import { validatePriceSnapshot, priceSnapshotHash, type PriceSnapshot } from "./costs.ts";
import { getGeminiModelCapability, type GeminiThinkingLevel } from "../../../shared/model-capabilities.ts";
import { DEFAULT_GENERATION_LIMITS, MAX_GENERATION_OUTPUT_TOKENS, type GenerationLimits } from "../../../server/generation/types.ts";

export const PLAN_VERSION = "mem3-plan-v1";
export const EVALUATION_ID = "MEM-3C-2026-12-01";
export type Phase = "S1" | "S2" | "S4";
export interface TrialArm {
  name: "baseline" | "memory-hybrid" | "summary-off" | "decision" | "worker" | "continuation-auto" | "continuation-off";
  memoryMode: "lexical" | "hybrid";
  summaryMode: "off" | "auto";
  decision: boolean;
  worker: boolean;
}
export interface PlannedTrial {
  id: string; caseId: string; scenarioId: string; split: "dev" | "heldout";
  category: EvalCase["category"]; phase: Phase; arm: TrialArm;
  repetition: 1; reason: string; sequence: number; environmentKey: string;
  continuedConversation?: boolean;
}
export interface EvalPlan {
  version: typeof PLAN_VERSION; evaluationId: string; campaignId: string;
  createdAt: string; timeZone: "Asia/Tokyo"; mode: "synthetic" | "live";
  outputRoot: string; ledgerDir: string; codeCommit: string; implementationHash: string;
  dataset: EvalDataset; datasetHash: string; splitHash: string; scoringVersion: string; scoringHash: string;
  price: PriceSnapshot; priceHash: string;
  model: string; allowedModels: string[]; thinkingBudget?: number; thinkingLevel?: GeminiThinkingLevel;
  /** New live campaigns bind the shared ledger explicitly, including across worktrees. */
  ledgerBinding?: "explicit-shared-v1";
  expectedModelVersions?: string[];
  scope?: "full" | "dev-smoke";
  budgetJpy: number; budgetSource: "provisional_default" | "explicit_configuration";
  limits: GenerationLimits; matrix: PlannedTrial[];
  comparison: { kind: "fixed-input-and-continuation"; seed: "unsupported"; temperature: "unsupported"; heldoutUse: "unused" | "previously_used" };
  planHash: string;
}
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().filter(k => (value as any)[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonical((value as any)[k])}`).join(",")}}`;
}
export function digest(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
/** Durable rename plus file/directory fsync; no half-written plan or checkpoint. */
export function saveJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  const fd = openSync(tmp, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  const dir = openSync(dirname(path), "r"); try { fsyncSync(dir); } finally { closeSync(dir); }
}
export function implementationHash(repo = process.cwd()): string {
  const inputs = ["server", "shared", "services", "utils", "constants.ts", "types.ts", "package.json", "package-lock.json", "test/eval/mem3", "test/fixtures/mem3-eval", "test/ts-loader.mjs"];
  const paths = execFileSync("git", ["ls-files", "-z", ...inputs], { cwd: repo, encoding: "utf8" }).split("\0").filter(Boolean);
  // Include newly added evaluator files before their first commit, without git add side effects.
  const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z", ...inputs], { cwd: repo, encoding: "utf8" }).split("\0").filter(Boolean);
  const offlineOnly = new Set(["test/eval/mem3/reports.ts", "test/eval/mem3/scoring.ts", "test/eval/mem3/annotations.ts"]);
  return digest([...new Set([...paths, ...untracked])].filter(path=>!offlineOnly.has(path)).sort().map(path => [path, createHash("sha256").update(readFileSync(resolve(repo, path))).digest("hex")]));
}
export function makeMatrix(dataset: EvalDataset): PlannedTrial[] {
  const matrix: PlannedTrial[] = [];
  function add(c: EvalCase, arm: TrialArm, reason: string) {
    matrix.push({ id: `${c.id}--${arm.name}--1`, caseId: c.id, scenarioId: c.scenarioId, split: c.split,
      category: c.category, phase: c.split === "heldout" ? "S4" : "S2", arm, repetition: 1, reason,
      sequence: matrix.length, environmentKey: `${c.category === "summary" ? c.scenarioId : c.id}--${arm.name}` });
  }
  const arm = (c: EvalCase): TrialArm => ({ name: "baseline", memoryMode: "lexical", summaryMode: c.execution.summaryMode, decision: false, worker: false });
  for (const c of dataset.cases) add(c, arm(c), "現行設定の基準測定。基本1試行。");
  for (const c of dataset.cases.filter(c => c.gold.relevance.some(j => dataset.scenarios.find(s => s.id === c.scenarioId)!.sources.some(s => s.logicalId === j.logicalId && s.target === "memory" && j.grade === 2))))
    add(c, { ...arm(c), name: "memory-hybrid", memoryMode: "hybrid" }, "Memoryが必要なケースのみlexical/hybridを比較。");
  for (const c of dataset.cases.filter(c => c.category === "summary"))
    add(c, { ...arm(c), name: "summary-off", summaryMode: "off" }, "独立DBの同一prefixからoff/auto。3チェックポイントは継続比較として区別。");
  for (const c of dataset.cases.filter(c => c.split === "dev" && ["memory", "summary"].includes(c.category) && (!c.checkpoint || c.checkpoint === "initial")).filter((c, i, all) => all.findIndex(x => x.category === c.category) === i)) {
    add(c, { ...arm(c), name: "decision", decision: true }, "dev代表2件のdecision影響確認。");
    add(c, { ...arm(c), name: "worker", worker: true }, "dev代表2件の固定Worker影響確認。");
  }
  const continuedScenario = dataset.cases.find(c => c.category === "summary" && c.split === "dev")!.scenarioId;
  for (const c of dataset.cases.filter(c => c.scenarioId === continuedScenario)) {
    for (const name of ["continuation-auto", "continuation-off"] as const) {
      add(c, { ...arm(c), name, summaryMode: name === "continuation-auto" ? "auto" : "off" }, "dev1シナリオのみ。回答による履歴分岐を含む累積ΔC(n)を固定prefix主比較と分けて確認。");
      matrix[matrix.length-1].continuedConversation = true;
    }
  }
  const smoke = matrix.find(t => t.category === "memory" && t.split === "dev" && t.arm.name === "baseline")!;
  smoke.phase = "S1"; smoke.reason += " S1実疎通として再利用し、S2で再送しない。";
  const phases = { S1: 0, S2: 1, S4: 2 };
  matrix.sort((a,b) => phases[a.phase]-phases[b.phase] || a.sequence-b.sequence);
  return matrix.map((t, sequence) => ({ ...t, sequence }));
}
export function makePlan(options: { dataset: EvalDataset; mode: "synthetic" | "live"; outputRoot: string; price: PriceSnapshot; model: string; allowedModels: string[]; budgetJpy?: number; repo?: string;
  thinkingBudget?: number; thinkingLevel?: GeminiThinkingLevel; expectedModelVersions?: string[]; ledgerDir?: string; scope?: "full" | "dev-smoke"; maxOutputTokens?: number }): EvalPlan {
  const sourceRoot=resolve(fileURLToPath(new URL("../../../",import.meta.url))),outputRoot=resolve(options.outputRoot);
  if(outputRoot===sourceRoot||outputRoot.startsWith(sourceRoot+"/")||sourceRoot.startsWith(outputRoot+"/"))throw new Error("EVALUATION_OUTPUT_MUST_BE_OUTSIDE_SOURCE_TREE");
  validatePriceSnapshot(options.price);
  if (!options.allowedModels.includes(options.model) || options.model !== options.price.generation.model) throw new Error("MODEL_PRICE_ALLOWLIST_MISMATCH");
  if ((options.mode === "synthetic") !== (options.model === "synthetic")) throw new Error("EXPLICIT_SYNTHETIC_LIVE_MODEL_REQUIRED");
  const repo = realpathSync(options.repo ?? process.cwd());
  const budgetJpy = options.budgetJpy ?? 1000;
  if (!Number.isFinite(budgetJpy) || budgetJpy <= 0 || budgetJpy > 1000) throw new Error("BUDGET_MUST_NOT_EXCEED_PROVISIONAL_1000_JPY");
  // A named shared live ledger is required; moving a checkout must not reset spend.
  if (options.mode === "live" && !options.ledgerDir) throw new Error("EXPLICIT_SHARED_LEDGER_DIR_REQUIRED");
  const ledgerDir = resolve(options.ledgerDir ?? resolve(repo, "work", "mem3c-global-ledger", options.mode));
  if (ledgerDir === outputRoot || ledgerDir.startsWith(outputRoot + "/") || outputRoot.startsWith(ledgerDir + "/")) throw new Error("LEDGER_MUST_BE_SEPARATE_FROM_CAMPAIGN_OUTPUT");
  const capability = getGeminiModelCapability(options.model);
  const thinking: {thinkingBudget?: number; thinkingLevel?: GeminiThinkingLevel} = capability ? { thinkingLevel: options.thinkingLevel ?? "low" as GeminiThinkingLevel } : { thinkingBudget: options.thinkingBudget ?? 0 };
  if (capability && (options.thinkingBudget !== undefined || !capability.thinkingLevels.includes(thinking.thinkingLevel!))) throw new Error("THINKING_CONFIGURATION_UNSUPPORTED");
  if (!capability && options.thinkingLevel !== undefined) throw new Error("THINKING_CONFIGURATION_UNSUPPORTED");
  const expectedModelVersions = options.expectedModelVersions ?? (capability && options.mode === "live" ? [options.model] : undefined);
  if (expectedModelVersions && (!expectedModelVersions.length || expectedModelVersions.length > 16 || new Set(expectedModelVersions).size !== expectedModelVersions.length || expectedModelVersions.some(id => !/^gemini-[A-Za-z0-9._-]{1,120}$/.test(id)))) throw new Error("INVALID_EXPECTED_MODEL_VERSIONS");
  if (options.scope !== undefined && !["full", "dev-smoke"].includes(options.scope)) throw new Error("INVALID_EVALUATION_SCOPE");
  const priorLedger = existsSync(resolve(ledgerDir,"evaluation.json")) ? JSON.parse(readFileSync(resolve(ledgerDir,"evaluation.json"),"utf8")) : undefined;
  const limits = { ...DEFAULT_GENERATION_LIMITS, ...(capability ? {maxOutputTokens:8192} : {}), ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }) };
  if (!Number.isSafeInteger(limits.maxOutputTokens) || limits.maxOutputTokens <= 0 || limits.maxOutputTokens > Math.min(MAX_GENERATION_OUTPUT_TOKENS, capability?.maxOutputTokens ?? MAX_GENERATION_OUTPUT_TOKENS)) throw new Error("OUTPUT_TOKEN_LIMIT_UNSUPPORTED");
  const matrix = makeMatrix(options.dataset);
  const selected = options.scope === "dev-smoke" ? matrix.filter(t => t.arm.name === "baseline" && t.split === "dev" && (!options.dataset.cases.find(c => c.id === t.caseId)!.checkpoint || options.dataset.cases.find(c => c.id === t.caseId)!.checkpoint === "initial"))
    .filter((t, i, all) => all.findIndex(other => other.category === t.category) === i).map((t, sequence) => ({ ...t, sequence })) : matrix;
  const plan: EvalPlan = { version: PLAN_VERSION, evaluationId: EVALUATION_ID, campaignId: randomUUID(), createdAt: new Date().toISOString(), timeZone: "Asia/Tokyo",
    mode: options.mode, outputRoot, ledgerDir, codeCommit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(), implementationHash: implementationHash(repo),
    dataset: options.dataset, ...datasetHashes(options.dataset),
    price: options.price, priceHash: priceSnapshotHash(options.price), model: options.model, allowedModels: options.allowedModels,
    ...thinking, ...(options.ledgerDir ? { ledgerBinding: "explicit-shared-v1" as const } : {}),
    ...(expectedModelVersions ? { expectedModelVersions } : {}), ...(options.scope ? { scope: options.scope } : {}), budgetJpy, budgetSource: options.budgetJpy === undefined ? "provisional_default" : "explicit_configuration",
    limits, matrix: selected, comparison: { kind: "fixed-input-and-continuation", seed: "unsupported", temperature: "unsupported", heldoutUse: priorLedger?.heldoutHistory?.length ? "previously_used" : "unused" }, planHash: "" };
  plan.planHash = digest({ ...plan, planHash: undefined });
  return plan;
}
export function readPlan(path: string): EvalPlan {
  const plan = JSON.parse(readFileSync(path, "utf8")) as EvalPlan;
  if (plan.version !== PLAN_VERSION || plan.planHash !== digest({ ...plan, planHash: undefined }) || plan.datasetHash !== digest(plan.dataset) || plan.priceHash !== priceSnapshotHash(plan.price)) throw new Error("PLAN_INTEGRITY_FAILED");
  return plan;
}
