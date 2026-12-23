# AI Browser Guide

A Chrome extension (Manifest V3, React + TypeScript + `esbuild`) with a FastAPI + Postgres backend and a swappable OpenRouter/Groq/Gemini LLM provider with automatic rate-limit fallback. Type a web task in the side panel; a second cursor guides you or does it for you.

## Where to start
1. Read `AGENTS.md` and `docs/spec.md`.
2. Open the local-only ticket tracker at `docs/tickets/README.md` (gitignored; back up locally).
3. Start with **Ticket 01** (`docs/tickets/01-repo-git-and-env-setup.md`).

## Local Postgres & env setup
1. Copy the env template (never commit `backend/.env` or `*.pem` keys):
   ```sh
   cp backend/.env.example backend/.env
   ```
   Free-tier LLM note (OpenRouter `:free`, Groq free, Gemini free): prompts may be logged or used for training — use fake profile data and no real logged-in pages during dev/evals.
2. Start local Postgres with Docker Compose (bound to `127.0.0.1:5432` to match `DATABASE_URL`):
   ```sh
   docker compose up -d
   docker compose ps
   ```
3. **Without Docker (local Homebrew `psql` fallback):**
   ```sh
   brew install postgresql@16
   brew services start postgresql@16
   createdb ai_browser_guide
   ```
   By default Homebrew Postgres uses your macOS username with no password. Either update `DATABASE_URL` in `backend/.env` to `postgresql://<your_user>@127.0.0.1:5432/ai_browser_guide`, or create a matching `postgres` role/password. Check connection with `psql "postgresql://<your_user>@127.0.0.1:5432/ai_browser_guide"` (or `psql "postgresql://postgres:postgres@127.0.0.1:5432/ai_browser_guide"`).

Extension code lives in `extension/` (build and load steps in `extension/README.md`).
