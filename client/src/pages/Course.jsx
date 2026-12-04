import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { getCourse, retryLesson, setLessonCompletion, submitQuiz } from "../services/api.js";
import { addCourse, getCourseIds, getEditToken, removeCourse } from "../services/library.js";
import LessonView from "../components/LessonView.jsx";
import ProgressBar from "../components/ProgressBar.jsx";
import LoadingState from "../components/LoadingState.jsx";

const POLL_INTERVAL_MS = 2000; // while the course is generating
const RECONNECT_DELAY_MS = 5000; // after a failed request
const ID_PATTERN = /^[a-f0-9]{24}$/i;

// Immutable update of one lesson inside the course state.
function updateLesson(course, index, patch) {
  return {
    ...course,
    lessons: course.lessons.map((lesson) =>
      lesson.index === index ? { ...lesson, ...(typeof patch === "function" ? patch(lesson) : patch) } : lesson
    ),
  };
}

// Lessons are generated one at a time, so only one pending lesson is actually
// being written; the others are waiting their turn.
function LessonStatusIcon({ lesson, isWriting = false }) {
  if (lesson.status === "pending" && isWriting) return <span className="status-icon pending"><span className="spinner" /></span>;
  if (lesson.status === "pending") return <span className="status-icon queued">{lesson.index + 1}</span>;
  if (lesson.status === "failed") return <span className="status-icon failed">!</span>;
  if (lesson.isCompleted) return <span className="status-icon completed">✓</span>;
  return <span className="status-icon ready">{lesson.index + 1}</span>;
}

function lessonMeta(lesson, isWriting = false) {
  if (lesson.status === "pending") return isWriting ? "Writing…" : "Queued";
  if (lesson.status === "failed") return "Couldn't be generated";
  const quiz = lesson.quizSubmitted ? ` · Quiz ${lesson.quizScore}/${lesson.quiz.length}` : "";
  return (lesson.isCompleted ? "Completed" : "Ready to learn") + quiz;
}

