#!/usr/bin/env python3
"""
Fetch macro economic calendar from WallstreetCN public API and save US
important events (importance >= 4) atomically to data/calendar_events.json
as a static fallback alongside live browser polling.
"""

from datetime import datetime, timezone
import json
import os
import sys
import time
import urllib.request

WSCN_URL = "https://api-one-wscn.awtmt.com/apiv1/finance/macrodatas?start={start}&end={end}"


def main():
    out_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "calendar_events.json")
    now_sec = int(time.time())
    start_sec = now_sec
    end_sec = now_sec + 7 * 24 * 3600

    url = WSCN_URL.format(start=start_sec, end=end_sec)
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        payload = json.loads(resp.read())

    items = (payload.get("data") or {}).get("items") or []
    events = []
    for ev in items:
        country = ev.get("country") or ""
        importance = int(ev.get("importance") or 0)
        if country != "美国" or importance < 4:
            continue
        pub_sec = ev.get("public_date")
        if not pub_sec or int(pub_sec) <= now_sec:
            continue
        events.append({
            "id": ev.get("id"),
            "title": ev.get("title") or ev.get("event") or "",
            "country": country,
            "time": int(pub_sec) * 1000,
            "importance": importance,
            "actual": ev.get("actual") or "",
            "forecast": ev.get("forecast") or "",
            "previous": ev.get("previous") or "",
            "unit": ev.get("unit") or "",
        })

    events.sort(key=lambda e: e["time"])
    out_payload = {
        "updatedAt": int(datetime.now(timezone.utc).timestamp() * 1000),
        "events": events,
    }
    if "--stdout" in sys.argv:
        print(json.dumps(out_payload, ensure_ascii=False))
        print(f"Fetched {len(events)} US macro events", file=sys.stderr)
        return

    tmp_path = out_path + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(out_payload, f, ensure_ascii=False)
    os.replace(tmp_path, out_path)
    print(f"Saved {len(events)} US macro events -> {out_path}")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"WARNING: calendar fetch failed: {exc}", file=sys.stderr)
        sys.exit(1)
