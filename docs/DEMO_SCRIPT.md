# 5-Minute Live Demo Script

Use this step-by-step checklist during your ECE mini-project review so the entire hardware, ML, cloud, and alert flow works smoothly within 5 minutes.

## Before You Enter the Review Room (2 minutes prep)
1. Connect your laptop and ESP32 to the same **2.4 GHz Wi-Fi hotspot** (phone hotspot works best on campus).
2. Run `.\scripts\show_ip.ps1`, verify `SERVER_URL` in `firmware/ARAN_ESP32/secrets.h`, and confirm port `8000` is open (`.\scripts\open_firewall.ps1` once as Admin).
3. Have a small cup of water, a cup of muddy water (or dark tea/soil mix), and a damp tissue ready.

---

## Minute 0:00 – 1:00 | Start Server & Open Dashboard
1. In PowerShell at `c:\ARAN`, start the FastAPI server:
   ```powershell
   .\venv\Scripts\python.exe -m uvicorn backend.main:app --host 0.0.0.0 --port 8000
   ```
2. Open **http://127.0.0.1:8000** in your browser.
   - Point out the control-room UI: initially shows `WAITING` / `NO DATA` before packets arrive.
   - Click inside the page once so browser Web Audio sound is unlocked.

## Minute 1:00 – 2:00 | Power ESP32 & Show Normal Baseline
1. Power the ESP32 via USB (place it flat on the table so the boot tilt baseline is `0.0°`).
2. Wait `~5–15 s` for Wi-Fi connection (`WiFiMulti` tries NVS-saved Wi-Fi plus `WIFI1`–`WIFI4`); show the OLED displaying `ARAN SAFE`, sensor percentages, **`SSID:...`**, **`IP:...`**, and **`RSSI:...dBm SRV:OK`**.
3. On the laptop dashboard:
   - `NODE_01` and `WI-FI` turn **`ONLINE`**.
   - Glowing packet dots travel along the coloured wires to the `EDGE COMPUTE HUB`.
   - Safety Risk Gauge points to **`NORMAL`** (`~99%` confidence); Green LED is ON.

## Minute 2:00 – 3:30 | Trigger `WATCH` → `DANGER`
1. **Simulate Heavy Rain (`WATCH`):**
   - Dip the **soil sensor** into damp soil/water and place a wet tissue on the **rain sensor**.
   - Point out the dashboard dials rising, Rule Check lamps lighting (`SOIL >= 70%`, `RAIN >= 50%`), Yellow LED turning ON, and AI Engine switching to **`WATCH`**.
2. **Simulate Slope Failure (`DANGER`):**
   - Place the **turbidity sensor** in muddy water (`TURB >= 60%`) and **tilt** the board/MPU6050 past `5°` (`~15°–20°`).
   - Show:
     - Red LED blinking + ESP32 active buzzer sounding.
     - Safety Gauge needle snapping to **`DANGER`** and blinking red, with browser alarm tone.
     - `WARNING AND ANNUNCIATOR MATRIX` lamps lit red.
     - **Telegram alert** arriving on your phone with sensor values and confidence.

## Minute 3:30 – 4:30 | Mute, Acknowledge & Cloud Verification
1. Press the **physical push-button (GPIO 13)** on the breadboard to mute the ESP32 buzzer (OLED shows `[MUTE]`).
2. Click **`ACKNOWLEDGE`** on the dashboard (or open the **`ALERTS`** view) to acknowledge the alert.
3. Return the sensors to dry/flat state and show the **`"back to NORMAL"`** recovery message arriving on Telegram.
4. Toggle **`CLOUD MODE`** in the top header (showing **`Cloud: connected`**) or open your **Supabase Dashboard → Table Editor (`latest`, `readings`, `alerts`)** to prove live cloud persistence and 5 s / 30 s throttling.

## Minute 4:30 – 5:00 | Show Model Info & History Export
1. Click **`Model info`** in the AI Engine panel to show the Random Forest test accuracy (`96.8%`), confusion matrix, and feature importance bars (`rain`, `tilt`, `turb`, `soil`).
2. Click **`HISTORY ↗`** to show stored logs and CSV export for future real-data retraining.

---

## Emergency Fallbacks (If Network Fails During Viva)

### Fallback A: Campus Wi-Fi Blocks Device-to-Laptop Traffic
- Wait `15 s` after powering the ESP32 with Wi-Fi unreachable; it automatically starts the **`ARAN-Setup`** captive portal (`Password: aran1234`, `http://192.168.4.1`).
- From the portal you can switch to your phone hotspot immediately (saving SSID/password/`SERVER_URL` in NVS) OR click **Use Offline Sensor Dashboard (AP: ARAN)** (or open `/dashboard`) to switch to the **`ARAN`** AP (`Password: aran1234`, `http://192.168.4.1`) showing live sensor values, risk state, and hardware LEDs/buzzer working standalone.

### Fallback B: Hardware Sensor Loose or Laptop Offline
- Toggle **`DEMO MODE`** in the dashboard header to stream real Random Forest predictions via `/api/demo` (clearly marked with yellow **`DEMO DATA`** badges), or run `.\venv\Scripts\python.exe simulator\simulate.py` on the laptop to demonstrate the full FastAPI + SQLite + Supabase + Telegram pipeline.
