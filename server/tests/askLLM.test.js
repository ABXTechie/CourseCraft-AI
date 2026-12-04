// askLLM: retries, backoff, timeouts, error classification, JSON handling and
// provider fallback. A stubbed global fetch plays the LLM providers, so these
// tests make no network calls. (Groq is called with fetch directly; the Gemini
// SDK also uses fetch under the hood.)

import { describe, test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { askLLM, getLLMConfig, parseJSON, LLMError } from "../utils/askLLM.js";
import { silenceLogs } from "./helpers.js";

const SCHEMA = {
  type: "object",
  properties: { title: { type: "string" }, count: { type: "integer" } },
  required: ["title", "count"],
  additionalProperties: false,
};

// ---- Fake provider responses ---------------------------------------------
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const groqOk = (content, finish_reason = "stop") => json({ choices: [{ message: { content }, finish_reason }] });
const groqError = (status, message) => json({ error: { message } }, status);

const geminiOk = (text, finishReason = "STOP") =>
  json({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason }] });
const geminiError = (code, message) => json({ error: { code, message, status: "UNAVAILABLE" } }, code);

// Waits until aborted by askLLM's timeout, like a provider that never answers.
const hang = (init) =>
  new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });

// Routes each fetch to a per-provider queue of responses.
function stubProviders({ groq = [], gemini = [] }) {
  const calls = { groq: 0, gemini: 0, groqBodies: [] };
  mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const provider = url.includes("groq.com") ? "groq" : "gemini";
    const queue = provider === "groq" ? groq : gemini;
    if (provider === "groq" && init.body) calls.groqBodies.push(JSON.parse(init.body));
    const step = queue[Math.min(calls[provider], queue.length - 1)];
    calls[provider]++;
    if (!step) throw new Error(`unexpected ${provider} call`);
    return typeof step === "function" ? step(init) : step.clone();
  });
  return calls;
}

function useEnv(vars) {
  for (const key of ["LLM_PROVIDER", "LLM_FALLBACK_PROVIDER", "GEMINI_API_KEY", "GROQ_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_MODEL", "GROQ_MODEL"]) {
    delete process.env[key];
  }
  Object.assign(process.env, { LLM_RETRY_DELAY_SCALE: "0.001", LLM_TIMEOUT_MS: "100" }, vars);
}

const GROQ_ONLY = { LLM_PROVIDER: "groq", GROQ_API_KEY: "test-key" };
const GEMINI_THEN_GROQ = { LLM_PROVIDER: "gemini", GEMINI_API_KEY: "test-gemini", LLM_FALLBACK_PROVIDER: "groq", GROQ_API_KEY: "test-key" };

beforeEach(() => {
  mock.restoreAll();
  silenceLogs(mock);
});

// ---------------------------------------------------------------------------
describe("askLLM - success and structured output", () => {
  test("returns parsed, validated JSON", async () => {
    useEnv(GROQ_ONLY);
    const calls = stubProviders({ groq: [groqOk('{"title":"Hi","count":2}')] });
    const out = await askLLM("prompt", { schema: SCHEMA });
    assert.deepEqual(out, { title: "Hi", count: 2 });
    assert.equal(calls.groq, 1);
  });

  test("asks the provider for strict schema-constrained JSON", async () => {
    useEnv(GROQ_ONLY);
    const calls = stubProviders({ groq: [groqOk('{"title":"Hi","count":2}')] });
    await askLLM("prompt", { schema: SCHEMA });
    const format = calls.groqBodies[0].response_format;
    assert.equal(format.type, "json_schema");
    assert.equal(format.json_schema.strict, true);
    assert.deepEqual(format.json_schema.schema, SCHEMA);
  });

  test("requires a schema", async () => {
    useEnv(GROQ_ONLY);
    await assert.rejects(askLLM("prompt", {}), /requires a JSON schema/);
  });
});

