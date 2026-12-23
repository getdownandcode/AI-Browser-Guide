# Safety, profile and prompts

Perfect detection is impossible. When unsure, pause. The extension enforces these rules; the model cannot override them.

## Free-tier LLM privacy rule
On free-tier endpoints (OpenRouter `:free`, Groq free, and Gemini free), prompts may be logged or used to train models. During development, testing, and evals, use **fake profile data only** and **no real logged-in pages**.

## Sensitive fields
Text checked: `label`, `placeholder`, `aria-label`, `name`, `id` (split camelCase, `_` and `-`), lowercased.
| Type | Rule (any) |
|---|---|
| `password` | `type=password`; `autocomplete` `current-password`/`new-password`; `\b(password|passcode|passwd|pwd|[mt]?pin)\b`, but never `"pin code"` or `"pincode"` |
| `otp` | `autocomplete=one-time-code`; `\b(otp|one.time (password|code)|verification code|2fa)\b` (inputs only) |
| `card` | `autocomplete` starts `cc-`; `\b(card (number|no)|cvv|cvc|expiry|name on card|upi pin)\b` |
| `captcha` | inside `.g-recaptcha`, `.h-captcha`, `.cf-turnstile`; or text contains `"captcha"` |

A node once marked stays marked (handles show-password toggles).

## Page flags: `has_captcha`, `has_payment_frame`, `iframe_count`
Visible iframes only; match hostname (and path for Google), never read inside.
- `captcha`: `google.com/recaptcha`, `recaptcha.net`, `hcaptcha.com`, `challenges.cloudflare.com`
- `payment`: `razorpay.com`, `stripe.com`, `payu.in`, `paypal.com`
- Payment frame: `waiting_user(safety)`. CAPTCHA: banner; pause before any submit.

## Confirm rule
Label is lowercased with whitespace collapsed.
- `COMMIT = \b(pay|buy|purchase|place order|checkout|submit|apply|confirm|delete|remove|send|post|publish|register|sign up|unsubscribe|cancel (order|booking|subscription)|book (now|tickets?)|(send|get|resend|request) otp)\b`
- `SAFE (whole label) = ^(search( flights| buses| trains)?|find|next|back|apply filters?)$`
- Needs Confirm if **not** `SAFE` and: `COMMIT` matches, or it submits a `POST` form, or it is an icon-only button with no label.
- `press_enter` in a form follows the form's submit button.
- **Do mode:** block in `waiting_user(safety)` until Confirm.
- **Guide mode:** `waiting_user(guide_action)` with `amber_warning: true` and message `"This may submit or pay. Check first."` (no blocking).

## Confirm binding
Store `{run_id, snapshot_id, element_id, url, fingerprint: tag+type+label+formaction}`.
On Confirm require: same `run_id` and `url`, same node still connected, visible, enabled, same `fingerprint`. Otherwise discard and re-read.

## Sensitive targets
Backend strips `value` and sets `risk=high`. Guide: highlight is allowed (no listeners, no value reads). Do: `click`, `type`, and `select` are never executed; go to `waiting_user(safety)`. Same for file inputs.

## Profile redaction (outbound copy only, never edit the DOM)
1. Free text (`goal`, `reply`, page strings, history): replace only `email`, `phone` (last 10 digits, optional `+91` and separators), `linkedin`, `github`, and `full_name` (5+ chars), on word boundaries, case-insensitive.
2. Element value equal to a whole profile value (3+ chars): use its placeholder.
3. Nodes the agent filled: always send the placeholder.
No substring replacement for other fields. Known v1 limit: a short value like `city` may reach the model from page text.

Backend: a `{{profile.x}}` outside `profile_keys`, or in any action other than `type`/`select`, is invalid (retry once, then `model_error`).

## Profile typing guard (Do mode)
Before the first use of each `profile_key` on each `origin`, show origin, field label, and value, and require Confirm (bound as above). Store approved `(origin, profile_key)` pairs in **`chrome.storage.session`** (clears when Chrome closes). Guide mode shows the value only in the side panel.

## Prompt isolation
- Rules live in the system prompt: only `goal` and `user_reply` are instructions.
- Page data is JSON inside `<untrusted_page>...</untrusted_page>`. Encode every `<` as `\u003c` so page text cannot close the tag.
- Limits: page label/value 80 chars, typed value 500, `user_reply` 500, `goal` 500.
- `click`/`type`/`select` on a disabled element is rejected (error `disabled`).
This reduces injection risk; it does not remove it.
