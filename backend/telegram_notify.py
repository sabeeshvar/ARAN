"""Optional Telegram Bot API notifications for ARAN landslide DANGER and recovery events.

All HTTP requests run in FastAPI BackgroundTasks with a 3-second timeout, catch errors,
and log a short warning only so local ingestion never blocks or fails.
"""

from __future__ import annotations

import logging
import re
import threading
from datetime import datetime, timezone
from typing import Any

import httpx

from backend import config

logger = logging.getLogger("aran.telegram")

REQUEST_TIMEOUT_SEC = 3.0

_state_lock = threading.Lock()
_in_danger_episode: dict[str, bool] = {}


class _RedactTelegramTokenFilter(logging.Filter):
    """Prevent httpx INFO logs from ever printing the Telegram bot token."""

    _BOT_PATH_RE = re.compile(r"/bot[^/\s]+/")

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str) and "/bot" in record.msg:
            record.msg = self._BOT_PATH_RE.sub("/bot***REDACTED***/", record.msg)
        if record.args:
            if isinstance(record.args, tuple):
                record.args = tuple(
                    self._BOT_PATH_RE.sub("/bot***REDACTED***/", str(a))
                    if "/bot" in str(a)
                    else a
                    for a in record.args
                )
        return True


logging.getLogger("httpx").addFilter(_RedactTelegramTokenFilter())


def reset_notify_state() -> None:
    """Clear per-device DANGER episode tracking (primarily for unit tests)."""
    with _state_lock:
        _in_danger_episode.clear()


def _is_configured() -> bool:
    return bool(
        config.TELEGRAM_ENABLED
        and config.TELEGRAM_BOT_TOKEN
        and config.TELEGRAM_CHAT_ID
    )


def _format_local_time(ts_value: Any) -> str:
    if isinstance(ts_value, datetime):
        dt = ts_value if ts_value.tzinfo else ts_value.replace(tzinfo=timezone.utc)
    elif isinstance(ts_value, str):
        try:
            dt = datetime.fromisoformat(ts_value.replace("Z", "+00:00"))
        except ValueError:
            return ts_value
    else:
        dt = datetime.now(timezone.utc)
    return dt.astimezone().strftime("%Y-%m-%d %H:%M:%S %Z").strip()


def send_message(text: str, *, kind: str = "message", device_id: str | None = None) -> bool:
    """Send a Telegram message via Bot API with a 3-second timeout. Never raises."""
    if not _is_configured():
        return False

    url = f"https://api.telegram.org/bot{config.TELEGRAM_BOT_TOKEN}/sendMessage"
    try:
        response = httpx.post(
            url,
            json={"chat_id": config.TELEGRAM_CHAT_ID, "text": text},
            timeout=REQUEST_TIMEOUT_SEC,
        )
        response.raise_for_status()
        if device_id:
            logger.info("Telegram %s sent (device=%s)", kind, device_id)
        else:
            logger.info("Telegram %s sent", kind)
        return True
    except httpx.HTTPStatusError as exc:
        desc = ""
        try:
            desc = str(exc.response.json().get("description", ""))
        except Exception:
            desc = ""
        logger.warning(
            "Telegram send failed (status=%s%s)",
            exc.response.status_code,
            f", desc={desc}" if desc else "",
        )
        return False
    except Exception as exc:
        logger.warning("Telegram send skipped (%s)", type(exc).__name__)
        return False


def notify_danger_alert(reading_data: dict[str, Any], alert_data: dict[str, Any]) -> bool:
    """Send one Telegram DANGER alert when a new throttled alert row is created."""
    device_id = str(reading_data.get("device_id") or alert_data.get("device_id") or "ESP32-01")
    with _state_lock:
        _in_danger_episode[device_id] = True

    conf_pct = round(float(reading_data.get("confidence", 0.0)) * 100, 1)
    local_ts = _format_local_time(reading_data.get("timestamp") or alert_data.get("timestamp"))
    text = (
        f"ARAN LANDSLIDE ALERT: {alert_data.get('risk_label', 'DANGER')}\n"
        f"Device: {device_id}\n"
        f"Soil: {float(reading_data.get('soil', 0.0)):.1f}% | "
        f"Rain: {float(reading_data.get('rain', 0.0)):.1f}%\n"
        f"Tilt: {float(reading_data.get('tilt', 0.0)):.1f} deg | "
        f"Turbidity: {float(reading_data.get('turb', 0.0)):.1f}%\n"
        f"ML Confidence: {conf_pct:.1f}%\n"
        f"Time: {local_ts}\n"
        f"Dashboard: {config.DASHBOARD_URL}"
    )
    return send_message(text, kind="DANGER alert", device_id=device_id)


def notify_recovery_if_needed(reading_data: dict[str, Any]) -> bool:
    """Send one short recovery message when a device returns from DANGER to NORMAL."""
    device_id = str(reading_data.get("device_id") or "ESP32-01")
    with _state_lock:
        was_danger = _in_danger_episode.pop(device_id, False)
    if not was_danger:
        return False

    local_ts = _format_local_time(reading_data.get("timestamp"))
    text = (
        f"ARAN RECOVERY: {device_id} is back to NORMAL.\n"
        f"Time: {local_ts}\n"
        f"Dashboard: {config.DASHBOARD_URL}"
    )
    return send_message(text, kind="recovery back to NORMAL", device_id=device_id)


def send_test_alert() -> bool:
    """Send a manual test message triggered from POST /api/telegram/test."""
    local_ts = _format_local_time(datetime.now(timezone.utc))
    text = (
        "ARAN TEST ALERT\n"
        f"Time: {local_ts}\n"
        f"Dashboard: {config.DASHBOARD_URL}"
    )
    return send_message(text, kind="test alert")
