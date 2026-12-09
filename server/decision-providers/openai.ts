import type { DecisionAdapter, DecisionAnswer, DecisionQuestion } from './contract.ts';
import { decodeAnswers, distribution, exactKeys, probability, record } from './validation.ts';

// Official REST contract and examples: https://github.com/openai/openai-openapi/blob/d7c0e715ec6c6a06f9eb8d20cc3d5a0949a7096a/openapi.yaml
function encodeQuestion(question: DecisionQuestion) {
  const base = { name: question.id, instructions: question.instructions };
  switch (question.type) {
    case 'boolean': return { ...base, type: 'predicate' };
    case 'choice': return { ...base, type: 'choice', choices: question.options.map(({ id, description }) => ({ value: id, description })) };
    case 'score': return { ...base, type: 'score', levels: question.levels.map(label => ({ label })) };
  }
}

function decodeAnswer(question: DecisionQuestion, raw: unknown): DecisionAnswer {
  const answer = record(raw);
  if (answer.name !== question.id) throw new Error('ANSWER_NAME_MISMATCH');
  const id = question.id;
  if (answer.type === 'refusal') {
    exactKeys(answer, ['type', 'name']);
    return { id, type: 'refusal', questionType: question.type };
  }
  if (question.type === 'boolean' && answer.type === 'predicate') {
    exactKeys(answer, ['type', 'name', 'probability']);
    return { id, type: 'boolean', probability: probability(answer.probability), confidence: null };
  }
  if (answer.type !== question.type || !Array.isArray(answer.probabilities)) throw new Error('INVALID_ANSWER_TYPE');
  const confidence = probability(answer.confidence);
  const entries = answer.probabilities.map(record);
  if (question.type === 'choice') {
    exactKeys(answer, ['type', 'name', 'choice', 'confidence', 'probabilities']);
    const expected = question.options.map(option => option.id);
    const probabilities = distribution(entries.map(entry => {
      exactKeys(entry, ['value', 'probability']);
      if (typeof entry.value !== 'string') throw new Error('INVALID_CHOICE');
      return { value: entry.value, probability: probability(entry.probability) };
    }), expected);
    if (typeof answer.choice !== 'string' || !expected.includes(answer.choice)) throw new Error('INVALID_CHOICE');
    const selected = probabilities.find(p => p.value === answer.choice)!;
    if (probabilities.some(p => p.probability > selected.probability)) throw new Error('INCONSISTENT_CHOICE');
    return { id, type: 'choice', choice: answer.choice, confidence, probabilities };
  }
  if (question.type === 'score') {
    exactKeys(answer, ['type', 'name', 'score', 'confidence', 'probabilities']);
    // The official .NET recorded tests bind each ordinal to its request label and check E[ordinal].
    // https://github.com/openai/openai-dotnet/blob/139c9216aa19c5b035e1e2b0d467a227991ac9ff/tests/Decisions/DecisionsTests.cs#L438
    const ordinals = new Map(question.levels.map((label, index) => [label, index]));
    const probabilities = entries.map(entry => {
      exactKeys(entry, ['value', 'label', 'probability']);
      if (typeof entry.label !== 'string' || typeof entry.value !== 'number' || ordinals.get(entry.label) !== entry.value) {
        throw new Error('INVALID_SCORE_LEVEL');
      }
      return { value: entry.label, ordinal: entry.value, probability: probability(entry.probability) };
    });
    distribution(probabilities, question.levels);
    const expectedScore = probabilities.reduce((total, p) => total + p.ordinal * p.probability, 0);
    const score = answer.score;
    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > question.levels.length - 1
        || Math.abs(score - expectedScore) > 0.01 + Number.EPSILON) {
      throw new Error('INVALID_SCORE');
    }
    return { id, type: 'score', score, confidence, levels: [...question.levels], probabilities };
  }
  throw new Error('INVALID_ANSWER_TYPE');
}

export const openaiAdapter: DecisionAdapter = {
  provider: 'openai',
  encode(request) {
    return { model: request.model, input: request.input, questions: request.questions.map(encodeQuestion) };
  },
  decode(request, body) {
    const data = record(body);
    // Accounting identifies missing usage independently, including for refused questions.
    exactKeys(data, Object.hasOwn(data, 'usage') ? ['answers', 'model', 'usage'] : ['answers', 'model']);
    if (data.model !== request.model) throw new Error('RESPONSE_MODEL_MISMATCH');
    const answers = decodeAnswers(request.questions, data.answers, 'ordered', decodeAnswer);
    return { responseModel: request.model, answers, refused: answers.some(answer => answer.type === 'refusal') };
  },
};
