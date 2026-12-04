# ARAN - IoT-Based Landslide Monitoring and Wireless Alert System

ARAN is an IoT-based landslide monitoring and wireless alert system that collects ESP32 slope-sensor readings (`soil`, `rain`, `tilt`, `turb`), estimates landslide risk (`NORMAL`, `WATCH`, `DANGER`) with a Random Forest classifier, stores readings and alerts in SQLite, and presents live conditions and historical trends in a responsive web dashboard.

> **Important:** `ml/train.py` generates a synthetic starter dataset (`ml/data.csv`) from illustrative rules and added label noise. It is not field evidence and must not be used as a real-world safety model. Replace it with labeled readings from your experiment, retrain, and validate the model before any field use.

## Tech Stack

- **Backend:** Python 3.10+, FastAPI, Uvicorn, Pydantic, SQLAlchemy
- **Database:** SQLite
- **Machine Learning:** scikit-learn (Random Forest), joblib, pandas, numpy
- **Frontend:** HTML5, CSS3, Vanilla JavaScript, Chart.js (CDN)
- **Testing & Simulation:** pytest, httpx, custom ESP32 Python simulator

## Folder Structure

```text
ARAN/
├── backend/
│   ├── __init__.py
│   ├── config.py        # Environment settings loaded from .env
│   ├── database.py      # SQLAlchemy engine & session management
│   ├── main.py          # FastAPI routes, API endpoints, and dashboard serving
│   ├── ml.py            # Model loading and landslide risk inference
│   ├── models.py        # SQLAlchemy ORM models (readings, alerts)
│   └── schemas.py       # Pydantic request/response schemas
├── frontend/
│   ├── index.html       # Live monitoring dashboard
│   ├── history.html     # Historical readings and export view
│   ├── style.css        # Responsive styles
│   └── app.js           # Dashboard polling, charts, and alert handling
├── ml/
│   ├── __init__.py
│   └── train.py         # Synthetic dataset generator and Random Forest trainer
├── simulator/
│   └── simulate.py      # ESP32 sensor simulator (normal / heavy rain / slope movement)
├── tests/
│   └── test_api.py      # API and prediction tests
├── .env.example         # Sample environment configuration
├── .gitignore
├── requirements.txt
└── README.md
```

## Setup Steps

Open PowerShell in the project root folder:

```powershell
py -3 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
Copy-Item .env.example .env
```

> If PowerShell blocks virtual-environment activation, run commands directly with the venv interpreter:
> `.\.venv\Scripts\python.exe -m pip install -r requirements.txt`

### Train the Starter Model

Generate the starter dataset (`ml/data.csv`) and train the Random Forest model (`ml/model.joblib`):

```powershell
python -m ml.train
```

For real experiment data, provide `ml/data.csv` with columns `soil,rain,tilt,turb,label` (`soil`, `rain`, `turb` as percentages; `tilt` in degrees; `label` as `NORMAL`, `WATCH`, or `DANGER`) and re-run `python -m ml.train`.

## Run Steps

1. **Start the FastAPI backend and dashboard:**

   ```powershell
   python -m uvicorn backend.main:app --reload
   ```

2. **Open the web interfaces:**
   - Live Dashboard: [http://127.0.0.1:8000](http://127.0.0.1:8000)
   - History Page: [http://127.0.0.1:8000/history](http://127.0.0.1:8000/history)
   - API Docs (Swagger): [http://127.0.0.1:8000/docs](http://127.0.0.1:8000/docs)

3. **Run the ESP32 simulator (optional, in a second terminal with `.venv` activated):**

   ```powershell
   python .\simulator\simulate.py
   ```

   Stop the simulator anytime with `Ctrl+C`.

4. **Run tests:**

   ```powershell
   python -m pytest
   ```

## API Overview

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `POST` | `/api/readings` | Validate and store sensor data, run prediction, and create a `DANGER` alert when needed |
| `GET` | `/api/latest` | Most recent reading and prediction |
| `GET` | `/api/readings?limit=100&from=&to=` | Reading history with optional ISO-8601 date-time filters |
| `GET` | `/api/alerts` | Recent alert history |
| `PATCH` | `/api/alerts/{id}/acknowledge` | Acknowledge an alert from the dashboard |
| `GET` | `/api/export.csv` | Download readings and predictions as CSV |
| `GET` | `/api/model-info` | Model type, held-out accuracy, classes, and feature importance |
| `GET` | `/api/health` | Basic service health |
