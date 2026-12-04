// Shared test utilities. Tests use node's built-in test runner (node:test),
// so there are no test dependencies to install.

import mongoose from "mongoose";

// Each test file gets its own database (test files run in parallel processes).
export async function connectTestDb(name) {
  const base = process.env.MONGO_TEST_URI || "mongodb://127.0.0.1:27017";
  await mongoose.connect(`${base.replace(/\/$/, "")}/coursecraft_test_${name}`, { serverSelectionTimeoutMS: 5000 });
  await mongoose.connection.dropDatabase();
}

export async function disconnectTestDb() {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
}

// Keep test output readable: the app logs every LLM attempt.
export function silenceLogs(mock) {
  for (const method of ["log", "warn", "error"]) mock.method(console, method, () => {});
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(check, { timeoutMs = 5000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error("waitFor: condition not met in time");
}

// ---- Fake LLM outputs that pass all validators ---------------------------
export function fakeOutline(lessonCount = 4) {
  return {
    isLearnable: true,
    reason: "",
    title: "Fake Course",
    description: "A course made by the fake LLM.",
    lessons: Array.from({ length: lessonCount }, (_, i) => ({ title: `Lesson ${i + 1}`, goal: `Understand part ${i + 1}` })),
  };
}

// The correct option is always "Right" (index 0 before the server shuffles).
export function fakeLesson() {
  return {
    content: "This is lesson content. ".repeat(20),
    example: "A practical example.",
    codeExample: "",
    keyTakeaways: ["First takeaway.", "Second takeaway."],
    quiz: [1, 2, 3].map((n) => ({
      question: `Question ${n}?`,
      options: ["Right", "Wrong A", "Wrong B", "Wrong C"],
      answer: 0,
      explanation: "Because it is right.",
    })),
  };
}
