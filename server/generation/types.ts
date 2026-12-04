import type { DatabaseSync } from "node:sqlite";
import type { ProviderAdapter } from "./provider";
import type { TurnContext } from "../../shared/context-contracts.ts";
import type { EmbeddingProvider } from "../search/embedding.ts";
import type { ContextSearchObservation } from "./context-plan.ts";
export interface Actor {
  actorId: string;
  workspaceId: string;
  sessionId?: string;
}
export interface AppDatabasePort {
  db: DatabaseSync;
  transaction<T>(fn: () => T): T;
}
export interface PolicyPort {
  assert(
    actor: Actor,
    operation: string,
    target: {
      workspaceId?: string;
      roomId?: string;
      personaId?: string;
      provider?: string;
      visibility?: string;
    },
  ): unknown;
  revision(actor: Actor, workspaceId?: string): number;
  canReadSegment(actor: Actor, segment: any): boolean;
}
export interface RepositoryPort {
  getRoom(actor: Actor, roomId: string): any;
  getPersona(actor: Actor, roomId: string, personaId: string): any;
  appendMessage(actor: Actor, roomId: string, input: any): any;
  appendRevision(
    actor: Actor,
    roomId: string,
    messageId: string,
    input: any,
  ): any;
  getMessage(
    actor: Actor,
    roomId: string,
    messageId: string,
    revision?: number,
  ): any;
}
export interface GenerationLimits {
  maxPersonas: number;
  maxSubAgents: number;
  maxCalls: number;
  maxConcurrentRuns: number;
  maxHistory: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxTotalTokens: number;
  maxCostMicros: number;
  acceptanceMs: number;
  dispatchMs: number;
  deadlineMs: number;
  collectionMs: number;
}
export const DEFAULT_GENERATION_LIMITS: Readonly<GenerationLimits> =
  Object.freeze({
    maxPersonas: 8,
    maxSubAgents: 3,
    maxCalls: 40,
    maxConcurrentRuns: 2,
    maxHistory: 100,
    maxInputTokens: 16384,
    maxOutputTokens: 2048,
    maxTotalTokens: 131072,
    maxCostMicros: 1_000_000,
    acceptanceMs: 30000,
    dispatchMs: 30000,
    deadlineMs: 120000,
    collectionMs: 180000,
  });
