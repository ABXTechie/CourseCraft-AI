import crypto from "node:crypto";
import Course, { TOPIC_MIN_LENGTH, TOPIC_MAX_LENGTH } from "../models/Course.js";
import { generateCourse, generateLesson, refreshCourseStatus } from "../services/generateCourse.js";
import { httpError } from "../middleware/errorMiddleware.js";

// Max courses generating at the same time across ALL visitors. Protects the
// free-tier LLM quota from bursts; extra requests get a friendly 503.
const MAX_CONCURRENT_GENERATIONS = 3;
const activeGenerations = new Set(); // one entry per running background job in this process

const MAX_IDS_PER_LIST = 50;
const ACCESS_TOUCH_INTERVAL_MS = 24 * 60 * 60 * 1000; // refresh lastAccessedAt at most daily

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");

// Constant-time comparison so response timing doesn't leak how much matched.
function tokenMatches(token, storedHash) {
  if (typeof token !== "string" || !token || !storedHash) return false;
  const a = Buffer.from(hashToken(token), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function cleanTopic(raw) {
  if (typeof raw !== "string") throw httpError(400, "Topic must be text");
  const topic = raw
    .replace(/[\u0000-\u001F\u007F]/g, " ") // control characters (newlines, tabs...)
    .replace(/\s+/g, " ")
    .trim();
  if (!topic) throw httpError(400, "Please enter a topic");
  if (topic.length < TOPIC_MIN_LENGTH) throw httpError(400, `Topic must be at least ${TOPIC_MIN_LENGTH} characters`);
  if (topic.length > TOPIC_MAX_LENGTH) throw httpError(400, `Topic must be at most ${TOPIC_MAX_LENGTH} characters`);
  if (!/\p{L}/u.test(topic)) throw httpError(400, "Topic must contain letters");
  return topic;
}

// Load a course for a write request and check the edit token.
async function loadOwnedCourse(req) {
  const course = await Course.findById(req.params.id).select("+ownerTokenHash").lean();
  if (!course) throw httpError(404, "Course not found");
  if (!tokenMatches(req.get("X-Course-Token"), course.ownerTokenHash)) {
    throw httpError(403, "This browser doesn't have permission to change this course");
  }
  return course;
}

function getLesson(course, index) {
  const lesson = course.lessons[index];
  if (!lesson) throw httpError(404, `Lesson ${index + 1} does not exist in this course`);
  return lesson;
}

// ---------------------------------------------------------------------------
// Response shapes - only these fields ever leave the server.
// Correct answers and explanations stay hidden until that quiz is submitted,
// so the score calculated on the server is meaningful.
// ---------------------------------------------------------------------------
function progressOf(course) {
  const lessons = course.lessons;
  return {
    totalLessons: lessons.length,
    lessonsGenerated: lessons.filter((l) => l.status === "done").length,
    lessonsCompleted: lessons.filter((l) => l.isCompleted).length,
    quizCorrect: lessons.reduce((sum, l) => sum + (l.quizScore ?? 0), 0),
    quizAttempted: lessons.filter((l) => l.quizScore !== null && l.quizScore !== undefined).length,
    quizQuestions: lessons.reduce((sum, l) => sum + l.quiz.length, 0),
  };
}

function toPublicLesson(lesson, index) {
  const submitted = lesson.quizScore !== null && lesson.quizScore !== undefined;
  return {
    index,
    title: lesson.title,
    goal: lesson.goal,
    status: lesson.status,
    content: lesson.content,
    example: lesson.example,
    codeExample: lesson.codeExample,
    keyTakeaways: lesson.keyTakeaways,
    quiz: lesson.quiz.map((q) => ({
      question: q.question,
      options: q.options,
      ...(submitted ? { answer: q.answer, explanation: q.explanation } : {}),
    })),
    quizSubmitted: submitted,
    quizScore: submitted ? lesson.quizScore : null,
    quizAnswers: submitted ? lesson.quizAnswers : [],
    isCompleted: lesson.isCompleted,
  };
}

function toPublicCourse(course) {
  return {
    id: course._id,
    topic: course.topic,
    title: course.title,
    description: course.description,
    status: course.status,
    generationError: course.generationError,
    createdAt: course.createdAt,
    updatedAt: course.updatedAt,
    progress: progressOf(course),
    lessons: course.lessons.map(toPublicLesson),
  };
}

function toCourseSummary(course) {
  return {
    id: course._id,
    topic: course.topic,
    title: course.title,
    description: course.description,
    status: course.status,
    createdAt: course.createdAt,
    progress: progressOf(course),
  };
}

// ---------------------------------------------------------------------------
// POST /api/courses   body: { topic }
// Creates the course, starts generation in the background, responds at once.
// ---------------------------------------------------------------------------
export async function createCourse(req, res) {
  const topic = cleanTopic(req.body?.topic);

  if (activeGenerations.size >= MAX_CONCURRENT_GENERATIONS) {
    throw httpError(503, "CourseCraft is busy generating other courses. Please try again in a minute.");
  }
  // Reserve the slot BEFORE the first await. Otherwise several simultaneous
  // requests could all pass the check above while each waits on the database.
  const slot = Symbol("generation");
  activeGenerations.add(slot);

  const editToken = crypto.randomBytes(24).toString("base64url");
  let course;
  try {
    course = await Course.create({ topic, ownerTokenHash: hashToken(editToken) });
  } catch (err) {
    activeGenerations.delete(slot);
    throw err;
  }
  const id = course._id.toString();

  // Fire-and-forget: NOT awaited, so the HTTP response returns immediately.
  // generateCourse records every failure in the document itself; the catch is
  // a last-resort guard so an unexpected bug can never crash the process.
  generateCourse(id)
    .catch((err) => console.error(`[createCourse] unexpected generation error for ${id}:`, err))
    .finally(() => activeGenerations.delete(slot));

  // 202 Accepted: the request is valid and the work has started, not finished.
  res.status(202).json({ id, status: course.status, editToken });
}

// ---------------------------------------------------------------------------
// GET /api/courses?ids=a,b,c   - the browser's My Courses library
// ---------------------------------------------------------------------------
export async function listCourses(req, res) {
  const raw = typeof req.query.ids === "string" ? req.query.ids : "";
  const ids = [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];

  if (ids.length > MAX_IDS_PER_LIST) throw httpError(400, `At most ${MAX_IDS_PER_LIST} course ids per request`);
  const invalid = ids.filter((id) => !/^[a-f0-9]{24}$/i.test(id));
  if (invalid.length) throw httpError(400, `Invalid course id(s): ${invalid.join(", ")}`);
  if (ids.length === 0) return res.json({ courses: [], missing: [] });

  const found = await Course.find({ _id: { $in: ids } })
    .select("topic title description status createdAt lessons.status lessons.isCompleted lessons.quizScore lessons.quiz.answer")
    .sort({ createdAt: -1 })
    .lean();

  const foundIds = new Set(found.map((c) => c._id.toString()));
  res.json({
    courses: found.map(toCourseSummary),
    missing: ids.filter((id) => !foundIds.has(id)), // deleted or expired - frontend removes them
  });
}

// ---------------------------------------------------------------------------
// GET /api/courses/:id   - polled every 2s while generating
// ---------------------------------------------------------------------------
export async function getCourse(req, res) {
  const course = await Course.findById(req.params.id).lean();
  if (!course) throw httpError(404, "Course not found");

  // Keep active courses alive for retention, but write at most once a day
  // (polling every 2s must not turn every read into a write).
  if (Date.now() - new Date(course.lastAccessedAt).getTime() > ACCESS_TOUCH_INTERVAL_MS) {
    await Course.updateOne({ _id: course._id }, { $set: { lastAccessedAt: new Date() } });
  }

  res.json(toPublicCourse(course));
}

// ---------------------------------------------------------------------------
// DELETE /api/courses/:id   (needs edit token)
// ---------------------------------------------------------------------------
export async function deleteCourse(req, res) {
  await loadOwnedCourse(req);
  await Course.deleteOne({ _id: req.params.id });
  // A running background job notices the deletion and stops on its own.
  res.status(204).end();
}

// ---------------------------------------------------------------------------
// POST /api/courses/:id/lessons/:index/retry   (needs edit token)
// Regenerates ONE failed lesson; everything else is untouched.
// ---------------------------------------------------------------------------
export async function retryLesson(req, res) {
  const course = await loadOwnedCourse(req);
  const index = req.lessonIndex;
  const lesson = getLesson(course, index);
  if (lesson.status !== "failed") {
    throw httpError(409, `Only failed lessons can be retried (lesson ${index + 1} is ${lesson.status})`);
  }

  // Atomic claim: only succeeds if the lesson is STILL failed, so two quick
  // clicks can't start two generations of the same lesson.
  const claim = await Course.updateOne(
    { _id: course._id, [`lessons.${index}.status`]: "failed" },
    { $set: { [`lessons.${index}.status`]: "pending", status: "generating", generationError: "" } }
  );
  if (claim.modifiedCount === 0) throw httpError(409, "This lesson is already being retried");

  const jobKey = Symbol(`${course._id}:${index}`);
  activeGenerations.add(jobKey);
  generateLesson(course._id, index)
    .catch(() => {}) // generateLesson already marked the lesson failed
    .then(() => refreshCourseStatus(course._id))
    .catch((err) => console.error(`[retryLesson] unexpected error for ${course._id} lesson ${index + 1}:`, err))
    .finally(() => activeGenerations.delete(jobKey));

  res.status(202).json({ id: course._id, lessonIndex: index, status: "pending" });
}

// ---------------------------------------------------------------------------
// PATCH /api/courses/:id/lessons/:index/complete   body: { isCompleted: boolean }
// ---------------------------------------------------------------------------
export async function setLessonCompletion(req, res) {
  const { isCompleted } = req.body ?? {};
  if (typeof isCompleted !== "boolean") throw httpError(400, "isCompleted must be true or false");

  const course = await loadOwnedCourse(req);
  const index = req.lessonIndex;
  const lesson = getLesson(course, index);
  if (lesson.status !== "done") throw httpError(409, "A lesson can only be completed after it has been generated");

  // Only this one field is ever written - clients can't touch anything else.
  await Course.updateOne(
    { _id: course._id, [`lessons.${index}.status`]: "done" },
    { $set: { [`lessons.${index}.isCompleted`]: isCompleted } }
  );

  res.json({ lessonIndex: index, isCompleted });
}

// ---------------------------------------------------------------------------
// POST /api/courses/:id/lessons/:index/quiz   body: { answers: [optionIndex, ...] }
// The score is calculated HERE; the client never sends a score.
// ---------------------------------------------------------------------------
export async function submitQuiz(req, res) {
  const { answers } = req.body ?? {};
  const course = await loadOwnedCourse(req);
  const index = req.lessonIndex;
  const lesson = getLesson(course, index);

  if (lesson.status !== "done") throw httpError(409, "This lesson's quiz isn't available yet");
  if (lesson.quizScore !== null && lesson.quizScore !== undefined) {
    throw httpError(409, "This quiz has already been submitted");
  }
  if (!Array.isArray(answers) || answers.length !== lesson.quiz.length) {
    throw httpError(400, `answers must be an array of ${lesson.quiz.length} option indexes`);
  }
  answers.forEach((a, i) => {
    const optionCount = lesson.quiz[i].options.length;
    if (!Number.isInteger(a) || a < 0 || a >= optionCount) {
      throw httpError(400, `Answer ${i + 1} must be an integer from 0 to ${optionCount - 1}`);
    }
  });

  const results = lesson.quiz.map((q, i) => ({
    correct: answers[i] === q.answer,
    selected: answers[i],
    answer: q.answer,
    explanation: q.explanation,
  }));
  const score = results.filter((r) => r.correct).length;

  // Conditional on "not yet submitted" so a double-click can't save twice.
  //
  // Careful: a plain filter { "lessons.1.quizScore": null } does NOT work.
  // MongoDB also reads "lessons.1" as "a field named 1 inside any lesson",
  // which is always missing, and null matches missing fields - so that
  // condition is always true. $arrayElemAt reads exactly the lesson at `index`.
  const lessonAt = { $arrayElemAt: ["$lessons", index] };
  const saved = await Course.updateOne(
    {
      _id: course._id,
      $expr: {
        $and: [
          { $eq: [{ $getField: { field: "status", input: lessonAt } }, "done"] },
          { $eq: [{ $ifNull: [{ $getField: { field: "quizScore", input: lessonAt } }, null] }, null] },
        ],
      },
    },
    { $set: { [`lessons.${index}.quizScore`]: score, [`lessons.${index}.quizAnswers`]: answers } }
  );
  if (saved.modifiedCount === 0) throw httpError(409, "This quiz has already been submitted");

  res.json({ lessonIndex: index, score, total: lesson.quiz.length, results });
}
