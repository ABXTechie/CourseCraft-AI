import { useEffect, useState } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import { getCourseIds, LIBRARY_CHANGED_EVENT } from "../services/library.js";

export function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#4f46e5" />
      <path d="M9 11.5 16 8l7 3.5-7 3.5z" fill="#fff" />
      <path d="M11 14v5c0 1.7 2.2 3 5 3s5-1.3 5-3v-5" fill="none" stroke="#fff" strokeWidth="2" />
    </svg>
  );
}

export default function Navbar() {
  const location = useLocation();
  const [courseCount, setCourseCount] = useState(0);

  // Re-read the library on route changes, on changes made in this tab
  // (LIBRARY_CHANGED_EVENT) and on changes made in other tabs ("storage").
  useEffect(() => {
    setCourseCount(getCourseIds().length);
  }, [location]);

  useEffect(() => {
    const update = () => setCourseCount(getCourseIds().length);
    window.addEventListener(LIBRARY_CHANGED_EVENT, update);
    window.addEventListener("storage", update);
    return () => {
      window.removeEventListener(LIBRARY_CHANGED_EVENT, update);
      window.removeEventListener("storage", update);
    };
  }, []);

  return (
    <header className="navbar">
      <nav className="container navbar-inner" aria-label="Main">
        <Link to="/" className="brand" aria-label="CourseCraft AI home">
          <BrandMark />
          <span className="brand-text">
            CourseCraft <span className="brand-ai">AI</span>
          </span>
        </Link>

        <div className="nav-links">
          <NavLink to="/" end className="nav-link">
            New course
          </NavLink>
          <NavLink to="/my-courses" className="nav-link">
            My Courses
            {courseCount > 0 && <span className="nav-count">{courseCount}</span>}
          </NavLink>
        </div>
      </nav>
    </header>
  );
}
