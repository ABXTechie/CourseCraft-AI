// Course generation workflow (prompt chaining).
//   Stage 1: topic   -> outline (title, description, lesson titles + goals)
//   Stage 2: outline -> each lesson's full content, one lesson at a time
//
// generateCourse() runs in the background after POST /api/courses responds.
// generateLesson() is also used on its own by the "retry failed lesson" endpoint.

import Course from "../models/Course.js";
import { askLLM, LLMError } from "../utils/askLLM.js";
import {
  OUTLINE_SCHEMA,
  buildOutlinePrompt,
  validateOutline,
  LESSON_SCHEMA,
  buildLessonPrompt,
  validateLesson,
} from "../prompts.js";

// Turn any error into a message that is safe and useful to show the learner.
// Raw provider errors (status codes, JSON dumps) stay in the server logs.
export function toUserMessage(err) {
  if (err instanceof LLMError) {
    if (err.statusCode === 429) return err.message; // quota messages are already user-friendly
    if (err.statusCode === 422) return err.message; // topic rejected / content declined
    if (err.statusCode === 504) return "The AI took too long to respond. Please try again.";
  }
  return "The AI service is temporarily unavailable. Please try again.";
}

// A "fatal" error will fail every following call too (bad key, quota used up),
// so generating the remaining lessons would only waste time and quota.
// Per-lesson problems (timeouts, a declined lesson, bad JSON) are not fatal.
function isFatal(err) {
  return err instanceof LLMError && !err.retryable && err.statusCode !== 422;
}

// LLMs tend to put the correct answer in the same position (often option B).
// Shuffle the options and move the answer index with them, so the correct
// answer's position is random but always points at the same option text.
export function shuffleQuiz(quiz) {
  return quiz.map((q) => {
    const order = q.options.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    return {
      question: q.question.trim(),
      options: order.map((i) => q.options[i].trim()),
      answer: order.indexOf(q.answer),
      explanation: q.explanation.trim(),
    };
  });
}

// Wrap code in a fenced block if the model forgot the fences, so the
// frontend can always render codeExample as Markdown.
function normaliseCode(code) {
  const trimmed = code.trim();
  if (!trimmed) return "";
  return trimmed.startsWith("```") ? trimmed : "```\n" + trimmed + "\n```";
}

