import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { loadDataset } from "./eval/mem3/dataset.ts";
import { makeMatrix, implementationHash, makePlan, readPlan, saveJson } from "./eval/mem3/plan.ts";
import { trialReservation, main } from "./eval/mem3/cli.ts";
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
