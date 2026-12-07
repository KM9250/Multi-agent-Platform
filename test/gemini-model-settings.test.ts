import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appFixture } from "./app-data-fixture.ts";
import { ContextCompiler } from "../server/generation/context.ts";
import { readContextManifest } from "../server/generation/context-manifest.ts";
import { DEFAULT_GENERATION_LIMITS } from "../server/generation/types.ts";
import { GenerationCoordinator } from "../server/generation/coordinator.ts";
import { FakeProvider, type ProviderRequest, type ProviderResult } from "../server/generation/provider.ts";
import { summaryResponse } from "./summary-fixture.ts";
import { summarySettingsDigest } from "../server/generation/rolling-summary.ts";
import { prepareLegacy } from "../server/operations/legacy.ts";
import { getGeminiModelCapability, validateGeminiThinking, type GeminiThinkingLevel } from "../shared/model-capabilities.ts";
import { GoogleSubAgentProvider } from "../services/subagents/providers/googleProvider.ts";
import { resolveModel } from "../services/geminiService.ts";
import { ModelType } from "../types.ts";
import { shutdownIndexWorkers } from "../server/search/index.ts";

const flash = "gemini-3.8-flash", hydrogen = "gemini-4-hydrogen";
const fresh = (f: ReturnType<typeof appFixture>) => f.repository.getPersona(f.actor, f.room.id, f.persona.id);
const update = (f: ReturnType<typeof appFixture>, patch: Record<string, unknown>) => f.repository.updatePersona(f.actor, f.room.id, f.persona.id,
  { expectedRevision: fresh(f).revision, ...patch });
const close = async (f: ReturnType<typeof appFixture>) => { await f.generation.shutdown(); await shutdownIndexWorkers(f.app); f.dispose(); };

test("provider changes are revisioned and legacy Personas remain unbound until explicitly edited", async t => {
  const f = appFixture(); t.after(() => close(f));
  const original = fresh(f);
  const worker = { id: "w", name: "Check", systemInstruction: "Check the sources.", isEnabled: true };
  assert.equal(Object.hasOwn(original, "provider"), false);
  update(f, { provider: "google", model: hydrogen, thinkingBudget: null,
    subAgents: [{ ...worker, provider: "openai", model: "gpt-6-luna", effort: "high" }] });
  const bound = fresh(f);
  assert.equal(bound.provider, "google");
  assert.equal(bound.subAgents![0].effort, "high");
  update(f, { subAgents: [{ ...worker, provider: "anthropic", model: "claude-haiku-5-5", effort: "low" }] });
  const current = fresh(f);
  assert.equal(current.provider, bound.provider);
  assert.deepEqual(current.subAgents![0], { ...worker, provider: "anthropic", model: "claude-haiku-5-5", effort: "low" });
  const saved = (revision: number) => JSON.parse(String(f.app.db.prepare(
    "SELECT config_json FROM persona_revisions WHERE persona_id=? AND revision=?").get(current.id, revision)!.config_json));
  assert.deepEqual(saved(bound.revision).subAgents, bound.subAgents);
  assert.equal(Object.hasOwn(saved(original.revision), "provider"), false);
  for (const patch of [
    { provider: "openai", model: "gpt-6-luna" }, { model: "gemini-decision-1" },
    ...[
      { provider: "google", model: "gpt-6-luna" }, { provider: "openai", model: "gpt-6-luna-latest" },
      { provider: "openai", model: "gpt-6-luna", thinkingBudget: 0 }, { provider: "openai", model: "gpt-6.1-terra", effort: "max" },
      { provider: "anthropic", model: "claude-haiku-5-5", thinkingLevel: "low" }, { provider: "google", model: hydrogen, effort: "low" },
      { provider: "google", model: "gemini-decision-1" },
    ].map(settings => ({ subAgents: [{ ...worker, ...settings }] })),
  ]) assert.throws(() => update(f, patch), /INVALID_INPUT/);
  assert.deepEqual(fresh(f), current);
  const lite = "gemini-3.1-flash-lite";
  update(f, { model: lite, thinkingBudget: 0, thinkingLevel: null, subAgents: [{ ...worker, provider: "google", model: lite, thinkingBudget: 0 }] });
  for (const settings of [fresh(f), fresh(f).subAgents![0]]) {
    assert.equal(settings.thinkingBudget, undefined);
    assert.equal(settings.thinkingLevel, "minimal");
  }
});

