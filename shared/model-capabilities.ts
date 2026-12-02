/**
 * Explicit Gemini Developer API capabilities checked on 2026-12-01.
 * https://aistudio.google.com/docs/models
 * https://aistudio.google.com/docs/thinking?generate-content=true
 * https://aistudio.google.com/docs/long-decode?generate-content=true
 * Keep this registry exact: a similar model name does not declare compatibility.
 */
export type GeminiThinkingLevel = "low" | "medium" | "high" | "xhigh";

export interface GeminiModelCapability {
  readonly thinkingLevels: readonly GeminiThinkingLevel[];
  readonly defaultThinkingLevel: GeminiThinkingLevel;
  /** Single-hop direct, non-streaming REST limit, including thought tokens. */
  readonly maxOutputTokens: number;
  readonly contextWindow: number;
  readonly inputTokenLimit: number;
  /** Gemini 4 shares input, thinking and output within one context window. */
  readonly unifiedContext: boolean;
}

const threeLevels = Object.freeze(["low", "medium", "high"] as const);
const fourLevels = Object.freeze(["low", "medium", "high", "xhigh"] as const);
export const GEMINI_MODEL_CAPABILITIES: Readonly<Record<string, GeminiModelCapability>> = Object.freeze({
  "gemini-3.8-flash": Object.freeze({ thinkingLevels: threeLevels, defaultThinkingLevel: "medium", maxOutputTokens: 65_536, contextWindow: 1_048_576, inputTokenLimit: 1_048_576, unifiedContext: false }),
  "gemini-4-hydrogen": Object.freeze({ thinkingLevels: fourLevels, defaultThinkingLevel: "high", maxOutputTokens: 65_536, contextWindow: 1_048_576, inputTokenLimit: 1_048_576, unifiedContext: true }),
  "gemini-4-neon": Object.freeze({ thinkingLevels: fourLevels, defaultThinkingLevel: "high", maxOutputTokens: 65_536, contextWindow: 1_048_576, inputTokenLimit: 1_048_576, unifiedContext: true }),
  "gemini-4-carbon": Object.freeze({ thinkingLevels: threeLevels, defaultThinkingLevel: "medium", maxOutputTokens: 32_768, contextWindow: 1_048_576, inputTokenLimit: 1_048_576, unifiedContext: true }),
  "gemini-4-argon": Object.freeze({ thinkingLevels: threeLevels, defaultThinkingLevel: "medium", maxOutputTokens: 32_768, contextWindow: 1_048_576, inputTokenLimit: 1_048_576, unifiedContext: true }),
});

export function getGeminiModelCapability(model: string): GeminiModelCapability | undefined {
  return Object.hasOwn(GEMINI_MODEL_CAPABILITIES, model) ? GEMINI_MODEL_CAPABILITIES[model] : undefined;
}

/** Stable error messages are safe to surface; no user content or secrets. */
export function validateGeminiThinking(
  model: string,
  settings: { thinkingBudget?: number; thinkingLevel?: GeminiThinkingLevel },
): void {
  const { thinkingBudget: budget, thinkingLevel: level } = settings;
  if (budget !== undefined && level !== undefined)
    throw new Error("THINKING_CONFIGURATION_CONFLICT");
  const capability = getGeminiModelCapability(model);
  if (level !== undefined && (!capability || !capability.thinkingLevels.includes(level)))
    throw new Error("THINKING_LEVEL_UNSUPPORTED");
  if (budget === undefined) return;
  // The API may map a deprecated numeric budget to a nearby level. MAP rejects
  // that ambiguity, including zero: these models cannot promise thinking-off.
  if (capability || !Number.isSafeInteger(budget) || budget < 0)
    throw new Error("THINKING_BUDGET_UNSUPPORTED");
  // Preserve the existing numeric-budget compatibility policy for legacy models.
  if (/^gemini-2\.5-flash(?:-lite)?$/.test(model)) {
    const minimum = model.endsWith("-lite") ? 512 : 128;
    if (budget !== 0 && (budget < minimum || budget > 24576))
      throw new Error("THINKING_BUDGET_UNSUPPORTED");
  } else if (model === "gemini-2.5-pro") {
    if (budget < 128 || budget > 32768)
      throw new Error("THINKING_BUDGET_UNSUPPORTED");
  } else if (budget > 0 || /^gemini-3/.test(model)) {
    throw new Error("THINKING_BUDGET_UNSUPPORTED");
  }
}
