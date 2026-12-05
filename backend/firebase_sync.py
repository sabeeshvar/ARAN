"""Optional Firestore sync for ARAN readings, latest device snapshots, and alerts.

All writes run safely in background tasks and never raise exceptions back to API callers.
If FIREBASE_ENABLED is false or the service account key file is absent, sync is skipped silently.
"""

from __future__ import annotations

import logging
import threading
import time
from datetime import datetime, timezone
from typing import Any

from backend import config

logger = logging.getLogger("aran.firebase")

LATEST_INTERVAL_SEC = 1.0
READINGS_INTERVAL_SEC = 5.0

_init_lock = threading.Lock()
_state_lock = threading.Lock()
_firestore_client: Any = None
_init_attempted = False

_last_latest_push: dict[str, float] = {}
_last_latest_risk: dict[str, str] = {}
_last_reading_push: dict[str, float] = {}
_last_reading_risk: dict[str, str] = {}


def reset_sync_state() -> None:
    """Clear cached client and throttle timers (primarily for unit tests)."""
    global _firestore_client, _init_attempted
    with _init_lock:
        _firestore_client = None
        _init_attempted = False
    with _state_lock:
        _last_latest_push.clear()
        _last_latest_risk.clear()
        _last_reading_push.clear()
        _last_reading_risk.clear()


def _serialize_payload(data: dict[str, Any]) -> dict[str, Any]:
    """Convert datetime values to UTC ISO-8601 strings for Firestore compatibility."""
    serialized: dict[str, Any] = {}
    for key, value in data.items():
        if isinstance(value, datetime):
            dt = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
            serialized[key] = dt.astimezone(timezone.utc).isoformat()
        else:
            serialized[key] = value
    return serialized


def _get_firestore_client() -> Any:
    """Lazily initialize and return the Firestore client, or None when disabled/unavailable."""
    global _firestore_client, _init_attempted
    if not config.FIREBASE_ENABLED:
        return None
    if not config.FIREBASE_KEY_PATH.is_file():
        return None

    if _firestore_client is not None:
        return _firestore_client

    with _init_lock:
        if _firestore_client is not None:
            return _firestore_client
        if _init_attempted:
            return None
        _init_attempted = True
        try:
            import firebase_admin
            from firebase_admin import credentials, firestore

            try:
                app = firebase_admin.get_app()
            except ValueError:
                cred = credentials.Certificate(str(config.FIREBASE_KEY_PATH))
                app = firebase_admin.initialize_app(cred)
            _firestore_client = firestore.client(app=app)
            logger.info("Firebase Firestore sync initialized")
        except Exception:
            logger.exception("Failed to initialize Firebase Admin SDK; continuing without sync")
            _firestore_client = None
    return _firestore_client


def push_latest(reading_data: dict[str, Any]) -> bool:
    """Write the latest reading snapshot to Firestore `latest/{device_id}` (max 1/sec/device)."""
    try:
        client = _get_firestore_client()
        if client is None:
            return False

        device_id = str(reading_data.get("device_id") or "ESP32-01")
        risk_label = str(reading_data.get("risk_label") or "").upper()
        now = time.monotonic()

        with _state_lock:
            last_time = _last_latest_push.get(device_id)
            prev_risk = _last_latest_risk.get(device_id)
            risk_changed = prev_risk is not None and risk_label != prev_risk
            due = (
                last_time is None
                or (now - last_time) >= LATEST_INTERVAL_SEC
                or risk_changed
                or risk_label == "DANGER"
            )
            if not due:
                return False
            _last_latest_push[device_id] = now
            _last_latest_risk[device_id] = risk_label

        payload = _serialize_payload(reading_data)
        client.collection("latest").document(device_id).set(payload)
        return True
    except Exception:
        logger.exception("Failed to push latest snapshot to Firestore")
        return False


def push_reading(reading_data: dict[str, Any]) -> bool:
    """Write a reading to Firestore `readings` every 5s per device, or immediately on risk change/DANGER."""
    try:
        client = _get_firestore_client()
        if client is None:
            return False

        device_id = str(reading_data.get("device_id") or "ESP32-01")
        risk_label = str(reading_data.get("risk_label") or "").upper()
        now = time.monotonic()

        with _state_lock:
            last_time = _last_reading_push.get(device_id)
            prev_risk = _last_reading_risk.get(device_id)
            risk_changed = prev_risk is not None and risk_label != prev_risk
            due = (
                last_time is None
                or (now - last_time) >= READINGS_INTERVAL_SEC
                or risk_changed
                or risk_label == "DANGER"
            )
            if not due:
                return False
            _last_reading_push[device_id] = now
            _last_reading_risk[device_id] = risk_label

        payload = _serialize_payload(reading_data)
        reading_id = reading_data.get("id")
        if reading_id is not None:
            client.collection("readings").document(f"{device_id}_{reading_id}").set(payload)
        else:
            client.collection("readings").add(payload)
        return True
    except Exception:
        logger.exception("Failed to push reading to Firestore")
        return False


def push_alert(alert_data: dict[str, Any]) -> bool:
    """Write or update an alert document in Firestore `alerts`."""
    try:
        client = _get_firestore_client()
        if client is None:
            return False

        payload = _serialize_payload(alert_data)
        alert_id = alert_data.get("id")
        if alert_id is not None:
            client.collection("alerts").document(str(alert_id)).set(payload)
        else:
            client.collection("alerts").add(payload)
        return True
    except Exception:
        logger.exception("Failed to push alert to Firestore")
        return False
