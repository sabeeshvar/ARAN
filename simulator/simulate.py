"""Send one simulated sensor reading per second to the local ARAN API."""

import json
import math
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from dotenv import load_dotenv

PROJECT_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(PROJECT_ROOT / ".env")

API_URL = "http://127.0.0.1:8000/api/readings"
DEVICE_ID = "ESP32-SIM-01"
API_KEY = os.getenv("API_KEY", "").strip()


def _build_opener() -> urllib.request.OpenerDirector:
    """Bypass environment HTTP proxies when posting to loopback addresses."""
    host = urllib.parse.urlparse(API_URL).hostname or ""
    if host in {"127.0.0.1", "localhost", "::1"}:
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return urllib.request.build_opener()


def sensor_sample(step: int) -> dict:
    """Cycle through NORMAL, WATCH, and DANGER conditions over ~30 seconds."""
    phase = (step // 10) % 3
    within_phase = step % 10
    if phase == 0:  # Normal slope conditions
        soil, rain, tilt, turb = (
            34 + 4 * math.sin(within_phase / 3),
            8 + 4 * math.sin(within_phase / 4),
            0.4 + 0.2 * abs(math.sin(within_phase / 3)),
            12 + 5 * math.sin(within_phase / 3),
        )
    elif phase == 1:  # Heavy rain / WATCH conditions
        soil, rain, tilt, turb = (
            65 + 4 * math.sin(within_phase / 3),
            64 + 6 * math.sin(within_phase / 3),
            4.0 + within_phase * 0.25,
            60 + 6 * math.sin(within_phase / 3),
        )
    else:  # Slope movement / DANGER conditions
        soil, rain, tilt, turb = (
            82 + 4 * math.sin(within_phase / 3),
            85 + 6 * math.sin(within_phase / 3),
            15 + within_phase * 0.5,
            80 + 6 * math.sin(within_phase / 3),
        )
    return {
        "device_id": DEVICE_ID,
        "soil": round(min(100, max(0, soil)), 2),
        "rain": round(min(100, max(0, rain)), 2),
        "tilt": round(min(90, max(0, tilt)), 2),
        "turb": round(min(100, max(0, turb)), 2),
        "free_heap": 196608 - (step % 5) * 512,
        "uptime_s": step,
        "rssi": -54 - (step % 4),
    }


def main() -> None:
    print(f"Sending simulated sensor data to {API_URL} (Ctrl+C to stop)", flush=True)
    opener = _build_opener()
    step = 0
    while True:
        payload = json.dumps(sensor_sample(step)).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if API_KEY:
            headers["X-API-Key"] = API_KEY
        request = urllib.request.Request(
            API_URL, data=payload, headers=headers, method="POST"
        )
        try:
            with opener.open(request, timeout=5) as response:
                print(response.read().decode("utf-8"), flush=True)
        except (urllib.error.URLError, TimeoutError) as error:
            print(f"Could not reach the API: {error}", flush=True)
        step += 1
        time.sleep(1)


if __name__ == "__main__":
    main()
