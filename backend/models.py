"""Database tables for sensor readings, model predictions, and alerts."""

from datetime import datetime

from sqlalchemy import Boolean, Column, DateTime, Float, ForeignKey, Integer, String
from sqlalchemy.orm import relationship

from backend.database import Base


class Reading(Base):
    __tablename__ = "readings"

    id = Column(Integer, primary_key=True, index=True)
    device_id = Column(String(100), nullable=False, index=True)
    timestamp = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow, index=True)
    soil = Column(Float, nullable=False)
    rain = Column(Float, nullable=False)
    tilt = Column(Float, nullable=False)
    turb = Column(Float, nullable=False)
    prediction = relationship(
        "Prediction", back_populates="reading", uselist=False, cascade="all, delete-orphan"
    )


class Prediction(Base):
    __tablename__ = "predictions"

    id = Column(Integer, primary_key=True, index=True)
    reading_id = Column(Integer, ForeignKey("readings.id"), nullable=False, unique=True)
    risk_label = Column(String(20), nullable=False)
    confidence = Column(Float, nullable=False)
    reading = relationship("Reading", back_populates="prediction")


class Alert(Base):
    __tablename__ = "alerts"

    id = Column(Integer, primary_key=True, index=True)
    timestamp = Column(DateTime(timezone=True), nullable=False, default=datetime.utcnow, index=True)
    risk_label = Column(String(20), nullable=False)
    message = Column(String(500), nullable=False)
    acknowledged = Column(Boolean, nullable=False, default=False)
