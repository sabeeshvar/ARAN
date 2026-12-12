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
    monkeypatch.setattr(main, "engine", test_engine)
    monkeypatch.setattr(main, "predict_risk", lambda soil, rain, tilt, turb: ("NORMAL", 0.94))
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


def test_post_reading_succeeds_when_firebase_raises(client, monkeypatch):
    from backend import config as app_config
    from backend import firebase_sync

    def fail(_payload):
        raise RuntimeError("Simulated Firebase outage")

    monkeypatch.setattr(app_config, "FIREBASE_ENABLED", True)
    monkeypatch.setattr(firebase_sync, "push_latest", fail)
    monkeypatch.setattr(firebase_sync, "push_reading", fail)
    monkeypatch.setattr(firebase_sync, "push_alert", fail)
    monkeypatch.setattr(main, "predict_risk", lambda soil, rain, tilt, turb: ("DANGER", 0.98))

    response = client.post(
        "/api/readings",
        json={"device_id": "ESP32-ERR", "soil": 88, "rain": 92, "tilt": 18, "turb": 85},
    )
    assert response.status_code == 201
    created = response.json()
    assert created["risk_label"] == "DANGER"
    assert created["alert_id"] is not None
    assert client.get("/api/latest").json()["id"] == created["id"]


def test_firebase_sync_throttling_and_silent_skip(monkeypatch, tmp_path):
    from unittest.mock import MagicMock
    from backend import config as app_config
    from backend import firebase_sync

    firebase_sync.reset_sync_state()

    # 1. Missing key file -> skips silently without crashing
    monkeypatch.setattr(app_config, "FIREBASE_ENABLED", True)
    monkeypatch.setattr(app_config, "FIREBASE_KEY_PATH", tmp_path / "missing-key.json")
    assert firebase_sync.push_latest({"device_id": "ESP32-01", "risk_label": "NORMAL"}) is False
    assert firebase_sync.push_reading({"device_id": "ESP32-01", "risk_label": "NORMAL"}) is False

    # 2. Mock Firestore client -> verify 5s throttle on readings & immediate on risk change / DANGER
    fake_db = MagicMock()
    monkeypatch.setattr(firebase_sync, "_get_firestore_client", lambda: fake_db)
    clock = [100.0]
    monkeypatch.setattr(firebase_sync.time, "monotonic", lambda: clock[0])

    sample = {"id": 1, "device_id": "ESP32-01", "risk_label": "NORMAL", "soil": 30}
    assert firebase_sync.push_reading(sample) is True  # First reading writes immediately

    clock[0] = 102.0
    assert firebase_sync.push_reading({**sample, "id": 2}) is False  # Within 5s & same risk -> throttled

    clock[0] = 103.0
    assert firebase_sync.push_reading({**sample, "id": 3, "risk_label": "WATCH"}) is True  # Risk changed -> immediate

    clock[0] = 104.0
    assert firebase_sync.push_reading({**sample, "id": 4, "risk_label": "DANGER"}) is True  # DANGER -> immediate

    clock[0] = 109.5
    assert firebase_sync.push_reading({**sample, "id": 5, "risk_label": "NORMAL"}) is True  # >= 5s -> writes

    assert firebase_sync.push_alert({"id": 9, "risk_label": "DANGER"}) is True
    firebase_sync.reset_sync_state()


def test_danger_alerts_throttled_to_once_per_30s_per_device(client, monkeypatch):
    monkeypatch.setattr(main, "predict_risk", lambda soil, rain, tilt, turb: ("DANGER", 0.99))
    danger_payload = {"device_id": "ESP32-THROTTLE", "soil": 90, "rain": 95, "tilt": 22, "turb": 91}

    created_alert_ids = []
    for _ in range(10):
        res = client.post("/api/readings", json=danger_payload)
        assert res.status_code == 201
        created_alert_ids.append(res.json()["alert_id"])

    alerts = client.get("/api/alerts").json()
    assert len(alerts) == 1
    assert created_alert_ids[0] == alerts[0]["id"]
    assert all(aid is None for aid in created_alert_ids[1:])

    # A different device is throttled independently.
    other_res = client.post(
        "/api/readings",
        json={**danger_payload, "device_id": "ESP32-OTHER"},
    )
    assert other_res.status_code == 201
    assert other_res.json()["alert_id"] is not None
    assert len(client.get("/api/alerts").json()) == 2


