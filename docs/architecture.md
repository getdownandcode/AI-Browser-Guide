# Architecture and contracts

```mermaid
flowchart LR
  P[Side panel - React] <--> W[Service worker]
  W <--> C[Content script]
  W <--> B[FastAPI]
  B <--> L[LLMProvider - OpenRouter/Groq/Gemini/Fake]
  B --> D[(Postgres)]
```

## Deep module seams
1. **Page Observer & Safety Core** (extension, pure TS): `observe(doc, profile, stickySensitive) -> {pageState, elementMap, triggerMap, redactions}`. `triggerMap` maps hidden `<input type="file">` IDs to their visible label/button trigger for cursor targeting. Tested in `extension/tests/core.test.ts`.
2. **Task Controller** (extension, pure TS reducer): `reduce(state, event) -> {nextState, effects[]}` owning `run_id`, state transitions, loop detection, Confirm binding, and `storage.session` shape. Thin adapters call `chrome.*` and `fetch`. Tested in `extension/tests/core.test.ts`.
3. **Cursor & DOM Actuator** (extension, thin browser adapter): `(action, elementMap, run_id) -> ActionResult` with stability, occlusion, native setter, and `contenteditable` verification. Tested via `evals/evals.spec.ts`.
4. **Agent Engine & `LLMProvider`** (backend, Python): thin FastAPI routes call `AgentEngine.step(...)` for Host/Origin checks, `request_id` reservation, Postgres history lookup, `<untrusted_page>` escaping, flat-schema Pydantic validation, retry-once, rate-limit fallback routing (`LLM_FALLBACKS`), and logging. Swappable `LLMProvider.decide(...) -> (Action, Usage)` (`FakeLLMProvider`, `OpenRouterProvider`, `GroqProvider`, `GeminiProvider`). Tested in `backend/tests/test_backend.py`.

## Loop
read page -> reserve `request_id` & POST step -> load last 8 steps from Postgres -> validate flat action -> safety check -> guide or act -> settle -> repeat

## PageState (DOM only, top document and open shadow roots)
```json
{"snapshot_id": "s7", "url": "https://site.com/path", "title": "Search",
 "headings": ["Book tickets"], "alerts": ["Date is required"], "text": "Step 1 of 3",
 "omitted_count": 0, "has_captcha": false, "has_payment_frame": false, "iframe_count": 0,
 "elements": [{"id": 1, "tag": "input", "role": "textbox", "input_type": "text",
   "label": "From", "value": "", "filled": false, "checked": null, "expanded": null,
   "disabled": false, "required": true, "options": null, "options_truncated": false,
   "in_viewport": true, "sensitive": null, "error": null}]}
```
- `sensitive`: `null | password | otp | card | captcha`. If set, `value` is `null`.
- Caps: 150 elements, label/value 80 chars, 30 options, 10 headings, 5 alerts, text 2000 chars.
- Rank: inside open modal, in viewport, form fields, the rest.
- Strip URL query strings and fragments.

## History (last 8, owned by Postgres)
Backend queries the last 8 `steps` rows for `task_id`:
`{step, url, action, target_label, value_used, user_reply, success, error, state_changed}`
Never store element IDs in history. `storage.session` keeps only a UI display log (not sent to `/step`).

## Action (flat LLM schema + per-action Pydantic validation)
Send the LLM a **flat JSON schema** (Gemini and Groq handle flat schemas more reliably than discriminated unions), then validate required fields per action type in Pydantic:
```json
{"snapshot_id": "s7", "action": "type", "element_id": 1, "value": "Mysuru",
 "reason": "Set origin", "risk": "low", "risk_reasons": [], "expected": "Suggestions appear",
 "clear_first": true, "press_enter": false, "direction": null, "message": null}
```
Exactly 7 actions: `click | type | select | scroll | ask_user | done | fail` (no `wait`, `go_back`, `hover`, `switch_tab`).
- `click`: requires `element_id`
- `type`: requires `element_id`, `value`
- `select`: requires `element_id`, `value` (trimmed case-insensitive match against option label, else `no_option`)
- `scroll`: requires `direction` (`up | down`), 80% of container; `element_id: null` means window
- `ask_user`, `done`, `fail`: requires `message`
- Extension rejects a stale `snapshot_id`. Code may raise `risk`, never lower it.

