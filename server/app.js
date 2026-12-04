// The Express application: middleware + routes, but no database connection
// and no app.listen(). Keeping it separate from server.js lets the tests
// start the real app on a random port against a test database.

import express from "express";
import cors from "cors";
import mongoose from "mongoose";
import rateLimit from "express-rate-limit";
import { notFound, errorHandler } from "./middleware/errorMiddleware.js";
import courseRoutes from "./routes/courses.js";

export function createApp() {
  // CLIENT_URL may hold several comma-separated origins (e.g. Vercel preview + prod).
  const allowedOrigins = (process.env.CLIENT_URL || "http://localhost:5173")
    .split(",")
    .map((origin) => origin.trim().replace(/\/$/, ""))
    .filter(Boolean);

  const app = express();

  // Render/Vercel sit behind a proxy. Trusting the first hop makes req.ip the
  // real client IP, which the rate limiter depends on.
  app.set("trust proxy", 1);
  app.disable("x-powered-by"); // don't advertise the framework

  app.use(
    cors({
      origin(origin, callback) {
        // Requests without an Origin header (curl, server-to-server) are allowed;
        // browsers always send one, so the browser check still applies.
        if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
        return callback(null, false); // no CORS headers -> browser blocks the response
      },
    })
  );

  // Reject large bodies early. Our largest legit payload is a list of course IDs.
  app.use(express.json({ limit: "10kb" }));

  // General limiter for all API routes. Generous enough for polling a course
  // every 2 seconds; stricter limiters guard the endpoints that call the LLM.
  const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    limit: 600, // ~40 requests/minute per IP
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Too many requests. Please slow down and try again shortly." },
  });
  app.use("/api", apiLimiter);

  app.get("/api/health", (req, res) => {
    const dbStates = ["disconnected", "connected", "connecting", "disconnecting"];
    res.json({
      status: "ok",
      database: dbStates[mongoose.connection.readyState] || "unknown",
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  app.use("/api/courses", courseRoutes);

  // Must come after all routes.
  app.use(notFound);
  app.use(errorHandler);

  return app;
}
