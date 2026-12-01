import { randomUUID } from "node:crypto";
import { appFixture } from "./app-data-fixture.ts";
import { GenerationCoordinator } from "../server/generation/coordinator.ts";
import { FakeProvider, type ProviderRequest, type ProviderResult } from "../server/generation/provider.ts";
import { shutdownIndexWorkers } from "../server/search/index.ts";

/** Synthetic evidence only: no provider credential, network request, or model-quality claim. */
export function summaryResponse(request: ProviderRequest): ProviderResult {
  const purpose = String(request.purpose);
  const text = purpose === "summary"
    ? JSON.stringify({ items: [{ kind: "context", text: "The public conversation records a project plan and its unresolved checks.", sourceAliases: ["H1"] }] })
    : purpose === "decision"
      ? "RESPOND"
      : request.structured && purpose === "answer"
        ? JSON.stringify({ public_message: "Synthetic continuation." })
        : "Synthetic continuation.";
  const inputTokens = Math.ceil(Buffer.byteLength(request.systemInstruction + JSON.stringify(request.contents), "utf8") / 3);
  const outputTokens = Math.ceil(Buffer.byteLength(text, "utf8") / 3);
  return { text, finish: "STOP", usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens,
    completeness: "COMPLETE", semantics: "synthetic UTF-8 bytes / 3; not provider tokenization or billing" } };
}

export function summaryFixture(options: {
  mode?: "off" | "auto";
  historyWindow?: number;
  messages?: number;
  messageLength?: number;
  provider?: FakeProvider;
  limits?: ConstructorParameters<typeof GenerationCoordinator>[3]["limits"];
  hooks?: ConstructorParameters<typeof GenerationCoordinator>[3]["hooks"];
  now?: () => number;
} = {}) {
  const f = appFixture();
  f.repository.updatePersona(f.actor, f.room.id, f.persona.id, {
    expectedRevision: 1, summaryMode: options.mode ?? "auto", contextMode: "none",
    pinFirstMessage: true, historyWindow: options.historyWindow ?? 100,
  });
  const provider = options.provider ?? new FakeProvider(summaryResponse);
  const generation = new GenerationCoordinator(f.app, f.repository, f.policy, {
    provider, defaultModel: "synthetic", limits: options.limits, hooks: options.hooks, now: options.now,
    pricing: { version: "synthetic-summary-meter-v1", currency: "USD", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000 },
  });
  const messages = Array.from({ length: options.messages ?? 32 }, (_, n) => f.repository.appendMessage(f.actor, f.room.id, {
    role: "user", content: `Public history ${n + 1}. ` + "The project retains original records and checks the next implementation step. ".repeat(30).slice(0, options.messageLength ?? 1050),
  }));
  const accept = (content = "Continue the public project plan.", extra: any = {}) => generation.accept(f.actor, f.room.id, {
    requestId: randomUUID(), expectedRoomRevision: f.repository.getRoom(f.actor, f.room.id).revision,
    content, context: { mode: "none" }, recipient: { type: "all" }, ...extra,
  });
  const calls = (runId: string) => f.app.db.prepare("SELECT * FROM app_provider_calls WHERE run_id=? ORDER BY ordinal").all(runId);
  const manifest = (runId: string, purpose = "answer") => {
    const call = calls(runId).find(row => row.purpose === purpose);
    return call ? JSON.parse(String(call.manifest_json)) : undefined;
  };
  async function execute(content?: string, extra?: any) {
    const accepted = accept(content, extra);
    await generation.execute(accepted.runId);
    return { accepted, receipt: generation.get(f.actor, f.room.id, accepted.runId), calls: calls(accepted.runId), manifest: manifest(accepted.runId) };
  }
  async function close() {
    await generation.shutdown(); await f.generation.shutdown(); await shutdownIndexWorkers(f.app); f.dispose();
  }
  return { ...f, provider, generation, messages, accept, calls, manifest, execute, close };
}
