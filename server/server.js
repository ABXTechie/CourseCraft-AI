// Entry point: validate configuration, connect to MongoDB, then start the
// HTTP server. The Express app itself lives in app.js.

import mongoose from "mongoose";
import { createApp } from "./app.js";
import { getLLMConfig } from "./utils/askLLM.js";
import { recoverInterruptedCourses } from "./services/generateCourse.js";

// ---------------------------------------------------------------------------
// 1. Environment validation - fail fast at startup instead of failing later
//    in the middle of a request with a confusing error.
// ---------------------------------------------------------------------------
const isProduction = process.env.NODE_ENV === "production";

function validateEnv() {
  const required = ["MONGO_URI"];
  if (isProduction) required.push("CLIENT_URL"); // CORS must be explicit in production

  const missing = required.filter((key) => !process.env[key]?.trim());
  if (missing.length > 0) {
    console.error(`Missing required environment variables: ${missing.join(", ")}`);
    console.error("Copy server/.env.example to server/.env and fill in the values.");
    process.exit(1);
  }

  // LLM_PROVIDER / LLM_FALLBACK_PROVIDER plus each provider's API key.
  try {
    const { primary, fallback } = getLLMConfig();
    console.log(
      `LLM provider: ${primary.provider} (${primary.model})` +
        (fallback ? `, fallback: ${fallback.provider} (${fallback.model})` : ", no fallback")
    );
  } catch (err) {
    console.error(`Invalid LLM configuration: ${err.message}`);
    process.exit(1);
  }
}

validateEnv();

const PORT = Number(process.env.PORT) || 5000;
const app = createApp();

// ---------------------------------------------------------------------------
// 2. Start-up: connect to MongoDB first, then accept HTTP traffic.
// ---------------------------------------------------------------------------
mongoose.set("strictQuery", true); // ignore query filters on fields not in the schema

async function start() {
  try {
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
    console.log(`MongoDB connected: ${mongoose.connection.host}/${mongoose.connection.name}`);
    await recoverInterruptedCourses(); // jobs from a previous run died with that process
  } catch (err) {
    console.error(`MongoDB connection failed: ${err.message}`);
    process.exit(1);
  }

  const server = app.listen(PORT, () => {
    console.log(`CourseCraft API listening on http://localhost:${PORT} (${isProduction ? "production" : "development"})`);
  });

  // Close cleanly on Ctrl+C / platform shutdown so in-flight requests finish.
  const shutdown = (signal) => {
    console.log(`${signal} received - shutting down`);
    server.close(async () => {
      await mongoose.connection.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

start();
