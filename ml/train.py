"""Generate a clearly synthetic starter dataset and train the risk classifier."""

import csv
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import RandomForestClassifier
from sklearn.metrics import accuracy_score, confusion_matrix
from sklearn.model_selection import train_test_split

ROOT = Path(__file__).resolve().parent
DATA_PATH = ROOT / "data.csv"
MODEL_PATH = ROOT / "model.joblib"
FEATURES = ["soil", "rain", "tilt", "turb"]
LABELS = ["NORMAL", "WATCH", "DANGER"]


def classify_sample(soil: float, rain: float, tilt: float, turb: float) -> str:
    """Risk rules for the synthetic starter set; replace with experiment labels."""
    danger = (
        (rain >= 78 and soil >= 72)
        or (tilt >= 16 and (rain >= 48 or soil >= 78))
        or (turb >= 78 and rain >= 62)
        or (rain >= 92 and soil >= 62)
    )
    if danger:
        return "DANGER"
    watch = (
        rain >= 55
        or soil >= 68
        or tilt >= 7
        or turb >= 58
        or (rain >= 42 and soil >= 60)
    )
    return "WATCH" if watch else "NORMAL"


def generate_synthetic_dataset(rows: int = 2000, seed: int = 42) -> pd.DataFrame:
    """Create reproducible sensor-like values with a small amount of label noise."""
    rng = np.random.default_rng(seed)
    samples = []
    for index in range(rows):
        scenario = index % 4
        if scenario == 0:  # ordinary dry conditions
            soil, rain = rng.normal(36, 16), rng.beta(1.4, 6) * 100
            tilt, turb = rng.exponential(1.4), rng.beta(1.5, 6) * 100
        elif scenario == 1:  # wet season / heavy rain
            soil, rain = rng.normal(76, 14), rng.normal(76, 15)
            tilt, turb = rng.gamma(2.2, 2.0), rng.normal(62, 18)
        elif scenario == 2:  # slope movement event
            soil, rain = rng.normal(72, 17), rng.normal(56, 22)
            tilt, turb = rng.normal(17, 7), rng.normal(66, 20)
        else:  # mixed transition and runoff observations
            soil, rain = rng.normal(55, 22), rng.normal(48, 25)
            tilt, turb = rng.gamma(2.5, 2.7), rng.normal(48, 24)

        values = [
            float(np.clip(soil, 0, 100)),
            float(np.clip(rain, 0, 100)),
            float(np.clip(tilt, 0, 45)),
            float(np.clip(turb, 0, 100)),
        ]
        label = classify_sample(*values)
        # A small number of borderline readings carry realistic label uncertainty.
        if rng.random() < 0.035:
            label = rng.choice(LABELS)
        samples.append([*values, label])
    return pd.DataFrame(samples, columns=[*FEATURES, "label"])


def write_synthetic_dataset(path: Path = DATA_PATH, rows: int = 2000) -> pd.DataFrame:
    dataset = generate_synthetic_dataset(rows=rows)
    with path.open("w", newline="", encoding="utf-8") as file:
        file.write("# SYNTHETIC STARTER DATASET: generated from illustrative rules and noise; not field measurements.\n")
        dataset.to_csv(file, index=False, quoting=csv.QUOTE_MINIMAL)
    return dataset


def train() -> dict:
    """Train, report evaluation metrics, and save the model and metadata."""
    if not DATA_PATH.exists():
        write_synthetic_dataset()
    dataset = pd.read_csv(DATA_PATH, comment="#")
    missing = set([*FEATURES, "label"]) - set(dataset.columns)
    if missing:
        raise ValueError(f"Dataset is missing required columns: {', '.join(sorted(missing))}")
    x_train, x_test, y_train, y_test = train_test_split(
        dataset[FEATURES],
        dataset["label"],
        test_size=0.2,
        random_state=42,
        stratify=dataset["label"],
    )
    model = RandomForestClassifier(
        n_estimators=180, max_depth=12, min_samples_leaf=2, random_state=42, class_weight="balanced"
    )
    model.fit(x_train, y_train)
    predicted = model.predict(x_test)
    accuracy = float(accuracy_score(y_test, predicted))
    cm = confusion_matrix(y_test, predicted, labels=LABELS)
    importance = {
        feature: float(value)
        for feature, value in zip(FEATURES, model.feature_importances_)
    }
    artifact = {
        "model": model,
        "model_type": "Random Forest Classifier",
        "accuracy": accuracy,
        "confusion_matrix": [[int(cell) for cell in row] for row in cm],
        "confusion_labels": list(LABELS),
        "train_rows": int(len(x_train)),
        "test_rows": int(len(x_test)),
        "feature_importance": importance,
        "classes": [str(label) for label in model.classes_],
        "dataset_note": "Synthetic starter data generated from illustrative rules with label noise.",
    }
    joblib.dump(artifact, MODEL_PATH)
    print(f"Training rows: {len(x_train)} | Test rows: {len(x_test)}")
    print(f"Accuracy: {accuracy:.3f}")
    print("Confusion matrix (rows=true, columns=predicted; labels=NORMAL, WATCH, DANGER):")
    print(cm)
    print("Feature importance:")
    for feature, value in sorted(importance.items(), key=lambda item: item[1], reverse=True):
        print(f"  {feature}: {value:.3f}")
    print(f"Saved model: {MODEL_PATH}")
    return artifact


if __name__ == "__main__":
    if not DATA_PATH.exists():
        write_synthetic_dataset()
        print(f"Generated {DATA_PATH} with 2,000 synthetic rows.")
    train()