test("Gemini settings preserve saved personas and explicitly clear inactive Thinking modes", async t => {
  const f = appFixture(); t.after(() => close(f));
  const original = fresh(f);
  const created = f.repository.createPersona(f.actor, f.room.id, { name: "New persona" });
  assert.equal(created.model, flash); assert.equal(created.thinkingLevel, "medium"); assert.equal(created.thinkingBudget, undefined);
  assert.deepEqual(fresh(f), original, "creating a new persona does not rewrite existing settings");
  update(f, { model: "gemini-2.5-flash", thinkingBudget: 512 });
  const before = fresh(f);
  assert.throws(() => update(f, { model: hydrogen, thinkingLevel: "high" }), /INVALID_INPUT/);
  assert.deepEqual(fresh(f), before, "omitting an old numeric budget does not silently discard it");
  update(f, { model: hydrogen, thinkingBudget: null, thinkingLevel: "high" });
  assert.equal(fresh(f).thinkingBudget, undefined); assert.equal(fresh(f).thinkingLevel, "high");
  update(f, { model: "gemini-2.5-flash", thinkingBudget: 512, thinkingLevel: null });
  assert.equal(fresh(f).thinkingBudget, 512); assert.equal(fresh(f).thinkingLevel, undefined);
  const historic = f.app.db.prepare("SELECT config_json FROM persona_revisions WHERE persona_id=? AND revision=?")
    .get(f.persona.id, before.revision)!;
  assert.equal(JSON.parse(String(historic.config_json)).thinkingBudget, 512);
});

test("Gemini settings reject unsupported levels, numeric zero and Worker conflicts before saving", async t => {
  const f = appFixture(); t.after(() => close(f));
  for (const patch of [
    { model: flash, thinkingBudget: null, thinkingLevel: "xhigh" },
    { model: hydrogen, thinkingBudget: 0, thinkingLevel: null },
    { model: hydrogen, thinkingBudget: 512, thinkingLevel: "low" },
    { model: "gemini-2.5-flash", thinkingBudget: null, thinkingLevel: "low" },
  ]) assert.throws(() => update(f, patch), /INVALID_INPUT/);
  const worker = { id: "w", name: "Worker", provider: "google", model: flash, systemInstruction: "Review.", isEnabled: true };
  assert.throws(() => update(f, { subAgents: [{ ...worker, thinkingLevel: "xhigh" }] }), /INVALID_INPUT/);
  assert.throws(() => update(f, { subAgents: [{ ...worker, thinkingLevel: "low", thinkingBudget: 0 }] }), /INVALID_INPUT/);
  update(f, { subAgents: [{ ...worker, thinkingLevel: "low", thinkingBudget: null }] });
  assert.equal(fresh(f).subAgents![0].thinkingLevel, "low");
  assert.equal(fresh(f).subAgents![0].thinkingBudget, undefined);
  assert.equal(f.provider.calls.length, 0);
});

test("legacy import retains numeric settings while level settings round-trip without a fabricated zero", () => {
  const persona = { id: "p", name: "Archive", description: "", systemInstruction: "", model: hydrogen, color: "", avatar: "" };
  const parse = (patch: Record<string, unknown>) => prepareLegacy({ sourceId: "model-settings", rooms: [
    { id: "r", title: "Archive", agents: [{ ...persona, ...patch }], messages: [] },
  ] }).rooms[0].personas[0].config;
  assert.equal(parse({ thinkingLevel: "xhigh" }).thinkingLevel, "xhigh");
  assert.equal(parse({ thinkingLevel: "xhigh" }).thinkingBudget, undefined);
  assert.equal(parse({ model: "gemini-2.5-flash" }).thinkingBudget, 0);
  assert.throws(() => parse({ thinkingLevel: "low", thinkingBudget: 0 }), /IMPORT_INVALID/);
});

test("compiled manifests retain effective answer, memory and Worker levels while decisions use low", async t => {
  const f = appFixture(); t.after(() => close(f));
  update(f, { model: hydrogen, thinkingBudget: null, thinkingLevel: "xhigh", contextMode: "none" });
  f.repository.appendMessage(f.actor, f.room.id, { role: "user", content: "Review this public record." });
  const compiler = new ContextCompiler(f.app, f.repository, f.policy, { ...DEFAULT_GENERATION_LIMITS });
  for (const [purpose, worker, expected] of [
    ["answer", undefined, "xhigh"], ["memory", undefined, "xhigh"], ["decision", undefined, "low"],
    ["subagent", { id: "w", name: "Worker", model: flash, provider: "google", systemInstruction: "Review.", thinkingLevel: "medium", isEnabled: true }, "medium"],
  ] as const) {
    const context = await compiler.compile(f.actor, f.room.id, f.persona.id, purpose, "google", worker?.model ?? hydrogen, worker);
    assert.equal(context.manifest.thinkingBudget, undefined);
    assert.equal(context.manifest.thinkingLevel, expected);
    assert.deepEqual(readContextManifest(context.manifest), context.manifest);
    assert.throws(() => readContextManifest({ ...context.manifest, thinkingBudget: 0 }), /CONTEXT_MANIFEST_INVALID/);
    if (purpose === "decision") assert.throws(() => readContextManifest({ ...context.manifest, thinkingLevel: "high" }), /CONTEXT_MANIFEST_INVALID/);
  }
  update(f, { thinkingLevel: null });
  const context = await compiler.compile(f.actor, f.room.id, f.persona.id, "answer", "google", hydrogen);
  assert.equal(context.manifest.thinkingLevel, "high", "omitted setting becomes the explicit model default in evidence");
});

