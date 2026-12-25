"""Living backend test suite (single file cap per AGENTS.md)."""

from pathlib import Path
from uuid import UUID, uuid1, uuid4
import os
import sys

from dotenv import load_dotenv
from fastapi.testclient import TestClient
import psycopg
import pytest

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))

from app.config import Settings
from app.llm import FakeLLMProvider, Usage
from app.main import create_app
from app.models import Action, HistoryEntry, PageState

EXT_ORIGIN = "chrome-extension://gfiiojldciigfocmcpbilgcfkebajfpe"
VALID_HEADERS = {"Host": "127.0.0.1:8000", "Origin": EXT_ORIGIN}


def _db_url() -> str:
    load_dotenv(BACKEND_DIR / ".env", override=False)
    url = os.getenv("TEST_DATABASE_URL") or os.getenv("DATABASE_URL")
    assert url, "DATABASE_URL or TEST_DATABASE_URL must be set"
    return url


def _sample_page(
    url: str = "https://example.com/search",
    snapshot_id: str = "s1",
    *,
    sensitive: str | None = None,
) -> dict[str, object]:
    return {
        "snapshot_id": snapshot_id,
        "url": url,
        "title": "Search",
        "headings": ["Find bus"],
        "alerts": [],
        "text": "Book a ticket",
        "omitted_count": 0,
        "has_captcha": False,
        "has_payment_frame": False,
        "iframe_count": 0,
        "elements": [
            {
                "id": 1,
                "tag": "input",
                "role": "textbox",
                "input_type": "text",
                "label": "Password" if sensitive else "From",
                "value": None if sensitive else "",
                "filled": False,
                "checked": None,
                "expanded": None,
                "disabled": False,
                "required": True,
                "options": None,
                "options_truncated": False,
                "in_viewport": True,
                "sensitive": sensitive,
                "error": None,
            }
        ],
    }


@pytest.fixture()
def db_url() -> str:
    url = _db_url()
    schema_sql = (BACKEND_DIR / "schema.sql").read_text(encoding="utf-8")
    with psycopg.connect(url) as conn:
        with conn.cursor() as cur:
            cur.execute(schema_sql)
        conn.commit()
    return url


@pytest.fixture()
def created_tasks(db_url: str):
    ids: list[UUID] = []
    yield ids
    if ids:
        with psycopg.connect(db_url) as conn:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM tasks WHERE id = ANY(%s)", (ids,))
            conn.commit()


def _make_client(db_url: str, llm: FakeLLMProvider | None = None) -> tuple[TestClient, FakeLLMProvider]:
    provider = llm or FakeLLMProvider()
    settings = Settings(database_url=db_url, extension_origin=EXT_ORIGIN)
    app = create_app(settings=settings, llm_provider=provider)
    return TestClient(app), provider


def test_host_and_origin_enforcement_and_cors_preflight(db_url: str) -> None:
    client, _ = _make_client(db_url)
    payload = {"goal": "Book a bus", "mode": "guide", "profile_keys": []}

    assert client.post("/tasks", json=payload, headers={"Host": "evil.example:8000", "Origin": EXT_ORIGIN}).status_code == 403
    assert client.post("/tasks", json=payload, headers={"Host": "127.0.0.1:8000"}).status_code == 403
    assert client.post("/tasks", json=payload, headers={"Host": "127.0.0.1:8000", "Origin": "https://evil.example"}).status_code == 403

    # Valid localhost:8000 Host and OPTIONS preflight succeed with matching CORS header.
    preflight = client.options(
        "/tasks",
        headers={
            "Host": "localhost:8000",
            "Origin": EXT_ORIGIN,
            "Access-Control-Request-Method": "POST",
        },
    )
    assert preflight.status_code == 200
    assert preflight.headers.get("access-control-allow-origin") == EXT_ORIGIN


def test_uuid4_validation_and_not_found(db_url: str, created_tasks: list[UUID]) -> None:
    client, _ = _make_client(db_url)
    bad_id = str(uuid1())
    assert client.post(f"/tasks/{bad_id}/step", json={"request_id": str(uuid4()), "mode": "guide", "page": _sample_page()}, headers=VALID_HEADERS).status_code == 422
    assert client.post(f"/tasks/{uuid4()}/end", json={"status": "stopped"}, headers=VALID_HEADERS).status_code == 404
    assert client.post(f"/tasks/{uuid4()}/step", json={"request_id": str(uuid4()), "mode": "guide", "page": _sample_page()}, headers=VALID_HEADERS).status_code == 404

    task_resp = client.post("/tasks", json={"goal": "Test", "mode": "guide"}, headers=VALID_HEADERS)
    assert task_resp.status_code == 200
    created_tasks.append(UUID(task_resp.json()["task_id"]))
    # Non-v4 request_id is rejected.
    assert client.post(
        f"/tasks/{uuid4()}/step",
        json={"request_id": bad_id, "mode": "guide", "page": _sample_page()},
        headers=VALID_HEADERS,
    ).status_code == 422


