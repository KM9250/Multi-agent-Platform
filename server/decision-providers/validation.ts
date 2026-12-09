import type { AnswerIssue, DecisionAnswer, DecisionQuestion, DecisionRequest, Probability } from './contract.ts';

export function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('EXPECTED_OBJECT');
  return value as Record<string, unknown>;
}

export function exactKeys(obj: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(obj).length !== keys.length || keys.some(key => !Object.hasOwn(obj, key))) {
    throw new Error('UNEXPECTED_OR_MISSING_KEY');
  }
}

export function probability(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error('INVALID_PROBABILITY');
  }
  return value;
}

export function distribution(items: Probability[], expected: readonly string[]): Probability[] {
  const remaining = new Set(expected);
  let sum = 0;
  for (const item of items) {
    if (!remaining.delete(item.value)) throw new Error('INVALID_DISTRIBUTION_LABEL');
    sum += probability(item.probability);
  }
  if (remaining.size || Math.abs(sum - 1) > 0.0001) throw new Error('INCOMPLETE_DISTRIBUTION');
  return items;
}

function text(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength && !!value.trim();
}

function checkList(value: unknown, min: number, max: number): asserts value is unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max ||
      Array.from(value).includes(undefined)) throw new Error('INVALID_LIST');
}

function addLabel(seen: Set<string>, id: unknown, maxLength: number): void {
  if (!text(id, maxLength) || id !== id.trim() || id in Object.prototype || /\p{Cc}/u.test(id) ||
      seen.has(id)) throw new Error('INVALID_LABEL');
  seen.add(id);
}

/** Small text-only subset shared by the three offline adapters. */
export function validateRequest(request: DecisionRequest): void {
  exactKeys(record(request), ['provider', 'model', 'input', 'questions']);
  if (!text(request.input, 16_384)) throw new Error('INVALID_INPUT');
  checkList(request.questions, 1, 16);
  const names = new Set<string>();
  for (const question of request.questions) {
    const q = record(question);
    addLabel(names, q.id, 64);
    if (typeof q.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(q.id)) throw new Error('INVALID_QUESTION_ID');
    if (!text(q.instructions, 1024)) throw new Error('INVALID_INSTRUCTIONS');
    const keys = ['id', 'instructions', 'type'];
    const labels = new Set<string>();
    switch (q.type) {
      case 'boolean':
        break;
      case 'choice':
        keys.push('options');
        checkList(q.options, 2, 16);
        for (const option of q.options) {
          const candidate = record(option);
          exactKeys(candidate, ['id', 'description']);
          addLabel(labels, candidate.id, 128);
          if (!text(candidate.description, 512)) throw new Error('INVALID_DESCRIPTION');
        }
        break;
      case 'score':
        keys.push('levels');
        checkList(q.levels, 2, 10);
        for (const level of q.levels) addLabel(labels, level, 256);
        break;
      default:
        throw new Error('UNSUPPORTED_QUESTION_TYPE');
    }
    exactKeys(q, keys);
  }
}

export class AnswerSetError extends Error {
  constructor(readonly issues: AnswerIssue[]) {
    super('INVALID_ANSWER_SET');
  }
}

/** Bind each answer to a requested question. Withhold the entire set on any error. */
export function decodeAnswers(
  questions: readonly DecisionQuestion[], raw: unknown, format: 'ordered' | 'named',
  decode: (question: DecisionQuestion, answer: unknown) => DecisionAnswer,
): DecisionAnswer[] {
  const ordered = format === 'ordered';
  if (raw != null && (ordered ? !Array.isArray(raw) : typeof raw !== 'object' || Array.isArray(raw))) {
    throw new Error('INVALID_ANSWER_ENVELOPE');
  }
  const byName = new Map<string, unknown>();
  const list: unknown[] = ordered ? (raw ?? []) as unknown[] : [];
  if (ordered) {
    for (const item of list) {
      const name = record(item).name;
      if (typeof name === 'string') byName.set(name, item);
    }
  } else {
    for (const [name, answer] of Object.entries(raw ?? {})) byName.set(name, answer);
  }
  const issues: AnswerIssue[] = [];
  const answers: DecisionAnswer[] = [];
  for (const [index, question] of questions.entries()) {
    const { id, type } = question;
    if (!byName.has(id)) {
      issues.push({ id, type, reason: 'MISSING_ANSWER' });
      continue;
    }
    try {
      answers.push(decode(question, ordered ? list[index] : byName.get(id)));
    } catch {
      issues.push({ id, type, reason: 'INVALID_ANSWER' });
    }
  }
  const count = ordered ? list.length : byName.size;
  if (issues.length || count !== questions.length) throw new AnswerSetError(issues);
  return answers;
}
