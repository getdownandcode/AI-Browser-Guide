"""OpenRouter LLMProvider and rate-limit fallback chain router (Ticket 10)."""

from collections.abc import Callable
from typing import Any
import math
import time

import httpx

from app.llm import LLMProvider, Usage
from app.models import Action, HistoryEntry, PageState
from app.prompt import STRICT_FLAT_ACTION_JSON_SCHEMA, build_prompt

OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1"
# Models verified lacking strict `structured_outputs` on OpenRouter (use json_object instead).
OPENROUTER_JSON_OBJECT_MODELS = frozenset({"recursive/flint-v1.1:free"})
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


def _parse_retry_after(headers: httpx.Headers, now_seconds: float | None = None) -> int | None:
    retry_after = headers.get("retry-after")
    if retry_after:
        try:
            seconds = float(retry_after.strip())
            if seconds >= 0:
                return math.ceil(seconds)
        except ValueError:
            pass

    reset_ms = headers.get("x-ratelimit-reset")
    if reset_ms:
        try:
            reset_value = float(reset_ms.strip())
            # OpenRouter sends X-RateLimit-Reset as Unix milliseconds.
            current = time.time() if now_seconds is None else now_seconds
            delta = (reset_value / 1000.0) - current
            if delta > 0:
                return math.ceil(delta)
            return 0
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
    if remaining is not None and remaining.strip() == "0":
        return True
    return False


class OpenRouterProvider:
    """OpenRouter Chat Completions adapter with strict json_schema / json_object selection."""

    def __init__(
        self,
        api_key: str,
        model: str,
        *,
        base_url: str = OPENROUTER_BASE_URL,
        timeout_seconds: float = 30.0,
        client: httpx.Client | None = None,
    ) -> None:
        self._api_key = api_key
        self.model = model
        self._base_url = base_url.rstrip("/")
        self._timeout_seconds = timeout_seconds
        self._client = client

    def _build_payload(self, system_prompt: str, user_prompt: str) -> dict[str, Any]:
        use_json_object = self.model in OPENROUTER_JSON_OBJECT_MODELS
        if use_json_object:
            user_prompt = (
                f"{user_prompt}\n\n"
                "Respond with a single JSON object ONLY matching action_schema."
            )
            payload: dict[str, Any] = {
                "model": self.model,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
                "response_format": {"type": "json_object"},
            }
        else:
            payload = {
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
                "provider": {"require_parameters": True},
            }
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
            account_level = _is_openrouter_account_limit(
                response.status_code, response.headers, body
            )
            retry_after = _parse_retry_after(response.headers)
            detail = f"openrouter:{self.model} HTTP {response.status_code}"
            if isinstance(body, dict) and isinstance(body.get("error"), dict):
                message = body["error"].get("message")
                if isinstance(message, str) and message:
                    detail = f"{detail}: {message}"
            raise ProviderRateLimitError(
                "openrouter",
                self.model,
                response.status_code,
                account_level=account_level,
                retry_after_seconds=retry_after,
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
            model_used=f"openrouter:{self.model}",
            input_tokens=int(raw_usage.get("prompt_tokens") or 0),
            output_tokens=int(raw_usage.get("completion_tokens") or 0),
            latency_ms=latency_ms,
        )
        # Return raw JSON string so AgentEngine runs validate_and_harden_action + retry-once uniformly.
        return content, usage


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