def test_step_reserves_request_id_before_llm_replays_and_rejects_conflicts(
    db_url: str, created_tasks: list[UUID]
) -> None:
    req_id = uuid4()
    observed_during_llm: dict[str, object] = {}

    class ReservationSpyLLM(FakeLLMProvider):
        def __init__(self) -> None:
            super().__init__()
            self.spy_calls = 0

        def decide(self, goal: str, page: PageState, history: list[HistoryEntry], user_reply: str | None, profile_keys: list[str]):
            self.spy_calls += 1
            with psycopg.connect(db_url) as conn:
                row = conn.execute(
                    "SELECT step, action, page_url FROM steps WHERE request_id = %s",
                    (req_id,),
                ).fetchone()
            observed_during_llm["row"] = row
            return Action(snapshot_id=page.snapshot_id, action="type", element_id=1, value="Mysuru", reason="Set origin"), Usage(
                model_used="fake:spy", input_tokens=12, output_tokens=6, latency_ms=2
            )

    client, spy = _make_client(db_url, ReservationSpyLLM())
    t1 = UUID(client.post("/tasks", json={"goal": "Find bus", "mode": "guide"}, headers=VALID_HEADERS).json()["task_id"])
    t2 = UUID(client.post("/tasks", json={"goal": "Other task", "mode": "do"}, headers=VALID_HEADERS).json()["task_id"])
    created_tasks.extend([t1, t2])

    with psycopg.connect(db_url) as conn:
        assert conn.execute("SELECT site FROM tasks WHERE id = %s", (t1,)).fetchone()[0] is None

    step_payload = {"request_id": str(req_id), "mode": "guide", "previous": None, "user_reply": None, "page": _sample_page()}
    first = client.post(f"/tasks/{t1}/step", json=step_payload, headers=VALID_HEADERS)
    assert first.status_code == 200
    assert first.json()["step"] == 1
    assert observed_during_llm["row"] == (1, None, "https://example.com/search")

    # tasks.site populated from step 1 hostname.
    with psycopg.connect(db_url) as conn:
        assert conn.execute("SELECT site FROM tasks WHERE id = %s", (t1,)).fetchone()[0] == "example.com"

    # Replaying the same (task_id, request_id) returns stored response without calling LLM again.
    replay = client.post(f"/tasks/{t1}/step", json=step_payload, headers=VALID_HEADERS)
    assert replay.status_code == 200
    assert replay.json() == first.json()
    assert spy.spy_calls == 1

    # Reusing the same request_id under a different task returns 409 Conflict.
    assert client.post(f"/tasks/{t2}/step", json=step_payload, headers=VALID_HEADERS).status_code == 409

    # In-flight reserved row (action IS NULL) returns 409 instead of double-calling LLM.
    pending_req = uuid4()
    with psycopg.connect(db_url) as conn:
        conn.execute(
            "INSERT INTO steps (task_id, step, request_id, page_url) VALUES (%s, %s, %s, %s)",
            (t2, 1, pending_req, "https://example.com/pending"),
        )
        conn.commit()
    assert client.post(
        f"/tasks/{t2}/step",
        json={"request_id": str(pending_req), "mode": "do", "page": _sample_page()},
        headers=VALID_HEADERS,
    ).status_code == 409


