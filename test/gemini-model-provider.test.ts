import test from "node:test";
import assert from "node:assert/strict";
import { GeminiProvider, type ProviderRequest } from "../server/generation/provider.ts";
import { getGeminiModelCapability, validateGeminiThinking } from "../shared/model-capabilities.ts";

const models = ["gemini-3.8-flash", "gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-4-argon"];
const usage = { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 30, cachedContentTokenCount: 50, totalTokenCount: 150 };
function response(extra: Record<string, unknown> = {}) {
  return { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Visible answer." }, { thought: true, text: "Do not collect this summary." }] } }], usageMetadata: usage, ...extra };
}
function request(model = "gemini-4-hydrogen", extra: Partial<ProviderRequest> = {}): ProviderRequest {
  return { model, purpose: "answer", systemInstruction: "Use only the provided facts.", contents: [{ role: "user", parts: [{ text: "What is the recorded date?" }] }], maxOutputTokens: 8192, signal: new AbortController().signal, structured: false, ...extra };
}
function fixture(body: unknown = response(), allowedModels = models, status = 200) {
  const calls: Array<{ url: string; init: RequestInit; payload: any }> = [];
  const provider = new GeminiProvider({ apiKey: "SYNTHETIC-KEY", allowedModels, fetch: async (url, init) => {
    calls.push({ url: String(url), init: init!, payload: JSON.parse(init!.body as string) });
    return new Response(JSON.stringify(body), { status });
  } });
  return { provider, calls };
}

test("Flash-Lite uses its four levels; a stored zero means MINIMAL and never reaches the wire as a budget", async () => {
  const model = "gemini-3.1-flash-lite";
  const f = fixture(response(), [model]);
  const cap = getGeminiModelCapability(model)!;
  assert.equal(cap.inputTokenLimit, 1_048_576);
  assert.equal(cap.maxOutputTokens, 65_536);
  assert.equal(cap.unifiedContext, false);
  for (const thinkingLevel of ["minimal", "low", "medium", "high"] as const) {
    await f.provider.generate(request(model, { thinkingLevel }));
    assert.deepEqual(f.calls.at(-1)!.payload.generationConfig.thinkingConfig, { thinkingLevel: thinkingLevel.toUpperCase() });
  }
  for (const settings of [{}, { thinkingBudget: 0 }]) {
    await f.provider.generate(request(model, settings));
    assert.deepEqual(f.calls.at(-1)!.payload.generationConfig.thinkingConfig, { thinkingLevel: "MINIMAL" });
  }
  await assert.rejects(f.provider.generate(request(model, { thinkingBudget: 0, thinkingLevel: "minimal" })), { code: "THINKING_CONFIGURATION_CONFLICT" });
  await assert.rejects(f.provider.generate(request(model, { thinkingLevel: "xhigh" })), { code: "THINKING_LEVEL_UNSUPPORTED" });
  await assert.rejects(f.provider.generate(request(model, { maxOutputTokens: 65_537 })), { code: "MODEL_OUTPUT_LIMIT" });
  assert.equal(f.calls.length, 6);
});

test("Gemini five explicit models send model-specific default levels with bounded single-hop payloads", async () => {
  const f = fixture();
  for (const [model, expectedLevel, limit] of [
    ["gemini-3.8-flash", "MEDIUM", 65_536],
    ["gemini-4-hydrogen", "HIGH", 65_536],
    ["gemini-4-neon", "HIGH", 65_536],
    ["gemini-4-carbon", "MEDIUM", 32_768],
    ["gemini-4-argon", "MEDIUM", 32_768],
  ] as const) {
    const result = await f.provider.generate(request(model, { maxOutputTokens: limit }));
    const call = f.calls.at(-1)!;
    assert.equal(call.url, `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`);
    assert.equal(call.init.redirect, "error");
    assert.deepEqual(call.payload.generationConfig, { maxOutputTokens: limit, thinkingConfig: { thinkingLevel: expectedLevel } });
    assert.equal(result.requestedModel, model);
    assert.equal(result.text, "Visible answer.");
    assert.equal(result.finish, "STOP");
  }
  assert.equal(f.calls.length, 5);
});

test("Gemini explicit supported levels reach the wire; structured output retains its declared MIME type", async () => {
  const f = fixture();
  for (const model of models) {
    for (const thinkingLevel of ["low", "medium", "high"] as const) {
      await f.provider.generate(request(model, { thinkingLevel, structured: true }));
      assert.deepEqual(f.calls.at(-1)!.payload.generationConfig, { maxOutputTokens: 8192, thinkingConfig: { thinkingLevel: thinkingLevel.toUpperCase() }, responseMimeType: "application/json" });
    }
  }
  for (const model of ["gemini-4-hydrogen", "gemini-4-neon"]) {
    await f.provider.generate(request(model, { thinkingLevel: "xhigh" }));
    assert.equal(f.calls.at(-1)!.payload.generationConfig.thinkingConfig.thinkingLevel, "XHIGH");
  }
  assert.equal(f.calls.length, 17);
});

test("Gemini rejects numeric zero, unsupported levels and conflicting modes before any fetch", async () => {
  const f = fixture();
  for (const model of models) {
    for (const thinkingBudget of [0, 128, -1, NaN]) {
      await assert.rejects(f.provider.generate(request(model, { thinkingBudget })), { code: "THINKING_BUDGET_UNSUPPORTED" });
      assert.throws(() => f.provider.validateThinkingBudget(model, thinkingBudget), { code: "THINKING_BUDGET_UNSUPPORTED" });
    }
    for (const thinkingLevel of ["minimal", "LOW", "unknown", null] as any[]) {
      await assert.rejects(f.provider.generate(request(model, { thinkingLevel })), { code: "THINKING_LEVEL_UNSUPPORTED" });
    }
    await assert.rejects(f.provider.generate(request(model, { thinkingBudget: 0, thinkingLevel: "low" })), { code: "THINKING_CONFIGURATION_CONFLICT" });
  }
  for (const model of ["gemini-3.8-flash", "gemini-4-carbon", "gemini-4-argon"])
    await assert.rejects(f.provider.generate(request(model, { thinkingLevel: "xhigh" })), { code: "THINKING_LEVEL_UNSUPPORTED" });
  assert.equal(f.calls.length, 0);
});

test("Gemini output bounds and prefilled model turns fail before dispatch", async () => {
  const f = fixture();
  for (const model of models) {
    const limit = model === "gemini-4-carbon" || model === "gemini-4-argon" ? 32768 : 65536;
    for (const maxOutputTokens of [0, -1, 1.5, NaN, Infinity, limit + 1])
      await assert.rejects(f.provider.generate(request(model, { maxOutputTokens })), { code: "MODEL_OUTPUT_LIMIT" });
    for (const contents of [
      [],
      [{ role: "user", parts: [{ text: "Question" }] }, { role: "model", parts: [{ text: "Prefill" }] }],
      [{ role: "model", parts: [{ text: "Prior answer" }] }, { role: "user", parts: [{ text: "" }] }],
    ] as ProviderRequest["contents"][])
      await assert.rejects(f.provider.generate(request(model, { contents })), { code: "MODEL_TURN_UNSUPPORTED" });
  }
  assert.equal(f.calls.length, 0);
});

test("Gemini allows a completed prior model turn followed by real user content", async () => {
  const f = fixture();
  await f.provider.generate(request("gemini-4-hydrogen", { contents: [
    { role: "user", parts: [{ text: "Earlier question" }] },
    { role: "model", parts: [{ text: "Earlier answer" }] },
    { role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "AA==" } }] },
  ] }));
  assert.equal(f.calls.length, 1);
});