// ---------------------------------------------------------------------------
describe("askLLM - malformed output is retried", () => {
  test("malformed JSON, then valid JSON -> succeeds on retry", async () => {
    useEnv(GROQ_ONLY);
    const calls = stubProviders({ groq: [groqOk('{"title": "Hi",'), groqOk('{"title":"Hi","count":1}')] });
    const out = await askLLM("prompt", { schema: SCHEMA });
    assert.equal(out.count, 1);
    assert.equal(calls.groq, 2);
  });

  test("missing required field is retried", async () => {
    useEnv(GROQ_ONLY);
    const calls = stubProviders({ groq: [groqOk('{"title":"Hi"}'), groqOk('{"title":"Hi","count":3}')] });
    await askLLM("prompt", { schema: SCHEMA });
    assert.equal(calls.groq, 2);
  });

  test("validate() rejection: initial attempt + 3 retries, then a retryable LLMError", async () => {
    useEnv(GROQ_ONLY);
    const calls = stubProviders({ groq: [groqOk('{"title":"Hi","count":1}')] });
    await assert.rejects(
      askLLM("prompt", { schema: SCHEMA, validate: () => { throw new Error("needs 4 lessons"); } }),
      (err) => err instanceof LLMError && err.retryable && /needs 4 lessons/.test(err.message)
    );
    assert.equal(calls.groq, 4);
  });

  test("Groq 400 'Failed to validate JSON' counts as bad output and is retried", async () => {
    useEnv(GROQ_ONLY);
    const calls = stubProviders({ groq: [groqError(400, "Failed to validate JSON. Please adjust your prompt."), groqOk('{"title":"Hi","count":1}')] });
    await askLLM("prompt", { schema: SCHEMA });
    assert.equal(calls.groq, 2);
  });

  test("response cut off at max tokens is retried", async () => {
    useEnv(GROQ_ONLY);
    const calls = stubProviders({ groq: [groqOk('{"title":"Hi"', "length"), groqOk('{"title":"Hi","count":1}')] });
    await askLLM("prompt", { schema: SCHEMA });
    assert.equal(calls.groq, 2);
  });
});

// ---------------------------------------------------------------------------
describe("askLLM - API failures", () => {
  test("invalid API key (401) is NOT retried", async () => {
    useEnv(GROQ_ONLY);
    const calls = stubProviders({ groq: [groqError(401, "Invalid API Key")] });
    await assert.rejects(askLLM("prompt", { schema: SCHEMA }), (err) => !err.retryable && /API key is invalid/.test(err.message));
    assert.equal(calls.groq, 1);
  });

  test("unknown model (404) is NOT retried", async () => {
    useEnv(GROQ_ONLY);
    const calls = stubProviders({ groq: [groqError(404, "model not found")] });
    await assert.rejects(askLLM("prompt", { schema: SCHEMA }), (err) => !err.retryable);
    assert.equal(calls.groq, 1);
  });

  test("server error (500) is retried 3 times, then gives up", async () => {
    useEnv(GROQ_ONLY);
    const calls = stubProviders({ groq: [groqError(500, "internal")] });
    await assert.rejects(askLLM("prompt", { schema: SCHEMA }), (err) => err.retryable && err.statusCode === 503);
    assert.equal(calls.groq, 4);
  });

  test("per-minute rate limit (429) is retried", async () => {
    useEnv(GROQ_ONLY);
    const calls = stubProviders({ groq: [groqError(429, "Rate limit reached on requests per minute (RPM)"), groqOk('{"title":"Hi","count":1}')] });
    await askLLM("prompt", { schema: SCHEMA });
    assert.equal(calls.groq, 2);
  });

  test("daily quota (429 per day) is NOT retried and says so", async () => {
    useEnv(GROQ_ONLY);
    const calls = stubProviders({ groq: [groqError(429, "Rate limit reached on tokens per day (TPD)")] });
    await assert.rejects(askLLM("prompt", { schema: SCHEMA }), (err) => err.statusCode === 429 && !err.retryable && /Daily AI quota/.test(err.message));
    assert.equal(calls.groq, 1);
  });

  test("network failure (no HTTP response) is retried", async () => {
    useEnv(GROQ_ONLY);
    let n = 0;
    mock.method(globalThis, "fetch", async () => {
      if (n++ === 0) throw new TypeError("fetch failed");
      return groqOk('{"title":"Hi","count":1}');
    });
    await askLLM("prompt", { schema: SCHEMA });
    assert.equal(n, 2);
  });

  test("request timeout: aborted, retried, then a 504 LLMError", async () => {
    useEnv(GROQ_ONLY);
    const calls = stubProviders({ groq: [hang] });
    const started = Date.now();
    await assert.rejects(askLLM("prompt", { schema: SCHEMA }), (err) => err.statusCode === 504 && /timed out/.test(err.message));
    assert.equal(calls.groq, 4);
    assert.ok(Date.now() - started < 3000, "timeouts must abort the request, not wait forever");
  });
});

