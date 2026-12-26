import { defineConfig } from "@playwright/test";

export default defineConfig({
  workers: 1,
  timeout: process.env.EVAL_LIVE === "1" ? 600_000 : 120_000,
  webServer: [
    { command: "node server.mjs", url: "http://127.0.0.1:5173/1.html" },
    { command: 'cd ../backend && "${EVAL_PYTHON:-.venv/bin/python}" eval_server.py', port: 8000 },
  ],
});
