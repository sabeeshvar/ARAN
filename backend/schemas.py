"""Pydantic request and response models for the REST API."""

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


class ReadingCreate(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)

    device_id: str = Field(min_length=1, max_length=100)
    soil: float = Field(ge=0, le=100, description="Soil moisture percentage")
    rain: float = Field(ge=0, le=100, description="Rain sensor percentage")
    tilt: float = Field(ge=0, le=90, description="Slope tilt change in degrees")
    turb: float = Field(ge=0, le=100, description="Runoff turbidity percentage")


class ReadingResponse(BaseModel):
    id: int
    device_id: str
    timestamp: datetime
    soil: float
    rain: float
    tilt: float
    turb: float
    risk_label: str
    confidence: float
    alert_id: int | None = None


class AlertResponse(BaseModel):
    id: int
    timestamp: datetime
    risk_label: str
    message: str
    acknowledged: bool

    model_config = ConfigDict(from_attributes=True)
