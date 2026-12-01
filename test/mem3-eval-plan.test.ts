import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { loadDataset, resolveGold } from "./eval/mem3/dataset.ts";
import { makeMatrix, implementationHash, makePlan, readPlan, saveJson, type EvalPlan } from "./eval/mem3/plan.ts";
import { trialReservation, main } from "./eval/mem3/cli.ts";
import { SCORER_VERSION, hashAnswer } from "./eval/mem3/annotations.ts";
import { scoreTrial, createTrialAnnotationTemplate, type ScoringTrial } from "./eval/mem3/scoring.ts";
import { REPORT_VERSION } from "./eval/mem3/reports.ts";
import type { SourceRef } from "../shared/search-sources.ts";
import type { PriceSnapshot } from "./eval/mem3/costs.ts";

const price: PriceSnapshot = {version:"offline",currency:"JPY",source:"mock",retrievedAt:"2026-12-01T00:00:00+09:00",effectiveAt:"2026-12-01T00:00:00+09:00",
  generation:{model:"synthetic",inputMicrosPerMillion:0,outputMicrosPerMillion:0,unit:"million_tokens"},embedding:{model:"synthetic",priceMicrosPerThousandTokens:0,unit:"thousand_tokens"},
  fx:{jpyPerCurrency:"1",source:"identity",referenceAt:"2026-12-01T00:00:00+09:00",retrievedAt:"2026-12-01T00:00:00+09:00"},taxesIncluded:false,paymentFeesIncluded:false,billingVerified:false};
function repo(t:any) {
  const root=mkdtempSync(join(tmpdir(),"mem3-plan-"));t.after(()=>rmSync(root,{recursive:true,force:true}));
  execFileSync("git",["init","-q",root]);writeFileSync(join(root,"constants.ts"),"export const prompt='one';\n");
  execFileSync("git",["add","constants.ts"],{cwd:root});execFileSync("git",["-c","user.name=Offline test","-c","user.email=offline@example.invalid","commit","-qm","fixture"],{cwd:root});return root;
}
test("MEM-3C finite matrix separates all60 baseline,18Memory,18Summary,4representatives and6continuation; S1 reused",()=>{
  const dataset=loadDataset(),matrix=makeMatrix(dataset);
  assert.equal(matrix.length,106);assert.equal(new Set(matrix.map(t=>t.id)).size,106);
  assert.equal(matrix.filter(t=>t.arm.name==="baseline").length,60);
  assert.equal(matrix.filter(t=>t.arm.name==="memory-hybrid").length,18);
  assert.equal(matrix.filter(t=>t.arm.name==="summary-off").length,18);
  assert.equal(matrix.filter(t=>t.continuedConversation).length,6);
  assert.equal(matrix.filter(t=>t.phase==="S1").length,1);
  assert(matrix.filter(t=>["decision","worker"].includes(t.arm.name)).every(t=>t.split==="dev"));
  for(const c of dataset.cases.filter(c=>c.category==="summary"))assert.notEqual(matrix.find(t=>t.caseId===c.id&&t.arm.name==="baseline")!.environmentKey,matrix.find(t=>t.caseId===c.id&&t.arm.name==="summary-off")!.environmentKey);
});
test("MEM-3C executable hash includes prompt dependencies and excludes offline report formatting",t=>{
  const root=repo(t),before=implementationHash(root);writeFileSync(join(root,"constants.ts"),"export const prompt='changed';\n");assert.notEqual(implementationHash(root),before);
  const changed=implementationHash(root);mkdirSync(join(root,"test/eval/mem3"),{recursive:true});writeFileSync(join(root,"test/eval/mem3/reports.ts"),"display only");assert.equal(implementationHash(root),changed);
  mkdirSync(join(root,"services"));writeFileSync(join(root,"services/geminiService.ts"),"prompt dependency");assert.notEqual(implementationHash(root),changed);
});
test("MEM-3C plans freeze dataset/rubric/split/config; changing output cannot move shared budget",t=>{
  const root=repo(t),dataset=loadDataset();const options={dataset,mode:"synthetic" as const,price,model:"synthetic",allowedModels:["synthetic"],repo:root};
  const a=makePlan({...options,outputRoot:join(root,"a")}),b=makePlan({...options,outputRoot:join(root,"b")});
  assert.equal(a.ledgerDir,b.ledgerDir);assert.equal(a.budgetJpy,1000);assert.equal(a.budgetSource,"provisional_default");
  assert.equal(a.datasetHash,b.datasetHash);assert.match(a.splitHash,/^[a-f0-9]{64}$/);assert.match(a.scoringHash,/^[a-f0-9]{64}$/);
  const path=join(root,"a/plan.json");saveJson(path,a);assert.equal(readPlan(path).planHash,a.planHash);
  saveJson(path,{...a,model:"different"});assert.throws(()=>readPlan(path),/PLAN_INTEGRITY/);
  assert.throws(()=>makePlan({...options,outputRoot:join(root,"c"),budgetJpy:1001}),/BUDGET/);
  assert.throws(()=>makePlan({...options,outputRoot:join(root,"c"),allowedModels:[]}),/ALLOWLIST/);
  assert.throws(()=>makePlan({...options,outputRoot:join(process.cwd(),"work/forbidden-evaluation")}),/OUTSIDE_SOURCE_TREE/);
  assert.equal(trialReservation(a,a.matrix[0]).reservationJpyMicros,0);
});
test("MEM-3C saved score/report operate with transport forbidden and preserve unexecuted denominators",async t=>{
  const root=repo(t),plan=makePlan({dataset:loadDataset(),mode:"synthetic",price,model:"synthetic",allowedModels:["synthetic"],repo:root,outputRoot:join(root,"output")});
  const path=join(plan.outputRoot,"plan.json");saveJson(path,plan);
  const original=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;throw new Error("EXTERNAL_CALL_FORBIDDEN");};
  try{await main(["score","--plan",path]);await main(["report","--plan",path]);}finally{globalThis.fetch=original;}
  assert.equal(calls,0);
  const {readFileSync}=await import("node:fs");const report=JSON.parse(readFileSync(join(plan.outputRoot,"report.json"),"utf8"));
  assert.equal(report.total.counts.planned,106);assert.equal(report.total.counts.notRun,106);assert.equal(report.total.counts.semanticPass,0);
});


