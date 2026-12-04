"""Send one simulated sensor reading per second to the local ARAN API."""

import json
import math
import time
import urllib.error
import urllib.request

API_URL = "http://127.0.0.1:8000/api/readings"
DEVICE_ID = "ESP32-SIM-01"


def sensor_sample(step: int) -> dict:
    """Cycle through a normal day, heavy rain, and a slope movement event."""
    phase = (step // 25) % 3
    within_phase = step % 25
    if phase == 0:
        soil, rain, tilt, turb = (
            34 + 4 * math.sin(within_phase / 4),
            8 + 4 * math.sin(within_phase / 5),
            0.4 + 0.2 * abs(math.sin(within_phase / 3)),
            12 + 5 * math.sin(within_phase / 4),
        )
    elif phase == 1:
        soil, rain, tilt, turb = (
            72 + 8 * math.sin(within_phase / 5),
            82 + 10 * math.sin(within_phase / 4),
            3 + within_phase * 0.25,
            68 + 12 * math.sin(within_phase / 5),
        )
    else:
        soil, rain, tilt, turb = (
            78 + 5 * math.sin(within_phase / 4),
            66 + 8 * math.sin(within_phase / 5),
            13 + within_phase * 0.45,
            76 + 8 * math.sin(within_phase / 4),
        )
    return {
        "device_id": DEVICE_ID,
        "soil": round(min(100, max(0, soil)), 2),
        "rain": round(min(100, max(0, rain)), 2),
        "tilt": round(min(90, max(0, tilt)), 2),
        "turb": round(min(100, max(0, turb)), 2),
    }


def main() -> None:
    print(f"Sending simulated sensor data to {API_URL} (Ctrl+C to stop)")
    step = 0
    while True:
        payload = json.dumps(sensor_sample(step)).encode("utf-8")
        request = urllib.request.Request(
            API_URL, data=payload, headers={"Content-Type": "application/json"}, method="POST"
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                print(response.read().decode("utf-8"))
        except (urllib.error.URLError, TimeoutError) as error:
            print(f"Could not reach the API: {error}")
        step += 1
        time.sleep(1)


if __name__ == "__main__":
    main()
