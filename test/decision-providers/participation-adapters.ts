import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type {
  DecisionProvider, DecisionQuestion, DecisionRequest, DecisionResult, Probability,
} from '../../server/decision-providers/contract.ts';
import { evaluateDecision } from '../../server/decision-providers/index.ts';
import { googleMockResponse } from './google-fixture.ts';
import { jevMockResponse } from './jev-fixture.ts';
import { openaiMockResponse } from './openai-fixture.ts';

export const participationQuestion = {
  id: 'agent_action',
  type: 'choice',
  instructions: 'この投稿を読んだ、上記の担当者自身は今回どのように参加しますか。',
  options: [
    { id: 'RESPOND', description: '文章で回答する・必要なら聞き返す' },
    { id: 'STAMP', description: 'リアクションだけを返す' },
    { id: 'IGNORE', description: '発言もリアクションもしない' },
  ],
} as const satisfies DecisionQuestion;

export type Action = typeof participationQuestion.options[number]['id'];
export type ShadowFault = 'google-503' | 'openai-refusal' | 'jev-model-not-allowed' | 'google-invalid' | 'jev-http-rejected';

export interface CapturedPost {
  caseId: string;
  personaId: string;
  provider: DecisionProvider;
  url: string;
  body: string;
}

export interface ObserveOptions {
  fault?: ShadowFault;
  onPost?: (post: CapturedPost) => void;
}

export interface ProviderObservation {
  provider: DecisionProvider;
  mockPosts: number;
  status: DecisionResult['status'];
  reason: string | null;
  requestedModel: string;
  responseModel: string | null;
  syntheticModel: boolean;
  httpStatus: number | null;
  action: Action | null;
  probabilities: Probability[] | null;
  confidence: number | null;
  usage: DecisionResult['usage'];
  answerIssues: DecisionResult['answerIssues'];
  provenance: DecisionResult['provenance'];
}

