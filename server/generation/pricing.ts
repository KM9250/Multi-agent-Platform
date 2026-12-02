import type { Pricing } from "./types.ts";
import type { ProviderUsage } from "./provider.ts";

/** Prices and amounts are integer micro-units of the configured currency. */
export function validateGenerationPricing(price: Pricing): void {
  if (!price || typeof price.version !== "string" || !price.version.length || price.version.length > 200 ||
      (price.currency !== undefined && !/^[A-Z]{3}$/.test(price.currency)) ||
      ![price.inputMicrosPerMillion, price.outputMicrosPerMillion,
        ...(price.cachedInputMicrosPerMillion === undefined ? [] : [price.cachedInputMicrosPerMillion])]
        .every(value => Number.isSafeInteger(value) && value >= 0) ||
      (price.cachedInputMicrosPerMillion !== undefined && price.cachedInputMicrosPerMillion > price.inputMicrosPerMillion))
    throw new Error("INVALID_PRICING");
  for (const value of [price.validFrom, price.validUntil])
    if (value !== undefined && (typeof value !== "string" || !/(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))))
      throw new Error("INVALID_PRICING");
  if (price.validFrom && price.validUntil && Date.parse(price.validFrom) >= Date.parse(price.validUntil))
    throw new Error("INVALID_PRICING");
}

function count(value: number): bigint {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("INVALID_USAGE");
  return BigInt(value);
}
function ceilMicros(value: bigint): number {
  const result = Number((value + 999_999n) / 1_000_000n);
  if (!Number.isSafeInteger(result)) throw new Error("COST_OVERFLOW");
  return result;
}

/** No cache discount is assumed before the response has established a cache hit. */
export function reserveGenerationCost(inputTokens: number, outputTokens: number, price: Pricing): number {
  return ceilMicros(count(inputTokens) * count(price.inputMicrosPerMillion) +
    count(outputTokens) * count(price.outputMicrosPerMillion));
}

export function confirmedGenerationCost(usage: ProviderUsage, price: Pricing): number | null {
  if (usage.completeness !== "COMPLETE" || usage.inputTokens === undefined || usage.outputTokens === undefined)
    return null;
  const input = count(usage.inputTokens), cached = count(usage.cachedInputTokens ?? 0);
  const output = count(usage.outputTokens), thoughts = count(usage.thoughtsTokens ?? 0);
  if (cached > input || (usage.totalTokens !== undefined && count(usage.totalTokens) !== input + output + thoughts))
    return null;
  return ceilMicros((input - cached) * count(price.inputMicrosPerMillion) +
    cached * count(price.cachedInputMicrosPerMillion ?? price.inputMicrosPerMillion) +
    (output + thoughts) * count(price.outputMicrosPerMillion));
}