// ---------------------------------------------------------------------------
// Stage 1 - generate and save the outline for an existing course document.
// On success: title, description and a lesson skeleton (all lessons "pending").
// On failure: course is marked "failed" with a user-facing reason, and the
// error is re-thrown so the caller can stop the workflow.
// ---------------------------------------------------------------------------
export async function generateOutline(courseId) {
  const course = await Course.findById(courseId);
  if (!course) throw new Error(`Course ${courseId} not found`);

  try {
    const outline = await askLLM(buildOutlinePrompt(course.topic), {
      schema: OUTLINE_SCHEMA,
      validate: validateOutline,
      label: `outline ${courseId}`,
    });

    if (!outline.isLearnable) {
      throw new LLMError(
        outline.reason?.trim() || "This topic can't be turned into a mini-course. Try a different topic.",
        { retryable: false, statusCode: 422 }
      );
    }

    course.title = outline.title.trim();
    course.description = outline.description.trim();
    course.lessons = outline.lessons.map((lesson) => ({
      title: lesson.title.trim(),
      goal: lesson.goal.trim(),
      // status "pending", isCompleted false etc. come from schema defaults
    }));
    course.generationError = "";
    await course.save();
    return course;
  } catch (err) {
    // save() throws DocumentNotFoundError if the user deleted the course
    // while the outline was being generated - that's not a failure to record.
    if (err.name === "DocumentNotFoundError") {
      console.log(`[generateCourse] ${courseId} was deleted during generation - stopping`);
      throw new Error(`Course ${courseId} not found`);
    }
    console.error(`[generateCourse] outline failed for ${courseId}: ${err.message}`);
    // Update with a query rather than save(): if the user deleted the course
    // meanwhile this simply matches nothing instead of throwing.
    await Course.updateOne(
      { _id: courseId },
      { $set: { status: "failed", generationError: toUserMessage(err) } }
    );
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Stage 2 - generate ONE lesson and save it immediately.
// Writes only that lesson's generated fields with a targeted $set, so it can
// never overwrite other lessons or the learner's progress fields.
// ---------------------------------------------------------------------------
export async function generateLesson(courseId, index) {
  const course = await Course.findById(courseId).lean();
  if (!course) throw new Error(`Course ${courseId} not found`);
  const lesson = course.lessons[index];
  if (!lesson) throw new Error(`Course ${courseId} has no lesson ${index}`);

  const path = `lessons.${index}`;
  try {
    const result = await askLLM(
      buildLessonPrompt({
        topic: course.topic,
        courseTitle: course.title,
        outline: course.lessons.map(({ title, goal }) => ({ title, goal })),
        lessonIndex: index,
        previousTitles: course.lessons.slice(0, index).map((l) => l.title),
      }),
      { schema: LESSON_SCHEMA, validate: validateLesson, label: `lesson ${index + 1} of ${courseId}` }
    );

    await Course.updateOne(
      { _id: courseId },
      {
        $set: {
          [`${path}.content`]: result.content.trim(),
          [`${path}.example`]: result.example.trim(),
          [`${path}.codeExample`]: normaliseCode(result.codeExample),
          [`${path}.keyTakeaways`]: result.keyTakeaways.map((t) => t.trim()),
          [`${path}.quiz`]: shuffleQuiz(result.quiz),
          [`${path}.status`]: "done",
        },
      },
      { runValidators: true } // still enforce the schema rules (4 options, answer 0-3...)
    );
  } catch (err) {
    console.error(`[generateCourse] lesson ${index + 1} failed for ${courseId}: ${err.message}`);
    await Course.updateOne({ _id: courseId }, { $set: { [`${path}.status`]: "failed" } });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Recompute the course-level status from its lessons:
//   all lessons done      -> ready
//   any lesson failed     -> failed (each failed lesson can be retried)
// Called at the end of generation and after each lesson retry.
// ---------------------------------------------------------------------------
export async function refreshCourseStatus(courseId) {
  const course = await Course.findById(courseId, { lessons: { status: 1 } }).lean();
  if (!course) return null;

  const failed = course.lessons.filter((l) => l.status === "failed").length;
  const allDone = course.lessons.length > 0 && course.lessons.every((l) => l.status === "done");

  let update;
  if (allDone) update = { status: "ready", generationError: "" };
  else if (failed > 0) {
    update = {
      status: "failed",
      generationError: `${failed} lesson${failed > 1 ? "s" : ""} could not be generated. You can retry ${failed > 1 ? "them" : "it"}.`,
    };
  } else return "generating"; // something still pending - leave as is

  await Course.updateOne({ _id: courseId }, { $set: update });
  return update.status;
}

// ---------------------------------------------------------------------------
// Full workflow - started in the background, never awaited by the request.
// ---------------------------------------------------------------------------
export async function generateCourse(courseId) {
  const startedAt = Date.now();

  // Stage 1. generateOutline already marks the course failed on error.
  let course;
  try {
    course = await generateOutline(courseId);
  } catch {
    return;
  }

  // Stage 2, sequentially: each prompt includes the earlier lesson titles,
  // progress appears in order, and we stay under free-tier rate limits.
  for (let i = 0; i < course.lessons.length; i++) {
    try {
      await generateLesson(courseId, i);
    } catch (err) {
      if (/not found/.test(err.message)) {
        console.log(`[generateCourse] ${courseId} was deleted during generation - stopping`);
        return;
      }
      if (isFatal(err)) {
        // Mark the rest failed instead of hitting the same wall 3 more times.
        const rest = {};
        for (let j = i + 1; j < course.lessons.length; j++) rest[`lessons.${j}.status`] = "failed";
        if (Object.keys(rest).length) await Course.updateOne({ _id: courseId }, { $set: rest });
        console.error(`[generateCourse] fatal error, skipping remaining lessons of ${courseId}`);
        break;
      }
      // Otherwise keep going: one failed lesson shouldn't block the others.
    }
  }

  const status = await refreshCourseStatus(courseId);
  console.log(`[generateCourse] ${courseId} finished as "${status}" in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
}

// ---------------------------------------------------------------------------
// Background jobs live in this process's memory. If the server restarts
// mid-generation (deploy, crash, Render restart) those jobs are gone, and
// their courses would show "generating" forever. On startup, mark them failed
// so the learner sees a clear state and can retry the affected lessons.
// ---------------------------------------------------------------------------
export async function recoverInterruptedCourses() {
  const result = await Course.updateMany(
    { status: "generating" },
    {
      $set: {
        status: "failed",
        generationError: "Generation was interrupted. Please retry the unfinished lessons.",
        "lessons.$[unfinished].status": "failed",
      },
    },
    { arrayFilters: [{ "unfinished.status": "pending" }] }
  );
  if (result.modifiedCount > 0) {
    console.log(`[generateCourse] marked ${result.modifiedCount} interrupted course(s) as failed`);
  }
  return result.modifiedCount;
}