const providers = ['openai', 'google', 'jev'] as const;
const adapters = {
  openai: { model: 'gpt-6-luna', endpoint: 'https://api.openai.com/v1/decisions', reply: openaiMockResponse },
  google: { model: 'gemini-decision-1', endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions', reply: googleMockResponse },
  jev: { model: 'mock-jev', endpoint: 'https://api.typesafe.ai/v1/systemone', reply: jevMockResponse },
};

// Script the observation separately from the MAP actors and from the scoring expectations.
const mockChoices: Record<string, Record<DecisionProvider, Action>> = {
  'D01/A': { openai: 'RESPOND', google: 'STAMP',   jev: 'IGNORE' },
  'D01/B': { openai: 'IGNORE',  google: 'IGNORE',  jev: 'IGNORE' },
  'D02/A': { openai: 'IGNORE',  google: 'STAMP',   jev: 'IGNORE' },
  'D02/B': { openai: 'STAMP',   google: 'RESPOND', jev: 'RESPOND' },
  'D03/B': { openai: 'STAMP',   google: 'STAMP',   jev: 'RESPOND' },
  'D04/B': { openai: 'IGNORE',  google: 'RESPOND', jev: 'IGNORE' },
  'D05/A': { openai: 'STAMP',   google: 'STAMP',   jev: 'STAMP' },
  'D05/B': { openai: 'IGNORE',  google: 'IGNORE',  jev: 'STAMP' },
  'D06/A': { openai: 'IGNORE',  google: 'RESPOND', jev: 'IGNORE' },
  'D06/B': { openai: 'STAMP',   google: 'IGNORE',  jev: 'IGNORE' },
  'D07/A': { openai: 'STAMP',   google: 'RESPOND', jev: 'STAMP' },
  'D07/B': { openai: 'IGNORE',  google: 'IGNORE',  jev: 'RESPOND' },
};

function sha256(text: string) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function participationDigests(input: string) {
  return { inputSha256: sha256(input), questionsSha256: sha256(JSON.stringify([participationQuestion])) };
}

function mockResponse(request: DecisionRequest, choice: Action, fault?: ShadowFault): Response {
  const { provider } = request;
  if (provider === 'google' && fault === 'google-503') return new Response(null, { status: 503 });
  if (provider === 'jev' && fault === 'jev-http-rejected') return new Response(null, { status: 403 });
  const variant = participationQuestion.options.findIndex(option => option.id === choice);
  const response = adapters[provider].reply(request, variant);
  if (provider === 'openai' && fault === 'openai-refusal') {
    return Response.json({ ...response, answers: [{ name: 'agent_action', type: 'refusal' }] });
  }
  if (provider === 'google' && fault === 'google-invalid') {
    return Response.json({ ...response, answers: { agent_action: { type: 'choice', choice: 'UNLISTED' } } });
  }
  return Response.json(response);
}

// Verify what the transport actually received, including the absence of outer comparison keys.
// Run assertions outside evaluateDecision: its transport intentionally converts thrown errors to OUTCOME_UNKNOWN.
function verifyWire(request: DecisionRequest, url: string, init: RequestInit): string {
  assert.equal(url, adapters[request.provider].endpoint);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.ok(typeof init.body === 'string');
  const { id, instructions, type, options } = participationQuestion;
  const questions = request.provider === 'openai'
    ? [{ name: id, type, instructions, choices: options.map(option => ({ value: option.id, description: option.description })) }]
    : { [id]: { type, instructions, criteria: Object.fromEntries(options.map(option => [option.id, option.description])) } };
  const inputKey = request.provider === 'jev' ? 'state' : 'input';
  assert.deepEqual(JSON.parse(init.body), { model: request.model, [inputKey]: request.input, questions });
  return init.body;
}

export async function observeCandidate(caseId: string, personaId: string, input: string, options: ObserveOptions = {}): Promise<ProviderObservation[]> {
  const choices = mockChoices[`${caseId}/${personaId}`];
  assert.ok(choices, `no mock reply table for ${caseId}/${personaId}`);
  const observations: ProviderObservation[] = [];
  for (const provider of providers) {
    const disallowed = provider === 'jev' && options.fault === 'jev-model-not-allowed';
    const model = disallowed ? 'mock-unlisted-jev' : adapters[provider].model;
    const request: DecisionRequest = { provider, model, input, questions: [participationQuestion] };
    const attempts: { url: string; init: RequestInit }[] = [];
    const result = await evaluateDecision(request, {
      apiKey: 'synthetic-participation-fixture',
      jevModelCatalog: { models: [{ name: 'mock-jev' }] },
      fetch: async (url, init) => {
        attempts.push({ url: String(url), init });
        return mockResponse(request, choices[provider], options.fault);
      },
    });
    assert.equal(attempts.length, disallowed ? 0 : 1, `dispatch count for ${caseId}/${personaId}/${provider}`);
    for (const { url, init } of attempts) {
      const body = verifyWire(request, url, init);
      options.onPost?.({ caseId, personaId, provider, url, body });
    }
    assert.equal(result.provider, provider);
    assert.equal(result.requestedModel, model);
    let action: Action | null = null;
    let probabilities: Probability[] | null = null;
    let confidence: number | null = null;
    if (result.status === 'COMPLETED') {
      const [answer] = result.answers;
      assert.equal(result.answers.length, 1);
      assert.equal(answer.id, participationQuestion.id);
      assert.ok(answer.type === 'choice');
      const option = participationQuestion.options.find(option => option.id === answer.choice);
      assert.ok(option);
      action = option.id;
      probabilities = answer.probabilities;
      confidence = answer.confidence;
    }
    observations.push({
      provider, mockPosts: attempts.length, status: result.status, reason: result.reason,
      requestedModel: result.requestedModel, responseModel: result.responseModel, syntheticModel: provider === 'jev',
      httpStatus: result.httpStatus, action, probabilities, confidence,
      usage: result.usage, answerIssues: result.answerIssues, provenance: result.provenance,
    });
  }
  return observations;
}