test("Gemini preserves legacy numeric rules and gives no new capabilities to similar unknown IDs", async () => {
  const f = fixture(response(), ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.5-pro", "gemini-2.0-flash", "gemini-4-hydrogen-preview", "gemini-3-pro-preview"]);
  for (const [model, thinkingBudget] of [["gemini-2.5-flash", 128], ["gemini-2.5-flash-lite", 512], ["gemini-2.5-pro", 32768]] as const) {
    await f.provider.generate(request(model, { thinkingBudget }));
    assert.deepEqual(f.calls.at(-1)!.payload.generationConfig.thinkingConfig, { thinkingBudget });
  }
  await f.provider.generate(request("gemini-2.0-flash", { thinkingBudget: 0 }));
  assert.equal(f.calls.at(-1)!.payload.generationConfig.thinkingConfig, undefined);
  for (const [model, thinkingBudget] of [["gemini-2.5-flash", 127], ["gemini-2.5-flash-lite", 511], ["gemini-2.5-pro", 0], ["gemini-2.0-flash", 128], ["gemini-3-pro-preview", 0]] as const)
    assert.throws(() => f.provider.validateThinkingBudget(model, thinkingBudget), { code: "THINKING_BUDGET_UNSUPPORTED" });
  for (const model of ["gemini-2.5-flash", "gemini-4-hydrogen-preview", "gemini-4-not-declared", "toString", "__proto__"]) {
    assert.equal(getGeminiModelCapability(model), undefined);
    assert.throws(() => validateGeminiThinking(model, { thinkingLevel: "low" }), /THINKING_LEVEL_UNSUPPORTED/);
  }
  assert.equal(f.calls.length, 4);
});

test("Gemini records actual response identity without relabeling a different or absent model version", async () => {
  for (const modelVersion of ["gemini-4-hydrogen-20261112", "gemini-3.8-flash"]) {
    const f = fixture(response({ modelVersion, responseId: "provider-response_123:abc/def==" }));
    const result = await f.provider.generate(request());
    assert.equal(result.requestedModel, "gemini-4-hydrogen");
    assert.equal(result.modelVersion, modelVersion);
    assert.equal(result.responseId, "provider-response_123:abc/def==");
    assert.equal(result.providerFinishReason, "STOP");
  }
  for (const extra of [{}, { modelVersion: "unsafe\nmetadata", responseId: "<script>" }, { modelVersion: "a".repeat(161), responseId: "x".repeat(257) }]) {
    const f = fixture(response(extra));
    const result = await f.provider.generate(request());
    assert.equal(Object.hasOwn(result, "modelVersion"), false);
    assert.equal(Object.hasOwn(result, "responseId"), false);
    assert.equal(result.requestedModel, "gemini-4-hydrogen");
  }
});

test("Gemini complete usage separates thought output from cached input; unexpected tool usage remains partial", async () => {
  const f = fixture();
  const result = await f.provider.generate(request());
  assert.deepEqual(result.usage, {
    inputTokens: 100, outputTokens: 20, thoughtsTokens: 30, cachedInputTokens: 50, totalTokens: 150,
    completeness: "COMPLETE", semantics: "gemini-v1beta-usageMetadata: candidates excludes thoughts; cached is subset of prompt",
  });
  for (const update of [
    { toolUsePromptTokenCount: 10, totalTokenCount: 160 },
    { toolUsePromptTokenCount: 10 },
    { toolUsePromptTokenCount: "0" },
    { thoughtsTokenCount: -1, totalTokenCount: 120 },
    { cachedContentTokenCount: -1 },
    { cachedContentTokenCount: 101 },
  ]) {
    const unusual = fixture(response({ usageMetadata: { ...usage, ...update } }));
    assert.equal((await unusual.provider.generate(request())).usage.completeness, "PARTIAL");
  }
  const zeroTool = fixture(response({ usageMetadata: { ...usage, toolUsePromptTokenCount: 0 } }));
  assert.equal((await zeroTool.provider.generate(request())).usage.completeness, "COMPLETE");
  const missing = fixture(response({ usageMetadata: undefined }));
  const missingUsage = (await missing.provider.generate(request())).usage;
  assert.equal(missingUsage.completeness, "UNKNOWN");
  assert.equal(Object.hasOwn(missingUsage, "thoughtsTokens"), false);
});

test("Gemini continuation and exhausted thinking produce incomplete results with one request and preserved usage", async () => {
  for (const finishReason of ["CONTINUATION", "MAX_TOKENS"]) {
    const f = fixture(response({ candidates: [{ finishReason, continuationToken: finishReason === "CONTINUATION" ? "private-opaque-token" : undefined, content: { parts: [] } }] }));
    const result = await f.provider.generate(request());
    assert.equal(result.finish, "INCOMPLETE");
    assert.equal(result.providerFinishReason, finishReason);
    assert.equal(result.text, "");
    assert.equal(result.usage.thoughtsTokens, 30);
    assert.equal(f.calls.length, 1);
    assert.ok(!JSON.stringify(result).includes("private-opaque-token"));
  }
  const inconsistent = fixture(response({ candidates: [{ finishReason: "STOP", continuationToken: "opaque", content: { parts: [{ text: "Partial" }] } }] }));
  assert.equal((await inconsistent.provider.generate(request())).finish, "INCOMPLETE");
  assert.equal(inconsistent.calls.length, 1);
});

test("Gemini provider rejection preserves request identity and never returns the provider error body or retries", async () => {
  const f = fixture({ error: { message: "SECRET_PROVIDER_BODY" } }, models, 429);
  const result = await f.provider.generate(request());
  assert.equal(result.finish, "REJECTED");
  assert.equal(result.requestedModel, "gemini-4-hydrogen");
  assert.equal(Object.hasOwn(result, "modelVersion"), false);
  assert.equal(f.calls.length, 1);
  assert.ok(!JSON.stringify(result).includes("SECRET_PROVIDER_BODY"));
  const notAllowed = fixture();
  await assert.rejects(notAllowed.provider.generate(request("gemini-4-hydrogen-latest")), { code: "MODEL_NOT_ALLOWED" });
  assert.equal(notAllowed.calls.length, 0);
});
