"""Application settings loaded from environment variables and an optional .env file."""

import os
from pathlib import Path

from dotenv import load_dotenv

PROJECT_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(PROJECT_ROOT / ".env")


def _origins_from_env() -> list[str]:
    value = os.getenv("CORS_ORIGINS", "http://localhost:8000,http://127.0.0.1:8000")
    return [origin.strip() for origin in value.split(",") if origin.strip()]


def _bool_from_env(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _path_from_env(name: str, default_rel: str) -> Path:
    raw = os.getenv(name, default_rel).strip()
    path = Path(raw)
    return path if path.is_absolute() else PROJECT_ROOT / path


DATABASE_URL = os.getenv(
    "DATABASE_URL", f"sqlite:///{(PROJECT_ROOT / 'aran.db').as_posix()}"
)
MODEL_PATH = Path(os.getenv("MODEL_PATH", str(PROJECT_ROOT / "ml" / "model.joblib")))
LOG_LEVEL = os.getenv("LOG_LEVEL", "INFO").upper()
ENVIRONMENT = os.getenv("ENVIRONMENT", "development").strip().lower()
CORS_ORIGINS = _origins_from_env()
DASHBOARD_URL = (
    os.getenv("DASHBOARD_URL", "").strip()
    or os.getenv("RENDER_EXTERNAL_URL", "").strip()
    or "http://127.0.0.1:8000"
)
API_KEY = os.getenv("API_KEY", "").strip()
REQUIRE_API_KEY = _bool_from_env(
    "REQUIRE_API_KEY", default=(ENVIRONMENT == "production")
)


def validate_startup_config() -> None:
    """Fail fast at startup when production mode is enabled without an API_KEY."""
    if (ENVIRONMENT == "production" or REQUIRE_API_KEY) and not API_KEY:
        raise RuntimeError(
            "API_KEY must be set when ENVIRONMENT=production or REQUIRE_API_KEY=true."
        )

# Supabase (default cloud mirror)
SUPABASE_ENABLED = _bool_from_env("SUPABASE_ENABLED", default=False)
SUPABASE_URL = os.getenv("SUPABASE_URL", "").strip()
SUPABASE_SERVICE_KEY = os.getenv("SUPABASE_SERVICE_KEY", "").strip()

# Telegram alerts
TELEGRAM_ENABLED = _bool_from_env("TELEGRAM_ENABLED", default=False)
TELEGRAM_BOT_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
TELEGRAM_CHAT_ID = os.getenv("TELEGRAM_CHAT_ID", "").strip()

# Firebase (optional legacy cloud mirror, disabled by default)
FIREBASE_ENABLED = _bool_from_env("FIREBASE_ENABLED", default=False)
FIREBASE_KEY_PATH = _path_from_env("FIREBASE_KEY_PATH", "secrets/firebase-key.json")
