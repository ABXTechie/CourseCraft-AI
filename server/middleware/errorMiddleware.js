// Centralised error handling.
// Every route that throws (or calls next(err)) ends up here, so the client
// always receives the same JSON shape: { error: "message" }.

const isProduction = () => process.env.NODE_ENV === "production";

// Create an error carrying an HTTP status, e.g. throw httpError(404, "Course not found").
export function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

// Runs when no route matched the request.
export function notFound(req, res, next) {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.originalUrl}` });
}

// Express recognises an error handler by its 4 arguments - keep all four.
// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  let status = err.statusCode || err.status || 500;
  let message = err.message || "Internal server error";

  // Body was not valid JSON (thrown by express.json()).
  if (err.type === "entity.parse.failed") {
    status = 400;
    message = "Request body must be valid JSON";
  }

  // Body exceeded the express.json({ limit }) size.
  if (err.type === "entity.too.large") {
    status = 413;
    message = "Request body is too large";
  }

  // Mongoose could not cast a value, e.g. an invalid ObjectId.
  if (err.name === "CastError") {
    status = 400;
    message = `Invalid value for ${err.path}`;
  }

  // Mongoose schema validation failed.
  if (err.name === "ValidationError") {
    status = 400;
    message = Object.values(err.errors).map((e) => e.message).join(", ");
  }

  // Log full details server-side for unexpected errors only.
  if (status >= 500) {
    console.error(`[${new Date().toISOString()}] ${req.method} ${req.originalUrl}`, err);
    // Never leak internal details (DB errors, stack traces) in production.
    if (isProduction()) message = "Internal server error";
  }

  res.status(status).json({
    error: message,
    ...(isProduction() || status < 500 ? {} : { stack: err.stack }),
  });
}
