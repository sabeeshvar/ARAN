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

- **Board package:** `esp32` by Espressif Systems (`esp32:esp32:esp32` / **ESP32 Dev Module**)
- **Libraries (install from Library Manager):**
  - `Adafruit SSD1306`
  - `Adafruit GFX Library` (and `Adafruit BusIO` dependency)
- Built-in ESP32 core libraries used: `Wire`, `WiFi`, `WebServer`, `HTTPClient`

## Finding `SERVER_URL` & Opening Port 8000 on Windows

1. Find your laptop's LAN IPv4 address:
   ```powershell
   .\scripts\show_ip.ps1
   ```
   Copy the printed `http://<YOUR_IPV4>:8000` URL.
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
   - Set `WIFI_SSID` and `WIFI_PASSWORD` (2.4 GHz Wi-Fi; ESP32 does not support 5 GHz).
   - Set `SERVER_URL` to `http://<YOUR_LAPTOP_IPV4>:8000`.
   - Set `API_KEY` and `DEVICE_ID` (default `"ESP32-NODE-01"`).
2. Open `firmware/ARAN_ESP32/ARAN_ESP32.ino` in Arduino IDE.
3. Select **Tools → Board → esp32 → ESP32 Dev Module** and choose your COM port.
4. Click **Upload**.
5. Open **Serial Monitor** at `115200` baud:
   - Type `cal` to print raw ADC values for soil, rain, and turbidity every `500 ms` for `30 s`, then update `SOIL_DRY/WET`, `RAIN_DRY/WET`, and `TURB_CLEAR/MUDDY` at the top of `ARAN_ESP32.ino`.
   - Type `rebase` to re-capture the current MPU6050 orientation as `0°` tilt.

## AP Fallback Mode

If the ESP32 cannot connect to Wi-Fi within `15 s` at boot, it automatically starts a local Access Point:
- **SSID:** `ARAN`
- **Password:** `aran1234`
- **Fallback Dashboard URL:** `http://192.168.4.1`
