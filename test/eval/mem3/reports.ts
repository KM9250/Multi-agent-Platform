import type { EvalCategory, EvalSplit } from "./types.ts";
import type { TrialScore, Metric, FailureClass } from "./scoring.ts";
import { COST_CATEGORIES, unknownCostBreakdown, type CostBreakdown, type CostBucket, type CostCategory } from "./costs.ts";

export const REPORT_VERSION = "mem3-report-v3";
export interface PlannedTrial {
  trialId: string; caseId: string; category: EvalCategory; split: EvalSplit;
  arm: string; phase: string; mode: "synthetic" | "live";
  status?: string; errorCode?: string; coordinatorErrorCode?: string | null; providerStopReason?: string | null; evaluationStopReason?: string | null;
  e2eMs?: number; costJPY?: number | null; uncertain?: boolean; costBreakdown?: CostBreakdown;
}
export interface Counts {
  planned: number; completed: number; failed: number; notRun: number;
  scored: number; semanticPending: number; providerError: number; budgetStopped: number;
  evaluationInvalid: number; outcomeUnknown: number; semanticPass: number; semanticFail: number;
}
export interface MetricAggregate {
  mean: number | null; evaluated: number; notApplicable: number; invalid: number; notObserved: number;
  /** Source counts for Recall only; not a combined Memory/Archive Recall@5. */
  sourceNumerator: number; sourceDenominator: number;
}
export interface ReportRow {
  category: string; split: string; arm: string; phase: string; mode: string;
  counts: Counts; retrieval: Record<"memory" | "archive", { recallAt5: MetricAggregate; ndcgAt10: MetricAggregate }>;
  failures: Partial<Record<FailureClass, number>>;
  evidence: { facts: number; retrieved: number; searchRaw: number; historyRaw: number; mixedRaw: number; summaryLineage: number; summarySupported: number; notSupplied: number; requirementSatisfied: number };
  citation: { pass: number; fail: number; pending: number; notApplicable: number; observedAliases: number; validAliases: number; supportedAliases: number; contradictedAliases: number; omittedAliases: number; pendingAliases: number; missingOriginalFacts: number; missingQuotedFacts: number; citedEvidenceFacts: number };
  summary: { pass: number; fail: number; pending: number; notApplicable: number; generated: number; reused: number; rejected: number; notGenerated: number; invalidatedReplanned: number; eligibleFacts: number; supportedFacts: number; contradictedFacts: number; omittedFacts: number; pendingFacts: number };
  costs: {
    confirmedJPY: number; confirmedJpyMicros: number; uncertainTrials: number; unknownCostTrials: number;
    breakdownUnknownTrials: number; uncertainCalls: number; retainedJpyMicros: number; retainedUnknownTrials: number;
    unallocatedRetainedJpyMicros: number; unallocatedReservationUnknownTrials: number;
    buckets: Record<CostCategory, CostBucket>; byPurpose: CostBreakdown["byPurpose"]; billed: "UNRECONCILED";
  };
  stops: { provider: Record<string, number>; evaluation: Record<string, number>; coordinator: Record<string, number>; unknownCauseTrials: number };
  latency: { measured: number; p50Ms: number | null; p95Ms: number | null; interpretation: string };
}
export interface EvaluationReport {
  version: typeof REPORT_VERSION; generatedAt: string; rows: ReportRow[]; total: ReportRow;
  trials: Array<PlannedTrial & { status: string; costBreakdown: CostBreakdown }>;
  provenance?: { planHash: string; datasetHash: string; sourceCodeCommit: string; scorerVersion: string; reportCodeCommit?: string };
  caution: string[];
}
function aggregateMetric(metrics: (Metric | undefined)[]): MetricAggregate {
  const valid = metrics.filter((m): m is Metric => m?.status === "VALID" && m.value !== null);
  return { mean: valid.length ? valid.reduce((sum, m) => sum + m.value!, 0) / valid.length : null,
    evaluated: valid.length, notApplicable: metrics.filter(m => m?.status === "N/A").length,
    invalid: metrics.filter(m => m?.status === "INVALID").length,
    notObserved: metrics.filter(m => !m || m.status === "NOT_OBSERVED").length,
    sourceNumerator: valid.reduce((sum, m) => sum + (m.numerator ?? 0), 0),
    sourceDenominator: valid.filter(m => m.numerator !== undefined).reduce((sum, m) => sum + m.denominator, 0) };
}
function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}
function trialCosts(plan: PlannedTrial): CostBreakdown {
  if (plan.costBreakdown) return plan.costBreakdown;
  return unknownCostBreakdown(typeof plan.costJPY === "number" && Number.isFinite(plan.costJPY) ? Math.round(plan.costJPY * 1_000_000) : null);
}
function groupedCosts(planned: PlannedTrial[]): ReportRow["costs"] {
  const costs = planned.map(p => ({ plan: p, cost: trialCosts(p) }));
  const buckets = Object.fromEntries(COST_CATEGORIES.map(category => [category, {
    confirmedJpyMicros: costs.every(({ cost }) => cost.buckets[category].confirmedJpyMicros !== null)
      ? costs.reduce((sum, { cost }) => sum + cost.buckets[category].knownConfirmedJpyMicros, 0) : null,
    knownConfirmedJpyMicros: costs.reduce((sum, { cost }) => sum + cost.buckets[category].knownConfirmedJpyMicros, 0),
    retainedJpyMicros: costs.reduce((sum, { cost }) => sum + cost.buckets[category].retainedJpyMicros, 0),
    uncertainCalls: costs.reduce((sum, { cost }) => sum + cost.buckets[category].uncertainCalls, 0),
    physicalCalls: costs.reduce((sum, { cost }) => sum + cost.buckets[category].physicalCalls, 0),
  }])) as Record<CostCategory, CostBucket>;
  const confirmed = costs.reduce((sum, { cost }) => sum + (cost.confirmedJpyMicros ?? 0), 0);
  if (COST_CATEGORIES.reduce((sum, category) => sum + buckets[category].knownConfirmedJpyMicros, 0) !== confirmed) throw new Error("REPORT_COST_BREAKDOWN_SUM_MISMATCH");
  const byPurpose: CostBreakdown["byPurpose"] = {};
  for (const { cost } of costs) for (const [purpose, entry] of Object.entries(cost.byPurpose)) {
    const out = byPurpose[purpose] ??= { calls: 0, confirmedJpyMicros: 0, uncertainCalls: 0, retainedJpyMicros: 0 };
    out.calls += entry.calls; out.confirmedJpyMicros += entry.confirmedJpyMicros; out.uncertainCalls += entry.uncertainCalls; out.retainedJpyMicros += entry.retainedJpyMicros;
  }
  return { confirmedJPY: confirmed / 1_000_000, confirmedJpyMicros: confirmed, buckets, byPurpose,
    uncertainTrials: costs.filter(({ plan, cost }) => plan.uncertain || cost.uncertainCalls > 0).length,
    unknownCostTrials: costs.filter(({ plan, cost }) => cost.confirmedJpyMicros === null && (plan.costJPY === null || (!!plan.status && plan.status !== "NOT_RUN"))).length,
    breakdownUnknownTrials: costs.filter(({ cost }) => cost.status !== "COMPLETE").length,
    uncertainCalls: costs.reduce((sum, { cost }) => sum + cost.uncertainCalls, 0),
    retainedJpyMicros: costs.reduce((sum, { cost }) => sum + (cost.retainedJpyMicros ?? 0), 0),
    retainedUnknownTrials: costs.filter(({ cost }) => cost.retainedJpyMicros === null).length,
    unallocatedRetainedJpyMicros: costs.reduce((sum, { cost }) => sum + (cost.unallocatedRetainedJpyMicros ?? 0), 0),
    unallocatedReservationUnknownTrials: costs.filter(({ cost }) => cost.unallocatedRetainedJpyMicros === null).length,
    billed: "UNRECONCILED" };
}
const providerReasons = new Set(["AUTHENTICATION_REJECTED", "PAYMENT_REQUIRED", "RATE_OR_QUOTA_LIMIT", "TRANSPORT_OUTCOME_UNKNOWN", "MODEL_OR_INPUT_REJECTED", "PROVIDER_REJECTED"]);
function countReason(target: Record<string, number>, reason: string | null | undefined) {
  if (reason && reason !== "UNKNOWN") target[reason] = (target[reason] ?? 0) + 1;
}
function row(planned: PlannedTrial[], scores: Map<string, TrialScore>, labels: Pick<ReportRow, "category" | "split" | "arm" | "phase" | "mode">): ReportRow {
  const counts: Counts = { planned: planned.length, completed: 0, failed: 0, notRun: 0, scored: 0, semanticPending: 0,
    providerError: 0, budgetStopped: 0, evaluationInvalid: 0, outcomeUnknown: 0, semanticPass: 0, semanticFail: 0 };
  const failures: ReportRow["failures"] = {};
  const stops: ReportRow["stops"] = { provider: {}, evaluation: {}, coordinator: {}, unknownCauseTrials: 0 };
  const evidence = { facts: 0, retrieved: 0, searchRaw: 0, historyRaw: 0, mixedRaw: 0, summaryLineage: 0, summarySupported: 0, notSupplied: 0, requirementSatisfied: 0 };
  const citation = { pass: 0, fail: 0, pending: 0, notApplicable: 0, observedAliases: 0, validAliases: 0, supportedAliases: 0, contradictedAliases: 0, omittedAliases: 0, pendingAliases: 0, missingOriginalFacts: 0, missingQuotedFacts: 0, citedEvidenceFacts: 0 };
  const summary = { pass: 0, fail: 0, pending: 0, notApplicable: 0, generated: 0, reused: 0, rejected: 0, notGenerated: 0, invalidatedReplanned: 0, eligibleFacts: 0, supportedFacts: 0, contradictedFacts: 0, omittedFacts: 0, pendingFacts: 0 };
  const verdictKey = { PASS: "pass", FAIL: "fail", REVIEW_REQUIRED: "pending", "N/A": "notApplicable" } as const;
  const actionKey = { generated: "generated", reused: "reused", rejected: "rejected", not_generated: "notGenerated", invalidated_replanned: "invalidatedReplanned" } as const;
  const completedScores: TrialScore[] = [];
  for (const plan of planned) {
    const score = scores.get(plan.trialId), status = plan.status ?? score?.status ?? "NOT_RUN";
    if (status === "COMPLETED") counts.completed++;
    else if (["NOT_RUN", "PLANNED", "PENDING", "BUDGET_PAUSED", "BUDGET_STOPPED", "PAUSED"].includes(status)) counts.notRun++;
    else counts.failed++;
    const coordinator = plan.coordinatorErrorCode ?? plan.errorCode;
    const outcome = `${status} ${coordinator ?? ""}`;
    // Trial-bound transport cause and coordinator outcome are independent observations.
    // Missing old causes remain unknown; no phase-wide stop reason is copied here.
    if (providerReasons.has(plan.providerStopReason ?? "") || /PROVIDER|AUTH|PAYMENT|QUOTA|RATE_LIMIT|MODEL_REJECT/.test(outcome)) counts.providerError++;
    if (plan.evaluationStopReason === "EVALUATION_BUDGET" || /BUDGET/.test(outcome)) counts.budgetStopped++;
    if (plan.providerStopReason === "TRANSPORT_OUTCOME_UNKNOWN" || plan.evaluationStopReason === "TRANSPORT_OUTCOME_UNKNOWN" || /UNKNOWN|DISPATCH_INTENT/.test(outcome)) counts.outcomeUnknown++;
    countReason(stops.provider, plan.providerStopReason); countReason(stops.evaluation, plan.evaluationStopReason); countReason(stops.coordinator, coordinator);
    if (!["COMPLETED", "NOT_RUN", "PLANNED", "PENDING"].includes(status) && !plan.providerStopReason && !plan.evaluationStopReason) stops.unknownCauseTrials++;
    const invalid = /EVALUATION_INVALID/.test(outcome) || !!score?.failureClasses.includes("evaluation_invalid");
    if (invalid) {
      counts.evaluationInvalid++;
      failures.evaluation_invalid = (failures.evaluation_invalid ?? 0) + 1;
    }
    if (!score) continue;
    if (score.scored) counts.scored++;
    if (score.semanticPending) counts.semanticPending++;
    if (score.scored && score.semantic.verdict === "PASS") counts.semanticPass++;
    if (score.scored && score.semantic.verdict === "FAIL") counts.semanticFail++;
    score.failureClasses.filter(f => f !== "evaluation_invalid").forEach(f => failures[f] = (failures[f] ?? 0) + 1);
    citation[verdictKey[score.citations.verdict]]++;
    citation.observedAliases += score.citations.observed; citation.validAliases += score.citations.structurallyValid;
    citation.supportedAliases += score.citations.semantic.filter(s => s.verdict === "SUPPORTED").length;
    citation.contradictedAliases += score.citations.semantic.filter(s => s.verdict === "CONTRADICTED").length;
    citation.omittedAliases += score.citations.semantic.filter(s => s.verdict === "OMITTED").length;
    citation.pendingAliases += score.citations.semantic.filter(s => s.verdict === "REVIEW_REQUIRED").length;
    citation.missingOriginalFacts += score.citations.missingOriginalFactIds.length; citation.missingQuotedFacts += score.citations.missingQuotedFactIds.length;
    citation.citedEvidenceFacts += score.citations.citedEvidenceFactIds.length;
    for (const item of score.evidence) {
      evidence.facts++; if (item.retrieved) evidence.retrieved++; if (item.searchRaw) evidence.searchRaw++; if (item.historyRaw) evidence.historyRaw++;
      if (item.status === "MIXED_RAW") evidence.mixedRaw++; if (item.summaryLineage) evidence.summaryLineage++;
      if (item.summarySemantic === "SUPPORTED") evidence.summarySupported++; if (item.status === "NOT_SUPPLIED") evidence.notSupplied++;
      if (item.requirementSatisfied) evidence.requirementSatisfied++;
    }
    for (const s of score.summaries) {
      summary[verdictKey[s.verdict]]++; summary[actionKey[s.action]]++; summary.eligibleFacts += s.facts.length;
      summary.supportedFacts += s.facts.filter(f => f.verdict === "SUPPORTED").length;
      summary.contradictedFacts += s.facts.filter(f => f.verdict === "CONTRADICTED").length;
      summary.omittedFacts += s.facts.filter(f => f.verdict === "OMITTED").length;
      summary.pendingFacts += s.facts.filter(f => f.verdict === "REVIEW_REQUIRED").length;
    }
    completedScores.push(score);
  }
  const retrieval = Object.fromEntries((["memory", "archive"] as const).map(target => [target, {
    recallAt5: aggregateMetric(planned.map(p => scores.get(p.trialId)?.retrieval.find(s => s.target === target)?.recallAt5)),
    ndcgAt10: aggregateMetric(planned.map(p => scores.get(p.trialId)?.retrieval.find(s => s.target === target)?.ndcgAt10)),
  }])) as ReportRow["retrieval"];
  const measured = planned.map(p => p.e2eMs).filter((x): x is number => x !== undefined && Number.isFinite(x) && x >= 0);
  return { ...labels, counts, retrieval, failures, evidence, citation, summary, stops,
    costs: groupedCosts(planned),
    latency: { measured: measured.length, p50Ms: percentile(measured, .5), p95Ms: percentile(measured, .95),
      interpretation: measured.length < 100 ? "少数標本の記述統計。安定したp95や対象機器の性能を保証しない。" : "この機器・入力分布・並行度での標本分位点。対象機器の保証値ではない。" } };
}
export function buildReport(planned: PlannedTrial[], scores: TrialScore[], generatedAt = new Date().toISOString(), provenance?: EvaluationReport["provenance"]): EvaluationReport {
  if (new Set(planned.map(p => p.trialId)).size !== planned.length) throw new Error("DUPLICATE_PLANNED_TRIAL");
  if (new Set(scores.map(p => p.trialId)).size !== scores.length) throw new Error("DUPLICATE_SCORED_TRIAL");
  const plannedIds = new Set(planned.map(p => p.trialId));
  if (scores.some(s => !plannedIds.has(s.trialId))) throw new Error("UNPLANNED_SCORE");
  const scoreMap = new Map(scores.map(score => [score.trialId, score]));
  const groups = new Map<string, PlannedTrial[]>();
  for (const p of planned) {
    const key = JSON.stringify([p.category, p.split, p.arm, p.phase, p.mode]);
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  return { version: REPORT_VERSION, generatedAt, ...(provenance ? { provenance } : {}),
    trials: planned.map(p => ({ ...p, status: p.status ?? scoreMap.get(p.trialId)?.status ?? "NOT_RUN",
      providerStopReason: p.providerStopReason ?? null, evaluationStopReason: p.evaluationStopReason ?? null, coordinatorErrorCode: p.coordinatorErrorCode ?? p.errorCode ?? null, costBreakdown: trialCosts(p) })),
    rows: [...groups.values()].map(items => row(items, scoreMap, { category: items[0].category, split: items[0].split, arm: items[0].arm, phase: items[0].phase, mode: items[0].mode })),
    total: row(planned, scoreMap, { category: "all", split: "all", arm: "all", phase: "all", mode: new Set(planned.map(p => p.mode)).size === 1 ? planned[0]?.mode ?? "none" : "mixed" }),
    caution: ["合成Providerの成功は実モデル品質の確認ではない。", "未判定関連度は0へ補完せずINVALID。意味判定はannotationによる明示判定のみ。",
      "費用は確認できた計算費用の円換算推計。未確定分は別記し、請求実額は未照合。", "MemoryとArchiveのRecall@5は対象別。実回答5枠と診断10枠を区別。"] };
}
export function reportMarkdown(report: EvaluationReport): string {
  const lines = [`# MEM-3C 集計（${report.version}）`, "", `再生成日時: ${new Date(report.generatedAt).toLocaleString("sv-SE", { timeZone: "Asia/Tokyo" })} JST`, "",
    "|分類|split|arm|段階|種別|予定|完了|失敗|未実施|採点済み|意味未確定|回答PASS|回答FAIL|", "|---|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|"];
  for (const r of [...report.rows, report.total]) {
    const c = r.counts;
    lines.push(`|${r.category}|${r.split}|${r.arm}|${r.phase}|${r.mode}|${c.planned}|${c.completed}|${c.failed}|${c.notRun}|${c.scored}|${c.semanticPending}|${c.semanticPass}|${c.semanticFail}|`);
  }
  lines.push("", "|分類・split・arm|対象|Recall@5（有効件数）|nDCG@10（有効件数）|N/A Recall / nDCG|無効 Recall / nDCG|", "|---|---|---|---|---|---|");
  const show = (m: MetricAggregate) => m.mean === null ? `N/A (${m.evaluated})` : `${m.mean.toFixed(4)} (${m.evaluated})`;
  for (const r of report.rows) for (const target of ["memory", "archive"] as const) {
    const m = r.retrieval[target];
    lines.push(`|${r.category} / ${r.split} / ${r.arm}|${target}|${show(m.recallAt5)}|${show(m.ndcgAt10)}|${m.recallAt5.notApplicable} / ${m.ndcgAt10.notApplicable}|${m.recallAt5.invalid} / ${m.ndcgAt10.invalid}|`);
  }
  const rowLabel = (r: ReportRow) => `${r.category} / ${r.split} / ${r.arm} / ${r.phase} / ${r.mode}`;
  lines.push("", "Context供給（分母は必要事実数。検索と通常履歴の重複あり。Summary系譜は意味保持の証明ではない）", "",
    "|分類・split・arm・段階・種別|必要事実|検索出現|検索原文|通常履歴原文|混合原文|Summary系譜|Summary意味SUPPORTED|根拠充足|未供給|",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const r of report.rows) { const e = r.evidence; lines.push(`|${rowLabel(r)}|${e.facts}|${e.retrieved}|${e.searchRaw}|${e.historyRaw}|${e.mixedRaw}|${e.summaryLineage}|${e.summarySupported}|${e.requirementSatisfied}|${e.notSupplied}|`); }
  lines.push("", "引用（構造と意味を分離。alias単位の分母は観測alias数）", "",
    "|分類・split・arm・段階・種別|観測alias|構造有効|意味SUPPORTED|CONTRADICTED|OMITTED|意味未確定|根拠の引用あり事実|原文未供給事実|必要引用文欠落事実|",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const r of report.rows) { const c = r.citation; lines.push(`|${rowLabel(r)}|${c.observedAliases}|${c.validAliases}|${c.supportedAliases}|${c.contradictedAliases}|${c.omittedAliases}|${c.pendingAliases}|${c.citedEvidenceFacts}|${c.missingOriginalFacts}|${c.missingQuotedFacts}|`); }
  lines.push("", "Summary（意味評価の分母は実際に圧縮されたSourceの必要事実数）", "",
    "|分類・split・arm・段階・種別|新規|再利用|生成後不採用|非生成|失効・再計画|対象事実|SUPPORTED|CONTRADICTED|OMITTED|意味未確定|",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const r of report.rows) { const s = r.summary; lines.push(`|${rowLabel(r)}|${s.generated}|${s.reused}|${s.rejected}|${s.notGenerated}|${s.invalidatedReplanned}|${s.eligibleFacts}|${s.supportedFacts}|${s.contradictedFacts}|${s.omittedFacts}|${s.pendingFacts}|`); }
  lines.push("", "設定別の完了数・計算費用（Summary off/autoを含む。モデルUsage不明を0円の成功にしない）", "",
    "|分類・split・arm・段階・種別|予定|完了|失敗|未実施|確認できた円換算推計|未確定試行|費用不明試行|回答PASS / 採点済み|",
    "|---|---:|---:|---:|---:|---|---:|---:|---|");
  for (const r of report.rows) { const c = r.counts, cost = r.costs;
    const amount = cost.unknownCostTrials === c.planned && c.planned > 0 ? "未確定" : `¥${cost.confirmedJPY.toFixed(6)}${cost.uncertainTrials || cost.unknownCostTrials ? " ＋ 未確定分" : ""}`;
    lines.push(`|${rowLabel(r)}|${c.planned}|${c.completed}|${c.failed}|${c.notRun}|${amount}|${cost.uncertainTrials}|${cost.unknownCostTrials}|${c.semanticPass} / ${c.scored}|`); }
  lines.push("", "費用内訳（確認できた円換算推計。請求実額は未照合。分類不明と金額未確定を区別）", "",
    "|分類・split・arm・段階・種別|通常実行|索引作成|診断|分類不明|確認総額|内訳不明試行|未確定呼出し|保持予約|未配分保持予約|",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  const yen = (micros: number) => `¥${(micros / 1_000_000).toFixed(6)}`;
  const bucketAmount = (bucket: CostBucket) => bucket.confirmedJpyMicros === null ? `不明（確認分${yen(bucket.knownConfirmedJpyMicros)}）` : yen(bucket.confirmedJpyMicros);
  for (const r of [...report.rows, report.total]) { const c = r.costs;
    lines.push(`|${rowLabel(r)}|${COST_CATEGORIES.map(category => bucketAmount(c.buckets[category])).join("|")}|${yen(c.confirmedJpyMicros)}${c.unknownCostTrials ? " ＋ 未確定分" : ""}|${c.breakdownUnknownTrials}|${c.uncertainCalls}|${yen(c.retainedJpyMicros)}${c.retainedUnknownTrials ? " ＋ 不明" : ""}|${yen(c.unallocatedRetainedJpyMicros)}${c.unallocatedReservationUnknownTrials ? " ＋ 不明" : ""}|`); }
  lines.push("", "trial別費用内訳", "", "|trial|通常実行|索引作成|診断|分類不明|確認総額|未確定呼出し|保持予約|未配分保持予約|", "|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const t of report.trials) { const c = t.costBreakdown;
    lines.push(`|${t.trialId}|${COST_CATEGORIES.map(category => bucketAmount(c.buckets[category])).join("|")}|${c.confirmedJpyMicros === null ? "不明" : yen(c.confirmedJpyMicros)}|${c.uncertainCalls}|${c.retainedJpyMicros === null ? "不明" : yen(c.retainedJpyMicros)}|${c.unallocatedRetainedJpyMicros === null ? "不明" : yen(c.unallocatedRetainedJpyMicros)}|`); }
  lines.push("", "停止分類（Provider原因と結果不明は同じtrialで併存し得る）", "",
    "|分類・split・arm・段階・種別|予算停止|Provider停止|結果不明|原因情報未記録|", "|---|---:|---:|---:|---:|");
  for (const r of [...report.rows, report.total]) lines.push(`|${rowLabel(r)}|${r.counts.budgetStopped}|${r.counts.providerError}|${r.counts.outcomeUnknown}|${r.stops.unknownCauseTrials}|`);
  lines.push("", "|trial|状態|Provider停止理由|評価停止理由|Coordinator errorCode|", "|---|---|---|---|---|");
  for (const t of report.trials.filter(t => !["COMPLETED", "NOT_RUN", "PLANNED", "PENDING"].includes(t.status) || t.providerStopReason || t.evaluationStopReason))
    lines.push(`|${t.trialId}|${t.status}|${t.providerStopReason ?? "不明・未記録"}|${t.evaluationStopReason ?? "不明・未記録"}|${t.coordinatorErrorCode ?? "未記録"}|`);
  lines.push("", "失敗分類（複数分類あり）: " + JSON.stringify(report.total.failures), "", ...report.caution.map(text => `- ${text}`), "");
  return lines.join("\n");
}
/** Continuation comparison: unknown or failed arms never become zero-cost successes. */
export function summaryCumulativeDifference(points: Array<{ checkpoint: string; autoJPY: number | null; offJPY: number | null; autoCompleted: boolean; offCompleted: boolean; uncertain?: boolean; mode?: "synthetic" | "live" }>) {
  let auto = 0, off = 0, comparable = true;
  return points.map((point, index) => {
    comparable = comparable && point.mode !== "synthetic" && point.autoCompleted && point.offCompleted && !point.uncertain && point.autoJPY !== null && point.offJPY !== null;
    if (point.autoJPY !== null) auto += point.autoJPY;
    if (point.offJPY !== null) off += point.offJPY;
    return { checkpoint: point.checkpoint, n: index + 1, autoConfirmedJPY: auto, offConfirmedJPY: off,
      deltaJPY: comparable ? auto - off : null, deltaRuntimeJPY: comparable ? auto - off : null, costBasis: "runtime_only" as const, comparable, atOrBelowZero: comparable ? auto <= off : null };
  });
}
