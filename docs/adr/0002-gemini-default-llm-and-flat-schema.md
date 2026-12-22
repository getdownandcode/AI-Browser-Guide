# 2. Gemini default `LLMProvider` with a flat JSON schema

The owner does not have Anthropic or OpenAI API access and wants free-tier friendly providers (Gemini or Groq). Groq's free tier (~8K TPM / 200K TPD) allows only roughly one large page-state step per minute, so we default to `LLM_PROVIDER=gemini` (`LLM_MODEL=gemini-3.8-flash`, verified live when coding) behind a swappable `LLMProvider` interface, keeping Groq as an optional adapter and `FakeLLMProvider` for routine tests. We send the LLM a flat JSON schema rather than discriminated unions because Gemini and Groq produce more reliable structured output on flat schemas; per-action required-field rules live in Pydantic.

## Consequences
- Gemini's free tier may use prompts to train Google's models: use fake profile data only and no real logged-in pages during dev and evals.
- Rate-limit `429` responses honor `Retry-After` and otherwise pause the task with `pause_reason: "rate_limited"`.
