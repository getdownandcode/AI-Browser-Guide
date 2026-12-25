"""Idempotently initialize the AI Browser Guide Postgres schema."""

from pathlib import Path
import os
import sys

from dotenv import load_dotenv
import psycopg

BACKEND_DIR = Path(__file__).resolve().parent.parent
SCHEMA_PATH = BACKEND_DIR / "schema.sql"
ENV_PATH = BACKEND_DIR / ".env"


def main() -> int:
    # Keep already-exported environment variables (e.g., test DB overrides).
    load_dotenv(ENV_PATH, override=False)
    database_url = os.getenv("DATABASE_URL", "").strip()
    if not database_url:
        print(
            "ERROR: DATABASE_URL is missing. Copy backend/.env.example to backend/.env "
            "or export DATABASE_URL before running init_db.py.",
            file=sys.stderr,
        )
        return 1

    schema_sql = SCHEMA_PATH.read_text(encoding="utf-8")
    with psycopg.connect(database_url, autocommit=False) as conn:
        with conn.cursor() as cur:
            cur.execute(schema_sql)
        conn.commit()

    print(f"Schema initialized successfully from {SCHEMA_PATH.name}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
