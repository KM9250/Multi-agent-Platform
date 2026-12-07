import { pathToFileURL } from 'node:url';
import type { DecisionRequest, DecisionResult } from '../../server/decision-providers/contract.ts';
import { evaluateDecision } from '../../server/decision-providers/index.ts';
import { devCases, questions } from './dev-cases.ts';
import { googleMockResponse } from './google-fixture.ts';
import { jevMockResponse } from './jev-fixture.ts';
import { openaiMockResponse } from './openai-fixture.ts';

const fixtures = [
  { provider: 'openai', model: 'gpt-6-luna', reply: openaiMockResponse },
  { provider: 'google', model: 'gemini-decision-1', reply: googleMockResponse },
  { provider: 'jev', model: 'mock-jev', reply: jevMockResponse },
] as const;

interface MockRun {
  mockPosts: number;
  result: DecisionResult;
}

interface ComparedCase {
  id: string;
  category: string;
  input: string;
  runs: MockRun[];
}

export async function runOfflineComparison() {
  const cases: ComparedCase[] = [];

  for (const [variant, devCase] of devCases.entries()) {
    const runs: MockRun[] = [];
    for (const fixture of fixtures) {
      const request: DecisionRequest = {
        provider: fixture.provider, model: fixture.model, input: devCase.input, questions,
      };
      let mockPosts = 0;
      const result = await evaluateDecision(request, {
        apiKey: 'offline-fixture',
        ...(fixture.provider === 'jev' ? { jevModelCatalog: { models: [{ name: 'mock-jev' }] } } : {}),
        fetch: async (_url, init) => {
          if (init?.method !== 'POST') throw new Error('unexpected mock method');
          mockPosts++;
          if (mockPosts > 1) throw new Error('repeated mock POST');
          return Response.json(fixture.reply(request, variant));
        },
      });
      runs.push({ mockPosts, result });
    }
    cases.push({ ...devCase, runs });
  }

  return {
    mode: 'offline-mock' as const,
    purpose: '固定した日本語入力と模擬応答で、各社の判定契約を検証する。',
    externalProviderRequests: 0,
    actualCostJPY: 0,
    questions,
    cases,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const report = await runOfflineComparison();
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (report.cases.some(c => c.runs.some(run => run.mockPosts !== 1 || run.result.status !== 'COMPLETED'))) {
    process.exitCode = 1;
  }
}
