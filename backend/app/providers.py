"""OpenRouter, Groq, and Gemini LLMProvider adapters plus rate-limit fallback router."""

from collections.abc import Callable
from typing import Any
import math
import time

import httpx

from app.config import Settings
from app.llm import FakeLLMProvider, LLMProvider, Usage
from app.models import Action, HistoryEntry, PageState
from app.prompt import STRICT_FLAT_ACTION_JSON_SCHEMA, build_prompt

OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1"
GROQ_BASE_URL = "https://api.groq.com/openai/v1"

# Models verified to use json_object mode + prompt schema reminder instead of strict json_schema.
OPENROUTER_JSON_OBJECT_MODELS = frozenset({"recursive/flint-v1.1:free"})
GROQ_JSON_OBJECT_MODELS = frozenset({"qwen/qwen3.8-27b"})
RATE_LIMIT_STATUS_CODES = frozenset({429, 502, 503})


class ProviderRateLimitError(Exception):
    """Raised when an LLM provider returns HTTP 429, 502, or 503."""

    def __init__(
        self,
        provider: str,
        model: str,
        status_code: int,
        *,
        account_level: bool = False,
        retry_after_seconds: int | None = None,
        detail: str = "",
    ) -> None:
        super().__init__(detail or f"{provider}:{model} HTTP {status_code}")
        self.provider = provider
        self.model = model
        self.status_code = status_code
        self.account_level = account_level
        self.retry_after_seconds = retry_after_seconds


class RateLimitExhaustedError(Exception):
    """Raised when the primary provider and every eligible fallback are rate-limited."""

    def __init__(self, retry_after_seconds: int | None, detail: str = "") -> None:
        super().__init__(detail or "All configured LLM providers are rate-limited.")
        self.retry_after_seconds = retry_after_seconds


def parse_fallback_chain(raw: str) -> list[tuple[str, str]]:
    """Parse comma-separated `provider:model` fallback entries, ignoring blanks."""
    entries: list[tuple[str, str]] = []
    for item in raw.split(","):
        token = item.strip()
        if not token or ":" not in token:
            continue
        provider, model = token.split(":", 1)
        provider = provider.strip().lower()
        model = model.strip()
        if provider and model:
            entries.append((provider, model))
    return entries


def _parse_retry_after(headers: Any, now_seconds: float | None = None) -> int | None:
    if not headers:
        return None
    getter = getattr(headers, "get", None)
    if not callable(getter):
        return None
    retry_after = getter("retry-after") or getter("Retry-After")
    if retry_after:
        try:
            seconds = float(str(retry_after).strip())
            if seconds >= 0:
                return math.ceil(seconds)
        except ValueError:
            pass

    reset_ms = getter("x-ratelimit-reset") or getter("X-RateLimit-Reset")
    if reset_ms:
        try:
            reset_value = float(str(reset_ms).strip())
            # OpenRouter sends X-RateLimit-Reset as Unix milliseconds.
            current = time.time() if now_seconds is None else now_seconds
            delta = (reset_value / 1000.0) - current
            return math.ceil(delta) if delta > 0 else 0
        except ValueError:
            pass
    return None


def _is_openrouter_account_limit(status_code: int, headers: httpx.Headers, body: Any) -> bool:
    if status_code != 429:
        return False
    if isinstance(body, dict):
        error_obj = body.get("error")
        if isinstance(error_obj, dict):
            metadata = error_obj.get("metadata")
            if isinstance(metadata, dict):
                limit_source = metadata.get("limit_source")
                if isinstance(limit_source, str) and limit_source.lower().startswith("openrouter_"):
                    return True
    remaining = headers.get("x-ratelimit-remaining")
    return remaining is not None and remaining.strip() == "0"


