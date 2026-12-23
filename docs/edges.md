# Errors, lifecycle and page reading

## Error codes (`previous.error`, `history.error`)
`occluded`, `no_option`, `not_found`, `stale_snapshot`, `disabled`, `not_editable`, `value_rejected`, `blocked_by_safety`, `user_rejected`, `unsupported_page`, `injection_failed`, `timeout`
A click that changes nothing: `success=true`, `state_changed=false`.

## Results
- `done`, `fail`: no result of their own. `/end` carries the last unreported DOM result, else `null`.
- `ask_user`: `success=true`; `state_changed` = page hash differs after the reply.
- `user_reply`: string or `null`, max 500.
- Rejected Confirm: `success=false`, `user_rejected`. Does not count as a failure; two in a row sets `paused` (`pause_reason: user`).

## HTTP retries, `409`, and `429`
- Reserve `request_id` (unique constraint in Postgres `steps`) **before** calling the LLM, so a concurrent retry cannot invoke the LLM twice.
- Same `request_id` + same `task_id`: return stored response. Same `request_id` + different `task_id`: `409 Conflict`.
- Calling `/step` on an ended task: `409 Conflict`.
- Network error or `502`/`503`/`504`: extension retries **once** with the same `request_id` (only if `run_id` is unchanged), then fails with `backend_error`.
- `429 Too Many Requests` (and upstream `503`): walk `LLM_FALLBACKS` in order (skipping blank-key entries; skip remaining `openrouter:*` entries on account-level OpenRouter `429`). Only when the chain is exhausted, honor the shortest `Retry-After` header; if still rate-limited, set `paused` (`pause_reason: rate_limited`).

## Loop detection
`action_key = hash(action, target role+label+tag+input_type+index among identical, value, direction, url)`
`page_hash = hash(url, elements' role+label+value+checked+expanded, headings, alerts, text, scroll offsets)`
Fail (`repeated_failure`) if the same `action_key` and `page_hash` occur 3 times in a row.
Every model response counts toward 25 steps, including `scroll` and `ask_user`.

## Restricted and stale tabs
- `chrome://`, `chrome-extension://`, `about:`, Chrome Web Store, PDF viewer, `file://`: refuse to start (`unsupported_page`). Mid-task: `paused` (`pause_reason: restricted_page`).
- No ping reply: `chrome.scripting.executeScript` once, ping again, else `injection_failed` and ask to reload. Guard against double injection.
- Permissions: `sidePanel`, `storage`, `scripting`, `tabs`; host `<all_urls>`.

## Page quirks
- Native `alert`, `confirm`, `beforeunload`: not handled. If content script is silent for 10 s: `waiting_user`, `"Close any dialog, then press Continue"`.
- `input`/`textarea`: use the matching prototype's native value setter, fire bubbling `input` and `change`, then verify.
- `contenteditable`: focus, select all, `execCommand("insertText")`, verify.
- Failed verification: `value_rejected`.
- `chrome.debugger` is out of v1, including ticket sites. If a click is ignored, ask the user to do it.

## Service worker restart
The service worker is the only writer of `storage.session`.
- Was `running`: set `paused` (`pause_reason: worker_restart`). Resume re-reads with a new `request_id`. Never replay an action.
- Was `waiting_user`: keep it, re-inject, discard any pending Confirm, re-read.

## Localhost
- Accept `Host` `127.0.0.1:8000` or `localhost:8000` only (DNS rebinding protection).
- Require `Origin` = the extension's fixed origin, also for CORS. Missing `Origin`: `403`. Backend tests set it explicitly.

## Element reader
Label priority: `aria-labelledby`, `aria-label`, `label` (`for` or wrapping), `placeholder`, `title`, visible text, child `img alt`, button `value`, `name`. Radios and checkboxes: prefix the `fieldset` legend.
Keep `Map<id, WeakRef<Element>>`, rebuilt each snapshot.
Hidden file input: list it, but point the cursor at its visible label or trigger button. The user picks the file.
