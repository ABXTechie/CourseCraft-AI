// askLLM - the ONLY file that knows which LLM providers we use.
//
// Callers pass a prompt + a JSON schema and get back a validated JS object,
// or a meaningful LLMError. Everything provider-specific (SDKs, error shapes,
// structured-output options) stays in this file.
//
// Providers are chosen in .env:
//   LLM_PROVIDER=gemini            primary   (gemini | claude | groq)
//   LLM_FALLBACK_PROVIDER=groq     optional backup, used only if the primary fails

import { GoogleGenAI } from "@google/genai";
import Anthropic from "@anthropic-ai/sdk";

const PROVIDERS = {
  gemini: { keyVar: "GEMINI_API_KEY", modelVar: "GEMINI_MODEL", defaultModel: "gemini-3.5-flash-lite" },
  claude: { keyVar: "ANTHROPIC_API_KEY", modelVar: "CLAUDE_MODEL", defaultModel: "claude-haiku-5-5" },
  groq: { keyVar: "GROQ_API_KEY", modelVar: "GROQ_MODEL", defaultModel: "openai/gpt-oss-120b" },
};

const RETRY_DELAYS_MS = [2000, 4000, 8000]; // exponential backoff: 2s, 4s, 8s

// Tests set LLM_RETRY_DELAY_SCALE=0.001 so the backoff takes milliseconds
// instead of seconds. Unset in real use (scale 1).
const retryDelay = (attempt) => RETRY_DELAYS_MS[attempt] * (Number(process.env.LLM_RETRY_DELAY_SCALE) || 1);

// With a backup configured, the primary gets only one retry before we switch:
// a healthy second provider is faster than waiting out the primary's backoff.
const PRIMARY_RETRIES_WITH_FALLBACK = 1;

// ---------------------------------------------------------------------------
// Error type. `retryable` tells the retry loop whether trying again can help.
// ---------------------------------------------------------------------------
export class LLMError extends Error {
  constructor(message, { retryable = false, statusCode = 502, cause } = {}) {
    super(message);
    this.name = "LLMError";
    this.retryable = retryable;
    this.statusCode = statusCode; // what our API should answer if this surfaces
    if (cause) this.cause = cause;
  }
}

// ---------------------------------------------------------------------------
// Configuration - validated once at startup (called from server.js).
// ---------------------------------------------------------------------------
function readProvider(envVar, fallbackName) {
  const name = (process.env[envVar] || fallbackName || "").trim().toLowerCase();
  if (!name) return null;
  const spec = PROVIDERS[name];
  if (!spec) {
    throw new Error(`${envVar} must be one of: ${Object.keys(PROVIDERS).join(", ")} (got "${name}")`);
  }
  const apiKey = process.env[spec.keyVar]?.trim();
  if (!apiKey) throw new Error(`${spec.keyVar} is required when ${envVar}=${name}`);
  return { provider: name, apiKey, model: process.env[spec.modelVar]?.trim() || spec.defaultModel };
}

export function getLLMConfig() {
  const primary = readProvider("LLM_PROVIDER", "gemini");
  let fallback = readProvider("LLM_FALLBACK_PROVIDER", null);
  if (fallback && fallback.provider === primary.provider) fallback = null; // a backup must be different
  return { primary, fallback, timeoutMs: Number(process.env.LLM_TIMEOUT_MS) || 60000 };
}

// SDK clients are created lazily and reused (one HTTP agent per provider).
const clients = {};
function getClient(config) {
  if (clients[config.provider]) return clients[config.provider];
  if (config.provider === "gemini") {
    clients.gemini = new GoogleGenAI({
      apiKey: config.apiKey,
      // Turn off the SDK's own retries - askLLM owns the retry policy.
      httpOptions: { retryOptions: { attempts: 1 } },
    });
  } else if (config.provider === "claude") {
    clients.claude = new Anthropic({ apiKey: config.apiKey, maxRetries: 0 });
  }
  return clients[config.provider];
}

