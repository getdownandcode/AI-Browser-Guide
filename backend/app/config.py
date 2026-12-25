"""Runtime settings loaded from environment / backend/.env."""

from dataclasses import dataclass
from pathlib import Path
import os

from dotenv import load_dotenv

BACKEND_DIR = Path(__file__).resolve().parent.parent
ENV_PATH = BACKEND_DIR / ".env"


@dataclass(frozen=True)
class Settings:
    database_url: str
    extension_origin: str
    host: str = "127.0.0.1"
    port: int = 8000
    llm_provider: str = "fake"
    llm_model: str = "fake-default"
    llm_fallbacks: str = ""
    openrouter_api_key: str = ""
    groq_api_key: str = ""
    gemini_api_key: str = ""

    @property
    def allowed_hosts(self) -> frozenset[str]:
        return frozenset({f"127.0.0.1:{self.port}", f"localhost:{self.port}"})


def load_settings() -> Settings:
    load_dotenv(ENV_PATH, override=False)
    database_url = os.getenv("DATABASE_URL", "").strip()
    if not database_url:
        raise RuntimeError("DATABASE_URL is required (set it in backend/.env or environment).")
    extension_origin = os.getenv("EXTENSION_ORIGIN", "").strip()
    if not extension_origin:
        raise RuntimeError("EXTENSION_ORIGIN is required (set it in backend/.env or environment).")
    return Settings(
        database_url=database_url,
        extension_origin=extension_origin,
        host=os.getenv("HOST", "127.0.0.1").strip() or "127.0.0.1",
        port=int(os.getenv("PORT", "8000")),
        llm_provider=os.getenv("LLM_PROVIDER", "fake").strip().lower() or "fake",
        llm_model=os.getenv("LLM_MODEL", "fake-default").strip() or "fake-default",
        llm_fallbacks=os.getenv("LLM_FALLBACKS", "").strip(),
        openrouter_api_key=os.getenv("OPENROUTER_API_KEY", "").strip(),
        groq_api_key=os.getenv("GROQ_API_KEY", "").strip(),
        gemini_api_key=os.getenv("GEMINI_API_KEY", "").strip(),
    )
