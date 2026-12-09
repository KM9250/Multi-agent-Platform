import type { DecisionProvider } from './contract.ts';

// Offline global standard text prices supplied with #54, dated 2026-12-07.
// Rates are USD micros per million tokens. null leaves a category unpriced.
const decisionPrices = {
  openai: {
    sku: 'openai-decisions/gpt-6-luna', input: 100_000, cachedRead: null, cacheWrite: null, output: 0,
    source: 'https://developers.openai.com/api/docs/guides/decisions',
    cacheSource: 'https://developers.openai.com/api/docs/guides/prompt-caching',
  },
  google: {
    sku: 'gemini-decisions/gemini-decision-1', input: 100_000, cachedRead: null, cacheWrite: null, output: 0,
    source: 'https://ai.google.dev/gemini-api/docs/pricing',
  },
  jev: {
    sku: 'typesafe-systemone/jev', input: 42_000, cachedRead: null, cacheWrite: null, output: 0,
    source: 'https://typesafe.ai/pricing',
  },
} as const;

export const decisionPriceSnapshot = {
  asOf: '2026-12-07', currency: 'USD', unit: 'USD micros per million tokens', rates: decisionPrices,
  // Local short-text quote policy, separate from provider token/context limits.
  maxQuotedInputTokens: 65_536,
} as const;

export interface DecisionUsage {
  provider: DecisionProvider;
  unit: 'tokens';
  status: 'complete' | 'unavailable' | 'invalid';
  reason: 'MISSING_USAGE' | 'MISSING_COUNT' | 'INVALID_COUNT' | 'INCONSISTENT_USAGE' | 'UNSUPPORTED_USAGE' | 'UNVERIFIED_MODEL' | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  reasoningTokens: number | null;
}

type WireObject = Record<string, unknown>;

function object(value: unknown): value is WireObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function onlyKeys(value: WireObject, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}

function fail(usage: DecisionUsage, status: 'invalid' | 'unavailable', reason: NonNullable<DecisionUsage['reason']>): DecisionUsage {
  return { ...usage, status, reason };
}

// Each optional Gemini modality breakdown, when present, must describe the text
// count used by this harness. Other modalities or billing categories need a new contract.
function textBreakdown(raw: unknown, total: number | null): boolean {
  if (raw === undefined) return true;
  if (!Array.isArray(raw)) return false;
  if (raw.length === 0) return total === null || total === 0;
  return raw.length === 1 && object(raw[0]) && raw[0].modality === 'text' &&
    total !== null && count(raw[0].tokens) === total;
}

export function normalizeDecisionUsage(provider: DecisionProvider, raw: unknown): DecisionUsage {
  const usage: DecisionUsage = {
    provider, unit: 'tokens', status: 'complete', reason: null,
    inputTokens: null, outputTokens: null, cachedReadTokens: null, cacheWriteTokens: null,
    totalTokens: null, reasoningTokens: null,
  };
  if (raw == null) return fail(usage, 'unavailable', 'MISSING_USAGE');
  if (!object(raw)) return fail(usage, 'invalid', 'INVALID_COUNT');

  // Jev's schema defines input_tokens as billable input. Neither cache bucket
  // appears on its wire, and a missing reported count can be null in the SDK.
  if (provider === 'jev') {
    usage.inputTokens = count(raw.input_tokens);
    usage.outputTokens = count(raw.output_tokens);
    if (!onlyKeys(raw, ['input_tokens', 'output_tokens'])) return fail(usage, 'unavailable', 'UNSUPPORTED_USAGE');
    if ([raw.input_tokens, raw.output_tokens].some(v => v != null && count(v) === null))
      return fail(usage, 'invalid', 'INVALID_COUNT');
    if (usage.inputTokens === null || usage.outputTokens === null) return fail(usage, 'unavailable', 'MISSING_COUNT');
    return usage;
  }

  if (provider === 'openai') {
    const input = raw.input_tokens_details;
    const output = raw.output_tokens_details;
    usage.inputTokens = count(raw.input_tokens);
    usage.outputTokens = count(raw.output_tokens);
    usage.totalTokens = count(raw.total_tokens);
    if (object(input)) {
      usage.cachedReadTokens = count(input.cached_tokens);
      usage.cacheWriteTokens = count(input.cache_write_tokens);
    }
    if (object(output)) usage.reasoningTokens = count(output.reasoning_tokens);
    if (!onlyKeys(raw, ['input_tokens', 'output_tokens', 'total_tokens', 'input_tokens_details', 'output_tokens_details']) ||
        (object(input) && !onlyKeys(input, ['cached_tokens', 'cache_write_tokens'])) ||
        (object(output) && !onlyKeys(output, ['reasoning_tokens']))) return fail(usage, 'unavailable', 'UNSUPPORTED_USAGE');
    const fields = [raw.input_tokens, raw.output_tokens, raw.total_tokens];
    if (object(input)) fields.push(input.cached_tokens, input.cache_write_tokens);
    if (object(output)) fields.push(output.reasoning_tokens);
    if ((input !== undefined && !object(input)) || (output !== undefined && !object(output)) ||
        fields.some(v => v !== undefined && (count(v) === null || Number(v) > 2_147_483_647))) return fail(usage, 'invalid', 'INVALID_COUNT');
    if (usage.inputTokens === null || usage.outputTokens === null || usage.totalTokens === null ||
        usage.cachedReadTokens === null || usage.cacheWriteTokens === null || usage.reasoningTokens === null)
      return fail(usage, 'unavailable', 'MISSING_COUNT');
    if (usage.totalTokens !== usage.inputTokens + usage.outputTokens ||
        usage.cachedReadTokens + usage.cacheWriteTokens > usage.inputTokens || usage.reasoningTokens > usage.outputTokens)
      return fail(usage, 'invalid', 'INCONSISTENT_USAGE');
    return usage;
  }

  // Gemini Decisions uses interactions.Usage (snake_case). total_tokens may
  // include internal tokens. Keep absent cache counts null. The Decision 1
  // cookbook specifies no context caching and zero recorded output tokens.
  usage.inputTokens = count(raw.total_input_tokens);
  usage.outputTokens = count(raw.total_output_tokens);
  usage.totalTokens = count(raw.total_tokens);
  usage.cachedReadTokens = count(raw.total_cached_tokens);
  usage.reasoningTokens = count(raw.total_thought_tokens);
  const counts = ['total_input_tokens', 'total_output_tokens', 'total_tokens', 'total_cached_tokens',
    'total_thought_tokens', 'total_tool_use_tokens', 'initial_input_tokens'];
  if (!onlyKeys(raw, [...counts, 'input_tokens_by_modality', 'output_tokens_by_modality', 'cached_tokens_by_modality']))
    return fail(usage, 'unavailable', 'UNSUPPORTED_USAGE');
  if (counts.some(k => raw[k] !== undefined && count(raw[k]) === null)) return fail(usage, 'invalid', 'INVALID_COUNT');
  if (usage.inputTokens === null || usage.outputTokens === null || usage.totalTokens === null)
    return fail(usage, 'unavailable', 'MISSING_COUNT');
  if (usage.outputTokens !== 0 || (usage.cachedReadTokens !== null && usage.cachedReadTokens !== 0) ||
      usage.inputTokens + usage.outputTokens > usage.totalTokens ||
      (usage.reasoningTokens ?? 0) > usage.totalTokens - usage.inputTokens - usage.outputTokens ||
      (count(raw.initial_input_tokens) ?? 0) > usage.inputTokens ||
      !textBreakdown(raw.input_tokens_by_modality, usage.inputTokens) ||
      !textBreakdown(raw.output_tokens_by_modality, usage.outputTokens) ||
      !textBreakdown(raw.cached_tokens_by_modality, usage.cachedReadTokens))
    return fail(usage, 'invalid', 'INCONSISTENT_USAGE');
  if ((count(raw.total_tool_use_tokens) ?? 0) > 0) return fail(usage, 'unavailable', 'UNSUPPORTED_USAGE');
  return usage;
}

