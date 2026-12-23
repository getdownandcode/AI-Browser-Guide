# Behavior (v1)

## Tasks and tabs
- One active task in the whole browser, bound to one tab.
- Guide/Do can be switched any time; it applies from the next step (`mode` travels on each `/step`).
- User switches tab: loop waits until the task tab is active again.
- Reload or navigation: re-read the page and continue.
- Popup or new tab opened by the task tab (`openerTabId`): follow it. When it closes, return to the opener.
- Task tab closed with no opener: `failed` (`tab_closed`).

## States
- `status`: `idle | running | waiting_user | paused | done | failed | stopped`
- `reason` (when `waiting_user`): `guide_action | question | safety | null`
- `pause_reason` (when `paused`): `user | worker_restart | restricted_page | rate_limited | null`

| From | Event | To |
|---|---|---|
| `idle` | start | `running` |
| `running` | guide step (incl. non-blocking amber warning) | `waiting_user` (`reason: guide_action`, `amber_warning: true\|false`) |
| `running` | `ask_user` | `waiting_user` (`reason: question`) |
| `running` | hard safety hit (sensitive/CAPTCHA/payment/Do Confirm/file upload) | `waiting_user` (`reason: safety`) |
| `waiting_user` | action detected, reply, Continue, Confirm(approve) | `running` |
| `waiting_user` | Confirm(reject) × 2 in a row | `paused` (`pause_reason: user`) |
| `running`, `waiting_user` | Pause | `paused` (`pause_reason: user`) |
| `running` | worker restart | `paused` (`pause_reason: worker_restart`) |
| `running` | navigated to restricted page | `paused` (`pause_reason: restricted_page`) |
| `running` | HTTP 429/503 after `LLM_FALLBACKS` exhausted & `Retry-After` | `paused` (`pause_reason: rate_limited`) |
| `paused` | Resume (re-read page, new `request_id`) | `running` |
| any active | Stop | `stopped` |
| `running` | `done` / `fail` or limits | `done` / `failed` |

- Pause is resumable. Stop is final.
- Guide mode non-blocking warning uses `waiting_user(guide_action)` with `amber_warning: true` — **never** `waiting_user(safety)`, which is strictly reserved for hard-blocked stops.
- `ask_user`: reply in the panel (max 500 chars), or act on the page and press `Continue`.
- "How do I ...?" tasks end (`done`) when the target form is visible, with a message saying what the user does next.

## Detecting the user's action (Guide)
| Target | Signal |
|---|---|
| Button, link | `click` on it or a child (capture phase) |
| Text input | `change`, or `Enter` |
| Checkbox, radio, select, native date, file | `change` |
| Custom dropdown or date picker | each click is its own step |
| Sensitive field, CAPTCHA | `Continue` button only; no listeners, no reads |

The panel always has `Continue` as a fallback. A click elsewhere does not advance, unless the URL changes: then re-read and replan.
After any action, wait for 500 ms without DOM changes (max 5 s).

## Cursor
- `scrollIntoView({block: "center"})` handles inner containers. Wait until the rect is stable for 3 frames (max 1 s).
- Check `elementFromPoint` at the centre. If covered (modal, sticky header), report error `occluded` so the model can deal with it.
- Track the target with `requestAnimationFrame`. Overlay lives in a shadow root with `pointer-events: none`.
- Blue: Guide, with tooltip. Green: Do. Amber plus panel message: `amber_warning` or `safety`.

## Safety and limits
See `safety.md` and `edges.md`.

## Not in v1
Iframes, screenshots, canvas, seat maps, `chrome.debugger`. If blocked, use `ask_user`.
