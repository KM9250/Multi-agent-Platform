import { Buffer } from 'node:buffer';
import type { DecisionAdapter, DecisionAnswer, DecisionQuestion, Probability } from './contract.ts';
import { decodeAnswers, distribution, exactKeys, probability, record } from './validation.ts';

// @google/genai v3.7.0, src/gaos/models/decisions, and the Google Gemini
// cookbook's Get_started_decisions.ipynb (recorded responses and model ID).
function encodeQuestion(question: DecisionQuestion) {
  if (question.type === 'boolean') return { type: 'noul', instructions: question.instructions };
  const criteria = question.type === 'score'
    ? question.levels
    : Object.fromEntries(question.options.map(option => [option.id, option.description]));
  return { type: question.type, instructions: question.instructions, criteria };
}

function probabilities(raw: unknown, keys: readonly string[]): Probability[] {
  const byKey = record(raw);
  exactKeys(byKey, keys);
  return distribution(keys.map(value => ({ value, probability: probability(byKey[value]) })), keys);
}

function requireClose(actual: number, expected: number) {
  if (Math.abs(actual - expected) > 0.0001) throw new Error('inconsistent_google_answer');
}

function decodeAnswer(question: DecisionQuestion, raw: unknown): DecisionAnswer {
  const answer = record(raw);
  const confidence = probability(answer.confidence);
  if (question.type === 'boolean') {
    exactKeys(answer, ['type', 'noul', 'confidence']);
    if (answer.type !== 'noul') throw new Error('unexpected_answer_type');
    const yesProbability = probability(answer.noul);
    if (yesProbability < 0.01 || yesProbability > 0.99) throw new Error('invalid_noul_probability');
    requireClose(confidence, Math.max(yesProbability, 1 - yesProbability));
    return { id: question.id, type: question.type, probability: yesProbability, confidence };
  }
  if (answer.type !== question.type) throw new Error('unexpected_answer_type');
  if (question.type === 'choice') {
    exactKeys(answer, ['type', 'choice', 'confidence', 'probabilities']);
    const values = probabilities(answer.probabilities, question.options.map(option => option.id));
    const chosen = values.find(option => option.value === answer.choice);
    if (!chosen) throw new Error('unknown_choice');
    // Google resolves exact ties by UTF-8 byte order of the option IDs.
    const chosenBytes = Buffer.from(chosen.value);
    const outranked = values.some(option => option.probability > chosen.probability ||
      (option.probability === chosen.probability && Buffer.from(option.value).compare(chosenBytes) < 0));
    if (outranked) throw new Error('inconsistent_choice');
    requireClose(confidence, chosen.probability);
    return { id: question.id, type: question.type, choice: chosen.value, probabilities: values, confidence };
  }

  exactKeys(answer, ['type', 'score', 'confidence', 'legend', 'probabilities']);
  const indices = question.levels.map((_, index) => String(index));
  const legend = record(answer.legend);
  exactKeys(legend, indices);
  if (question.levels.some((label, i) => legend[i] !== label)) throw new Error('inconsistent_score_legend');
  const indexed = probabilities(answer.probabilities, indices);
  const score = answer.score;
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > question.levels.length - 1) {
    throw new Error('invalid_score');
  }
  requireClose(score, indexed.reduce((sum, item) => sum + Number(item.value) * item.probability, 0));
  requireClose(confidence, Math.max(...indexed.map(item => item.probability)));
  return {
    id: question.id, type: question.type, score, confidence, levels: question.levels,
    probabilities: indexed.map(item => ({ ...item, value: question.levels[Number(item.value)] })),
  };
}

export const googleAdapter: DecisionAdapter = {
  provider: 'google',
  encode(request) {
    return {
      model: request.model, input: request.input,
      questions: Object.fromEntries(request.questions.map(question => [question.id, encodeQuestion(question)])),
    };
  },
  decode(request, raw) {
    const body = record(raw);
    // The schema has no response model identifier. An unexpected shape needs review.
    if (Object.keys(body).some(key => !['answers', 'prompt_feedback', 'usage'].includes(key))) {
      throw new Error('unsupported_google_response');
    }
    const feedback = body.prompt_feedback === undefined ? undefined : record(body.prompt_feedback);
    if (feedback && (Object.keys(feedback).some(key => !['block_reason', 'block_reason_message'].includes(key)) ||
        (feedback.block_reason_message !== undefined && typeof feedback.block_reason_message !== 'string'))) {
      throw new Error('invalid_google_feedback');
    }
    if (feedback?.block_reason !== undefined) {
      if (typeof feedback.block_reason !== 'string' || !feedback.block_reason.trim()) {
        throw new Error('invalid_block_reason');
      }
      if (body.answers !== undefined) exactKeys(record(body.answers), []);
      return {
        responseModel: null, refused: true,
        answers: request.questions.map(question => ({ id: question.id, type: 'refusal', questionType: question.type })),
      };
    }
    return {
      responseModel: null, refused: false,
      answers: decodeAnswers(request.questions, body.answers, 'named', decodeAnswer),
    };
  },
};