// ---------------------------------------------------------------------------
// Provider calls. Each returns the raw text the model produced.
// ---------------------------------------------------------------------------
async function callGemini(config, prompt, schema, signal) {
  const response = await getClient(config).models.generateContent({
    model: config.model,
    contents: prompt,
    config: {
      responseMimeType: "application/json", // structured output
      responseJsonSchema: schema, // model is constrained to this schema
      temperature: 0.7,
      abortSignal: signal,
    },
  });

  const finishReason = response.candidates?.[0]?.finishReason;
  if (finishReason === "MAX_TOKENS") {
    throw new LLMError("Gemini response was cut off (max tokens)", { retryable: true });
  }
  if (finishReason && !["STOP", "FINISH_REASON_UNSPECIFIED"].includes(finishReason)) {
    // SAFETY, RECITATION, BLOCKLIST... asking again with the same prompt won't help.
    throw new LLMError(`Gemini stopped generating: ${finishReason}`, { retryable: false, statusCode: 422 });
  }
  return response.text;
}

async function callClaude(config, prompt, schema, signal) {
  const response = await getClient(config).messages.create(
    {
      model: config.model,
      max_tokens: 16000,
      messages: [{ role: "user", content: prompt }],
      output_config: {
        effort: "medium",
        format: { type: "json_schema", schema }, // structured output
      },
    },
    { signal }
  );

  if (response.stop_reason === "refusal") {
    throw new LLMError("Claude declined to generate this content", { retryable: false, statusCode: 422 });
  }
  if (response.stop_reason === "max_tokens") {
    throw new LLMError("Claude response was cut off (max tokens)", { retryable: true });
  }
  return response.content.find((block) => block.type === "text")?.text;
}

// Groq exposes an OpenAI-compatible REST API, so a plain fetch is enough -
// no extra SDK dependency.
async function callGroq(config, prompt, schema, signal) {
  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: config.model,
      messages: [{ role: "user", content: prompt }],
      temperature: 0.7,
      // strict structured output: the response must match the schema
      response_format: { type: "json_schema", json_schema: { name: "response", strict: true, schema } },
    }),
    signal,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    // Same shape the SDKs throw, so classifyError handles every provider alike.
    const err = new Error(data.error?.message || `Groq HTTP ${response.status}`);
    err.status = response.status;
    throw err;
  }

  const choice = data.choices?.[0];
  if (choice?.finish_reason === "length") {
    throw new LLMError("Groq response was cut off (max tokens)", { retryable: true });
  }
  return choice?.message?.content;
}

const CALLERS = { gemini: callGemini, claude: callClaude, groq: callGroq };

// ---------------------------------------------------------------------------
// Translate provider errors into LLMError with a retry decision.
// ---------------------------------------------------------------------------
function classifyError(err, provider, timedOut) {
  if (err instanceof LLMError) return err;

  if (timedOut) {
    return new LLMError("LLM request timed out", { retryable: true, statusCode: 504, cause: err });
  }

  const status = err?.status ?? err?.code;
  const message = String(err?.message || "");

  // Invalid / unauthorised key: never retry. (Gemini reports a bad key as 400 API_KEY_INVALID.)
  if (status === 401 || status === 403 || /API_KEY_INVALID|API key not valid/i.test(message)) {
    return new LLMError(`${provider} API key is invalid or lacks permission`, { retryable: false, statusCode: 502, cause: err });
  }

  if (status === 429) {
    // Per-minute limits recover in seconds (retry); per-day limits don't
    // recover until tomorrow (don't retry).
    const daily = /per ?day|PerDay|daily|\(TPD\)|\(RPD\)/i.test(message);
    return new LLMError(
      daily ? "Daily AI quota exhausted. Please try again tomorrow." : "AI rate limit reached. Please try again shortly.",
      { retryable: !daily, statusCode: 429, cause: err }
    );
  }

  // Claude out of credits comes back as 400 "credit balance is too low".
  if (status === 402 || /credit balance/i.test(message)) {
    return new LLMError("AI provider credit is exhausted", { retryable: false, statusCode: 503, cause: err });
  }

  // Groq rejects output that breaks the schema with a 400 - that's malformed
  // model output, not a bad request, so another attempt can succeed.
  if (status === 400 && /Failed to validate JSON|json_validate_failed/i.test(message)) {
    return new LLMError("LLM returned JSON that doesn't match the schema", { retryable: true, cause: err });
  }

  if (status === 400 || status === 404) {
    // Bad request or unknown model name - a config/code problem, retrying won't fix it.
    return new LLMError(`LLM request rejected (${status}): ${message.slice(0, 200)}`, { retryable: false, statusCode: 502, cause: err });
  }

  if (typeof status === "number" && status >= 500) {
    // 500/502/503, Claude 529 "overloaded" - transient server trouble.
    return new LLMError(`${provider} service error (${status})`, { retryable: true, statusCode: 503, cause: err });
  }

  // No HTTP status: network failure (DNS, reset, offline) - usually transient.
  return new LLMError(`Could not reach ${provider}: ${message.slice(0, 200)}`, { retryable: true, statusCode: 503, cause: err });
}

