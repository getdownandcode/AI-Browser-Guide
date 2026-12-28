"""Pydantic v2 API and domain contracts matching docs/architecture.md."""

import re
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

PROFILE_KEY_RE = re.compile(r"[a-zA-Z0-9_]+")

Mode = Literal["guide", "do"]
ActionType = Literal["click", "type", "select", "scroll", "ask_user", "done", "fail"]
RiskLevel = Literal["low", "medium", "high"]
ScrollDirection = Literal["up", "down"]
SensitiveKind = Literal["password", "otp", "card", "captcha"]
TaskEndStatus = Literal["done", "failed", "stopped"]
FailureReason = Literal[
    "step_limit",
    "repeated_failure",
    "tab_closed",
    "model_error",
    "backend_error",
    "agent_gave_up",
]
ErrorCode = Literal[
    "occluded",
    "no_option",
    "not_found",
    "stale_snapshot",
    "disabled",
    "not_editable",
    "value_rejected",
    "blocked_by_safety",
    "user_rejected",
    "unsupported_page",
    "injection_failed",
    "timeout",
]


def _require_uuid4(value: UUID) -> UUID:
    if value.version != 4:
        raise ValueError("UUID must be version 4")
    return value


class PageElement(BaseModel):
    id: int = Field(ge=1)
    tag: str
    role: str
    input_type: str | None = None
    label: str
    value: str | None = None
    filled: bool
    checked: bool | None = None
    expanded: bool | None = None
    disabled: bool
    required: bool
    options: list[str] | None = None
    options_truncated: bool = False
    in_viewport: bool
    sensitive: SensitiveKind | None = None
    error: ErrorCode | None = None


class PageState(BaseModel):
    snapshot_id: str
    url: str
    title: str
    headings: list[str] = Field(default_factory=list)
    alerts: list[str] = Field(default_factory=list)
    text: str = ""
    omitted_count: int = Field(default=0, ge=0)
    has_captcha: bool = False
    has_payment_frame: bool = False
    iframe_count: int = Field(default=0, ge=0)
    elements: list[PageElement] = Field(default_factory=list)


class Action(BaseModel):
    """Flat action schema from docs/architecture.md (per-action checks land in Ticket 09)."""

    snapshot_id: str
    action: ActionType
    element_id: int | None = None
    value: str | None = Field(default=None, max_length=500)
    reason: str = ""
    risk: RiskLevel = "low"
    risk_reasons: list[str] = Field(default_factory=list)
    expected: str | None = None
    clear_first: bool = False
    press_enter: bool = False
    direction: ScrollDirection | None = None
    message: str | None = None


class HistoryEntry(BaseModel):
    """History row sent to LLMProvider.decide (never contains element_id)."""

    model_config = ConfigDict(extra="forbid")

    step: int
    url: str
    action: ActionType
    target_label: str | None = None
    value_used: str | None = None
    user_reply: str | None = None
    success: bool | None = None
    error: str | None = None
    state_changed: bool | None = None


class PreviousResult(BaseModel):
    step: int = Field(ge=1)
    success: bool
    error: ErrorCode | None = None
    state_changed: bool


class CreateTaskRequest(BaseModel):
    goal: str = Field(min_length=1, max_length=500)
    mode: Mode
    profile_keys: list[str] = Field(default_factory=list)

    @field_validator("goal")
    @classmethod
    def _non_blank_goal(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("goal must not be blank")
        return value

    @field_validator("profile_keys")
    @classmethod
    def _validate_profile_keys(cls, keys: list[str]) -> list[str]:
        for key in keys:
            if not PROFILE_KEY_RE.fullmatch(key):
                raise ValueError("profile_keys entries must be alphanumeric or underscore")
        return keys


class CreateTaskResponse(BaseModel):
    task_id: UUID


class StepRequest(BaseModel):
    request_id: UUID
    mode: Mode
    previous: PreviousResult | None = None
    user_reply: str | None = Field(default=None, max_length=500)
    page: PageState

    @field_validator("request_id")
    @classmethod
    def _validate_request_id(cls, value: UUID) -> UUID:
        return _require_uuid4(value)


class StepResponse(BaseModel):
    step: int
    action: Action


class EndTaskRequest(BaseModel):
    status: TaskEndStatus
    failure_reason: FailureReason | None = None
    previous: PreviousResult | None = None


class EndTaskResponse(BaseModel):
    ok: bool = True
