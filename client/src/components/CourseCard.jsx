import { useState } from "react";
import { Link } from "react-router-dom";
import ProgressBar from "./ProgressBar.jsx";

const STATUS = {
  generating: { label: "Generating", className: "badge-generating" },
  ready: { label: "Ready", className: "badge-ready" },
  failed: { label: "Needs attention", className: "badge-failed" },
};

const dateFormat = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });

// One course in My Courses. Two different ways to get rid of a course:
//  - "Remove from library": forgets it in THIS browser only; the course still exists.
//  - "Delete permanently": deletes it from the database (needs this browser's edit token).
export default function CourseCard({ course, canDelete, onRemove, onDelete }) {
  const [confirming, setConfirming] = useState(null); // null | "remove" | "delete"
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const { progress } = course;
  const status = STATUS[course.status] ?? STATUS.failed;
  const allDone = progress.totalLessons > 0 && progress.lessonsCompleted === progress.totalLessons;
  const title = course.title || course.topic;

  async function confirm() {
    setBusy(true);
    setError("");
    try {
      if (confirming === "delete") await onDelete(course.id);
      else onRemove(course.id);
    } catch (err) {
      setError(err.message);
      setBusy(false);
      setConfirming(null);
    }
  }

  return (
    <article className="course-card">
      <div className="course-card-top">
        <span className={`badge ${status.className}`}>
          {course.status === "generating" && <span className="spinner" aria-hidden="true" />}
          {status.label}
        </span>
        {allDone && <span className="badge badge-complete">✓ Completed</span>}
      </div>

      <h2 className="course-card-title">
        <Link to={`/course/${course.id}`}>{title}</Link>
      </h2>
      <p className="course-card-topic">Topic: {course.topic}</p>

      <dl className="course-card-facts">
        <div>
          <dt>Lessons</dt>
          <dd>{progress.totalLessons || "–"}</dd>
        </div>
        <div>
          <dt>Quizzes</dt>
          <dd>{progress.quizAttempted > 0 ? `${progress.quizAttempted} taken` : "None yet"}</dd>
        </div>
        <div>
          <dt>Created</dt>
          <dd>{dateFormat.format(new Date(course.createdAt))}</dd>
        </div>
      </dl>

      {progress.totalLessons > 0 && (
        <ProgressBar
          size="sm"
          label="Progress"
          value={progress.lessonsCompleted}
          max={progress.totalLessons}
        />
      )}

      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {confirming ? (
        <div className="course-card-confirm" role="alertdialog" aria-label="Confirm">
          <p>
            {confirming === "delete"
              ? "Delete this course permanently? This can't be undone."
              : "Remove from My Courses? The course itself isn't deleted."}
          </p>
          <div className="course-card-actions">
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirming(null)} disabled={busy}>
              Cancel
            </button>
            <button
              type="button"
              className={`btn btn-sm ${confirming === "delete" ? "btn-danger-solid" : "btn-secondary"}`}
              onClick={confirm}
              disabled={busy}
            >
              {busy && <span className="spinner" aria-hidden="true" />}
              {confirming === "delete" ? "Delete" : "Remove"}
            </button>
          </div>
        </div>
      ) : (
        <div className="course-card-actions">
          <Link to={`/course/${course.id}`} className="btn btn-sm btn-primary">
            {progress.lessonsCompleted > 0 && !allDone ? "Continue" : "Open course"}
          </Link>
          <div className="course-card-secondary">
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirming("remove")}>
              Remove
            </button>
            {canDelete && (
              <button type="button" className="btn btn-sm btn-ghost danger-text" onClick={() => setConfirming("delete")}>
                Delete
              </button>
            )}
          </div>
        </div>
      )}
    </article>
  );
}
