"""Send simulated sensor readings to the local or deployed ARAN API."""

import argparse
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

DEFAULT_BASE_URL = "http://127.0.0.1:8000"
DEVICE_ID = "ESP32-SIM-01"
API_KEY = os.getenv("API_KEY", "").strip()


def resolve_readings_url(base_or_endpoint: str) -> str:
    """Normalize a base URL or full endpoint into `<base>/api/readings`."""
    clean = (base_or_endpoint or DEFAULT_BASE_URL).strip().rstrip("/")
    if clean.endswith("/api/readings"):
        return clean
    return f"{clean}/api/readings"


def _build_opener(api_url: str) -> urllib.request.OpenerDirector:
    """Bypass environment HTTP proxies when posting to loopback addresses."""
    host = urllib.parse.urlparse(api_url).hostname or ""
    if host in {"127.0.0.1", "localhost", "::1"}:
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return urllib.request.build_opener()


def sensor_sample(step: int, device_id: str = DEVICE_ID) -> dict:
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
        "device_id": device_id,
        "soil": round(min(100, max(0, soil)), 2),
        "rain": round(min(100, max(0, rain)), 2),
        "tilt": round(min(90, max(0, tilt)), 2),
        "turb": round(min(100, max(0, turb)), 2),
        "free_heap": 196608 - (step % 5) * 512,
        "uptime_s": step,
        "rssi": -54 - (step % 4),
    }


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="ARAN ESP32 sensor stream simulator")
    parser.add_argument(
        "--url",
        default=DEFAULT_BASE_URL,
        help="Backend base URL or /api/readings URL (e.g. https://<app>.onrender.com)",
    )
    parser.add_argument(
        "--device-id",
        default=DEVICE_ID,
        help="Simulated device_id sent in each reading (default: ESP32-SIM-01)",
    )
    parser.add_argument(
        "--interval",
        type=float,
        default=1.0,
        help="Seconds between readings (default: 1.0)",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    args = parse_args(argv)
    api_url = resolve_readings_url(args.url)
    print(f"Sending simulated sensor data to {api_url} (Ctrl+C to stop)", flush=True)
    opener = _build_opener(api_url)
    step = 0
    try:
        while True:
            payload = json.dumps(sensor_sample(step, device_id=args.device_id)).encode("utf-8")
            headers = {"Content-Type": "application/json"}
            if API_KEY:
                headers["X-API-Key"] = API_KEY
            request = urllib.request.Request(
                api_url, data=payload, headers=headers, method="POST"
            )
            try:
                with opener.open(request, timeout=15) as response:
                    print(response.read().decode("utf-8"), flush=True)
            except urllib.error.HTTPError as error:
                detail = error.read().decode("utf-8", errors="ignore")
                print(f"HTTP {error.code}: {detail}", flush=True)
            except (urllib.error.URLError, TimeoutError) as error:
                print(f"Could not reach the API: {error}", flush=True)
            step += 1
            time.sleep(max(0.1, args.interval))
    except KeyboardInterrupt:
        print("\nSimulator stopped.", flush=True)


if __name__ == "__main__":
    main()
