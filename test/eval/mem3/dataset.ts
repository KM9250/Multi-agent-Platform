import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { EvalCase, EvalCategory, EvalDataset, EvalScenario, GoldEvidence, ResolvedFixtureSource, ResolvedGold } from "./types.ts";

export const DEFAULT_DATASET_PATH = fileURLToPath(new URL("../../fixtures/mem3-eval/dataset.json", import.meta.url));
export const SCORING_RULES_PATH = fileURLToPath(new URL("../../fixtures/mem3-eval/scoring-rules.json", import.meta.url));
export const DATASET_VERSION = "mem3-ja-v1.0.0";
export const SCORING_VERSION = "mem3-rubric-v1.0.0";
export const CATEGORY_COUNTS: Record<EvalCategory, { dev: number; heldout: number }> = {
  memory: { dev: 8, heldout: 4 }, archive: { dev: 8, heldout: 4 }, date: { dev: 4, heldout: 2 },
  correction: { dev: 4, heldout: 2 }, insufficient: { dev: 4, heldout: 2 }, summary: { dev: 12, heldout: 6 },
};
export class EvaluationDataError extends Error {
  readonly failureClass = "evaluation_invalid";
  constructor(message: string) { super(`EVALUATION_INVALID: ${message}`); this.name = "EvaluationDataError"; }
}
function invariant(condition: unknown, message: string): asserts condition { if (!condition) throw new EvaluationDataError(message); }
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical((value as any)[k])}`).join(",")}}`;
  return JSON.stringify(value);
}
export function contentHash(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
function textHash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function explicitTime(value: unknown) {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));
}
function nonempty(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0; }
export function sourceTextAtRevision(scenario: EvalScenario, logicalId: string, revision: number): string {
  const source = scenario.sources.find(s => s.logicalId === logicalId);
  invariant(source, `unknown source ${scenario.id}/${logicalId}`);
  if (revision === source.revision) return source.text;
  if (source.previousText !== undefined && revision === source.revision - 1) return source.previousText;
  const correction = scenario.correction;
  if (correction?.logicalId === logicalId && correction.toRevision === revision) return correction.text;
  throw new EvaluationDataError(`unavailable fixture revision ${logicalId}@${revision}`);
}
function validateEvidence(scenario: EvalScenario, e: GoldEvidence) {
  const text = sourceTextAtRevision(scenario, e.logicalId, e.revision);
  invariant(Number.isInteger(e.start) && Number.isInteger(e.end) && e.start >= 0 && e.end > e.start && e.end <= text.length, `invalid range ${e.logicalId}`);
  invariant(nonempty(e.quote) && text.slice(e.start, e.end) === e.quote, `gold quote mismatch ${e.logicalId}@${e.revision}`);
}
export function validateDataset(dataset: EvalDataset) {
  invariant(dataset && dataset.version === DATASET_VERSION && dataset.scoringVersion === SCORING_VERSION, "unsupported dataset/rubric version");
  invariant(explicitTime(dataset.createdAt) && dataset.timeZone === "Asia/Tokyo", "dataset time must be explicit");
  invariant(Array.isArray(dataset.cases) && dataset.cases.length === 60, "exactly 60 cases required");
  invariant(Array.isArray(dataset.scenarios), "missing scenarios");
  const scenarioIds = new Set<string>(), sourceIds = new Set<string>(), caseIds = new Set<string>();
  const crossSplitFacts = new Map<string, string>(), crossSplitSources = new Map<string, string>();
  const counts = Object.fromEntries(Object.keys(CATEGORY_COUNTS).map(k => [k, { dev: 0, heldout: 0 }])) as typeof CATEGORY_COUNTS;
  for (const s of dataset.scenarios) {
    invariant(nonempty(s.id) && !scenarioIds.has(s.id), "duplicate/empty scenario ID"); scenarioIds.add(s.id);
    invariant(s.split === "dev" || s.split === "heldout", `invalid scenario split ${s.id}`);
    invariant(nonempty(s.title) && Array.isArray(s.sources) && s.sources.length > 0, `empty scenario ${s.id}`);
    for (const source of s.sources) {
      invariant(nonempty(source.logicalId) && source.logicalId !== "@input" && !sourceIds.has(source.logicalId), `duplicate/reserved source ID ${source.logicalId}`); sourceIds.add(source.logicalId);
      invariant(["memory", "archive"].includes(source.target) && nonempty(source.text) && nonempty(source.speaker), `invalid source ${source.logicalId}`);
      invariant(explicitTime(source.recordedAt) && Number.isInteger(source.revision) && source.revision > 0, `invalid source time/revision ${source.logicalId}`);
      invariant(source.previousText === undefined || (source.revision > 1 && nonempty(source.previousText) && source.previousText !== source.text), `invalid previous source ${source.logicalId}`);
      const hash = textHash(source.text.trim());
      invariant(!crossSplitSources.has(hash) || crossSplitSources.get(hash) === s.split, `identical source leaks across split ${source.logicalId}`); crossSplitSources.set(hash, s.split);
    }
    if (s.correction) {
      const source = s.sources.find(x => x.logicalId === s.correction!.logicalId);
      invariant(source && source.target === "archive" && s.correction.fromRevision === source.revision && s.correction.toRevision === source.revision + 1, `invalid correction ${s.id}`);
      invariant(nonempty(s.correction.text) && s.correction.text !== source.text && explicitTime(s.correction.recordedAt), `invalid corrected text/time ${s.id}`);
    }
  }
  for (const c of dataset.cases) {
    invariant(nonempty(c.id) && !caseIds.has(c.id), `duplicate/empty case ID ${c.id}`); caseIds.add(c.id);
    const scenario = dataset.scenarios.find(s => s.id === c.scenarioId);
    invariant(scenario && scenario.split === c.split, `scenario split leakage ${c.id}`);
    invariant(Object.hasOwn(CATEGORY_COUNTS, c.category), `unknown category ${c.id}`); counts[c.category][c.split]++;
    invariant(nonempty(c.question) && nonempty(c.informationNeed), `missing input ${c.id}`);
    const x = c.execution;
    invariant(x && nonempty(x.actor) && x.room === scenario.id && nonempty(x.persona), `missing actor/room/persona ${c.id}`);
    invariant(explicitTime(x.referenceTime) && x.timeZone === "Asia/Tokyo" && x.context?.timeZone === "Asia/Tokyo", `missing time/zone ${c.id}`);
    invariant(["auto", "none", "memory", "archive", "both"].includes(x.context.mode ?? "") && Number.isInteger(x.historyWindow) && x.historyWindow > 0 && typeof x.pinFirstMessage === "boolean" && ["off", "auto"].includes(x.summaryMode), `invalid context ${c.id}`);
    if (x.context.date) invariant(["strict", "approx"].includes(x.context.date.mode) && /^\d{4}-\d\d-\d\d$/.test(x.context.date.anchorDate), `invalid date mode ${c.id}`);
    invariant(c.gold && Array.isArray(c.gold.facts) && Array.isArray(c.gold.relevance) && Array.isArray(c.gold.prohibitedAssertions) && c.gold.prohibitedAssertions.length > 0 && typeof c.gold.exactQuoteRequired === "boolean", `missing gold ${c.id}`);
    invariant(["answer", "clarify", "abstain"].includes(c.gold.expectedResponse) && nonempty(c.gold.responseCriterion), `missing response criterion ${c.id}`);
    invariant(c.gold.expectedResponse !== "answer" || c.gold.facts.length > 0, `answer gold has no facts ${c.id}`);
    const relevance = new Map<string, number>();
    for (const r of c.gold.relevance) {
      const key = `${r.logicalId}@${r.revision}`;
      invariant(!relevance.has(key) && [0, 1, 2].includes(r.grade), `duplicate/invalid relevance ${c.id}/${key}`);
      if (r.logicalId === "@input") invariant(r.revision === 1 && r.grade === 0, `input must be predefined non-evidence ${c.id}`);
      else sourceTextAtRevision(scenario, r.logicalId, r.revision);
      relevance.set(key, r.grade);
    }
    for (const source of scenario.sources) {
      const revision = c.checkpoint === "corrected" && source.logicalId === scenario.correction?.logicalId ? scenario.correction.toRevision : source.revision;
      invariant(relevance.has(`${source.logicalId}@${revision}`), `unjudged fixture source ${c.id}/${source.logicalId}`);
    }
    invariant(relevance.has("@input@1"), `missing predefined input judgment ${c.id}`);
    const factIds = new Set<string>();
    for (const f of c.gold.facts) {
      invariant(nonempty(f.id) && !factIds.has(f.id) && nonempty(f.statement) && Array.isArray(f.evidence) && f.evidence.length > 0, `invalid fact ${c.id}`); factIds.add(f.id);
      const hash = textHash(f.statement.trim());
      invariant(!crossSplitFacts.has(hash) || crossSplitFacts.get(hash) === c.split, `identical fact leaks across split ${c.id}/${f.id}`); crossSplitFacts.set(hash, c.split);
      for (const group of f.evidence) {
        invariant(Array.isArray(group.sources) && group.sources.length > 0, `empty evidence group ${c.id}/${f.id}`);
        for (const e of group.sources) { validateEvidence(scenario, e); invariant(relevance.get(`${e.logicalId}@${e.revision}`) === 2, `gold evidence must be grade2 ${c.id}/${e.logicalId}`); }
      }
    }
    if (c.gold.exactQuoteRequired) invariant(c.gold.facts.some(f => f.requiresOriginal), `quote case lacks raw requirement ${c.id}`);
  }
  for (const category of Object.keys(CATEGORY_COUNTS) as EvalCategory[]) for (const split of ["dev", "heldout"] as const)
    invariant(counts[category][split] === CATEGORY_COUNTS[category][split], `category count ${category}/${split}`);
  const summaries = dataset.scenarios.filter(s => dataset.cases.some(c => c.scenarioId === s.id && c.category === "summary"));
  invariant(summaries.length === 6 && summaries.filter(s => s.split === "dev").length === 4, "summary must have 4 dev / 2 heldout scenarios");
  for (const s of summaries) {
    const cases = dataset.cases.filter(c => c.scenarioId === s.id);
    invariant(cases.length === 3 && new Set(cases.map(c => c.checkpoint)).size === 3 && cases.every(c => ["initial", "reuse", "corrected"].includes(c.checkpoint ?? "")), `summary checkpoints ${s.id}`);
    invariant(s.correction && s.sources.length >= 24, `summary needs correction and long history ${s.id}`);
    for (const c of cases) {
      invariant(c.execution.historyWindow >= s.sources.length && !c.execution.pinFirstMessage && c.execution.context.mode === "none", `summary fixture must exercise compression ${c.id}`);
      for (const f of c.gold.facts) for (const group of f.evidence) for (const e of group.sources) {
        const index = s.sources.findIndex(source => source.logicalId === e.logicalId);
        invariant(index >= 0 && index < 16 && index < s.sources.length - 8, `summary fact is in protected/late raw history ${c.id}/${f.id}`);
      }
    }
  }
  return { total: 60, dev: 40, heldout: 20, counts, scenarios: dataset.scenarios.length };
}
export function loadDataset(path = DEFAULT_DATASET_PATH): EvalDataset {
  const dataset = JSON.parse(readFileSync(path, "utf8")) as EvalDataset; validateDataset(dataset); return dataset;
}
export function datasetHashes(dataset = loadDataset()) {
  validateDataset(dataset);
  const rules = JSON.parse(readFileSync(SCORING_RULES_PATH, "utf8"));
  invariant(rules.version === dataset.scoringVersion, "rubric version mismatch");
  return { datasetVersion: dataset.version, datasetHash: contentHash(dataset),
    splitHash: contentHash(dataset.cases.map(c => ({ id: c.id, scenarioId: c.scenarioId, split: c.split }))),
    scoringVersion: rules.version as string, scoringHash: contentHash(rules) };
}
/** Resolve only against the scenario selected by the plan; never reload a default fixture. */
export function resolveGold(testCase: EvalCase, resolvedSources: ResolvedFixtureSource[], scenario: EvalScenario): ResolvedGold {
  invariant(scenario && scenario.id === testCase.scenarioId && scenario.split === testCase.split && testCase.execution.room === scenario.id,
    `unresolved scenario ${testCase.scenarioId}`);
  const map = new Map<string, ResolvedFixtureSource>();
  for (const source of resolvedSources) {
    const key = `${source.logicalId}@${source.revision}`;
    invariant(!map.has(key), `duplicate resolved source ${key}`);
    invariant(source.ref && source.ref.version === source.revision, `resolved revision mismatch ${key}`);
    const fixture = scenario.sources.find(s => s.logicalId === source.logicalId);
    invariant(source.logicalId === "@input" ? source.ref.target === "archive" && source.text === testCase.question : fixture && fixture.target === source.ref.target && source.text === sourceTextAtRevision(scenario, source.logicalId, source.revision), `resolved source content/target mismatch ${key}`);
    const digest = source.ref.target === "memory" ? source.ref.bodyDigest : source.ref.segmentDigest;
    invariant(digest === textHash(source.text), `resolved digest mismatch ${key}`);
    map.set(key, source);
  }
  const get = (logicalId: string, revision: number) => { const s = map.get(`${logicalId}@${revision}`); invariant(s, `unresolved gold ${testCase.id}/${logicalId}@${revision}`); return s; };
  return { ...testCase.gold,
    facts: testCase.gold.facts.map(f => ({ ...f, evidence: f.evidence.map(group => ({ sources: group.sources.map(e => {
      const source = get(e.logicalId, e.revision);
      invariant(source.text.slice(e.start, e.end) === e.quote, `resolved quote mismatch ${testCase.id}/${e.logicalId}`);
      return { ...e, ref: source.ref };
    }) })) })),
    relevance: testCase.gold.relevance.map(r => ({ ...r, ref: get(r.logicalId, r.revision).ref })),
  };
}
