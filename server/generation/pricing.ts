import type { Pricing } from "./types.ts";
import type { ProviderUsage } from "./provider.ts";

/** Prices and amounts are integer micro-units of the configured currency. */
export function validateGenerationPricing(price: Pricing): void {
  if (!price || typeof price.version !== "string" || !price.version.length || price.version.length > 200 ||
      (price.currency !== undefined && !/^[A-Z]{3}$/.test(price.currency)) ||
      ![price.inputMicrosPerMillion, price.outputMicrosPerMillion,
        ...[price.cachedInputMicrosPerMillion, price.cacheWriteMicrosPerMillion, price.extendedCacheWriteMicrosPerMillion].filter(value => value !== undefined)]
        .every(value => Number.isSafeInteger(value) && value >= 0) ||
      (price.cachedInputMicrosPerMillion !== undefined && price.cachedInputMicrosPerMillion > price.inputMicrosPerMillion))
    throw new Error("INVALID_PRICING");
  for (const value of [price.validFrom, price.validUntil])
    if (value !== undefined && (typeof value !== "string" || !/(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))))
      throw new Error("INVALID_PRICING");
  if (price.validFrom && price.validUntil && Date.parse(price.validFrom) >= Date.parse(price.validUntil))
    throw new Error("INVALID_PRICING");
}

/** The standard text-only rate card used by explicit multi-provider hosts. */
export function validateMultiProviderPricing(provider: string, model: string, price: Pricing): void {
  validateGenerationPricing(price);
  if (!price.currency || !price.cachedInputMicrosPerMillion ||
      price.inputMicrosPerMillion <= 0 || price.outputMicrosPerMillion <= 0)
    throw new Error("MODEL_PRICING_REQUIRED");
  if (provider === "google" && (model === "gemini-4-hydrogen" || model === "gemini-3.1-flash-lite")) return;
  if (provider === "openai" && (model === "gpt-6-luna" || model === "gpt-6.1-terra") &&
      price.cacheWriteMicrosPerMillion >= price.inputMicrosPerMillion) return;
  if (provider === "anthropic" && model === "claude-haiku-5-5" &&
      price.cacheWriteMicrosPerMillion >= price.inputMicrosPerMillion &&
      price.extendedCacheWriteMicrosPerMillion >= price.cacheWriteMicrosPerMillion) return;
  throw new Error("MODEL_PRICING_REQUIRED");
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

/** Any input token may incur the highest supported retention/write rate. */
export function reserveGenerationCost(inputTokens: number, outputTokens: number, price: Pricing): number {
  const inputRate = Math.max(price.inputMicrosPerMillion, price.cacheWriteMicrosPerMillion ?? 0,
    price.extendedCacheWriteMicrosPerMillion ?? 0);
  return ceilMicros(count(inputTokens) * count(inputRate) +
    count(outputTokens) * count(price.outputMicrosPerMillion));
}

export function confirmedGenerationCost(usage: ProviderUsage, price: Pricing): number | null {
  if (usage.completeness !== "COMPLETE" || usage.inputTokens === undefined || usage.outputTokens === undefined)
    return null;
  const input = count(usage.inputTokens), cached = count(usage.cachedInputTokens ?? 0);
  const output = count(usage.outputTokens), thoughts = count(usage.thoughtsTokens ?? 0);
  const writes = count(usage.cacheCreationInputTokens ?? 0);
  const extended = count(usage.cacheCreation1hInputTokens ?? 0);
  if (cached + writes > input || extended > writes ||
      (writes > extended && price.cacheWriteMicrosPerMillion === undefined) ||
      (extended > 0n && price.extendedCacheWriteMicrosPerMillion === undefined) ||
      (usage.totalTokens !== undefined && count(usage.totalTokens) !== input + output + thoughts))
    return null;
  return ceilMicros((input - cached - writes) * count(price.inputMicrosPerMillion) +
    (writes - extended) * count(price.cacheWriteMicrosPerMillion ?? 0) +
    extended * count(price.extendedCacheWriteMicrosPerMillion ?? 0) +
    cached * count(price.cachedInputMicrosPerMillion ?? price.inputMicrosPerMillion) +
    (output + thoughts) * count(price.outputMicrosPerMillion));
}
