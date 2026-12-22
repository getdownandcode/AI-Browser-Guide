# Phase 3 Spec: Guide & Do End-to-End

## Problem Statement
With eyes, pointer, backend, state machine, and safety core verified, the user needs the extension to actually complete multi-step web tasks — guiding them step by step in Guide mode, executing safely in Do mode, handling questions/pauses/dialogs/file uploads, and reusing local profile details without exposing raw PII to the LLM or malicious fields.

## Solution
Complete the Guide loop (control-specific action listeners, `Continue` fallback, non-blocking `amber_warning`), `ask_user`/`Pause`/`Resume`/How-to/dialog recovery, hard safety stops, the Do-mode DOM actuator (native setters, `contenteditable`, verification, loop detection), and local Profile management with outbound-only redaction and per-origin first-use typing Confirm stored in `storage.session`.

## User Stories
1. As a user in Guide mode, I want the loop to advance only when I interact with the highlighted target (click for buttons/links, `change`/Enter for inputs, `change` for radios/checkboxes/select/date/file, click-by-click for custom dropdowns) or hit `Continue`, plus URL-change replanning and 500 ms DOM settle (max 5 s), so that the cursor stays in sync with me.
2. As a user in Guide mode, I want risky submit/pay/OTP steps to show an amber warning `"This may submit or pay. Check first."` using `waiting_user(guide_action)` with `amber_warning: true`, so that I am warned without unnecessary blocking.
3. As a user, I want to reply to `ask_user` in the side panel (up to 500 chars), pause and resume cleanly (re-reading the page), finish `"How do I ...?"` tasks as `done` once the target form is visible, and see a `"Close any dialog, then press Continue"` prompt if a native `alert`/`confirm`/`beforeunload` blocks the page for 10 s, so that I stay in control of tricky flows.
4. As a user, I want hard `waiting_user(safety)` stops for CAPTCHA, password, OTP, card, payment iframes, and file inputs (no listeners or value reads in Guide; never auto-executed in Do), plus pausing after 2 rejected Confirms in a row, so that sensitive interactions always stay mine.
5. As a user in Do mode, I want typing to use the matching prototype's native value setter with bubbling `input`/`change` events (and `execCommand("insertText")` for `contenteditable`), `select` to match option labels trimmed/case-insensitive (`no_option`), `scroll` to move 80% of window or container, and failed verification to report `value_rejected`, so that React/Vue forms actually update.
6. As a user, I want loop detection (`action_key` + `page_hash` repeated 3 times in a row), 3 consecutive failures, and a 25-step limit (counting every model reply) with `/end` reporting the last unreported DOM result, so that stuck agents stop cleanly instead of burning quota.
7. As a user, I want a local Profile editor in `storage.local` for the 12 profile keys (omitting blank keys from `profile_keys`, never storing my resume), returning `{{profile.key}}` placeholders substituted locally on `type`/`select` (missing key → `ask_user`), so that I stop retyping forms.
8. As a privacy-conscious user, I want outbound-only redaction (free text: email, phone last-10/+91, linkedin, github, `full_name` 5+ chars; whole element values 3+ chars; agent-filled nodes always placeholder), so that short coincidental words like `"May"` or `"2026"` are never corrupted while real identifiers stay masked.
9. As a security-conscious user, I want Do mode to require Confirm on the first use of each `profile_key` per `origin` (showing origin, field label, and value; approvals saved in `storage.session`), so that prompt injection cannot silently exfiltrate my profile into an attacker's textbox.
10. As a job applicant (P2), I want the agent to pause on hidden or visible file inputs, point the cursor at the visible trigger button, verify the attachment once I pick a file, and resume on `Continue`, so that resume uploads work cleanly without violating browser security.

## Implementation Decisions
- **Guide/Do mode switch:** user can flip modes at any time; the new `mode` rides on the next `/step` call.
- **Native setter & verification:** read back `.value` (or text content for `contenteditable`) immediately after dispatch; return `value_rejected` on mismatch. Never use `chrome.debugger`.
- **Profile storage & redaction seam:** redaction runs inside the pure **Page Observer & Safety Core** on outbound copies only — never mutates the live DOM. Approved `(origin, profile_key)` pairs live in `storage.session` (cleared when Chrome closes).
- **Loop detection:** `action_key = hash(action, target role+label+tag+input_type+index among identical, value, direction, url)` and `page_hash = hash(url, elements' role+label+value+checked+expanded, headings, alerts, text, scroll offsets)`.
- **Rejected Confirm:** reports `success=false, error="user_rejected"`; does not count as a failure; 2 in a row transitions to `paused` (`pause_reason: "user"`).
- **Resume upload:** never reads file bytes or stores file paths; waits in `waiting_user(safety)` until user attaches and confirms/continues.

## Testing Decisions
- `extension/tests/core.test.ts` (`node:test`): outbound redaction edge cases (short `first_name="May"`, `"2026"`, `+91` phone formatting, whole-value 3+ chars, agent-filled node sticky placeholder), loop detection hashing, 25-step limit, 2 consecutive Confirm rejections → `paused`, per-origin approval key scoping.
- `evals/evals.spec.ts` (added in Phase 4): Guide signals, Do native setters, `contenteditable`, `select` (`no_option`), validation error recovery, file upload handoff.

## Out of Scope
Vector DB (Qdrant deferred to v2+), MCP server, `chrome.debugger`, automated CAPTCHA/payment/file-picker actions, reading cross-origin iframes.

## Further Notes
Covers **Tickets 16–24** (Days 6–8). **Refine Week 2 tickets after the Day 5 checkpoint** based on any real quirks discovered in Week 1.
