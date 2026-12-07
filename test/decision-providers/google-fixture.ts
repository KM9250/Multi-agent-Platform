import type { DecisionQuestion, DecisionRequest } from '../../server/decision-providers/contract.ts';

// Deterministic synthetic answers in the Google wire format. Variants express
// no ordering between cases and no accuracy relative to the case text.
function mockAnswer(question: DecisionQuestion, variant: number) {
  if (question.type === 'boolean') {
    const noul = [0.9, 0.1, 0.2, 0.48][variant];
    return { type: 'noul', noul, confidence: Math.max(noul, 1 - noul) };
  }
  const keys = question.type === 'choice' ? question.options.map(x => x.id) : question.levels.map((_, i) => String(i));
  const winner = variant % keys.length;
  const confidence = 0.8;
  const probabilities = Object.fromEntries(keys.map((key, i) => [
    key, i === winner ? confidence : (1 - confidence) / (keys.length - 1),
  ]));
  if (question.type === 'choice') return { type: question.type, choice: keys[winner], confidence, probabilities };
  return {
    type: question.type, legend: Object.fromEntries(question.levels.map((label, i) => [String(i), label])),
    score: keys.reduce((sum, key, i) => sum + i * probabilities[key], 0),
    confidence, probabilities,
  };
}

export function googleMockResponse(request: DecisionRequest, variant: number) {
  return {
    answers: Object.fromEntries(request.questions.map(question => [question.id, mockAnswer(question, variant)])),
    usage: {
      total_input_tokens: 100, total_cached_tokens: 0, total_output_tokens: 0, total_tokens: 100,
      input_tokens_by_modality: [{ modality: 'text', tokens: 100 }],
    },
  };
}
