"""Thin FastAPI entrypoint for AI Browser Guide (local-only 127.0.0.1:8000)."""

from uuid import UUID

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.config import Settings, load_settings
from app.engine import AgentEngine, ConflictError, ModelOutputError, TaskNotFoundError
from app.llm import FakeLLMProvider, LLMProvider
from app.providers import (
    FallbackLLMRouter,
    OpenRouterProvider,
    RateLimitExhaustedError,
    parse_fallback_chain,
)
from app.models import (
    CreateTaskRequest,
    CreateTaskResponse,
    EndTaskRequest,
    EndTaskResponse,
    StepRequest,
    StepResponse,
)


def _check_uuid4(task_id: UUID) -> UUID:
    if task_id.version != 4:
        raise HTTPException(status_code=422, detail="task_id must be a UUIDv4")
    return task_id


def create_app(
    settings: Settings | None = None,
    llm_provider: LLMProvider | None = None,
) -> FastAPI:
    resolved_settings = settings or load_settings()
    if llm_provider is not None:
        provider = llm_provider
    elif resolved_settings.llm_provider == "fake":
        provider = FakeLLMProvider()
    elif resolved_settings.llm_provider == "openrouter":
        def _build_provider(name: str, model: str) -> LLMProvider | None:
            if name == "openrouter" and resolved_settings.openrouter_api_key:
                return OpenRouterProvider(resolved_settings.openrouter_api_key, model)
            # Groq and Gemini adapters land in Ticket 11; skip until then.
            return None

        provider = FallbackLLMRouter(
            primary=("openrouter", resolved_settings.llm_model),
            fallbacks=parse_fallback_chain(resolved_settings.llm_fallbacks),
            provider_factory=_build_provider,
        )
    else:
        raise RuntimeError(
            f"LLM_PROVIDER={resolved_settings.llm_provider!r} is not implemented yet "
            "(Ticket 10 supports 'openrouter' and 'fake'; Groq/Gemini land in Ticket 11)."
        )

    engine = AgentEngine(resolved_settings.database_url, provider)
    app = FastAPI(title="AI Browser Guide Backend", version="0.1.0")

    # Inner middleware: CORS strictly limited to EXTENSION_ORIGIN.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[resolved_settings.extension_origin],
        allow_methods=["POST", "OPTIONS"],
        allow_headers=["Content-Type"],
        allow_credentials=False,
    )

    # Outer middleware: DNS-rebinding Host check + required exact Origin check.
    @app.middleware("http")
    async def enforce_host_and_origin(request: Request, call_next):
        host = request.headers.get("host", "").strip().lower()
        if host not in resolved_settings.allowed_hosts:
            return JSONResponse(status_code=403, content={"detail": "Forbidden host"})
        origin = request.headers.get("origin")
        if origin != resolved_settings.extension_origin:
            return JSONResponse(status_code=403, content={"detail": "Forbidden origin"})
        return await call_next(request)

    @app.post("/tasks", response_model=CreateTaskResponse)
    def create_task(payload: CreateTaskRequest) -> CreateTaskResponse:
        task_id = engine.create_task(payload)
        return CreateTaskResponse(task_id=task_id)

    @app.post("/tasks/{task_id}/step", response_model=StepResponse)
    def step(task_id: UUID, payload: StepRequest) -> StepResponse:
        _check_uuid4(task_id)
        try:
            return engine.step(task_id, payload)
        except TaskNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ModelOutputError as exc:
            return JSONResponse(
                status_code=422,
                content={"detail": str(exc), "failure_reason": "model_error"},
            )
        except RateLimitExhaustedError as exc:
            headers = (
                {"Retry-After": str(exc.retry_after_seconds)}
                if exc.retry_after_seconds is not None
                else None
            )
            return JSONResponse(
                status_code=429,
                headers=headers,
                content={
                    "detail": str(exc),
                    "pause_reason": "rate_limited",
                    "retry_after_seconds": exc.retry_after_seconds,
                },
            )

    @app.post("/tasks/{task_id}/end", response_model=EndTaskResponse)
    def end_task(task_id: UUID, payload: EndTaskRequest) -> EndTaskResponse:
        _check_uuid4(task_id)
        try:
            engine.end_task(task_id, payload)
        except TaskNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        return EndTaskResponse(ok=True)

    return app


if __name__ == "__main__":
    import uvicorn

    cfg = load_settings()
    uvicorn.run(create_app(cfg), host=cfg.host, port=cfg.port)
