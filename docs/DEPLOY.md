# Deploying ARAN on Render + Supabase

This guide covers deploying the FastAPI backend + Random Forest engine (`ml/model.joblib`) + dashboard on **Render** while mirroring live telemetry to **Supabase Postgres + Realtime** and sending **Telegram** alerts.

---

## 1. Prerequisites

1. **Apply Supabase schema & RLS policies:**
   - Open your Supabase project → **SQL Editor** and run [`docs/SUPABASE_SCHEMA.sql`](SUPABASE_SCHEMA.sql).
   - This creates `readings`, `latest`, and `alerts` with `(device_id, ts)` uniqueness, enables Realtime on `latest` and `alerts`, and restricts the public `anon` key to `SELECT` only.
2. **Verify frontend Cloud Mode config:**
   - Confirm `frontend/supabase-config.js` contains your Supabase project URL and public **Publishable (`anon`)** key (never a server-only secret key).
3. **Prepare secrets:**
   - Generate a strong random string for `API_KEY` (shared between Render, ESP32, and local `.env`).
   - Have your `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, and (optional) `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` ready.

---

## 2. Create the Render Web Service from GitHub

You can use either **Render Blueprints** (`render.yaml`) or manual setup:

### Option A — Using `render.yaml` (Recommended)
1. In the Render Dashboard, click **New +** → **Blueprint**.
2. Connect your GitHub account and select the **`ARAN`** repository.
3. Render reads [`../render.yaml`](../render.yaml) automatically (Python `3.13.1`, build `pip install -r requirements.txt`, start `uvicorn backend.main:app --host 0.0.0.0 --port $PORT`, health check `/api/health`).
4. Fill in the prompted `sync: false` environment variables listed below and click **Apply**.

### Option B — Manual Web Service
1. Click **New +** → **Web Service** and connect the **`ARAN`** GitHub repository.
2. Set:
   - **Runtime:** `Python 3`
   - **Build Command:** `pip install -r requirements.txt`
   - **Start Command:** `uvicorn backend.main:app --host 0.0.0.0 --port $PORT`
   - **Health Check Path:** `/api/health`

---

## 3. Required Render Environment Variables

Add these variables in **Render Dashboard → Service → Environment** (never commit secret values to git):

| Variable Name | Value / Notes | Required |
| --- | --- | --- |
| `PYTHON_VERSION` | `3.13.1` (matches local venv and pickled `ml/model.joblib`) | Recommended |
| `ENVIRONMENT` | `production` (enforces `API_KEY` presence at startup) | Yes |
| `REQUIRE_API_KEY` | `true` | Yes |
| `API_KEY` | Your shared secret API key (used by ESP32, simulator, and remote dashboard actions) | Yes |
| `SUPABASE_ENABLED` | `true` | Yes |
| `SUPABASE_URL` | `https://<your-project-ref>.supabase.co` | Yes |
| `SUPABASE_SERVICE_KEY` | Supabase `service_role` / secret server key | Yes |
| `TELEGRAM_ENABLED` | `true` (or `false` to disable alerts) | Optional |
| `TELEGRAM_BOT_TOKEN` | Token from `@BotFather` | If Telegram enabled |
| `TELEGRAM_CHAT_ID` | Numeric Telegram user/group chat ID | If Telegram enabled |
| `DASHBOARD_URL` | `https://<app>.onrender.com` (defaults automatically to Render's `RENDER_EXTERNAL_URL` if unset) | Optional |
| `CORS_ORIGINS` | `https://<app>.onrender.com` (comma-separated if hosting another frontend origin) | Recommended |
| `MODEL_PATH` | `ml/model.joblib` (loaded relative to repo root on Linux) | Set in `render.yaml` |
| `DATABASE_URL` | `sqlite:///./aran.db` (local buffer on Render container) | Set in `render.yaml` |
| `FIREBASE_ENABLED` | `false` | Optional |

---

## 4. Free-Tier Cold Starts & Keep-Warm

- **Cold start behaviour:** Render Free Web Services sleep after **15 minutes** of no inbound HTTP traffic. The first request after sleep takes **30–50 seconds** while the container boots and loads `ml/model.joblib`.
- **Ephemeral SQLite:** Local `aran.db` resets whenever Render restarts or sleeps; Postgres in **Supabase** retains all synced readings and alerts across restarts without ID collisions.
- **Keep-warm script:** Before or during a live review/demo, keep the service awake by running [`scripts/keepalive.py`](../scripts/keepalive.py) (pings `/api/health` every 10 minutes):
  ```powershell
  .\venv\Scripts\python.exe scripts/keepalive.py https://<app>.onrender.com
  ```
  Pass `--once` for a single health check:
  ```powershell
  .\venv\Scripts\python.exe scripts/keepalive.py https://<app>.onrender.com --once
  ```

---

## 5. Test the Cloud Deployment with the Simulator

1. Wake the service with `scripts/keepalive.py ... --once` (or visit `https://<app>.onrender.com/api/health` in your browser until you see `{"status":"ok", ...}`).
2. Confirm your local `.env` has the **same `API_KEY`** configured on Render, then run:
   ```powershell
   .\venv\Scripts\python.exe simulator/simulate.py --url https://<app>.onrender.com
   ```
3. Open **`https://<app>.onrender.com`** in your browser:
   - Local/Backend polling shows live simulator data, AI predictions, and alerts.
   - Toggle **`CLOUD MODE`** to test Supabase Realtime updates directly.
   - Because Render is a remote host (not `127.0.0.1`), clicking **ACKNOWLEDGE** or **Send test alert** prompts for `X-API-Key` (stored in browser memory only).

---

## 6. Point the ESP32 to the Render `https://` URL

You can update `SERVER_URL` in **either** way:

1. **Via `ARAN-Setup` captive portal (no re-flashing):**
   - If the ESP32 cannot connect at boot (or after holding the GPIO 13 button for `5 s` / sending `wifireset` over Serial), connect to Wi-Fi **`ARAN-Setup`** (password `aran1234`) and open `http://192.168.4.1`.
   - Set **Backend Server URL** to `https://<app>.onrender.com` (no trailing slash) and click **Save & Connect**. The firmware saves it to NVS (`Preferences`) and uses `HTTPClient` TLS automatically.
2. **Or via `firmware/ARAN_ESP32/secrets.h`:**
   - Set `#define SERVER_URL "https://<app>.onrender.com"` and `#define API_KEY "<YOUR_RENDER_API_KEY>"` before flashing.

> **Tip:** If Render was asleep when you power the ESP32, the OLED may show `SRV:FAIL` for the first 30–50 seconds (since ESP32 HTTPS timeout is `4 s`). Once Render wakes up (or after running `scripts/keepalive.py`), `SRV:OK` will appear automatically.
