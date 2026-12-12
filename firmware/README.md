# ARAN ESP32 Sensor Node Firmware

Firmware for the **ESP32 DevKit v1 (30-pin)** landslide monitoring node (`firmware/ARAN_ESP32/ARAN_ESP32.ino`).

## Wiring Table (ESP32 DevKit 30-Pin)

| Component | Signal / Pin | ESP32 GPIO | Notes |
| --- | --- | --- | --- |
| SSD1306 OLED (0x3C) | SDA / SCL | GPIO 21 / GPIO 22 | Shared 3.3 V I2C bus |
| MPU6050 IMU (0x68) | SDA / SCL | GPIO 21 / GPIO 22 | Raw I2C (no external MPU library) |
| Soil Moisture Sensor | AO | GPIO 34 | ADC1_CH6 (input-only) |
| Rain Sensor | AO | GPIO 35 | ADC1_CH7 (input-only) |
| Turbidity Sensor | AO | GPIO 32 | ADC1_CH4 |
| Active Buzzer | + | GPIO 25 | Driven HIGH on alert when unmuted |
| Green LED (SAFE) | Anode (+ resistor) | GPIO 26 | `0–1` active rules |
| Yellow LED (WARNING) | Anode (+ resistor) | GPIO 27 | `2` active rules |
| Red LED (DANGER) | Anode (+ resistor) | GPIO 14 | `>= 3` active rules (blinks) |
| Mute Push-Button | One side (other to GND) | GPIO 13 | Uses internal `INPUT_PULLUP` |

> Connect all sensors, OLED, and MPU6050 to `3.3 V` and common `GND` unless your turbidity module specifically requires `5 V` (in which case use a resistor divider so GPIO 32 never sees above `3.3 V`).

## Required Libraries (Arduino IDE / `arduino-cli`)

- **Board package:** `esp32` by Espressif Systems (`esp32:esp32:esp32` / **ESP32 Dev Module**, tested with core `3.3.12`)
- **Libraries (install from Library Manager):**
  - `Adafruit SSD1306`
  - `Adafruit GFX Library` (and `Adafruit BusIO` dependency)
- **Built-in ESP32 core libraries used (no external WiFiManager library required):**
  - `Wire`, `WiFi`, `WiFiMulti`, `WebServer`, `DNSServer`, `Preferences`, `HTTPClient`, `Ticker`
  - Uses a built-in `DNSServer` + `WebServer` captive portal instead of external `WiFiManager` to avoid port-80 `WebServer` conflicts with the offline `ARAN` dashboard, plus a `50 ms` `Ticker` so LEDs, buzzer, and the mute button stay responsive even during Wi-Fi scans.

## Finding `SERVER_URL` & Opening Port 8000 on Windows

1. Find your laptop's LAN IPv4 address:
   ```powershell
   .\scripts\show_ip.ps1
   ```
   Copy the printed `http://<YOUR_IPV4>:8000` URL (or use a cloud `https://...` backend URL).
2. Start the FastAPI backend bound to all interfaces (`0.0.0.0`) so the ESP32 can reach it over Wi-Fi:
   ```powershell
   uvicorn backend.main:app --host 0.0.0.0 --port 8000
   ```
3. Allow inbound TCP port `8000` in Windows Defender Firewall (run from an **Administrator** PowerShell):
   ```powershell
   .\scripts\open_firewall.ps1
   ```

## Configuration & Flashing Steps

1. Copy `firmware/ARAN_ESP32/secrets.h.example` to `firmware/ARAN_ESP32/secrets.h` (this file is git-ignored):
   - Set up to 4 known **2.4 GHz** networks in `WIFI1_SSID`/`WIFI1_PASSWORD` through `WIFI4_SSID`/`WIFI4_PASSWORD` (leave unused entries as `""`; empty entries are ignored). `WiFiMulti` tries them at boot and on reconnect.
   - Set `SERVER_URL` to `http://<YOUR_LAPTOP_IPV4>:8000` (or an `https://...` URL).
   - Set `API_KEY` and `DEVICE_ID` (default `"ESP32-NODE-01"`).