def test_replay_calls_llm_only_once_and_previous_plus_end_are_persisted(
    db_url: str, created_tasks: list[UUID]
) -> None:
    provider = FakeLLMProvider(
        actions=[Action(snapshot_id="s1", action="type", element_id=1, value="Mysuru", reason="Type origin")]
    )
    client, _ = _make_client(db_url, provider)
    task_id = UUID(client.post("/tasks", json={"goal": "Bus search", "mode": "guide"}, headers=VALID_HEADERS).json()["task_id"])
    created_tasks.append(task_id)

    req1 = str(uuid4())
    payload1 = {"request_id": req1, "mode": "guide", "page": _sample_page()}
    r1 = client.post(f"/tasks/{task_id}/step", json=payload1, headers=VALID_HEADERS)
    r1_dup = client.post(f"/tasks/{task_id}/step", json=payload1, headers=VALID_HEADERS)
    assert r1.status_code == 200 and r1_dup.json() == r1.json()
    assert len(provider.calls) == 1

    # End task recording final DOM step via previous; repeated /end is idempotent.
    end_payload = {
        "status": "done",
        "failure_reason": None,
        "previous": {"step": 1, "success": True, "error": None, "state_changed": True},
    }
    assert client.post(f"/tasks/{task_id}/end", json=end_payload, headers=VALID_HEADERS).json() == {"ok": True}
    with psycopg.connect(db_url) as conn:
        ended_first = conn.execute("SELECT status, ended_at FROM tasks WHERE id = %s", (task_id,)).fetchone()
        step_outcome = conn.execute(
            "SELECT success, error, state_changed, target_label, value_used FROM steps WHERE task_id = %s AND step = 1",
            (task_id,),
        ).fetchone()
    assert ended_first[0] == "done" and ended_first[1] is not None
    assert step_outcome == (True, None, True, "From", "Mysuru")

    assert client.post(
        f"/tasks/{task_id}/end",
        json={
            "status": "failed",
            "failure_reason": "model_error",
            "previous": {"step": 1, "success": False, "error": "timeout", "state_changed": False},
        },
        headers=VALID_HEADERS,
    ).json() == {"ok": True}
    with psycopg.connect(db_url) as conn:
        ended_second = conn.execute("SELECT status, ended_at FROM tasks WHERE id = %s", (task_id,)).fetchone()
        step_outcome_after = conn.execute(
            "SELECT success, error, state_changed, target_label, value_used FROM steps WHERE task_id = %s AND step = 1",
            (task_id,),
        ).fetchone()
    assert ended_second == ended_first
    assert step_outcome_after == step_outcome

    # /step after /end returns 409 Conflict.
    assert client.post(
        f"/tasks/{task_id}/step",
        json={"request_id": str(uuid4()), "mode": "guide", "page": _sample_page()},
        headers=VALID_HEADERS,
    ).status_code == 409


def test_history_passes_last_8_steps_without_element_ids_and_masks_sensitive_value_used(
    db_url: str, created_tasks: list[UUID]
) -> None:
    provider = FakeLLMProvider(
        actions=[
            Action(snapshot_id=f"s{i}", action="click", element_id=1, reason=f"Step {i}")
            for i in range(1, 11)
        ]
    )
    client, _ = _make_client(db_url, provider)
    task_id = UUID(client.post("/tasks", json={"goal": "Ten steps", "mode": "guide"}, headers=VALID_HEADERS).json()["task_id"])
    created_tasks.append(task_id)

    for step_num in range(1, 11):
        previous = (
            {"step": step_num - 1, "success": True, "error": None, "state_changed": True}
            if step_num > 1
            else None
        )
        resp = client.post(
            f"/tasks/{task_id}/step",
            json={
                "request_id": str(uuid4()),
                "mode": "guide",
                "previous": previous,
                "user_reply": f"reply-{step_num}" if step_num == 5 else None,
                "page": _sample_page(url=f"https://example.com/p/{step_num}", snapshot_id=f"s{step_num}"),
            },
            headers=VALID_HEADERS,
        )
        assert resp.status_code == 200

    tenth_call_history = provider.calls[-1]["history"]
    assert len(tenth_call_history) == 8
    assert [entry.step for entry in tenth_call_history] == list(range(2, 10))
    for entry in tenth_call_history:
        dumped = entry.model_dump()
        assert "element_id" not in dumped
        assert dumped["action"] == "click"
        assert dumped["success"] is True
    assert tenth_call_history[3].user_reply == "reply-5"

    # Sensitive element value_used is never stored in steps.
    sens_provider = FakeLLMProvider(
        actions=[Action(snapshot_id="s-sens", action="type", element_id=1, value="secret-123", reason="Test")]
    )
    sens_client, _ = _make_client(db_url, sens_provider)
    sens_task = UUID(sens_client.post("/tasks", json={"goal": "Secret check", "mode": "guide"}, headers=VALID_HEADERS).json()["task_id"])
    created_tasks.append(sens_task)
    import json

    sens_resp = sens_client.post(
        f"/tasks/{sens_task}/step",
        json={"request_id": str(uuid4()), "mode": "guide", "page": _sample_page(snapshot_id="s-sens", sensitive="password")},
        headers=VALID_HEADERS,
    )
    assert sens_resp.status_code == 200
    assert sens_resp.json()["action"]["value"] is None
    with psycopg.connect(db_url) as conn:
        value_used, stored_action = conn.execute(
            "SELECT value_used, action FROM steps WHERE task_id = %s", (sens_task,)
        ).fetchone()
    assert value_used is None
    assert stored_action["value"] is None
    assert "secret-123" not in json.dumps(stored_action)
