import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmedDecisionCost, decisionPriceSnapshot, normalizeDecisionUsage, reserveDecisionCost } from '../../server/decision-providers/accounting.ts';
import type { DecisionProvider } from '../../server/decision-providers/contract.ts';

const standard = 'global-standard-short-text-uncached';
const openai = { input_tokens: 100, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 100 };
const google = { total_input_tokens: 100, total_output_tokens: 0, total_tokens: 100,
  input_tokens_by_modality: [{ modality: 'text', tokens: 100 }] };
const jev = { input_tokens: 120, output_tokens: 12 };

test('dated, endpoint-specific USD rate snapshots and conservative upper bounds for uncached standard text', () => {
  assert.equal(decisionPriceSnapshot.asOf, '2026-12-07');
  assert.equal(decisionPriceSnapshot.unit, 'USD micros per million tokens');
  for (const [provider, sku, tokens, micros] of [
    ['openai', 'openai-decisions/gpt-6-luna', 101, 11],
    ['google', 'gemini-decisions/gemini-decision-1', 101, 11],
    ['jev', 'typesafe-systemone/jev', 121, 6],
  ] as const) {
    const cost = reserveDecisionCost(provider, tokens, standard);
    assert.deepEqual(cost, { status: 'quoted', sku, priceDate: '2026-12-07', currency: 'USD', amountMicros: micros });
    assert.equal(decisionPriceSnapshot.rates[provider].output, 0);
    assert.equal(reserveDecisionCost(provider, tokens, 'unverified').status, 'unknown');
    assert.equal(reserveDecisionCost(provider, 1_000_000, standard).status, 'unknown');
  }
  for (const n of [0, -1, 2.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])
    assert.equal(reserveDecisionCost('jev', n, standard).status, 'unknown');
});

test('OpenAI Decisions includes read and write counts in the input total', () => {
  const uncached = normalizeDecisionUsage('openai', openai);
  assert.equal(uncached.status, 'complete');
  assert.equal(uncached.inputTokens, 100);
  assert.equal(uncached.outputTokens, 0);
  assert.equal(uncached.totalTokens, 100);
  assert.equal(uncached.unit, 'tokens');
  assert.deepEqual(confirmedDecisionCost(uncached, standard), reserveDecisionCost('openai', 100, standard));

  const cached = normalizeDecisionUsage('openai', { ...openai, input_tokens_details: { cached_tokens: 40, cache_write_tokens: 12 } });
  assert.equal(cached.inputTokens, 100);
  assert.equal(cached.cachedReadTokens, 40);
  assert.equal(cached.cacheWriteTokens, 12);
  assert.deepEqual(confirmedDecisionCost(cached, standard), { status: 'unknown', reason: 'UNPRICED_CATEGORY' });
});

test('Google Decisions keeps omitted cache/write buckets and prices the documented text-only usage example', () => {
  const usage = normalizeDecisionUsage('google', google);
  assert.equal(usage.status, 'complete');
  assert.equal(usage.cachedReadTokens, null);
  assert.equal(usage.cacheWriteTokens, null);
  assert.deepEqual(confirmedDecisionCost(usage, standard), reserveDecisionCost('google', 100, standard));
  const extra = normalizeDecisionUsage('google', { ...google, total_tokens: 101 });
  assert.equal(extra.totalTokens, 101);
  assert.equal(confirmedDecisionCost(extra, standard).status, 'unknown');
});

test('Jev reports positive output tokens and uses billable input only in the confirmed quote', () => {
  const usage = normalizeDecisionUsage('jev', jev);
  assert.equal(usage.outputTokens, 12);
  assert.equal(usage.inputTokens, 120);
  assert.equal(usage.cachedReadTokens, null);
  assert.equal(usage.cacheWriteTokens, null);
  assert.equal(usage.totalTokens, null);
  const cost = confirmedDecisionCost(usage, standard);
  assert.deepEqual(cost, { status: 'quoted', sku: 'typesafe-systemone/jev', priceDate: '2026-12-07', currency: 'USD', amountMicros: 6 });
  assert.equal(confirmedDecisionCost(usage, 'unverified').status, 'unknown');
  assert.equal(confirmedDecisionCost(normalizeDecisionUsage('jev', { ...jev, input_tokens: 1_000_000 }), standard).status, 'unknown');
  assert.equal(confirmedDecisionCost(normalizeDecisionUsage('jev', { ...jev, input_tokens: 0 }), standard).status, 'unknown');
});

test('incomplete or inconsistent usage cannot produce a confirmed quote', () => {
  const malformed: [DecisionProvider, unknown][] = [
    ['openai', undefined], ['openai', {}], ['openai', { ...openai, output_tokens_details: null }],
    ['openai', { ...openai, total_tokens: 42 }], ['openai', { ...openai, input_tokens: 2 ** 31, total_tokens: 2 ** 31 }],
    ['openai', { ...openai, input_tokens_details: { cached_tokens: 20, cache_write_tokens: 81 } }],
    ['openai', { ...openai, output_tokens_details: { reasoning_tokens: 2 } }],
    ['google', { total_input_tokens: 90 }], ['google', { ...google, total_cached_tokens: 1 }],
    ['google', { ...google, total_output_tokens: 1, total_tokens: 101 }],
    ['google', { ...google, initial_input_tokens: 101 }], ['google', { ...google, total_thought_tokens: 1 }],
    ['google', { ...google, total_tokens: 99 }], ['google', { ...google, total_thought_tokens: -1 }],
    ['google', { ...google, total_tool_use_tokens: 1 }], ['google', { ...google, cached_tokens_by_modality: 'broken' }],
    ['google', { ...google, input_tokens_by_modality: [{ modality: 'text', tokens: 90 }] }],
    ['jev', { input_tokens: null, output_tokens: 4 }], ['jev', { input_tokens: 120 }],
    ['jev', { ...jev, cache_write_tokens: 5 }],
  ];
  for (const bad of [-1, Infinity, NaN, 0.4, '120', Number.MAX_SAFE_INTEGER + 1]) {
    malformed.push(['openai', { ...openai, input_tokens: bad }], ['google', { ...google, total_cached_tokens: bad }],
      ['jev', { ...jev, output_tokens: bad }]);
  }
  for (const [provider, raw] of malformed) {
    const usage = normalizeDecisionUsage(provider, raw);
    assert.notEqual(usage.status, 'complete');
    assert.deepEqual(confirmedDecisionCost(usage, standard), { status: 'unknown', reason: 'UNVERIFIED_USAGE' });
  }
});
