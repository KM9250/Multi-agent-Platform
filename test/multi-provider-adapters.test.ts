import assert from "node:assert/strict";
import test from "node:test";
import { GeminiProvider, type ProviderRequest } from "../server/generation/provider.ts";
import { AnthropicProvider, OpenAIProvider } from "../server/generation/text-providers.ts";

const luna = "gpt-6-luna", terra = "gpt-6.1-terra", haiku = "claude-haiku-5-5";
const hidden = "private thinking and opaque trace";
const key = "synthetic-token";
const request = (model: string, extra: Partial<ProviderRequest> = {}): ProviderRequest => ({
  model, purpose: "subagent", systemInstruction: "Worker rules.", contents: [
    { role: "user", parts: [{ text: "Question" }] }, { role: "model", parts: [{ text: "Earlier reply" }] },
    { role: "user", parts: [{ text: "Facts" }, { text: "More facts" }] },
  ], maxOutputTokens: 128, structured: false, signal: new AbortController().signal, ...extra,
});
const input = [{ role: "user", content: "Question" }, { role: "assistant", content: "Earlier reply" },
  { role: "user", content: "Facts\nMore facts" }];
const openUsage = { input_tokens: 100, input_tokens_details: { cached_tokens: 30, cache_write_tokens: 20 },
  output_tokens: 15, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: 115 };
const anthropicUsage = { input_tokens: 50, cache_read_input_tokens: 30, cache_creation_input_tokens: 20,
  cache_creation: { ephemeral_5m_input_tokens: 12, ephemeral_1h_input_tokens: 8 },
  output_tokens: 15, service_tier: "standard", speed: "standard" };
const message = { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Reply." }] };
const openResponse = (model: string) => ({ object: "response", id: "resp_1", status: "completed", model, service_tier: "default",
  output: [{ type: "reasoning", encrypted_content: hidden }, { ...message, phase: "commentary",
    content: [{ type: "output_text", text: hidden }] }, message], usage: openUsage });
const anthropicResponse = { type: "message", role: "assistant", id: "msg_1", model: haiku, stop_reason: "end_turn",
  content: [{ type: "thinking", thinking: hidden }, { type: "redacted_thinking", data: hidden },
    { type: "text", text: "Reply." }], usage: anthropicUsage };

function fixture(model: string, body?: unknown, status = 200) {
  const posts: { url: string; init: RequestInit; body: any }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    posts.push({ url: String(url), init: init!, body: JSON.parse(String(init!.body)) });
    return Response.json(body ?? (model === haiku ? anthropicResponse : openResponse(model)), { status });
  };
  const Provider = model === haiku ? AnthropicProvider : OpenAIProvider;
  return { adapter: new Provider({ apiKey: key, allowedModels: [model], fetch }), posts };
}

test("Responses sends the exact model, short standard cache and bounded text roles; reasoning is a subset of output", async () => {
  for (const model of [luna, terra]) {
    const { adapter, posts } = fixture(model);
    const r = request(model, { effort: "low" });
    const result = await adapter.generate(r);
    assert.equal(posts.length, 1);
    const [post] = posts;
    assert.equal(post.url, "https://api.openai.com/v1/responses");
    assert.equal(post.init.method, "POST");
    assert.equal(post.init.redirect, "error");
    assert.equal(post.init.signal, r.signal);
    assert.equal(new Headers(post.init.headers).get("authorization"), "Bearer " + key);
    assert.deepEqual(post.body, { model, instructions: "Worker rules.", input, reasoning: { effort: "low" },
      max_output_tokens: 128, store: false, service_tier: "default", prompt_cache_options: { mode: "implicit", ttl: "30m" } });
    assert.equal(result.text, "Reply.");
    assert.equal(result.finish, "STOP");
    assert.equal(result.responseId, "resp_1");
    assert.equal(result.modelVersion, model);
    assert.equal(JSON.stringify(result).includes(hidden), false);
    assert.deepEqual(result.usage, { semantics: result.usage.semantics, completeness: "COMPLETE",
      inputTokens: 100, outputTokens: 15, includedReasoningTokens: 10, totalTokens: 115,
      cachedInputTokens: 30, cacheCreationInputTokens: 20 });
  }
});

