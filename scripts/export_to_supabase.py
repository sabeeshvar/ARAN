"""One-time / idempotent export of existing local SQLite readings and alerts to Supabase."""

from __future__ import annotations

import sys
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from sqlalchemy import select
from sqlalchemy.orm import joinedload

from backend import config, supabase_sync
from backend.database import SessionLocal
from backend.models import Alert, Reading

BATCH_SIZE = 200


def _chunks(items: list[dict], size: int):
    for start in range(0, len(items), size):
        yield items[start : start + size]


def export_all() -> dict[str, int]:
    """Export all local SQLite readings, latest per-device snapshots, and alerts to Supabase."""
    if not config.SUPABASE_ENABLED or not config.SUPABASE_URL or not config.SUPABASE_SERVICE_KEY:
        raise RuntimeError(
            "Supabase is disabled or missing SUPABASE_URL / SUPABASE_SERVICE_KEY in .env."
        )

    client = supabase_sync._get_supabase_client()
    if client is None:
        raise RuntimeError("Could not initialize Supabase client.")

    db = SessionLocal()
    try:
        readings = db.scalars(
            select(Reading)
            .options(joinedload(Reading.prediction))
            .order_by(Reading.id.asc())
        ).unique().all()
        alerts = db.scalars(select(Alert).order_by(Alert.id.asc())).all()

        reading_rows: list[dict] = []
        latest_by_device: dict[str, dict] = {}
        for r in readings:
            pred = r.prediction
            ts_iso = supabase_sync._iso_ts(r.timestamp)
            risk_label = pred.risk_label if pred else "NORMAL"
            confidence = pred.confidence if pred else 0.0
            p_normal = pred.prob_normal if pred else None
            p_watch = pred.prob_watch if pred else None
            p_danger = pred.prob_danger if pred else None

            reading_rows.append(
                {
                    "id": r.id,
                    "device_id": r.device_id,
                    "ts": ts_iso,
                    "soil": r.soil,
                    "rain": r.rain,
                    "tilt": r.tilt,
                    "turb": r.turb,
                    "rssi": r.rssi,
                    "free_heap": r.free_heap,
                    "uptime_s": r.uptime_s,
                    "risk_label": risk_label,
                    "confidence": confidence,
                    "p_normal": p_normal,
                    "p_watch": p_watch,
                    "p_danger": p_danger,
                }
            )
            latest_by_device[r.device_id] = {
                "device_id": r.device_id,
                "ts": ts_iso,
                "soil": r.soil,
                "rain": r.rain,
                "tilt": r.tilt,
                "turb": r.turb,
                "rssi": r.rssi,
                "risk_label": risk_label,
                "confidence": confidence,
                "p_normal": p_normal,
                "p_watch": p_watch,
                "p_danger": p_danger,
                "online": False,
            }

        alert_rows = [
            {
                "id": a.id,
                "ts": supabase_sync._iso_ts(a.timestamp),
                "device_id": a.device_id,
                "risk_label": a.risk_label,
                "message": a.message,
                "soil": a.soil,
                "rain": a.rain,
                "tilt": a.tilt,
                "turb": a.turb,
                "acknowledged": bool(a.acknowledged),
                "acknowledged_at": None,
            }
            for a in alerts
        ]
    finally:
        db.close()

    for batch in _chunks(reading_rows, BATCH_SIZE):
        client.table("readings").upsert(batch, on_conflict="id").execute()

    if latest_by_device:
        client.table("latest").upsert(
            list(latest_by_device.values()), on_conflict="device_id"
        ).execute()

    for batch in _chunks(alert_rows, BATCH_SIZE):
        client.table("alerts").upsert(batch, on_conflict="id").execute()

    return {
        "readings": len(reading_rows),
        "latest": len(latest_by_device),
        "alerts": len(alert_rows),
    }


if __name__ == "__main__":
    summary = export_all()
    print(
        f"Exported to Supabase: readings={summary['readings']}, "
        f"latest={summary['latest']}, alerts={summary['alerts']}"
    )