// ---------------------------------------------------------------------------
// Parse + validate the model's text output.
// ---------------------------------------------------------------------------
// Exported only so the malformed-JSON handling can be tested directly.
export function parseJSON(text) {
  if (!text || !text.trim()) {
    throw new LLMError("LLM returned an empty response", { retryable: true });
  }
  // Structured output should give bare JSON, but strip ``` fences defensively.
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(cleaned);
  } catch {
    throw new LLMError("LLM returned malformed JSON", { retryable: true });
  }
}

function checkRequiredFields(data, schema) {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new LLMError("LLM JSON is not an object", { retryable: true });
  }
  const missing = (schema.required || []).filter(
    (field) => data[field] === undefined || data[field] === null
  );
  if (missing.length > 0) {
    throw new LLMError(`LLM JSON is missing required fields: ${missing.join(", ")}`, { retryable: true });
  }
}

// ---------------------------------------------------------------------------
// One provider, with retries + exponential backoff.
// ---------------------------------------------------------------------------
async function askProvider(config, timeoutMs, prompt, { schema, validate, retries, label }) {
  const call = CALLERS[config.provider];
  const maxRetries = Math.min(retries, RETRY_DELAYS_MS.length);
  const name = `${config.provider}/${config.model}`;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const tag = attempt === 0 ? "initial attempt" : `retry ${attempt}/${maxRetries}`;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const startedAt = Date.now();
    try {
      const text = await call(config, prompt, schema, controller.signal);
      const data = parseJSON(text);
      checkRequiredFields(data, schema);
      if (validate) {
        try {
          validate(data);
        } catch (err) {
          throw new LLMError(`LLM output failed validation: ${err.message}`, { retryable: true });
        }
      }
      console.log(`[askLLM] ${label}: ${tag} succeeded via ${name} in ${Date.now() - startedAt}ms`);
      return data;
    } catch (rawErr) {
      const err = classifyError(rawErr, config.provider, timedOut);
      const canRetry = err.retryable && attempt < maxRetries;
      console.warn(
        `[askLLM] ${label}: ${tag} via ${name} failed after ${Date.now() - startedAt}ms - ${err.message}` +
          (canRetry ? ` (retrying in ${retryDelay(attempt) / 1000}s)` : " (giving up)")
      );
      if (!canRetry) throw err;
      await new Promise((resolve) => setTimeout(resolve, retryDelay(attempt)));
    } finally {
      clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------------------
// Public helper
//   prompt   - the full prompt text
//   schema   - JSON Schema the response must follow (top-level `required` is enforced)
//   validate - optional extra check; throw an Error to reject the output (it will be retried)
//   retries  - retries AFTER the initial attempt (default 3 => up to 4 calls)
//   label    - short name for logs, e.g. "outline" or "lesson 2"
//
// Primary provider first; if it fails for any provider-side reason (outage,
// quota, timeout, bad output) and a fallback is configured, the same request
// goes to the fallback provider with its own full retry budget.
// ---------------------------------------------------------------------------
export async function askLLM(prompt, { schema, validate, retries = 3, label = "llm" } = {}) {
  if (!schema) throw new Error("askLLM requires a JSON schema");

  const { primary, fallback, timeoutMs } = getLLMConfig();
  const options = { schema, validate, label };

  try {
    return await askProvider(primary, timeoutMs, prompt, {
      ...options,
      retries: fallback ? Math.min(retries, PRIMARY_RETRIES_WITH_FALLBACK) : retries,
    });
  } catch (err) {
    // 422 = the content itself was declined; another provider shouldn't be used to get around that.
    if (!fallback || err.statusCode === 422) throw err;
    console.warn(`[askLLM] ${label}: ${primary.provider} failed (${err.message}) - falling back to ${fallback.provider}`);
    return askProvider(fallback, timeoutMs, prompt, { ...options, retries });
  }
}
