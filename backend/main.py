"""FastAPI application for the ARAN landslide monitoring dashboard."""

import csv
import io
import logging
from contextlib import asynccontextmanager
from datetime import datetime, timezone

from fastapi import Depends, FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import select
from sqlalchemy.orm import Session, joinedload

from backend.config import CORS_ORIGINS, LOG_LEVEL, PROJECT_ROOT
from backend.database import Base, engine, get_db
from backend.ml import get_model_info, predict_risk
from backend.models import Alert, Prediction, Reading
from backend.schemas import AlertResponse, ReadingCreate, ReadingResponse

logging.basicConfig(
    level=getattr(logging, LOG_LEVEL, logging.INFO),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
logger = logging.getLogger("aran.api")


@asynccontextmanager
async def lifespan(_: FastAPI):
    Base.metadata.create_all(bind=engine)
    # Fail during startup rather than accepting readings without a working model.
    get_model_info()
    logger.info("ARAN API started; database and model are ready")
    yield


app = FastAPI(
    title="ARAN Landslide Monitoring API",
    description="IoT sensor ingestion and machine-learning landslide risk alerts.",
    version="1.0.0",
    lifespan=lifespan,
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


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
        risk_label=reading.prediction.risk_label,
        confidence=reading.prediction.confidence,
        alert_id=alert_id,
    )


@app.post("/api/readings", response_model=ReadingResponse, status_code=201)
def create_reading(payload: ReadingCreate, db: Session = Depends(get_db)):
    """Store one validated device sample and its model prediction."""
    risk_label, confidence = predict_risk(
        payload.soil, payload.rain, payload.tilt, payload.turb
    )
    reading = Reading(
        device_id=payload.device_id,
        timestamp=datetime.now(timezone.utc),
        soil=payload.soil,
        rain=payload.rain,
        tilt=payload.tilt,
        turb=payload.turb,
    )
    reading.prediction = Prediction(risk_label=risk_label, confidence=confidence)
    db.add(reading)
    alert = None
    if risk_label == "DANGER":
        alert = Alert(
            timestamp=reading.timestamp,
            risk_label=risk_label,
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
    return _reading_response(reading, alert.id if alert else None)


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
def acknowledge_alert(alert_id: int, db: Session = Depends(get_db)):
    """Mark one alert acknowledged so it can be dismissed from the dashboard."""
    alert = db.get(Alert, alert_id)
    if alert is None:
        raise HTTPException(status_code=404, detail="Alert not found")
    alert.acknowledged = True
    db.commit()
    db.refresh(alert)
    return alert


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


@app.get("/api/health")
def health_check():
    return {"status": "ok", "service": "aran-api"}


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
