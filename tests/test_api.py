"""Focused API tests for validated reading ingestion and related endpoints."""

from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from backend import main
from backend.database import Base, engine
from backend.ml import _load_artifact


@pytest.fixture
def client(monkeypatch, tmp_path):
    database_path = tmp_path / "test.db"
    test_engine = __import__("sqlalchemy").create_engine(
        f"sqlite:///{database_path}", connect_args={"check_same_thread": False}
    )
    Base.metadata.create_all(bind=test_engine)
    from sqlalchemy.orm import sessionmaker

    test_session = sessionmaker(bind=test_engine, autoflush=False, autocommit=False)

    def override_get_db():
        db = test_session()
        try:
            yield db
        finally:
            db.close()

    main.app.dependency_overrides[main.get_db] = override_get_db
    with monkeypatch.context() as patch:
        patch.setattr(main, "predict_risk", lambda soil, rain, tilt, turb: ("NORMAL", 0.94))
        with TestClient(main.app, raise_server_exceptions=True) as test_client:
            yield test_client
    main.app.dependency_overrides.clear()
    test_engine.dispose()


def test_health_and_reading_round_trip(client):
    assert client.get("/api/health").json()["status"] == "ok"
    response = client.post(
        "/api/readings",
        json={"device_id": "ESP32-TEST", "soil": 42, "rain": 12, "tilt": 1.2, "turb": 18},
    )
    assert response.status_code == 201
    result = response.json()
    assert result["risk_label"] == "NORMAL"
    assert result["confidence"] == pytest.approx(0.94)
    assert client.get("/api/latest").json()["id"] == result["id"]
    assert client.get("/api/readings?limit=1").json()[0]["device_id"] == "ESP32-TEST"


def test_reading_ranges_are_validated(client):
    response = client.post(
        "/api/readings",
        json={"device_id": "ESP32-TEST", "soil": 101, "rain": 12, "tilt": 1.2, "turb": 18},
    )
    assert response.status_code == 422


def test_danger_prediction_creates_acknowledgeable_alert(client, monkeypatch):
    monkeypatch.setattr(main, "predict_risk", lambda soil, rain, tilt, turb: ("DANGER", 0.99))
    payload = {"device_id": "ESP32-TEST", "soil": 90, "rain": 95, "tilt": 22, "turb": 91}
    reading = client.post("/api/readings", json=payload).json()
    assert reading["alert_id"] is not None
    alerts = client.get("/api/alerts").json()
    assert len(alerts) == 1
    assert alerts[0]["acknowledged"] is False
    acknowledged = client.patch(f"/api/alerts/{alerts[0]['id']}/acknowledge")
    assert acknowledged.status_code == 200
    assert acknowledged.json()["acknowledged"] is True


def test_export_contains_prediction_columns(client):
    client.post(
        "/api/readings",
        json={"device_id": "ESP32-TEST", "soil": 42, "rain": 12, "tilt": 1.2, "turb": 18},
    )
    exported = client.get("/api/export.csv")
    assert exported.status_code == 200
    assert "risk_label,confidence" in exported.text
    assert "NORMAL" in exported.text


def test_history_rejects_reversed_date_range(client):
    response = client.get(
        "/api/readings",
        params={
            "from": datetime(2026, 2, 1, tzinfo=timezone.utc).isoformat(),
            "to": datetime(2026, 1, 1, tzinfo=timezone.utc).isoformat(),
        },
    )
    assert response.status_code == 422


def test_model_artifact_produces_valid_probabilities():
    artifact = _load_artifact()
    from backend.ml import predict_risk

    label, confidence = predict_risk(32, 4, 0.5, 10)
    assert label in artifact["classes"]
    assert 0 <= confidence <= 1
