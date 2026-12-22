# Build Phases (Overview)

Detailed day-by-day tracer-bullet tickets live **locally** in `docs/tickets/README.md` (gitignored; updated at the end of every task/commit).

- **Phase 1 — Eyes & Pointer (Days 1–2, Tickets 01–06):** repo/env/Postgres setup, MV3 React + `esbuild` + `tsc --noEmit` skeleton, message bridge & re-injection, DOM observer, sticky sensitive detection + iframe flags, ghost cursor + occlusion.
- **Phase 2 — Brain & Safety Core (Days 3–5, Tickets 07–15):** Postgres `schema.sql` (incl. `model_used`), FastAPI + `FakeLLMProvider` + Host/Origin + `request_id` reservation, flat schema + Pydantic + `<untrusted_page>`, OpenRouter primary + `LLM_FALLBACKS` router (Groq/Gemini), single-step panel wire, state machine + `run_id` races + worker restart + popups, Confirm rule (incl. OTP) + binding. *(Week 1 checkpoint at Day 5.)*
- **Phase 3 — Guide & Do End-to-End (Days 6–8, Tickets 16–24):** Guide loop + amber warning, `ask_user` + Pause/Resume + How-to, hard safety stops, Do actuator + native setter, loop detection + limits, Profile UI + placeholders, outbound redaction, per-origin typing guard, resume file-upload handoff.
- **Phase 4 — Evals & Hardening (Days 9–10, Tickets 25–30):** Fixture server + event log, fixtures 1–10, Playwright eval harness + `cost_usd`, safety/injection audit, manual smoke trials (Google Form, job app, ticket site up to payment).

Schedule pacing: **3 tickets/day, Mon–Fri only** (weekends off; Dec 25 & Jan 1 flagged as optional holiday buffers). Realistic solo pace with debugging: 3–4 weeks.
