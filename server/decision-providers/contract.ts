import type { DecisionUsage } from './accounting.ts';

export type DecisionProvider = 'openai' | 'google' | 'jev';
export interface DecisionCandidate {
  id: string;
  description: string;
}
interface Question {
  id: string;
  instructions: string;
}
export type DecisionQuestion =
  | (Question & { type: 'boolean' })
  | (Question & { type: 'choice'; options: readonly DecisionCandidate[] })
  | (Question & { type: 'score'; levels: readonly string[] });

export interface DecisionRequest {
  provider: DecisionProvider;
  model: string;
  input: string;
  questions: readonly DecisionQuestion[];
}

export interface Probability {
  value: string;
  probability: number;
}
interface Answer {
  id: string;
  confidence: number | null;
}
export type DecisionAnswer =
  | (Answer & { type: 'boolean'; probability: number })
  | (Answer & { type: 'choice'; choice: string; probabilities: Probability[] })
  | (Answer & { type: 'score'; score: number; levels: readonly string[]; probabilities: (Probability & { ordinal?: number })[] })
  | { id: string; type: 'refusal'; questionType: DecisionQuestion['type'] };

export interface DecodedDecision {
  responseModel: string | null;
  answers: DecisionAnswer[];
  refused: boolean;
}
export interface DecisionAdapter {
  provider: DecisionProvider;
  encode(request: DecisionRequest): unknown;
  decode(request: DecisionRequest, body: unknown): DecodedDecision;
}

export interface AnswerIssue {
  id: string;
  type: DecisionQuestion['type'];
  reason: 'MISSING_ANSWER' | 'INVALID_ANSWER';
}

export interface DecisionResult {
  status: 'COMPLETED' | 'REFUSED' | 'NOT_DISPATCHED' | 'OUTCOME_UNKNOWN' | 'INVALID_RESPONSE' | 'HTTP_REJECTED';
  provider: DecisionProvider | null;
  requestedModel: string | null;
  responseModel: string | null;
  usage: DecisionUsage | null;
  answers: DecisionAnswer[];
  answerIssues: AnswerIssue[];
  reason: string | null;
  httpStatus: number | null;
  provenance: 'injected-transport';
}
