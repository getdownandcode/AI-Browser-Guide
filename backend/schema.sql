-- AI Browser Guide Postgres schema (v1).
-- Idempotent: safe to re-run via backend/scripts/init_db.py or psql.
-- Privacy: never store raw profile PII in steps.action or steps.value_used
-- (store placeholders like {{profile.email}} only).

CREATE TABLE IF NOT EXISTS tasks (
    id UUID PRIMARY KEY,
    goal TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('guide', 'do')),
    site TEXT,
    status TEXT NOT NULL CHECK (
        status IN (
            'idle', 'running', 'waiting_user', 'paused',
            'done', 'failed', 'stopped'
        )
    ),
    failure_reason TEXT CHECK (
        failure_reason IS NULL OR failure_reason IN (
            'step_limit', 'repeated_failure', 'tab_closed',
            'model_error', 'backend_error', 'agent_gave_up'
        )
    ),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ended_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS steps (
    id SERIAL PRIMARY KEY,
    task_id UUID NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
    step INTEGER NOT NULL CHECK (step >= 1),
    request_id UUID NOT NULL UNIQUE,
    page_url TEXT NOT NULL,
    action JSONB,
    model_used TEXT,
    target_label TEXT,
    value_used TEXT,
    user_reply TEXT,
    success BOOLEAN,
    error TEXT,
    state_changed BOOLEAN,
    latency_ms INTEGER,
    input_tokens INTEGER,
    output_tokens INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_steps_task_step ON steps (task_id, step DESC);

CREATE TABLE IF NOT EXISTS eval_runs (
    id SERIAL PRIMARY KEY,
    task_id UUID REFERENCES tasks (id) ON DELETE SET NULL,
    task_name TEXT NOT NULL,
    version TEXT NOT NULL,
    model_used TEXT,
    passed BOOLEAN NOT NULL,
    steps_used INTEGER NOT NULL CHECK (steps_used >= 0),
    latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
    input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
    output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
    cost_usd NUMERIC(12, 6),
    failure_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