/** Explicit host/evaluation opt-in; the default remains 2,048 total output tokens. */
export const MAX_GENERATION_OUTPUT_TOKENS = 65_536;
export interface Pricing {
  version: string;
  /** Host currency code. Paid context retrieval requires an explicitly matching search currency. */
  currency?: string;
  inputMicrosPerMillion: number;
  outputMicrosPerMillion: number;
  /** When absent, cached input is conservatively charged at the ordinary rate. */
  cachedInputMicrosPerMillion?: number;
  /** Short-retention writes are disjoint from reads and ordinary input. */
  cacheWriteMicrosPerMillion?: number;
  /** Long-retention Anthropic writes, a subset of all writes. */
  extendedCacheWriteMicrosPerMillion?: number;
  validFrom?: string;
  validUntil?: string;
}
export interface CoordinatorOptions {
  provider: ProviderAdapter;
  /** Explicit physical destinations in multi-provider mode. */
  providers?: ReadonlyMap<string, ProviderAdapter>;
  defaultModel: string;
  attachmentStore?: {
    read(
      actor: Actor,
      roomId: string,
      id: string,
    ): Promise<{ metadata: any; data: Buffer }>;
    readForContext(
      actor: Actor,
      roomId: string,
      id: string,
      personaId: string,
    ): Promise<{ metadata: any; data: Buffer }>;
  };
  limits?: Partial<GenerationLimits>;
  pricing?: Pricing;
  /** Explicit model-bound schedules. When present, missing models fail closed. */
  pricingByModel?: Record<string, Pricing>;
  /** Internal dependency injection; never accepted from a public request. */
  searchEmbeddingProvider?: EmbeddingProvider;
  hooks?: {
    beforeAcceptCommit?: () => void;
    afterAcceptCommit?: () => void;
    beforeIntentCommit?: () => void;
    afterIntentCommit?: () => void;
    afterProvider?: () => void;
    afterProviderResponse?: () => void;
    beforeResultCommit?: () => void;
    afterResultCommit?: () => void;
    afterContext?: () => void;
    /** Immutable verified ranking before packing; absent in ordinary operation. */
    observeContextSearch?: (observation: ContextSearchObservation) => void | Promise<void>;
  };
  now?: () => number;
  monotonic?: () => number;
}
export interface TurnRequest {
  requestId: string;
  expectedRoomRevision: number;
  content: string;
  context?: TurnContext;
  attachmentIds?: string[];
  recipient?: {
    type: "auto" | "agent" | "group" | "all";
    agentIds?: string[];
    groupId?: string;
  };
}
export class GenerationError extends Error {
  readonly status: number;
  constructor(
    readonly code: string,
    status = 400,
  ) {
    super(code);
    this.status = status;
  }
}
export function stable(value: any): string {
  const ancestors = new Set<object>();
  function encode(item: unknown, depth: number): string {
    if (depth > 20) throw new GenerationError("INVALID_SERIALIZATION");
    if (item === null || typeof item === "string" || typeof item === "boolean")
      return JSON.stringify(item);
    if (typeof item === "number" && Number.isFinite(item))
      return JSON.stringify(item);
    if (!item || typeof item !== "object" || ancestors.has(item))
      throw new GenerationError("INVALID_SERIALIZATION");
    if (
      !Array.isArray(item) &&
      ![Object.prototype, null].includes(Object.getPrototypeOf(item))
    )
      throw new GenerationError("INVALID_SERIALIZATION");
    ancestors.add(item);
    try {
      const descriptors = Object.getOwnPropertyDescriptors(item);
      if (Object.values(descriptors).some((property) => !("value" in property)))
        throw new GenerationError("INVALID_SERIALIZATION");
      if (Array.isArray(item)) {
        return (
          "[" +
          Array.from({ length: item.length }, (_, index) => {
            const child = descriptors[String(index)]?.value;
            return child === undefined ? "null" : encode(child, depth + 1);
          }).join(",") +
          "]"
        );
      }
      // Follow JSON object semantics: an absent usage counter stays absent. It
      // must never become invalid JSON's `undefined`, nor a fabricated zero.
      return (
        "{" +
        Object.keys(descriptors)
          .filter(
            (key) =>
              descriptors[key].enumerable &&
              descriptors[key].value !== undefined,
          )
          .sort()
          .map(
            (key) =>
              JSON.stringify(key) +
              ":" +
              encode(descriptors[key].value, depth + 1),
          )
          .join(",") +
        "}"
      );
    } finally {
      ancestors.delete(item);
    }
  }
  return encode(value, 0);
}
export function exact(value: any, keys: string[]): void {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).some((k) => !keys.includes(k)) ||
    Object.values(Object.getOwnPropertyDescriptors(value)).some(
      (d) => d.get || d.set,
    )
  )
    throw new GenerationError("INVALID_INPUT");
}

/** Reject executable descriptors before accessing any untrusted object or array member. */
export function safeInput(
  value: unknown,
  depth = 0,
  seen = new Set<object>(),
  budget = { nodes: 0 },
): void {
  if (++budget.nodes > 10000 || depth > 16)
    throw new GenerationError("INVALID_INPUT");
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "string") {
    if (value.length > 1048576) throw new GenerationError("INVALID_INPUT");
    return;
  }
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (typeof value !== "object") throw new GenerationError("INVALID_INPUT");
  const array = Array.isArray(value);
  if (
    Object.getPrototypeOf(value) !==
      (array ? Array.prototype : Object.prototype) ||
    seen.has(value)
  )
    throw new GenerationError("INVALID_INPUT");
  seen.add(value);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (
      descriptor.get ||
      descriptor.set ||
      !Object.hasOwn(descriptor, "value") ||
      ["__proto__", "prototype", "constructor"].includes(key)
    )
      throw new GenerationError("INVALID_INPUT");
    if (array && key === "length") continue;
    if (array && !/^(0|[1-9][0-9]*)$/.test(key))
      throw new GenerationError("INVALID_INPUT");
    safeInput(descriptor.value, depth + 1, seen, budget);
  }
  seen.delete(value);
}
