"""Swappable LLMProvider interface and deterministic FakeLLMProvider."""

from dataclasses import dataclass
from typing import Protocol

from app.models import Action, HistoryEntry, PageState


@dataclass(frozen=True)
class Usage:
    model_used: str
    input_tokens: int = 0
    output_tokens: int = 0
    latency_ms: int = 0


class LLMProvider(Protocol):
    def decide(
        self,
        goal: str,
        page: PageState,
        history: list[HistoryEntry],
        user_reply: str | None,
        profile_keys: list[str],
        *,
        retry_error: str | None = None,
    ) -> tuple[Action | str, Usage]: ...


class FakeLLMProvider:
    """Deterministic local provider used in unit tests and offline dev."""

    def __init__(self, actions: list[Action] | None = None, model_used: str = "fake:test") -> None:
        self._actions = list(actions) if actions else []
        self._model_used = model_used
        self.calls: list[dict[str, object]] = []

    def decide(
        self,
        goal: str,
        page: PageState,
        history: list[HistoryEntry],
        user_reply: str | None,
        profile_keys: list[str],
        *,
        retry_error: str | None = None,
    ) -> tuple[Action, Usage]:
        self.calls.append(
            {
                "goal": goal,
                "page": page,
                "history": list(history),
                "user_reply": user_reply,
                "profile_keys": list(profile_keys),
                "retry_error": retry_error,
            }
        )
        if self._actions:
            next_action = self._actions.pop(0)
            action = next_action.model_copy(update={"snapshot_id": page.snapshot_id})
        elif page.elements:
            first = page.elements[0]
            action = Action(
                snapshot_id=page.snapshot_id,
                action="click",
                element_id=first.id,
                reason=f"Click {first.label or first.tag}",
            )
        else:
            action = Action(
                snapshot_id=page.snapshot_id,
                action="done",
                reason="No interactive elements left",
                message="Finished with no remaining controls.",
            )
        return action, Usage(model_used=self._model_used, input_tokens=10, output_tokens=5, latency_ms=1)