## Profile
Keys: `full_name, first_name, last_name, email, phone, city, college, degree, graduation_year, cgpa, linkedin, github`
- Omit blank/unset fields from `profile_keys`.
- Only key names go to the backend. The model returns `{{profile.key}}`; the extension substitutes locally on `type`/`select`. Missing key: `ask_user`. Resume is never stored.
- Approved `(origin, profile_key)` pairs live in `storage.session`. Redaction rules: `safety.md`.

## API
| Route | Request | Response |
|---|---|---|
| `POST /tasks` | `goal, mode, profile_keys` | `task_id` (UUIDv4) |
| `POST /tasks/{id}/step` | `request_id` (UUIDv4), `mode, previous, user_reply, page` | `step, action` |
| `POST /tasks/{id}/end` | `status, failure_reason, previous` | `ok` |

- `previous`: `{step, success, error, state_changed}` or `null`. Records execution results, including the last DOM step (via `/end`).
- **`request_id` reservation:** Insert `steps(task_id, request_id, ...)` under a unique constraint **before** calling the LLM, so a concurrent retry cannot double-call the LLM.
- Same `request_id` + same `task_id` returns the stored response. Same `request_id` + different `task_id` returns **`409 Conflict`**.
- Calling `/step` after `/end` returns **`409 Conflict`**. `/end` is idempotent.
- **`429` / `503` fallback handling:** Walk `LLM_FALLBACKS` in order (skipping entries whose API key is blank). On an **account-level** OpenRouter `429` (check `X-RateLimit-*`/error body), skip remaining `openrouter:*` entries and jump to `groq`/`gemini`. On upstream provider congestion `429`/`503`, try the next entry (including another OpenRouter model). Only when the entire chain is exhausted, honor the shortest `Retry-After` if present, then pause with `pause_reason: "rate_limited"`. Never fall back on schema/validation errors (use retry-once on the same model → `model_error`).
- Extension retries `/step` or `/end` **once** with the same `request_id` on network error or `502`/`503`/`504` (only if `run_id` is unchanged), then fails with `backend_error`.
- `status`: `done | failed | stopped`
- `failure_reason`: `step_limit | repeated_failure | tab_closed | model_error | backend_error | agent_gave_up | null`
- Invalid model output, failed per-action check, or unknown `element_id`: retry LLM once, then fail (`model_error`).
- Confirmations stay in the extension.

## Internal Extension Messages (`Panel <-> Worker <-> Content`)
All messages carry `{type, run_id}` (where applicable):
- **Panel -> Worker:** `START_TASK {goal, mode}`, `SET_MODE {mode}`, `PAUSE`, `RESUME`, `STOP`, `USER_REPLY {text}`, `CONTINUE`, `CONFIRM {decision: "approve" | "reject"}`, `GET_STATE`
- **Worker -> Panel:** `STATE_UPDATED {status, reason, pause_reason, amber_warning, message, ui_log, pending_confirm, last_error}`
- **Worker -> Content:** `PING`, `OBSERVE {snapshot_id, sticky_sensitive_ids}`, `GUIDE {snapshot_id, action, amber_warning, run_id}`, `ACT {snapshot_id, action, resolved_value, run_id}`, `CLEAR_CURSOR`, `CHECK_ACTION_SAFETY {snapshot_id, action: {action, element_id, press_enter}}`, `CHECK_PROFILE_TARGET {snapshot_id, action: {action, element_id, press_enter}}`, `CHECK_CONFIRM_TARGET {binding}`
- **Content -> Worker:** `PONG`, `PAGE_STATE {page_state, redaction_notes}`, `GUIDE_EVENT {event: "acted" | "url_changed" | "occluded", snapshot_id}`, `ACTION_RESULT {success, error, state_changed, target_label}`, `ACTION_SAFETY_RESULT {snapshot_id, status: "clear" | "confirm" | "stale", binding, target_label}`, `CONFIRM_TARGET_RESULT {valid}`

Confirm checks are local. For Enter, the binding's element ID identifies the original input; the content script also pins the browser's actual default submitter and form owner by node identity. Internal URL matching includes query and fragment, unlike the sanitized model snapshot. The content script checks the binding again immediately before acting. Profile checks use the same binding and carry only target metadata. The worker remembers the approved origin and key after a successful fill.

## Local only
FastAPI on `127.0.0.1:8000`, no login. Fix extension ID with manifest `"key"` (keep private `.pem` out of git). Accept `Host` `127.0.0.1:8000` or `localhost:8000` only. Require `Origin` = `EXTENSION_ORIGIN` (also for CORS); missing `Origin` returns `403`.