def test_supabase_skipped_when_disabled(monkeypatch):
    from backend import config as app_config
    from backend import supabase_sync

    supabase_sync.reset_sync_state()
    monkeypatch.setattr(app_config, "SUPABASE_ENABLED", False)

    assert supabase_sync.sync_reading({"id": 1, "device_id": "ESP32-01"}) is False
    assert supabase_sync.upsert_latest({"id": 1, "device_id": "ESP32-01"}) is False
    assert supabase_sync.insert_alert({"id": 1, "device_id": "ESP32-01", "risk_label": "DANGER"}) is False
    assert supabase_sync.ack_alert(1) is False


def test_post_reading_succeeds_when_supabase_raises(client, monkeypatch):
    from unittest.mock import MagicMock
    from backend import config as app_config
    from backend import supabase_sync

    supabase_sync.reset_sync_state()
    failing_client = MagicMock()
    failing_client.table.side_effect = RuntimeError("Supabase unreachable")

    monkeypatch.setattr(app_config, "SUPABASE_ENABLED", True)
    monkeypatch.setattr(supabase_sync, "_get_supabase_client", lambda: failing_client)
    monkeypatch.setattr(main, "predict_risk", lambda soil, rain, tilt, turb: ("DANGER", 0.96))

    res = client.post(
        "/api/readings",
        json={"device_id": "ESP32-SB-ERR", "soil": 85, "rain": 90, "tilt": 16, "turb": 82},
    )
    assert res.status_code == 201
    created = res.json()
    assert created["alert_id"] is not None

    ack_res = client.patch(f"/api/alerts/{created['alert_id']}/acknowledge")
    assert ack_res.status_code == 200
    assert ack_res.json()["acknowledged"] is True
    supabase_sync.reset_sync_state()


def test_supabase_throttles_and_single_alert_for_10_danger_readings(client, monkeypatch):
    from unittest.mock import MagicMock
    from backend import config as app_config
    from backend import supabase_sync

    supabase_sync.reset_sync_state()
    fake_sb = MagicMock()
    monkeypatch.setattr(app_config, "SUPABASE_ENABLED", True)
    monkeypatch.setattr(app_config, "FIREBASE_ENABLED", False)
    monkeypatch.setattr(supabase_sync, "_get_supabase_client", lambda: fake_sb)
    monkeypatch.setattr(main, "predict_risk", lambda soil, rain, tilt, turb: ("DANGER", 0.99))

    clock = [200.0]
    monkeypatch.setattr(supabase_sync.time, "monotonic", lambda: clock[0])

    for idx in range(10):
        clock[0] = 200.0 + idx * 0.9  # 10 DANGER readings within 8.1 seconds (< 10 s)
        res = client.post(
            "/api/readings",
            json={"device_id": "ESP32-SB-1", "soil": 88, "rain": 92, "tilt": 19, "turb": 84},
        )
        assert res.status_code == 201

    # Only 1 alert created locally and only 1 insert into Supabase `alerts`
    alerts = client.get("/api/alerts").json()
    assert len(alerts) == 1

    table_calls = [call.args[0] for call in fake_sb.table.call_args_list]
    assert table_calls.count("latest") == 10
    assert table_calls.count("readings") == 2  # t=200.0 and t=205.4 (5s throttle)
    assert table_calls.count("alerts") == 1
    supabase_sync.reset_sync_state()


