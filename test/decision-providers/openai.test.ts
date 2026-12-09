import assert from 'node:assert/strict';
import test from 'node:test';
import type { DecisionRequest } from '../../server/decision-providers/contract.ts';
import { evaluateDecision } from '../../server/decision-providers/index.ts';
import { openaiAdapter } from '../../server/decision-providers/openai.ts';
import { openaiMockResponse } from './openai-fixture.ts';

const request: DecisionRequest = {
  provider: 'openai', model: 'gpt-6-luna', input: '当番表の更新をお願いできますか。',
  questions: [
    { id: 'asked', type: 'boolean', instructions: '依頼がありますか。' },
    { id: 'owner', type: 'choice', instructions: 'どの係が担当しますか。', options: [
      { id: 'schedule', description: '当番表の管理係' }, { id: 'supplies', description: '備品係' },
    ] },
    { id: 'clarity', type: 'score', instructions: '依頼は明確ですか。', levels: ['曖昧', '明確'] },
  ],
};

const body = {
  model: 'gpt-6-luna', input: '当番表の更新をお願いできますか。', questions: [
    { name: 'asked', type: 'predicate', instructions: '依頼がありますか。' },
    { name: 'owner', type: 'choice', instructions: 'どの係が担当しますか。', choices: [
      { value: 'schedule', description: '当番表の管理係' }, { value: 'supplies', description: '備品係' },
    ] },
    { name: 'clarity', type: 'score', instructions: '依頼は明確ですか。', levels: [{ label: '曖昧' }, { label: '明確' }] },
  ],
};

test('OpenAI Decisions sends the text and named questions in one bearer-authenticated POST', async () => {
  let calls = 0;
  const result = await evaluateDecision(request, { apiKey: 'mock-secret', fetch: async (url, init) => {
    calls++;
    assert.equal(String(url), 'https://api.openai.com/v1/decisions');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal instanceof AbortSignal);
    assert.deepEqual(Object.fromEntries(new Headers(init.headers)), {
      accept: 'application/json', authorization: 'Bearer mock-secret', 'content-type': 'application/json',
    });
    assert.deepEqual(JSON.parse(String(init.body)), body);
    return Response.json(openaiMockResponse(request, 1));
  } });
  assert.equal(calls, 1);
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.responseModel, request.model);
  assert.deepEqual(result.answers, [
    { id: 'asked', type: 'boolean', probability: 0.08, confidence: null },
    { id: 'owner', type: 'choice', choice: 'supplies', confidence: 0.74, probabilities: [
      { value: 'schedule', probability: 0.15 }, { value: 'supplies', probability: 0.85 },
    ] },
    { id: 'clarity', type: 'score', score: 1, levels: ['曖昧', '明確'], confidence: 0.93, probabilities: [
      { value: '曖昧', ordinal: 0, probability: 0 }, { value: '明確', ordinal: 1, probability: 1 },
    ] },
  ]);
});

function replaceAnswer(index: number, answer: unknown) {
  const fixture = openaiMockResponse(request, 1);
  return { ...fixture, answers: fixture.answers.map((original, i) => i === index ? answer : original) };
}

test('OpenAI keeps named partial refusals and the remaining answers distinct', async () => {
  const data = replaceAnswer(1, { name: 'owner', type: 'refusal' });
  const result = await evaluateDecision(request, { apiKey: 'mock-secret', fetch: async () => Response.json(data) });
  assert.equal(result.status, 'REFUSED');
  assert.deepEqual(result.answers.map(answer => answer.type), ['boolean', 'refusal', 'score']);
  assert.deepEqual(result.answers[1], { type: 'refusal', id: 'owner', questionType: 'choice' });
});

test('OpenAI correlates every question by position, name, returned type and exact model', () => {
  const fixture = openaiMockResponse(request, 1);
  for (const invalid of [
    { ...fixture, model: 'gpt-6-luna-unknown' }, { ...fixture, model: null }, { ...fixture, error: 'conflict' },
    { ...fixture, answers: fixture.answers.slice(0, 2) }, { ...fixture, answers: [...fixture.answers].reverse() },
    replaceAnswer(1, { ...fixture.answers[1], name: 'asked' }), replaceAnswer(0, { ...fixture.answers[0], type: 'boolean' }),
    replaceAnswer(0, { name: 'asked', type: 'refusal', probability: 0.5 }),
  ]) assert.throws(() => openaiAdapter.decode(request, invalid));
});

test('OpenAI rejects unrecognised choices, conflicting selections and invalid or incomplete probabilities', () => {
  const choice = openaiMockResponse(request, 1).answers[1];
  for (const invalid of [
    { ...choice, choice: 'other' }, { ...choice, choice: 'schedule' }, { ...choice, confidence: Infinity },
    { ...choice, probabilities: [{ value: 'supplies', probability: 1 }] },
    { ...choice, probabilities: [{ value: 'supplies', probability: 0.8 }, { value: 'supplies', probability: 0.2 }] },
    { ...choice, probabilities: [{ value: 'other', probability: 0.5 }, { value: 'schedule', probability: 0.5 }] },
    { ...choice, probabilities: [{ value: 'supplies', probability: 0.9 }, { value: 'schedule', probability: 0.9 }] },
    { ...choice, probabilities: [{ value: 'supplies', probability: 1.1 }, { value: 'schedule', probability: -0.1 }] },
  ]) assert.throws(() => openaiAdapter.decode(request, replaceAnswer(1, invalid)));
  for (const invalid of [NaN, Infinity, null, -0.1, 1.1]) {
    assert.throws(() => openaiAdapter.decode(request, replaceAnswer(0, { name: 'asked', type: 'predicate', probability: invalid })));
  }
});

test('OpenAI preserves a fractional score on the returned scale and validates labels and ordinals', () => {
  const scores = { name: 'clarity', type: 'score', score: 0.25, confidence: 0.6,
    probabilities: [{ label: '明確', value: 1, probability: 0.25 }, { label: '曖昧', value: 0, probability: 0.75 }] };
  const { answers } = openaiAdapter.decode(request, replaceAnswer(2, scores));
  assert.ok(answers[2].type === 'score');
  assert.equal(answers[2].score, 0.25);
  for (const invalid of [
    { ...scores, score: 10 }, { ...scores, score: NaN }, { ...scores, score: 0.8 },
    { ...scores, probabilities: [scores.probabilities[0], { ...scores.probabilities[1], value: 1 }] },
    { ...scores, probabilities: [scores.probabilities[0], { ...scores.probabilities[1], value: 4 }] },
    { ...scores, probabilities: [scores.probabilities[0], { ...scores.probabilities[1], label: '不明' }] },
  ]) assert.throws(() => openaiAdapter.decode(request, replaceAnswer(2, invalid)));
});