class _OpenAICompatProvider:
    """Shared Chat Completions transport/parsing for OpenRouter and Groq."""

    provider_name: str = ""
    default_base_url: str = ""
    json_object_models: frozenset[str] = frozenset()
    require_parameters: bool = False

    def __init__(
        self,
        api_key: str,
        model: str,
        *,
        base_url: str | None = None,
        timeout_seconds: float = 30.0,
        client: httpx.Client | None = None,
    ) -> None:
        self._api_key = api_key
        self.model = model
        self._base_url = (base_url or self.default_base_url).rstrip("/")
        self._timeout_seconds = timeout_seconds
        self._client = client

    def _is_account_limit(self, status_code: int, headers: httpx.Headers, body: Any) -> bool:
        return False

    def _build_payload(self, system_prompt: str, user_prompt: str) -> dict[str, Any]:
        if self.model in self.json_object_models:
            user_prompt = (
                f"{user_prompt}\n\n"
                "Respond with a single JSON object ONLY matching action_schema."
            )
            return {
                "model": self.model,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
                "response_format": {"type": "json_object"},
            }
        payload: dict[str, Any] = {
            "model": self.model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "response_format": {
                "type": "json_schema",
                "json_schema": {
                    "name": "action",
                    "strict": True,
                    "schema": STRICT_FLAT_ACTION_JSON_SCHEMA,
                },
            },
        }
        if self.require_parameters:
            payload["provider"] = {"require_parameters": True}
        return payload

    def decide(
        self,
        goal: str,
        page: PageState,
        history: list[HistoryEntry],
        user_reply: str | None,
        profile_keys: list[str],
        *,
        retry_error: str | None = None,
    ) -> tuple[Action | str, Usage]:
        system_prompt, user_prompt = build_prompt(
            goal=goal,
            page=page,
            history=history,
            user_reply=user_reply,
            profile_keys=profile_keys,
            retry_error=retry_error,
        )
        payload = self._build_payload(system_prompt, user_prompt)
        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
        }
        started = time.monotonic()
        if self._client is not None:
            response = self._client.post(
                f"{self._base_url}/chat/completions",
                headers=headers,
                json=payload,
                timeout=self._timeout_seconds,
            )
        else:
            with httpx.Client(timeout=self._timeout_seconds) as client:
                response = client.post(
                    f"{self._base_url}/chat/completions",
                    headers=headers,
                    json=payload,
                )
        latency_ms = max(0, int((time.monotonic() - started) * 1000))

        if response.status_code in RATE_LIMIT_STATUS_CODES:
            try:
                body = response.json()
            except ValueError:
                body = None
            detail = f"{self.provider_name}:{self.model} HTTP {response.status_code}"
            if isinstance(body, dict) and isinstance(body.get("error"), dict):
                message = body["error"].get("message")
                if isinstance(message, str) and message:
                    detail = f"{detail}: {message}"
            raise ProviderRateLimitError(
                self.provider_name,
                self.model,
                response.status_code,
                account_level=self._is_account_limit(response.status_code, response.headers, body),
                retry_after_seconds=_parse_retry_after(response.headers),
                detail=detail,
            )

        response.raise_for_status()
        data = response.json()
        choices = data.get("choices") or []
        content = ""
        if choices and isinstance(choices[0], dict):
            message = choices[0].get("message")
            if isinstance(message, dict) and isinstance(message.get("content"), str):
                content = message["content"]
        raw_usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
        usage = Usage(
            model_used=f"{self.provider_name}:{self.model}",
            input_tokens=int(raw_usage.get("prompt_tokens") or 0),
            output_tokens=int(raw_usage.get("completion_tokens") or 0),
            latency_ms=latency_ms,
        )
        # Return raw JSON string so AgentEngine runs validate_and_harden_action + retry-once uniformly.
        return content, usage


class OpenRouterProvider(_OpenAICompatProvider):
    provider_name = "openrouter"
    default_base_url = OPENROUTER_BASE_URL
    json_object_models = OPENROUTER_JSON_OBJECT_MODELS
    require_parameters = True

    def _is_account_limit(self, status_code: int, headers: httpx.Headers, body: Any) -> bool:
        return _is_openrouter_account_limit(status_code, headers, body)


class GroqProvider(_OpenAICompatProvider):
    provider_name = "groq"
    default_base_url = GROQ_BASE_URL
    json_object_models = GROQ_JSON_OBJECT_MODELS
    require_parameters = False


class GeminiProvider:
    """Gemini Interactions API adapter (google-genai >= 3.8.0, store=False)."""

    def __init__(
        self,
        api_key: str,
        model: str,
        *,
        thinking_level: str = "low",
        timeout_seconds: float = 30.0,
        client: Any | None = None,
    ) -> None:
        self._api_key = api_key
        self.model = model
        self._thinking_level = thinking_level
        self._timeout_seconds = timeout_seconds
        self._client = client

    def _get_client(self) -> Any:
        if self._client is None:
            from google import genai

            # Disable SDK internal retries so 429/503 fail fast to FallbackLLMRouter.
            self._client = genai.Client(
                api_key=self._api_key,
                http_options={
                    "timeout": int(self._timeout_seconds * 1000),
                    "retry_options": {"attempts": 1},
                },
            )
        return self._client

    def decide(
        self,
        goal: str,
        page: PageState,
        history: list[HistoryEntry],
        user_reply: str | None,
        profile_keys: list[str],
        *,
        retry_error: str | None = None,
    ) -> tuple[Action | str, Usage]:
        system_prompt, user_prompt = build_prompt(
            goal=goal,
            page=page,
            history=history,
            user_reply=user_reply,
            profile_keys=profile_keys,
            retry_error=retry_error,
        )
        client = self._get_client()
        started = time.monotonic()
        try:
            interaction = client.interactions.create(
                model=self.model,
                input=user_prompt,
                system_instruction=system_prompt,
                store=False,
                timeout=self._timeout_seconds,
                generation_config={"thinking_level": self._thinking_level},
                response_format={
                    "type": "text",
                    "mime_type": "application/json",
                    "schema": STRICT_FLAT_ACTION_JSON_SCHEMA,
                },
            )
        except Exception as exc:
            status_code = getattr(exc, "code", None) or getattr(exc, "status_code", None)
            if status_code in RATE_LIMIT_STATUS_CODES:
                response = getattr(exc, "response", None)
                headers = getattr(response, "headers", None) if response is not None else None
                raise ProviderRateLimitError(
                    "gemini",
                    self.model,
                    int(status_code),
                    account_level=False,
                    retry_after_seconds=_parse_retry_after(headers),
                    detail=f"gemini:{self.model} HTTP {status_code}: {exc}",
                ) from exc
            raise
        latency_ms = max(0, int((time.monotonic() - started) * 1000))

        raw_usage = getattr(interaction, "usage", None)
        input_tokens = int(
            getattr(raw_usage, "total_input_tokens", None)
            or getattr(raw_usage, "input_tokens", None)
            or getattr(raw_usage, "prompt_tokens", None)
            or 0
        )
        output_tokens = int(
            getattr(raw_usage, "total_output_tokens", None)
            or getattr(raw_usage, "output_tokens", None)
            or getattr(raw_usage, "completion_tokens", None)
            or 0
        )
        text = getattr(interaction, "output_text", None) or ""
        return text, Usage(
            model_used=f"gemini:{self.model}",
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            latency_ms=latency_ms,
        )