def test_telegram_skipped_when_disabled(monkeypatch):
    from backend import config as app_config
    from backend import telegram_notify

    called = []
    monkeypatch.setattr(telegram_notify.httpx, "post", lambda *a, **kw: called.append(1))
    monkeypatch.setattr(app_config, "TELEGRAM_ENABLED", False)

    assert telegram_notify.send_message("hello") is False
    assert telegram_notify.notify_danger_alert({"device_id": "ESP32-01"}, {"risk_label": "DANGER"}) is False
    assert telegram_notify.notify_recovery_if_needed({"device_id": "ESP32-01"}) is False
    assert called == []


def test_telegram_one_message_for_10_danger_and_recovery(client, monkeypatch):
    from unittest.mock import MagicMock
    from backend import config as app_config
    from backend import telegram_notify

    sent_payloads = []

    def fake_post(url, json=None, timeout=None):
        sent_payloads.append({"url": url, "json": json, "timeout": timeout})
        resp = MagicMock()
        resp.raise_for_status.return_value = None
        return resp

    monkeypatch.setattr(app_config, "TELEGRAM_ENABLED", True)
    monkeypatch.setattr(app_config, "TELEGRAM_BOT_TOKEN", "mock-tg-token")
    monkeypatch.setattr(app_config, "TELEGRAM_CHAT_ID", "123456")
    monkeypatch.setattr(telegram_notify.httpx, "post", fake_post)

    # 10 DANGER readings -> 1 alert -> 1 Telegram DANGER message
    monkeypatch.setattr(main, "predict_risk", lambda soil, rain, tilt, turb: ("DANGER", 0.97))
    for _ in range(10):
        res = client.post(
            "/api/readings",
            json={"device_id": "ESP32-TG-1", "soil": 88, "rain": 92, "tilt": 19, "turb": 84},
        )
        assert res.status_code == 201

    assert len(sent_payloads) == 1
    danger_text = sent_payloads[0]["json"]["text"]
    assert "DANGER" in danger_text
    assert "ESP32-TG-1" in danger_text
    assert "97.0%" in danger_text
    assert sent_payloads[0]["timeout"] == 3.0

    # Recovery to NORMAL -> 1 recovery message, second NORMAL does not repeat
    monkeypatch.setattr(main, "predict_risk", lambda soil, rain, tilt, turb: ("NORMAL", 0.99))
    assert client.post(
        "/api/readings",
        json={"device_id": "ESP32-TG-1", "soil": 30, "rain": 10, "tilt": 0.4, "turb": 12},
    ).status_code == 201
    assert client.post(
        "/api/readings",
        json={"device_id": "ESP32-TG-1", "soil": 30, "rain": 10, "tilt": 0.4, "turb": 12},
    ).status_code == 201

    assert len(sent_payloads) == 2
    assert "back to NORMAL" in sent_payloads[1]["json"]["text"]


def test_telegram_failure_does_not_break_api(client, monkeypatch):
    from backend import config as app_config
    from backend import telegram_notify

    def boom(*_args, **_kwargs):
        raise RuntimeError("Telegram unreachable")

    monkeypatch.setattr(app_config, "TELEGRAM_ENABLED", True)
    monkeypatch.setattr(app_config, "TELEGRAM_BOT_TOKEN", "mock-tg-token")
    monkeypatch.setattr(app_config, "TELEGRAM_CHAT_ID", "123456")
    monkeypatch.setattr(telegram_notify.httpx, "post", boom)
    monkeypatch.setattr(main, "predict_risk", lambda soil, rain, tilt, turb: ("DANGER", 0.98))

    res = client.post(
        "/api/readings",
        json={"device_id": "ESP32-TG-ERR", "soil": 90, "rain": 95, "tilt": 20, "turb": 85},
    )
    assert res.status_code == 201
    assert res.json()["alert_id"] is not None


