"""Pydantic request and response models for the REST API."""

from datetime import datetime, timezone

from pydantic import BaseModel, ConfigDict, Field, field_validator


def _ensure_utc(value: datetime) -> datetime:
    """SQLite stores datetimes without tzinfo; expose those values as UTC."""
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


class ReadingCreate(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)

    device_id: str = Field(min_length=1, max_length=100)
    soil: float = Field(ge=0, le=100, description="Soil moisture percentage")
    rain: float = Field(ge=0, le=100, description="Rain sensor percentage")
    tilt: float = Field(ge=0, le=90, description="Slope tilt change in degrees")
    turb: float = Field(ge=0, le=100, description="Runoff turbidity percentage")
    free_heap: int | None = Field(default=None, ge=0, description="ESP32 free heap in bytes")
    uptime_s: int | None = Field(default=None, ge=0, description="ESP32 uptime in seconds")
    rssi: int | None = Field(default=None, ge=-120, le=0, description="Wi-Fi RSSI in dBm")


class ReadingResponse(BaseModel):
    id: int
    device_id: str
    timestamp: datetime
    soil: float
    rain: float
    tilt: float
    turb: float
    free_heap: int | None = None
    uptime_s: int | None = None
    rssi: int | None = None
    risk_label: str
    confidence: float
    probabilities: dict[str, float] | None = None
    alert_id: int | None = None

    @field_validator("timestamp")
    @classmethod
    def timestamp_is_utc(cls, value: datetime) -> datetime:
        return _ensure_utc(value)


class AlertResponse(BaseModel):
    id: int
    timestamp: datetime
    device_id: str | None = None
    risk_label: str
    soil: float | None = None
    rain: float | None = None
    tilt: float | None = None
    turb: float | None = None
    message: str
    acknowledged: bool

    model_config = ConfigDict(from_attributes=True)

    @field_validator("timestamp")
    @classmethod
    def timestamp_is_utc(cls, value: datetime) -> datetime:
        return _ensure_utc(value)
