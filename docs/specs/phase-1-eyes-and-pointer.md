# Phase 1 Spec: Eyes & Pointer (No LLM)

## Problem Statement
Before an agent can plan actions safely, the Chrome extension must reliably load on arbitrary web pages, understand what visible interactive controls exist (without leaking sensitive values), and point accurately at any chosen control even after scrolling or layout shifts.

## Solution
A Manifest V3 Chrome extension built with TypeScript, React (side panel), `esbuild`, and `tsc --noEmit` that injects safely into normal web tabs, reads ranked interactive DOM state with sticky sensitive-field detection and visible iframe flags, and animates a shadow-root ghost cursor that checks scroll stability and occlusion.

## User Stories
1. As a learner, I want to initialize the repo with `.gitignore`, env template, and local Postgres, so that every later phase runs on a clean, safe baseline.
2. As a user, I want to load the unpacked Chrome extension and open a React side panel, so that I have a persistent workspace beside any tab.
3. As a user, I want the extension to handle already-open tabs gracefully via one-shot re-injection and refuse restricted Chrome pages cleanly, so that it never crashes or silently hangs.
4. As a developer, I want a typed message bridge connecting Side Panel, Service Worker, and Content Script, so that all runtime messages carry `run_id` and validate cleanly.
5. As a user, I want the extension to list visible interactive controls across the main document and open shadow roots (with fieldset context, headings, alerts, and stripped URLs), so that later LLM steps see clear context within a 150-element cap.
6. As a privacy-conscious user, I want password, OTP, card, and CAPTCHA fields marked sticky-sensitive with `value: null`, while excluding Indian postal `"PIN code"` / `"pincode"` from password detection, so that secrets are never read even when toggled visible.
7. As a user, I want visible reCAPTCHA/hCaptcha/Turnstile and Razorpay/Stripe/PayU/PayPal iframes flagged via hostname/path only (without reading inside them), so that safety stops still trigger on embedded widgets.
8. As a user, I want hidden `<input type="file">` controls mapped to their visible trigger button or label, so that the cursor points where I can actually click.
9. As a user, I want a ghost cursor living in a shadow root (`pointer-events: none`) that scrolls targets into view, waits for rect stability, detects occlusion via `elementFromPoint`, tracks scroll/resize with `requestAnimationFrame`, and renders Blue (Guide), Green (Do), and Amber (Safety/Warning) styles with tooltips.

## Implementation Decisions
- **Modules & Seams:**
  - **Page Observer & Safety Core (pure TS):** takes document-like structure + sticky-sensitive set (plus profile redaction hooks added in Phase 3) and returns `{pageState, elementMap, redactions}`. Zero Chrome API dependencies; `elementMap` uses `WeakRef<Element>` rebuilt each snapshot.
  - **Cursor & DOM Actuator (thin browser adapter):** handles `scrollIntoView({block: "center"})`, 3-frame stability wait (max 1 s), `elementFromPoint` centre hit-test reporting `occluded`, shadow-root cursor overlay with `rAF` tracking, and tooltip states.
  - **Message Bridge:** typed envelopes for `PING`/`PONG`, `OBSERVE`/`PAGE_STATE`, `GUIDE`, `CLEAR_CURSOR`, and `STATE_UPDATED` carrying `run_id`.
- **Build Setup:** `esbuild` single build script outputting MV3 entry bundles + `tsc --noEmit` for strict type checking. No Vite, no Vitest.
- **Permissions:** `sidePanel`, `storage`, `scripting`, `tabs`; host `<all_urls>`. Fixed manifest `"key"` (private `.pem` never committed).
- **Sensitive rules:** sticky node marking; hostname/path checks for visible iframes only; `element.value` never read for sensitive fields.
- **Ranking:** inside open modal → in viewport → form fields → remainder, capped at 150 elements, 80-char label/value, 30 options, 10 headings, 5 alerts, 2000-char text, URL query/fragment stripped.

## Testing Decisions
- Test **pure logic** (label priority rules, camelCase/`_`/`-` tokenization, sticky sensitive detection, `"pin code"` exclusion, iframe hostname matcher, ranking/truncation) inside `extension/tests/core.test.ts` using Node 24's built-in `node:test`.
- Test **rendered DOM & cursor behavior** (shadow-root cursor placement after scroll, inner scrollable containers, sticky header occlusion, React side panel load) manually in Phase 1 and pin them inside `evals/evals.spec.ts` in Phase 4.
- Test external behavior (returned `PageState` fields and `occluded` status), not CSS implementation internals.

## Out of Scope
LLM calls, Postgres/FastAPI endpoints, Guide/Do execution loops, Profile storage, `chrome.debugger`, reading inside iframes, screenshots, canvas/seat maps.

## Further Notes
Covers **Tickets 01–06** (Days 1–2, Mon–Fri pacing). All work follows ADR 0003 and ADR 0004.
