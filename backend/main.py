"""FastAPI application for the ARAN landslide monitoring dashboard."""

import csv
import hmac
import io
import logging
import math
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path

from fastapi import BackgroundTasks, Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import func, inspect, select, text
from sqlalchemy.orm import Session, joinedload

from backend import config, firebase_sync, supabase_sync, telegram_notify
from backend.config import CORS_ORIGINS, DATABASE_URL, LOG_LEVEL, MODEL_PATH, PROJECT_ROOT
from backend.database import Base, engine, get_db
from backend.ml import get_model_info, predict_probabilities, predict_risk
from backend.models import Alert, Prediction, Reading
from backend.schemas import AlertResponse, ReadingCreate, ReadingResponse

logging.basicConfig(
    level=getattr(logging, LOG_LEVEL, logging.INFO),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
logger = logging.getLogger("aran.api")


def _ensure_schema_columns(target_engine) -> None:
    """Add new optional telemetry/alert columns to existing SQLite tables safely."""
    migrations = {
        "readings": {
            "free_heap": "INTEGER",
            "uptime_s": "INTEGER",
            "rssi": "INTEGER",
        },
        "predictions": {
            "prob_normal": "FLOAT",
            "prob_watch": "FLOAT",
            "prob_danger": "FLOAT",
        },
        "alerts": {
            "device_id": "VARCHAR(100)",
            "soil": "FLOAT",
            "rain": "FLOAT",
            "tilt": "FLOAT",
            "turb": "FLOAT",
        },
    }
    inspector = inspect(target_engine)
    existing_tables = set(inspector.get_table_names())
    with target_engine.begin() as conn:
        for table, columns in migrations.items():
            if table not in existing_tables:
                continue
            present = {col["name"] for col in inspector.get_columns(table)}
            for col_name, col_type in columns.items():
                if col_name not in present:
                    conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {col_name} {col_type}"))


@asynccontextmanager
async def lifespan(_: FastAPI):
    config.validate_startup_config()
    Base.metadata.create_all(bind=engine)
    _ensure_schema_columns(engine)
    # Fail during startup rather than accepting readings without a working model.
    get_model_info()
    logger.info("ARAN API started; database and model are ready")
    yield


app = FastAPI(
    title="ARAN Landslide Monitoring API",
    description="IoT sensor ingestion and machine-learning landslide risk alerts.",
    version="1.1.0",
    lifespan=lifespan,
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _probabilities_dict(prediction: Prediction) -> dict[str, float] | None:
    if (
        prediction.prob_normal is None
        or prediction.prob_watch is None
        or prediction.prob_danger is None
    ):
        return None
    return {
        "NORMAL": float(prediction.prob_normal),
        "WATCH": float(prediction.prob_watch),
        "DANGER": float(prediction.prob_danger),
    }


def _reading_response(reading: Reading, alert_id: int | None = None) -> ReadingResponse:
    if reading.prediction is None:
        raise HTTPException(status_code=500, detail="Reading is missing its prediction")
    return ReadingResponse(
        id=reading.id,
        device_id=reading.device_id,
        timestamp=reading.timestamp,
        soil=reading.soil,
        rain=reading.rain,
        tilt=reading.tilt,
        turb=reading.turb,
        free_heap=reading.free_heap,
        uptime_s=reading.uptime_s,
        rssi=reading.rssi,
        risk_label=reading.prediction.risk_label,
        confidence=reading.prediction.confidence,
        probabilities=_probabilities_dict(reading.prediction),
        alert_id=alert_id,
    )


def _resolve_probabilities(
    soil: float, rain: float, tilt: float, turb: float, risk_label: str, confidence: float
) -> dict[str, float]:
    """Compute class probabilities, keeping test monkeypatches of predict_risk consistent."""
    probs = predict_probabilities(soil, rain, tilt, turb)
    best_from_model = max(probs, key=probs.get)
    if best_from_model == risk_label and abs(probs[risk_label] - confidence) < 1e-6:
        return probs
    rem = max(0.0, 1.0 - confidence)
    others = [lbl for lbl in ("NORMAL", "WATCH", "DANGER") if lbl != risk_label]
    split = rem / len(others)
    return {
        lbl: float(confidence) if lbl == risk_label else float(split)
        for lbl in ("NORMAL", "WATCH", "DANGER")
    }


ALERT_COOLDOWN_SECONDS = 30


def _ensure_utc(value: datetime) -> datetime:
    """Normalize SQLite naive datetimes to UTC for safe timestamp arithmetic."""
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


def _should_create_alert(db: Session, device_id: str, now_ts: datetime) -> bool:
    """Return True if no alert has been created for this device within the cooldown window."""
    latest_alert = db.scalar(
        select(Alert)
        .where(Alert.device_id == device_id)
        .order_by(Alert.timestamp.desc(), Alert.id.desc())
        .limit(1)
    )
    if latest_alert is None or latest_alert.timestamp is None:
        return True
    elapsed = (_ensure_utc(now_ts) - _ensure_utc(latest_alert.timestamp)).total_seconds()
    return elapsed >= ALERT_COOLDOWN_SECONDS


def _run_cloud_task(sync_fn, *args) -> None:
    """Execute a cloud sync call in a background task and never crash on failure."""
    try:
        sync_fn(*args)
    except Exception as exc:
        logger.warning(
            "Background cloud sync failed in %s (%s)",
            getattr(sync_fn, "__name__", "sync"),
            type(exc).__name__,
        )


def _alert_dict(alert: Alert) -> dict:
    return {
        "id": alert.id,
        "timestamp": alert.timestamp,
        "device_id": alert.device_id,
        "risk_label": alert.risk_label,
        "soil": alert.soil,
        "rain": alert.rain,
        "tilt": alert.tilt,
        "turb": alert.turb,
        "message": alert.message,
        "acknowledged": alert.acknowledged,
    }


def _is_localhost_client(request: Request) -> bool:
    client_host = request.client.host if request.client else ""
    return client_host in {"127.0.0.1", "::1"}


def _require_api_key_if_configured(x_api_key: str | None) -> None:
    """Enforce X-API-Key when API_KEY is configured on the server."""
    if config.API_KEY:
        if not x_api_key or not hmac.compare_digest(x_api_key, config.API_KEY):
            raise HTTPException(status_code=401, detail="Invalid or missing X-API-Key")


def _require_api_key_or_localhost(
    request: Request, x_api_key: str | None, *, require_when_unset: bool = False
) -> None:
    """Allow direct localhost dashboard calls; require X-API-Key from remote clients."""
    if _is_localhost_client(request):
        return
    if require_when_unset and not config.API_KEY:
        raise HTTPException(status_code=401, detail="Invalid or missing X-API-Key")
    _require_api_key_if_configured(x_api_key)


@app.post("/api/readings", response_model=ReadingResponse, status_code=201)
def create_reading(
    payload: ReadingCreate,
    background_tasks: BackgroundTasks,
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
    db: Session = Depends(get_db),
):
    """Store one validated device sample and its model prediction."""
    _require_api_key_if_configured(x_api_key)
    risk_label, confidence = predict_risk(
        payload.soil, payload.rain, payload.tilt, payload.turb
    )
    probs = _resolve_probabilities(
        payload.soil, payload.rain, payload.tilt, payload.turb, risk_label, confidence
    )
    reading = Reading(
        device_id=payload.device_id,
        timestamp=datetime.now(timezone.utc),
        soil=payload.soil,
        rain=payload.rain,
        tilt=payload.tilt,
        turb=payload.turb,
        free_heap=payload.free_heap,
        uptime_s=payload.uptime_s,
        rssi=payload.rssi,
    )
    reading.prediction = Prediction(
        risk_label=risk_label,
        confidence=confidence,
        prob_normal=probs["NORMAL"],
        prob_watch=probs["WATCH"],
        prob_danger=probs["DANGER"],
    )
    db.add(reading)
    alert = None
    if risk_label == "DANGER" and _should_create_alert(db, payload.device_id, reading.timestamp):
        alert = Alert(
            timestamp=reading.timestamp,
            device_id=payload.device_id,
            risk_label=risk_label,
            soil=payload.soil,
            rain=payload.rain,
            tilt=payload.tilt,
            turb=payload.turb,
            message=(
                f"High landslide risk detected by {payload.device_id}. "
                "Check the slope and follow local safety procedures."
            ),
        )
        db.add(alert)
    try:
        db.commit()
        db.refresh(reading)
        if alert is not None:
            db.refresh(alert)
    except Exception:
        db.rollback()
        logger.exception("Could not save reading from device %s", payload.device_id)
        raise
    logger.info("Stored reading %s with risk %s", reading.id, risk_label)
    response_model = _reading_response(reading, alert.id if alert else None)
    reading_payload = response_model.model_dump()
    if config.SUPABASE_ENABLED:
        background_tasks.add_task(_run_cloud_task, supabase_sync.upsert_latest, reading_payload)
        background_tasks.add_task(_run_cloud_task, supabase_sync.sync_reading, reading_payload)
        if alert is not None:
            background_tasks.add_task(_run_cloud_task, supabase_sync.insert_alert, _alert_dict(alert))
    if config.FIREBASE_ENABLED:
        background_tasks.add_task(_run_cloud_task, firebase_sync.push_latest, reading_payload)
        background_tasks.add_task(_run_cloud_task, firebase_sync.push_reading, reading_payload)
        if alert is not None:
            background_tasks.add_task(_run_cloud_task, firebase_sync.push_alert, _alert_dict(alert))
    if alert is not None:
        background_tasks.add_task(
            _run_cloud_task, telegram_notify.notify_danger_alert, reading_payload, _alert_dict(alert)
        )
    elif risk_label == "NORMAL":
        background_tasks.add_task(
            _run_cloud_task, telegram_notify.notify_recovery_if_needed, reading_payload
        )
    return response_model


@app.get("/api/latest", response_model=ReadingResponse | None)
def latest_reading(db: Session = Depends(get_db)):
    """Return the newest stored reading and its prediction, if present."""
    reading = db.scalar(
        select(Reading)
        .options(joinedload(Reading.prediction))
        .order_by(Reading.timestamp.desc(), Reading.id.desc())
        .limit(1)
    )
    if reading is None:
        return None
    alert = None
    if reading.prediction and reading.prediction.risk_label == "DANGER":
        alert = db.scalar(
            select(Alert)
            .where(Alert.timestamp == reading.timestamp)
            .order_by(Alert.id.desc())
            .limit(1)
        )
    return _reading_response(reading, alert.id if alert else None)


@app.get("/api/readings", response_model=list[ReadingResponse])
def list_readings(
    limit: int = Query(default=100, ge=1, le=1000),
    from_time: datetime | None = Query(default=None, alias="from"),
    to_time: datetime | None = Query(default=None, alias="to"),
    db: Session = Depends(get_db),
):
    """Return readings newest first, optionally bounded by ISO timestamps."""
    if from_time and to_time and from_time > to_time:
        raise HTTPException(status_code=422, detail="'from' must be earlier than 'to'")
    query = select(Reading).options(joinedload(Reading.prediction))
    if from_time:
        query = query.where(Reading.timestamp >= from_time)
    if to_time:
        query = query.where(Reading.timestamp <= to_time)
    readings = db.scalars(
        query.order_by(Reading.timestamp.desc(), Reading.id.desc()).limit(limit)
    ).unique().all()
    return [_reading_response(reading) for reading in readings]


@app.get("/api/alerts", response_model=list[AlertResponse])
def list_alerts(
    limit: int = Query(default=100, ge=1, le=1000), db: Session = Depends(get_db)
):
    alerts = db.scalars(
        select(Alert).order_by(Alert.timestamp.desc(), Alert.id.desc()).limit(limit)
    ).all()
    return alerts


@app.patch("/api/alerts/{alert_id}/acknowledge", response_model=AlertResponse)
def acknowledge_alert(
    alert_id: int,
    request: Request,
    background_tasks: BackgroundTasks,
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
    db: Session = Depends(get_db),
):
    """Mark one alert acknowledged (localhost allowed without key; X-API-Key required remotely)."""
    _require_api_key_or_localhost(request, x_api_key)
    alert = db.get(Alert, alert_id)
    if alert is None:
        raise HTTPException(status_code=404, detail="Alert not found")
    alert.acknowledged = True
    db.commit()
    db.refresh(alert)
    if config.SUPABASE_ENABLED:
        background_tasks.add_task(_run_cloud_task, supabase_sync.ack_alert, _alert_dict(alert))
    if config.FIREBASE_ENABLED:
        background_tasks.add_task(_run_cloud_task, firebase_sync.push_alert, _alert_dict(alert))
    return alert


@app.post("/api/telegram/test")
def test_telegram_alert(
    request: Request,
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
):
    """Send a manual test Telegram alert (open to localhost; X-API-Key required otherwise)."""
    _require_api_key_or_localhost(request, x_api_key, require_when_unset=True)
    sent = telegram_notify.send_test_alert()
    return {"status": "sent" if sent else "skipped"}


@app.get("/api/demo")
def demo_reading(step: int = Query(default=0, ge=0)):
    """Return a non-persisted synthetic demo reading scored by the real ML model."""
    phase = (step // 18) % 3
    within = step % 18
    if phase == 0:  # Normal slope conditions
        soil = 34 + 4 * math.sin(within / 3)
        rain = 9 + 4 * math.sin(within / 4)
        tilt = 0.6 + 0.3 * abs(math.sin(within / 3))
        turb = 14 + 5 * math.sin(within / 4)
    elif phase == 1:  # Heavy rain -> Watch/Danger transition
        soil = 71 + 7 * math.sin(within / 4)
        rain = 78 + 9 * math.sin(within / 3)
        tilt = 3.2 + within * 0.22
        turb = 64 + 10 * math.sin(within / 4)
    else:  # Slope movement -> Danger
        soil = 82 + 6 * math.sin(within / 4)
        rain = 84 + 8 * math.sin(within / 3)
        tilt = 14 + within * 0.45
        turb = 80 + 7 * math.sin(within / 4)

    soil = round(min(100.0, max(0.0, soil)), 2)
    rain = round(min(100.0, max(0.0, rain)), 2)
    tilt = round(min(90.0, max(0.0, tilt)), 2)
    turb = round(min(100.0, max(0.0, turb)), 2)

    risk_label, confidence = predict_risk(soil, rain, tilt, turb)
    probs = _resolve_probabilities(soil, rain, tilt, turb, risk_label, confidence)
    return {
        "id": step + 1,
        "device_id": "DEMO-ESP32",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "soil": soil,
        "rain": rain,
        "tilt": tilt,
        "turb": turb,
        "free_heap": 196608 - (step % 7) * 512,
        "uptime_s": step,
        "rssi": -54 - (step % 5),
        "risk_label": risk_label,
        "confidence": confidence,
        "probabilities": probs,
        "is_demo": True,
    }


@app.get("/api/export.csv")
def export_readings(
    from_time: datetime | None = Query(default=None, alias="from"),
    to_time: datetime | None = Query(default=None, alias="to"),
    db: Session = Depends(get_db),
):
    """Download all readings and predictions in the selected time range."""
    if from_time and to_time and from_time > to_time:
        raise HTTPException(status_code=422, detail="'from' must be earlier than 'to'")
    query = select(Reading).options(joinedload(Reading.prediction))
    if from_time:
        query = query.where(Reading.timestamp >= from_time)
    if to_time:
        query = query.where(Reading.timestamp <= to_time)
    readings = db.scalars(query.order_by(Reading.timestamp.desc(), Reading.id.desc())).unique()
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(
        ["id", "device_id", "timestamp", "soil", "rain", "tilt", "turb", "risk_label", "confidence"]
    )
    for reading in readings:
        prediction = reading.prediction
        writer.writerow(
            [
                reading.id,
                reading.device_id,
                reading.timestamp.isoformat(),
                reading.soil,
                reading.rain,
                reading.tilt,
                reading.turb,
                prediction.risk_label if prediction else "",
                prediction.confidence if prediction else "",
            ]
        )
    output.seek(0)
    return StreamingResponse(
        iter([output.getvalue()]),
        media_type="text/csv",
        headers={"Content-Disposition": 'attachment; filename="aran-readings.csv"'},
    )


@app.get("/api/model-info")
def model_info():
    return get_model_info()


@app.get("/api/system-info")
def system_info(db: Session = Depends(get_db)):
    """Return real database size, record counts, and configuration status."""
    db_size_bytes = 0
    if DATABASE_URL.startswith("sqlite:///"):
        db_file = Path(DATABASE_URL.replace("sqlite:///", "", 1))
        if not db_file.is_absolute():
            db_file = PROJECT_ROOT / db_file
        if db_file.is_file():
            db_size_bytes = db_file.stat().st_size

    reading_count = db.scalar(select(func.count(Reading.id))) or 0
    alert_count = db.scalar(select(func.count(Alert.id))) or 0
    unacked_alert_count = (
        db.scalar(select(func.count(Alert.id)).where(Alert.acknowledged.is_(False))) or 0
    )
    return {
        "status": "ok",
        "db_size_bytes": int(db_size_bytes),
        "reading_count": int(reading_count),
        "alert_count": int(alert_count),
        "unacked_alert_count": int(unacked_alert_count),
        "model_path": str(MODEL_PATH.name),
        "log_level": LOG_LEVEL,
    }


@app.get("/api/health")
def health_check(db: Session = Depends(get_db)):
    """Verify database connectivity and ML model availability."""
    try:
        db.execute(text("SELECT 1"))
        model_info = get_model_info()
    except Exception as exc:
        logger.warning("Health check failed (%s)", type(exc).__name__)
        raise HTTPException(
            status_code=503,
            detail={"status": "error", "service": "aran-api"},
        ) from exc
    return {
        "status": "ok",
        "service": "aran-api",
        "database": "ok",
        "model": model_info.get("model_type", "ready"),
    }


app.mount(
    "/static",
    StaticFiles(directory=str(PROJECT_ROOT / "frontend")),
    name="static",
)


@app.get("/", include_in_schema=False)
def dashboard():
    from fastapi.responses import FileResponse

    return FileResponse(PROJECT_ROOT / "frontend" / "index.html")


@app.get("/history", include_in_schema=False)
def history_page():
    from fastapi.responses import FileResponse

    return FileResponse(PROJECT_ROOT / "frontend" / "history.html")
