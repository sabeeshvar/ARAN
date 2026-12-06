# ARAN System Architecture

**Project:** ARAN - IoT-Based Landslide Monitoring and Wireless Alert System

ARAN monitors hill-slope stability using an ESP32 field node with four physical sensors, classifies landslide risk with a Random Forest machine learning model on a FastAPI backend, saves local history in SQLite, mirrors live telemetry to Supabase Postgres, and alerts operators through a control-room web dashboard and Telegram.

## System Diagram

```mermaid
flowchart LR
  ESP["ESP32 DevKit (30-pin)\nSoil, Rain, Turbidity, MPU6050\nOLED + LEDs + Buzzer"] -->|HTTP POST /api/readings\nevery 2s over Wi-Fi| API["FastAPI Backend\n(backend/main.py)"]
  API --> ML["Random Forest Classifier\n(ml/model.joblib)"]
  ML --> API
  API --> DB[("SQLite Database\naran.db")]
  API -->|BackgroundTasks\n5s readings / live latest| SB[("Supabase Postgres\n+ Realtime")]
  DB --> DASH["Control-Room Dashboard\n(Local Polling / Cloud Mode)"]
  SB -->|Realtime onSnapshot| DASH
  API -->|New DANGER Alert\n30s cooldown + Recovery| TG["Telegram Bot API\n(Alert & Recovery)"]
```

## End-to-End Data Flow

1. **Field Sensing (ESP32 Node):**
   - Every `250 ms`, the ESP32 reads analog sensors (`soil` on GPIO 34, `rain` on GPIO 35, `turb` on GPIO 32) and reads the MPU6050 accelerometer over I2C (`0x68`) to compute tilt change from the boot baseline.
   - Local threshold rules (`soil >= 70%`, `rain >= 50%`, `tilt >= 5°`, `turb >= 60%`) immediately drive the Green/Yellow/Red LEDs, active buzzer (with mute button on GPIO 13), and SSD1306 OLED (`0x3C`) even if Wi-Fi is down.
2. **Wireless Ingestion (`POST /api/readings`):**
   - Every `2 s`, the ESP32 posts a JSON payload containing `device_id`, `soil`, `rain`, `tilt`, `turb`, plus optional health metrics (`rssi`, `free_heap`, `uptime_s`) and `X-API-Key` header.
   - If Wi-Fi cannot connect within `15 s` at boot, the ESP32 starts a local fallback AP (`SSID: ARAN`, `192.168.4.1`).
3. **ML Inference & Local Persistence (FastAPI + SQLite):**
   - FastAPI validates ranges using Pydantic (`ReadingCreate`) and runs `predict_risk()` + `predict_probabilities()` using the Random Forest artifact (`ml/model.joblib`).
   - The reading and class probabilities (`NORMAL`, `WATCH`, `DANGER`) are saved in `aran.db` (`readings` and `predictions` tables).
   - If `risk_label == "DANGER"` and no alert was created for that `device_id` within the last `30 s`, a new row is saved in `alerts`.
4. **Cloud Mirror & Notifications (`BackgroundTasks`):**
   - **Supabase (`backend/supabase_sync.py`):** Upserts `latest` on every reading, inserts into `readings` at most once per `5 s` per device, and syncs new/acknowledged `alerts`.
   - **Telegram (`backend/telegram_notify.py`):** Sends one alert message per new `DANGER` episode (with a `3 s` timeout) and one `"back to NORMAL"` message on recovery.
   - All cloud/notification calls run in FastAPI `BackgroundTasks` wrapped in `try/except`, so internet outages never break local ingestion.
5. **Control-Room Dashboard (`frontend/`):**
   - **Local Mode:** Polls FastAPI every `1 s` for gauges, 60-reading trend chart, terminal telemetry, AI probabilities, rule lamps, and annunciator controls.
   - **Demo Mode:** Fetches `/api/demo` without polluting `aran.db`.
   - **Cloud Mode:** Connects directly to Supabase via `supabase-js` v2 Realtime subscriptions on `latest` and `alerts`.

## API Endpoint Reference

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/readings` | Validate sensor JSON, run Random Forest prediction, store in SQLite, throttle `DANGER` alerts (`30 s`/device), and queue Supabase/Telegram tasks |
| `GET` | `/api/latest` | Return the newest reading, prediction, and class probabilities |
| `GET` | `/api/readings` | Return recent readings (`limit`, optional `from` / `to` ISO-8601 filters) |
| `GET` | `/api/alerts` | Return `DANGER` alert history with sensor snapshots and acknowledged status |
| `PATCH` | `/api/alerts/{id}/acknowledge` | Mark an alert as acknowledged and sync status to Supabase |
| `GET` | `/api/export.csv` | Export stored readings and predictions as a downloadable CSV file |
| `GET` | `/api/model-info` | Return model type, test accuracy, confusion matrix, and feature importance |
| `GET` | `/api/system-info` | Return API health, SQLite database size, and row counts |
| `GET` | `/api/demo` | Return a non-persisted synthetic demo reading scored by the real ML model |
| `POST` | `/api/telegram/test` | Send a manual test message to Telegram (protected by `X-API-Key` header) |
| `GET` | `/api/health` | Basic API health check (`{"status": "ok"}`) |
| `GET` | `/` & `/history` | Serve the control-room dashboard and historical archive pages |
