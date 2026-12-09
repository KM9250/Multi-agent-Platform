import type { DecisionQuestion, DecisionRequest } from '../../server/decision-providers/contract.ts';

function fixtureAnswer(question: DecisionQuestion, variant: number) {
  if (question.type === 'boolean') return { type: 'noul', noul: [0.94, 0.08, 0.25, 0.5][variant] };
  if (question.type === 'choice') {
    const choices = question.options.map(option => option.id);
    const choice = choices[variant % choices.length];
    return {
      type: 'choice', choice, confidence: 0.87,
      probabilities: Object.fromEntries(choices.map(id => [id, id === choice ? 0.8 : 0.2 / (choices.length - 1)])),
    };
  }

  const weights = question.levels.map((_, index) => index === variant % question.levels.length ? 0.8 : 0.2 / (question.levels.length - 1));
  return {
    type: 'score', score: weights.reduce((sum, p, index) => sum + p * index, 0), confidence: 0.73,
    legend: Object.fromEntries(question.levels.entries()), probabilities: Object.fromEntries(weights.entries()),
  };
}

/** Four local wire fixtures. mock-jev is a fixture ID, with no claim of provider availability. */
export function jevMockResponse(request: DecisionRequest, variant: number) {
  return {
    model: 'mock-jev', usage: { input_tokens: 120, output_tokens: 12 },
    answers: Object.fromEntries(request.questions.map(question => [question.id, fixtureAnswer(question, variant)])),
  };
}
