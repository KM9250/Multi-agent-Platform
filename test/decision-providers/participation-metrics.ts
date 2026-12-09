import type { DecisionProvider, DecisionResult } from '../../server/decision-providers/contract.ts';
import type { Action } from './participation-adapters.ts';

type Observation = { provider: DecisionProvider; status: DecisionResult['status']; action: Action | null };

export interface MetricRow {
  caseId: string;
  personaId: string;
  before: Action | null;
  after: Action;
  source: string;
  observations: readonly Observation[];
}

const providers = ['openai', 'google', 'jev'] as const;

function ratio(numerator: number, denominator: number) {
  return { numerator, denominator, rate: denominator ? numerator / denominator : null };
}

function emptyMatrix() {
  const counts = () => ({ RESPOND: 0, STAMP: 0, IGNORE: 0 });
  return { RESPOND: counts(), STAMP: counts(), IGNORE: counts() };
}

type EligibleRow = { baseline: Action; results: Map<DecisionProvider, Observation> };

function providerTotals(rows: EligibleRow[], provider: DecisionProvider) {
  // Rows are the original MAP action; columns are the provider's completed choice.
  const matrix = emptyMatrix();
  const statuses: Record<DecisionResult['status'], number> = {
    COMPLETED: 0, REFUSED: 0, NOT_DISPATCHED: 0, OUTCOME_UNKNOWN: 0, INVALID_RESPONSE: 0, HTTP_REJECTED: 0,
  };
  let matches = 0;
  for (const { baseline, results } of rows) {
    const result = results.get(provider)!;
    statuses[result.status]++;
    if (result.action === null) continue;
    matrix[baseline][result.action]++;
    if (result.action === baseline) matches++;
  }
  return {
    eligible: rows.length, comparable: statuses.COMPLETED, incomparable: rows.length - statuses.COMPLETED,
    statuses, matrix, agreement: ratio(matches, statuses.COMPLETED),
  };
}

function agreementBetween(rows: EligibleRow[], members: readonly DecisionProvider[]) {
  let comparable = 0;
  let matches = 0;
  for (const { results } of rows) {
    const actions = members.map(provider => results.get(provider)!.action);
    if (actions.includes(null)) continue;
    comparable++;
    if (actions.every(action => action === actions[0])) matches++;
  }
  return ratio(matches, comparable);
}

export function summarizeParticipation(rows: readonly MetricRow[]) {
  const eligible: EligibleRow[] = [];
  const seenRows = new Set<string>();
  const fallbackChanges: { caseId: string; personaId: string; from: Action; to: Action; source: string }[] = [];
  for (const row of rows) {
    const key = JSON.stringify([row.caseId, row.personaId]);
    if (seenRows.has(key)) throw new Error(`Duplicate candidate row: ${key}`);
    seenRows.add(key);
    if (row.before === null) {
      if (row.observations.length) throw new Error(`Unexpected fixed-branch observations: ${key}`);
      continue;
    }
    const results = new Map(row.observations.map(result => [result.provider, result]));
    if (row.observations.length !== providers.length || !providers.every(provider => results.has(provider))) {
      throw new Error(`Expected one observation per provider: ${key}`);
    }
    for (const result of results.values()) {
      if ((result.status === 'COMPLETED') !== (result.action !== null)) {
        throw new Error(`Action inconsistent with completion status: ${key} ${result.provider}`);
      }
    }
    eligible.push({ baseline: row.before, results });
    if (row.before !== row.after) {
      fallbackChanges.push({ caseId: row.caseId, personaId: row.personaId, from: row.before, to: row.after, source: row.source });
    }
  }
  const byProvider = {
    openai: providerTotals(eligible, 'openai'),
    google: providerTotals(eligible, 'google'),
    jev: providerTotals(eligible, 'jev'),
  };
  const totals = Object.values(byProvider);
  const comparable = totals.reduce((sum, result) => sum + result.comparable, 0);
  const matches = totals.reduce((sum, result) => sum + result.agreement.numerator, 0);
  return {
    eligibleRows: eligible.length,
    fixedRows: rows.length - eligible.length,
    byProvider,
    coverage: ratio(comparable, eligible.length * providers.length),
    baselineAgreement: ratio(matches, comparable),
    pairs: {
      'openai-google': agreementBetween(eligible, ['openai', 'google']),
      'openai-jev': agreementBetween(eligible, ['openai', 'jev']),
      'google-jev': agreementBetween(eligible, ['google', 'jev']),
    },
    unanimity: agreementBetween(eligible, providers),
    fallbackChanges,
  };
}
