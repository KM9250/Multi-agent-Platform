import assert from "node:assert/strict";
import test from "node:test";
import { postDecisionJson, type DecisionPostOptions } from "../../server/decision-providers/transport";

const body = { model: "mock", questions: [] };
const options: Omit<DecisionPostOptions, "fetch"> = { provider: "openai", apiKey: "mock-header", body };

const endpoints = {
  openai: "https://api.openai.com/v1/decisions",
  google: "https://generativelanguage.googleapis.com/v1beta/decisions",
  jev: "https://api.typesafe.ai/v1/systemone",
} as const;

for (const provider of ["openai", "google", "jev"] as const) {
  test(`${provider}: one JSON POST to the fixed decision endpoint with a header credential`, async () => {
    let calls = 0;
    const result = await postDecisionJson({ ...options, provider, fetch: async (url, init) => {
      calls++;
      assert.equal(url, endpoints[provider]);
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.ok(init.signal instanceof AbortSignal);
      assert.equal(init.body, JSON.stringify(body));
      assert.deepEqual(Object.fromEntries(new Headers(init.headers)), {
        accept: "application/json",
        "content-type": "application/json",
        ...(provider === "google" ? { "x-goog-api-key": options.apiKey } : { authorization: `Bearer ${options.apiKey}` }),
      });
      return Response.json({ ok: true });
    } });
    assert.deepEqual(result, { status: "RECEIVED", body: { ok: true }, httpStatus: 200 });
    assert.equal(calls, 1);
  });
}

test("invalid keys, limits, fetch, provider and bodies are rejected before dispatch", async () => {
  let calls = 0;
  const fetcher = async () => { calls++; return Response.json({}); };
  for (const override of [
    { apiKey: "" }, { apiKey: " " }, { apiKey: "a\r\nb" },
    { timeoutMs: Infinity }, { timeoutMs: 0 }, { timeoutMs: 15_001 },
    { maxResponseBytes: NaN }, { maxResponseBytes: -1 }, { maxResponseBytes: 262_145 },
    { fetch: undefined }, { provider: "toString" },
    { body: 1n }, { body: undefined }, { body: "あ".repeat(22_000) },
  ]) {
    const result = await postDecisionJson({ ...options, fetch: fetcher, ...override } as DecisionPostOptions);
    assert.equal(result.status, "NOT_DISPATCHED");
  }
  assert.equal(calls, 0);
});

test("abort before dispatch and abort while waiting for headers are distinguished", async () => {
  const before = new AbortController();
  before.abort();
  let calls = 0;
  const after = new AbortController();
  let postedSignal: AbortSignal;
  const fetcher: typeof fetch = async (_url, init) => {
    calls++;
    postedSignal = init.signal;
    return new Promise<Response>(() => {});
  };
  assert.deepEqual(await postDecisionJson({ ...options, fetch: fetcher, signal: before.signal }),
    { status: "NOT_DISPATCHED", reason: "ABORTED" });
  assert.equal(calls, 0);
  const dispatched = postDecisionJson({ ...options, fetch: fetcher, signal: after.signal });
  assert.equal(calls, 1);
  after.abort("caller-private-detail");
  assert.deepEqual(await dispatched, { status: "OUTCOME_UNKNOWN", reason: "ABORTED" });
  assert.equal(postedSignal.aborted, true);
});

for (const status of [401, 402, 429, 503, 307]) {
  test(`HTTP ${status}: no retries, no provider body or key in the outcome`, async () => {
    let calls = 0;
    let canceled = false;
    const fetcher = async () => {
      calls++;
      const stream = new ReadableStream({ cancel() { canceled = true; } });
      return new Response(stream, { status });
    };
    const result = await postDecisionJson({ ...options, fetch: fetcher });
    assert.deepEqual(result, status >= 400 && status < 500
      ? { status: "HTTP_REJECTED", httpStatus: status }
      : { status: "OUTCOME_UNKNOWN", reason: "HTTP_STATUS", httpStatus: status });
    assert.equal(calls, 1);
    assert.equal(canceled, true);
  });
}

test("a disconnection before or during body transfer preserves uncertain dispatch", async () => {
  const disconnected: typeof fetch = async () => { throw new Error("error containing mock-header"); };
  const brokenStream = new ReadableStream({
    start(controller) { controller.error(new Error("error containing mock-header")); },
  });
  assert.deepEqual(await postDecisionJson({ ...options, fetch: disconnected }),
    { status: "OUTCOME_UNKNOWN", reason: "NETWORK_ERROR" });
  assert.deepEqual(await postDecisionJson({ ...options, fetch: async () => new Response(brokenStream) }),
    { status: "OUTCOME_UNKNOWN", reason: "NETWORK_ERROR", httpStatus: 200 });
});

test("deadline includes body transfer and cancels an incomplete stream", async () => {
  let canceled = false;
  const fetcher: typeof fetch = async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from("{")); },
    cancel() { canceled = true; },
  }));
  assert.deepEqual(await postDecisionJson({ ...options, timeoutMs: 20, fetch: fetcher }),
    { status: "OUTCOME_UNKNOWN", reason: "TIMEOUT", httpStatus: 200 });
  assert.equal(canceled, true);
});

test("deadline also interrupts a fetch that ignores AbortSignal", async () => {
  let signal: AbortSignal;
  const fetcher: typeof fetch = async (_url, init) => {
    signal = init.signal;
    return new Promise<Response>(() => {});
  };
  assert.deepEqual(await postDecisionJson({ ...options, timeoutMs: 20, fetch: fetcher }),
    { status: "OUTCOME_UNKNOWN", reason: "TIMEOUT" });
  assert.equal(signal.aborted, true);
});

test("counts bytes across chunks even with an understated Content-Length", async () => {
  const bytes = Buffer.from('{"text":"日本語"}');
  const fetcher = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 10));
      controller.enqueue(bytes.subarray(10));
      controller.close();
    },
  }), { headers: { "content-length": "1" } });
  assert.deepEqual(await postDecisionJson({ ...options, maxResponseBytes: bytes.length, fetch: fetcher }),
    { status: "RECEIVED", body: { text: "日本語" }, httpStatus: 200 });
  assert.deepEqual(await postDecisionJson({ ...options, maxResponseBytes: bytes.length - 1, fetch: fetcher }),
    { status: "OUTCOME_UNKNOWN", reason: "RESPONSE_TOO_LARGE", httpStatus: 200 });
});

test("malformed JSON, invalid UTF-8, duplicate raw names and empty bodies are unknown", async () => {
  for (const raw of [
    "invalid-json", "", null, Buffer.from([34, 255, 34]), '{"answers":{"a":1,"a":2}}',
    '{"answers":[{"name":"x","n\\u0061me":"y"}]}',
  ]) {
    assert.deepEqual(await postDecisionJson({ ...options, fetch: async () => new Response(raw) }),
      { status: "OUTCOME_UNKNOWN", reason: "INVALID_JSON", httpStatus: 200 });
  }
});

test("keys in sibling objects and punctuation inside strings are preserved", async () => {
  const record = { answers: [{ name: 'a":{' }, { name: 'b}\\' }], 'a"': "}" };
  assert.deepEqual(await postDecisionJson({ ...options, fetch: async () => Response.json(record) }),
    { status: "RECEIVED", body: record, httpStatus: 200 });
});
