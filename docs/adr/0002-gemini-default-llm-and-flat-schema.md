# 2. OpenRouter primary `LLMProvider`, rate-limit fallback chain, and flat JSON schema

The owner does not have Anthropic or OpenAI API keys and found Gemini's free tier too tight for rapid agent loops (~5 RPM on 3.8, ~15 RPM on 3.5/lite). We default to **OpenRouter** (`nvidia/nemotron-3.5-super-vl:free`, strict `json_schema`, multimodal-ready, 20 RPM) behind a swappable `LLMProvider` interface with an ordered `LLM_FALLBACKS` chain across OpenRouter (`z-ai/glm-5.3:free`, `recursive/flint-v1.1:free`), **Groq** (`openai/gpt-oss-120b`, `qwen/qwen3.8-27b`), and **Gemini** (`gemini-4-hydrogen`, `gemini-helium`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`), plus `FakeLLMProvider` for routine tests. We send the LLM a flat JSON schema rather than discriminated unions because free-tier models produce more reliable structured output on flat schemas; per-action required-field rules live in Pydantic.

## Consequences
- All free tiers (OpenRouter `:free`, Groq free, Gemini free) may log prompts or train models: use fake profile data only and no real logged-in pages during dev and evals.
- All `openrouter:*:free` models share one account-wide quota (20 RPM; 50 RPD under \$10 lifetime credits, 1,000 RPD at ≥\$10): on an account-level `429`, skip remaining `openrouter:*` entries and jump straight to `groq`/`gemini`. Advance within OpenRouter only on upstream provider congestion `429`/`503`.
- Groq free tier is 8K TPM per model (10 RPM / 100 RPD): trying `openai/gpt-oss-120b` then `qwen/qwen3.8-27b` gives separate per-model buckets.
- `recursive/flint-v1.1:free` and `qwen/qwen3.8-27b` use `json_object` mode with prompt schema repetition + Pydantic validation/retry instead of strict server-side `json_schema`.
- Record `model_used` in `steps` and `eval_runs` so fallbacks stay visible in eval scores. Pause with `pause_reason: "rate_limited"` only after the entire configured chain is exhausted.
