import type { DecisionAdapter, DecisionAnswer, DecisionQuestion } from './contract.ts';
import { decodeAnswers, distribution, exactKeys, probability, record } from './validation.ts';

// TypeSafe SDK v0.7.0 (types.ts) and the OpenAPI-generated Python SDK v0.7.6
// (_schemas/models.py) define the named /v1/systemone request and response.
function encodeQuestion(question: DecisionQuestion) {
  const { instructions } = question;
  switch (question.type) {
    case 'boolean':
      return { type: 'noul', instructions };
    case 'choice':
      return {
        type: 'choice', instructions,
        criteria: Object.fromEntries(question.options.map(option => [option.id, option.description])),
      };
    case 'score':
      return { type: 'score', instructions, criteria: question.levels };
  }
}

function decodeProbabilities(raw: unknown, keys: readonly string[]) {
  const byKey = record(raw);
  exactKeys(byKey, keys);
  return distribution(keys.map(value => ({ value, probability: probability(byKey[value]) })), keys);
}

function decodeAnswer(question: DecisionQuestion, body: unknown): DecisionAnswer {
  const answer = record(body);
  const { id, type } = question;
  if (type === 'boolean') {
    exactKeys(answer, ['type', 'noul']);
    if (answer.type !== 'noul') throw new Error('answer_type_mismatch');
    return { id, type, probability: probability(answer.noul), confidence: null };
  }

  if (answer.type !== type) throw new Error('answer_type_mismatch');
  const confidence = probability(answer.confidence);
  if (question.type === 'choice') {
    exactKeys(answer, ['type', 'choice', 'confidence', 'probabilities']);
    const probabilities = decodeProbabilities(answer.probabilities, question.options.map(option => option.id));
    const selected = probabilities.find(entry => entry.value === answer.choice);
    if (!selected || probabilities.some(entry => entry.probability > selected.probability)) {
      throw new Error('invalid_selected_choice');
    }
    return { id, type: 'choice', choice: selected.value, probabilities, confidence };
  }

  exactKeys(answer, ['type', 'score', 'confidence', 'legend', 'probabilities']);
  const levels = question.levels;
  const keys = levels.map((_, index) => String(index));
  const legend = record(answer.legend);
  exactKeys(legend, keys);
  if (!keys.every((key, index) => legend[key] === levels[index])) throw new Error('score_legend_mismatch');
  const rawProbabilities = decodeProbabilities(answer.probabilities, keys);
  const expected = rawProbabilities.reduce((sum, entry) => sum + Number(entry.value) * entry.probability, 0);
  const score = answer.score;
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > levels.length - 1
      || Math.abs(expected - score) > 0.0001 * levels.length) {
    throw new Error('invalid_expected_score');
  }
  const probabilities = rawProbabilities.map(entry => ({ ...entry, value: levels[Number(entry.value)] }));
  return { id, type: 'score', score, levels, probabilities, confidence };
}

export const jevAdapter: DecisionAdapter = {
  provider: 'jev',
  encode(request) {
    return {
      model: request.model,
      state: request.input,
      questions: Object.fromEntries(request.questions.map(question => [question.id, encodeQuestion(question)])),
    };
  },
  decode(request, body) {
    const response = record(body);
    exactKeys(response, Object.hasOwn(response, 'usage') ? ['answers', 'model', 'usage'] : ['answers', 'model']);
    if (response.model !== request.model) throw new Error('response_model_mismatch');
    return {
      responseModel: request.model,
      answers: decodeAnswers(request.questions, response.answers, 'named', decodeAnswer),
      refused: false,
    };
  },
};
