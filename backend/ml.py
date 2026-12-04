"""Load the trained classifier once and provide prediction/model details."""

from functools import lru_cache

import joblib
import pandas as pd

from backend.config import MODEL_PATH

FEATURES = ["soil", "rain", "tilt", "turb"]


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


def predict_risk(soil: float, rain: float, tilt: float, turb: float) -> tuple[str, float]:
    """Return the predicted risk label and its class probability."""
    artifact = _load_artifact()
    model = artifact["model"]
    values = pd.DataFrame([[soil, rain, tilt, turb]], columns=FEATURES)
    probabilities = model.predict_proba(values)[0]
    best_index = int(probabilities.argmax())
    return str(model.classes_[best_index]), float(probabilities[best_index])


def get_model_info() -> dict:
    """Return training metrics stored alongside the fitted classifier."""
    artifact = _load_artifact()
    return {
        "model_type": artifact["model_type"],
        "accuracy": artifact["accuracy"],
        "feature_importance": artifact["feature_importance"],
        "features": FEATURES,
        "classes": artifact["classes"],
        "dataset_note": artifact["dataset_note"],
    }
