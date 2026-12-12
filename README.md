# ARAN - IoT-Based Landslide Monitoring and Wireless Alert System

ARAN is an IoT-based landslide monitoring and wireless alert system that collects ESP32 slope-sensor readings (`soil`, `rain`, `tilt`, `turb`), estimates landslide risk (`NORMAL`, `WATCH`, `DANGER`) with a Random Forest classifier, stores readings and alerts in SQLite with Supabase Postgres/Realtime sync and Telegram alerts (plus optional legacy Firestore sync), and presents live telemetry and historical trends in a responsive control-room web dashboard.

> **Important (Synthetic ML Data):** `ml/train.py` generates a synthetic starter dataset (`ml/data.csv`) from illustrative rules and added label noise. The included Random Forest model (`ml/model.joblib`) is trained on this synthetic dataset and is not field evidence. Replace `ml/data.csv` with labeled readings from your experiment, retrain, and validate before any real-world deployment.

## Project Documentation (`docs/`)

- [System Architecture & Data Flow](docs/ARCHITECTURE.md) — Mermaid diagram, end-to-end flow, and API list
- [ML Report](docs/ML_REPORT.md) — Features, synthetic dataset disclosure, confusion matrix, and real-data retraining guide
- [Sensor Calibration Guide](docs/CALIBRATION.md) — Soil, rain, turbidity, MPU6050 baseline, and serial `cal` instructions
- [5-Minute Demo Script](docs/DEMO_SCRIPT.md) — Review-room demo sequence plus AP Mode and Demo Mode fallbacks
- [Mentor & Viva Q&A](docs/MENTOR_QA.md) — 25 likely review questions with concise answers
- [Bill of Materials (BOM)](docs/BOM.md) — Hardware components and approximate INR pricing

## Tech Stack

- **Backend:** Python 3.10+, FastAPI, Uvicorn, Pydantic, SQLAlchemy
- **Database & Cloud Sync:** SQLite (local primary), Supabase Postgres + Realtime (`supabase-py` + `supabase-js` v2 default cloud mirror), optional legacy Firebase Firestore (`firebase-admin`, disabled by default)
- **Machine Learning:** scikit-learn (Random Forest), joblib, pandas, numpy
- **Frontend:** HTML5, CSS3, Vanilla JavaScript, inline SVG gauges/charts, Chart.js (history page)
- **Testing & Simulation:** pytest, httpx, custom ESP32 Python simulator

## Folder Structure

```text
ARAN/
├── backend/
│   ├── __init__.py
│   ├── config.py          # Environment settings loaded from .env
│   ├── database.py        # SQLAlchemy engine & session management
│   ├── firebase_sync.py   # Optional legacy Firestore sync (disabled by default)
│   ├── supabase_sync.py   # Default Supabase Postgres sync (readings, latest, alerts)
│   ├── telegram_notify.py # Optional Telegram Bot API DANGER & recovery alerts
│   ├── main.py            # FastAPI routes, alert throttling, and static hosting
│   ├── ml.py              # Model loading and landslide risk inference
│   ├── models.py          # SQLAlchemy ORM models (readings, predictions, alerts)
│   └── schemas.py         # Pydantic request/response schemas
├── frontend/
│   ├── index.html         # Control-room dashboard & navigation views
│   ├── history.html       # Historical readings, chart, and CSV export page
│   ├── style.css          # Control-room and history styles
│   ├── app.js             # Live polling, gauges, wires, alerts, Demo/Cloud modes
│   ├── supabase-config.js # Public Supabase URL & Publishable key for Cloud Mode
│   └── firebase-config.js # Legacy Firebase web config
├── firmware/
│   ├── ARAN_ESP32/
│   │   ├── ARAN_ESP32.ino  # ESP32 node firmware (WiFiMulti, captive portal, OLED/LEDs/buzzer)
│   │   └── secrets.h.example
│   └── README.md          # Wiring table, libraries, portal setup & flashing guide
├── scripts/
│   ├── export_to_supabase.py # Idempotent SQLite-to-Supabase backfill script
│   ├── show_ip.ps1        # Print Windows LAN IPv4 address for SERVER_URL
│   └── open_firewall.ps1  # Add Windows Firewall inbound rule for TCP 8000
├── docs/                  # Architecture, ML report, calibration, demo, viva Q&A, BOM
├── ml/
│   ├── __init__.py
│   ├── data.csv           # Synthetic starter dataset
│   ├── model.joblib       # Trained Random Forest artifact & metrics
│   └── train.py           # Synthetic dataset generator and model trainer
├── simulator/
│   └── simulate.py        # ESP32 sensor simulator (NORMAL / WATCH / DANGER cycle)
├── tests/
│   ├── conftest.py        # Pytest isolation from real cloud & Telegram credentials
│   └── test_api.py        # API, ML E2E, auth, simulator, export, and mocked cloud tests
├── .env.example           # Example environment variable names/defaults
├── .gitignore
├── requirements.txt
└── README.md
```

