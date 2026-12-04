import { Link, Route, Routes, useParams } from "react-router-dom";
import Navbar from "./components/Navbar.jsx";
import Home from "./pages/Home.jsx";
import Course from "./pages/Course.jsx";
import MyCourses from "./pages/MyCourses.jsx";

// key={id} gives every course a fresh Course component, so state (and its
// polling) never leaks from one course to another when navigating between them.
function CourseRoute() {
  const { id } = useParams();
  return <Course key={id} />;
}

function NotFound() {
  return (
    <div className="center-page">
      <h1>Page not found</h1>
      <p>The page you're looking for doesn't exist or has moved.</p>
      <Link to="/" className="btn btn-primary">
        Generate a mini-course
      </Link>
    </div>
  );
}

export default function App() {
  return (
    <div className="app">
      <Navbar />
      <main className="app-main">
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/course/:id" element={<CourseRoute />} />
          <Route path="/my-courses" element={<MyCourses />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
      <footer className="footer">
        <div className="container footer-inner">
          <span>CourseCraft AI · Understand anything, one mini-course at a time.</span>
          <span>AI-generated content can contain mistakes. Verify important facts.</span>
        </div>
      </footer>
    </div>
  );
}
