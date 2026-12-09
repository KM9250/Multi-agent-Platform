import assert from 'node:assert/strict';
import test from 'node:test';
import { runOfflineComparison } from './offline.ts';

test('four Japanese dev cases compare the same three questions using in-process provider fixtures', async t => {
  const liveFetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected live fetch'); });
  const report = await runOfflineComparison();

  assert.equal(liveFetch.mock.callCount(), 0);
  assert.equal(report.externalProviderRequests, 0);
  assert.equal(report.actualCostJPY, 0);
  assert.equal(report.mode, 'offline-mock');
  assert.deepEqual(report.cases.map(c => c.category), ['回答すべき質問', '担当外', '反応だけ', '曖昧']);
  assert.equal(new Set(report.cases.map(c => c.input)).size, 4);
  assert.deepEqual(report.questions.map(q => q.type), ['boolean', 'choice', 'score']);
  const questionIds = report.questions.map(q => q.id);
  for (const c of report.cases) {
    assert.deepEqual(c.runs.map(run => run.result.provider), ['openai', 'google', 'jev']);
    for (const { mockPosts, result } of c.runs) {
      const description = `${c.id} / ${result.provider}`;
      assert.equal(mockPosts, 1, description);
      assert.equal(result.status, 'COMPLETED', `${description}: ${result.reason}`);
      assert.equal(result.provenance, 'injected-transport', description);
      assert.deepEqual(result.answers.map(a => a.id), questionIds, description);
      assert.deepEqual(result.answers.map(a => a.type), ['boolean', 'choice', 'score'], description);
      assert.equal(result.usage.provider, result.provider, description);
    }
  }
});
