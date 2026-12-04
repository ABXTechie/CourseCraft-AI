# Testing CourseCraft AI

## Running the tests

```bash
cd server
npm test            # 116 automated tests, ~3s, no API keys or LLM calls needed
npm run test:live   # 1 real end-to-end generation with the LLM providers in .env (costs a few calls)
```

Requirements: Node 22.3+ and a MongoDB server. Tests use `mongodb://127.0.0.1:27017` by default
(override with `MONGO_TEST_URI`) and create/drop their own `coursecraft_test_*` databases.

Tools: Node's built-in test runner (`node:test`) - no test framework dependencies.
LLM providers are replaced by fakes (module mocks and a stubbed `fetch`) so tests are fast, free and deterministic.

| File | Covers |
|---|---|
| `tests/askLLM.test.js` | retries + backoff, timeouts, error classification, malformed JSON, provider fallback, config validation |
| `tests/prompts.test.js` | prompt-chaining context in prompts, outline/lesson validators |
| `tests/model.test.js` | Course schema defaults, validation, hidden fields, indexes (TTL) |
| `tests/generateCourse.test.js` | two-stage workflow, saving each lesson immediately, partial failures, early stop, retry, restart recovery |
| `tests/api.test.js` | every HTTP endpoint end-to-end (real Express app + test DB), edit tokens, rate limits, CORS |
| `tests/live/liveGeneration.smoke.js` | one real course generated with the real LLM |

## Required test checklist

| # | Scenario | How it's verified |
|---|---|---|
| 1 | Successful course generation | `generateCourse.test.js` "successful generation"; `api.test.js` create; `npm run test:live` (real LLM) |
| 2 | Empty topic | `api.test.js` empty / whitespace-only topic -> 400; frontend form validation (manual, browser) |
| 3 | Invalid topic input | `api.test.js` number, array, too short/long, no letters, invalid JSON, >10kb; gibberish rejected by the model -> `failed` with reason |
| 4 | LLM API failure | `askLLM.test.js` 401/404/429/500/network; `api.test.js` "LLM down -> safe message" |
| 5 | Malformed JSON response | `askLLM.test.js` malformed JSON, missing fields, Groq schema rejection, cut-off output -> retried; `parseJSON` cases |
| 6 | Request timeout | `askLLM.test.js` request aborted after `LLM_TIMEOUT_MS`, retried, then 504 |
| 7 | One lesson failing while previous lessons remain saved | `generateCourse.test.js` "one lesson fails" + "saved as soon as it's generated" |
| 8 | Retrying only the failed lesson | `generateCourse.test.js` + `api.test.js` retry (1 LLM call, other lessons and progress unchanged, double-click -> one retry) |
| 9 | Reopening an existing course | `api.test.js` "reopening a course"; browser: reload keeps quiz results and completion |
| 10 | My Courses retrieving localStorage IDs | `api.test.js` `GET /api/courses?ids=`; browser: My Courses page (manual) |
| 11 | Handling missing course IDs | `api.test.js` missing ids reported; browser: stale id auto-removed with a notice (manual) |
| 12 | Polling updating the frontend | `api.test.js` lessons appear one by one; browser: status updates live, 2s cadence, max 1 request in flight (manual) |
| 13 | Polling stopping after completion | browser: 0 requests after a terminal state and after leaving the page (manual) |
| 14 | Invalid MongoDB ID | `api.test.js` malformed id -> 400, unknown id -> 404; invalid ids in list -> 400 |
| 15 | Invalid lesson index | `api.test.js` `9`, `-1`, `1.5`, `abc`, `4`, `01e0` -> 400; index beyond course -> 404 |
| 16 | Quiz answer validation | `api.test.js` wrong length, out of range, non-integer, missing -> 400; not-generated lesson -> 409 |
| 17 | Persisting quiz scores | `api.test.js` score computed server-side, persisted, answers revealed only after submission; double submit -> exactly one saved |
| 18 | Persisting lesson completion | `api.test.js` completion toggled and persisted; extra fields ignored |
| 19 | Rate limiting | `api.test.js` 11th course/hour -> 429, 21st retry/hour -> 429, other IPs unaffected, reads unaffected |
| 20 | Deleting courses | `api.test.js` delete -> 204, then 404 and reported missing; without token -> 403 |

"Manual" items are frontend behaviour checked in the browser during development (Milestone 3).
