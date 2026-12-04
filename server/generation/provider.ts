import {
  getGeminiModelCapability,
  validateGeminiThinking,
  type GeminiThinkingLevel,
  type ModelEffort,
} from "../../shared/model-capabilities";

/** Server-only provider port. No SDK, scheduler or transparent HTTP retries. */
export interface ProviderRequest extends ProviderGenerationSettings {
  model: string;
  purpose: "decision" | "subagent" | "answer" | "memory" | "summary";
  systemInstruction: string;
  contents: Array<{
    role: "user" | "model";
    parts: Array<
      { text: string } | { inlineData: { mimeType: string; data: string } }
    >;
  }>;
  signal: AbortSignal;
  structured: boolean;
}
export interface ProviderUsage {
  inputTokens?: number;
  outputTokens?: number;
  thoughtsTokens?: number;
  cachedInputTokens?: number;
  /** Cache writes, disjoint from cache reads; both are subsets of normalized inputTokens. */
  cacheCreationInputTokens?: number;
  /** One-hour Anthropic writes are a subset of all cache writes. */
  cacheCreation1hInputTokens?: number;
  /** OpenAI reasoning tokens are already included in outputTokens. Informational only. */
  includedReasoningTokens?: number;
  totalTokens?: number;
  completeness: "COMPLETE" | "PARTIAL" | "UNKNOWN";
  semantics: string;
}
export interface ProviderResult {
  text: string;
  finish: "STOP" | "SAFETY" | "INCOMPLETE" | "REJECTED";
  usage: ProviderUsage;
  requestedModel?: string;
  modelVersion?: string;
  responseId?: string;
  providerFinishReason?: string;
}
export interface ProviderGenerationSettings {
  effort?: ModelEffort;
  thinkingBudget?: number;
  thinkingLevel?: GeminiThinkingLevel;
  maxOutputTokens: number;
}
export interface ProviderAdapter {
  readonly name: string;
  readonly available?: boolean;
  supports(model: string): boolean;
  validateRequest?(request: Omit<ProviderRequest, "signal">): void;
  validateThinkingBudget?(model: string, budget: number | undefined): void;
  validateGenerationSettings?(model: string, settings: ProviderGenerationSettings): void;
  generate(request: ProviderRequest): Promise<ProviderResult>;
}
export class ProviderError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
/** Bound the streamed bytes before parsing JSON, even without a trustworthy Content-Length. */
export async function readProviderJson(response: Response): Promise<any> {
  const reader = response.body?.getReader();
  if (!reader) throw new ProviderError("PROVIDER_OUTCOME_UNKNOWN");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1_048_576) {
        await reader.cancel();
        throw new ProviderError("PROVIDER_RESPONSE_TOO_LARGE");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError("PROVIDER_OUTCOME_UNKNOWN");
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ProviderError("PROVIDER_INVALID_RESPONSE");
  }
}
function count(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) >= 0
    ? Number(value)
    : undefined;
}
function safeMetadata(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}
function validateThinking(model: string, settings: Pick<ProviderGenerationSettings, "thinkingBudget" | "thinkingLevel">): void {
  try {
    validateGeminiThinking(model, settings);
  } catch (error) {
    // Shared validation emits only stable codes, never request data.
    throw new ProviderError((error as Error).message);
  }
}
export class GeminiProvider implements ProviderAdapter {
  readonly name = "google";
  private readonly models: Set<string>;
  private readonly fetcher: typeof fetch;
  constructor(
    private readonly options: {
      apiKey: string;
      allowedModels: string[];
      fetch?: typeof fetch;
    },
  ) {
    if (
      !options.apiKey ||
      !options.allowedModels.length ||
      options.allowedModels.some(
        (m) => !/^gemini-[a-zA-Z0-9._-]{1,100}$/.test(m) || /^gemini-decision-/.test(m),
      )
    )
      throw new ProviderError("PROVIDER_CONFIGURATION");
    this.models = new Set(options.allowedModels);
    this.fetcher = options.fetch ?? fetch;
  }
  supports(model: string): boolean {
    return this.models.has(model);
  }
  validateThinkingBudget(model: string, budget: number | undefined) {
    validateThinking(model, { thinkingBudget: budget });
  }
  validateGenerationSettings(model: string, settings: ProviderGenerationSettings): void {
    if (settings.effort !== undefined) throw new ProviderError("EFFORT_UNSUPPORTED");
    validateThinking(model, settings);
    const capability = getGeminiModelCapability(model);
    if (capability && (!Number.isSafeInteger(settings.maxOutputTokens) ||
        settings.maxOutputTokens <= 0 || settings.maxOutputTokens > capability.maxOutputTokens))
      throw new ProviderError("MODEL_OUTPUT_LIMIT");
  }
  async generate(request: ProviderRequest): Promise<ProviderResult> {
    if (!this.supports(request.model))
      throw new ProviderError("MODEL_NOT_ALLOWED");
    this.validateGenerationSettings(request.model, request);
    const capability = getGeminiModelCapability(request.model);
    if (capability) {
      // Since Gemini 3.6, a final non-empty model turn is an unsupported prefill.
      const lastTurn = [...request.contents].reverse().find((turn) => turn.parts.some((part) =>
        "text" in part ? part.text.length > 0 : !!part.inlineData.data));
      if (!lastTurn || lastTurn.role !== "user")
        throw new ProviderError("MODEL_TURN_UNSUPPORTED");
    }
    // The key is only in a header; no URL, logs, error messages or browser DTOs.
    const response = await this.fetcher(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(request.model)}:generateContent`,
      {
        method: "POST",
        redirect: "error",
        signal: request.signal,
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": this.options.apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: request.systemInstruction }] },
          contents: request.contents,
          generationConfig: {
            maxOutputTokens: request.maxOutputTokens,
            ...(capability
              ? { thinkingConfig: { thinkingLevel: (request.thinkingLevel ?? capability.defaultThinkingLevel).toUpperCase() } }
              : request.thinkingBudget !== undefined &&
            /^gemini-2\.5-(?:flash(?:-lite)?|pro)$/.test(request.model)
              ? { thinkingConfig: { thinkingBudget: request.thinkingBudget } }
              : {}),
            ...(request.structured
              ? { responseMimeType: "application/json" }
              : {}),
          },
        }),
      },
    );
    if (!response.ok) {
      // Explicit rejection is distinct from a transport failure; do not expose provider body.
      if ([400, 401, 403, 404, 429].includes(response.status))
        return {
          text: "",
          finish: "REJECTED",
          requestedModel: request.model,
          usage: {
            completeness: "UNKNOWN",
            semantics: "gemini-v1beta-usageMetadata",
          },
        };
      throw new ProviderError("PROVIDER_OUTCOME_UNKNOWN");
    }
    const object = await readProviderJson(response);
    const u = object?.usageMetadata ?? {};
    const usage: ProviderUsage = {
      inputTokens: count(u.promptTokenCount),
      outputTokens: count(u.candidatesTokenCount),
      thoughtsTokens: count(u.thoughtsTokenCount),
      cachedInputTokens: count(u.cachedContentTokenCount),
      totalTokens: count(u.totalTokenCount),
      completeness: "PARTIAL",
      semantics:
        "gemini-v1beta-usageMetadata: candidates excludes thoughts; cached is subset of prompt",
    };
    usage.completeness =
      usage.inputTokens !== undefined &&
      usage.outputTokens !== undefined &&
      usage.totalTokens !== undefined &&
      usage.totalTokens ===
        usage.inputTokens + usage.outputTokens + (usage.thoughtsTokens ?? 0) &&
      (u.thoughtsTokenCount === undefined || usage.thoughtsTokens !== undefined) &&
      (u.cachedContentTokenCount === undefined || usage.cachedInputTokens !== undefined) &&
      // MAP sends no native tools. Unexpected or malformed tool counters cannot
      // be settled as complete by a cost calculator that has no tool-input price.
      (u.toolUsePromptTokenCount === undefined || count(u.toolUsePromptTokenCount) === 0) &&
      (usage.cachedInputTokens === undefined ||
        usage.cachedInputTokens <= usage.inputTokens)
        ? "COMPLETE"
        : Object.values(u).length
          ? "PARTIAL"
          : "UNKNOWN";
    // Missing provider counters remain absent, never synthetic zero or undefined JSON tokens.
    for (const key of [
      "inputTokens",
      "outputTokens",
      "thoughtsTokens",
      "cachedInputTokens",
      "totalTokens",
    ] as const) {
      if (usage[key] === undefined) delete usage[key];
    }
    const candidate =
      Array.isArray(object?.candidates) && object.candidates.length === 1
        ? object.candidates[0]
        : undefined;
    const parts = candidate?.content?.parts;
    // Never request or collect provider-hidden thoughts. Explicit text only.
    const text = Array.isArray(parts)
      ? parts
          .filter((p) => p && typeof p.text === "string" && !p.thought)
          .map((p) => p.text)
          .join("")
      : "";
    const reason = candidate?.finishReason;
    const modelVersion = safeMetadata(object?.modelVersion, /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/);
    const responseId = safeMetadata(object?.responseId, /^[A-Za-z0-9][A-Za-z0-9._:/+=-]{0,255}$/);
    const providerFinishReason = safeMetadata(reason, /^[A-Z][A-Z0-9_]{0,63}$/);
    return {
      text,
      usage,
      requestedModel: request.model,
      ...(modelVersion !== undefined ? { modelVersion } : {}),
      ...(responseId !== undefined ? { responseId } : {}),
      ...(providerFinishReason !== undefined ? { providerFinishReason } : {}),
      finish:
        object?.promptFeedback?.blockReason ||
        [
          "SAFETY",
          "RECITATION",
          "BLOCKLIST",
          "PROHIBITED_CONTENT",
          "SPII",
        ].includes(reason)
          ? "SAFETY"
          : reason === "STOP" && candidate?.continuationToken === undefined
            ? "STOP"
            : "INCOMPLETE",
    };
  }
}
/** Explicitly synthetic; never selected implicitly when a real provider is missing. */
export class FakeProvider implements ProviderAdapter {
  readonly name = "synthetic";
  readonly calls: ProviderRequest[] = [];
  constructor(
    private readonly responder?: (
      request: ProviderRequest,
      index: number,
    ) => Promise<ProviderResult> | ProviderResult,
  ) {}
  supports(model: string): boolean {
    return model === "synthetic";
  }
  validateThinkingBudget(_model: string, _budget: number | undefined) {}
  async generate(request: ProviderRequest): Promise<ProviderResult> {
    this.calls.push(
      structuredClone({ ...request, signal: undefined }) as ProviderRequest,
    );
    if (this.responder) return this.responder(request, this.calls.length);
    const text =
      request.purpose === "decision"
        ? "RESPOND"
        : request.purpose === "summary"
          ? JSON.stringify({ items: [{ kind: "context", text: "Synthetic conversation summary.", sourceAliases: ["H1"] }] })
        : request.purpose === "memory"
          ? JSON.stringify({
              memory_export: [
                {
                  visibility: "self_only",
                  content: "Synthetic memory; Vault unpublished.",
                },
              ],
            })
          : request.purpose === "subagent"
            ? "Synthetic private worker summary."
            : request.structured
              ? JSON.stringify({ public_message: "Synthetic server response." })
              : "Synthetic server response.";
    return {
      text,
      finish: "STOP",
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        completeness: "COMPLETE",
        semantics: "synthetic-v1",
      },
    };
  }
}

/** Saving conversations works before the host has configured paid provider access. */
export class UnavailableProvider implements ProviderAdapter {
  readonly name = "google";
  readonly available = false;
  supports(model: string) {
    return typeof model === "string" && model.length > 0 && model.length <= 120;
  }
  async generate(_request: ProviderRequest): Promise<ProviderResult> {
    throw new ProviderError("PROVIDER_NOT_CONFIGURED");
  }
}
