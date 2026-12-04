import type { ContextMode } from "./shared/context-contracts";
import type { GeminiThinkingLevel, ModelEffort } from "./shared/model-capabilities";

export enum ModelType {
  GEMINI_3_8_FLASH = "gemini-3.8-flash",
  GEMINI_4_HYDROGEN = "gemini-4-hydrogen",
  GEMINI_4_NEON = "gemini-4-neon",
  GEMINI_4_CARBON = "gemini-4-carbon",
  GEMINI_4_ARGON = "gemini-4-argon",
  // --- Gemini 3 Series ---
  GEMINI_3_PRO = 'gemini-3.1-pro-preview', // Preview model ID per Gemini API
  GEMINI_3_PRO_IMAGE = 'gemini-3-pro-image', // GA since 2026-05-28 (preview retires 2026-06-25)
  GEMINI_3_FLASH = 'gemini-3-flash-preview',

  // --- Gemini 2.5 Series ---
  GEMINI_2_5_PRO = 'gemini-2.5-pro', // High reasoning 2.5
  GEMINI_2_5_FLASH = 'gemini-2.5-flash', // Standard fast
  GEMINI_2_5_FLASH_LITE = 'gemini-flash-lite-latest', // Ultra fast/cheap
  // UI-only sentinel: resolved to gemini-2.5-flash with thinking forced on
  GEMINI_2_5_FLASH_THINKING = 'gemini-2.5-flash-thinking',

  // --- OpenAI (Simulated via Gemini) ---
  GPT_4_O = 'gpt-4o',
  GPT_4_O_MINI = 'gpt-4o-mini',
  GPT_O1 = 'o1-preview',
  GPT_O1_MINI = 'o1-mini'
}

export type AgentFramework = 'standard' | 'cot' | 'react';

export interface AgentContextFile {
  id: string;
  name: string;
  content: string;
  mimeType: string;
  charCount: number;
  sizeBytes: number;
  order: number;
  addedAt: number;
}

/** A private task worker owned by a persona Agent (never a Room participant). */
export interface SubAgentDefinition {
  id: string;
  name: string;
  description?: string;
  provider: string;
  model: string;
  systemInstruction: string;
  capabilities?: string[];
  isEnabled: boolean;
  thinkingBudget?: number;
  thinkingLevel?: GeminiThinkingLevel;
  effort?: ModelEffort;
  maxOutputTokens?: number;
  maxCallsPerTurn?: number;
}

export type SubAgentExecutionMode = 'off' | 'fixed_serial';
export interface SubAgentExecutionPolicy { mode: SubAgentExecutionMode }

export type DecisionOutcome = 'RESPOND' | 'STAMP' | 'IGNORE' | 'ERROR';
export type DecisionSource = 'recipient_target' | 'mentioned' | 'llm_decision' | 'turn_limit' | 'broadcast' | 'fallback' | 'api_error' | 'invalid_decision' | 'timeout' | 'empty_response';
export type ReactionSemantic = 'ACK' | 'AGREE' | 'THINK' | 'AMUSED' | 'CARE' | 'DISAGREE';

export interface ResponseDecision {
  outcome: DecisionOutcome;
  source: DecisionSource;
  latencyMs: number;
  decisionModel?: string;
  rawDecision?: string;
  errorCode?: string;
  errorDetail?: string;
  reaction?: ReactionSemantic;
}

export interface AgentDecisionEvent extends ResponseDecision {
  id: string;
  turnId: string;
  timestamp: number;
  agentId: string;
  agentName: string;
}

export interface Agent {
  id: string;
  name: string;
  description: string;
  systemInstruction: string; // Manual input
  importedSystemInstruction?: string; // Content read from MD file
  importedSystemInstructionFileName?: string; // Filename for display
  additionalContextFiles?: AgentContextFile[];
  provider?: string;
  model: string;
  framework: AgentFramework; // New: Selected reasoning framework
  color: string;
  avatar: string; // Emoji char or Base64 Image string
  avatarType?: 'emoji' | 'image'; // Distinguish between types
  isEnabled: boolean;
  thinkingBudget?: number; // Numeric controls for legacy models only.
  thinkingLevel?: GeminiThinkingLevel;
  historyWindow?: number; // Max recent messages sent to the API; 0/undefined = unlimited
  contextMode?: ContextMode;
  summaryMode?: "off" | "auto";
  pinFirstMessage?: boolean; // Keep the first user message even when the window cuts it off
  subAgents?: SubAgentDefinition[]; // Private workers; not members of Room.agents
  subAgentPolicy?: SubAgentExecutionPolicy; // undefined is backward-compatible "off"
  groups?: string[];
  participationProfile?: string;
}

export interface Attachment {
  id: string;
  type: 'image' | 'text';
  mimeType: string;
  name: string;
  data: string; // Base64 string for images, plain text for text files
}

export interface GenerationContext {
  historyMessageIds: string[];
  attempt: number;
  modelId: string;
}

export type MessageChannel = 'public_message' | 'private_state' | 'shared_summary' | 'debug_thoughts' | 'gm_log' | 'memory_export';
export type MessageVisibility = 'public' | 'self_only' | 'self_and_gm' | 'gm_only' | 'developer_only';

export interface MessageSegment {
  id: string;
  channel: MessageChannel;
  visibility: MessageVisibility;
  content: string;
}

export interface InternalStateSettings {
  enabled: boolean;
  showPrivateState: boolean;
  showDebugThoughts: boolean;
  showGmLog: boolean;
  showMemoryExport: boolean;
}

export interface Message {
  id: string;
  role: 'user' | 'model';
  content: string;
  agentId?: string; // If model, which agent sent it
  attachments?: Attachment[];
  timestamp: number;
  isStreaming?: boolean;
  error?: boolean;
  errorCode?: string; // e.g., 'QUOTA_EXCEEDED', 'SAFETY_FILTER'
  errorDetail?: string; // Technical details or suggestions
  turnId?: string;
  generationContext?: GenerationContext;
  segments?: MessageSegment[];
  separationVersion?: 1;
  recipientTarget?: MessageRecipientTarget;
}

export type MessageRecipientTarget =
  | { type: 'auto' }
  | { type: 'agent'; agentIds: string[] }
  | { type: 'group'; groupId: string; agentIds: string[] }
  | { type: 'all'; agentIds: string[] };

export interface MessageReaction {
  id: string;
  messageId: string;
  agentId: string;
  semantic: ReactionSemantic;
  timestamp: number;
  turnId: string;
}

export type RoomTag = 'Sandbox' | 'Recreation' | 'Hard';

export interface Room {
  contextMode?: ContextMode;
  summaryMode?: "off" | "auto";
  id: string;
  title: string;
  description: string;
  systemInstruction?: string; // Shared instruction for all agents in the room
  type: RoomTag;
  agents: Agent[];
  messages: Message[];
  decisionEvents?: AgentDecisionEvent[];
  reactions?: MessageReaction[];
  internalStateSettings?: InternalStateSettings;
  updatedAt: number;
}
