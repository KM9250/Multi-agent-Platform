import { pathToFileURL } from 'node:url';
import { withParticipationBaseline, type BaselineRow } from './participation-baseline.ts';
import {
  buildParticipationInput, participationCases, type ParticipationCase,
} from './participation-fixtures.ts';
import {
  observeCandidate, participationDigests, participationQuestion,
  type CapturedPost, type ProviderObservation, type ShadowFault,
} from './participation-adapters.ts';
import { summarizeParticipation } from './participation-metrics.ts';

const baseSha = '3deb742b28762202e287fab3f1a23c1221012270';
const faultTypes: ShadowFault[] = [
  'google-503', 'openai-refusal', 'jev-model-not-allowed', 'google-invalid', 'jev-http-rejected',
];

interface ShadowOptions {
  onPost?: (post: CapturedPost, scenario: 'normal' | ShadowFault) => void;
}

interface ShadowRow extends BaselineRow {
  eligibilityReason: string;
  input: string | null;
  digests: ReturnType<typeof participationDigests> | null;
  observations: ProviderObservation[];
  mockPosts: number;
}

export function toMetricRow(row: ShadowRow) {
  return {
    caseId: row.caseId, personaId: row.personaId,
    before: row.legacy?.action ?? null, after: row.final.action, source: row.final.source,
    observations: row.observations,
  };
}

async function observeRow(
  baseline: BaselineRow, fixture: ParticipationCase, options: ShadowOptions, fault?: ShadowFault,
): Promise<ShadowRow> {
  if (!baseline.legacy) {
    return {
      ...baseline, eligibilityReason: 'fixed:' + baseline.fixedSource,
      input: null, digests: null, observations: [], mockPosts: 0,
    };
  }

  const input = buildParticipationInput(fixture, baseline.personaId);
  const observations = await observeCandidate(baseline.caseId, baseline.personaId, input, {
    fault, onPost: post => options.onPost?.(post, fault ?? 'normal'),
  });
  return {
    ...baseline, eligibilityReason: 'legacy_decision_observed',
    input, digests: participationDigests(input), observations,
    mockPosts: observations.reduce((sum, observation) => sum + observation.mockPosts, 0),
  };
}

export async function runParticipationShadow(options: ShadowOptions = {}) {
  const fixtures = new Map<string, ParticipationCase>(participationCases.map(c => [c.id, c]));
  const { observation, sideEffects } = await withParticipationBaseline(async baseline => {
    const rows: ShadowRow[] = [];
    for (const candidate of baseline.rows) {
      const fixture = fixtures.get(candidate.caseId);
      if (!fixture) throw new Error('Missing public fixture for ' + candidate.caseId);
      rows.push(await observeRow(candidate, fixture, options));
    }

    const exampleIndex = baseline.rows.findIndex(row => row.caseId === 'D01' && row.personaId === 'A');
    const example = baseline.rows[exampleIndex];
    if (!example?.legacy) throw new Error('D01/A legacy decision missing');
    const metrics = summarizeParticipation(rows.map(toMetricRow));
    const d01 = fixtures.get('D01')!;
    const faults: { fault: ShadowFault; row: ShadowRow; metrics: ReturnType<typeof summarizeParticipation> }[] = [];
    for (const fault of faultTypes) {
      const row = await observeRow(example, d01, options, fault);
      faults.push({ fault, row, metrics: summarizeParticipation([toMetricRow(row)]) });
    }
    return {
      candidateLedger: baseline.candidateLedger,
      cases: participationCases.map(({ id, post, recipient }) => ({ caseId: id, post, recipient })),
      normal: {
        turns: new Set(rows.map(row => row.caseId)).size, candidateRows: rows.length,
        eligibleRows: metrics.eligibleRows, fixedRows: metrics.fixedRows,
        mockPosts: rows.reduce((n, row) => n + row.mockPosts, 0),
        rows, metrics, d01A: summarizeParticipation([toMetricRow(rows[exampleIndex])]),
      },
      faults,
    };
  });
  return {
    schemaVersion: 1, mode: 'offline-mock' as const, baseSha, question: participationQuestion,
    externalProviderRequests: 0, actualCostJPY: 0,
    ...observation, sideEffects,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const report = await runParticipationShadow();
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (report.normal.rows.some(row => row.observations.some(o => o.status !== 'COMPLETED'))) {
    process.exitCode = 1;
  }
}
