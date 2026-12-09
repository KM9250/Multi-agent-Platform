import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeParticipation, type MetricRow } from './participation-metrics.ts';
import { runParticipationShadow, toMetricRow } from './participation-shadow.ts';

type Metrics = ReturnType<typeof summarizeParticipation>;
type Ratio = Metrics['coverage'];

function fraction(value: Ratio, numerator: number, denominator: number) {
  assert.deepEqual(value, { numerator, denominator, rate: denominator ? numerator / denominator : null });
}

// Hand count from the candidate scripts. Rows are MAP before fallback, columns are provider choices.
function checkNormalCounts(metrics: Metrics) {
  assert.equal(metrics.eligibleRows, 12);
  assert.equal(metrics.fixedRows, 7);
  assert.deepEqual(metrics.byProvider.openai.matrix, {
    RESPOND: { RESPOND: 1, STAMP: 1, IGNORE: 0 },
    STAMP:   { RESPOND: 0, STAMP: 3, IGNORE: 0 },
    IGNORE:  { RESPOND: 0, STAMP: 1, IGNORE: 6 },
  });
  assert.deepEqual(metrics.byProvider.google.matrix, {
    RESPOND: { RESPOND: 1, STAMP: 1, IGNORE: 0 },
    STAMP:   { RESPOND: 1, STAMP: 2, IGNORE: 0 },
    IGNORE:  { RESPOND: 2, STAMP: 1, IGNORE: 4 },
  });
  assert.deepEqual(metrics.byProvider.jev.matrix, {
    RESPOND: { RESPOND: 1, STAMP: 0, IGNORE: 1 },
    STAMP:   { RESPOND: 1, STAMP: 2, IGNORE: 0 },
    IGNORE:  { RESPOND: 1, STAMP: 1, IGNORE: 5 },
  });
  fraction(metrics.byProvider.openai.agreement, 10, 12);
  fraction(metrics.byProvider.google.agreement, 7, 12);
  fraction(metrics.byProvider.jev.agreement, 8, 12);
  for (const provider of Object.values(metrics.byProvider)) {
    assert.deepEqual([provider.eligible, provider.comparable, provider.incomparable], [12, 12, 0]);
  }
  fraction(metrics.baselineAgreement, 25, 36);
  fraction(metrics.coverage, 36, 36);
  fraction(metrics.pairs['openai-google'], 5, 12);
  fraction(metrics.pairs['openai-jev'], 6, 12);
  fraction(metrics.pairs['google-jev'], 4, 12);
  fraction(metrics.unanimity, 2, 12);
  assert.deepEqual(metrics.fallbackChanges, [
    { caseId: 'D06', personaId: 'A', from: 'IGNORE', to: 'RESPOND', source: 'fallback' },
    { caseId: 'D07', personaId: 'A', from: 'STAMP', to: 'RESPOND', source: 'fallback' },
  ]);
}

test('MAP cross-tabs use the raw decision, and agreement counts use completed choices for each comparison', async () => {
  const { normal, faults } = await runParticipationShadow();
  checkNormalCounts(normal.metrics);

  const rows = normal.rows.map(toMetricRow);
  const rowA = rows.find(r => r.caseId === 'D01' && r.personaId === 'A')!;
  const rowB = rows.find(r => r.caseId === 'D01' && r.personaId === 'B')!;
  const one = summarizeParticipation([rowA]);
  fraction(one.coverage, 3, 3);
  fraction(one.baselineAgreement, 1, 3);
  fraction(one.unanimity, 0, 1);
  for (const pair of Object.values(one.pairs)) fraction(pair, 0, 1);

  const failed = faults.find(item => item.fault === 'google-503')!.metrics;
  fraction(failed.coverage, 2, 3);
  fraction(failed.baselineAgreement, 1, 2);
  fraction(failed.byProvider.google.agreement, 0, 0);
  assert.equal(failed.byProvider.google.incomparable, 1);
  assert.equal(failed.byProvider.google.statuses.OUTCOME_UNKNOWN, 1);
  fraction(failed.unanimity, 0, 0);
  fraction(failed.pairs['openai-google'], 0, 0);
  fraction(failed.pairs['google-jev'], 0, 0);
  fraction(failed.pairs['openai-jev'], 0, 1);

  // Prove the independent expected counts catch misattribution and denominator drift.
  const swappedCandidates = rows.map(row => {
    if (row === rowA) return { ...row, observations: rowB.observations };
    if (row === rowB) return { ...row, observations: rowA.observations };
    return row;
  });
  assert.throws(() => checkNormalCounts(summarizeParticipation(swappedCandidates)), assert.AssertionError);
  const flipped = { google: 'openai', openai: 'google', jev: 'jev' } as const;
  const swappedProviders = rows.map(row => ({
    ...row, observations: row.observations.map(obs => ({ ...obs, provider: flipped[obs.provider] })),
  }));
  assert.throws(() => checkNormalCounts(summarizeParticipation(swappedProviders)), assert.AssertionError);
  assert.throws(() => checkNormalCounts({ ...normal.metrics, coverage: { numerator: 36, denominator: 57, rate: 36 / 57 } }), assert.AssertionError);
});

test('every eligible row requires one result per provider, and failures have no action', () => {
  const row: MetricRow = {
    caseId: 'one', personaId: 'A', before: 'IGNORE', after: 'IGNORE', source: 'llm_decision',
    observations: [
      { provider: 'openai', status: 'REFUSED', action: null },
      { provider: 'google', status: 'COMPLETED', action: 'STAMP' },
      { provider: 'jev', status: 'NOT_DISPATCHED', action: null },
    ],
  };
  const result = summarizeParticipation([row]);
  fraction(result.coverage, 1, 3);
  fraction(result.baselineAgreement, 0, 1);
  assert.equal(result.byProvider.openai.matrix.IGNORE.IGNORE, 0);
  assert.equal(result.byProvider.jev.statuses.NOT_DISPATCHED, 1);
  assert.throws(() => summarizeParticipation([row, row]), /Duplicate candidate/);
  assert.throws(() => summarizeParticipation([{ ...row, before: null }]), /fixed-branch/);
  assert.throws(() => summarizeParticipation([{ ...row, observations: row.observations.slice(0, 2) }]), /one observation per provider/);
  assert.throws(() => summarizeParticipation([{ ...row, observations: [row.observations[0], row.observations[0], row.observations[1]] }]), /one observation per provider/);
  assert.throws(() => summarizeParticipation([{ ...row, observations: row.observations.map(obs => ({ ...obs, action: 'IGNORE' })) }]), /completion status/);
});
