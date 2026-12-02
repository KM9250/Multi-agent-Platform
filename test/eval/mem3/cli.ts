#!/usr/bin/env node
/** Only `run/resume --mode live` can construct real adapters. All other commands are offline. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { makePlan, readPlan, saveJson, implementationHash, digest, type EvalPlan, type PlannedTrial } from "./plan.ts";
import { EvaluationLedger, EvaluationControlError, formatPhaseReport, type EvaluationCheckpoint, type StopReason } from "./budget.ts";
import { assertPriceSnapshotCurrent, nativeMicrosToJpyMicros, type PriceSnapshot, costsFromArtifact, costBreakdownFromUnit, runtimeComparisonCost } from "./costs.ts";
import { createObservedFetch } from "./transport.ts";
import type { GeminiThinkingLevel } from "../../../shared/model-capabilities.ts";
import { GeminiProvider } from "../../../server/generation/provider.ts";
import { annotationTemplate, SCORER_VERSION, type TrialAnnotation } from "./annotations.ts";
import { scoreTrial, type TrialScore } from "./scoring.ts";
import { buildReport, reportMarkdown, summaryCumulativeDifference, REPORT_VERSION } from "./reports.ts";

export interface TrialState {
  status: string; artifact?: string; unitId: string; attemptId?: string;
  reservationState?: "NOT_CREATED" | "RESERVED" | "DISPATCHED" | "UNKNOWN";
  reason?: string; providerStopReason?: StopReason; evaluationStopReason?: StopReason;
  coordinatorErrorCode?: string; startedAt: string; completedAt?: string;
}
interface Checkpoint { version: "mem3-execution-v1"; planHash: string; trials: Record<string, TrialState>; phases: Record<string, unknown>; heldoutHistory: Array<{ at: string; action: string; planHash: string }> }
function json<T = any>(path: string): T { return JSON.parse(readFileSync(path, "utf8")); }
function args(argv: string[]) {
  const [command, ...rest] = argv, flags: Record<string, string> = {};
  for (let i=0;i<rest.length;i+=2) {
    if (!/^--[a-z-]+$/.test(rest[i]) || rest[i+1] === undefined || rest[i+1].startsWith("--") || flags[rest[i].slice(2)] !== undefined) throw new Error("INVALID_CLI_ARGUMENTS");
    flags[rest[i].slice(2)] = rest[i+1];
  }
  return { command, flags };
}
function required(flags: Record<string,string>, name: string) { if (!flags[name]) throw new Error(`REQUIRED_${name.toUpperCase().replaceAll("-","_")}`); return flags[name]; }
const checkpointPath = (plan: EvalPlan) => join(plan.outputRoot, "checkpoint.json");
function checkpoint(plan: EvalPlan): Checkpoint {
  if (!existsSync(checkpointPath(plan))) return { version: "mem3-execution-v1", planHash: plan.planHash, trials: {}, phases: {}, heldoutHistory: [] };
  const cp = json<Checkpoint>(checkpointPath(plan));
  if (cp.version !== "mem3-execution-v1" || cp.planHash !== plan.planHash) throw new Error("CHECKPOINT_PLAN_MISMATCH");
  return cp;
}
function syntheticPrice(): PriceSnapshot {
  return { version: "synthetic-zero-api-cost-v1", currency: "JPY", source: "offline synthetic transport; no paid API", retrievedAt: "2026-12-01T00:00:00+09:00", effectiveAt: "2026-12-01T00:00:00+09:00",
    generation: { model: "synthetic", inputMicrosPerMillion: 0, outputMicrosPerMillion: 0, unit: "million_tokens" },
    embedding: { model: "synthetic", priceMicrosPerThousandTokens: 0, unit: "thousand_tokens" },
    fx: { jpyPerCurrency: "1", source: "JPY identity", referenceAt: "2026-12-01T00:00:00+09:00", retrievedAt: "2026-12-01T00:00:00+09:00" }, taxesIncluded: false, paymentFeesIncluded: false, billingVerified: false };
}
function openLedger(plan: EvalPlan) {
  const expected = resolve("work/mem3c-global-ledger", plan.mode);
  if (plan.ledgerBinding !== "explicit-shared-v1" && resolve(plan.ledgerDir) !== expected) throw new Error("GLOBAL_LEDGER_PATH_CHANGED");
  if (plan.ledgerBinding === "explicit-shared-v1" && resolve(plan.ledgerDir) !== plan.ledgerDir) throw new Error("GLOBAL_LEDGER_PATH_CHANGED");
  return EvaluationLedger.open({ ledgerDir: plan.ledgerDir, evaluationId: plan.evaluationId, mode: plan.mode,
    ...(plan.budgetSource === "explicit_configuration" ? { limitJpy: plan.budgetJpy } : {}), priceSnapshot: plan.price });
}
function saveStage(plan: EvalPlan, cp: Checkpoint, ledger: EvaluationLedger, phase: string, status: "COMPLETED"|"PAUSED"|"FAILED", condition = "なし") {
  const report = ledger.phaseReport(phase,status,condition); cp.phases[phase] = report;
  saveJson(checkpointPath(plan), cp); saveJson(join(plan.outputRoot,"cost-checkpoint.json"),ledger.checkpoint());
  saveJson(join(plan.outputRoot,`phase-${phase}.json`),report); console.log(formatPhaseReport(report));
}
/** A whole normal Run plus capped index work and diagnostic Run is reserved before fixture/Run creation. */
export function trialReservation(plan: EvalPlan, trial: PlannedTrial) {
  const scenario = plan.dataset.scenarios.find(s=>s.id===trial.scenarioId)!;
  const documents = trial.arm.memoryMode === "hybrid" ? scenario.sources.filter(s=>s.target==="memory").length : 0;
  const docMicros = documents * Math.ceil(8192 * plan.price.embedding.priceMicrosPerThousandTokens / 1000);
  const native = plan.limits.maxCostMicros * 2 + docMicros;
  return { reservationJpyMicros: plan.mode === "synthetic" ? 0 : nativeMicrosToJpyMicros(native,plan.price), maxPhysicalCalls: plan.limits.maxCalls * 2 + documents };
}
/** Transport reasons are bound to this attempt, never copied from a campaign-wide stop. */
export function trialStopReasons(snapshot: EvaluationCheckpoint, unitId: string): Pick<TrialState,"providerStopReason"|"evaluationStopReason"> {
  const event = snapshot.transports.find(t=>t.unitId===unitId && t.reason);
  return event?.reason ? {providerStopReason:event.reason} : {};
}
function reservationState(snapshot: EvaluationCheckpoint, unitId: string): TrialState["reservationState"] {
  if (snapshot.transports.some(t=>t.unitId===unitId)) return "DISPATCHED";
  if (!snapshot.units[unitId]) return "NOT_CREATED";
  return snapshot.units[unitId].status === "RESERVED" ? "RESERVED" : "UNKNOWN";
}
function reservationFailure(error: unknown): { reason: string; evaluationStopReason: StopReason } {
  const systemCode = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  const code = error instanceof EvaluationControlError ? error.code :
    typeof systemCode === "string" && ["EACCES","ENOSPC","EROFS","EIO","EPERM","EMFILE","ENFILE"].includes(systemCode)
      ? systemCode : "RESERVATION_STORAGE_FAILURE";
  return { reason:code, evaluationStopReason: code === "EVALUATION_BUDGET" ? "EVALUATION_BUDGET" :
    /STORAGE|LOCK/.test(code) || !(error instanceof EvaluationControlError) ? "STORAGE_FAILURE" : "EVALUATION_INVALID" };
}
/** Postprocessing failures must not erase the observed model/tariff uncertainty. */
function unverifiedModelIdentity(artifact: any): boolean {
  const codes = ["MODEL_VERSION_MISSING", "MODEL_VERSION_MISMATCH"];
  return codes.includes(artifact?.errorCode) || codes.includes(artifact?.modelIdentityError) ||
    (Array.isArray(artifact?.providerOutputs) && artifact.providerOutputs.some((output: any) =>
      output?.finish !== "REJECTED" && ["MISSING", "MISMATCH"].includes(output?.modelVerification)));
}
/** Dependencies are internal test injection only; the CLI exposes no bypass of preflight or send controls. */
export async function executePlan(plan: EvalPlan, options: { resume: boolean; mode: string; through: string; ack?: string }, dependencies: {
  openLedger?: typeof openLedger; executeTrial?: typeof import("./runner.ts").executeTrial; fetch?: typeof fetch;
} = {}) {
  if (options.mode !== plan.mode) throw new Error("EXPLICIT_RUN_MODE_MISMATCH");
  if (!["S1","S2","S4"].includes(options.through)) throw new Error("INVALID_THROUGH_PHASE");
  if (implementationHash() !== plan.implementationHash) throw new Error("IMPLEMENTATION_CHANGED_REPLAN_WITH_RECORDED_REASON_REQUIRED");
  const cp = checkpoint(plan), ledger = (dependencies.openLedger ?? openLedger)(plan);
  try {
    ledger.registerCampaign(plan.campaignId,plan.outputRoot);
    if (ledger.checkpoint().stop) {
      if (!options.resume || !options.ack) throw new Error("EXPLICIT_RESUME_ACK_REQUIRED");
      ledger.resume(options.ack);
    }
    if (plan.mode === "live") {
      if (!process.env.GEMINI_API_KEY) { ledger.pause("KEY_UNAVAILABLE"); saveStage(plan,cp,ledger,"S1","PAUSED","GEMINI_API_KEYを同じ実行プロセスへ設定しresumeする。"); return; }
      const provider = new GeminiProvider({ apiKey: process.env.GEMINI_API_KEY, allowedModels: plan.allowedModels });
      provider.validateGenerationSettings(plan.model,{thinkingBudget:plan.thinkingBudget,thinkingLevel:plan.thinkingLevel,maxOutputTokens:plan.limits.maxOutputTokens});
      assertPriceSnapshotCurrent(plan.price);
    }
    const executeTrial = dependencies.executeTrial ?? (await import("./runner.ts")).executeTrial;
    let activePhase = "S1";
    const limit = { S1: 1, S2: 2, S4: 4 }[options.through]!;
    for (const trial of plan.matrix.filter(t=>Number(t.phase.slice(1))<=limit)) {
      const prior = cp.trials[trial.id];
      if (prior) {
        if (prior.status === "STARTING" || prior.status === "BUDGET_PAUSED") {
          const snapshot = ledger.checkpoint();
          const unit = snapshot.units[prior.unitId];
          const noDispatch = !snapshot.transports.some(t=>t.unitId===prior.unitId) && !(unit?.calls.length);
          const provenUnsent = options.resume && noDispatch && (prior.status === "STARTING"
            ? unit?.status === "RESERVED"
            : !!options.ack && prior.evaluationStopReason === "EVALUATION_BUDGET" &&
              (unit?.status === "RESERVED" || (!unit && prior.reservationState === "NOT_CREATED")));
          if (!provenUnsent) { ledger.pause("EVALUATION_INVALID"); saveStage(plan,cp,ledger,trial.phase,"PAUSED","未完了attemptのDB・transport intentを照合する。自動再送しない。"); return; }
          // Same idempotent request and dedicated DB; never remove prior Summary/receipt evidence.
        } else continue;
      }
      if (trial.phase !== activePhase) {
        saveStage(plan,cp,ledger,activePhase,"COMPLETED");
        if (activePhase === "S2") saveStage(plan,cp,ledger,"S3","COMPLETED","設定変更なし。事前固定条件を維持。");
        activePhase = trial.phase;
      }
      if (trial.split === "heldout" && !cp.heldoutHistory.length) {
        const exposure=ledger.recordHeldoutUse({campaignId:plan.campaignId,datasetHash:plan.datasetHash,splitHash:plan.splitHash,scoringHash:plan.scoringHash,
          settingsHash:digest({model:plan.model,thinkingBudget:plan.thinkingBudget,thinkingLevel:plan.thinkingLevel,expectedModelVersions:plan.expectedModelVersions,limits:plan.limits,matrix:plan.matrix}),implementationHash:plan.implementationHash,codeCommit:plan.codeCommit});
        cp.heldoutHistory.push({at:new Date().toISOString(),action:exposure.previousExposure?"previously_exposed_no_fresh_final_claim":"first_final_evaluation_no_tuning",planHash:plan.planHash});saveJson(checkpointPath(plan),cp);
      }
      const unitId = `${plan.campaignId}/${trial.id}/attempt1`;
      if (prior && prior.unitId !== unitId) throw new Error("TRIAL_ATTEMPT_IDENTITY_MISMATCH");
      try { ledger.reserve({ unitId,campaignId:plan.campaignId,phase:trial.phase,trialId:trial.id,attemptId:"attempt1",...trialReservation(plan,trial) }); }
      catch (error) {
        const failure = reservationFailure(error);
        cp.trials[trial.id] = {status:failure.evaluationStopReason === "EVALUATION_BUDGET" ? "BUDGET_PAUSED" : "EVALUATION_INVALID",
          unitId,attemptId:"attempt1",reservationState:reservationState(ledger.checkpoint(),unitId),
          startedAt:prior?.startedAt??new Date().toISOString(),...failure};
        // Persist the affected trial even if the ledger itself has become unwritable.
        saveJson(checkpointPath(plan),cp);
        if (!ledger.checkpoint().stop) {
          try { ledger.pause(failure.evaluationStopReason); }
          catch { saveStage(plan,cp,ledger,trial.phase,"FAILED","台帳の保存失敗を修復し、対象attemptの未送信状態を照合する。"); return; }
        }
        saveStage(plan,cp,ledger,trial.phase,"PAUSED","保存済み予約と総額上限を確認し、明示resumeと--ackで再開する。上限を自動引上げしない。"); return;
      }
      cp.trials[trial.id] = { status:"STARTING",unitId,attemptId:"attempt1",reservationState:"RESERVED",startedAt:prior?.startedAt??new Date().toISOString() }; saveJson(checkpointPath(plan),cp);
      try {
        const artifact = await executeTrial({
          case: plan.dataset.cases.find(c=>c.id===trial.caseId)!, scenario: plan.dataset.scenarios.find(s=>s.id===trial.scenarioId)!,
          trialId:trial.id, scenarioRoot:join(plan.outputRoot,"environments",trial.environmentKey), mode:plan.mode,
          model:plan.model, pricing:{ version:plan.price.version,currency:plan.price.currency,validFrom:plan.price.effectiveAt,...(plan.price.validUntil?{validUntil:plan.price.validUntil}:{}),...plan.price.generation },
          limits:plan.limits, arm:trial.arm, fetch:plan.mode === "live" ? createObservedFetch({ledger,unitId,fetch:dependencies.fetch}) : undefined,
          thinkingBudget:plan.thinkingBudget,thinkingLevel:plan.thinkingLevel,expectedModelVersions:plan.expectedModelVersions,
          assertCanDispatch:()=>{ledger.assertCanDispatch();if(plan.mode==="live")try{assertPriceSnapshotCurrent(plan.price);}catch(error){ledger.pause("EVALUATION_INVALID");throw error;}},continuedConversation:trial.continuedConversation??false,
          onModelIdentityError:()=>{cp.trials[trial.id].evaluationStopReason="EVALUATION_INVALID";ledger.pause("EVALUATION_INVALID");},
          onProviderError:()=>{cp.trials[trial.id].evaluationStopReason="TRANSPORT_OUTCOME_UNKNOWN";if(!ledger.checkpoint().stop)ledger.pause("TRANSPORT_OUTCOME_UNKNOWN");},
          embeddingPriceMicrosPerThousandTokens:plan.mode==="synthetic"?1:plan.price.embedding.priceMicrosPerThousandTokens,
          phase:trial.phase, datasetVersion:plan.dataset.version,datasetHash:plan.datasetHash,
        } as any);
        const artifactPath = join(plan.outputRoot,"trials",`${trial.id}.json`); saveJson(artifactPath,artifact);
        // Synthetic Host pricing remains in the artifact; no mock call is an actual paid physical call.
        const calls = plan.mode==="synthetic"?[]:costsFromArtifact(artifact,{phase:trial.phase,trialId:trial.id,origin:artifact.environment.root});
        const unknown = unverifiedModelIdentity(artifact) || calls.some((c:any)=>c.dispatched && (c.state === "OUTCOME_UNKNOWN" || c.state === "DISPATCH_INTENT"));
        ledger.settle(unitId,{outcome:unknown?"OUTCOME_UNKNOWN":artifact.status === "COMPLETED"?"COMPLETED":"FAILED",calls});
        if (unknown && !ledger.checkpoint().stop) ledger.pause("TRANSPORT_OUTCOME_UNKNOWN");
        cp.trials[trial.id] = { ...cp.trials[trial.id], ...trialStopReasons(ledger.checkpoint(),unitId),
          reservationState:reservationState(ledger.checkpoint(),unitId),status:artifact.status,artifact:artifactPath,
          ...(artifact.errorCode?{coordinatorErrorCode:artifact.errorCode}:{}),completedAt:new Date().toISOString() };
        saveJson(checkpointPath(plan),cp); saveJson(join(plan.outputRoot,"cost-checkpoint.json"),ledger.checkpoint());
        console.log(JSON.stringify({trial:trial.id,phase:trial.phase,status:artifact.status,mode:plan.mode}));
      } catch (error: any) {
        const sent = ledger.checkpoint().transports.some(t=>t.unitId===unitId);
        const failure=error?.artifact;
        const artifactPath=failure?join(plan.outputRoot,"trials",`${trial.id}.json`):undefined;
        if(failure)saveJson(artifactPath!,failure);
        const calls=failure&&plan.mode==="live"?costsFromArtifact(failure,{phase:trial.phase,trialId:trial.id,origin:failure.environment.root}):[];
        const transports=ledger.checkpoint().transports.filter(t=>t.unitId===unitId);
        const modelUnverified=unverifiedModelIdentity(failure);
        const unknown=modelUnverified || sent&&(transports.some(t=>t.state!=="RESPONSE_OBSERVED")||transports.length>calls.filter(c=>c.dispatched).length||calls.some(c=>c.dispatched&&(c.calculatedCostMicros===null||c.usage?.completeness!=="COMPLETE")));
        if(["RESERVED","DISPATCH_INTENT"].includes(ledger.checkpoint().units[unitId]?.status))ledger.settle(unitId,{outcome:unknown?"OUTCOME_UNKNOWN":sent?"FAILED":"UNSENT",calls});
        const reasons=trialStopReasons(ledger.checkpoint(),unitId);
        const evaluationStopReason=modelUnverified?"EVALUATION_INVALID":unknown?"TRANSPORT_OUTCOME_UNKNOWN":"EVALUATION_INVALID";
        ledger.pause(evaluationStopReason);
        cp.trials[trial.id] = {...cp.trials[trial.id],...reasons,evaluationStopReason,
          reservationState:reservationState(ledger.checkpoint(),unitId),status:modelUnverified?"EVALUATION_INVALID":unknown?"OUTCOME_UNKNOWN":"EVALUATION_INVALID",
          ...(artifactPath?{artifact:artifactPath}:{}),...(failure?.errorCode?{coordinatorErrorCode:failure.errorCode}:{}),
          reason:failure?.errorCode??"RUNNER_FAILED_REQUIRES_REVIEW",completedAt:new Date().toISOString()};
      }
      if (ledger.checkpoint().stop) { saveStage(plan,cp,ledger,trial.phase,"PAUSED","停止理由を解消して同じplan/checkpointをresumeする。結果不明attemptは再送しない。"); return; }
    }
    saveStage(plan,cp,ledger,activePhase,"COMPLETED");
    if (activePhase === "S2") saveStage(plan,cp,ledger,"S3","COMPLETED","設定変更なし。事前固定条件を維持。");
  } finally { ledger.releaseLock(); }
}
async function score(plan: EvalPlan, annotationsDir?: string) {
  const { artifactToScoringTrial, createTrialAnnotationTemplate } = await import("./scoring.ts");
  const cp=checkpoint(plan), scores: TrialScore[]=[];
  for (const trial of plan.matrix) {
    const saved=cp.trials[trial.id]; if (!saved?.artifact) continue;
    const artifact=json(saved.artifact);if(artifact.contract!=="mem3-trial-v1")continue;
    const input=artifactToScoringTrial(artifact, { datasetVersion:plan.dataset.version,datasetHash:plan.datasetHash,dataset:plan.dataset });
    const annotationPath=join(annotationsDir??join(plan.outputRoot,"annotations"),`${trial.id}.json`);
    const annotation=existsSync(annotationPath)?json<TrialAnnotation>(annotationPath):undefined;
    scores.push(scoreTrial(input,annotation));
    if (!annotation) {
      preserveAnalysisFile(plan,`annotation-templates/${trial.id}.json`);
      saveJson(join(plan.outputRoot,"annotation-templates",`${trial.id}.json`),createTrialAnnotationTemplate(input));
    }
  }
  preserveAnalysisFile(plan,"scores.json");
  saveJson(join(plan.outputRoot,"scores.json"),{...analysisProvenance(plan),rubricVersion:plan.scoringVersion,rubricHash:plan.scoringHash,scores});
  console.log(`score: ${scores.length}試行。外部API呼出し0件。API費用0円。`);
}
/** Re-analysis never erases an earlier score, report or review template. */
function preserveAnalysisFile(plan: EvalPlan, name: string) {
  const path=join(plan.outputRoot,name); if(!existsSync(path))return;
  const content=readFileSync(path,"utf8"),directory=join(plan.outputRoot,"analysis-history",name);
  mkdirSync(directory,{recursive:true,mode:0o700});
  const archive=join(directory,`${digest(content)}.saved`);
  if(!existsSync(archive))writeFileSync(archive,content,{mode:0o600,flag:"wx"});
}
function analysisProvenance(plan: EvalPlan, scorerVersion: string | null = SCORER_VERSION) {
  return {planHash:plan.planHash,codeCommit:plan.codeCommit,datasetVersion:plan.dataset.version,datasetHash:plan.datasetHash,
    scorerVersion,reportVersion:REPORT_VERSION,reportCodeVersion:REPORT_VERSION,
    processingCodeCommit:execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim(),
    processingCodeHash:digest(["cli","dataset","scoring","annotations","reports","costs"].map(name=>[name,readFileSync(new URL(`./${name}.ts`,import.meta.url),"utf8")]))};
}
/** Validate persisted score versions before aggregation or touching any prior analysis output. */
function reportScores(plan: EvalPlan) {
  const path=join(plan.outputRoot,"scores.json");
  let stored: any = {planHash:plan.planHash,scores:[]};
  if(existsSync(path)) {
    try { stored=json(path); } catch { throw new Error("SCORE_DATA_INVALID"); }
  }
  if(!stored || typeof stored!=="object" || Array.isArray(stored) || !Array.isArray(stored.scores)) throw new Error("SCORE_DATA_INVALID");
  if(stored.planHash!==plan.planHash) throw new Error("SCORE_PLAN_MISMATCH");
  if(stored.scores.length && (stored.scorerVersion!==SCORER_VERSION || stored.scores.some((score:any)=>!score || typeof score!=="object" || Array.isArray(score) || score.scorerVersion!==SCORER_VERSION)))
    throw new Error("SCORE_VERSION_REQUIRES_OFFLINE_RESCORING");
  return {stored,scorerVersion:stored.scores.length ? stored.scorerVersion as string : null,
    scoringStatus:stored.scores.length ? "CURRENT" as const : "UNSCORED" as const};
}
function report(plan: EvalPlan) {
  const {stored,scorerVersion,scoringStatus}=reportScores(plan);
  const cp=checkpoint(plan);
  const costs:EvaluationCheckpoint|undefined=existsSync(join(plan.outputRoot,"cost-checkpoint.json"))?json(join(plan.outputRoot,"cost-checkpoint.json")):undefined;
  const planned=plan.matrix.map(t=>{ const state=cp.trials[t.id], unit=state&&costs?.units[state.unitId], art=state?.artifact?json(state.artifact):undefined;
    return {trialId:t.id,caseId:t.caseId,category:t.category,split:t.split,arm:t.arm.name,phase:t.phase,mode:plan.mode,status:state?.status??"NOT_RUN",errorCode:state?.reason??art?.errorCode,
      coordinatorErrorCode:state?.coordinatorErrorCode??art?.errorCode,providerStopReason:state?.providerStopReason,evaluationStopReason:state?.evaluationStopReason,
      e2eMs:art?.timing?.e2eMs??art?.e2eMs,costJPY:unit?unit.confirmedJpyMicros/1e6:undefined,costBreakdown:costBreakdownFromUnit(unit,plan.price),uncertain:!!unit?.uncertainCalls}; });
  const result=buildReport(planned,stored.scores);
  const summaryComparisons=plan.dataset.scenarios.filter(s=>plan.dataset.cases.some(c=>c.scenarioId===s.id&&c.category==="summary")).flatMap(s=>{
    const kinds=[{kind:"fixed_prefix_checkpoints",auto:"baseline",off:"summary-off"},...(plan.matrix.some(t=>t.scenarioId===s.id&&t.continuedConversation)?[{kind:"continued_conversation",auto:"continuation-auto",off:"continuation-off"}]:[])];
    return kinds.map(kind=>({scenarioId:s.id,kind:kind.kind,mode:plan.mode,points:summaryCumulativeDifference(plan.dataset.cases.filter(c=>c.scenarioId===s.id).map(c=>{
      const auto=planned.find(t=>t.caseId===c.id&&t.arm===kind.auto),off=planned.find(t=>t.caseId===c.id&&t.arm===kind.off);
      return {checkpoint:c.checkpoint!,mode:plan.mode,autoJPY:runtimeComparisonCost(auto?.costBreakdown),offJPY:runtimeComparisonCost(off?.costBreakdown),autoCompleted:auto?.status==="COMPLETED",offCompleted:off?.status==="COMPLETED",uncertain:plan.mode==="synthetic"||auto?.uncertain||off?.uncertain}; }))}));
  });
  preserveAnalysisFile(plan,"report.json"); preserveAnalysisFile(plan,"report.md");
  const provenance={...analysisProvenance(plan,scorerVersion),scoringStatus};
  const scoreProvenance={scorerVersion,scoringStatus,processingCodeCommit:scorerVersion ? stored.processingCodeCommit??null : null,processingCodeHash:scorerVersion ? stored.processingCodeHash??null : null};
  saveJson(join(plan.outputRoot,"report.json"),{...result,...provenance,scoreProvenance,priceHash:plan.priceHash,phases:cp.phases,summaryComparisons,heldoutHistory:cp.heldoutHistory});
  const comparisonsTable=["","## Summary off／auto（通常実行費用）","","|シナリオ|比較|checkpoint|auto通常累計推計|off通常累計推計|ΔC_runtime(n)|比較可能|","|---|---|---|---:|---:|---:|---|"];
  for(const comparison of summaryComparisons)for(const point of comparison.points)comparisonsTable.push(`|${comparison.scenarioId}|${comparison.kind}|${point.checkpoint}|${point.autoConfirmedJPY}|${point.offConfirmedJPY}|${point.deltaJPY??"N/A"}|${point.comparable}|`);
  comparisonsTable.push("","索引・診断費用は上記の通常実行差に含めず、費用内訳と評価総額に含める。合成Providerでは実費比較・損益分岐を判定しない。継続比較のΔCは後の再生成で再び正になり得る。","providerInputs[].digestは実入力、inputDigestはfixtureの共通prefix、rawHistoryDigestは圧縮前に選ばれた履歴を識別する。","");
  const scoreDescription=scoringStatus==="UNSCORED" ? "採点入力: 未採点（UNSCORED、保存済み採点結果0件）。" : `採点入力: 現行版の保存済み採点 ${scorerVersion}（${stored.scores.length}試行）。`;
  const scoreMetadata=`${scoreDescription}\n\nレポート生成コードの版: ${REPORT_VERSION}。\n\n`;
  writeFileSync(join(plan.outputRoot,"report.md"),scoreMetadata+reportMarkdown(result)+comparisonsTable.join("\n")+"\n## 再集計の版・対象\n\n```json\n"+JSON.stringify({...provenance,scoreProvenance},null,2)+"\n```\n\n## 段階別費用\n\n```json\n"+JSON.stringify(cp.phases,null,2)+"\n```\n",{mode:0o600});
  console.log(JSON.stringify({report:join(plan.outputRoot,"report.json"),counts:result.total.counts,apiCalls:0}));
}
export async function main(argv=process.argv.slice(2)) {
  const {command,flags}=args(argv);
  if(command==="plan") {
    const mode=required(flags,"mode"); if(!["live","synthetic"].includes(mode)) throw new Error("EXPLICIT_PLAN_MODE_REQUIRED");
    const {loadDataset,validateDataset}=await import("./dataset.ts");
    const dataset=loadDataset(flags.dataset); validateDataset(dataset);
    const price=mode==="synthetic"?syntheticPrice():json<PriceSnapshot>(required(flags,"prices"));
    const model=mode==="synthetic"?"synthetic":required(flags,"model");
    if(["gemini-2.5-flash","gemini-2.5-pro"].includes(model)) throw new Error("MODEL_AUTO_ROUTED_REQUIRES_EXPLICIT_NEW_MODEL_CONFIGURATION");
    const outputRoot=resolve(required(flags,"output")); if(existsSync(join(outputRoot,"plan.json")))throw new Error("PLAN_ALREADY_EXISTS_USE_RESUME");
    const plan=makePlan({dataset,mode:mode as any,price,model,allowedModels:[model],outputRoot,
      ...(mode==="live"?{ledgerDir:required(flags,"ledger-dir")}:flags["ledger-dir"]?{ledgerDir:flags["ledger-dir"]}:{}),
      ...(flags["thinking-level"]?{thinkingLevel:flags["thinking-level"] as GeminiThinkingLevel}:{}),
      ...(flags["thinking-budget"]?{thinkingBudget:Number(flags["thinking-budget"])}:{}),
      ...(flags["expected-model-versions"]?{expectedModelVersions:flags["expected-model-versions"].split(",")}:{}),
      ...(flags.scope?{scope:flags.scope as "full"|"dev-smoke"}:{}),
      ...(flags["max-output-tokens"]?{maxOutputTokens:Number(flags["max-output-tokens"])}:{}),
      ...(flags["budget-jpy"]?{budgetJpy:Number(flags["budget-jpy"])}:{})});
    if(mode==="live")new GeminiProvider({apiKey:"preflight-only-no-fetch",allowedModels:[model]}).validateGenerationSettings(model,{thinkingBudget:plan.thinkingBudget,thinkingLevel:plan.thinkingLevel,maxOutputTokens:plan.limits.maxOutputTokens});
    mkdirSync(outputRoot,{recursive:true,mode:0o700}); saveJson(join(outputRoot,"plan.json"),plan);
    const ledger=openLedger(plan); try {ledger.registerCampaign(plan.campaignId,outputRoot);saveStage(plan,checkpoint(plan),ledger,"S0","COMPLETED");} finally{ledger.releaseLock();}
    console.log(JSON.stringify({plan:join(outputRoot,"plan.json"),planned:plan.matrix.length,datasetHash:plan.datasetHash,planHash:plan.planHash,apiCalls:0})); return;
  }
  if(!["run","resume","score","report"].includes(command))throw new Error("COMMAND_MUST_BE_PLAN_RUN_RESUME_SCORE_REPORT");
  const plan=readPlan(required(flags,"plan"));
  if(command==="run"||command==="resume")await executePlan(plan,{resume:command==="resume",mode:required(flags,"mode"),through:flags.through??(plan.mode==="live"?"S1":"S4"),ack:flags.ack});
  else if(command==="score")await score(plan,flags.annotations);
  else report(plan);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(error=>{
  const code=typeof error?.message==="string"&&/^[A-Z0-9_:-]{1,150}$/.test(error.message)?error.message:"EVALUATION_FAILED_INSPECT_SAVED_EVIDENCE";
  console.error(code);
  if(["SCORE_VERSION_REQUIRES_OFFLINE_RESCORING","SCORE_DATA_INVALID","SCORE_PLAN_MISMATCH"].includes(code)) {
    console.error("正しい保存済みplanを指定し、保存済み出力からオフラインで npm run eval:mem3 -- score --plan <plan.json> を実行し、その後 npm run eval:mem3 -- report --plan <plan.json> を実行してください。外部Providerへの再送は不要です。");
    if(code==="SCORE_VERSION_REQUIRES_OFFLINE_RESCORING")console.error("旧score・annotationの版番号だけを変更しないでください。引用原文の根拠が不足するannotationは追加レビューが必要です。");
  }
  process.exitCode=1;
});