// ---------------------------------------------------------------------------
describe("askLLM - provider fallback", () => {
  test("primary overloaded -> 1 retry on primary, then the fallback answers", async () => {
    useEnv(GEMINI_THEN_GROQ);
    const calls = stubProviders({ gemini: [geminiError(503, "The model is overloaded")], groq: [groqOk('{"title":"From Groq","count":1}')] });
    const out = await askLLM("prompt", { schema: SCHEMA });
    assert.equal(out.title, "From Groq");
    assert.equal(calls.gemini, 2);
    assert.equal(calls.groq, 1);
  });

  test("primary healthy -> fallback never called", async () => {
    useEnv(GEMINI_THEN_GROQ);
    const calls = stubProviders({ gemini: [geminiOk('{"title":"From Gemini","count":1}')], groq: [] });
    const out = await askLLM("prompt", { schema: SCHEMA });
    assert.equal(out.title, "From Gemini");
    assert.equal(calls.groq, 0);
  });

  test("content declined by the primary (422) does NOT fall back", async () => {
    useEnv(GEMINI_THEN_GROQ);
    const calls = stubProviders({ gemini: [geminiOk("{}", "SAFETY")], groq: [] });
    await assert.rejects(askLLM("prompt", { schema: SCHEMA }), (err) => err.statusCode === 422);
    assert.equal(calls.groq, 0);
  });

  test("both providers fail -> the fallback's error surfaces", async () => {
    useEnv(GEMINI_THEN_GROQ);
    stubProviders({ gemini: [geminiError(503, "overloaded")], groq: [groqError(401, "Invalid API Key")] });
    await assert.rejects(askLLM("prompt", { schema: SCHEMA }), /groq API key is invalid/);
  });
});

// ---------------------------------------------------------------------------
describe("parseJSON", () => {
  test("parses plain JSON and strips ``` fences", () => {
    assert.deepEqual(parseJSON('{"a":1}'), { a: 1 });
    assert.deepEqual(parseJSON('```json\n{"a":2}\n```'), { a: 2 });
  });

  test("malformed / chatty / empty output -> retryable LLMError", () => {
    for (const bad of ['{"a": 1,', "Sure! Here is JSON:", "   ", ""]) {
      assert.throws(() => parseJSON(bad), (err) => err instanceof LLMError && err.retryable);
    }
  });
});

describe("getLLMConfig", () => {
  test("unknown provider is rejected", () => {
    useEnv({ LLM_PROVIDER: "openai" });
    assert.throws(() => getLLMConfig(), /LLM_PROVIDER must be one of/);
  });

  test("missing key for the chosen provider is rejected", () => {
    useEnv({ LLM_PROVIDER: "gemini" });
    assert.throws(() => getLLMConfig(), /GEMINI_API_KEY is required/);
  });

  test("missing key for the fallback is rejected", () => {
    useEnv({ LLM_PROVIDER: "gemini", GEMINI_API_KEY: "x", LLM_FALLBACK_PROVIDER: "groq" });
    assert.throws(() => getLLMConfig(), /GROQ_API_KEY is required/);
  });

  test("a fallback identical to the primary is ignored", () => {
    useEnv({ LLM_PROVIDER: "groq", GROQ_API_KEY: "x", LLM_FALLBACK_PROVIDER: "groq" });
    assert.equal(getLLMConfig().fallback, null);
  });

  test("defaults: gemini primary with its default model", () => {
    useEnv({ GEMINI_API_KEY: "x" });
    const { primary, fallback } = getLLMConfig();
    assert.equal(primary.provider, "gemini");
    assert.equal(primary.model, "gemini-3.5-flash-lite");
    assert.equal(fallback, null);
  });
});
