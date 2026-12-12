# Mentor & Viva Q&A (25 Questions)

### Hardware & Sensors

1. **Why did you choose ESP32 instead of Arduino Uno?**
   ESP32 has built-in Wi-Fi, dual-core 240 MHz processing, 12-bit ADCs (`0–4095`), and plenty of RAM/flash to handle I2C sensors, OLED, HTTP POSTs, and an AP fallback web server on one chip.

2. **Why are soil, rain, and turbidity connected specifically to GPIOs 34, 35, and 32?**
   Because those three pins belong to **ADC1**. On the ESP32, **ADC2** pins cannot be used reliably while Wi-Fi is active.

3. **What is the resolution of the ESP32 ADC and how do you convert it to percentage?**
   12-bit (`0–4095`). We average 8 samples per reading and linearly map `[DRY/CLEAR .. WET/MUDDY]` to `0%–100%`, clamping out-of-range values.

4. **Why did you read the MPU6050 using raw I2C instead of a library?**
   Writing `0x00` to register `0x6B` and reading 6 bytes from `0x3B` via `Wire.h` avoids third-party library bloat, saves flash, and lets us handle transient I2C errors without blocking.

5. **How is the tilt angle calculated?**
   At boot, the ESP32 averages 16 accelerometer readings as a normalized 3D baseline vector. During operation, it computes the angle between the current gravity vector and the baseline using `acos(dot(v, baseline))`, clamped to `0°–90°`.

6. **How do SSD1306 OLED and MPU6050 share the same GPIO 21/22 pins?**
   I2C is a multi-device bus. The OLED uses address `0x3C` and the MPU6050 uses `0x68`, so both communicate on SDA=21 and SCL=22 without conflict.

7. **Why do you use `INPUT_PULLUP` on the mute button (GPIO 13)?**
   `INPUT_PULLUP` enables the ESP32's internal pull-up resistor, keeping the pin `HIGH` until pressed to `GND`, avoiding an external resistor and floating noise.

8. **What happens if Wi-Fi goes down in the field?**
   The ESP32 hardware safety path (`250 ms` sampling, LEDs, OLED, `50 ms` `Ticker` buzzer/mute button) keeps running non-blocking. If no known/saved network connects within `15 s` at boot, it starts the `ARAN-Setup` captive portal (`192.168.4.1`) to configure new credentials or switch to the offline `ARAN` sensor dashboard AP.

### Machine Learning

9. **Why did you choose Random Forest over a single Decision Tree or deep neural network?**
   Random Forest handles non-linear sensor combinations cleanly, resists noise better than a single tree, requires no feature scaling, trains in under 1 second on tabular data, and provides built-in feature importance.

10. **What are the four input features and three output classes?**
    Inputs: `soil` (%), `rain` (%), `tilt` (degrees), `turb` (%). Outputs: `NORMAL`, `WATCH`, `DANGER`.

11. **Why is your dataset synthetic, and is 96.8% accuracy real-world proof?**
    No public dataset matched our exact 4-sensor setup, so `ml/train.py` generates 2,000 synthetic samples with 3.5% label noise. The `96.8%` test accuracy validates the software pipeline, not physical slope safety—real deployment requires field data collection and retraining.

12. **How do you prevent class imbalance bias in training?**
    We use `stratify=dataset["label"]` during the `80/20` train-test split and `class_weight="balanced"` in `RandomForestClassifier`.

13. **Why does the ESP32 run local threshold rules while FastAPI runs Random Forest?**
    Local threshold rules give instant, offline edge safety on the ESP32 (`SAFE` / `WARNING` / `DANGER`), while FastAPI runs the full Random Forest model for probabilistic classification (`p_normal`, `p_watch`, `p_danger`) and logging.

### Backend, Database & Cloud

14. **Why did you choose FastAPI over Flask?**
    FastAPI provides automatic Pydantic request validation (`0–100%`, `0–90°`), interactive Swagger docs (`/docs`), built-in `BackgroundTasks`, and high performance.

15. **Why store data in SQLite locally AND mirror to Supabase?**
    SQLite (`aran.db`) guarantees zero data loss if internet drops, while Supabase provides cloud Postgres storage and Realtime WebSocket updates for remote monitoring.

16. **How do you stay within Supabase's free Spark/Starter quota?**
    `latest` is upserted once per reading (1 row per device), while `readings` inserts are throttled to at most once every `5 seconds` per device.

17. **What prevents 100 spam alerts during a sustained landslide event?**
    `_should_create_alert()` enforces a **30-second per-device cooldown** in SQLite before creating a new `DANGER` alert row, which also throttles Supabase `alerts` inserts and Telegram messages.

18. **Why do Supabase and Telegram calls run inside `BackgroundTasks`?**
    If the internet or cloud service is slow/down, `POST /api/readings` still responds in milliseconds with `201 Created`, and errors are caught and logged as short warnings.

19. **How does the dashboard work in Cloud Mode without polling the local laptop?**
    In Cloud Mode, the browser uses `supabase-js` v2 with the public Publishable key to fetch initial data and subscribe to Supabase Realtime changes on `latest` and `alerts`.

20. **How do you protect API keys and credentials in the repository?**
    All secrets live in `.env`, `secrets/`, and git-ignored `firmware/ARAN_ESP32/secrets.h`. Only `.env.example`, `secrets.h.example`, and public client keys are committed; `POST /api/readings` requires `X-API-Key` when `API_KEY` is set, and `POST /api/telegram/test` requires `X-API-Key` for non-local clients while permitting direct localhost dashboard tests.

### Operations & Testing

21. **How does the dashboard detect a disconnected ESP32?**
    If the newest reading timestamp is older than `5 s` (local mode) or `10 s` (cloud mode), the UI marks `NODE_01` `OFFLINE`, greys out sensor cards/dials, and stops wire packet animations.

22. **How do you calibrate sensors when moving to a new soil or water sample?**
    Send `cal` over Serial (`115200` baud) to print raw 12-bit ADC values every `500 ms` for `30 s`, then update `SOIL_DRY/WET`, `RAIN_DRY/WET`, and `TURB_CLEAR/MUDDY`.

23. **How do you reset the MPU6050 `0°` reference after mounting the hardware?**
    Send `rebase` over Serial or press the ESP32 `EN/RST` button while holding the sensor at its resting slope angle.

24. **How do you test the backend without real hardware?**
    Using `simulator/simulate.py` (which cycles `NORMAL` → `WATCH` → `DANGER` every 30 s), **DEMO MODE** in the dashboard header, and 22 `pytest` tests covering unmocked ML integration, API validation, alert throttling, simulator phases, Supabase export, and mocked cloud/Telegram clients.

25. **What future improvements would you make for real deployment?**
    Add solar + LiFePO4 battery with deep-sleep duty cycling, LoRaWAN/GSM backhaul where Wi-Fi is unavailable, weatherproof IP65 enclosures, and retraining the Random Forest on multi-month physical testbed readings.
