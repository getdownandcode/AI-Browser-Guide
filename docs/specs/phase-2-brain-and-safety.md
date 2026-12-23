# Phase 2 Spec: Brain & Safety Core

## Problem Statement
Once the extension can see and point, it needs a backend that keeps API keys off the client, persists step history safely without double-calling the LLM, isolates untrusted page text from instructions, works on free-tier OpenRouter/Groq/Gemini APIs with automatic fallback, and enforces deterministic safety stops and race-free cancellation before any autonomous Do-mode clicks exist.

## Solution
A local FastAPI + Postgres service behind a single `AgentEngine` and swappable `LLMProvider` seam (`FakeLLMProvider`, `OpenRouterProvider`, `GroqProvider`, `GeminiProvider`), wired to a pure TypeScript `TaskController` state machine that enforces `run_id` cancellation, worker-restart pause recovery, popup tab tracking, OTP/COMMIT Confirm rules, and exact-element Confirm binding.

## User Stories
1. As a developer, I want an idempotent Postgres schema (`tasks`, `steps` with `target_label`, `value_used`, `user_reply`, and `eval_runs`), so that Postgres is the single source of truth for the last 8 history steps and eval metrics.
2. As a security-conscious user, I want FastAPI bound to `127.0.0.1:8000` rejecting unexpected `Host` headers and missing/wrong `Origin` headers (`403`), so that web pages cannot abuse the local backend via CSRF or DNS rebinding.
3. As a user, I want `request_id` reserved under a unique constraint *before* the LLM runs, and `409 Conflict` returned on ended tasks or mismatched `task_id`, so that network retries never trigger duplicate LLM calls or corrupt task state.
4. As a learner, I want a flat JSON schema sent to the LLM with per-action required-field checks in Pydantic, unknown `{{profile.x}}` rejection, disabled-target rejection, and `<untrusted_page>` wrapping with `<` escaped as `\u003c`, so that malformed or injected outputs fail safely after one retry (`model_error`).
5. As an owner without Anthropic/OpenAI keys, I want `LLM_PROVIDER=openrouter` (`nvidia/nemotron-3.5-super-vl:free`) as default with an automatic `429`/`503` `LLM_FALLBACKS` chain across OpenRouter, Groq (`openai/gpt-oss-120b`, `qwen/qwen3.8-27b`), and Gemini (`gemini-4-hydrogen`, `gemini-helium`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`), so that I can build and swap free-tier providers with zero route changes.
6. As a user, I want a single end-to-end vertical slice from React side panel → `POST /tasks` → `POST /step` (fake model) → ghost cursor + reason tooltip, so that the full architecture proves itself before adding loops.
7. As a user, I want Stop/Pause to increment `run_id` and abort in-flight fetches (dropping stale results after every `await`), and service-worker restarts to pause a `running` task without replaying actions, so that late responses never click unexpectedly.
8. As a user, I want the task to wait when I switch tabs, follow popups via `openerTabId` (returning when closed), and fail cleanly (`tab_closed`) when the last task tab closes, so that multi-tab booking flows stay attached.
9. As a user, I want word-boundary `COMMIT` rules (including `(send|get|resend|request) otp`), `SAFE` exclusions, POST-form/icon-only checks, and element-bound Confirm (`{run_id, snapshot_id, element_id, url, fingerprint}`), so that a swapped button can never be clicked after I hit Confirm.

## Implementation Decisions
- **Backend seam (`AgentEngine` + `LLMProvider`):** thin FastAPI routes delegate all validation, idempotency, DB writes, and prompt construction to `AgentEngine`. `LLMProvider.decide(goal, page, history, user_reply, profile_keys) -> (Action, Usage)` has 4 adapters: `fake`, `openrouter` (default), `groq`, `gemini`, wrapped by a rate-limit fallback router (`LLM_FALLBACKS`) that skips entries missing API keys, skips remaining `openrouter:*` entries on account-level OpenRouter `429`, records `model_used`, and pauses (`rate_limited`) only when the chain is exhausted.
- **History ownership (ADR 0001):** Postgres supplies the last 8 `steps` rows; `storage.session` keeps only a UI display log.
- **HTTP edges:** UUIDv4 `task_id`/`request_id`; `tasks.site` from first `/step` URL (nullable until step 1); 1 client retry on network/`502`/`503`/`504` with same `request_id` (only if `run_id` unchanged) then `backend_error`; `429`/`503` walks `LLM_FALLBACKS` (skipping blank-key entries and remaining `openrouter:*` entries on account-level OpenRouter `429`), and only when exhausted honors the shortest `Retry-After` then pauses (`pause_reason: "rate_limited"`).
- **Task Controller seam (pure TS reducer):** `(state, event) -> {nextState, effects[]}`, owning the 7 statuses (`idle, running, waiting_user, paused, done, failed, stopped`), `waiting_user` reasons (`guide_action | question | safety`), and `pause_reason` (`user | worker_restart | restricted_page | rate_limited`). Service worker is sole writer of `storage.session`.
- **OTP safety update:** `(send|get|resend|request) otp` lives in `COMMIT` (removed from `SAFE`), so Do mode asks Confirm before sending an OTP.
- **Environment:** `backend/.env.example` documents `DATABASE_URL`, `LLM_PROVIDER`, `LLM_MODEL`, `LLM_FALLBACKS`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY`, `LLM_INPUT_USD_PER_MTOK`, `LLM_OUTPUT_USD_PER_MTOK`, `EXTENSION_ORIGIN`, `HOST`, `PORT`.

## Testing Decisions
- `backend/tests/test_backend.py` (`pytest` + FastAPI `TestClient` + test Postgres + `FakeLLMProvider`): Host/Origin `403`, missing `Origin`, `request_id` pre-reservation/replay, `409` cases, `429 Retry-After`, `<untrusted_page>` tag-break attempt, flat-schema per-action failures, unknown placeholder rejection, disabled element rejection, retry-once → `model_error`, OpenRouter/Groq/Gemini config swap & fallback-chain checks.
- `extension/tests/core.test.ts` (`node:test`): reducer transitions, `run_id` race cancellation, worker restart recovery, OTP/COMMIT/SAFE regex cases, Confirm binding & swapped-fingerprint rejection.
- Use fake profile data only when running the Ticket 10 OpenRouter live smoke test (and any Groq/Gemini fallback checks).

## Out of Scope
Autonomous Do-mode clicks/typing, Guide listeners, Profile UI/redaction, resume upload, Playwright E2E harness, vector DB, MCP server.

## Further Notes
Covers **Tickets 07–15** (Days 3–5). **Week 1 checkpoint** sits after Ticket 15 — pause here to verify everything before starting Week 2 (`Guide & Do`).
