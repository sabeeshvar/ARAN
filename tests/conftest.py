"""Pytest configuration that isolates tests from real .env cloud credentials."""

import os

import pytest

# Force cloud mirrors off and blank cloud credentials BEFORE backend modules import.
os.environ["SUPABASE_ENABLED"] = "false"
os.environ["FIREBASE_ENABLED"] = "false"
os.environ["SUPABASE_URL"] = ""
os.environ["SUPABASE_SERVICE_KEY"] = ""
os.environ["FIREBASE_KEY_PATH"] = ""


@pytest.fixture(autouse=True)
def _isolate_cloud_settings(monkeypatch):
    """Ensure every test starts and ends with real cloud sync disabled and blank."""
    from backend import config as app_config
    from backend import firebase_sync, supabase_sync

    monkeypatch.setattr(app_config, "SUPABASE_ENABLED", False)
    monkeypatch.setattr(app_config, "FIREBASE_ENABLED", False)
    monkeypatch.setattr(app_config, "SUPABASE_URL", "")
    monkeypatch.setattr(app_config, "SUPABASE_SERVICE_KEY", "")
    supabase_sync.reset_sync_state()
    firebase_sync.reset_sync_state()
    yield
    supabase_sync.reset_sync_state()
    firebase_sync.reset_sync_state()
