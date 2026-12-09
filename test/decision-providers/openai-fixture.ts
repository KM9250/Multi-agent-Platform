import type { DecisionRequest } from '../../server/decision-providers/contract.ts';

// Synthetic, labelled examples for the offline harness only. Values depend solely on the fixture index.
export function openaiMockResponse(request: DecisionRequest, variant: number) {
  const answers = request.questions.map(question => {
    const name = question.id;
    if (question.type === 'boolean') {
      return { name, type: 'predicate', probability: [0.94, 0.08, 0.23, 0.48][variant] };
    }
    if (question.type === 'choice') {
      const picked = variant % question.options.length;
      return {
        name, type: 'choice', choice: question.options[picked].id, confidence: 0.74,
        probabilities: question.options.map((option, i) => ({
          value: option.id, probability: i === picked ? 0.85 : 0.15 / (question.options.length - 1),
        })),
      };
    }
    const picked = variant % question.levels.length;
    return {
      name, type: 'score', score: picked, confidence: 0.93,
      probabilities: question.levels.map((label, i) => ({ label, value: i, probability: i === picked ? 1 : 0 })),
    };
  });
  return {
    model: request.model, answers,
    usage: { input_tokens: 42, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 42 },
  };
}
