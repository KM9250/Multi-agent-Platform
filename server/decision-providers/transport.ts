import { Buffer } from "node:buffer";

const endpoints = {
  openai: "https://api.openai.com/v1/decisions",
  google: "https://generativelanguage.googleapis.com/v1beta/decisions",
  jev: "https://api.typesafe.ai/v1/systemone",
} as const;

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;
const TIMEOUT_MS = 15_000;

export interface DecisionPostOptions {
  provider: keyof typeof endpoints;
  apiKey: string;
  body: unknown;
  fetch: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

type UnknownReason = "ABORTED" | "TIMEOUT" | "NETWORK_ERROR" | "HTTP_STATUS"
  | "RESPONSE_TOO_LARGE" | "INVALID_JSON";

export type TransportResult =
  | { status: "RECEIVED"; body: unknown; httpStatus: number }
  | { status: "NOT_DISPATCHED"; reason: "INVALID_CONFIGURATION" | "INVALID_BODY" | "ABORTED" }
  | { status: "HTTP_REJECTED"; httpStatus: number }
  | { status: "OUTCOME_UNKNOWN"; reason: UnknownReason; httpStatus?: number };

function inLimit(value: number, limit: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= limit;
}

/** JSON.parse keeps only the last value for a repeated object key. Check the wire
 * names too, so named answers, distribution labels and model/usage fields stay unambiguous. */
function parseResponse(text: string): unknown {
  const body: unknown = JSON.parse(text);
  const objectKeys: Set<string>[] = [];
  // Syntax is already checked. Skip whole string literals, including escaped quotes.
  for (const token of text.matchAll(/[{}]|"(?:[^"\\]|\\.)*"(\s*:)?/g)) {
    if (token[0] === "{") objectKeys.push(new Set());
    else if (token[0] === "}") objectKeys.pop();
    else if (token[1]) {
      const key = JSON.parse(token[0].slice(0, -token[1].length)) as string;
      const keys = objectKeys[objectKeys.length - 1];
      if (keys.has(key)) throw new Error("DUPLICATE_KEY");
      keys.add(key);
    }
  }
  return body;
}

async function readResponse(response: Response, limit: number, signal: AbortSignal): Promise<TransportResult> {
  const httpStatus = response.status;
  if (httpStatus >= 400 && httpStatus < 500) {
    void response.body?.cancel().catch(() => {});
    return { status: "HTTP_REJECTED", httpStatus };
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return { status: "OUTCOME_UNKNOWN", reason: "HTTP_STATUS", httpStatus };
  }
  const reader = response.body?.getReader();
  if (!reader) return { status: "OUTCOME_UNKNOWN", reason: "INVALID_JSON", httpStatus };

  const cancelReader = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancelReader, { once: true });
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        cancelReader();
        return { status: "OUTCOME_UNKNOWN", reason: "RESPONSE_TOO_LARGE", httpStatus };
      }
      if (value.byteLength > 0) chunks.push(value);
    }
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
      return { status: "RECEIVED", httpStatus, body: parseResponse(text) };
    } catch {
      return { status: "OUTCOME_UNKNOWN", reason: "INVALID_JSON", httpStatus };
    }
  } finally {
    signal.removeEventListener("abort", cancelReader);
    reader.releaseLock();
  }
}

/** The caller supplies the transport. The offline harness passes only a mock.
 * At most one dispatch; the deadline also covers waiting for the final body byte. */
export async function postDecisionJson(options: DecisionPostOptions): Promise<TransportResult> {
  const { provider, apiKey, signal, timeoutMs = TIMEOUT_MS, maxResponseBytes = MAX_RESPONSE_BYTES } = options;
  if (!Object.hasOwn(endpoints, provider) || typeof options.fetch !== "function" ||
      typeof apiKey !== "string" || !/^[!-~]+$/.test(apiKey) ||
      !inLimit(timeoutMs, TIMEOUT_MS) || !inLimit(maxResponseBytes, MAX_RESPONSE_BYTES)) {
    return { status: "NOT_DISPATCHED", reason: "INVALID_CONFIGURATION" };
  }
  let body: string;
  try {
    body = JSON.stringify(options.body);
    if (!body || Buffer.byteLength(body) > MAX_REQUEST_BYTES)
      return { status: "NOT_DISPATCHED", reason: "INVALID_BODY" };
  } catch {
    return { status: "NOT_DISPATCHED", reason: "INVALID_BODY" };
  }
  if (signal?.aborted) return { status: "NOT_DISPATCHED", reason: "ABORTED" };

  const controller = new AbortController();
  let httpStatus: number | undefined;
  const unknown = (reason: UnknownReason): TransportResult =>
    ({ status: "OUTCOME_UNKNOWN", reason, ...(httpStatus === undefined ? {} : { httpStatus }) });
  const abort = () => controller.abort("ABORTED");
  signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(() => controller.abort("TIMEOUT"), timeoutMs);
  const interrupted = new Promise<TransportResult>((resolve) => {
    controller.signal.addEventListener("abort", () => resolve(unknown(controller.signal.reason)), { once: true });
  });
  async function send(): Promise<TransportResult> {
    const headers: Record<string, string> = { "accept": "application/json", "content-type": "application/json" };
    if (provider === "google") headers["x-goog-api-key"] = apiKey;
    else headers.authorization = `Bearer ${apiKey}`;
    const response = await options.fetch(endpoints[provider], {
      method: "POST", headers, body, redirect: "error", signal: controller.signal,
    });
    if (controller.signal.aborted) {
      void response.body?.cancel().catch(() => {});
      return unknown(controller.signal.reason);
    }
    httpStatus = response.status;
    return readResponse(response, maxResponseBytes, controller.signal);
  }
  try {
    return await Promise.race([interrupted, send()]);
  } catch {
    return unknown("NETWORK_ERROR");
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}