class FallbackLLMRouter:
    """Walks primary + LLM_FALLBACKS on 429/502/503, skipping blank-key or account-capped providers."""

    def __init__(
        self,
        primary: tuple[str, str],
        fallbacks: list[tuple[str, str]],
        provider_factory: Callable[[str, str], LLMProvider | None],
    ) -> None:
        self._candidates = [primary, *fallbacks]
        self._factory = provider_factory

    def decide(
        self,
        goal: str,
        page: PageState,
        history: list[HistoryEntry],
        user_reply: str | None,
        profile_keys: list[str],
        *,
        retry_error: str | None = None,
    ) -> tuple[Action | str, Usage]:
        account_limited: set[str] = set()
        retry_after_values: list[int] = []
        last_detail = ""
        attempted = 0

        for provider_name, model in self._candidates:
            if provider_name in account_limited:
                continue
            adapter = self._factory(provider_name, model)
            if adapter is None:
                continue
            attempted += 1
            try:
                return adapter.decide(
                    goal=goal,
                    page=page,
                    history=history,
                    user_reply=user_reply,
                    profile_keys=profile_keys,
                    retry_error=retry_error,
                )
            except ProviderRateLimitError as exc:
                last_detail = str(exc)
                if exc.retry_after_seconds is not None:
                    retry_after_values.append(exc.retry_after_seconds)
                if exc.account_level:
                    account_limited.add(exc.provider)
                continue

        if attempted == 0:
            raise RuntimeError("No LLM provider has a configured API key.")
        shortest_retry = min(retry_after_values) if retry_after_values else None
        raise RateLimitExhaustedError(
            retry_after_seconds=shortest_retry,
            detail=last_detail or "All configured LLM providers are rate-limited.",
        )


def _create_single_provider(settings: Settings, name: str, model: str) -> LLMProvider | None:
    if name == "openrouter":
        return OpenRouterProvider(settings.openrouter_api_key, model) if settings.openrouter_api_key else None
    if name == "groq":
        return GroqProvider(settings.groq_api_key, model) if settings.groq_api_key else None
    if name == "gemini":
        return GeminiProvider(settings.gemini_api_key, model) if settings.gemini_api_key else None
    if name == "fake":
        return FakeLLMProvider(model_used=f"fake:{model}")
    return None


def build_provider_router(settings: Settings) -> LLMProvider:
    """Build the active LLMProvider or FallbackLLMRouter purely from Settings."""
    provider_name = settings.llm_provider.strip().lower()
    if provider_name == "fake":
        return FakeLLMProvider()
    if provider_name not in {"openrouter", "groq", "gemini"}:
        raise ValueError(
            f"Unknown LLM_PROVIDER={settings.llm_provider!r}; "
            "expected one of: fake, openrouter, groq, gemini."
        )
    key_by_provider = {
        "openrouter": ("OPENROUTER_API_KEY", settings.openrouter_api_key),
        "groq": ("GROQ_API_KEY", settings.groq_api_key),
        "gemini": ("GEMINI_API_KEY", settings.gemini_api_key),
    }
    env_var, api_key = key_by_provider[provider_name]
    if not api_key:
        raise RuntimeError(f"{env_var} is required when LLM_PROVIDER={provider_name!r}.")

    return FallbackLLMRouter(
        primary=(provider_name, settings.llm_model),
        fallbacks=parse_fallback_chain(settings.llm_fallbacks),
        provider_factory=lambda name, model: _create_single_provider(settings, name, model),
    )
