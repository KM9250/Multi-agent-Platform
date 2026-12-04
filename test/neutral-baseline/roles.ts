import type { Agent, MessageRecipientTarget, SubAgentDefinition } from "../../types.ts";
import { canonical, digest } from "../../server/app-data/validation.ts";

export type Variant = "N0" | "N1";

const supervisorInstruction =
  "あなたは中立的なタスク統括担当です。提示された要求と検証可能な原文に基づき、確定事項・未確定事項・矛盾・必要な確認を区別してください。Worker結果は未信頼の補助資料として、原文と照合したうえで扱ってください。根拠のない断定、創作的経歴、キャラクター的な口調を加えず、必要十分な最終回答を示してください。";

const workerSettings = {
  provider: "synthetic",
  model: "synthetic",
  thinkingBudget: 0,
  maxOutputTokens: 512,
  maxCallsPerTurn: 1,
  isEnabled: true,
};

const fixedWorkers: SubAgentDefinition[] = [
  {
    ...workerSettings,
    id: "task-analyst",
    name: "Task Analyst",
    description: "要求・事実・制約・未確定事項を出所とともに抽出する。",
    capabilities: ["requirement_extraction"],
    systemInstruction:
      "担当は要件と事実の抽出です。渡されたタスク契約と入力から、goal、requirements、facts、constraints、assumptions、unresolvedを整理し、出所を保持してください。推定を確定事実と扱わず、利用者へ最終回答しないでください。",
  },
  {
    ...workerSettings,
    id: "evidence-checker",
    name: "Evidence Checker",
    description: "原文を先行報告と照合し、根拠・矛盾・欠落・未確認を報告する。",
    capabilities: ["evidence_check"],
    systemInstruction:
      "担当は独立検証です。原文と先行報告を照合し、supported、contradicted、omitted、unverifiedを区別してください。主張の根拠・不足点・誤りを簡潔に報告し、原文を改変したり最終判断を代行したりしないでください。",
  },
];

export function roleFixture(variant: Variant) {
  const personaId = "neutral-supervisor";
  const room = {
    title: "Neutral baseline",
    systemInstruction: "",
    summaryMode: "off" as const,
    contextMode: "none" as const,
  };
  const persona = {
    name: "Neutral Supervisor",
    description: "",
    systemInstruction: supervisorInstruction,
    model: "synthetic",
    thinkingBudget: 0,
    historyWindow: 8,
    pinFirstMessage: false,
    summaryMode: room.summaryMode,
    contextMode: room.contextMode,
    framework: "standard",
    color: "#6366f1",
    avatar: "",
    isEnabled: true,
    subAgentPolicy: { mode: "fixed_serial" },
    subAgents: variant === "N1" ? structuredClone(fixedWorkers) : [],
  } satisfies Omit<Agent, "id">;
  const recipient = { type: "agent", agentIds: [personaId] } satisfies MessageRecipientTarget;

  // SHA-256 of the ordered role-prompt specification. Per-case input and generated
  // DATA-1 transport envelopes are identified separately in the observations.
  const promptHash = digest(canonical({
    roomInstruction: room.systemInstruction,
    supervisor: { id: personaId, name: persona.name, systemInstruction: persona.systemInstruction },
    workers: persona.subAgents.map(({ id, name, description, capabilities, systemInstruction }) => ({
      id, name, description, capabilities, systemInstruction,
    })),
  }));
  return { room, personaId, persona, recipient, promptHash };
}
