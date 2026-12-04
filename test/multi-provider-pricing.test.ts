import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { boundTextInputTokens } from "../server/generation/input-bound.ts";
import { confirmedGenerationCost, reserveGenerationCost, validateMultiProviderPricing } from "../server/generation/pricing.ts";
import type { ProviderUsage } from "../server/generation/provider.ts";

const prices = JSON.parse(readFileSync(new URL("../docs/multi-provider-pricing-2026-12-04.json", import.meta.url), "utf8"));
const complete: ProviderUsage = {
  completeness: "COMPLETE", semantics: "test", inputTokens: 10_000, outputTokens: 500,
  cachedInputTokens: 2_000, cacheCreationInputTokens: 3_000, totalTokens: 10_500,
};

test("OpenAI ordinary input, reads, 30-minute writes and reasoning-inclusive output are disjoint", () => {
  const luna = prices["gpt-6-luna"], terra = prices["gpt-6.1-terra"];
  assert.equal(confirmedGenerationCost(complete, luna), 500 + 20 + 375 + 250);
  assert.equal(confirmedGenerationCost(complete, terra), 5_000 + 100 + 3_750 + 2_500);
  assert.equal(reserveGenerationCost(10_000, 500, terra), 12_500 + 2_500);
});

test("Haiku's total input includes ordinary input, reads and both write durations exactly once", () => {
  const haiku = prices["claude-haiku-5-5"];
  const usage = { ...complete, cacheCreation1hInputTokens: 1_000 };
  assert.equal(confirmedGenerationCost(usage, haiku), 500 + 20 + 250 + 200 + 250);
  assert.equal(reserveGenerationCost(10_000, 500, haiku), 2_000 + 250);
  for (const invalid of [
    { ...usage, cacheCreation1hInputTokens: 3_001 },
    { ...usage, cachedInputTokens: 7_001 },
    { ...usage, completeness: "PARTIAL" as const },
  ]) assert.equal(confirmedGenerationCost(invalid, haiku), null);
  assert.equal(confirmedGenerationCost(usage, { ...haiku, extendedCacheWriteMicrosPerMillion: undefined }), null);
  assert.throws(() => validateMultiProviderPricing("anthropic", "claude-haiku-5-5",
    { ...haiku, cacheWriteMicrosPerMillion: 0 }), /MODEL_PRICING_REQUIRED/);
});

test("short-tier admission accounts for bytes, message framing and media", () => {
  const plain = (text: string) => [{ role: "user" as const, parts: [{ text }] }];
  const overhead = boundTextInputTokens("", plain(""));
  assert.ok(overhead > 0);
  assert.equal(boundTextInputTokens("", plain("日".repeat(3))), overhead + 9);
  assert.ok(boundTextInputTokens("", plain("x".repeat(100_001))) > 16_384);
  assert.ok(boundTextInputTokens("", plain("x".repeat(272_001))) > 16_384);
  assert.throws(() => boundTextInputTokens("", [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "AA==" } }] }]), { code: "TEXT_INPUT_REQUIRED" });
});