function reportFixture(t:any) {
  const root=repo(t),plan=makePlan({dataset:loadDataset(),mode:"synthetic",price,model:"synthetic",allowedModels:["synthetic"],repo:root,outputRoot:join(root,"output")});
  const path=join(plan.outputRoot,"plan.json");saveJson(path,plan);
  const first=plan.matrix[0];
  saveJson(join(plan.outputRoot,"checkpoint.json"),{version:"mem3-execution-v1",planHash:plan.planHash,trials:{[first.id]:{
    status:"BUDGET_PAUSED",unitId:"never-reserved",attemptId:"attempt-1",reservationState:"NOT_CREATED",reason:"EVALUATION_BUDGET",evaluationStopReason:"EVALUATION_BUDGET",startedAt:"2026-12-01T00:00:00Z",
  }},phases:{S1:{status:"PAUSED",stopReason:"EVALUATION_BUDGET"}},heldoutHistory:[]});
  const original=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;throw new Error("EXTERNAL_PROVIDER_FORBIDDEN");};
  t.after(()=>{globalThis.fetch=original;assert.equal(calls,0);});
  return {root,plan,path,reportPath:join(plan.outputRoot,"report.json"),markdownPath:join(plan.outputRoot,"report.md"),scoresPath:join(plan.outputRoot,"scores.json")};
}
function readJson(path:string) { return JSON.parse(readFileSync(path,"utf8")); }
function currentSavedScore(plan:EvalPlan,caseId="M01") {
  const c=plan.dataset.cases.find(c=>c.id===caseId)!, scenario=plan.dataset.scenarios.find(s=>s.id===c.scenarioId)!;
  const fixtureSources=[...scenario.sources,{logicalId:"@input",target:"archive" as const,text:c.question,revision:1,recordedAt:c.execution.referenceTime,speaker:"user"}];
  const resolved=fixtureSources.map(s=>({logicalId:s.logicalId,revision:s.revision,text:s.text,ref:(s.target==="memory"
    ? {target:"memory",workspaceId:"offline",roomId:scenario.id,version:s.revision,noteId:s.logicalId,fileDigest:hashAnswer(s.text),bodyDigest:hashAnswer(s.text)}
    : {target:"archive",workspaceId:"offline",roomId:scenario.id,version:s.revision,messageId:s.logicalId,revisionId:s.logicalId+"-revision",segmentId:s.logicalId+"-segment",segmentDigest:hashAnswer(s.text)}) as SourceRef}));
  const gold=resolveGold(c,resolved,scenario), evidence=gold.facts[0].evidence[0].sources[0], source=resolved.find(s=>s.logicalId===evidence.logicalId)!;
  const citation={...source.ref,start:0,end:source.text.length},answer=evidence.quote+"[[MAP_SOURCE:S1]]";
  const input:ScoringTrial={trialId:plan.matrix.find(t=>t.caseId===caseId&&t.arm.name==="baseline")!.id,caseId,category:c.category,split:c.split,mode:"synthetic",status:"COMPLETED",
    answer,datasetVersion:plan.dataset.version,datasetHash:plan.datasetHash,resolvedGold:gold,searches:[],supplies:[{channel:"search",alias:"S1",citation,text:source.text}],aliases:[{alias:"S1",citation}],summaries:[]};
  const annotation=createTrialAnnotationTemplate(input),review={verdict:"SUPPORTED" as const,rationale:"オフライン試験で作成した回答を原資料の条件と照合。",answerExcerpts:[{start:0,end:evidence.quote.length,text:evidence.quote}],goldEvidence:[evidence]};
  annotation.facts=[{factId:gold.facts[0].id,...review}];annotation.response={...review};
  annotation.prohibitions=gold.prohibitedAssertions.map(assertion=>({assertion,verdict:"ABSENT" as const,rationale:"この模擬回答に禁止された断定はない。",answerExcerpts:[]}));
  annotation.citations=[{alias:"S1",factId:gold.facts[0].id,...review,citedSourceExcerpts:[{start:evidence.start,end:evidence.end,text:evidence.quote}]}];
  const score=scoreTrial(input,annotation);assert.equal(score.citations.verdict,"PASS");assert.equal(score.semantic.verdict,"PASS");return score;
}
function seedPreservedEvidence(plan:EvalPlan) {
  saveJson(join(plan.outputRoot,"report.json"),{historical:"report-json"});writeFileSync(join(plan.outputRoot,"report.md"),"historical report markdown\n");
  saveJson(join(plan.outputRoot,"annotations/review.json"),{historical:"annotation",scorerVersion:"mem3-scorer-v1"});
  saveJson(join(plan.outputRoot,"artifacts/result.json"),{historical:"artifact",answer:"保存済み回答"});
  saveJson(join(plan.outputRoot,"cost-checkpoint.json"),{units:{},transports:[],historical:"cost-ledger"});
  saveJson(join(plan.ledgerDir,"evaluation.json"),{historical:"shared-ledger",retainedJpyMicros:1000000});
  saveJson(join(plan.outputRoot,"analysis-history/report.json/already.saved"),{historical:"previous-backup"});
}
function fileSnapshot(root:string): Record<string,string> {
  const result:Record<string,string>={};
  const visit=(directory:string,relative:string)=>{for(const entry of readdirSync(directory,{withFileTypes:true})) {
    const path=join(directory,entry.name),key=relative?relative+"/"+entry.name:entry.name;
    if(entry.isDirectory()) {result[key+"/"]="directory";visit(path,key);} else result[key]=createHash("sha256").update(readFileSync(path)).digest("hex");
  }};visit(root,"");return result;
}
async function rejectWithoutMutation(f:ReturnType<typeof reportFixture>,stored:unknown,code:string) {
  saveJson(f.scoresPath,stored);const before=fileSnapshot(f.root);
  await assert.rejects(main(["report","--plan",f.path]),new RegExp(code));
  assert.deepEqual(fileSnapshot(f.root),before,"rejection must not write, archive or alter any score/report/evidence/ledger file");
}

