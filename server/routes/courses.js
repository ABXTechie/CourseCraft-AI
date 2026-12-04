import { Router } from "express";
import rateLimit from "express-rate-limit";
import { MAX_LESSONS } from "../models/Course.js";
import { httpError } from "../middleware/errorMiddleware.js";
import {
  createCourse,
  listCourses,
  getCourse,
  deleteCourse,
  retryLesson,
  setLessonCompletion,
  submitQuiz,
} from "../controllers/courseController.js";

const router = Router();

// ---------------------------------------------------------------------------
// Stricter limits on the endpoints that spend LLM quota.
// ---------------------------------------------------------------------------
const createLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  limit: 10, // 10 new courses per IP per hour
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "You've generated a lot of courses recently. Please try again in an hour." },
});

const retryLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 20, // 20 lesson retries per IP per hour
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many retries. Please wait a while before trying again." },
});

// ---------------------------------------------------------------------------
// Parameter validation - runs before any handler that uses :id or :index.
// ---------------------------------------------------------------------------
router.param("id", (req, res, next, id) => {
  // Checking the format first means malformed ids never reach MongoDB.
  if (!/^[a-f0-9]{24}$/i.test(id)) return next(httpError(400, "Invalid course id"));
  next();
});

router.param("index", (req, res, next, index) => {
  // Strict: only plain non-negative integers ("1", not "1.5", "-1", "01e0").
  if (!/^\d{1,2}$/.test(index) || Number(index) >= MAX_LESSONS) {
    return next(httpError(400, `Lesson index must be an integer from 0 to ${MAX_LESSONS - 1}`));
  }
  req.lessonIndex = Number(index);
  next();
});

// ---------------------------------------------------------------------------
// Routes (Express 5 forwards errors thrown in async handlers automatically)
// ---------------------------------------------------------------------------
router.post("/", createLimiter, createCourse);
router.get("/", listCourses);
router.get("/:id", getCourse);
router.delete("/:id", deleteCourse);
router.post("/:id/lessons/:index/retry", retryLimiter, retryLesson);
router.patch("/:id/lessons/:index/complete", setLessonCompletion);
router.post("/:id/lessons/:index/quiz", submitQuiz);

export default router;
