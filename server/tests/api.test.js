// HTTP API end-to-end: the real Express app on a random port, a real test
// database, and a fake LLM so generation finishes instantly.

import { describe, test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { connectTestDb, disconnectTestDb, silenceLogs, waitFor, fakeLesson } from "./helpers.js";
import { installLLMMock } from "./llmMock.js";

const { control, LLMError } = await installLLMMock(mock);
const { createApp } = await import("../app.js");
const { default: Course } = await import("../models/Course.js");

let server;
let baseUrl;
let ipCounter = 0;

// Every test uses its own fake client IP (via X-Forwarded-For, which the app
// trusts because it runs behind a proxy in production) so rate limits from
// one test don't affect another.
const newIp = () => `10.0.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

async function api(method, path, { body, token, ip = "10.255.0.1", headers = {} } = {}) {
  const res = await fetch(baseUrl + path, {
    method,
    headers: {
      "X-Forwarded-For": ip,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { "X-Course-Token": token } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

// Create a course through the API and wait until generation is finished.
async function createReadyCourse(topic = "Operating Systems") {
  const { body } = await api("POST", "/api/courses", { body: { topic }, ip: newIp() });
  await waitFor(async () => (await api("GET", `/api/courses/${body.id}`)).body.status !== "generating");
  return body; // { id, editToken }
}

before(async () => {
  await connectTestDb("api");
  server = createApp().listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await disconnectTestDb();
});

beforeEach(() => {
  control.reset();
  silenceLogs(mock);
});

// ---------------------------------------------------------------------------
describe("POST /api/courses - create + topic validation", () => {
  test("valid topic -> 202 immediately with id and edit token; generation finishes in the background", async () => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const normal = control.handler;
    control.handler = async (label, prompt) => {
      await gate; // hold generation so we can observe the immediate response
      return normal(label, prompt);
    };

    const res = await api("POST", "/api/courses", { body: { topic: "  How does   the Internet work? " }, ip: newIp() });
    assert.equal(res.status, 202);
    assert.match(res.body.id, /^[a-f0-9]{24}$/);
    assert.ok(res.body.editToken.length >= 30);
    assert.equal(res.body.status, "generating");

    const stored = await Course.findById(res.body.id).select("+ownerTokenHash").lean();
    assert.equal(stored.topic, "How does the Internet work?"); // whitespace normalised
    assert.equal(stored.ownerTokenHash.length, 64); // only a SHA-256 hash is stored
    assert.notEqual(stored.ownerTokenHash, res.body.editToken);

    release();
    const done = await waitFor(async () => {
      const r = await api("GET", `/api/courses/${res.body.id}`);
      return r.body.status === "ready" && r.body;
    });
    assert.equal(done.progress.lessonsGenerated, 4);
  });

  const invalid = [
    ["missing topic", {}, /Topic must be text/],
    ["empty topic", { topic: "" }, /Please enter a topic/],
    ["whitespace-only topic", { topic: " \n\t " }, /Please enter a topic/],
    ["number", { topic: 42 }, /Topic must be text/],
    ["array", { topic: ["React"] }, /Topic must be text/],
    ["too short", { topic: "AI" }, /at least 3/],
    ["too long", { topic: "a".repeat(121) }, /at most 120/],
    ["no letters", { topic: "12345 !!" }, /must contain letters/],
  ];
  for (const [name, body, message] of invalid) {
    test(`rejects ${name} with 400`, async () => {
      const res = await api("POST", "/api/courses", { body, ip: newIp() });
      assert.equal(res.status, 400);
      assert.match(res.body.error, message);
    });
  }

  test("invalid JSON body -> 400; body over 10kb -> 413", async () => {
    const bad = await api("POST", "/api/courses", { body: "{bad", ip: newIp() });
    assert.equal(bad.status, 400);
    const big = await api("POST", "/api/courses", { body: { topic: "x".repeat(20000) }, ip: newIp() });
    assert.equal(big.status, 413);
  });

  test("rejected topic (gibberish) -> course ends 'failed' with the reason", async () => {
    control.handler = () => ({ isLearnable: false, reason: "That looks like random letters.", title: "", description: "", lessons: [] });
    const { body } = await api("POST", "/api/courses", { body: { topic: "asdkjh qwe" }, ip: newIp() });
    const course = await waitFor(async () => {
      const r = await api("GET", `/api/courses/${body.id}`);
      return r.body.status === "failed" && r.body;
    });
    assert.equal(course.generationError, "That looks like random letters.");
  });

  test("LLM down -> course 'failed' with a safe user-facing message", async () => {
    control.handler = () => {
      throw new LLMError("gemini service error (503)", { retryable: true, statusCode: 503 });
    };
    const { body } = await api("POST", "/api/courses", { body: { topic: "Biology" }, ip: newIp() });
    const course = await waitFor(async () => {
      const r = await api("GET", `/api/courses/${body.id}`);
      return r.body.status === "failed" && r.body;
    });
    assert.equal(course.generationError, "The AI service is temporarily unavailable. Please try again.");
  });

  test("at most 3 courses generate at once; a 4th simultaneous request gets 503", async () => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const normal = control.handler;
    control.handler = async (label, prompt) => {
      await gate;
      return normal(label, prompt);
    };
    const results = await Promise.all(
      ["Photosynthesis", "Economics", "Philosophy", "Stoicism"].map((topic) => api("POST", "/api/courses", { body: { topic }, ip: newIp() }))
    );
    assert.deepEqual(results.map((r) => r.status).sort(), [202, 202, 202, 503]);
    release();
    for (const r of results.filter((x) => x.status === 202)) {
      await waitFor(async () => (await api("GET", `/api/courses/${r.body.id}`)).body.status === "ready");
    }
  });
});

// ---------------------------------------------------------------------------
describe("GET /api/courses/:id - reading and polling", () => {
  test("polling sees lessons appear one by one, then a terminal state", async () => {
    let release;
    const normal = control.handler;
    control.handler = async (label, prompt) => {
      await new Promise((resolve) => (release = resolve)); // one step at a time
      return normal(label, prompt);
    };
    const { body } = await api("POST", "/api/courses", { body: { topic: "Step by step" }, ip: newIp() });
    const seen = [];
    for (let step = 0; step <= 5; step++) {
      const r = await api("GET", `/api/courses/${body.id}`);
      seen.push(`${r.body.status}:${r.body.progress.lessonsGenerated}/${r.body.progress.totalLessons}`);
      if (r.body.status !== "generating") break;
      await waitFor(() => release);
      const r2 = release;
      release = null;
      r2();
      await waitFor(async () => (await api("GET", `/api/courses/${body.id}`)).body.progress.lessonsGenerated >= step || step === 0);
    }
    assert.deepEqual(seen[0], "generating:0/0");
    assert.equal(seen.at(-1), "ready:4/4");
  });

  test("reopening a course returns everything except secrets; answers hidden before submission", async () => {
    const { id } = await createReadyCourse();
    const { status, body } = await api("GET", `/api/courses/${id}`);
    assert.equal(status, 200);
    for (const field of ["ownerTokenHash", "__v", "_id", "lastAccessedAt"]) assert.ok(!(field in body), `${field} leaked`);
    assert.equal(body.lessons.length, 4);
    for (const lesson of body.lessons) {
      assert.equal(lesson.quizSubmitted, false);
      for (const q of lesson.quiz) {
        assert.ok(!("answer" in q) && !("explanation" in q));
        assert.equal(q.options.length, 4);
      }
    }
  });

  test("malformed id -> 400, unknown id -> 404, unknown route -> 404", async () => {
    assert.equal((await api("GET", "/api/courses/not-an-id")).status, 400);
    assert.equal((await api("GET", "/api/courses/0123456789abcdef01234567")).status, 404);
    assert.equal((await api("GET", "/api/nope")).status, 404);
  });
});

// ---------------------------------------------------------------------------
describe("GET /api/courses?ids= - My Courses", () => {
  test("returns found courses, reports missing ids, removes duplicates", async () => {
    const { id } = await createReadyCourse();
    const ghost = "0123456789abcdef01234567";
    const { status, body } = await api("GET", `/api/courses?ids=${id},${ghost},${id}`);
    assert.equal(status, 200);
    assert.equal(body.courses.length, 1);
    assert.deepEqual(body.missing, [ghost]);
    assert.ok(!("lessons" in body.courses[0]));
    assert.equal(body.courses[0].progress.totalLessons, 4);
  });

  test("invalid id -> 400; more than 50 ids -> 400; no ids -> empty list", async () => {
    assert.equal((await api("GET", "/api/courses?ids=abc")).status, 400);
    const many = Array.from({ length: 51 }, (_, i) => i.toString(16).padStart(24, "0")).join(",");
    assert.equal((await api("GET", `/api/courses?ids=${many}`)).status, 400);
    assert.deepEqual((await api("GET", "/api/courses")).body, { courses: [], missing: [] });
  });
});

// ---------------------------------------------------------------------------
describe("write access - edit token", () => {
  test("every write needs the right token (403 without / with a wrong one)", async () => {
    const { id } = await createReadyCourse();
    const writes = [
      ["PATCH", `/api/courses/${id}/lessons/0/complete`, { isCompleted: true }],
      ["POST", `/api/courses/${id}/lessons/0/quiz`, { answers: [0, 0, 0] }],
      ["POST", `/api/courses/${id}/lessons/0/retry`, undefined],
      ["DELETE", `/api/courses/${id}`, undefined],
    ];
    for (const [method, path, body] of writes) {
      assert.equal((await api(method, path, { body, ip: newIp() })).status, 403, `${method} ${path} without token`);
      assert.equal((await api(method, path, { body, token: "wrong", ip: newIp() })).status, 403, `${method} ${path} wrong token`);
    }
  });
});

// ---------------------------------------------------------------------------
describe("PATCH .../complete - learning completion", () => {
  test("persists completion; extra fields can't modify anything else", async () => {
    const { id, editToken } = await createReadyCourse();
    const res = await api("PATCH", `/api/courses/${id}/lessons/1/complete`, {
      body: { isCompleted: true, status: "failed", quizScore: 99, title: "hacked" },
      token: editToken,
    });
    assert.equal(res.status, 200);
    const { body } = await api("GET", `/api/courses/${id}`);
    assert.equal(body.lessons[1].isCompleted, true);
    assert.equal(body.lessons[1].status, "done");
    assert.equal(body.lessons[1].quizScore, null);
    assert.equal(body.title, "Fake Course");
    assert.equal(body.progress.lessonsCompleted, 1);

    await api("PATCH", `/api/courses/${id}/lessons/1/complete`, { body: { isCompleted: false }, token: editToken });
    assert.equal((await api("GET", `/api/courses/${id}`)).body.lessons[1].isCompleted, false);
  });

  test("isCompleted must be a boolean", async () => {
    const { id, editToken } = await createReadyCourse();
    for (const value of ["yes", 1, null]) {
      const res = await api("PATCH", `/api/courses/${id}/lessons/0/complete`, { body: { isCompleted: value }, token: editToken });
      assert.equal(res.status, 400);
    }
  });

  test("invalid lesson index -> 400; index beyond this course -> 404", async () => {
    control.handler = (label) => (label.startsWith("outline") ? { isLearnable: true, reason: "", title: "Three", description: "d", lessons: [1, 2, 3].map((n) => ({ title: `L${n}`, goal: `g${n}` })) } : fakeLesson());
    const { id, editToken } = await createReadyCourse("Three lessons");
    for (const index of ["9", "-1", "1.5", "abc", "4", "01e0"]) {
      const res = await api("PATCH", `/api/courses/${id}/lessons/${index}/complete`, { body: { isCompleted: true }, token: editToken });
      assert.equal(res.status, 400, `index ${index}`);
    }
    const beyond = await api("PATCH", `/api/courses/${id}/lessons/3/complete`, { body: { isCompleted: true }, token: editToken });
    assert.equal(beyond.status, 404);
  });
});

// ---------------------------------------------------------------------------
describe("POST .../quiz - server-side scoring", () => {
  async function correctAnswers(id, index) {
    const course = await Course.findById(id).lean();
    return course.lessons[index].quiz.map((q) => q.answer);
  }

  test("validates the submitted answers", async () => {
    const { id, editToken } = await createReadyCourse();
    const cases = [
      [{ answers: [0] }, /array of 3/],
      [{ answers: "0,1,2" }, /array of 3/],
      [{}, /array of 3/],
      [{ answers: [0, 1, 7] }, /Answer 3 must be an integer from 0 to 3/],
      [{ answers: [0, 1.5, 2] }, /Answer 2 must be an integer/],
      [{ answers: [0, -1, 2] }, /Answer 2 must be an integer/],
    ];
    for (const [body, message] of cases) {
      const res = await api("POST", `/api/courses/${id}/lessons/0/quiz`, { body, token: editToken });
      assert.equal(res.status, 400);
      assert.match(res.body.error, message);
    }
  });

  test("scores on the server (a client 'score' is ignored), reveals answers, persists for revisits", async () => {
    const { id, editToken } = await createReadyCourse();
    const truth = await correctAnswers(id, 0);
    const mine = truth.map((a, i) => (i === 0 ? (a + 1) % 4 : a)); // first wrong, rest right

    const res = await api("POST", `/api/courses/${id}/lessons/0/quiz`, { body: { answers: mine, score: 100 }, token: editToken });
    assert.equal(res.status, 200);
    assert.equal(res.body.score, 2);
    assert.equal(res.body.total, 3);
    assert.deepEqual(res.body.results.map((r) => r.correct), [false, true, true]);
    assert.ok(res.body.results.every((r) => r.explanation));

    const { body } = await api("GET", `/api/courses/${id}`);
    const lesson = body.lessons[0];
    assert.equal(lesson.quizSubmitted, true);
    assert.equal(lesson.quizScore, 2);
    assert.deepEqual(lesson.quizAnswers, mine);
    assert.ok(lesson.quiz.every((q) => "answer" in q && "explanation" in q));
    assert.ok(body.lessons[1].quiz.every((q) => !("answer" in q)), "other lessons stay hidden");
    assert.equal(body.progress.quizCorrect, 2);
    assert.equal(body.progress.quizAttempted, 1);
  });

  test("a second submission is rejected (409); two simultaneous submissions save exactly one", async () => {
    const { id, editToken } = await createReadyCourse();
    const answers = [0, 0, 0];
    const [a, b] = await Promise.all([1, 2].map(() => api("POST", `/api/courses/${id}/lessons/1/quiz`, { body: { answers }, token: editToken })));
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    const again = await api("POST", `/api/courses/${id}/lessons/1/quiz`, { body: { answers }, token: editToken });
    assert.equal(again.status, 409);
  });

  test("quiz of a lesson that isn't generated yet -> 409", async () => {
    control.handler = (label) => {
      if (label.startsWith("lesson 2")) throw new LLMError("timed out", { retryable: true, statusCode: 504 });
      return label.startsWith("outline") ? { isLearnable: true, reason: "", title: "T", description: "d", lessons: [1, 2, 3].map((n) => ({ title: `L${n}`, goal: `g${n}` })) } : fakeLesson();
    };
    const { id, editToken } = await createReadyCourse("Half done");
    const res = await api("POST", `/api/courses/${id}/lessons/1/quiz`, { body: { answers: [0, 0, 0] }, token: editToken });
    assert.equal(res.status, 409);
  });
});

// ---------------------------------------------------------------------------
describe("POST .../retry - failed lessons only", () => {
  test("retries only the failed lesson; progress elsewhere survives; course becomes ready", async () => {
    let failLesson2 = true;
    control.handler = (label) => {
      if (label.startsWith("lesson 2") && failLesson2) throw new LLMError("malformed", { retryable: true });
      return label.startsWith("outline") ? { isLearnable: true, reason: "", title: "T", description: "d", lessons: [1, 2, 3].map((n) => ({ title: `L${n}`, goal: `g${n}` })) } : fakeLesson();
    };
    const { id, editToken } = await createReadyCourse("Retry me");
    let course = (await api("GET", `/api/courses/${id}`)).body;
    assert.equal(course.status, "failed");
    assert.deepEqual(course.lessons.map((l) => l.status), ["done", "failed", "done"]);

    await api("PATCH", `/api/courses/${id}/lessons/0/complete`, { body: { isCompleted: true }, token: editToken });
    const doneLessonBefore = course.lessons[2].content;

    // Retrying a lesson that isn't failed is refused.
    assert.equal((await api("POST", `/api/courses/${id}/lessons/0/retry`, { token: editToken, ip: newIp() })).status, 409);

    failLesson2 = false;
    control.calls = [];
    const ip = newIp();
    const [r1, r2] = await Promise.all([1, 2].map(() => api("POST", `/api/courses/${id}/lessons/1/retry`, { token: editToken, ip })));
    assert.deepEqual([r1.status, r2.status].sort(), [202, 409], "double-click starts only one retry");

    course = await waitFor(async () => {
      const r = await api("GET", `/api/courses/${id}`);
      return r.body.status === "ready" && r.body;
    });
    assert.equal(control.calls.length, 1);
    assert.match(control.calls[0].label, /^lesson 2 /);
    assert.deepEqual(course.lessons.map((l) => l.status), ["done", "done", "done"]);
    assert.equal(course.lessons[0].isCompleted, true);
    assert.equal(course.lessons[2].content, doneLessonBefore);
  });
});

// ---------------------------------------------------------------------------
describe("DELETE /api/courses/:id", () => {
  test("deletes the course; it's then 404 and reported missing by the list endpoint", async () => {
    const { id, editToken } = await createReadyCourse();
    assert.equal((await api("DELETE", `/api/courses/${id}`, { token: editToken })).status, 204);
    assert.equal((await api("GET", `/api/courses/${id}`)).status, 404);
    assert.deepEqual((await api("GET", `/api/courses?ids=${id}`)).body.missing, [id]);
    assert.equal((await api("DELETE", `/api/courses/${id}`, { token: editToken })).status, 404);
  });
});

// ---------------------------------------------------------------------------
describe("rate limiting", () => {
  test("course creation: 10 per IP per hour, the 11th gets 429; other IPs unaffected", async () => {
    const ip = newIp();
    const statuses = [];
    for (let i = 0; i < 11; i++) statuses.push((await api("POST", "/api/courses", { body: { topic: "" }, ip })).status);
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(400));
    assert.equal(statuses[10], 429);
    assert.equal((await api("POST", "/api/courses", { body: { topic: "" }, ip: newIp() })).status, 400);
    assert.equal((await api("GET", "/api/health", { ip })).status, 200, "reads still work for the limited IP");
  });

  test("lesson retries: 20 per IP per hour", async () => {
    const ip = newIp();
    const path = "/api/courses/0123456789abcdef01234567/lessons/0/retry";
    const statuses = [];
    for (let i = 0; i < 21; i++) statuses.push((await api("POST", path, { ip })).status);
    assert.deepEqual(statuses.slice(0, 20), Array(20).fill(404));
    assert.equal(statuses[20], 429);
  });

  test("responses carry standard RateLimit headers", async () => {
    const res = await api("GET", "/api/health", { ip: newIp() });
    assert.match(res.headers.get("ratelimit-policy"), /600;w=900/);
  });
});

// ---------------------------------------------------------------------------
describe("CORS", () => {
  test("allowed origin gets CORS headers; other origins don't", async () => {
    const ok = await api("GET", "/api/health", { headers: { Origin: "http://localhost:5173" } });
    assert.equal(ok.headers.get("access-control-allow-origin"), "http://localhost:5173");
    const evil = await api("GET", "/api/health", { headers: { Origin: "http://evil.example" } });
    assert.equal(evil.headers.get("access-control-allow-origin"), null);
  });
});
