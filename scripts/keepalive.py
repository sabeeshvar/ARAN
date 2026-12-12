"""Ping ARAN's /api/health endpoint every 10 minutes to keep Render free tier warm."""

import argparse
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

DEFAULT_INTERVAL_SEC = 600.0


def resolve_health_url(base_or_endpoint: str) -> str:
    """Normalize a base URL or full endpoint into `<base>/api/health`."""
    clean = base_or_endpoint.strip().rstrip("/")
    if not clean:
        raise ValueError("Target URL must not be empty")
    if clean.endswith("/api/health"):
        return clean
    return f"{clean}/api/health"


def _build_opener(target_url: str) -> urllib.request.OpenerDirector:
    """Bypass environment HTTP proxies when pinging loopback addresses."""
    host = urllib.parse.urlparse(target_url).hostname or ""
    if host in {"127.0.0.1", "localhost", "::1"}:
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return urllib.request.build_opener()


def ping_health(health_url: str, timeout: float = 30.0) -> tuple[int | None, str]:
    """Perform one GET /api/health request and return (status_code, short_detail)."""
    opener = _build_opener(health_url)
    request = urllib.request.Request(health_url, method="GET")
    try:
        with opener.open(request, timeout=timeout) as response:
            body = response.read().decode("utf-8", errors="replace").strip()
            return response.status, body
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace").strip()
        return error.code, detail
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        return None, str(error)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Ping ARAN /api/health periodically (default: every 10 minutes)"
    )
    parser.add_argument(
        "url",
        help="Deployed service base URL or health endpoint (e.g. https://<app>.onrender.com)",
    )
    parser.add_argument(
        "--interval",
        type=float,
        default=DEFAULT_INTERVAL_SEC,
        help="Seconds between pings (default: 600 = 10 minutes)",
    )
    parser.add_argument(
        "--once",
        action="store_true",
        help="Ping once and exit (status 0 if HTTP 200, 1 otherwise)",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    health_url = resolve_health_url(args.url)
    interval = max(10.0, args.interval)
    print(
        f"Keepalive started for {health_url} every {int(interval)} s (Ctrl+C to stop)",
        flush=True,
    )
    try:
        while True:
            ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
            status, detail = ping_health(health_url)
            if status == 200:
                print(f"[{ts}] OK (200): {detail}", flush=True)
            else:
                print(f"[{ts}] WARN ({status}): {detail}", flush=True)
            if args.once:
                return 0 if status == 200 else 1
            time.sleep(interval)
    except KeyboardInterrupt:
        print("\nKeepalive stopped.", flush=True)
        return 0


if __name__ == "__main__":
    sys.exit(main())
