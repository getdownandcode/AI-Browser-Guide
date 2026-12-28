"""Eval-only stdin/JSON bridge to Postgres; never imported by the API server."""

from __future__ import annotations

import json
import os
import sys
from decimal import Decimal
from pathlib import Path
from uuid import UUID

import psycopg
from psycopg.rows import dict_row
from dotenv import load_dotenv


def contains_forbidden(value: object, forbidden: list[str]) -> bool:
    """Inspect decoded values, including nested JSON, without printing matches."""
    if isinstance(value, str):
        return any(secret.casefold() in value.casefold() for secret in forbidden)
    if isinstance(value, dict):
        return any(
            contains_forbidden(key, forbidden) or contains_forbidden(item, forbidden)
            for key, item in value.items()
        )
    if isinstance(value, (list, tuple)):
        return any(contains_forbidden(item, forbidden) for item in value)
    return False


def usage_cost(input_tokens: int, output_tokens: int) -> Decimal | None:
    """Missing either rate means unknown cost, including for fake-provider runs."""
    rates = [os.environ.get(name, "").strip() for name in (
        "LLM_INPUT_USD_PER_MTOK", "LLM_OUTPUT_USD_PER_MTOK"
    )]
    if not all(rates):
        return None
    input_rate, output_rate = map(Decimal, rates)
    if any(not rate.is_finite() or rate < 0 for rate in (input_rate, output_rate)):
        raise ValueError("invalid eval cost rate")
    return (input_tokens * input_rate + output_tokens * output_rate) / Decimal(1_000_000)


def record_eval(payload: dict, database_url: str) -> dict:
    """Persist one attempt, combining harness assertions with actual step evidence."""
    task_id = UUID(payload["task_id"])
    fixture = str(payload["fixture"])
    version = str(payload["run_id"])
    forbidden = payload.get("forbidden", [])
    if not isinstance(forbidden, list) or any(not isinstance(item, str) or not item for item in forbidden):
        raise ValueError("forbidden must contain nonempty strings")
    if not fixture or not version or not isinstance(payload["passed"], bool):
        raise ValueError("invalid eval input")
    passed = payload["passed"]
    reason = None if passed else str(payload.get("failure_reason") or "fixture_assertion_failed")
    if contains_forbidden(reason, forbidden):
        reason = "fixture_assertion_failed"

    with psycopg.connect(database_url, row_factory=dict_row) as connection:
        task = connection.execute("SELECT id, goal FROM tasks WHERE id = %s", (task_id,)).fetchone()
        steps = connection.execute(
            "SELECT * FROM steps WHERE task_id = %s ORDER BY step, id", (task_id,)
        ).fetchall()
        if not task:
            passed, reason = False, "task_not_found"
        elif not steps:
            passed, reason = False, "no_steps_recorded"
        if contains_forbidden(steps, forbidden) or (task and contains_forbidden(task["goal"], forbidden)):
            passed, reason = False, "raw_profile_value_in_steps"

        models = list(dict.fromkeys(row["model_used"] for row in steps if row["model_used"]))
        models = ["[redacted]" if contains_forbidden(model, forbidden) else model for model in models]
        model_used = ",".join(models) or None
        latency_ms = sum(row["latency_ms"] or 0 for row in steps)
        input_tokens = sum(row["input_tokens"] or 0 for row in steps)
        output_tokens = sum(row["output_tokens"] or 0 for row in steps)
        cost = usage_cost(input_tokens, output_tokens)
        result = connection.execute(
            """INSERT INTO eval_runs
               (task_id, task_name, version, model_used, passed, steps_used,
                latency_ms, input_tokens, output_tokens, cost_usd, failure_reason)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
               RETURNING id, cost_usd""",
            (task_id if task else None, fixture, version, model_used, passed, len(steps),
             latency_ms, input_tokens, output_tokens, cost, reason),
        ).fetchone()
    return {
        "eval_run_id": result["id"], "task_id": str(task_id), "passed": passed,
        "failure_reason": reason, "models": models, "model_used": model_used,
        "steps_used": len(steps), "latency_ms": latency_ms,
        "input_tokens": input_tokens, "output_tokens": output_tokens,
        "cost_usd": float(result["cost_usd"]) if result["cost_usd"] is not None else None,
    }


def main() -> int:
    if os.getenv("EVAL_ENV_FILE"):
        load_dotenv(os.environ["EVAL_ENV_FILE"], override=False)
    load_dotenv(Path(__file__).resolve().parent / ".env", override=False)
    try:
        result = record_eval(json.load(sys.stdin), os.environ["DATABASE_URL"])
    except Exception:
        # Database URLs, SQL details and forbidden values must never reach stdout/stderr.
        print(json.dumps({"passed": False, "failure_reason": "eval_metrics_error"}))
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