def test_telegram_test_endpoint_requires_api_key(client, monkeypatch):
    from unittest.mock import MagicMock
    from backend import config as app_config
    from backend import telegram_notify

    called = []

    def fake_post(url, json=None, timeout=None):
        called.append(json["text"])
        resp = MagicMock()
        resp.raise_for_status.return_value = None
        return resp

    monkeypatch.setattr(app_config, "API_KEY", "test-secret-api-key")
    monkeypatch.setattr(app_config, "TELEGRAM_ENABLED", True)
    monkeypatch.setattr(app_config, "TELEGRAM_BOT_TOKEN", "mock-tg-token")
    monkeypatch.setattr(app_config, "TELEGRAM_CHAT_ID", "123456")
    monkeypatch.setattr(telegram_notify.httpx, "post", fake_post)

    assert client.post("/api/telegram/test").status_code == 401
    assert client.post("/api/telegram/test", headers={"X-Forwarded-For": "127.0.0.1"}).status_code == 401
    assert client.post("/api/telegram/test", headers={"X-API-Key": "wrong"}).status_code == 401

    ok = client.post("/api/telegram/test", headers={"X-API-Key": "test-secret-api-key"})
    assert ok.status_code == 200
    assert ok.json()["status"] == "sent"
    assert len(called) == 1

    # Localhost (127.0.0.1 and ::1) allowed without X-API-Key
    with TestClient(main.app, client=("127.0.0.1", 50000)) as local_v4:
        res_v4 = local_v4.post("/api/telegram/test")
        assert res_v4.status_code == 200
        assert res_v4.json()["status"] == "sent"
    with TestClient(main.app, client=("::1", 50000)) as local_v6:
        res_v6 = local_v6.post("/api/telegram/test")
        assert res_v6.status_code == 200
        assert res_v6.json()["status"] == "sent"
    assert len(called) == 3


def test_post_readings_enforces_api_key_when_configured(client, monkeypatch):
    from backend import config as app_config

    monkeypatch.setattr(app_config, "API_KEY", "node-secret-key")
    payload = {"device_id": "ESP32-AUTH", "soil": 35, "rain": 10, "tilt": 0.5, "turb": 15}

    assert client.post("/api/readings", json=payload).status_code == 401
    assert client.post("/api/readings", json=payload, headers={"X-API-Key": "wrong"}).status_code == 401

    ok = client.post("/api/readings", json=payload, headers={"X-API-Key": "node-secret-key"})
    assert ok.status_code == 201
    assert ok.json()["device_id"] == "ESP32-AUTH"


def test_e2e_unmocked_ml_post_latest_and_export(monkeypatch, tmp_path):
    """Verify full POST /api/readings -> real RF model -> SQLite -> /api/latest -> /api/export.csv."""
    database_path = tmp_path / "e2e.db"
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
    try:
        with monkeypatch.context() as patch:
            patch.setattr(main, "engine", test_engine)
            with TestClient(main.app, raise_server_exceptions=True) as real_client:
                normal_res = real_client.post(
                    "/api/readings",
                    json={"device_id": "ESP32-E2E", "soil": 32, "rain": 5, "tilt": 0.5, "turb": 10},
                )
                assert normal_res.status_code == 201
                normal_data = normal_res.json()
                assert normal_data["risk_label"] == "NORMAL"
                assert normal_data["alert_id"] is None
                assert normal_data["probabilities"]["NORMAL"] > 0.5

                danger_res = real_client.post(
                    "/api/readings",
                    json={"device_id": "ESP32-E2E", "soil": 92, "rain": 95, "tilt": 24, "turb": 94},
                )
                assert danger_res.status_code == 201
                danger_data = danger_res.json()
                assert danger_data["risk_label"] == "DANGER"
                assert danger_data["alert_id"] is not None
                assert danger_data["probabilities"]["DANGER"] > 0.5

                latest_res = real_client.get("/api/latest")
                assert latest_res.status_code == 200
                latest_data = latest_res.json()
                assert latest_data["id"] == danger_data["id"]
                assert latest_data["risk_label"] == "DANGER"
                assert latest_data["alert_id"] == danger_data["alert_id"]

                csv_res = real_client.get("/api/export.csv")
                assert csv_res.status_code == 200
                assert "id,device_id,timestamp,soil,rain,tilt,turb,risk_label,confidence" in csv_res.text
                assert "NORMAL" in csv_res.text
                assert "DANGER" in csv_res.text
                assert "ESP32-E2E" in csv_res.text
    finally:
        main.app.dependency_overrides.clear()
        test_engine.dispose()


