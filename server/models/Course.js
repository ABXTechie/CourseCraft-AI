import mongoose from "mongoose";

// Limits shared with controllers/prompts so validation stays in one place.
export const TOPIC_MIN_LENGTH = 3;
export const TOPIC_MAX_LENGTH = 120;
export const MIN_LESSONS = 3;
export const MAX_LESSONS = 4;
export const OPTIONS_PER_QUESTION = 4;
export const MIN_QUIZ_QUESTIONS = 2;
export const MAX_QUIZ_QUESTIONS = 3;

// ---------------------------------------------------------------------------
// Quiz question - embedded inside a lesson.
// ---------------------------------------------------------------------------
const quizQuestionSchema = new mongoose.Schema(
  {
    question: { type: String, required: true, trim: true },
    options: {
      type: [{ type: String, trim: true }],
      validate: {
        validator: (opts) => opts.length === OPTIONS_PER_QUESTION && opts.every((o) => o.length > 0),
        message: `A quiz question needs exactly ${OPTIONS_PER_QUESTION} non-empty options`,
      },
    },
    // Zero-based index into `options`.
    answer: {
      type: Number,
      required: true,
      validate: {
        validator: Number.isInteger,
        message: "Quiz answer must be an integer index",
      },
      min: 0,
      max: OPTIONS_PER_QUESTION - 1,
    },
    explanation: { type: String, required: true, trim: true },
  },
  { _id: false } // questions are addressed by position, they don't need their own ids
);

// ---------------------------------------------------------------------------
// Lesson - embedded inside a course.
// Two independent states live here:
//   status      -> did the AI GENERATE this lesson?   (pending | done | failed)
//   isCompleted -> did the USER finish learning it?   (true | false)
// A lesson can be "done" (generated) while the user hasn't opened it yet.
// ---------------------------------------------------------------------------
const lessonSchema = new mongoose.Schema(
  {
    // Set in stage 1 (outline)
    title: { type: String, required: true, trim: true },
    goal: { type: String, required: true, trim: true },

    // Set in stage 2 (lesson generation)
    content: { type: String, default: "" }, // Markdown
    example: { type: String, default: "" },
    codeExample: { type: String, default: "" }, // empty for non-programming topics
    keyTakeaways: { type: [String], default: [] },
    quiz: { type: [quizQuestionSchema], default: [] },

    // Generation status
    status: {
      type: String,
      enum: ["pending", "done", "failed"],
      default: "pending",
    },

    // Learning progress
    isCompleted: { type: Boolean, default: false },
    quizScore: { type: Number, min: 0, default: null }, // number of correct answers; null = not attempted
    quizAnswers: { type: [Number], default: [] }, // user's chosen option per question, to replay feedback on revisit
  },
  { _id: false }
);

// ---------------------------------------------------------------------------
// Course - the one top-level document.
// ---------------------------------------------------------------------------
const courseSchema = new mongoose.Schema(
  {
    topic: {
      type: String,
      required: [true, "Topic is required"],
      trim: true,
      minlength: [TOPIC_MIN_LENGTH, `Topic must be at least ${TOPIC_MIN_LENGTH} characters`],
      maxlength: [TOPIC_MAX_LENGTH, `Topic must be at most ${TOPIC_MAX_LENGTH} characters`],
    },
    // Empty until the outline is generated.
    title: { type: String, default: "", trim: true },
    description: { type: String, default: "", trim: true },

    // Course-level generation status:
    //   generating -> outline/lessons still being produced
    //   ready      -> every lesson generated successfully
    //   failed     -> outline failed, or at least one lesson failed (retryable)
    status: {
      type: String,
      enum: ["generating", "ready", "failed"],
      default: "generating",
    },
    // User-facing reason when status is "failed" (never raw provider errors).
    generationError: { type: String, default: "" },

    // No accounts, so the browser that created the course gets a random secret
    // "edit token" (kept in its localStorage). Only its SHA-256 hash is stored.
    // Writes (progress, quiz, retry, delete) require the token; reading only
    // needs the course id. select:false keeps it out of every query by default.
    ownerTokenHash: { type: String, select: false },

    // Retention: courses nobody has opened for RETENTION_DAYS are deleted
    // automatically by MongoDB's TTL monitor.
    lastAccessedAt: { type: Date, default: Date.now },

    lessons: {
      type: [lessonSchema],
      default: [],
      validate: {
        validator: (lessons) => lessons.length <= MAX_LESSONS,
        message: `A course can have at most ${MAX_LESSONS} lessons`,
      },
    },
  },
  {
    timestamps: true, // createdAt / updatedAt
    versionKey: false, // drop the internal __v field from documents
  }
);

export const RETENTION_DAYS = 60;

// My Courses lists newest first.
courseSchema.index({ createdAt: -1 });
// TTL index: MongoDB deletes a document RETENTION_DAYS after its lastAccessedAt.
courseSchema.index({ lastAccessedAt: 1 }, { expireAfterSeconds: RETENTION_DAYS * 24 * 60 * 60 });

const Course = mongoose.model("Course", courseSchema);
export default Course;
