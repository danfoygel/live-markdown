#!/usr/bin/env python3
"""
Pangram AI text detection: a thin client over the REST API.

https://docs.pangram.com/api-reference/ai-detection

Stdlib only (no third-party deps) so it imports cleanly into any script. Auth
is one header, x-api-key, read from PANGRAM_API_KEY in the .env one level up.

The API is asynchronous: POST /task submits text and returns a task_id, then
GET /task/{task_id} is polled until the task reaches STAGE_SUCCESS. detect()
wraps the whole round trip.

Ad-hoc probing from the shell (run from this folder's parent, pangram/):
    set -a && source .env && set +a
    python3 lib/pangram.py detect "Some text to classify..."
    python3 lib/pangram.py detect-file essay.txt
    cat essay.txt | python3 lib/pangram.py detect -
"""

from __future__ import annotations

import json
import os
import random
import sys
import time
import urllib.error
import urllib.request

BASE = "https://text.external-api.pangram.com"


def _request(
    path: str,
    body: dict | None = None,
    method: str = "GET",
    retries: int = 5,
) -> dict:
    """Call a Pangram endpoint and return parsed JSON.

    Retries rate limits (429) and server errors (5xx) with exponential backoff
    + jitter; returns an error dict (never raises) on non-retryable client
    errors so callers can inspect what went wrong.
    """
    key = os.environ.get("PANGRAM_API_KEY")
    if not key:
        return {"error": "PANGRAM_API_KEY not set: paste it into pangram/.env"}

    headers = {"x-api-key": key, "Accept": "application/json"}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode()

    url = BASE + path
    last: dict = {"error": "no attempts made"}
    for attempt in range(retries):
        if attempt:
            time.sleep(min(2**attempt, 20) + random.uniform(0, 1))
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req) as resp:
                return json.loads(resp.read().decode())
        except urllib.error.HTTPError as e:
            text = e.read().decode()[:500]
            last = {"error": f"HTTP {e.code}", "status": e.code, "body": text}
            if e.code not in (429,) and e.code < 500:
                return last
        except (urllib.error.URLError, TimeoutError) as e:
            last = {"error": str(e)}
    return last


# The API's implicit default is a legacy model that misses paraphrased or
# humanized AI text; pangram-4 is the current model (what pangram.com's own
# checker runs). It is an alias whose minor version can move, so a caller that
# stores verdicts to compare later passes a pinned selector ("pangram-4.1") and
# keeps the `version` each result carries. models() lists the selectors
# available to the API key.
DEFAULT_MODEL = "pangram-4"


def models() -> list[str] | None:
    """The model selectors this key can pass to submit(), or None when the
    listing can't be read. Costs nothing."""
    listing = _request("/models").get("models")
    if not isinstance(listing, list):
        return None
    return [str(name) for name in listing]


def submit(
    text: str, public_dashboard_link: bool = False, model: str = DEFAULT_MODEL
) -> dict:
    """Submit text for analysis; returns {"task_id": ...} (or an error dict)."""
    body: dict = {"text": text, "model": model}
    if public_dashboard_link:
        body["public_dashboard_link"] = True
    return _request("/task", body, method="POST")


def result(task_id: str) -> dict:
    """Fetch the current state of a task (may still be processing)."""
    return _request(f"/task/{task_id}")


def detect(
    text: str,
    public_dashboard_link: bool = False,
    timeout_s: float = 120,
    poll_s: float = 2,
    model: str = DEFAULT_MODEL,
) -> dict:
    """Submit text and poll until the task completes; returns the full result.

    The result includes prediction_short ("AI" | "AI-Assisted" | "Human" |
    "Mixed"), fraction_ai / fraction_ai_assisted / fraction_human, and a
    windows[] array of per-segment classifications.
    """
    sub = submit(text, public_dashboard_link=public_dashboard_link, model=model)
    task_id = sub.get("task_id")
    if not task_id:
        return {"error": "submit failed", "response": sub}

    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        res = result(task_id)
        stage = res.get("stage", "")
        if stage == "STAGE_SUCCESS":
            return res
        if stage == "STAGE_FAILED" or "error" in res:
            return {"error": "task failed", "task_id": task_id, "response": res}
        time.sleep(poll_s)
    return {"error": f"timed out after {timeout_s}s", "task_id": task_id}


def summarize(res: dict) -> str:
    """One-paragraph human-readable summary of a completed detect() result."""
    if "error" in res:
        return f"error: {json.dumps(res)}"
    parts = [f"Verdict: {res.get('prediction_short', '?')}"]
    for label, field in [
        ("AI", "fraction_ai"),
        ("AI-assisted", "fraction_ai_assisted"),
        ("human", "fraction_human"),
    ]:
        if field in res:
            parts.append(f"{label}: {res[field]:.0%}")
    windows = res.get("windows") or []
    if windows:
        parts.append(f"{len(windows)} segments analyzed")
    if res.get("dashboard_link"):
        parts.append(f"dashboard: {res['dashboard_link']}")
    return " | ".join(parts)


def _main(argv: list[str]) -> int:
    usage = (
        "usage: pangram.py detect <text|-> | detect-file <path> | "
        "submit <text> | result <task_id>\n"
        "  (detect prints a summary line to stderr and full JSON to stdout;\n"
        "   '-' reads the text from stdin)"
    )
    if len(argv) < 2:
        print(usage, file=sys.stderr)
        return 2
    cmd, args = argv[1], argv[2:]

    if cmd in ("detect", "detect-file"):
        if not args:
            print(usage, file=sys.stderr)
            return 2
        if cmd == "detect-file":
            with open(args[0], encoding="utf-8") as f:
                text = f.read()
        elif args[0] == "-":
            text = sys.stdin.read()
        else:
            text = args[0]
        res = detect(text)
        print(summarize(res), file=sys.stderr)
        print(json.dumps(res, indent=2))
        return 0 if "error" not in res else 1
    if cmd == "submit" and args:
        print(json.dumps(submit(args[0]), indent=2))
        return 0
    if cmd == "result" and args:
        print(json.dumps(result(args[0]), indent=2))
        return 0
    print(usage, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(_main(sys.argv))
