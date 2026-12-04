"""Application settings loaded from environment variables and an optional .env file."""

import os
from pathlib import Path

from dotenv import load_dotenv

PROJECT_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(PROJECT_ROOT / ".env")


def _origins_from_env() -> list[str]:
    value = os.getenv("CORS_ORIGINS", "http://localhost:8000,http://127.0.0.1:8000")
    return [origin.strip() for origin in value.split(",") if origin.strip()]


DATABASE_URL = os.getenv(
    "DATABASE_URL", f"sqlite:///{(PROJECT_ROOT / 'aran.db').as_posix()}"
)
MODEL_PATH = Path(os.getenv("MODEL_PATH", str(PROJECT_ROOT / "ml" / "model.joblib")))
LOG_LEVEL = os.getenv("LOG_LEVEL", "INFO").upper()
CORS_ORIGINS = _origins_from_env()