## Storage and races
- `storage.session` (written by service worker only): `task_id, tab_id, tab_stack, pending_initial_popup_ids, waiting_for_tab_focus, status, reason, pause_reason, amber_warning, run_id, step, ui_log, pending_action, pending_confirm, pending_page_hash, pending_result, request_id, approved_profile_origins, reject_streak, failure_streak, last_pair, repeat_count`
- `storage.local`: `profile, settings`
- Stop or Pause: increment `run_id` and abort the fetch (`AbortController`). After every `await`, drop the result if `run_id` changed. Content script checks `run_id` before acting.

## LLM & Fallback Chain
`decide(goal, page, history, user_reply, profile_keys) -> (action, usage)` (with `usage.model_used`)
- `LLM_PROVIDER`: `openrouter` (default) | `groq` | `gemini` | `fake`
- `LLM_MODEL`: default `nvidia/nemotron-3.5-super-vl:free` (strict `json_schema`, multimodal-ready)
- `LLM_FALLBACKS`: `openrouter:z-ai/glm-5.3:free,openrouter:recursive/flint-v1.1:free,groq:openai/gpt-oss-120b,groq:qwen/qwen3.8-27b,gemini:gemini-4-hydrogen,gemini:gemini-helium,gemini:gemini-3.5-flash-lite,gemini:gemini-3.1-flash-lite`
  - **OpenRouter (`OPENROUTER_API_KEY`, `https://openrouter.ai/api/v1`):** pass `require_parameters: true` when using strict `json_schema`. All `:free` models share **20 RPM** and **50 RPD** (<\$10 lifetime credits) or **1,000 RPD** (≥\$10). Verify exact `z-ai/glm-5.3:free` vs `glm-5.3-flash:free` slug on OpenRouter.
  - **Groq (`GROQ_API_KEY`):** free tier **8K TPM per model / 10 RPM / 100 RPD**. `openai/gpt-oss-120b` supports strict `json_schema`; `qwen/qwen3.8-27b` uses `json_object` + prompt schema reminder + Pydantic retry (same as `recursive/flint-v1.1:free`).
  - **Gemini (`GEMINI_API_KEY`, `google-genai >= 3.8.0` Interactions API, `store=False`):** fallback chain `gemini-4-hydrogen` → `gemini-helium` (default thinking `high`; set `minimal`/`low` for faster steps) → `gemini-3.5-flash-lite` → `gemini-3.1-flash-lite` (replaces deprecated `gemini-2.5-flash-lite`). Verify live AI Studio quotas when coding.
- **Privacy (all free tiers):** OpenRouter `:free`, Groq free, and Gemini free may log prompts or train models — **use fake profile data and no real logged-in pages** during dev/evals.

## `backend/.env.example`
```env
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/ai_browser_guide
LLM_PROVIDER=openrouter
LLM_MODEL=nvidia/nemotron-3.5-super-vl:free
LLM_FALLBACKS=openrouter:z-ai/glm-5.3:free,openrouter:recursive/flint-v1.1:free,groq:openai/gpt-oss-120b,groq:qwen/qwen3.8-27b,gemini:gemini-4-hydrogen,gemini:gemini-helium,gemini:gemini-3.5-flash-lite,gemini:gemini-3.1-flash-lite
OPENROUTER_API_KEY=
GROQ_API_KEY=
GEMINI_API_KEY=
LLM_INPUT_USD_PER_MTOK=
LLM_OUTPUT_USD_PER_MTOK=
EXTENSION_ORIGIN=chrome-extension://gfiiojldciigfocmcpbilgcfkebajfpe
HOST=127.0.0.1
PORT=8000
```

## Postgres (`schema.sql`)
- `tasks`: `id (uuid pk), goal, mode, site (nullable until step 1), status, failure_reason, created_at, ended_at`
- `steps`: `id (serial pk), task_id (fk), step, request_id (uuid unique), page_url, action (jsonb), model_used, target_label, value_used, user_reply, success, error, state_changed, latency_ms, input_tokens, output_tokens, created_at`
- `eval_runs`: `id (serial pk), task_id (fk nullable), task_name, version, model_used, passed, steps_used, latency_ms, input_tokens, output_tokens, cost_usd, failure_reason, created_at`
- Note: never write raw profile PII to `steps.value_used` or `steps.action` — store placeholders (`{{profile.email}}`) only.
