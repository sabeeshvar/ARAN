"""Focused API tests for validated reading ingestion and related endpoints."""

from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from backend import main
from backend.database import Base
from backend.ml import _load_artifact


@pytest.fixture
def client(monkeypatch, tmp_path):
    database_path = tmp_path / "test.db"
    test_engine = create_engine(
        f"sqlite:///{database_path}", connect_args={"check_same_thread": False}
    )
    Base.metadata.create_all(bind=test_engine)
    test_session = sessionmaker(bind=test_engine, autoflush=False, autocommit=False)

    def override_get_db():
        db = test_session()
        try:
            yield db
        finally:
            db.close()

    main.app.dependency_overrides[main.get_db] = override_get_db
    with monkeypatch.context() as patch:
        patch.setattr(main, "engine", test_engine)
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
    assert result["timestamp"].endswith("Z") or result["timestamp"].endswith("+00:00")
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
    assert alerts[0]["timestamp"].endswith("Z") or alerts[0]["timestamp"].endswith("+00:00")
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

    normal_label, normal_confidence = predict_risk(32, 4, 0.5, 10)
    danger_label, danger_confidence = predict_risk(92, 96, 24, 94)
    assert normal_label == "NORMAL"
    assert danger_label == "DANGER"
    assert normal_label in artifact["classes"] and danger_label in artifact["classes"]
    assert 0 <= normal_confidence <= 1
    assert 0 <= danger_confidence <= 1


def test_dashboard_pages_and_model_info_are_served(client):
    assert client.get("/").status_code == 200
    assert client.get("/history").status_code == 200
    info = client.get("/api/model-info")
    assert info.status_code == 200
    payload = info.json()
    assert payload["model_type"] == "Random Forest Classifier"
    assert set(payload["feature_importance"]) == {"soil", "rain", "tilt", "turb"}
    assert isinstance(payload["confusion_matrix"], list)
    assert len(payload["confusion_matrix"]) == 3


def test_optional_esp32_telemetry_and_demo_and_system_info(client):
    post_res = client.post(
        "/api/readings",
        json={
            "device_id": "ESP32-TELEM",
            "soil": 40,
            "rain": 20,
            "tilt": 1.0,
            "turb": 15,
            "free_heap": 192000,
            "uptime_s": 321,
            "rssi": -58,
        },
    )
    assert post_res.status_code == 201
    created = post_res.json()
    assert created["free_heap"] == 192000
    assert created["uptime_s"] == 321
    assert created["rssi"] == -58
    assert set(created["probabilities"]) == {"NORMAL", "WATCH", "DANGER"}

    demo_res = client.get("/api/demo?step=3")
    assert demo_res.status_code == 200
    assert demo_res.json()["is_demo"] is True
    assert demo_res.json()["device_id"] == "DEMO-ESP32"

    sys_res = client.get("/api/system-info")
    assert sys_res.status_code == 200
    assert sys_res.json()["reading_count"] == 1