test("R1-T1 missing scores remains UNSCORED while preserving budget-stopped progress",async t=>{
  const f=reportFixture(t);assert.equal(existsSync(f.scoresPath),false);
  await main(["report","--plan",f.path]);const report=readJson(f.reportPath),markdown=readFileSync(f.markdownPath,"utf8");
  assert.equal(report.total.counts.planned,106);assert.equal(report.total.counts.notRun,106);assert.equal(report.total.counts.budgetStopped,1);
  assert.equal(report.total.counts.scored,0);assert.equal(report.total.counts.semanticPass,0);assert.equal(report.total.citation.pass,0);
  assert.equal(report.scorerVersion,null);assert.equal(report.scoreProvenance.scorerVersion,null);assert.equal(report.scoringStatus,"UNSCORED");
  assert.equal(report.reportCodeVersion,REPORT_VERSION);assert.match(markdown,/未採点（UNSCORED/);assert.doesNotMatch(markdown,/現行版の保存済み採点/);
  assert.equal(existsSync(f.scoresPath),false,"progress report must not create a fabricated empty score file");
});

test("R1-T2 valid empty scores permit current, old and absent versions without implying scored quality",async t=>{
  const f=reportFixture(t);
  for(const version of [SCORER_VERSION,"mem3-scorer-v1",undefined]) {
    saveJson(f.scoresPath,{planHash:f.plan.planHash,...(version?{scorerVersion:version}:{}),scores:[]});
    const original=readFileSync(f.scoresPath,"utf8");await main(["report","--plan",f.path]);
    const report=readJson(f.reportPath),markdown=readFileSync(f.markdownPath,"utf8");
    assert.equal(report.scorerVersion,null);assert.equal(report.scoreProvenance.scorerVersion,null);assert.equal(report.scoringStatus,"UNSCORED");
    assert.equal(report.total.counts.scored,0);assert.equal(report.total.citation.pass,0);assert.equal(report.total.counts.budgetStopped,1);
    assert.match(markdown,/未採点（UNSCORED/);assert.equal(readFileSync(f.scoresPath,"utf8"),original);
  }
  assert(existsSync(join(f.plan.outputRoot,"analysis-history/report.json")),"normal report replacement still preserves previous results");
});

