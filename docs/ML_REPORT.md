# Machine Learning Report

## 1. Problem Formulation

ARAN predicts landslide risk from four environmental and structural sensor features measured by the ESP32 field node:

| Feature | Meaning | Unit / Range |
| --- | --- | --- |
| `soil` | Soil moisture saturation | `%` (`0` to `100`) |
| `rain` | Rainfall intensity | `%` (`0` to `100`) |
| `tilt` | Slope angle change from boot baseline (MPU6050) | `degrees` (`0` to `90`) |
| `turb` | Runoff water turbidity | `%` (`0` to `100`) |

**Target Classes (`labels`):**
- `NORMAL` — stable slope conditions
- `WATCH` — elevated moisture, rain, tilt, or runoff requiring close attention
- `DANGER` — critical combination indicating high landslide risk

## 2. Synthetic Starter Dataset (`ml/data.csv`)

Because no multi-week physical landslide event log was available at project start, `ml/train.py` generates a **synthetic starter dataset** of `2,000` rows across four simulated scenarios (`500` rows each):
1. Ordinary dry conditions (`NORMAL`)
2. Wet season / heavy rain (`WATCH` / `DANGER`)
3. Active slope movement (`DANGER`)
4. Mixed transition and runoff observations (`NORMAL` / `WATCH`)

Labels are assigned using domain threshold rules in `classify_sample()` plus `3.5%` random label noise to simulate real-world boundary uncertainty.

> **Important Disclosure:** The accuracy reported below is measured **only on the held-out split of this synthetic dataset (`400` test rows)**. It proves the ML pipeline works end-to-end, **not** that the model is calibrated for real-world field safety. Real-sensor validation requires collecting and labeling physical experiment data.

## 3. Model & Training Setup

- **Algorithm:** `RandomForestClassifier` (`scikit-learn`)
- **Hyperparameters:** `n_estimators=180`, `max_depth=12`, `min_samples_leaf=2`, `class_weight="balanced"`, `random_state=42`
- **Train / Test Split:** `80%` training (`1,600` rows) / `20%` stratified test (`400` rows)
- **Saved Artifact:** `ml/model.joblib` (also exposed at runtime via `GET /api/model-info`; no separate `ml/metrics.json` file is used because all metrics are stored directly inside `ml/model.joblib`)

## 4. Evaluation Metrics (from `ml/model.joblib`)

- **Test Accuracy (Synthetic Hold-out):** `0.9675` (`96.8%`)

### Confusion Matrix (`400` test rows)

| True \ Predicted | `NORMAL` | `WATCH` | `DANGER` |
| --- | ---: | ---: | ---: |
| **`NORMAL`** | 105 | 5 | 1 |
| **`WATCH`** | 2 | 183 | 3 |
| **`DANGER`** | 1 | 1 | 99 |

### Feature Importance

| Feature | Relative Importance |
| --- | ---: |
| `rain` | `0.376` (`37.6%`) |
| `tilt` | `0.250` (`25.0%`) |
| `turb` | `0.193` (`19.3%`) |
| `soil` | `0.180` (`18.0%`) |

## 5. How to Collect Real Data & Retrain

When you run physical slope-tray experiments with your calibrated ESP32 node:

1. **Record Real Sensor Sessions:**
   - Start the backend (`uvicorn backend.main:app --host 0.0.0.0 --port 8000`) and power the calibrated ESP32.
   - Run controlled dry, light-rain, and failure/tilt trials while noting the true condition timestamps.
2. **Export Readings to CSV:**
   - Open `http://127.0.0.1:8000/history` and click **Export CSV** (or download `GET /api/export.csv`).
3. **Prepare `ml/data.csv`:**
   - Keep only the 5 training columns: `soil,rain,tilt,turb,label`.
   - Assign verified ground-truth labels (`NORMAL`, `WATCH`, or `DANGER`) based on your recorded experiment log, and remove the `# SYNTHETIC STARTER DATASET` comment.
4. **Retrain & Validate:**
   ```powershell
   .\venv\Scripts\python.exe ml/train.py
   ```
   - Inspect the newly printed accuracy and confusion matrix, restart the server so `backend/ml.py` reloads `ml/model.joblib`, and verify predictions in the dashboard **Model info** modal.