class CapabilityMock extends FakeProvider {
  override supports(model: string) { return !!getGeminiModelCapability(model); }
  validateGenerationSettings(model: string, settings: { thinkingBudget?: number; thinkingLevel?: GeminiThinkingLevel }) {
    validateGeminiThinking(model, settings);
  }
}

test("real Coordinator forwards per-purpose levels, including Summary policy and memory export", async t => {
  const f = appFixture();
  update(f, { model: hydrogen, thinkingBudget: null, thinkingLevel: "xhigh", contextMode: "none", summaryMode: "auto", historyWindow: 100,
    subAgentPolicy: { mode: "fixed_serial" }, subAgents: [{ id: "w", name: "Worker", provider: "synthetic", model: flash,
      systemInstruction: "Review the evidence.", isEnabled: true, thinkingLevel: "medium", maxOutputTokens: 1024 }] });
  for (let n = 0; n < 32; n++) f.repository.appendMessage(f.actor, f.room.id, { role: "user", content: `Record ${n}. ` + "Public project decisions and unresolved implementation checks. ".repeat(18) });
  const provider = new CapabilityMock((request: ProviderRequest): ProviderResult => request.purpose === "memory"
    ? { ...summaryResponse(request), text: JSON.stringify({ memory_export: [{ visibility: "self_only", content: "Synthetic saved memory." }] }) }
    : summaryResponse(request));
  const pricing = { version: "synthetic-only", currency: "USD", inputMicrosPerMillion: 1000, outputMicrosPerMillion: 1000 };
  const generation = new GenerationCoordinator(f.app, f.repository, f.policy, { provider, defaultModel: hydrogen,
    pricingByModel: { [hydrogen]: pricing, [flash]: pricing } });
  t.after(async () => { await generation.shutdown(); await close(f); });
  const execute = async (content: string) => {
    const accepted = generation.accept(f.actor, f.room.id, { requestId: randomUUID(), expectedRoomRevision: f.repository.getRoom(f.actor, f.room.id).revision,
      content, context: { mode: "none" }, recipient: { type: "auto" } });
    await generation.execute(accepted.runId); return generation.get(f.actor, f.room.id, accepted.runId);
  };
  const result = await execute("Continue the public plan.");
  assert.equal(result.status, "COMPLETED", JSON.stringify(result));
  assert.deepEqual(provider.calls.map(r => [r.purpose, r.model, r.thinkingLevel, r.thinkingBudget]), [
    ["summary", hydrogen, "low", undefined], ["decision", hydrogen, "low", undefined],
    ["subagent", flash, "medium", undefined], ["answer", hydrogen, "xhigh", undefined],
  ]);
  const saved = f.app.db.prepare("SELECT manifest_json FROM app_provider_calls WHERE purpose='summary'").get()!;
  const manifest = readContextManifest(String(saved.manifest_json));
  assert.equal(manifest.summaryGeneration!.settingsDigest, summarySettingsDigest(manifest.maxOutputTokens, manifest.provider, hydrogen));
  assert.throws(() => readContextManifest({ ...manifest, thinkingLevel: "high" }), /CONTEXT_MANIFEST_INVALID/);
  const room = f.repository.getRoom(f.actor, f.room.id);
  f.repository.updateRoom(f.actor, f.room.id, { expectedRevision: room.revision, internalStateSettings: { enabled: true } });
  const memory = await execute("/memory");
  assert.equal(memory.status, "COMPLETED", JSON.stringify(memory));
  assert.equal(provider.calls.at(-1)!.purpose, "memory"); assert.equal(provider.calls.at(-1)!.thinkingLevel, "xhigh");
});

test("legacy SDK worker uses the same level validation and exact model resolution without network", async () => {
  const calls: any[] = [];
  const client = { models: { generateContent: async (request: any) => { calls.push(request); return { text: "synthetic" }; } } };
  const provider = new GoogleSubAgentProvider("synthetic-key", client as any);
  await provider.generate({ model: hydrogen, thinkingLevel: "xhigh", prompt: "Synthetic input", systemInstruction: "Synthetic." });
  assert.deepEqual(calls[0].config.thinkingConfig, { thinkingLevel: "xhigh" });
  assert.equal(calls[0].model, hydrogen); assert.equal(calls[0].config.temperature, undefined);
  await assert.rejects(provider.generate({ model: hydrogen, thinkingBudget: 0, prompt: "Synthetic input", systemInstruction: "Synthetic." }), /THINKING_BUDGET_UNSUPPORTED/);
  assert.equal(calls.length, 1);
  for (const model of [flash, hydrogen, ModelType.GEMINI_4_NEON, ModelType.GEMINI_4_CARBON, ModelType.GEMINI_4_ARGON])
    assert.equal(resolveModel(model), model);
});