2. Open `firmware/ARAN_ESP32/ARAN_ESP32.ino` in Arduino IDE.
3. Select **Tools → Board → esp32 → ESP32 Dev Module** and choose your COM port.
4. Click **Upload**.
5. Open **Serial Monitor** at `115200` baud for optional commands:
   - `cal` — print raw ADC values for soil, rain, and turbidity every `500 ms` for `30 s`, then update `SOIL_DRY/WET`, `RAIN_DRY/WET`, and `TURB_CLEAR/MUDDY` at the top of `ARAN_ESP32.ino`.
   - `rebase` — re-capture the current MPU6050 orientation as `0°` tilt.
   - `wifireset` — erase saved Wi-Fi credentials from NVS (`Preferences`) and re-open setup if needed.
   - `portal` — open the `ARAN-Setup` captive portal manually.
   - `ap` — switch directly to the offline `ARAN` AP dashboard.

## Captive Wi-Fi Setup Portal (`ARAN-Setup`)

If none of the saved (NVS) or `secrets.h` networks connects within `15 s` at boot, the ESP32 starts a captive Wi-Fi setup portal:

1. On your phone or laptop, connect to Wi-Fi network **`ARAN-Setup`** with password **`aran1234`**.
2. Wait for the captive portal popup, or open **`http://192.168.4.1`** in a browser.
3. Choose a scanned 2.4 GHz network from the dropdown (or enter an SSID manually), enter its Wi-Fi password, and optionally override **`Backend Server URL`** (`http://192.168.x.x:8000` or `https://...`) and **`Device ID`** (default from `secrets.h`).
4. Click **Save & Connect**. The ESP32 stores the Wi-Fi credentials, server URL, and device ID override in NVS (`Preferences` namespace `aran-cfg`), connects immediately, and reuses them on every future boot.

### Captive-Portal Limitations

- **HTTPS requests cannot be intercepted:** Phones/browsers using HSTS or opening HTTPS pages may not auto-launch the setup sheet, and phones with cellular data active may keep using mobile data. If the portal does not pop up automatically, confirm **"Stay connected without internet"**, pause mobile data if needed, and navigate manually to **`http://192.168.4.1`**.
- **2.4 GHz Wi-Fi only:** The ESP32 radio only supports 2.4 GHz (802.11 b/g/n); 5 GHz SSIDs will not appear in scans or connect.
- **WPA2-PSK / Open networks only:** Enterprise (802.1X) logins are not supported by the setup portal.

## Resetting Saved Wi-Fi Credentials

To clear saved Wi-Fi credentials from NVS (`wifi_ssid` and `wifi_pass`):
- **Button at boot:** Hold the mute push-button (**GPIO 13**) for **`5 s`** immediately after powering on or resetting the ESP32 until the OLED shows **`WIFI RESET`**.
- **Serial command:** Send **`wifireset`** over Serial (`115200` baud).

## OLED Status & Offline AP Fallback (`ARAN`)

- In normal Wi-Fi operation, the OLED displays risk state, active rules (`0/4`–`4/4`), mute indicator (`[M]`), sensor readings, connected **`SSID`**, **`IP`**, **`RSSI`** (`dBm`), and backend status (**`SRV:OK`** / **`SRV:FAIL`**).
- From the setup portal, clicking **Use Offline Sensor Dashboard (AP: ARAN)** (or sending `ap` over Serial, or after `5 min` of portal inactivity) switches the ESP32 to its offline fallback AP:
  - **SSID:** `ARAN`
  - **Password:** `aran1234`
  - **Fallback Dashboard URL:** `http://192.168.4.1` (includes an **Open Wi-Fi Setup Portal** button)
- Local sensor sampling, LEDs, buzzer, mute button, and OLED continue operating normally whenever Wi-Fi or the backend server is unavailable.
