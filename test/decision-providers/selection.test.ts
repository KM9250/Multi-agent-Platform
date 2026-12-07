import assert from 'node:assert/strict';
import test from 'node:test';
import type { DecisionQuestion, DecisionRequest } from '../../server/decision-providers/contract.ts';
import { evaluateDecision, selectDecisionAdapter } from '../../server/decision-providers/index.ts';
import { confirmedDecisionCost } from '../../server/decision-providers/accounting.ts';
import { openaiMockResponse } from './openai-fixture.ts';
import { googleMockResponse } from './google-fixture.ts';
import { jevMockResponse } from './jev-fixture.ts';

const question: DecisionQuestion = { id: 'asked', type: 'boolean', instructions: '質問がありますか。' };
const catalog = { models: [{ name: 'mock-jev' }] };
const providers = [
  { provider: 'openai', model: 'gpt-6-luna', reply: openaiMockResponse },
  { provider: 'google', model: 'gemini-decision-1', reply: googleMockResponse },
  { provider: 'jev', model: 'mock-jev', reply: jevMockResponse },
] as const;

test('selection requires an explicit decision model and a unique Jev catalog entry', () => {
  assert.equal(selectDecisionAdapter('openai', 'gemini-decision-1'), null);
  assert.equal(selectDecisionAdapter('google', 'gpt-6-luna'), null);
  assert.equal(selectDecisionAdapter('jev', 'mock-jev'), null);
  assert.equal(selectDecisionAdapter('jev', 'other-model', catalog), null);
  assert.equal(selectDecisionAdapter('jev', 'mock-jev', { models: [...catalog.models, ...catalog.models] }), null);
  for (const alias of ['jev-latest', 'jev-preview']) {
    assert.equal(selectDecisionAdapter('jev', alias, { models: [{ name: alias }] }), null);
  }
  for (const { provider, model } of providers) assert.equal(selectDecisionAdapter(provider, model, catalog)?.provider, provider);
});

for (const { provider, model, reply } of providers) {
  const request: DecisionRequest = { provider, model, input: '応募要項はどこですか。', questions: [question] };
  const options = { apiKey: 'synthetic-test-only', jevModelCatalog: catalog };

  test(provider + ' rejects invalid inputs, model or missing key before POST', async () => {
    let posts = 0;
    const fetch = async () => { posts++; return Response.json({}); };
    const option = { id: 'yes', description: '該当する' };
    const choice = { ...question, type: 'choice', options: [option, option] };
    for (const invalid of [
      { ...request, provider: 'toString' }, { ...request, model: 'unsupported-model' },
      { ...request, input: { text: 'wrong type' } }, { ...request, input: '' }, { ...request, input: 'あ'.repeat(16_385) },
      { ...request, questions: [] }, { ...request, questions: Array(17).fill(question) },
      { ...request, questions: [question, question] }, { ...request, questions: [{ ...question, id: 'space id' }] },
      { ...request, questions: [{ ...question, type: 'tool' }] }, { ...request, questions: [{ ...question, options: [] }] },
      { ...request, questions: [choice] }, { ...request, questions: [{ ...choice, options: [option] }] },
      { ...request, questions: [{ ...choice, options: [option, { ...option, id: 'x\ny' }] }] },
      { ...request, questions: [{ ...question, type: 'score', levels: ['低', '低'] }] },
    ]) {
      const result = await evaluateDecision(invalid as DecisionRequest, { ...options, fetch });
      assert.equal(result.status, 'NOT_DISPATCHED');
    }
    assert.equal((await evaluateDecision(request, { ...options, apiKey: '', fetch })).status, 'NOT_DISPATCHED');
    assert.equal(posts, 0);
  });

  test(provider + ' retains usage and identifies a missing question without adopting other answers', async () => {
    const payload = reply(request, 0);
    const answers = Array.isArray(payload.answers) ? [] : {};
    const result = await evaluateDecision(request, { ...options, fetch: async () => Response.json({ ...payload, answers }) });
    assert.equal(result.status, 'INVALID_RESPONSE');
    assert.deepEqual(result.answers, []);
    assert.deepEqual(result.answerIssues, [{ id: 'asked', type: 'boolean', reason: 'MISSING_ANSWER' }]);
    assert.equal(result.usage.status, 'complete');
  });

  test(provider + ' withholds results and confirmed price for absent or inconsistent usage', async () => {
    const payload = reply(request, 0);
    for (const usage of [undefined, { ...payload.usage, [provider === 'google' ? 'total_input_tokens' : 'input_tokens']: -1 }]) {
      const result = await evaluateDecision(request, { ...options, fetch: async () => Response.json({ ...payload, usage }) });
      assert.equal(result.status, 'INVALID_RESPONSE');
      assert.deepEqual(result.answers, []);
      assert.equal(confirmedDecisionCost(result.usage, 'global-standard-short-text-uncached').status, 'unknown');
    }
  });

  test(provider + ' never confirms a charge under a mismatched response model', async () => {
    const payload = { ...reply(request, 0), model: 'unapproved-model' };
    const result = await evaluateDecision(request, { ...options, fetch: async () => Response.json(payload) });
    assert.equal(result.responseModel, 'unapproved-model');
    assert.equal(result.usage.reason, 'UNVERIFIED_MODEL');
    assert.equal(result.status, 'INVALID_RESPONSE');
    assert.equal(confirmedDecisionCost(result.usage, 'global-standard-short-text-uncached').status, 'unknown');
    assert.deepEqual(result.answers, []);
    const echoed = await evaluateDecision(request, { ...options, fetch: async () => Response.json({ ...payload, model: options.apiKey }) });
    assert.equal(JSON.stringify(echoed).includes(options.apiKey), false);
  });

  test(provider + ' reports HTTP rejection separately from uncertain dispatch, with one attempt each', async () => {
    for (const httpStatus of [401, 402, 429, 503]) {
      let calls = 0;
      const result = await evaluateDecision(request, { ...options, fetch: async () => {
        calls++;
        return new Response('private provider error', { status: httpStatus });
      } });
      assert.equal(calls, 1);
      assert.equal(result.status, httpStatus === 503 ? 'OUTCOME_UNKNOWN' : 'HTTP_REJECTED');
      assert.equal(result.httpStatus, httpStatus);
      assert.equal(result.usage.status, 'unavailable');
      assert.equal(JSON.stringify(result).includes('private provider error'), false);
    }
  });
}

test('answer binding uses the request as it was at dispatch', async () => {
  const mutable = { ...question };
  const request: DecisionRequest = { provider: 'openai', model: 'gpt-6-luna', input: '受付ですか。', questions: [mutable] };
  const original = openaiMockResponse(request, 0);
  const result = await evaluateDecision(request, { apiKey: 'fixture-only', fetch: async () => {
    mutable.id = 'changed';
    request.model = 'changed';
    return Response.json(original);
  } });
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.answers[0].id, 'asked');
  assert.equal(result.requestedModel, 'gpt-6-luna');
});