def test_simulator_phases_produce_valid_readings():
    """Verify simulator sensor_sample cycles through NORMAL, WATCH, and DANGER within schema ranges."""
    from backend.schemas import ReadingCreate
    from simulator.simulate import sensor_sample

    normal = sensor_sample(0)
    watch = sensor_sample(10)
    danger = sensor_sample(20)
    cycled = sensor_sample(30)

    for sample in (normal, watch, danger, cycled):
        validated = ReadingCreate(**sample)
        assert validated.device_id == "ESP32-SIM-01"

    assert normal["soil"] < 45 and normal["tilt"] < 2
    assert watch["soil"] >= 60 and watch["rain"] >= 55
    assert danger["soil"] >= 75 and danger["tilt"] >= 15
    assert cycled["soil"] == normal["soil"] and cycled["tilt"] == normal["tilt"]


def test_export_to_supabase_with_mocked_client(monkeypatch, tmp_path):
    """Verify scripts/export_to_supabase exports SQLite tables using a mocked Supabase client."""
    from unittest.mock import MagicMock
    from backend import config as app_config
    from backend import supabase_sync
    from backend.models import Alert, Prediction, Reading
    from scripts import export_to_supabase

    # Disabled Supabase raises cleanly
    with pytest.raises(RuntimeError):
        export_to_supabase.export_all()

    db_path = tmp_path / "export_src.db"
    test_engine = create_engine(f"sqlite:///{db_path}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=test_engine)
    session_factory = sessionmaker(bind=test_engine, autoflush=False, autocommit=False)

    now_utc = datetime.now(timezone.utc)
    with session_factory() as db:
        r1 = Reading(
            device_id="ESP32-NODE-01",
            timestamp=now_utc,
            soil=30.0,
            rain=8.0,
            tilt=0.5,
            turb=12.0,
            rssi=-55,
        )
        r1.prediction = Prediction(
            risk_label="NORMAL", confidence=0.98, prob_normal=0.98, prob_watch=0.02, prob_danger=0.0
        )
        r2 = Reading(
            device_id="ESP32-NODE-02",
            timestamp=now_utc,
            soil=88.0,
            rain=92.0,
            tilt=20.0,
            turb=85.0,
            rssi=-62,
        )
        r2.prediction = Prediction(
            risk_label="DANGER", confidence=0.97, prob_normal=0.0, prob_watch=0.03, prob_danger=0.97
        )
        a1 = Alert(
            device_id="ESP32-NODE-02",
            timestamp=now_utc,
            risk_label="DANGER",
            soil=88.0,
            rain=92.0,
            tilt=20.0,
            turb=85.0,
            message="High landslide risk detected.",
            acknowledged=False,
        )
        db.add_all([r1, r2, a1])
        db.commit()

    fake_client = MagicMock()
    monkeypatch.setattr(app_config, "SUPABASE_ENABLED", True)
    monkeypatch.setattr(app_config, "SUPABASE_URL", "https://mock.supabase.co")
    monkeypatch.setattr(app_config, "SUPABASE_SERVICE_KEY", "mock-key")
    monkeypatch.setattr(supabase_sync, "_get_supabase_client", lambda: fake_client)
    monkeypatch.setattr(export_to_supabase, "SessionLocal", session_factory)

    summary = export_to_supabase.export_all()
    assert summary == {"readings": 2, "latest": 2, "alerts": 1}

    table_calls = [call.args[0] for call in fake_client.table.call_args_list]
    assert table_calls == ["readings", "latest", "alerts"]

    upsert_calls = fake_client.table.return_value.upsert.call_args_list
    assert len(upsert_calls[0].args[0]) == 2
    assert "id" not in upsert_calls[0].args[0][0]
    assert upsert_calls[0].kwargs.get("on_conflict") == "device_id,ts"
    assert {row["device_id"] for row in upsert_calls[1].args[0]} == {"ESP32-NODE-01", "ESP32-NODE-02"}
    assert all(row["online"] is False for row in upsert_calls[1].args[0])
    assert upsert_calls[2].args[0][0]["device_id"] == "ESP32-NODE-02"
    assert "id" not in upsert_calls[2].args[0][0]
    assert upsert_calls[2].kwargs.get("on_conflict") == "device_id,ts"
    test_engine.dispose()


def test_acknowledge_alert_requires_api_key_except_localhost(client, monkeypatch):
    from backend import config as app_config

    monkeypatch.setattr(app_config, "API_KEY", "ack-secret-key")
    monkeypatch.setattr(main, "predict_risk", lambda soil, rain, tilt, turb: ("DANGER", 0.99))

    r1 = client.post(
        "/api/readings",
        json={"device_id": "ESP32-ACK-1", "soil": 90, "rain": 95, "tilt": 22, "turb": 90},
        headers={"X-API-Key": "ack-secret-key"},
    )
    assert r1.status_code == 201
    aid1 = r1.json()["alert_id"]

    # Remote client (default TestClient) must supply valid X-API-Key
    assert client.patch(f"/api/alerts/{aid1}/acknowledge").status_code == 401
    assert (
        client.patch(
            f"/api/alerts/{aid1}/acknowledge", headers={"X-Forwarded-For": "127.0.0.1"}
        ).status_code
        == 401
    )
    assert (
        client.patch(
            f"/api/alerts/{aid1}/acknowledge", headers={"X-API-Key": "wrong"}
        ).status_code
        == 401
    )

    ok_remote = client.patch(
        f"/api/alerts/{aid1}/acknowledge", headers={"X-API-Key": "ack-secret-key"}
    )
    assert ok_remote.status_code == 200
    assert ok_remote.json()["acknowledged"] is True

    # Localhost allowed without X-API-Key
    r2 = client.post(
        "/api/readings",
        json={"device_id": "ESP32-ACK-2", "soil": 90, "rain": 95, "tilt": 22, "turb": 90},
        headers={"X-API-Key": "ack-secret-key"},
    )
    aid2 = r2.json()["alert_id"]
    with TestClient(main.app, client=("127.0.0.1", 50000)) as local_client:
        ok_local = local_client.patch(f"/api/alerts/{aid2}/acknowledge")
        assert ok_local.status_code == 200
        assert ok_local.json()["acknowledged"] is True


def test_production_startup_fails_without_api_key(monkeypatch):
    from backend import config as app_config

    monkeypatch.setattr(app_config, "ENVIRONMENT", "production")
    monkeypatch.setattr(app_config, "REQUIRE_API_KEY", True)
    monkeypatch.setattr(app_config, "API_KEY", "")

    with pytest.raises(RuntimeError, match="API_KEY"):
        app_config.validate_startup_config()
    with pytest.raises(RuntimeError, match="API_KEY"):
        with TestClient(main.app, raise_server_exceptions=True):
            pass

    monkeypatch.setattr(app_config, "ENVIRONMENT", "development")
    monkeypatch.setattr(app_config, "REQUIRE_API_KEY", True)
    with pytest.raises(RuntimeError, match="API_KEY"):
        app_config.validate_startup_config()

    monkeypatch.setattr(app_config, "API_KEY", "prod-api-key")
    app_config.validate_startup_config()


def test_supabase_sync_uses_postgres_ids_and_retries_throttle_after_failure(monkeypatch):
    from unittest.mock import MagicMock
    from backend import config as app_config
    from backend import supabase_sync

    supabase_sync.reset_sync_state()
    readings_tbl = MagicMock()
    alerts_tbl = MagicMock()
    alerts_update_eq1 = MagicMock()
    alerts_update_eq2 = MagicMock()
    alerts_tbl.update.return_value.eq.return_value = alerts_update_eq1
    alerts_update_eq1.eq.return_value = alerts_update_eq2

    fake_client = MagicMock()
    fake_client.table.side_effect = lambda name: {
        "readings": readings_tbl,
        "alerts": alerts_tbl,
    }[name]

    monkeypatch.setattr(app_config, "SUPABASE_ENABLED", True)
    monkeypatch.setattr(supabase_sync, "_get_supabase_client", lambda: fake_client)

    clock = [100.0]
    monkeypatch.setattr(supabase_sync.time, "monotonic", lambda: clock[0])

    # 1. Failed insert must NOT consume the 5-second throttle window
    readings_tbl.insert.return_value.execute.side_effect = RuntimeError("502 Bad Gateway")
    sample = {
        "id": 99,
        "device_id": "ESP32-RETRY",
        "timestamp": "2026-12-13T00:00:00+00:00",
        "soil": 40.0,
        "rain": 10.0,
        "tilt": 1.0,
        "turb": 15.0,
        "risk_label": "NORMAL",
        "confidence": 0.95,
    }
    assert supabase_sync.sync_reading(sample) is False

    # 2. Immediate retry 0.5s later succeeds and omits SQLite `id`
    clock[0] = 100.5
    readings_tbl.insert.return_value.execute.side_effect = None
    assert supabase_sync.sync_reading(sample) is True
    inserted_row = readings_tbl.insert.call_args.args[0]
    assert "id" not in inserted_row
    assert inserted_row["device_id"] == "ESP32-RETRY"

    # 3. Subsequent reading within 5s after success IS throttled
    clock[0] = 102.0
    assert supabase_sync.sync_reading(sample) is False

    # 4. insert_alert omits `id`; ack_alert matches by (device_id, ts)
    alert_row = {
        "id": 77,
        "device_id": "ESP32-RETRY",
        "timestamp": "2026-12-13T00:00:05+00:00",
        "risk_label": "DANGER",
        "message": "Alert",
        "soil": 90.0,
        "rain": 92.0,
        "tilt": 18.0,
        "turb": 88.0,
        "acknowledged": False,
    }
    assert supabase_sync.insert_alert(alert_row) is True
    assert "id" not in alerts_tbl.insert.call_args.args[0]

    assert supabase_sync.ack_alert(alert_row) is True
    alerts_tbl.update.return_value.eq.assert_called_once_with("device_id", "ESP32-RETRY")
    alerts_update_eq1.eq.assert_called_once_with("ts", "2026-12-13T00:00:05+00:00")
    alerts_update_eq2.execute.assert_called_once()
    supabase_sync.reset_sync_state()


def test_health_check_deep_db_and_model_503(client, monkeypatch):
    from unittest.mock import MagicMock

    ok_res = client.get("/api/health")
    assert ok_res.status_code == 200
    body = ok_res.json()
    assert body["status"] == "ok"
    assert body["database"] == "ok"

    # Failure when ML model is unavailable -> 503
    with monkeypatch.context() as patch:
        patch.setattr(main, "get_model_info", MagicMock(side_effect=RuntimeError("missing model")))
        model_err = client.get("/api/health")
        assert model_err.status_code == 503

    # Failure when database query fails -> 503
    broken_db = MagicMock()
    broken_db.execute.side_effect = RuntimeError("db unavailable")
    main.app.dependency_overrides[main.get_db] = lambda: broken_db
    db_err = client.get("/api/health")
    assert db_err.status_code == 503







