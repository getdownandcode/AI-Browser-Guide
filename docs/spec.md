# Product spec

## What
Type a question or a task in the side panel and press Enter. Shift+Enter inserts a line break. The panel uses the original Meadow Rise painting and local Season Mix font stack. There is no mode picker.

Questions use visible page context and return plain text. Requests for help can point to the next step. Only direct action requests such as “Fill this form” opt into automatic execution. The extension makes that decision locally on each new prompt. Neither a page nor a model response can opt the user in. Ambiguous phrasing falls back to assistance. Guide and Do remain internal execution modes. Approval and private-field handoffs still apply. Optional saved form details are managed through Chrome’s extension options.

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
