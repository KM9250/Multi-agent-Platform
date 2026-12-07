import assert from 'node:assert/strict';
import test from 'node:test';
import type { DecisionRequest } from '../../server/decision-providers/contract.ts';
import { evaluateDecision } from '../../server/decision-providers/index.ts';
import { googleAdapter } from '../../server/decision-providers/google.ts';

const request: DecisionRequest = {
  provider: 'google', model: 'gemini-decision-1', input: '議事録の担当者を教えてください。',
  questions: [
    { id: 'asked', type: 'boolean', instructions: '質問が含まれますか？' },
    {
      id: 'topic', type: 'choice', instructions: '話題を選んでください。',
      options: [{ id: 'minutes', description: '議事録' }, { id: 'schedule', description: '日程' }],
    },
    { id: 'clarity', type: 'score', instructions: '明確さを評価してください。', levels: ['曖昧', '明確'] },
  ],
};
const answers = {
  clarity: {
    type: 'score', confidence: 0.75, score: 0.75,
    legend: { '0': '曖昧', '1': '明確' }, probabilities: { '1': 0.75, '0': 0.25 },
  },
  topic: { type: 'choice', confidence: 0.85, choice: 'minutes', probabilities: { schedule: 0.15, minutes: 0.85 } },
  asked: { type: 'noul', confidence: 0.8, noul: 0.2 },
};

test('Google posts the cookbook text form once and decodes answers by ID in request order', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const result = await evaluateDecision(request, {
    apiKey: 'mock-google-only',
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json({ answers, usage: { total_input_tokens: 100, total_cached_tokens: 0, total_output_tokens: 0, total_tokens: 100 } });
    },
  });
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal instanceof AbortSignal);
  const headers = new Headers(init.headers);
  assert.equal(headers.get('x-goog-api-key'), 'mock-google-only');
  assert.equal(headers.get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(String(init.body)), {
    model: 'gemini-decision-1', input: '議事録の担当者を教えてください。',
    questions: {
      asked: { type: 'noul', instructions: '質問が含まれますか？' },
      topic: { type: 'choice', instructions: '話題を選んでください。', criteria: { minutes: '議事録', schedule: '日程' } },
      clarity: { type: 'score', instructions: '明確さを評価してください。', criteria: ['曖昧', '明確'] },
    },
  });
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.requestedModel, 'gemini-decision-1');
  assert.equal(result.responseModel, null);
  assert.deepEqual(result.answers, [
    { id: 'asked', type: 'boolean', probability: 0.2, confidence: 0.8 },
    {
      id: 'topic', type: 'choice', choice: 'minutes', confidence: 0.85,
      probabilities: [{ value: 'minutes', probability: 0.85 }, { value: 'schedule', probability: 0.15 }],
    },
    {
      id: 'clarity', type: 'score', score: 0.75, confidence: 0.75, levels: ['曖昧', '明確'],
      probabilities: [{ value: '曖昧', probability: 0.25 }, { value: '明確', probability: 0.75 }],
    },
  ]);
});

test('Google breaks exact choice ties in UTF-8 byte order irrespective of question or response order', () => {
  // UTF-16 string order puts 𠮷 before Ａ. UTF-8 byte order puts Ａ first.
  const requestWithTie: DecisionRequest = {
    ...request,
    questions: [{ id: 'topic', type: 'choice', instructions: '話題を選んでください。', options: [
      { id: '𠮷', description: '後の候補' }, { id: 'Ａ', description: '先の候補' },
    ] }],
  };
  const tied = { type: 'choice', probabilities: { '𠮷': 0.5, 'Ａ': 0.5 }, confidence: 0.5 };
  const decode = (choice: string) => googleAdapter.decode(requestWithTie, { answers: { topic: { ...tied, choice } } });
  assert.deepEqual(decode('Ａ').answers[0], {
    id: 'topic', type: 'choice', choice: 'Ａ', confidence: 0.5,
    probabilities: [{ value: '𠮷', probability: 0.5 }, { value: 'Ａ', probability: 0.5 }],
  });
  assert.throws(() => decode('𠮷'), {
    message: 'INVALID_ANSWER_SET', issues: [{ id: 'topic', type: 'choice', reason: 'INVALID_ANSWER' }],
  });
});

test('Google prompt filter refusal is returned separately for every requested ID', () => {
  const raw = { prompt_feedback: { block_reason: 'safety' } };
  const result = googleAdapter.decode(request, raw);
  assert.equal(result.refused, true);
  assert.deepEqual(result.answers, request.questions.map(question => ({ id: question.id, type: 'refusal', questionType: question.type })));
  assert.throws(() => googleAdapter.decode(request, { ...raw, answers }));
});

for (const [description, invalid] of Object.entries({
  'missing question': { answers: { asked: answers.asked, topic: answers.topic } },
  'unknown question': { answers: { ...answers, extra: answers.asked } },
  'undocumented model identifier': { answers, model: 'unapproved' },
  'unrecognized filter feedback': { answers, prompt_feedback: { blockReason: 'safety' } },
  'undocumented model version': { answers, modelVersion: 'unapproved' },
  'invalid confidence': { answers: { ...answers, asked: { ...answers.asked, confidence: NaN } } },
  'inconsistent binary confidence': { answers: { ...answers, asked: { ...answers.asked, confidence: 0.2 } } },
  'out-of-contract noul': { answers: { ...answers, asked: { ...answers.asked, noul: 1, confidence: 1 } } },
  'mismatched answer type': { answers: { ...answers, asked: answers.topic } },
  'unknown selected choice': { answers: { ...answers, topic: { ...answers.topic, choice: 'other' } } },
  'nonwinning choice': { answers: { ...answers, topic: { ...answers.topic, choice: 'schedule' } } },
  'unknown distribution key': { answers: { ...answers, topic: { ...answers.topic, probabilities: { minutes: 0.85, x: 0.15 } } } },
  'probabilities without unit sum': { answers: { ...answers, topic: { ...answers.topic, probabilities: { minutes: 0.85, schedule: 0.25 } } } },
  'mismatched score rubric': { answers: { ...answers, clarity: { ...answers.clarity, legend: { '0': '明確', '1': '曖昧' } } } },
  'score confidence inconsistent with top probability': { answers: { ...answers, clarity: { ...answers.clarity, confidence: 0.9 } } },
  'incorrect expected score': { answers: { ...answers, clarity: { ...answers.clarity, score: 1 } } },
  'nonfinite score': { answers: { ...answers, clarity: { ...answers.clarity, score: Infinity } } },
})) {
  test('Google rejects ' + description, () => {
    assert.throws(() => googleAdapter.decode(request, invalid));
  });
}
