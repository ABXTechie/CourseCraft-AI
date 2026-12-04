import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // In development, requests to /api are forwarded to the Express server,
    // so the browser sees one origin and no CORS setup is needed locally.
    // In production the frontend calls VITE_API_URL directly (see services/api.js).
    proxy: {
      "/api": "http://localhost:5000",
    },
  },
});
