// Every HTTP call to the backend goes through this file.
import axios from "axios";
import { getEditToken } from "./library.js";

// Development: "/api" is proxied to localhost:5000 by Vite (vite.config.js).
// Production: VITE_API_URL is the Render backend URL, e.g. https://coursecraft-api.onrender.com
// (Only public values belong in VITE_ variables - they end up in the browser bundle.)
const baseURL = import.meta.env.VITE_API_URL
  ? `${import.meta.env.VITE_API_URL.replace(/\/$/, "")}/api`
  : "/api";

const http = axios.create({
  baseURL,
  timeout: 20000, // generation runs in the background, so API calls themselves are quick
});

// Turn axios errors into one predictable shape for the UI:
//   err.message - text that is safe to show the user
//   err.status  - HTTP status (undefined if the server couldn't be reached)
http.interceptors.response.use(
  (response) => response,
  (error) => {
    const status = error.response?.status;
    let message = error.response?.data?.error;
    if (!message) {
      // Our API always answers with { error }. A 5xx without it came from
      // something in between (dev proxy, hosting gateway): the API wasn't reached.
      if (error.code === "ECONNABORTED") message = "The server took too long to respond. Please try again.";
      else if (!error.response || status >= 500) message = "Can't reach CourseCraft right now. Check your connection and try again.";
      else message = "Something went wrong. Please try again.";
    }
    const friendly = new Error(message);
    friendly.status = status;
    return Promise.reject(friendly);
  }
);

// Write requests carry the course's edit token (if this browser has one).
const withToken = (id) => {
  const token = getEditToken(id);
  return token ? { headers: { "X-Course-Token": token } } : {};
};

// ---- Courses ---------------------------------------------------------------
export async function createCourse(topic) {
  const { data } = await http.post("/courses", { topic });
  return data; // { id, status, editToken }
}

export async function getCourse(id) {
  const { data } = await http.get(`/courses/${id}`);
  return data;
}

export async function listCourses(ids) {
  if (ids.length === 0) return { courses: [], missing: [] };
  const { data } = await http.get("/courses", { params: { ids: ids.join(",") } });
  return data; // { courses, missing }
}

export async function deleteCourse(id) {
  await http.delete(`/courses/${id}`, withToken(id));
}

// ---- Lessons ---------------------------------------------------------------
export async function retryLesson(id, index) {
  const { data } = await http.post(`/courses/${id}/lessons/${index}/retry`, null, withToken(id));
  return data;
}

export async function setLessonCompletion(id, index, isCompleted) {
  const { data } = await http.patch(`/courses/${id}/lessons/${index}/complete`, { isCompleted }, withToken(id));
  return data;
}

export async function submitQuiz(id, index, answers) {
  const { data } = await http.post(`/courses/${id}/lessons/${index}/quiz`, { answers }, withToken(id));
  return data; // { score, total, results: [{ correct, selected, answer, explanation }] }
}
