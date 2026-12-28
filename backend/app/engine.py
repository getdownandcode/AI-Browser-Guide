"""AgentEngine orchestrating Postgres task state, request_id reservation, and LLM calls."""

from dataclasses import dataclass
from urllib.parse import urlparse
from uuid import UUID, uuid4
import json

import psycopg
from psycopg.errors import UniqueViolation

from app.llm import LLMProvider
from app.providers import RateLimitExhaustedError
from app.models import (
    Action,
    CreateTaskRequest,
    EndTaskRequest,
    HistoryEntry,
    PreviousResult,
    StepRequest,
    StepResponse,
)
from app.prompt import ActionValidationError, validate_and_harden_action

TERMINAL_STATUSES = frozenset({"done", "failed", "stopped"})
HISTORY_LIMIT = 8
MAX_VALIDATION_ATTEMPTS = 2


class TaskNotFoundError(Exception):
    pass


class ConflictError(Exception):
    pass


class ModelOutputError(Exception):
    pass


@dataclass(frozen=True)
class _Reservation:
    replay: StepResponse | None
    step: int
    goal: str


def _hostname_from_url(raw_url: str) -> str | None:
    hostname = urlparse(raw_url).hostname
    return hostname.lower() if hostname else None


def _update_previous(
    cur: psycopg.Cursor[tuple[object, ...]],
    task_id: UUID,
    previous: PreviousResult | None,
) -> None:
    if previous is None:
        return
    cur.execute(
        """
        UPDATE steps
        SET success = %s, error = %s, state_changed = %s
        WHERE task_id = %s AND step = %s
        """,
        (previous.success, previous.error, previous.state_changed, task_id, previous.step),
    )


def _load_history(
    cur: psycopg.Cursor[tuple[object, ...]],
    task_id: UUID,
) -> list[HistoryEntry]:
    cur.execute(
        """
        SELECT step, page_url, action, target_label, value_used,
               user_reply, success, error, state_changed
        FROM steps
        WHERE task_id = %s AND action IS NOT NULL
        ORDER BY step DESC
        LIMIT %s
        """,
        (task_id, HISTORY_LIMIT),
    )
    rows = cur.fetchall()
    history: list[HistoryEntry] = []
    for row in reversed(rows):
        action_payload = row[2]
        action_name = action_payload["action"] if isinstance(action_payload, dict) else action_payload
        history.append(
            HistoryEntry(
                step=row[0],
                url=row[1],
                action=action_name,
                target_label=row[3],
                value_used=row[4],
                user_reply=row[5],
                success=row[6],
                error=row[7],
                state_changed=row[8],
            )
        )
    return history


