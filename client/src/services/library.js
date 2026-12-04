// The browser's course library, kept in localStorage.
//
// There are no accounts, so "My Courses" is simply a list of the courses this
// browser created: [{ id, editToken, addedAt }]. The editToken proves to the
// API that this browser may change the course (progress, quiz, retry, delete).
//
// Limitation (by design): localStorage belongs to one browser on one device.
// Courses don't sync across devices, and clearing site data forgets them.

const STORAGE_KEY = "coursecraft.library.v1";
// Fired on every change in this tab (the browser's "storage" event only fires in OTHER tabs).
export const LIBRARY_CHANGED_EVENT = "coursecraft:library-changed";
const MAX_COURSES = 50; // matches the API's limit for GET /api/courses?ids=
const ID_PATTERN = /^[a-f0-9]{24}$/i;

function isValidEntry(entry) {
  return (
    entry &&
    typeof entry === "object" &&
    typeof entry.id === "string" &&
    ID_PATTERN.test(entry.id) &&
    (entry.editToken === null || typeof entry.editToken === "string")
  );
}

// Read defensively: storage may be unavailable (privacy mode), corrupted,
// or edited by hand. Any of those should give an empty or cleaned library,
// never a crash.
export function getLibrary() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    return parsed.filter((entry) => {
      if (!isValidEntry(entry) || seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    });
  } catch {
    return [];
  }
}

function saveLibrary(entries) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(0, MAX_COURSES)));
    window.dispatchEvent(new Event(LIBRARY_CHANGED_EVENT));
    return true;
  } catch {
    return false; // storage full or disabled - the app still works, just without a saved library
  }
}

// Newest first; adding an id that already exists keeps its token and moves it to the top.
export function addCourse(id, editToken = null) {
  if (!ID_PATTERN.test(id)) return;
  const existing = getLibrary().find((e) => e.id === id);
  const entry = {
    id,
    editToken: editToken ?? existing?.editToken ?? null,
    addedAt: existing?.addedAt ?? new Date().toISOString(),
  };
  saveLibrary([entry, ...getLibrary().filter((e) => e.id !== id)]);
}

export function removeCourse(id) {
  saveLibrary(getLibrary().filter((e) => e.id !== id));
}

export function removeCourses(ids) {
  const drop = new Set(ids);
  saveLibrary(getLibrary().filter((e) => !drop.has(e.id)));
}

export function getEditToken(id) {
  return getLibrary().find((e) => e.id === id)?.editToken ?? null;
}

export function getCourseIds() {
  return getLibrary().map((e) => e.id);
}
