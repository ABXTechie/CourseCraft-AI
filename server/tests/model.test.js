// Course schema: defaults, validation rules and indexes.

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import Course from "../models/Course.js";
import { connectTestDb, disconnectTestDb } from "./helpers.js";

const goodQuestion = { question: "Q?", options: ["a", "b", "c", "d"], answer: 1, explanation: "Because." };

async function invalidPaths(data) {
  try {
    await new Course(data).validate();
    return null;
  } catch (err) {
    assert.equal(err.name, "ValidationError");
    return Object.keys(err.errors);
  }
}

before(() => connectTestDb("model"));
after(() => disconnectTestDb());

describe("Course defaults", () => {
  test("new course: trimmed topic, generating status, timestamps, no __v", async () => {
    const course = await Course.create({ topic: "  Operating Systems  " });
    assert.equal(course.topic, "Operating Systems");
    assert.equal(course.status, "generating");
    assert.ok(course.createdAt instanceof Date && course.lastAccessedAt instanceof Date);
    assert.ok(!("__v" in course.toJSON()));
  });

  test("lesson defaults keep generation status and learning progress separate", async () => {
    const course = await Course.create({ topic: "Economics", lessons: [{ title: "Supply", goal: "Understand supply" }] });
    const [lesson] = course.lessons;
    assert.equal(lesson.status, "pending"); // generation
    assert.equal(lesson.isCompleted, false); // learning
    assert.equal(lesson.quizScore, null); // null = not attempted (not 0)
  });

  test("ownerTokenHash is never returned by default queries", async () => {
    const { _id } = await Course.create({ topic: "Secrets", ownerTokenHash: "a".repeat(64) });
    assert.equal((await Course.findById(_id).lean()).ownerTokenHash, undefined);
    assert.equal((await Course.findById(_id).select("+ownerTokenHash").lean()).ownerTokenHash, "a".repeat(64));
  });

  test("unknown fields are dropped (strict schema)", async () => {
    const { _id } = await Course.create({ topic: "Strict mode", isAdmin: true });
    assert.ok(!("isAdmin" in (await Course.findById(_id).lean())));
  });
});

describe("Course validation", () => {
  const withQuiz = (q) => ({ topic: "Valid topic", lessons: [{ title: "t", goal: "g", quiz: [q] }] });
  const cases = [
    ["missing topic", {}, "topic"],
    ["whitespace topic", { topic: "   " }, "topic"],
    ["2-character topic", { topic: "AI" }, "topic"],
    ["121-character topic", { topic: "x".repeat(121) }, "topic"],
    ["unknown course status", { topic: "Valid topic", status: "done" }, "status"],
    ["unknown lesson status", { topic: "Valid topic", lessons: [{ title: "t", goal: "g", status: "finished" }] }, "lessons.0.status"],
    ["lesson without title", { topic: "Valid topic", lessons: [{ goal: "g" }] }, "lessons.0.title"],
    ["5 lessons", { topic: "Valid topic", lessons: Array(5).fill({ title: "t", goal: "g" }) }, "lessons"],
    ["answer index 4", withQuiz({ ...goodQuestion, answer: 4 }), "lessons.0.quiz.0.answer"],
    ["answer index -1", withQuiz({ ...goodQuestion, answer: -1 }), "lessons.0.quiz.0.answer"],
    ["non-integer answer", withQuiz({ ...goodQuestion, answer: 1.5 }), "lessons.0.quiz.0.answer"],
    ["3 options", withQuiz({ ...goodQuestion, options: ["a", "b", "c"] }), "lessons.0.quiz.0.options"],
    ["missing explanation", withQuiz({ ...goodQuestion, explanation: undefined }), "lessons.0.quiz.0.explanation"],
    ["negative quiz score", { topic: "Valid topic", lessons: [{ title: "t", goal: "g", quizScore: -1 }] }, "lessons.0.quizScore"],
  ];
  for (const [name, data, path] of cases) {
    test(`rejects ${name}`, async () => {
      const paths = await invalidPaths(data);
      assert.ok(paths?.includes(path), `expected an error on ${path}, got ${JSON.stringify(paths)}`);
    });
  }
});

describe("Course indexes", () => {
  test("createdAt index for listing, TTL index on lastAccessedAt for retention", async () => {
    await Course.syncIndexes();
    const indexes = await Course.collection.indexes();
    assert.ok(indexes.some((i) => i.key.createdAt === -1));
    const ttl = indexes.find((i) => i.key.lastAccessedAt === 1);
    assert.equal(ttl?.expireAfterSeconds, 60 * 24 * 60 * 60);
  });
});
