import assert from 'node:assert/strict';
import test from 'node:test';
import type { DecisionRequest } from '../../server/decision-providers/contract.ts';
import { evaluateDecision } from '../../server/decision-providers/index.ts';
import { jevAdapter } from '../../server/decision-providers/jev.ts';

const request: DecisionRequest = {
  provider: 'jev', model: 'mock-jev', input: '明日の予定について質問です。',
  questions: [
    { id: 'reply', type: 'boolean', instructions: '回答が必要ですか。' },
    { id: 'action', type: 'choice', instructions: '取る行動を選ぶ。', options: [
      { id: 'reply', description: '回答する' }, { id: 'ignore', description: '見送る' },
    ] },
    { id: 'urgency', type: 'score', instructions: '緊急度を評価する。', levels: ['低', '中', '高'] },
  ],
};

function response() {
  // Reversed order demonstrates binding by question name, including for score legends.
  return {
    model: 'mock-jev',
    answers: {
      urgency: {
        type: 'score', score: 1.7, confidence: 0.9, legend: { 0: '低', 1: '中', 2: '高' },
        probabilities: { 0: 0.1, 1: 0.1, 2: 0.8 },
      },
      action: { type: 'choice', choice: 'reply', confidence: 0.9, probabilities: { ignore: 0.2, reply: 0.8 } },
      reply: { type: 'noul', noul: 0.49 },
    },
    usage: { input_tokens: 120, output_tokens: 12 },
  };
}

test('Jev sends the named System One wire contract once and retains its fractional score and confidence', async () => {
  let calls = 0;
  const result = await evaluateDecision(request, {
    apiKey: 'test-only', jevModelCatalog: { models: [{ name: 'mock-jev' }] }, fetch: async (url, init) => {
      calls++;
      assert.equal(String(url), 'https://api.typesafe.ai/v1/systemone');
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'error');
      assert.ok(init.signal instanceof AbortSignal);
      const headers = new Headers(init.headers);
      assert.equal(headers.get('authorization'), 'Bearer test-only');
      assert.equal(headers.get('content-type'), 'application/json');
      assert.deepEqual(JSON.parse(String(init.body)), {
        model: 'mock-jev', state: '明日の予定について質問です。',
        questions: {
          reply: { type: 'noul', instructions: '回答が必要ですか。' },
          action: { type: 'choice', instructions: '取る行動を選ぶ。', criteria: { reply: '回答する', ignore: '見送る' } },
          urgency: { type: 'score', instructions: '緊急度を評価する。', criteria: ['低', '中', '高'] },
        },
      });
      return Response.json(response());
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.status, 'COMPLETED', result.reason);
  assert.equal(result.requestedModel, 'mock-jev');
  assert.equal(result.responseModel, 'mock-jev');
  assert.equal(result.usage.inputTokens, 120);
  assert.equal(result.usage.outputTokens, 12);
  assert.deepEqual(result.answers, [
    { id: 'reply', type: 'boolean', probability: 0.49, confidence: null },
    { id: 'action', type: 'choice', choice: 'reply', confidence: 0.9, probabilities: [
      { value: 'reply', probability: 0.8 }, { value: 'ignore', probability: 0.2 },
    ] },
    { id: 'urgency', type: 'score', score: 1.7, levels: ['低', '中', '高'], confidence: 0.9, probabilities: [
      { value: '低', probability: 0.1 }, { value: '中', probability: 0.1 }, { value: '高', probability: 0.8 },
    ] },
  ]);
});

test('Jev binds the response model and rejects a model alias before transport', async () => {
  let calls = 0;
  const mock = { apiKey: 'test-only', jevModelCatalog: { models: [{ name: 'mock-jev' }] }, fetch: async () => {
    calls++;
    return Response.json({ ...response(), model: 'jev-latest' });
  } };
  assert.equal((await evaluateDecision({ ...request, model: 'jev-latest' }, mock)).status, 'NOT_DISPATCHED');
  assert.equal(calls, 0);
  const mismatched = await evaluateDecision(request, mock);
  assert.equal(calls, 1);
  assert.equal(mismatched.status, 'INVALID_RESPONSE');
  assert.deepEqual(mismatched.answers, []);
});

const malformed: [string, (wire: ReturnType<typeof response>) => void][] = [
  ['missing answer', wire => { delete wire.answers.reply; }],
  ['unexpected answer name', wire => { Object.assign(wire.answers, { unrequested: wire.answers.reply }); }],
  ['missing response model', wire => { delete wire.model; }],
  ['mixed payload with unsupported refusal flag', wire => { Object.assign(wire.answers.reply, { refusal: true }); }],
  ['unknown answer type', wire => { wire.answers.reply.type = 'refusal'; }],
  ['NaN in noul', wire => { wire.answers.reply.noul = NaN; }],
  ['choice absent from criteria', wire => { wire.answers.action.choice = 'other'; }],
  ['choice inconsistent with probabilities', wire => { wire.answers.action.choice = 'ignore'; }],
  ['missing probability', wire => { delete wire.answers.action.probabilities.ignore; }],
  ['unknown probability', wire => { Object.assign(wire.answers.action.probabilities, { other: 0 }); }],
  ['probabilities do not sum to one', wire => { wire.answers.action.probabilities.reply = 0.7; }],
  ['non-finite confidence', wire => { wire.answers.action.confidence = Infinity; }],
  ['wrong score legend', wire => { wire.answers.urgency.legend[0] = '高'; }],
  ['out-of-range score', wire => { wire.answers.urgency.score = 2.1; }],
  ['score inconsistent with distribution', wire => { wire.answers.urgency.score = 2; }],
];
for (const [label, change] of malformed) {
  test(`Jev rejects ${label}`, () => {
    const wire = response();
    change(wire);
    assert.throws(() => jevAdapter.decode(request, wire));
  });
}
