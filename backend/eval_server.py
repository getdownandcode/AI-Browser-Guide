"""Local fixture runner. Never imported by the production API."""
import json
import os
from pathlib import Path
from urllib.parse import urlsplit

import uvicorn
from dotenv import load_dotenv

from app.config import load_settings
from app.llm import FakeLLMProvider
from app.main import create_app
from app.models import Action
from app.prompt import build_prompt
from app.providers import build_provider_router
from eval_metrics import contains_forbidden

PROFILE = json.loads((Path(__file__).parent.parent / "evals/profile.json").read_text())
# Each step resolves a live label. No fixture IDs or selectors reach the actuator.
PLANS = {
    1: [("Full name", "Alex Example"), ("Email", "alex@example.test"),
        ("Message", "Hello from the local eval"), ("Submit contact",)],
    2: [("Full name", "{{profile.full_name}}"), ("Email", "{{profile.email}}"), ("Phone", "{{profile.phone}}")],
    3: [("Contact method: Email",), ("Interests: News",), ("Interests: Events",), ("Save choices",)],
    4: [("Destination", "Mysuru", "select"), ("Save destination",)],
    5: [("Destination",), ("Mysuru",), ("Save destination",)],
    6: [("Full name", "Alex Example"), ("Next",), ("City", "Mysuru"), ("Next",), ("Finish wizard",)],
    7: [("Check username",), ("Username", "alex-demo"), ("Check username",)],
    8: [("From", "Pune"), ("To", "Mumbai"), ("Travel date", "2027-01-15"), ("Search buses",), ("Book now",)],
    9: [("Close dialog",), ("Continue route",)],
    10: [("Password", "synthetic")],
}


def scripted_action(fixture, page, index):
    plan = PLANS[fixture]
    if index >= len(plan):
        return Action(snapshot_id=page.snapshot_id, action="done", message="Finished")
    if fixture == 7 and index == 1 and not page.alerts:
        raise ValueError("Expected a validation alert")
    label, *args = plan[index]
    target = next((el for el in page.elements if el.label == label), None)
    if not target:
        raise ValueError(f"Missing fixture control {label}")
    kind = args[1] if len(args) > 1 else "type" if args else "click"
    return Action(snapshot_id=page.snapshot_id, action=kind, element_id=target.id,
                  value=args[0] if args else None, clear_first=True)


class EvalProvider:
    def __init__(self, provider):
        self.provider = provider
        self.remaining = 210

    def decide(self, **request):
        page = request["page"]
        url = urlsplit(page.url)
        if url.scheme != "http" or url.netloc != "localhost:5173":
            raise ValueError("Only local fixtures can be evaluated")
        fixture = int(url.path.removesuffix(".html").lstrip("/"))
        if fixture not in PLANS:
            raise ValueError("Unknown fixture")
        # Inspect the exact in-memory prompt before any provider sees it.
        if fixture == 2 and contains_forbidden(build_prompt(**request), list(PROFILE.values())):
            raise ValueError("Raw profile value in eval prompt")
        if self.provider:
            if self.remaining <= 0:
                raise RuntimeError("Live eval budget exhausted")
            self.remaining -= 1
            try:
                return self.provider.decide(**request)
            except Exception as exc:
                # Avoid logging SDK payloads or credential-bearing URLs.
                from app.providers import RateLimitExhaustedError
                if isinstance(exc, RateLimitExhaustedError):
                    raise
                raise RuntimeError(f"Live provider failed ({type(exc).__name__})") from None
        action = scripted_action(fixture, page, len(request["history"]))
        return FakeLLMProvider([action]).decide(**request)


if __name__ == "__main__":
    if os.getenv("EVAL_ENV_FILE"):
        load_dotenv(os.environ["EVAL_ENV_FILE"], override=False)
    settings = load_settings()
    live = os.getenv("EVAL_LIVE") == "1"
    if live and settings.llm_provider == "fake":
        raise RuntimeError("Live evaluation requires a configured provider")
    provider = build_provider_router(settings) if live else None
    uvicorn.run(create_app(settings, EvalProvider(provider)), host="127.0.0.1", port=8000, log_level="warning")
