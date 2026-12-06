# Sensor Calibration Guide

Every analog sensor module varies slightly depending on supply voltage, probe spacing, and soil/water composition. Calibrating raw 12-bit ESP32 ADC values (`0` to `4095`) ensures `0%` and `100%` match your actual hardware before you demo or collect training data.

## 1. Using the Serial `"cal"` Command

1. Flash `firmware/ARAN_ESP32/ARAN_ESP32.ino` to the ESP32.
2. Open **Arduino Serial Monitor** at **`115200` baud** (Line ending: **Newline**).
3. Type **`cal`** and press Enter.
4. The ESP32 prints raw averaged ADC values every `500 ms` for `30 s`:
   ```text
   RAW ADC -> Soil: 3185 | Rain: 4092 | Turb: 3150
   ```

## 2. Measuring Each Sensor

### A. Capacitive Soil Moisture Sensor (GPIO 34)
1. **Dry baseline (`SOIL_DRY`):** Hold the sensor completely dry in open air (or dry sand/soil). Wait ~5 seconds for readings to settle and note the value (typically `~3000–3400`).
2. **Wet baseline (`SOIL_WET`):** Dip the sensing probe up to the marked line in a glass of water (keep the top electronics dry!). Note the settled reading (typically `~1200–1600`).

### B. Rain Sensor Plate (GPIO 35)
1. **Dry baseline (`RAIN_DRY`):** Wipe the rain detection board completely dry. Note the reading (typically `~4090–4095`).
2. **Wet baseline (`RAIN_WET`):** Cover the sensor plate generously with water droplets or mist. Note the settled reading (typically `~900–1500`).

### C. Turbidity Sensor (GPIO 32)
1. **Clear water (`TURB_CLEAR`):** Place the optical probe in a glass of clean tap water and wait for bubbles to clear. Note the reading (typically `~2800–3400`).
2. **Muddy water (`TURB_MUDDY`):** Stir soil/clay into the glass until murky and opaque. Note the reading (typically `~900–1500`).

> **Note:** Check your turbidity module's voltage output. If powered from `5 V`, use a resistor voltage divider so GPIO 32 never receives more than `3.3 V`.

### D. MPU6050 Tilt Baseline (I2C `0x68`, GPIO 21/22)
- At boot, the ESP32 averages 16 accelerometer samples and saves the starting slope orientation as **`0.0°`** (`storeTiltBaseline()`).
- If you move or re-mount the breadboard/enclosure after powering on, type **`rebase`** in the Serial Monitor (at `115200` baud) to re-capture the current resting angle as `0.0°`.

## 3. Where to Put the Numbers

Open `firmware/ARAN_ESP32/ARAN_ESP32.ino` and update lines **40–45**:

```cpp
constexpr int SOIL_DRY   = 3200; // Replace with your dry air ADC reading
constexpr int SOIL_WET   = 1400; // Replace with your water/saturated ADC reading
constexpr int RAIN_DRY   = 4095; // Replace with your dry plate ADC reading
constexpr int RAIN_WET   = 1200; // Replace with your wet plate ADC reading
constexpr int TURB_CLEAR = 3200; // Replace with your clear water ADC reading
constexpr int TURB_MUDDY = 1200; // Replace with your muddy water ADC reading
```

Re-upload the sketch to the ESP32 and verify that resting dry/clear conditions read close to `0%–10%` and wet/muddy conditions reach `80%–100%` on the OLED and dashboard.
