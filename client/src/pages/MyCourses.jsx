import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import CourseCard from "../components/CourseCard.jsx";
import { deleteCourse, listCourses } from "../services/api.js";
import { getCourseIds, getEditToken, removeCourse, removeCourses } from "../services/library.js";

const REFRESH_WHILE_GENERATING_MS = 4000;

export default function MyCourses() {
  const [courses, setCourses] = useState(null); // null = first load in progress
  const [error, setError] = useState("");
  const [cleanedUp, setCleanedUp] = useState(0); // courses dropped because they no longer exist
  const [reloadKey, setReloadKey] = useState(0);

  // Load the library: ids come from localStorage, details from the API in ONE request.
  // While any course is still generating, refresh every few seconds (chained
  // timeouts, same pattern as the course page) so statuses update by themselves.
  useEffect(() => {
    let cancelled = false;
    let timer = null;

    async function load() {
      const ids = getCourseIds(); // newest first
      try {
        const { courses: found, missing } = await listCourses(ids);
        if (cancelled) return;

        if (missing.length > 0) {
          removeCourses(missing); // deleted or expired on the server
          setCleanedUp((n) => n + missing.length);
        }
        const order = new Map(ids.map((id, i) => [id, i]));
        setCourses(found.sort((a, b) => order.get(a.id) - order.get(b.id)));
        setError("");

        if (found.some((c) => c.status === "generating")) {
          timer = setTimeout(load, REFRESH_WHILE_GENERATING_MS);
        }
      } catch (err) {
        if (!cancelled) setError(err.message);
      }
    }

    load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [reloadKey]);

  useEffect(() => {
    document.title = "My Courses · CourseCraft AI";
  }, []);

  const handleRemove = useCallback((id) => {
    removeCourse(id);
    setCourses((prev) => prev.filter((c) => c.id !== id));
  }, []);

  const handleDelete = useCallback(async (id) => {
    try {
      await deleteCourse(id);
    } catch (err) {
      if (err.status !== 404) throw err; // 404: already gone - just tidy up below
    }
    removeCourse(id);
    setCourses((prev) => prev.filter((c) => c.id !== id));
  }, []);

  const count = courses?.length ?? 0;

  return (
    <div className="container page-pad">
      <header className="library-header">
        <div>
          <h1 className="page-heading library-title">My Courses</h1>
          <p className="library-subtitle">
            {courses === null
              ? "Loading your library…"
              : count === 0
                ? "Courses you generate will appear here."
                : `${count} course${count === 1 ? "" : "s"} in this browser.`}
          </p>
        </div>
        <Link to="/" className="btn btn-primary">
          + New mini-course
        </Link>
      </header>

      <p className="library-note">
        <strong>Saved in this browser only.</strong> There are no accounts, so your library lives in this browser's
        storage. It won't appear on other devices, and clearing site data removes it. Courses are deleted from
        our servers after 60 days without a visit.
      </p>

      {cleanedUp > 0 && (
        <div className="alert alert-warning library-alert">
          {cleanedUp} course{cleanedUp === 1 ? " was" : "s were"} removed from your library because{" "}
          {cleanedUp === 1 ? "it no longer exists" : "they no longer exist"} (deleted or expired).
        </div>
      )}

      {error && (
        <div className="alert alert-error library-alert" role="alert">
          <span>{error}</span>
          <button type="button" className="btn btn-sm btn-secondary" onClick={() => setReloadKey((k) => k + 1)}>
            Try again
          </button>
        </div>
      )}

      {courses === null && !error && (
        <div className="course-grid" aria-hidden="true">
          {[0, 1, 2].map((i) => (
            <div key={i} className="course-card course-card-skeleton">
              <span className="skeleton-line" style={{ width: "30%" }} />
              <span className="skeleton-line" style={{ width: "80%", height: 18 }} />
              <span className="skeleton-line" style={{ width: "55%" }} />
              <span className="skeleton-line" style={{ width: "100%" }} />
            </div>
          ))}
        </div>
      )}

      {courses !== null && count === 0 && !error && (
        <div className="empty-state">
          <div className="empty-icon" aria-hidden="true">📚</div>
          <h2>No courses yet</h2>
          <p>Pick any topic and CourseCraft will turn it into a short, interactive mini-course.</p>
          <Link to="/" className="btn btn-primary btn-lg">
            Generate your first mini-course →
          </Link>
        </div>
      )}

      {count > 0 && (
        <div className="course-grid">
          {courses.map((course) => (
            <CourseCard
              key={course.id}
              course={course}
              canDelete={Boolean(getEditToken(course.id))}
              onRemove={handleRemove}
              onDelete={handleDelete}
            />
          ))}
        </div>
      )}
    </div>
  );
}