test("Messages sends global standard adaptive thinking and normalizes disjoint reads and both TTL writes", async () => {
  const { adapter, posts } = fixture(haiku);
  const r = request(haiku);
  const result = await adapter.generate(r);
  assert.equal(posts.length, 1);
  const [post] = posts;
  assert.equal(post.url, "https://api.anthropic.com/v1/messages");
  assert.equal(post.init.method, "POST");
  assert.equal(post.init.redirect, "error");
  assert.equal(post.init.signal, r.signal);
  assert.equal(new Headers(post.init.headers).get("anthropic-version"), "2023-06-01");
  assert.equal(new Headers(post.init.headers).get("x-api-key"), key);
  assert.deepEqual(post.body, { model: haiku, system: "Worker rules.", messages: input, max_tokens: 128,
    thinking: { type: "adaptive" }, output_config: { effort: "medium" }, service_tier: "standard_only", inference_geo: "global" });
  assert.equal(result.text, "Reply.");
  assert.equal(result.finish, "STOP");
  assert.equal(result.responseId, "msg_1");
  assert.equal(result.modelVersion, haiku);
  assert.equal(JSON.stringify(result).includes(hidden), false);
  assert.deepEqual(result.usage, { semantics: result.usage.semantics, completeness: "COMPLETE", inputTokens: 100,
    outputTokens: 15, cachedInputTokens: 30, cacheCreationInputTokens: 20, cacheCreation1hInputTokens: 8, totalTokens: 115 });
});

test("worker adapters require explicit allowed models, valid effort and bounded paid text before a POST", async () => {
  for (const [model, Provider] of [[luna, OpenAIProvider], [haiku, AnthropicProvider]] as const) {
    assert.throws(() => new Provider({ apiKey: "", allowedModels: [model] }), { code: "PROVIDER_CONFIGURATION" });
    assert.throws(() => new Provider({ apiKey: key, allowedModels: [] }), { code: "PROVIDER_CONFIGURATION" });
    assert.throws(() => new Provider({ apiKey: key, allowedModels: [model + "-latest"] }), { code: "PROVIDER_CONFIGURATION" });
    const { adapter, posts } = fixture(model);
    for (const extra of [{ model: "other" }, { maxOutputTokens: 128_001 }, { maxOutputTokens: NaN },
      { thinkingBudget: 0 }, { thinkingLevel: "low" }, { effort: "unverified" },
      { purpose: "decision" }, { structured: true }, { systemInstruction: "a".repeat(16_385) },
      { contents: [{ role: "model", parts: [{ text: "prefill" }] }] },
      { contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "AA==" } }] }] },
      { contents: [] }, { signal: AbortSignal.abort() }])
      await assert.rejects(adapter.generate(request(model, extra as Partial<ProviderRequest>)));
    if (model === luna) await assert.rejects(adapter.generate(request(model, { maxOutputTokens: 15 })), { code: "MODEL_OUTPUT_LIMIT" });
    assert.equal(posts.length, 0);
  }
  assert.throws(() => new GeminiProvider({ apiKey: key, allowedModels: ["gemini-decision-1"] }),
    { code: "PROVIDER_CONFIGURATION" });
});

test("inconsistent or missing OpenAI cache, reasoning and total counters cannot settle a lower tariff", async () => {
  for (const update of [{ total_tokens: 999 }, { output_tokens: "15" }, { input_tokens: null },
    { output_tokens_details: { reasoning_tokens: 16 } }, { output_tokens_details: {} },
    { input_tokens_details: { cached_tokens: 3 } }, { input_tokens_details: { cached_tokens: 90, cache_write_tokens: 11 } },
    { input_tokens_details: { cached_tokens: 30, cache_write_tokens: 20, cache_write_tokens_details: {
      ttl_30m_tokens: 10, ttl_12h_tokens: 10 } } }]) {
    const { adapter, posts } = fixture(luna, { ...openResponse(luna), usage: { ...openUsage, ...update } });
    assert.equal((await adapter.generate(request(luna))).usage.completeness, "PARTIAL");
    assert.equal(posts.length, 1);
  }
  const missing = fixture(luna, { ...openResponse(luna), usage: undefined });
  assert.equal((await missing.adapter.generate(request(luna))).usage.completeness, "UNKNOWN");
});

