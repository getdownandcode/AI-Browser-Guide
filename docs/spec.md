# Product spec

## What
Type a task in the Chrome side panel. A second cursor shows each step (**Guide**) or performs it (**Do**).

## Examples
- Fill this application form with my details
- Find a bus to Mysuru on Friday evening
- How do I change my password here?

## Test targets
- **Primary (v1, automated):** 10 local HTML fixtures served on `http://localhost:5173` (see `evals.md`).
- **Manual smoke trials (after fixtures pass):** 1. Google Form  2. Job application  3. Ticket site, up to payment (fake data only on free-tier LLMs).

## Features
| Priority | Feature | Done when |
|---|---|---|
| P0 | Ghost cursor | Moves to any listed element, tracks scroll, detects occlusion |
| P0 | Guide mode | Advances only after the user acts (or clicks Continue) |
| P0 | Safety stops | Pauses on CAPTCHA, password, OTP, payment, OTP-send, final submit |
| P1 | Do mode | Clicks and types with native setters; Stop works at any time |
| P1 | Profile | Saved locally; model sees `{{profile.key}}` placeholders only |
| P2 | Resume upload | Agent pauses, points at visible trigger; user picks the file |
| Deferred | MCP server | Not in v1 (needs a local WebSocket/polling bridge) |

## Key choices (locked)
- **LLM:** Swappable `LLMProvider` with automatic `429`/`503` fallback chain (`LLM_FALLBACKS`): default **`openrouter`** (`nvidia/nemotron-3.5-super-vl:free`), fallbacks `z-ai/glm-5.3:free`, `recursive/flint-v1.1:free`, **`groq`** (`openai/gpt-oss-120b`, `qwen/qwen3.8-27b`), **`gemini`** (`gemini-4-hydrogen`, `gemini-helium`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`), plus `fake` for routine tests. Free-tier privacy: fake profile data and no real logged-in pages.
- **Extension:** TypeScript + React (side panel) bundled with `esbuild` + type-checked with `tsc --noEmit` (no Vite, no Vitest).
- **Backend:** Python 3.12+, `uv`, FastAPI, Pydantic v2, `psycopg` v3, Postgres + `schema.sql`.
- **Vector DB:** None in v1 (Qdrant reserved only if v2+ adds walkthrough/RAG memory).
- **Tests:** Capped to 3 living test files (`core.test.ts`, `test_backend.py`, `evals.spec.ts`); refactor instead of proliferating test files.
- **Tickets:** Local-only in gitignored `docs/tickets/`, updated at the end of every task/commit.

## Out of scope for v1
CAPTCHA solving, payments, voice, mobile, server-side browsers, `chrome.debugger`, iframes, screenshots, canvas/seat maps, vector DB, MCP server.

## Related docs
- Phase specs: `docs/specs/`
- Decisions: `docs/adr/`
- Contracts: `docs/architecture.md`, `docs/behavior.md`, `docs/safety.md`, `docs/edges.md`, `docs/evals.md`