test("R1-T3 nonempty current scores aggregate actual scorer provenance in JSON and Markdown",async t=>{
  const f=reportFixture(t),score=currentSavedScore(f.plan);
  const savedCheckpoint=readJson(join(f.plan.outputRoot,"checkpoint.json"));
  savedCheckpoint.trials[score.trialId]={status:"COMPLETED",unitId:"completed-unit",attemptId:"completed-attempt",reservationState:"DISPATCHED",startedAt:"2026-12-01T00:00:00Z",completedAt:"2026-12-01T00:00:01Z"};
  saveJson(join(f.plan.outputRoot,"checkpoint.json"),savedCheckpoint);
  saveJson(f.scoresPath,{planHash:f.plan.planHash,scorerVersion:SCORER_VERSION,processingCodeCommit:"saved-score-commit",processingCodeHash:"saved-score-hash",scores:[score]});
  await main(["report","--plan",f.path]);const report=readJson(f.reportPath),markdown=readFileSync(f.markdownPath,"utf8");
  assert.equal(report.total.counts.completed,1);assert.equal(report.total.counts.scored,1);assert.equal(report.total.counts.semanticPass,1);assert.equal(report.total.citation.pass,1);
  assert.equal(report.scorerVersion,SCORER_VERSION);assert.equal(report.scoreProvenance.scorerVersion,SCORER_VERSION);assert.equal(report.scoringStatus,"CURRENT");
  assert.equal(report.scoreProvenance.processingCodeCommit,"saved-score-commit");assert.equal(report.reportCodeVersion,REPORT_VERSION);
  assert.match(markdown,new RegExp("現行版の保存済み採点 "+SCORER_VERSION));assert.match(markdown,new RegExp("レポート生成コードの版: "+REPORT_VERSION));
});

