import { normalizeDecisionUsage } from './accounting.ts';
import type { DecisionAdapter, DecisionProvider, DecisionRequest, DecisionResult } from './contract.ts';
import { googleAdapter } from './google.ts';
import { jevAdapter } from './jev.ts';
import { openaiAdapter } from './openai.ts';
import { postDecisionJson } from './transport.ts';
import { AnswerSetError, record, validateRequest } from './validation.ts';

export type { DecisionAdapter, DecisionRequest, DecisionResult } from './contract.ts';

/** An offline copy of the names returned by Jev GET /v1/models. Never fetched here. */
export interface JevModelCatalog {
  models: readonly { name: string }[];
}

export interface DecisionOptions {
  apiKey: string;
  fetch: typeof fetch;
  jevModelCatalog?: JevModelCatalog;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

function modelId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(value);
}

export function selectDecisionAdapter(provider: DecisionProvider, model: string | null, catalog?: JevModelCatalog): DecisionAdapter | null {
  switch (provider) {
    case 'openai': return model === 'gpt-6-luna' ? openaiAdapter : null;
    case 'google': return model === 'gemini-decision-1' ? googleAdapter : null;
    case 'jev': {
      if (!modelId(model) || model === 'jev-preview' || /(?:^|[-_./:])latest(?:$|[-_./:])/i.test(model) || !Array.isArray(catalog?.models)) return null;
      const entries = catalog.models;
      return entries.filter(entry => entry?.name === model).length === 1 ? jevAdapter : null;
    }
    default: return null;
  }
}

/** Node-only. The standalone comparison injects a mock transport and a synthetic key. */
export async function evaluateDecision(request: DecisionRequest, options: DecisionOptions): Promise<DecisionResult> {
  const base: DecisionResult = {
    status: 'NOT_DISPATCHED', provider: null, requestedModel: null, responseModel: null, usage: null,
    answers: [], answerIssues: [], reason: null, httpStatus: null, provenance: 'injected-transport',
  };
  // Snapshot once so selection, POST and decoding all see the same model and questions.
  let snapshot: DecisionRequest;
  try {
    snapshot = structuredClone(request);
  } catch {
    return { ...base, reason: 'INVALID_REQUEST' };
  }
  const provider = snapshot?.provider;
  if (provider !== 'openai' && provider !== 'google' && provider !== 'jev') return { ...base, reason: 'UNSUPPORTED_PROVIDER' };
  base.provider = provider;
  base.requestedModel = modelId(snapshot.model) ? snapshot.model : null;
  base.usage = normalizeDecisionUsage(provider, undefined);
  const adapter = selectDecisionAdapter(provider, base.requestedModel, options?.jevModelCatalog);
  if (!adapter) return { ...base, reason: 'MODEL_NOT_ALLOWED' };

  let body: unknown;
  try {
    validateRequest(snapshot);
    body = adapter.encode(snapshot);
  } catch {
    return { ...base, reason: 'INVALID_REQUEST' };
  }
  const response = await postDecisionJson({ ...options, provider, body });
  if (response.status !== 'RECEIVED') {
    return {
      ...base, status: response.status,
      httpStatus: 'httpStatus' in response ? response.httpStatus ?? null : null,
      reason: 'reason' in response ? response.reason : 'HTTP_REJECTED',
    };
  }
  base.httpStatus = response.httpStatus;
  try {
    const envelope = record(response.body);
    // An invalid answer may still carry evidence of consumed tokens. Withhold the
    // requested SKU's quote when a required response model is absent or contradicts it.
    base.usage = normalizeDecisionUsage(provider, envelope.usage);
    if (provider !== 'google' || Object.hasOwn(envelope, 'model')) {
      const reported = envelope.model;
      if (reported !== base.requestedModel) {
        base.usage = { ...base.usage, status: 'unavailable', reason: 'UNVERIFIED_MODEL' };
        // Never reflect an untrusted identifier which embeds the authentication header value.
        base.responseModel = modelId(reported) && !reported.includes(options.apiKey) ? reported : null;
        return { ...base, status: 'INVALID_RESPONSE', reason: reported === undefined ? 'MISSING_RESPONSE_MODEL' : 'RESPONSE_MODEL_MISMATCH' };
      }
      base.responseModel = base.requestedModel;
    }
    const decoded = adapter.decode(snapshot, envelope);
    if (decoded.refused) {
      return { ...base, status: 'REFUSED', answers: decoded.answers, reason: 'PROVIDER_REFUSAL' };
    }
    if (base.usage.status !== 'complete') {
      return { ...base, status: 'INVALID_RESPONSE', reason: base.usage.reason };
    }
    return {
      ...base, status: 'COMPLETED', answers: decoded.answers, responseModel: decoded.responseModel,
      reason: decoded.responseModel === null ? 'RESPONSE_MODEL_NOT_REPORTED' : null,
    };
  } catch (error) {
    if (error instanceof AnswerSetError) {
      return { ...base, status: 'INVALID_RESPONSE', answerIssues: error.issues, reason: 'INVALID_ANSWER_SET' };
    }
    return { ...base, status: 'INVALID_RESPONSE', reason: 'INVALID_ANSWERS_OR_ENVELOPE' };
  }
}
