"""Optional Supabase (Postgres) mirror for ARAN readings, latest status, and alerts.

All writes run in background tasks, catch errors, and log a short warning only so
local API requests never fail or block if Supabase is disabled or unreachable.
"""

from __future__ import annotations

import logging
import threading
import time
from datetime import datetime, timezone
from typing import Any

from backend import config

logger = logging.getLogger("aran.supabase")

READINGS_INTERVAL_SEC = 5.0

_init_lock = threading.Lock()
_state_lock = threading.Lock()
_supabase_client: Any = None
_init_attempted = False
_last_reading_sync: dict[str, float] = {}


def reset_sync_state() -> None:
    """Clear cached client and throttle timers (primarily for unit tests)."""
    global _supabase_client, _init_attempted
    with _init_lock:
        _supabase_client = None
        _init_attempted = False
    with _state_lock:
        _last_reading_sync.clear()


def _iso_ts(value: Any) -> str:
    if isinstance(value, datetime):
        dt = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat()
    if value is None:
        return datetime.now(timezone.utc).isoformat()
    return str(value)


def _attr(obj: Any, name: str, default: Any = None) -> Any:
    if obj is None:
        return default
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _extract_probs(reading: Any, prediction: Any) -> tuple[float | None, float | None, float | None]:
    if prediction is not None:
        pn = _attr(prediction, "prob_normal")
        pw = _attr(prediction, "prob_watch")
        pd_val = _attr(prediction, "prob_danger")
        if pn is not None or pw is not None or pd_val is not None:
            return pn, pw, pd_val
    probs = _attr(reading, "probabilities")
    if isinstance(probs, dict):
        return probs.get("NORMAL"), probs.get("WATCH"), probs.get("DANGER")
    return (
        _attr(reading, "p_normal"),
        _attr(reading, "p_watch"),
        _attr(reading, "p_danger"),
    )


def _get_supabase_client() -> Any:
    """Lazily initialize and return the Supabase client, or None if disabled/unconfigured."""
    global _supabase_client, _init_attempted
    if not config.SUPABASE_ENABLED:
        return None
    if not config.SUPABASE_URL or not config.SUPABASE_SERVICE_KEY:
        return None

    if _supabase_client is not None:
        return _supabase_client

    with _init_lock:
        if _supabase_client is not None:
            return _supabase_client
        if _init_attempted:
            return None
        _init_attempted = True
        try:
            from supabase import create_client

            _supabase_client = create_client(config.SUPABASE_URL, config.SUPABASE_SERVICE_KEY)
            logger.info("Supabase sync initialized")
        except Exception as exc:
            logger.warning("Supabase init failed: %s", type(exc).__name__)
            _supabase_client = None
    return _supabase_client


def sync_reading(reading: Any, prediction: Any = None) -> bool:
    """Insert a reading into Supabase `readings` at most once every 5 seconds per device."""
    try:
        client = _get_supabase_client()
        if client is None:
            return False

        device_id = str(_attr(reading, "device_id", "ESP32-01"))
        now = time.monotonic()
        with _state_lock:
            last_ts = _last_reading_sync.get(device_id)
            if last_ts is not None and (now - last_ts) < READINGS_INTERVAL_SEC:
                return False

        p_normal, p_watch, p_danger = _extract_probs(reading, prediction)
        risk_label = _attr(prediction, "risk_label") or _attr(reading, "risk_label")
        confidence = _attr(prediction, "confidence")
        if confidence is None:
            confidence = _attr(reading, "confidence")

        # Let Postgres generate `id` so ephemeral SQLite resets cannot collide.
        row = {
            "device_id": device_id,
            "ts": _iso_ts(_attr(reading, "timestamp") or _attr(reading, "ts")),
            "soil": _attr(reading, "soil"),
            "rain": _attr(reading, "rain"),
            "tilt": _attr(reading, "tilt"),
            "turb": _attr(reading, "turb"),
            "rssi": _attr(reading, "rssi"),
            "free_heap": _attr(reading, "free_heap"),
            "uptime_s": _attr(reading, "uptime_s"),
            "risk_label": risk_label,
            "confidence": confidence,
            "p_normal": p_normal,
            "p_watch": p_watch,
            "p_danger": p_danger,
        }
        client.table("readings").insert(row).execute()
        with _state_lock:
            _last_reading_sync[device_id] = time.monotonic()
        return True
    except Exception as exc:
        logger.warning("Supabase sync_reading skipped (%s)", type(exc).__name__)
        return False