class AgentEngine:
    def __init__(self, database_url: str, llm: LLMProvider) -> None:
        self._database_url = database_url
        self._llm = llm
        # Kept in memory until Ticket 09/schema decision; only key names, never PII values.
        self._profile_keys: dict[UUID, list[str]] = {}

    def create_task(self, request: CreateTaskRequest) -> UUID:
        task_id = uuid4()
        with psycopg.connect(self._database_url) as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO tasks (id, goal, mode, site, status)
                    VALUES (%s, %s, %s, NULL, 'running')
                    """,
                    (task_id, request.goal, request.mode),
                )
            conn.commit()
        self._profile_keys[task_id] = list(request.profile_keys)
        return task_id

    def _reserve_step(self, task_id: UUID, request: StepRequest) -> _Reservation:
        with psycopg.connect(self._database_url) as conn:
            try:
                with conn.cursor() as cur:
                    cur.execute(
                        "SELECT goal, site, status FROM tasks WHERE id = %s FOR UPDATE",
                        (task_id,),
                    )
                    task_row = cur.fetchone()
                    if task_row is None:
                        raise TaskNotFoundError(f"task {task_id} not found")
                    goal, site, status = task_row

                    cur.execute(
                        "SELECT task_id, step, action, error FROM steps WHERE request_id = %s",
                        (request.request_id,),
                    )
                    existing = cur.fetchone()
                    if existing is not None:
                        existing_task_id, existing_step, existing_action, existing_error = existing
                        if existing_task_id != task_id:
                            raise ConflictError("request_id already belongs to another task")
                        if existing_action is None:
                            if existing_error == "model_error":
                                raise ModelOutputError("model_error (stored result for request_id)")
                            if existing_error == "rate_limited":
                                raise RateLimitExhaustedError(None, "rate_limited (stored result for request_id)")
                            raise ConflictError("request_id is already in flight")
                        return _Reservation(
                            replay=StepResponse(
                                step=existing_step,
                                action=Action.model_validate(existing_action),
                            ),
                            step=existing_step,
                            goal=goal,
                        )

                    if status in TERMINAL_STATUSES:
                        raise ConflictError(f"task {task_id} has already ended ({status})")

                    _update_previous(cur, task_id, request.previous)

                    if site is None:
                        hostname = _hostname_from_url(request.page.url)
                        if hostname:
                            cur.execute(
                                "UPDATE tasks SET site = %s WHERE id = %s AND site IS NULL",
                                (hostname, task_id),
                            )

                    cur.execute(
                        "SELECT COALESCE(MAX(step), 0) + 1 FROM steps WHERE task_id = %s",
                        (task_id,),
                    )
                    next_step = int(cur.fetchone()[0])

                    cur.execute(
                        """
                        INSERT INTO steps (task_id, step, request_id, page_url, user_reply)
                        VALUES (%s, %s, %s, %s, %s)
                        """,
                        (task_id, next_step, request.request_id, request.page.url, request.user_reply),
                    )
                conn.commit()
                return _Reservation(replay=None, step=next_step, goal=goal)
            except UniqueViolation:
                conn.rollback()
                with conn.cursor() as cur:
                    cur.execute(
                        "SELECT task_id, step, action, error FROM steps WHERE request_id = %s",
                        (request.request_id,),
                    )
                    existing = cur.fetchone()
                if existing is not None and existing[0] == task_id:
                    if existing[2] is not None:
                        return _Reservation(
                            replay=StepResponse(
                                step=existing[1],
                                action=Action.model_validate(existing[2]),
                            ),
                            step=existing[1],
                            goal="",
                        )
                    if existing[3] == "model_error":
                        raise ModelOutputError("model_error (stored result for request_id)") from None
                    if existing[3] == "rate_limited":
                        raise RateLimitExhaustedError(None, "rate_limited (stored result for request_id)") from None
                raise ConflictError("request_id conflict") from None

    def step(self, task_id: UUID, request: StepRequest) -> StepResponse:
        # Reserve and commit request_id BEFORE invoking the LLM (ADR 0001).
        reservation = self._reserve_step(task_id, request)
        if reservation.replay is not None:
            return reservation.replay

        with psycopg.connect(self._database_url) as conn:
            with conn.cursor() as cur:
                history = _load_history(cur, task_id)

        profile_keys = self._profile_keys.get(task_id, [])
        retry_error: str | None = None
        last_error: ActionValidationError | None = None
        validated_action: Action | None = None
        total_latency_ms = 0
        total_input_tokens = 0
        total_output_tokens = 0
        last_model_used: str | None = None

        for attempt in range(MAX_VALIDATION_ATTEMPTS):
            try:
                raw_action, usage = self._llm.decide(
                    goal=reservation.goal,
                    page=request.page,
                    history=history,
                    user_reply=request.user_reply,
                    profile_keys=profile_keys,
                    retry_error=retry_error if attempt > 0 else None,
                )
            except RateLimitExhaustedError:
                self._record_step_error(
                    request.request_id,
                    task_id,
                    "rate_limited",
                    last_model_used,
                    total_latency_ms,
                    total_input_tokens,
                    total_output_tokens,
                )
                raise
            except Exception:
                # A failed provider call must not leave this request permanently in flight.
                # SDK exceptions can contain credential-bearing URLs.
                self._record_step_error(
                    request.request_id, task_id, "model_error", last_model_used,
                    total_latency_ms, total_input_tokens, total_output_tokens,
                )
                raise ModelOutputError("model_error: provider request failed") from None
            last_model_used = usage.model_used
            total_latency_ms += usage.latency_ms
            total_input_tokens += usage.input_tokens
            total_output_tokens += usage.output_tokens
            try:
                validated_action = validate_and_harden_action(
                    raw_action, request.page, profile_keys
                )
                break
            except ActionValidationError as exc:
                last_error = exc
                retry_error = f"{exc.code}: {exc}"

        if validated_action is None:
            self._record_step_error(
                request.request_id,
                task_id,
                "model_error",
                last_model_used,
                total_latency_ms,
                total_input_tokens,
                total_output_tokens,
            )
            raise ModelOutputError(
                f"model_error after {MAX_VALIDATION_ATTEMPTS} attempts: {last_error}"
            )

        target = next(
            (el for el in request.page.elements if el.id == validated_action.element_id),
            None,
        )
        target_label = target.label if target is not None else None
        is_sensitive_target = target is not None and (target.sensitive is not None or target.input_type == "file")
        value_used = None if is_sensitive_target else validated_action.value

        with psycopg.connect(self._database_url) as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    UPDATE steps
                    SET action = %s::jsonb,
                        model_used = %s,
                        target_label = %s,
                        value_used = %s,
                        latency_ms = %s,
                        input_tokens = %s,
                        output_tokens = %s
                    WHERE request_id = %s AND task_id = %s
                    """,
                    (
                        json.dumps(validated_action.model_dump(mode="json")),
                        last_model_used,
                        target_label,
                        value_used,
                        total_latency_ms,
                        total_input_tokens,
                        total_output_tokens,
                        request.request_id,
                        task_id,
                    ),
                )
            conn.commit()

        return StepResponse(step=reservation.step, action=validated_action)

    def _record_step_error(
        self,
        request_id: UUID,
        task_id: UUID,
        error_code: str,
        model_used: str | None,
        latency_ms: int,
        input_tokens: int,
        output_tokens: int,
    ) -> None:
        with psycopg.connect(self._database_url) as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    UPDATE steps
                    SET model_used = %s,
                        success = FALSE,
                        error = %s,
                        latency_ms = %s,
                        input_tokens = %s,
                        output_tokens = %s
                    WHERE request_id = %s AND task_id = %s
                    """,
                    (model_used, error_code, latency_ms, input_tokens, output_tokens, request_id, task_id),
                )
            conn.commit()

    def end_task(self, task_id: UUID, request: EndTaskRequest) -> None:
        with psycopg.connect(self._database_url) as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT status FROM tasks WHERE id = %s FOR UPDATE",
                    (task_id,),
                )
                row = cur.fetchone()
                if row is None:
                    raise TaskNotFoundError(f"task {task_id} not found")
                if row[0] not in TERMINAL_STATUSES:
                    _update_previous(cur, task_id, request.previous)
                    cur.execute(
                        """
                        UPDATE tasks
                        SET status = %s, failure_reason = %s, ended_at = NOW()
                        WHERE id = %s
                        """,
                        (request.status, request.failure_reason, task_id),
                    )
            conn.commit()
        self._profile_keys.pop(task_id, None)