// Callers must establish the scope independently. In production unknown regional,
// long-context, cache and other billing terms require another price snapshot.
export type DecisionPriceScope = 'global-standard-short-text-uncached' | 'unverified';

export type DecisionCost =
  | { status: 'quoted'; sku: string; priceDate: '2026-12-07'; currency: 'USD'; amountMicros: number }
  | { status: 'unknown'; reason: 'UNVERIFIED_PRICE_SCOPE' | 'UNVERIFIED_USAGE' | 'UNPRICED_CATEGORY' | 'INVALID_BOUND' };

function quote(provider: DecisionProvider, tokens: number): DecisionCost {
  if (tokens > decisionPriceSnapshot.maxQuotedInputTokens) return { status: 'unknown', reason: 'UNVERIFIED_PRICE_SCOPE' };
  const price = decisionPrices[provider];
  // The bounded integer product is exact. Round once, up to a microdollar.
  const amountMicros = Math.ceil(tokens * price.input / 1_000_000);
  return { status: 'quoted', sku: price.sku, priceDate: decisionPriceSnapshot.asOf,
    currency: decisionPriceSnapshot.currency, amountMicros };
}

/** The caller supplies a bound on the whole billable input, including all questions. */
export function reserveDecisionCost(provider: DecisionProvider, maxInputTokens: number, scope: DecisionPriceScope): DecisionCost {
  if (scope !== 'global-standard-short-text-uncached') return { status: 'unknown', reason: 'UNVERIFIED_PRICE_SCOPE' };
  if (count(maxInputTokens) === null || maxInputTokens === 0) return { status: 'unknown', reason: 'INVALID_BOUND' };
  return quote(provider, maxInputTokens);
}

export function confirmedDecisionCost(usage: DecisionUsage, scope: DecisionPriceScope): DecisionCost {
  if (scope !== 'global-standard-short-text-uncached') return { status: 'unknown', reason: 'UNVERIFIED_PRICE_SCOPE' };
  const input = count(usage.inputTokens), output = count(usage.outputTokens);
  if (usage.status !== 'complete' || input === null || input === 0 || output === null) return { status: 'unknown', reason: 'UNVERIFIED_USAGE' };
  if ((usage.provider === 'openai' && (usage.cachedReadTokens !== 0 || usage.cacheWriteTokens !== 0)) ||
      (usage.provider === 'google' && ((usage.cachedReadTokens !== null && usage.cachedReadTokens !== 0) || (usage.reasoningTokens ?? 0) > 0 ||
        usage.totalTokens !== input + output)))
    return { status: 'unknown', reason: 'UNPRICED_CATEGORY' };
  return quote(usage.provider, input);
}
