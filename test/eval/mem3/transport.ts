import { EvaluationControlError, type EvaluationLedger, type StopReason, type TransportObservation } from "./budget.ts";

export const TRANSPORT_VERSION = "mem3-gemini-v1beta-observer-v1";
/** The endpoint's HTTP status is sufficient here: no error message, headers, key or body is stored. */
export function classifyHttpStatus(status: number): StopReason | undefined {
  if (status >= 200 && status <= 299) return undefined;
  if (status === 402) return "PAYMENT_REQUIRED";
  if (status === 429) return "RATE_OR_QUOTA_LIMIT";
  if (status === 401 || status === 403) return "AUTHENTICATION_REJECTED";
  if (status === 400 || status === 404 || status === 422) return "MODEL_OR_INPUT_REJECTED";
  if (status >= 500 || status === 408 || status === 504) return "TRANSPORT_OUTCOME_UNKNOWN";
  return "PROVIDER_REJECTED";
}
export function createObservedFetch(options: {
  ledger: EvaluationLedger;
  unitId: string;
  fetch?: typeof fetch;
  providerKind?: TransportObservation["providerKind"];
}): typeof fetch {
  const transport = options.fetch ?? globalThis.fetch;
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    // Resolve only to validate the known endpoint. URLs and init are never persisted.
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== "https:" || url.hostname !== "generativelanguage.googleapis.com" || url.port || url.search || url.hash || url.username || url.password ||
      !/^\/v1beta\/models\/[A-Za-z0-9._-]+:(?:generateContent|embedContent)$/.test(url.pathname)) throw new EvaluationControlError("UNEXPECTED_PROVIDER_ENDPOINT");
    const kind = options.providerKind ?? (url.pathname.endsWith(":embedContent") ? "embedding" : "generation");
    const event = options.ledger.beginTransport(options.unitId, kind);
    let response: Response;
    try { response = await transport(input, init); }
    catch {
      options.ledger.observeTransport(event.transportId, { outcomeUnknown: true, reason: "TRANSPORT_OUTCOME_UNKNOWN" });
      // Do not attach the original exception; it can contain the URL, body or credentials.
      throw new EvaluationControlError("TRANSPORT_OUTCOME_UNKNOWN");
    }
    const reason = classifyHttpStatus(response.status);
    options.ledger.observeTransport(event.transportId, { httpStatus: response.status, reason,
      outcomeUnknown: reason === "TRANSPORT_OUTCOME_UNKNOWN" });
    // Preserve the adapter's own REJECTED/OUTCOME_UNKNOWN and Usage semantics.
    return response;
  }) as typeof fetch;
}