## Environment Variables (`.env`)

Copy `.env.example` to `.env` and configure the following variables (names only; keep real credentials out of git):

- `DATABASE_URL`
- `CORS_ORIGINS`
- `MODEL_PATH`
- `LOG_LEVEL`
- `SUPABASE_ENABLED`
- `SUPABASE_URL`
- `SUPABASE_SERVICE_KEY`
- `TELEGRAM_ENABLED`
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_CHAT_ID`
- `DASHBOARD_URL`
- `API_KEY`
- `FIREBASE_ENABLED` (default `false`)
- `FIREBASE_KEY_PATH` (only needed if `FIREBASE_ENABLED=true`)

### Supabase Setup

1. Create the `readings`, `latest`, and `alerts` tables in your Supabase Postgres project and enable Realtime on `latest` and `alerts`.
2. Add `SUPABASE_ENABLED=true`, `SUPABASE_URL`, and `SUPABASE_SERVICE_KEY` to `.env` (never commit `.env`).
3. Paste your Supabase **Publishable (anon)** key into `frontend/supabase-config.js` to use **CLOUD MODE** in the dashboard.
4. *(Optional)* Backfill existing local SQLite history to Supabase:

```powershell
python scripts/export_to_supabase.py
```

### Telegram Alerts Setup

1. In Telegram, message **@BotFather**, run `/newbot`, follow the prompts, and copy the bot token.
2. Start a chat with your new bot (press **Start**), then find your numeric Chat ID using **@userinfobot** or by opening `https://api.telegram.org/bot<TOKEN>/getUpdates` after sending a message.
3. Add these keys to `.env` (never commit `.env`):
   - `TELEGRAM_ENABLED=true`
   - `TELEGRAM_BOT_TOKEN`
   - `TELEGRAM_CHAT_ID`
   - `DASHBOARD_URL` (e.g. `http://127.0.0.1:8000`)
   - `API_KEY` (required as `X-API-Key` on `POST /api/readings` when set; on `POST /api/telegram/test` and the **Send test alert** button, direct localhost `127.0.0.1` / `::1` requests are allowed without the header while remote clients require `X-API-Key`)

## Setup Steps (Windows)

Open PowerShell in the project root folder:

```powershell
python -m venv venv
.\venv\Scripts\Activate.ps1
pip install -r requirements.txt
Copy-Item .env.example .env
```

Train (or retrain) the Random Forest model:

```powershell
python ml/train.py
```

## Run Steps

1. **Start the FastAPI backend and dashboard:**

   ```powershell
   uvicorn backend.main:app --host 0.0.0.0 --port 8000
   ```

2. **Open the web interfaces:**
   - Control-Room Dashboard: [http://127.0.0.1:8000](http://127.0.0.1:8000)
   - Sensor History: [http://127.0.0.1:8000/history](http://127.0.0.1:8000/history)
   - API Docs (Swagger): [http://127.0.0.1:8000/docs](http://127.0.0.1:8000/docs)

3. **Run the ESP32 simulator (optional, in a second PowerShell window with `venv` activated):**

   ```powershell
   python simulator/simulate.py
   ```

   Stop the simulator anytime with `Ctrl+C`. You can also toggle **DEMO MODE** or **CLOUD MODE** directly in the dashboard header.

4. **Run tests:**

   ```powershell
   pytest
   ```

## API Overview

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `POST` | `/api/readings` | Store sensor reading, run ML prediction, throttle `DANGER` alerts (1 per 30s/device), mirror to Supabase, and send Telegram alerts |
| `GET` | `/api/latest` | Most recent reading, prediction, and class probabilities |
| `GET` | `/api/readings?limit=100&from=&to=` | Reading history with optional ISO-8601 filters |
| `GET` | `/api/alerts` | Recent `DANGER` alert history with sensor snapshots |
| `PATCH` | `/api/alerts/{id}/acknowledge` | Acknowledge an alert and sync status to Supabase |
| `POST` | `/api/telegram/test` | Send a manual Telegram test alert (open on localhost; `X-API-Key` required remotely) |
| `GET` | `/api/export.csv` | Download readings and predictions as CSV |
| `GET` | `/api/model-info` | Model type, test accuracy, confusion matrix, and feature importance |
| `GET` | `/api/system-info` | API health, SQLite DB size, and record counts |
| `GET` | `/api/demo` | Non-persisted synthetic demo reading scored by the ML model |
| `GET` | `/api/health` | Basic service health |