test("R1-T4/T7 old erroneous citation PASS, missing and unknown top-level scorer versions reject without mutations",async t=>{
  const f=reportFixture(t);seedPreservedEvidence(f.plan);
  const legacy=readJson(new URL("./fixtures/mem3-eval-regressions/legacy-wrong-citation-score-v1.json",import.meta.url).pathname);
  assert.equal(legacy.scores[0].citations.verdict,"PASS");assert.deepEqual(legacy.scores[0].citations.citedEvidenceFactIds,[]);
  await rejectWithoutMutation(f,{planHash:f.plan.planHash,scorerVersion:legacy.scorerVersion,scores:legacy.scores},"SCORE_VERSION_REQUIRES_OFFLINE_RESCORING");
  const current=currentSavedScore(f.plan);
  for(const version of ["mem3-scorer-v1",undefined,"unknown-future-version"])await rejectWithoutMutation(f,{planHash:f.plan.planHash,...(version?{scorerVersion:version}:{}),scores:[current]},"SCORE_VERSION_REQUIRES_OFFLINE_RESCORING");
});

test("R1-T5/T7 changing only top-level scorer version cannot admit old, missing or mixed trial versions",async t=>{
  const f=reportFixture(t);seedPreservedEvidence(f.plan);const current=currentSavedScore(f.plan),second=currentSavedScore(f.plan,"M02");
  for(const version of ["mem3-scorer-v1",undefined,"unknown-future-version"]) {
    const altered:any={...current};if(version)altered.scorerVersion=version;else delete altered.scorerVersion;
    await rejectWithoutMutation(f,{planHash:f.plan.planHash,scorerVersion:SCORER_VERSION,scores:[altered]},"SCORE_VERSION_REQUIRES_OFFLINE_RESCORING");
    await rejectWithoutMutation(f,{planHash:f.plan.planHash,scorerVersion:SCORER_VERSION,scores:[second,altered]},"SCORE_VERSION_REQUIRES_OFFLINE_RESCORING");
  }
});

test("R1-T6 malformed score storage and mismatched plans never normalize to an empty valid score",async t=>{
  const f=reportFixture(t);seedPreservedEvidence(f.plan);
  for(const stored of [{planHash:f.plan.planHash},{planHash:f.plan.planHash,scores:null},{planHash:f.plan.planHash,scores:{}},{planHash:f.plan.planHash,scores:"[]"},null,[]])
    await rejectWithoutMutation(f,stored,"SCORE_DATA_INVALID");
  for(const scores of [[],[currentSavedScore(f.plan)]])await rejectWithoutMutation(f,{planHash:"wrong-plan",scorerVersion:SCORER_VERSION,scores},"SCORE_PLAN_MISMATCH");
  writeFileSync(f.scoresPath,"{bad json");const before=fileSnapshot(f.root);
  await assert.rejects(main(["report","--plan",f.path]),/SCORE_DATA_INVALID/);assert.deepEqual(fileSnapshot(f.root),before);
});

test("R1-T4 CLI refusal prints a safe code and offline score/report recovery instructions",async t=>{
  const f=reportFixture(t);seedPreservedEvidence(f.plan);
  saveJson(f.scoresPath,{planHash:f.plan.planHash,scorerVersion:"mem3-scorer-v1",scores:[currentSavedScore(f.plan)]});
  const before=fileSnapshot(f.root),environment={...process.env};delete environment.GEMINI_API_KEY;delete environment.GOOGLE_API_KEY;
  const blockTransport="data:text/javascript,"+encodeURIComponent("globalThis.fetch=async()=>{throw new Error('EXTERNAL_PROVIDER_FORBIDDEN')}");
  assert.throws(()=>execFileSync(process.execPath,["--import",blockTransport,"--experimental-transform-types","--loader","./test/ts-loader.mjs","test/eval/mem3/cli.ts","report","--plan",f.path],{cwd:process.cwd(),env:environment,stdio:"pipe"}),error=>{
    const e=error as any,stderr=String(e.stderr);assert.equal(e.status,1);assert.match(stderr,/SCORE_VERSION_REQUIRES_OFFLINE_RESCORING/);
    assert.match(stderr,/オフライン.*eval:mem3 -- score --plan/);assert.match(stderr,/eval:mem3 -- report --plan/);assert.match(stderr,/追加レビュー/);return true;
  });
  assert.deepEqual(fileSnapshot(f.root),before);
});
