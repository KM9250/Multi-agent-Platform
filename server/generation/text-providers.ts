import { isModelEffort, isTextWorkerModel } from "../../shared/model-capabilities.ts";
import { boundTextInputTokens } from "./input-bound.ts";
import {
  ProviderError, readProviderJson,
  type ProviderAdapter, type ProviderGenerationSettings, type ProviderRequest,
  type ProviderResult, type ProviderUsage,
} from "./provider.ts";

type WorkerProviderId = "openai" | "anthropic";
interface AdapterOptions {
  apiKey: string;
  allowedModels: string[];
  fetch?: typeof fetch;
}

function count(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined;
}
function record(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function initialUsage(raw: unknown, semantics: string): ProviderUsage {
  return { semantics, completeness: raw == null ? "UNKNOWN" : "PARTIAL" };
}
function openAIUsage(raw: any): ProviderUsage {
  const usage = initialUsage(raw, "openai-responses: cache reads and writes are subsets of input; reasoning is included in output");
  if (!record(raw)) return usage;
  const details = raw.input_tokens_details;
  const input = count(raw.input_tokens), output = count(raw.output_tokens), total = count(raw.total_tokens);
  const cached = count(details?.cached_tokens), written = count(details?.cache_write_tokens);
  const reasoning = count(raw.output_tokens_details?.reasoning_tokens);
  if (input !== undefined) usage.inputTokens = input;
  if (output !== undefined) usage.outputTokens = output;
  if (total !== undefined) usage.totalTokens = total;
  if (cached !== undefined) usage.cachedInputTokens = cached;
  if (written !== undefined) usage.cacheCreationInputTokens = written;
  if (reasoning !== undefined) usage.includedReasoningTokens = reasoning;

  const split = details?.cache_write_tokens_details;
  const pricedWrites = split === undefined || (record(split) &&
    count(split.ttl_30m_tokens) === written && split.ttl_12h_tokens === 0);
  if (input !== undefined && output !== undefined && total === input + output &&
      cached !== undefined && written !== undefined && cached + written <= input && pricedWrites &&
      reasoning !== undefined && reasoning <= output) usage.completeness = "COMPLETE";
  return usage;
}
function anthropicUsage(raw: any): ProviderUsage {
  const usage = initialUsage(raw, "anthropic-messages: normalized input includes ordinary, read and created tokens; output includes thinking");
  if (!record(raw)) return usage;
  const ordinary = count(raw.input_tokens), output = count(raw.output_tokens);
  const cached = count(raw.cache_read_input_tokens), written = count(raw.cache_creation_input_tokens);
  if (output !== undefined) usage.outputTokens = output;
  if (cached !== undefined) usage.cachedInputTokens = cached;
  if (written !== undefined) usage.cacheCreationInputTokens = written;
  const split = raw.cache_creation;
  const short = count(split?.ephemeral_5m_input_tokens), long = count(split?.ephemeral_1h_input_tokens);
  if (long !== undefined) usage.cacheCreation1hInputTokens = long;
  const pricedWrites = (written === 0 && split == null) ||
    (short !== undefined && long !== undefined && written === short + long);

  // Input on this wire excludes both reads and writes. Add them exactly once.
  if (ordinary !== undefined && cached !== undefined && written !== undefined)
    usage.inputTokens = count(ordinary + cached + written);
  if (usage.inputTokens !== undefined && output !== undefined)
    usage.totalTokens = count(usage.inputTokens + output);

  const noTools = raw.server_tool_use == null || (record(raw.server_tool_use) &&
    Object.values(raw.server_tool_use).every(value => value === 0));
  if (usage.totalTokens !== undefined && pricedWrites && noTools) usage.completeness = "COMPLETE";
  return usage;
}

type Message = { role: "user" | "assistant"; content: string };
function textMessages(contents: ProviderRequest["contents"]): Message[] {
  return contents.map(turn => {
    const content = turn.parts.map(part => {
      if (!("text" in part)) throw new ProviderError("TEXT_INPUT_REQUIRED");
      return part.text;
    }).join("\n");
    if (!content.trim()) throw new ProviderError("MODEL_TURN_UNSUPPORTED");
    return { role: turn.role === "model" ? "assistant" : "user", content };
  });
}

/** Consume only fields needed to display a final reply; opaque reasoning never enters results. */
type Output = Pick<ProviderResult, "text" | "finish" | "providerFinishReason">;
function incomplete(providerFinishReason: string): Output {
  return { text: "", finish: "INCOMPLETE", providerFinishReason };
}
function openAIOutput(body: any): Output {
  if (body?.object === "response" && body.status === "incomplete") {
    const reason = body.incomplete_details?.reason;
    if (reason === "content_filter") return { text: "", finish: "SAFETY", providerFinishReason: reason };
    return incomplete(reason === "max_output_tokens" ? reason : "incomplete");
  }
  if (body?.object !== "response") return incomplete("INVALID_RESPONSE");
  if (body.status !== "completed") {
    const known = ["failed", "cancelled", "in_progress", "queued"];
    return incomplete(known.includes(body.status) ? body.status : "INVALID_STATUS");
  }
  if (body.error != null || body.incomplete_details != null || !Array.isArray(body.output))
    return incomplete("INCOMPLETE_RESPONSE");
  let answer: string | undefined;
  for (const item of body.output) {
    if (item?.type === "reasoning") continue;
    if (item?.type !== "message" || item.role !== "assistant" || item.status !== "completed" ||
        !Array.isArray(item.content)) return incomplete("INVALID_OUTPUT");
    // Intermediate commentary can precede a final message. Never treat it as the answer.
    if (item.phase === "commentary") continue;
    if ((item.phase != null && item.phase !== "final_answer") || answer !== undefined)
      return incomplete("INVALID_OUTPUT");
    const blocks: string[] = [];
    for (const part of item.content) {
      if (part?.type === "refusal") return { text: "", finish: "SAFETY", providerFinishReason: "REFUSAL" };
      if (part?.type !== "output_text" || typeof part.text !== "string") return incomplete("INVALID_OUTPUT");
      blocks.push(part.text);
    }
    answer = blocks.join("");
  }
  return answer?.trim() ? { text: answer, finish: "STOP", providerFinishReason: "completed" } : incomplete("INVALID_OUTPUT");
}
function anthropicOutput(body: any): Output {
  if (body?.type !== "message" || body.role !== "assistant" || !Array.isArray(body.content))
    return incomplete("INVALID_OUTPUT");
  if (body.stop_reason === "refusal") return { text: "", finish: "SAFETY", providerFinishReason: "refusal" };
  if (body.stop_reason !== "end_turn") {
    const known = ["max_tokens", "model_context_window_exceeded", "tool_use", "pause_turn", "stop_sequence"];
    return incomplete(known.includes(body.stop_reason) ? body.stop_reason : "INCOMPLETE_RESPONSE");
  }
  const text: string[] = [];
  for (const part of body.content) {
    if (part?.type === "thinking" || part?.type === "redacted_thinking") continue;
    if (part?.type !== "text" || typeof part.text !== "string") return incomplete("INVALID_OUTPUT");
    text.push(part.text);
  }
  const answer = text.join("");
  return answer.trim() ? { text: answer, finish: "STOP", providerFinishReason: "end_turn" } : incomplete("INVALID_OUTPUT");
}

abstract class TextWorkerProvider implements ProviderAdapter {
  private readonly allowedModels: Set<string>;
  protected abstract readonly endpoint: string;
  protected abstract headers(key: string): Record<string, string>;
  protected abstract payload(request: ProviderRequest, messages: Message[]): Record<string, unknown>;
  protected abstract parse(body: any): { output: Output; usage: ProviderUsage; standardPricing: boolean };

  constructor(readonly name: WorkerProviderId, private readonly options: AdapterOptions) {
    if (!options.apiKey || /[\s\x00-\x1f\x7f]/.test(options.apiKey) || !options.allowedModels.length ||
        options.allowedModels.some(model => !isTextWorkerModel(name, model)))
      throw new ProviderError("PROVIDER_CONFIGURATION");
    this.allowedModels = new Set(options.allowedModels);
  }
  supports(model: string): boolean { return this.allowedModels.has(model); }
  validateGenerationSettings(model: string, settings: ProviderGenerationSettings): void {
    if (!this.supports(model)) throw new ProviderError("MODEL_NOT_ALLOWED");
    if (settings.thinkingBudget !== undefined || settings.thinkingLevel !== undefined)
      throw new ProviderError("THINKING_CONFIGURATION_CONFLICT");
    if (settings.effort !== undefined && !isModelEffort(settings.effort))
      throw new ProviderError("EFFORT_UNSUPPORTED");
    // All three worker model cards declare 128,000 output tokens.
    const minimum = this.name === "openai" ? 16 : 1;
    if (!Number.isSafeInteger(settings.maxOutputTokens) || settings.maxOutputTokens < minimum || settings.maxOutputTokens > 128_000)
      throw new ProviderError("MODEL_OUTPUT_LIMIT");
  }
  private validatedMessages(request: Omit<ProviderRequest, "signal">): Message[] {
    this.validateGenerationSettings(request.model, request);
    if (request.purpose !== "subagent" || request.structured) throw new ProviderError("MODEL_PURPOSE_UNSUPPORTED");
    if (boundTextInputTokens(request.systemInstruction, request.contents) > 16_384)
      throw new ProviderError("MODEL_INPUT_LIMIT");
    const messages = textMessages(request.contents);
    if (messages.at(-1)?.role !== "user") throw new ProviderError("MODEL_TURN_UNSUPPORTED");
    return messages;
  }
  validateRequest(request: Omit<ProviderRequest, "signal">): void { this.validatedMessages(request); }
  async generate(request: ProviderRequest): Promise<ProviderResult> {
    request.signal.throwIfAborted();
    const payload = this.payload(request, this.validatedMessages(request));
    let response: Response;
    try {
      response = await (this.options.fetch ?? fetch)(this.endpoint, {
        method: "POST", headers: { "content-type": "application/json", ...this.headers(this.options.apiKey) },
        redirect: "error", signal: request.signal, body: JSON.stringify(payload),
      });
    } catch {
      throw new ProviderError("PROVIDER_OUTCOME_UNKNOWN");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (![400, 401, 403, 404, 413, 422, 429].includes(response.status))
        throw new ProviderError("PROVIDER_OUTCOME_UNKNOWN");
      return { text: "", finish: "REJECTED", requestedModel: request.model,
        providerFinishReason: `HTTP_${response.status}`, usage: initialUsage(null, this.name) };
    }
    const body = await readProviderJson(response);
    const parsed = this.parse(body);
    const modelVersion = typeof body?.model === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(body.model)
      ? body.model : undefined;
    const responseId = typeof body?.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(body.id)
      ? body.id : undefined;
    let output = parsed.output;
    if (modelVersion !== request.model || !parsed.standardPricing) {
      if (parsed.usage.completeness === "COMPLETE") parsed.usage.completeness = "PARTIAL";
      output = incomplete(modelVersion !== request.model ? "MODEL_VERSION_MISMATCH" : "UNSUPPORTED_PRICING_TIER");
    } else if (!responseId) {
      output = incomplete("INVALID_RESPONSE_ID");
    }
    return { ...output, requestedModel: request.model, ...(modelVersion && { modelVersion }),
      ...(responseId && { responseId }), usage: parsed.usage };
  }
}

export class OpenAIProvider extends TextWorkerProvider {
  protected readonly endpoint = "https://api.openai.com/v1/responses";
  constructor(options: AdapterOptions) { super("openai", options); }
  protected headers(key: string) { return { authorization: `Bearer ${key}` }; }
  protected payload(request: ProviderRequest, messages: Message[]) {
    return { model: request.model, instructions: request.systemInstruction, input: messages,
      reasoning: { effort: request.effort ?? "medium" }, max_output_tokens: request.maxOutputTokens,
      store: false, service_tier: "default", prompt_cache_options: { mode: "implicit", ttl: "30m" } };
  }
  protected parse(body: any) {
    const usage = openAIUsage(body?.usage);
    // Native tools can incur separate charges. Only message and reasoning items were requested.
    const unpricedItem = Array.isArray(body?.output) &&
      body.output.some((item: any) => !["message", "reasoning"].includes(item?.type));
    const terminal = body?.object === "response" && ["completed", "incomplete", "failed", "cancelled"].includes(body.status);
    if (usage.completeness === "COMPLETE" && (unpricedItem || !terminal)) usage.completeness = "PARTIAL";
    return { usage, output: openAIOutput(body),
      standardPricing: body?.service_tier == null || body.service_tier === "default" };
  }
}

export class AnthropicProvider extends TextWorkerProvider {
  protected readonly endpoint = "https://api.anthropic.com/v1/messages";
  constructor(options: AdapterOptions) { super("anthropic", options); }
  protected headers(key: string) { return { "x-api-key": key, "anthropic-version": "2023-06-01" }; }
  protected payload(request: ProviderRequest, messages: Message[]) {
    return { model: request.model, system: request.systemInstruction, messages, max_tokens: request.maxOutputTokens,
      thinking: { type: "adaptive" }, output_config: { effort: request.effort ?? "medium" }, service_tier: "standard_only",
      inference_geo: "global" };
  }
  protected parse(body: any) {
    const u = body?.usage;
    const usage = anthropicUsage(u);
    if (usage.completeness === "COMPLETE" && Array.isArray(body?.content) &&
        body.content.some((part: any) => !["text", "thinking", "redacted_thinking"].includes(part?.type)))
      usage.completeness = "PARTIAL";
    return { usage, output: anthropicOutput(body),
      standardPricing: (u?.service_tier == null || u.service_tier === "standard") &&
        (u?.speed == null || u.speed === "standard") };
  }
}
