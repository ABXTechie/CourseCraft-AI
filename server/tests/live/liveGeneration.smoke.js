// LIVE smoke test: generates one real course with the configured LLM
// provider(s) from .env. It costs a few LLM calls, so it is NOT part of
// `npm test` - run it on purpose with `npm run test:live`.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import Course from "../../models/Course.js";
import { generateCourse } from "../../services/generateCourse.js";
import { getLLMConfig } from "../../utils/askLLM.js";
import { connectTestDb, disconnectTestDb } from "../helpers.js";

before(() => connectTestDb("live"));
after(() => disconnectTestDb());

test("a real topic becomes a complete, valid course", { timeout: 5 * 60 * 1000 }, async () => {
  const { primary, fallback } = getLLMConfig();
  console.log(`provider: ${primary.provider}/${primary.model}${fallback ? `, fallback ${fallback.provider}/${fallback.model}` : ""}`);

  const started = Date.now();
  const { _id } = await Course.create({ topic: "How does a hash table work?" });
  await generateCourse(_id);
  const course = await Course.findById(_id).lean();
  console.log(`generated "${course.title}" in ${((Date.now() - started) / 1000).toFixed(1)}s`);

  assert.equal(course.status, "ready", course.generationError);
  assert.ok(course.lessons.length >= 3 && course.lessons.length <= 4);
  for (const lesson of course.lessons) {
    assert.equal(lesson.status, "done");
    assert.ok(lesson.content.length > 200);
    assert.ok(lesson.quiz.length >= 2 && lesson.quiz.length <= 3);
    for (const q of lesson.quiz) {
      assert.equal(q.options.length, 4);
      assert.ok(Number.isInteger(q.answer) && q.answer >= 0 && q.answer <= 3);
    }
  }
});
