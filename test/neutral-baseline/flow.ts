import { randomUUID } from "node:crypto";
import { appFixture } from "../app-data-fixture.ts";
import { digest } from "../../server/app-data/validation.ts";
import { GenerationCoordinator } from "../../server/generation/coordinator.ts";
import { FakeProvider, type ProviderRequest, type ProviderUsage } from "../../server/generation/provider.ts";
import { renderInput, type DevCase } from "./dataset.ts";
import { roleFixture, type Variant } from "./roles.ts";

// One opaque, per-run marker is the entire synthetic output of each worker. A
// marker can only reach another request by way of this worker's response.
function reportIdsIn(payload: unknown, reports: Map<string, string>): string[] {
  const text = JSON.stringify(payload);
  return [...reports].filter(([, marker]) => text.includes(marker)).map(([workerId]) => workerId);
}

function publicSourcesIn(call: ProviderRequest, item: DevCase): string[] {
  const visibleTexts: string[] = [];
  for (const turn of call.contents) {
    if (turn.role !== "user") continue;
    for (const part of turn.parts) {
      if (!("text" in part) || !part.text.startsWith("{")) continue;
      const history = JSON.parse(part.text);
      if (history.type !== "MAP_HISTORY_MESSAGE" || history.speaker.kind !== "human") continue;
      for (const segment of history.segments) {
        if (segment.channel === "public_message" && segment.visibility === "public") visibleTexts.push(segment.content);
      }
    }
  }
  return item.sources.filter(source => visibleTexts.some(text => text.includes(`[${source.id}] ${source.text}`)))
    .map(source => source.id);
}

function tokenTotal(usages: (ProviderUsage | null)[], field: "inputTokens" | "outputTokens") {
  if (usages.some(usage => usage?.[field] === undefined)) return null;
  return usages.reduce((total, usage) => total + usage[field], 0);
}

/** Isolated DATA-1 path, with the real policy, repository, compiler and coordinator. */
export async function runGenerationCase(item: DevCase, variant: Variant, codeSha: string) {
  const f = appFixture();
  try {
    const config = roleFixture(variant);
    const room = f.repository.createRoom(f.actor, config.room);
    f.repository.createPersona(f.actor, room.id, config.persona, { personaId: config.personaId });
    const reports = new Map<string, string>();
    function identifyWorker(call: ProviderRequest): string | undefined {
      // Identify the role from the actual outbound instruction, never from its index.
      const matches = config.persona.subAgents.filter(worker => call.systemInstruction.includes(worker.systemInstruction));
      return matches.length === 1 ? matches[0].id : undefined;
    }
    const provider = new FakeProvider(call => {
      let text: string;
      if (call.purpose === "subagent") {
        const workerId = identifyWorker(call);
        if (!workerId) throw new Error("UNIDENTIFIED_WORKER_INSTRUCTION");
        text = `synthetic-private-${randomUUID()}`;
        reports.set(workerId, text);
      } else if (call.purpose === "answer") {
        const receipt = "構造試験の応答を受領しました。";
        text = call.structured ? JSON.stringify({ public_message: receipt }) : receipt;
      } else {
        throw new Error("UNEXPECTED_CALL_PURPOSE");
      }
      // Fixed synthetic counters exercise accounting. No tokenizer or model runs.
      return { text, finish: "STOP", usage: {
        inputTokens: 10, outputTokens: 5, totalTokens: 15, completeness: "COMPLETE", semantics: "synthetic-fixture-v1",
      } };
    });
    const coordinator = new GenerationCoordinator(f.app, f.repository, f.policy, {
      provider, defaultModel: config.persona.model,
    });
    const start = performance.now();
    const accepted = coordinator.accept(f.actor, room.id, {
      requestId: randomUUID(), expectedRoomRevision: room.revision,
      content: renderInput(item), recipient: config.recipient,
    });
    await coordinator.execute(accepted.runId);
    const latencyMs = performance.now() - start;
    const receipt = coordinator.get(f.actor, room.id, accepted.runId);
    const history = f.repository.listMessages(f.actor, room.id).messages;
    const internal = coordinator.readInternal(f.actor, room.id, accepted.runId);

    // These reads are scoped to the disposable fixture, including the call/receipt
    // join that ordinary room readers cannot use to observe worker data.
    const rows = f.app.db.prepare(`SELECT c.worker_id, c.purpose, r.message_id,
      s.channel, s.visibility, s.content, c.manifest_json
      FROM app_provider_calls c
      LEFT JOIN app_generation_receipts r USING(workspace_id, room_id, run_id, call_id)
      LEFT JOIN message_segments s ON s.workspace_id=r.workspace_id AND s.room_id=r.room_id
        AND s.message_id=r.message_id AND s.revision=r.revision
      WHERE c.run_id=? ORDER BY c.ordinal`).all(accepted.runId);
    const usages = f.app.db.prepare("SELECT usage_json FROM app_provider_calls WHERE run_id=? ORDER BY ordinal")
      .all(accepted.runId).map(row => row.usage_json ? JSON.parse(String(row.usage_json)) as ProviderUsage : null);

    const answers = provider.calls.filter(call => call.purpose === "answer");
    const answer = answers.at(-1);
    const workerRequests = provider.calls.filter(call => call.purpose === "subagent");
    const workerInputs = workerRequests.flatMap(call => {
      const workerId = identifyWorker(call);
      return workerId ? [{ workerId, priorReportIds: reportIdsIn(call, reports) }] : [];
    });
    return {
      caseId: item.id, variant, codeSha, workerInputs, latencyMs,
      workerCalls: workerRequests.length, workerOrder: workerInputs.map(input => input.workerId),
      failure: receipt.status === "COMPLETED" ? null : String(receipt.errorCode ?? receipt.status),
      answerCalls: answers.length,
      modelId: answer?.model ?? null,
      thinkingBudget: answer?.thinkingBudget ?? null,
      answerInstructionHash: answer ? digest(answer.systemInstruction) : null,
      answerSourceIds: answer ? publicSourcesIn(answer, item) : [],
      answerWorkerReportIds: reportIdsIn(answers, reports),
      publicAnswer: history.find(message => message.role === "model" && message.agentId === config.personaId)?.content ?? null,
      inputTokens: tokenTotal(usages, "inputTokens"), outputTokens: tokenTotal(usages, "outputTokens"),
      // Inspection for the wiring tests only; exported run records have an explicit field list.
      trace: {
        inputId: accepted.inputMessageId as string,
        calls: provider.calls,
        workerReceipts: rows.filter(row => row.purpose === "subagent").map(row => ({
          workerId: row.worker_id, messageId: row.message_id, channel: row.channel, visibility: row.visibility,
          matchesResponse: reports.get(String(row.worker_id)) === row.content,
        })),
        manifests: rows.map(row => JSON.parse(String(row.manifest_json))),
        seenReportIds: provider.calls.map(call => reportIdsIn(call, reports)),
        publicReportIds: reportIdsIn([history, receipt], reports),
        internalSegments: internal.segments.length,
        publicPurposes: receipt.usage.map((entry: {purpose: string}) => entry.purpose) as string[],
        decisions: receipt.decisions.map(({ agentId, outcome, source }) => ({ agentId, outcome, source })),
      },
    };
  } finally {
    f.dispose();
  }
}
