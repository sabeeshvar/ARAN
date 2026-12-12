"""Pytest configuration that isolates tests from real .env cloud and Telegram credentials."""

import os

import pytest

# Force cloud mirrors and Telegram off and blank credentials BEFORE backend modules import.
os.environ["ENVIRONMENT"] = "development"
os.environ["REQUIRE_API_KEY"] = "false"
os.environ["SUPABASE_ENABLED"] = "false"
os.environ["FIREBASE_ENABLED"] = "false"
os.environ["TELEGRAM_ENABLED"] = "false"
os.environ["SUPABASE_URL"] = ""
os.environ["SUPABASE_SERVICE_KEY"] = ""
os.environ["FIREBASE_KEY_PATH"] = ""
os.environ["TELEGRAM_BOT_TOKEN"] = ""
os.environ["TELEGRAM_CHAT_ID"] = ""
os.environ["API_KEY"] = ""


@pytest.fixture(autouse=True)
def _isolate_cloud_settings(monkeypatch):
    """Ensure every test starts and ends with real cloud/Telegram sync disabled and blank."""
    from backend import config as app_config
    from backend import firebase_sync, supabase_sync, telegram_notify

    monkeypatch.setattr(app_config, "ENVIRONMENT", "development")
    monkeypatch.setattr(app_config, "REQUIRE_API_KEY", False)
    monkeypatch.setattr(app_config, "SUPABASE_ENABLED", False)
    monkeypatch.setattr(app_config, "FIREBASE_ENABLED", False)
    monkeypatch.setattr(app_config, "TELEGRAM_ENABLED", False)
    monkeypatch.setattr(app_config, "SUPABASE_URL", "")
    monkeypatch.setattr(app_config, "SUPABASE_SERVICE_KEY", "")
    monkeypatch.setattr(app_config, "TELEGRAM_BOT_TOKEN", "")
    monkeypatch.setattr(app_config, "TELEGRAM_CHAT_ID", "")
    monkeypatch.setattr(app_config, "API_KEY", "")
    supabase_sync.reset_sync_state()
    firebase_sync.reset_sync_state()
    telegram_notify.reset_notify_state()
    yield
    supabase_sync.reset_sync_state()
    firebase_sync.reset_sync_state()
    telegram_notify.reset_notify_state()