// ---------------------------------------------------------------------------
// End-of-course summary
// ---------------------------------------------------------------------------
function CourseSummary({ course, onOpenLesson }) {
  const { progress, lessons } = course;
  const allCompleted = progress.totalLessons > 0 && progress.lessonsCompleted === progress.totalLessons;
  const quizzed = lessons.filter((l) => l.quizSubmitted);
  const questionsAnswered = quizzed.reduce((sum, l) => sum + l.quiz.length, 0);
  const percent = questionsAnswered ? Math.round((progress.quizCorrect / questionsAnswered) * 100) : null;

  return (
    <article className="summary">
      <header className="summary-hero">
        <span className="summary-badge" aria-hidden="true">{allCompleted ? "🎉" : "🧭"}</span>
        <h1>{allCompleted ? "Course complete!" : "Your progress so far"}</h1>
        <p>
          {allCompleted
            ? `You finished every lesson of "${course.title}".`
            : `${progress.totalLessons - progress.lessonsCompleted} lesson(s) left in "${course.title}".`}
        </p>
      </header>

      <div className="summary-stats">
        <div className="stat">
          <span className="stat-value">
            {progress.lessonsCompleted}/{progress.totalLessons}
          </span>
          <span className="stat-label">Lessons completed</span>
        </div>
        <div className="stat">
          <span className="stat-value">{percent === null ? "–" : `${percent}%`}</span>
          <span className="stat-label">
            {percent === null ? "No quizzes taken yet" : `Quiz score (${progress.quizCorrect}/${questionsAnswered} correct)`}
          </span>
        </div>
        <div className="stat">
          <span className="stat-value">
            {quizzed.length}/{lessons.length}
          </span>
          <span className="stat-label">Quizzes taken</span>
        </div>
      </div>

      <section className="summary-section">
        <h2 className="panel-title">Lessons</h2>
        <ul className="summary-lessons">
          {lessons.map((lesson) => (
            <li key={lesson.index}>
              <LessonStatusIcon lesson={lesson} />
              <div className="summary-lesson-text">
                <span className="summary-lesson-title">{lesson.title}</span>
                <span className="summary-lesson-meta">{lessonMeta(lesson)}</span>
              </div>
              <button type="button" className="btn btn-sm btn-secondary" onClick={() => onOpenLesson(lesson.index)}>
                Revisit
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section className="summary-section">
        <h2 className="panel-title">Key takeaways</h2>
        {lessons
          .filter((l) => l.status === "done")
          .map((lesson) => (
            <div key={lesson.index} className="summary-takeaways">
              <h3>{lesson.title}</h3>
              <ul className="takeaways">
                {lesson.keyTakeaways.map((t, i) => (
                  <li key={i}>{t}</li>
                ))}
              </ul>
            </div>
          ))}
      </section>

      <div className="summary-actions">
        <Link to="/" className="btn btn-primary btn-lg">
          Generate another mini-course →
        </Link>
        <Link to="/my-courses" className="btn btn-secondary btn-lg">
          View My Courses
        </Link>
      </div>
    </article>
  );
}

// ---------------------------------------------------------------------------
// Course page
// ---------------------------------------------------------------------------
export default function Course() {
  const { id } = useParams();
  const isValidId = ID_PATTERN.test(id);

  const [course, setCourse] = useState(null);
  const [notFound, setNotFound] = useState(!isValidId);
  const [connectionError, setConnectionError] = useState("");
  const [pollKey, setPollKey] = useState(0); // bump to (re)start polling, e.g. after a retry
  const [selected, setSelected] = useState(null); // lesson index, or "summary"
  const [retrying, setRetrying] = useState([]); // lesson indexes with a retry request in flight
  const [savingCompletion, setSavingCompletion] = useState(false);
  const [actionError, setActionError] = useState("");
  const [inLibrary, setInLibrary] = useState(() => getCourseIds().includes(id));
  const canEdit = Boolean(getEditToken(id));
  const mainRef = useRef(null);

  // ---- Polling ------------------------------------------------------------
  // Fetch the course, and while it's still generating fetch again 2s AFTER the
  // previous response arrives. Chaining setTimeout (instead of setInterval)
  // guarantees requests never overlap, even when the server is slow.
  // The cleanup stops the chain when the page unmounts or the id changes.
  useEffect(() => {
    if (!isValidId) return;
    let cancelled = false;
    let timer = null;

    async function poll() {
      try {
        const data = await getCourse(id);
        if (cancelled) return;
        setCourse(data);
        setConnectionError("");
        if (data.status === "generating") timer = setTimeout(poll, POLL_INTERVAL_MS);
        // "ready" / "failed" are terminal: polling stops here.
      } catch (err) {
        if (cancelled) return;
        if (err.status === 404) {
          setNotFound(true);
          return;
        }
        setConnectionError(err.message);
        timer = setTimeout(poll, RECONNECT_DELAY_MS); // keep trying while offline
      }
    }

    poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [id, isValidId, pollKey]);

  // A course that no longer exists (deleted or expired) leaves the library.
  useEffect(() => {
    if (notFound && isValidId && getCourseIds().includes(id)) {
      removeCourse(id);
      setInLibrary(false);
    }
  }, [notFound, id, isValidId]);

  // First time lessons are available: open the first unfinished one.
  useEffect(() => {
    if (!course || selected !== null || course.lessons.length === 0) return;
    const next = course.lessons.findIndex((l) => l.status === "done" && !l.isCompleted);
    setSelected(next >= 0 ? next : 0);
  }, [course, selected]);

  useEffect(() => {
    document.title = course?.title ? `${course.title} · CourseCraft AI` : "CourseCraft AI";
  }, [course?.title]);

  const refresh = useCallback(async () => {
    try {
      setCourse(await getCourse(id));
    } catch {
      /* polling / next action will surface problems */
    }
  }, [id]);

  // Scroll to the top of the lesson content (not the page): on mobile the
  // sidebar sits above the lesson, so scrolling to 0 would hide the lesson.
  function select(target) {
    setSelected(target);
    setActionError("");
    const main = mainRef.current;
    if (!main) return;
    const navHeight = 64;
    const top = main.getBoundingClientRect().top + window.scrollY - navHeight - 16;
    window.scrollTo({ top: Math.max(top, 0), behavior: "smooth" });
  }

  // ---- Actions --------------------------------------------------------------
  async function handleRetry(index) {
    if (retrying.includes(index)) return;
    setActionError("");
    setRetrying((prev) => [...prev, index]);
    try {
      await retryLesson(id, index);
      setCourse((prev) => ({ ...updateLesson(prev, index, { status: "pending" }), status: "generating", generationError: "" }));
      setPollKey((k) => k + 1); // course is generating again -> restart polling
    } catch (err) {
      setActionError(err.message);
      if (err.status === 409) refresh();
    } finally {
      setRetrying((prev) => prev.filter((i) => i !== index));
    }
  }

  async function handleToggleComplete(index, isCompleted) {
    setSavingCompletion(true);
    setActionError("");
    setCourse((prev) => updateLesson(prev, index, { isCompleted })); // optimistic
    try {
      await setLessonCompletion(id, index, isCompleted);
      await refresh(); // updated progress totals
    } catch (err) {
      setCourse((prev) => updateLesson(prev, index, { isCompleted: !isCompleted })); // roll back
      setActionError(err.message);
    } finally {
      setSavingCompletion(false);
    }
  }

  // Throws on failure so the Quiz component can show the error.
  async function handleQuizSubmit(index, answers) {
    let result;
    try {
      result = await submitQuiz(id, index, answers);
    } catch (err) {
      if (err.status === 409) await refresh(); // already submitted elsewhere: show saved result
      throw err;
    }
    setCourse((prev) =>
      updateLesson(prev, index, (lesson) => ({
        quizSubmitted: true,
        quizScore: result.score,
        quizAnswers: answers,
        quiz: lesson.quiz.map((q, i) => ({ ...q, answer: result.results[i].answer, explanation: result.results[i].explanation })),
      }))
    );
    // Finishing the quiz completes the lesson.
    const lesson = course.lessons.find((l) => l.index === index);
    if (lesson && !lesson.isCompleted) {
      try {
        await setLessonCompletion(id, index, true);
      } catch {
        /* the learner can still mark it manually */
      }
    }
    await refresh();
  }

  function addToLibrary() {
    addCourse(id, null);
    setInLibrary(true);
  }

  function removeFromLibrary() {
    removeCourse(id);
    setInLibrary(false);
  }

  // ---- Render ---------------------------------------------------------------
  if (notFound) {
    return (
      <div className="center-page">
        <h1>Course not found</h1>
        <p>
          This course doesn't exist anymore. It may have been deleted, or removed automatically after 60 days
          without visits.
        </p>
        <Link to="/" className="btn btn-primary">
          Generate a new mini-course
        </Link>
      </div>
    );
  }

  if (!course) {
    return (
      <div className="container page-pad">
        {connectionError && <div className="alert alert-warning">{connectionError} Retrying…</div>}
        <LoadingState title="Loading your course…" />
      </div>
    );
  }

  const generating = course.status === "generating";

  // Outline stage: no lessons exist yet.
  if (course.lessons.length === 0) {
    return (
      <div className="container page-pad narrow">
        {generating ? (
          <>
            <p className="course-topic">{course.topic}</p>
            <h1 className="page-heading">Crafting your mini-course</h1>
            <LoadingState
              title="Designing the course outline…"
              message="Planning 3–4 lessons that build from the fundamentals. Lessons will appear here one by one."
              skeleton
            />
          </>
        ) : (
          <div className="outline-failed">
            <h1 className="page-heading">We couldn't create this course</h1>
            <p className="course-topic">Topic: {course.topic}</p>
            <div className="alert alert-error">{course.generationError || "Something went wrong."}</div>
            <div className="button-row">
              <Link to="/" className="btn btn-primary">
                Try another topic
              </Link>
              {inLibrary && (
                <button type="button" className="btn btn-secondary" onClick={removeFromLibrary}>
                  Remove from My Courses
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  const { progress } = course;
  const writingIndex = generating ? course.lessons.findIndex((l) => l.status === "pending") : -1;
  const lesson = typeof selected === "number" ? course.lessons[selected] : null;

  return (
    <div className="container course-layout">
      <aside className="course-sidebar">
        <div className="sidebar-card">
          <p className="course-topic">{course.topic}</p>
          <h1 className="course-title">{course.title}</h1>
          <p className="course-description">{course.description}</p>

          <ProgressBar label="Lessons completed" value={progress.lessonsCompleted} max={progress.totalLessons} />

          {generating && (
            <p className="generation-status" role="status">
              <span className="spinner spinner-accent" aria-hidden="true" />
              {writingIndex >= 0
                ? `Writing lesson ${writingIndex + 1} of ${course.lessons.length}…`
                : "Finishing up…"}
            </p>
          )}

          <nav aria-label="Lessons">
            <ol className="lesson-list">
              {course.lessons.map((l) => (
                <li key={l.index} className="lesson-list-row">
                  <button
                    type="button"
                    className={`lesson-item${selected === l.index ? " active" : ""}`}
                    onClick={() => select(l.index)}
                    aria-current={selected === l.index ? "step" : undefined}
                  >
                    <LessonStatusIcon lesson={l} isWriting={l.index === writingIndex} />
                    <span className="lesson-item-text">
                      <span className="lesson-item-title">{l.title}</span>
                      <span className={`lesson-item-meta ${l.status}`}>{lessonMeta(l, l.index === writingIndex)}</span>
                    </span>
                  </button>
                  {l.status === "failed" && canEdit && (
                    <button
                      type="button"
                      className="btn btn-sm btn-secondary lesson-retry"
                      onClick={() => handleRetry(l.index)}
                      disabled={retrying.includes(l.index)}
                      aria-label={`Retry lesson ${l.index + 1}`}
                    >
                      {retrying.includes(l.index) ? <span className="spinner" aria-hidden="true" /> : "Retry"}
                    </button>
                  )}
                </li>
              ))}
              <li className="lesson-list-row">
                <button
                  type="button"
                  className={`lesson-item summary-item${selected === "summary" ? " active" : ""}`}
                  onClick={() => select("summary")}
                  aria-current={selected === "summary" ? "step" : undefined}
                >
                  <span className="status-icon summary" aria-hidden="true">★</span>
                  <span className="lesson-item-text">
                    <span className="lesson-item-title">Course summary</span>
                    <span className="lesson-item-meta">Progress, scores & takeaways</span>
                  </span>
                </button>
              </li>
            </ol>
          </nav>
        </div>
      </aside>

      <div className="course-main" ref={mainRef}>
        {!canEdit && (
          <div className="alert alert-info">
            <span>
              You're viewing a shared course. Reading is open to everyone; progress and quizzes belong to the
              browser that created it.
            </span>
            {!inLibrary && (
              <button type="button" className="btn btn-sm btn-secondary" onClick={addToLibrary}>
                Add to My Courses
              </button>
            )}
          </div>
        )}
        {connectionError && <div className="alert alert-warning">{connectionError} Retrying…</div>}
        {course.status === "failed" && course.generationError && (
          <div className="alert alert-error">{course.generationError}</div>
        )}
        {actionError && (
          <div className="alert alert-error" role="alert">
            {actionError}
          </div>
        )}

        {selected === "summary" ? (
          <CourseSummary course={course} onOpenLesson={select} />
        ) : lesson ? (
          <LessonView
            lesson={lesson}
            totalLessons={course.lessons.length}
            canEdit={canEdit}
            isRetrying={retrying.includes(lesson.index)}
            isSavingCompletion={savingCompletion}
            onRetry={() => handleRetry(lesson.index)}
            onToggleComplete={(value) => handleToggleComplete(lesson.index, value)}
            onQuizSubmit={(answers) => handleQuizSubmit(lesson.index, answers)}
            onPrevious={() => select(lesson.index - 1)}
            onNext={() => select(lesson.index + 1)}
            onFinish={() => select("summary")}
          />
        ) : (
          <LoadingState title="Loading lesson…" />
        )}
      </div>
    </div>
  );
}
