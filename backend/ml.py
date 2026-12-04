"""Load the trained classifier once and provide prediction/model details."""

from functools import lru_cache

import joblib
import pandas as pd

from backend.config import MODEL_PATH

FEATURES = ["soil", "rain", "tilt", "turb"]
DEFAULT_CLASSES = ["NORMAL", "WATCH", "DANGER"]


@lru_cache(maxsize=1)
def _load_artifact() -> dict:
    if not MODEL_PATH.is_file():
        raise RuntimeError(
            f"Model artifact not found at {MODEL_PATH}. Run `python -m ml.train` first."
        )
    artifact = joblib.load(MODEL_PATH)
    if not isinstance(artifact, dict) or "model" not in artifact:
        raise RuntimeError(f"Model artifact at {MODEL_PATH} has an unsupported format.")
    return artifact


def predict_probabilities(soil: float, rain: float, tilt: float, turb: float) -> dict[str, float]:
    """Return class probabilities keyed by NORMAL, WATCH, and DANGER."""
    artifact = _load_artifact()
    model = artifact["model"]
    values = pd.DataFrame([[soil, rain, tilt, turb]], columns=FEATURES)
    probs = model.predict_proba(values)[0]
    mapped = {str(label): float(prob) for label, prob in zip(model.classes_, probs)}
    return {label: mapped.get(label, 0.0) for label in DEFAULT_CLASSES}


def predict_risk(soil: float, rain: float, tilt: float, turb: float) -> tuple[str, float]:
    """Return the predicted risk label and its class probability."""
    probs = predict_probabilities(soil, rain, tilt, turb)
    best_label = max(probs, key=probs.get)
    return best_label, float(probs[best_label])


def get_model_info() -> dict:
    """Return training metrics stored alongside the fitted classifier."""
    artifact = _load_artifact()
    return {
        "model_type": artifact["model_type"],
        "accuracy": artifact["accuracy"],
        "confusion_matrix": artifact.get("confusion_matrix"),
        "confusion_labels": artifact.get("confusion_labels", DEFAULT_CLASSES),
        "train_rows": artifact.get("train_rows"),
        "test_rows": artifact.get("test_rows"),
        "feature_importance": artifact["feature_importance"],
        "features": FEATURES,
        "classes": artifact["classes"],
        "dataset_note": artifact["dataset_note"],
    }