test("Anthropic missing TTL splits, null subtotals and unexpected native-tool usage remain unsettled", async () => {
  for (const update of [{ cache_creation: undefined }, { cache_read_input_tokens: null },
    { cache_creation: { ephemeral_5m_input_tokens: 12, ephemeral_1h_input_tokens: 7 } },
    { cache_creation_input_tokens: -1 }, { input_tokens: 1.5 }, { server_tool_use: { web_search_requests: 1 } }]) {
    const { adapter } = fixture(haiku, { ...anthropicResponse, usage: { ...anthropicUsage, ...update } });
    assert.equal((await adapter.generate(request(haiku))).usage.completeness, "PARTIAL");
  }
  const zero = fixture(haiku, { ...anthropicResponse, usage: { ...anthropicUsage, cache_creation_input_tokens: 0, cache_creation: null } });
  assert.equal((await zero.adapter.generate(request(haiku))).usage.completeness, "COMPLETE");
});

test("incomplete, refused, unsupported output, model substitutions and nonstandard tiers suppress text", async () => {
  for (const [model, body, finish, complete] of [
    [luna, { ...openResponse(luna), status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }, "INCOMPLETE", "COMPLETE"],
    [luna, { ...openResponse(luna), status: "in_progress" }, "INCOMPLETE", "PARTIAL"],
    [luna, { ...openResponse(luna), output: [{ ...message, content: [{ type: "refusal", refusal: hidden }] }] }, "SAFETY", "COMPLETE"],
    [luna, { ...openResponse(luna), output: [{ ...message, status: "incomplete" }] }, "INCOMPLETE", "COMPLETE"],
    [luna, { ...openResponse(luna), id: hidden }, "INCOMPLETE", "COMPLETE"],
    [luna, { ...openResponse(luna), output: [{ type: "web_search_call" }, message] }, "INCOMPLETE", "PARTIAL"],
    [luna, openResponse(terra), "INCOMPLETE", "PARTIAL"],
    [luna, { ...openResponse(luna), service_tier: "priority" }, "INCOMPLETE", "PARTIAL"],
    [haiku, { ...anthropicResponse, stop_reason: "refusal" }, "SAFETY", "COMPLETE"],
    [haiku, { ...anthropicResponse, stop_reason: "max_tokens" }, "INCOMPLETE", "COMPLETE"],
    [haiku, { ...anthropicResponse, stop_reason: "model_context_window_exceeded" }, "INCOMPLETE", "COMPLETE"],
    [haiku, { ...anthropicResponse, content: [{ type: "server_tool_use" }] }, "INCOMPLETE", "PARTIAL"],
    [haiku, { ...anthropicResponse, model: haiku + "-other" }, "INCOMPLETE", "PARTIAL"],
    [haiku, { ...anthropicResponse, usage: { ...anthropicUsage, speed: "fast" } }, "INCOMPLETE", "PARTIAL"],
  ] as const) {
    const { adapter, posts } = fixture(model, body);
    const result = await adapter.generate(request(model));
    assert.equal(posts.length, 1);
    assert.equal(result.finish, finish);
    assert.equal(result.text, "");
    assert.equal(result.usage.completeness, complete);
    assert.equal(JSON.stringify(result).includes(hidden), false);
    if (body.model !== model) {
      assert.equal(result.requestedModel, model);
      assert.equal(result.modelVersion, body.model);
      assert.equal(result.providerFinishReason, "MODEL_VERSION_MISMATCH");
    }
  }
});

test("4xx terminal rejections and 5xx, socket and unparseable body outcomes never resend a paid request", async () => {
  for (const [model, Provider] of [[terra, OpenAIProvider], [haiku, AnthropicProvider]] as const) {
    for (const status of [401, 429, 503]) {
      const { adapter, posts } = fixture(model, { secret: hidden }, status);
      if (status === 503) await assert.rejects(adapter.generate(request(model)), { code: "PROVIDER_OUTCOME_UNKNOWN" });
      else {
        const result = await adapter.generate(request(model));
        assert.equal(result.finish, "REJECTED");
        assert.equal(result.usage.completeness, "UNKNOWN");
        assert.equal(JSON.stringify(result).includes(hidden), false);
      }
      assert.equal(posts.length, 1);
    }
    for (const fetchResult of [() => { throw Error(hidden); }, () => new Response("{"),
      () => new Response(new ReadableStream({ start(controller) { controller.error(new Error(hidden)); } })),
      () => new Response("x".repeat(1_048_577))]) {
      let sends = 0;
      const adapter = new Provider({ apiKey: key, allowedModels: [model], fetch: async () => { sends++; return fetchResult(); } });
      await assert.rejects(adapter.generate(request(model)), err => !String(err).includes(hidden));
      assert.equal(sends, 1);
    }
  }
});