def upsert_latest(reading: Any, prediction: Any = None, online: bool = True) -> bool:
    """Upsert the latest device snapshot into Supabase `latest` on every reading."""
    try:
        client = _get_supabase_client()
        if client is None:
            return False

        device_id = str(_attr(reading, "device_id", "ESP32-01"))
        p_normal, p_watch, p_danger = _extract_probs(reading, prediction)
        risk_label = _attr(prediction, "risk_label") or _attr(reading, "risk_label")
        confidence = _attr(prediction, "confidence")
        if confidence is None:
            confidence = _attr(reading, "confidence")

        row = {
            "device_id": device_id,
            "ts": _iso_ts(_attr(reading, "timestamp") or _attr(reading, "ts")),
            "soil": _attr(reading, "soil"),
            "rain": _attr(reading, "rain"),
            "tilt": _attr(reading, "tilt"),
            "turb": _attr(reading, "turb"),
            "rssi": _attr(reading, "rssi"),
            "risk_label": risk_label,
            "confidence": confidence,
            "p_normal": p_normal,
            "p_watch": p_watch,
            "p_danger": p_danger,
            "online": online,
        }
        client.table("latest").upsert(row, on_conflict="device_id").execute()
        return True
    except Exception as exc:
        logger.warning("Supabase upsert_latest skipped (%s)", type(exc).__name__)
        return False


def insert_alert(alert: Any) -> bool:
    """Insert a DANGER alert into Supabase `alerts`."""
    try:
        client = _get_supabase_client()
        if client is None:
            return False

        ack = bool(_attr(alert, "acknowledged", False))
        ack_at = _attr(alert, "acknowledged_at")
        # Let Postgres generate `id` so ephemeral SQLite resets cannot collide.
        row = {
            "ts": _iso_ts(_attr(alert, "timestamp") or _attr(alert, "ts")),
            "device_id": _attr(alert, "device_id"),
            "risk_label": _attr(alert, "risk_label"),
            "message": _attr(alert, "message"),
            "soil": _attr(alert, "soil"),
            "rain": _attr(alert, "rain"),
            "tilt": _attr(alert, "tilt"),
            "turb": _attr(alert, "turb"),
            "acknowledged": ack,
            "acknowledged_at": _iso_ts(ack_at) if ack_at is not None else None,
        }
        client.table("alerts").insert(row).execute()
        return True
    except Exception as exc:
        logger.warning("Supabase insert_alert skipped (%s)", type(exc).__name__)
        return False


def ack_alert(
    alert_or_id: Any, *, device_id: str | None = None, timestamp: Any = None
) -> bool:
    """Acknowledge a Supabase alert row reliably via (device_id, ts), falling back to id."""
    try:
        client = _get_supabase_client()
        if client is None:
            return False

        dev = device_id if device_id is not None else _attr(alert_or_id, "device_id")
        ts_val = (
            timestamp
            if timestamp is not None
            else (_attr(alert_or_id, "timestamp") or _attr(alert_or_id, "ts"))
        )
        update_payload = {
            "acknowledged": True,
            "acknowledged_at": datetime.now(timezone.utc).isoformat(),
        }
        query = client.table("alerts").update(update_payload)
        if dev is not None and ts_val is not None:
            query.eq("device_id", str(dev)).eq("ts", _iso_ts(ts_val)).execute()
        else:
            row_id = alert_or_id if isinstance(alert_or_id, int) else _attr(alert_or_id, "id")
            if row_id is None:
                return False
            query.eq("id", row_id).execute()
        return True
    except Exception as exc:
        logger.warning("Supabase ack_alert skipped (%s)", type(exc).__name__)
        return False
