// The two-stage generation workflow with a fake LLM: prompt chaining, saving
// lessons immediately, partial failures, early stop, retry and recovery.

import { describe, test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { connectTestDb, disconnectTestDb, silenceLogs, fakeOutline } from "./helpers.js";
import { installLLMMock } from "./llmMock.js";

const { control, LLMError } = await installLLMMock(mock);
const { default: Course } = await import("../models/Course.js");
const { generateCourse, generateLesson, refreshCourseStatus, recoverInterruptedCourses, shuffleQuiz } = await import(
  "../services/generateCourse.js"
);

const statuses = (course) => course.lessons.map((l) => l.status).join(",");
const load = (id) => Course.findById(id).lean();
const failOn = (prefix, error) => {
  const normal = control.handler;
  control.handler = (label, prompt) => {
    if (label.startsWith(prefix)) throw error;
    return normal(label, prompt);
  };
};

before(() => connectTestDb("generate"));
after(() => disconnectTestDb());
beforeEach(() => {
  control.reset();
  silenceLogs(mock);
});

describe("successful generation", () => {
  test("outline + 4 lessons -> course ready, every lesson done, nothing completed by the user", async () => {
    const { _id } = await Course.create({ topic: "Pointers in C++" });
    await generateCourse(_id);
    const course = await load(_id);
    assert.equal(course.status, "ready");
    assert.equal(course.title, "Fake Course");
    assert.equal(statuses(course), "done,done,done,done");
    assert.ok(course.lessons.every((l) => l.isCompleted === false && l.quizScore === null));
    assert.equal(control.calls.length, 5); // 1 outline + 4 lessons
  });

  test("lessons are generated in order, each prompt carrying the earlier lesson titles", async () => {
    const { _id } = await Course.create({ topic: "Pointers in C++" });
    await generateCourse(_id);
    const labels = control.calls.map((c) => c.label.split(" of ")[0]);
    assert.deepEqual(labels, [`outline ${_id}`, "lesson 1", "lesson 2", "lesson 3", "lesson 4"]);
    const lesson3Prompt = control.calls[3].prompt;
    assert.match(lesson3Prompt, /LESSONS ALREADY WRITTEN[^\n]*\n- Lesson 1\n- Lesson 2\n/);
    assert.match(lesson3Prompt, /<topic>Pointers in C\+\+<\/topic>/);
  });

  test("each lesson is saved as soon as it's generated (before the next one starts)", async () => {
    const { _id } = await Course.create({ topic: "Saving order" });
    const seen = [];
    const normal = control.handler;
    control.handler = async (label, prompt) => {
      if (label.startsWith("lesson 3")) seen.push(statuses(await load(_id)));
      return normal(label, prompt);
    };
    await generateCourse(_id);
    assert.deepEqual(seen, ["done,done,pending,pending"]);
  });

  test("quiz options are shuffled but the answer still points at the right option", async () => {
    const { _id } = await Course.create({ topic: "Shuffle" });
    await generateCourse(_id);
    const course = await load(_id);
    for (const q of course.lessons.flatMap((l) => l.quiz)) assert.equal(q.options[q.answer], "Right");
  });

  test("shuffleQuiz puts the correct answer in every position over many runs", () => {
    const positions = new Set();
    for (let i = 0; i < 200; i++) {
      const [q] = shuffleQuiz([{ question: "q", options: ["Right", "a", "b", "c"], answer: 0, explanation: "e" }]);
      assert.equal(q.options[q.answer], "Right");
      positions.add(q.answer);
    }
    assert.equal(positions.size, 4);
  });
});

describe("outline failures", () => {
  test("topic rejected by the model -> course failed with the model's reason, no lessons", async () => {
    control.handler = () => ({ isLearnable: false, reason: "That looks like random letters.", title: "", description: "", lessons: [] });
    const { _id } = await Course.create({ topic: "asdkjh qwe" });
    await generateCourse(_id);
    const course = await load(_id);
    assert.equal(course.status, "failed");
    assert.equal(course.generationError, "That looks like random letters.");
    assert.equal(course.lessons.length, 0);
    assert.equal(control.calls.length, 1); // no lesson calls
  });

  test("LLM error on the outline -> failed with a safe message (no provider details)", async () => {
    failOn("outline", new LLMError("gemini API key is invalid or lacks permission", { retryable: false }));
    const { _id } = await Course.create({ topic: "Operating Systems" });
    await generateCourse(_id);
    const course = await load(_id);
    assert.equal(course.status, "failed");
    assert.equal(course.generationError, "The AI service is temporarily unavailable. Please try again.");
  });
});

describe("partial failures", () => {
  test("one lesson fails -> earlier and later lessons are kept, only it is marked failed", async () => {
    failOn("lesson 2", new LLMError("LLM returned malformed JSON", { retryable: true }));
    const { _id } = await Course.create({ topic: "Partial" });
    await generateCourse(_id);
    const course = await load(_id);
    assert.equal(statuses(course), "done,failed,done,done");
    assert.equal(course.status, "failed");
    assert.equal(course.generationError, "1 lesson could not be generated. You can retry it.");
    assert.equal(course.lessons[1].content, "");
    assert.ok(course.lessons[0].content.length > 100);
  });

  test("fatal error (daily quota) -> stops early, remaining lessons failed, no wasted calls", async () => {
    failOn("lesson 2", new LLMError("Daily AI quota exhausted.", { retryable: false, statusCode: 429 }));
    const { _id } = await Course.create({ topic: "Quota" });
    await generateCourse(_id);
    assert.equal(statuses(await load(_id)), "done,failed,failed,failed");
    assert.equal(control.calls.length, 3); // outline, lesson 1, lesson 2 - nothing after
  });

  test("content declined (422) is per-lesson -> the other lessons still generate", async () => {
    failOn("lesson 2", new LLMError("declined", { retryable: false, statusCode: 422 }));
    const { _id } = await Course.create({ topic: "Declined" });
    await generateCourse(_id);
    assert.equal(statuses(await load(_id)), "done,failed,done,done");
    assert.equal(control.calls.length, 5);
  });
});

describe("retrying a failed lesson", () => {
  test("regenerates only that lesson and preserves the learner's progress elsewhere", async () => {
    failOn("lesson 3", new LLMError("timed out", { retryable: true, statusCode: 504 }));
    const { _id } = await Course.create({ topic: "Retry" });
    await generateCourse(_id);
    await Course.updateOne(
      { _id },
      { $set: { "lessons.0.isCompleted": true, "lessons.0.quizScore": 2, "lessons.0.quizAnswers": [1, 0, 2] } }
    );
    const before = await load(_id);

    control.reset();
    await generateLesson(_id, 2);
    const status = await refreshCourseStatus(_id);

    const after = await load(_id);
    assert.equal(control.calls.length, 1);
    assert.match(control.calls[0].label, /^lesson 3 /);
    assert.equal(status, "ready");
    assert.equal(statuses(after), "done,done,done,done");
    assert.equal(after.generationError, "");
    for (const i of [0, 1, 3]) assert.equal(after.lessons[i].content, before.lessons[i].content);
    assert.equal(after.lessons[0].isCompleted, true);
    assert.equal(after.lessons[0].quizScore, 2);
    assert.deepEqual(after.lessons[0].quizAnswers, [1, 0, 2]);
  });

  test("a retry that fails again leaves the course failed and the lesson failed", async () => {
    failOn("lesson 1", new LLMError("overloaded", { retryable: true, statusCode: 503 }));
    const { _id } = await Course.create({ topic: "Retry fails" });
    await generateCourse(_id);
    await assert.rejects(generateLesson(_id, 0));
    assert.equal(await refreshCourseStatus(_id), "failed");
    assert.equal((await load(_id)).lessons[0].status, "failed");
  });
});

describe("robustness", () => {
  test("course deleted mid-generation -> stops quietly, nothing recreated", async () => {
    const { _id } = await Course.create({ topic: "Deleted" });
    const normal = control.handler;
    control.handler = async (label, prompt) => {
      if (label.startsWith("lesson 2")) await Course.deleteOne({ _id });
      return normal(label, prompt);
    };
    await generateCourse(_id); // must not throw
    assert.ok(!control.calls.some((c) => /^lesson [34]/.test(c.label)));
    assert.equal(await Course.countDocuments({ _id }), 0);
  });

  test("course deleted while its outline is generating -> stops quietly", async () => {
    const { _id } = await Course.create({ topic: "Deleted early" });
    control.handler = async () => {
      await Course.deleteOne({ _id });
      return fakeOutline();
    };
    await generateCourse(_id);
    assert.equal(control.calls.length, 1);
    assert.equal(await Course.countDocuments({ _id }), 0);
  });

  test("server restart: courses stuck in 'generating' are marked failed, finished lessons kept", async () => {
    const { _id } = await Course.create({
      topic: "Interrupted",
      title: "Interrupted",
      status: "generating",
      lessons: [
        { title: "A", goal: "a", status: "done", content: "kept", isCompleted: true },
        { title: "B", goal: "b", status: "pending" },
      ],
    });
    const changed = await recoverInterruptedCourses();
    const course = await load(_id);
    assert.ok(changed >= 1);
    assert.equal(course.status, "failed");
    assert.equal(statuses(course), "done,failed");
    assert.equal(course.lessons[0].content, "kept");
    assert.equal(course.lessons[0].isCompleted, true);
    assert.match(course.generationError, /interrupted/);
  });
});
