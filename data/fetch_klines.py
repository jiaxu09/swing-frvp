#!/usr/bin/env python3
"""
Fetch past 12 months of 4h, 1d, and 1w klines for all configured symbols in
data/symbols.json and save them atomically under data/<ID>/klines_{4h,1d,1w}.json.

Sources:
  - "binance": Binance Spot /api/v3/klines (4h & 1d direct; 1w aggregated Monday..Sunday UTC)
  - "yahoo":   Yahoo Finance v8 chart API (1h -> aggregated into UTC 4h buckets;
               1d normalized to exchange-date UTC 00:00 -> aggregated Monday..Sunday UTC 1w)

Usage:
    python3 data/fetch_klines.py
    python3 data/fetch_klines.py --symbols BTC,GOLD,NVDA
"""
import argparse
from datetime import datetime, timezone
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from zoneinfo import ZoneInfo

BINANCE_URL = "https://data-api.binance.vision/api/v3/klines"
YAHOO_URL = "https://query1.finance.yahoo.com/v8/finance/chart/{symbol}"
LIMIT = 1000
REQUEST_SLEEP_SEC = 0.25
MAX_RETRIES = 5
MS_PER_DAY = 24 * 3600 * 1000
MS_PER_4H = 4 * 3600 * 1000

INTERVAL_MS = {
    "4h": MS_PER_4H,
    "1d": MS_PER_DAY,
}


def http_get_json(url: str, user_agent: str = "frvp-fetcher/1.0"):
    """Fetch JSON over HTTP(S) with exponential backoff on 429/5xx/timeouts."""
    last_err = None
    for attempt in range(MAX_RETRIES):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": user_agent})
            with urllib.request.urlopen(req, timeout=20) as resp:
                return json.loads(resp.read())
        except urllib.error.HTTPError as e:
            last_err = e
            if e.code == 429 or e.code >= 500:
                wait = min(2 ** attempt, 30)
                print(f"  HTTP {e.code}, retrying in {wait}s ({attempt+1}/{MAX_RETRIES})", file=sys.stderr)
                time.sleep(wait)
                continue
            raise
        except (urllib.error.URLError, TimeoutError) as e:
            last_err = e
            wait = min(2 ** attempt, 30)
            print(f"  network error ({e}), retrying in {wait}s ({attempt+1}/{MAX_RETRIES})", file=sys.stderr)
            time.sleep(wait)
            continue
    raise RuntimeError(f"Failed after {MAX_RETRIES} retries: {last_err}")


def fetch_binance_interval(symbol: str, interval: str, start_ms: int, end_ms: int):
    """Page through Binance Spot klines for [start_ms, end_ms)."""
    out = []
    cursor = start_ms
    while cursor < end_ms:
        params = {
            "symbol": symbol,
            "interval": interval,
            "startTime": str(cursor),
            "endTime": str(end_ms),
            "limit": str(LIMIT),
        }
        rows = http_get_json(f"{BINANCE_URL}?{urllib.parse.urlencode(params)}")
        if not rows:
            break
        for r in rows:
            out.append({
                "time": int(r[0]),
                "open": float(r[1]),
                "high": float(r[2]),
                "low": float(r[3]),
                "close": float(r[4]),
                "volume": float(r[5]),
                "close_time": int(r[6]),
            })
        next_cursor = int(rows[-1][6]) + 1
        if next_cursor <= cursor or len(rows) < LIMIT:
            break
        cursor = next_cursor
        time.sleep(REQUEST_SLEEP_SEC)
    return out


def fetch_yahoo_chart(symbol: str, interval: str, range_str: str = "1y", include_prepost: bool = False):
    """Fetch Yahoo Finance v8 chart JSON for a single symbol/interval."""
    params = {"interval": interval, "range": range_str}
    if include_prepost:
        params["includePrePost"] = "true"
    url = YAHOO_URL.format(symbol=urllib.parse.quote(symbol, safe="")) + "?" + urllib.parse.urlencode(params)
    payload = http_get_json(url, user_agent="Mozilla/5.0")
    result = payload["chart"]["result"][0]
    meta = result["meta"]
    ts_list = result.get("timestamp") or []
    quote = result["indicators"]["quote"][0]
    return meta, ts_list, quote


def yahoo_to_4h(symbol: str, include_prepost: bool):
    """Fetch Yahoo 1h bars (1y) and bucket them into UTC 4h candles."""
    _, ts_list, quote = fetch_yahoo_chart(symbol, "1h", "1y", include_prepost=include_prepost)
    buckets = {}
    for i, ts_sec in enumerate(ts_list):
        o = quote["open"][i]
        h = quote["high"][i]
        l = quote["low"][i]
        c = quote["close"][i]
        v = quote["volume"][i]
        if o is None or h is None or l is None or c is None:
            continue
        t_ms = int(ts_sec) * 1000
        bucket_ms = (t_ms // MS_PER_4H) * MS_PER_4H
        vol = float(v) if v is not None else 0.0
        acc = buckets.get(bucket_ms)
        if acc is None:
            buckets[bucket_ms] = {
                "time": bucket_ms,
                "open": float(o),
                "high": float(h),
                "low": float(l),
                "close": float(c),
                "volume": vol,
                "close_time": bucket_ms + MS_PER_4H - 1,
            }
        else:
            acc["high"] = max(acc["high"], float(h))
            acc["low"] = min(acc["low"], float(l))
            acc["close"] = float(c)
            acc["volume"] += vol
    return [buckets[k] for k in sorted(buckets)]


TARGET_WEEKLY_BARS = 350


def yahoo_to_1d(symbol: str):
    """Fetch Yahoo 1d bars (10y) and normalize each bar to UTC 00:00 of its exchange date."""
    meta, ts_list, quote = fetch_yahoo_chart(symbol, "1d", "10y", include_prepost=False)
    tz_name = meta.get("exchangeTimezoneName") or "UTC"
    tz = ZoneInfo(tz_name)
    by_day = {}
    for i, ts_sec in enumerate(ts_list):
        o = quote["open"][i]
        h = quote["high"][i]
        l = quote["low"][i]
        c = quote["close"][i]
        v = quote["volume"][i]
        if o is None or h is None or l is None or c is None:
            continue
        local_dt = datetime.fromtimestamp(int(ts_sec), tz=timezone.utc).astimezone(tz)
        day_utc_ms = int(datetime(local_dt.year, local_dt.month, local_dt.day, tzinfo=timezone.utc).timestamp() * 1000)
        vol = float(v) if v is not None else 0.0
        # If Yahoo emits a regular + live intraday bar on the same exchange date, merge cleanly
        acc = by_day.get(day_utc_ms)
        if acc is None:
            by_day[day_utc_ms] = {
                "time": day_utc_ms,
                "open": float(o),
                "high": float(h),
                "low": float(l),
                "close": float(c),
                "volume": vol,
                "close_time": day_utc_ms + MS_PER_DAY - 1,
            }
        else:
            acc["high"] = max(acc["high"], float(h))
            acc["low"] = min(acc["low"], float(l))
            acc["close"] = float(c)
            acc["volume"] += vol
    return [by_day[k] for k in sorted(by_day)]


def aggregate_weekly(daily_klines):
    """Aggregate UTC-midnight daily klines into Monday-anchored weekly bars."""
    weeks = {}
    for bar in sorted(daily_klines, key=lambda b: b["time"]):
        dt = datetime.fromtimestamp(bar["time"] / 1000, tz=timezone.utc)
        monday_ms = bar["time"] - dt.weekday() * MS_PER_DAY
        acc = weeks.get(monday_ms)
        if acc is None:
            weeks[monday_ms] = {
                "time": monday_ms,
                "open": bar["open"],
                "high": bar["high"],
                "low": bar["low"],
                "close": bar["close"],
                "volume": bar["volume"],
                "close_time": bar["close_time"],
            }
        else:
            acc["high"] = max(acc["high"], bar["high"])
            acc["low"] = min(acc["low"], bar["low"])
            acc["close"] = bar["close"]
            acc["volume"] += bar["volume"]
            acc["close_time"] = bar["close_time"]
    return [weeks[k] for k in sorted(weeks)]


def write_json_atomic(path: str, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp_path = path + ".tmp"
    with open(tmp_path, "w") as f:
        json.dump(data, f, separators=(",", ":"))
    os.replace(tmp_path, path)


def fetch_symbol(entry: dict, data_dir: str, months: int, to_stdout: bool = False):
    sym_id = entry["id"]
    source = entry["source"]
    raw_sym = entry["symbol"]
    out_dir = os.path.join(data_dir, sym_id)

    end_ms = int(time.time() * 1000)
    start_4h_ms = end_ms - months * 30 * MS_PER_DAY
    # Fetch slightly more than TARGET_WEEKLY_BARS weeks of 1d bars so the
    # Monday-aligned tail has at least TARGET_WEEKLY_BARS full weekly bars.
    start_1d_ms = end_ms - (TARGET_WEEKLY_BARS + 2) * 7 * MS_PER_DAY

    k1h = None
    if source == "binance":
        k4h = fetch_binance_interval(raw_sym, "4h", start_4h_ms, end_ms)
        k1d = fetch_binance_interval(raw_sym, "1d", start_1d_ms, end_ms)
        start_1h_ms = end_ms - 45 * MS_PER_DAY
        k1h = fetch_binance_interval(raw_sym, "1h", start_1h_ms, end_ms)
    elif source == "yahoo":
        k4h = yahoo_to_4h(raw_sym, include_prepost=bool(entry.get("includePrePost", False)))
        time.sleep(REQUEST_SLEEP_SEC)
        k1d = yahoo_to_1d(raw_sym)
        time.sleep(REQUEST_SLEEP_SEC)
    else:
        raise ValueError(f"Unknown source: {source}")

    k1w = aggregate_weekly(k1d)[-TARGET_WEEKLY_BARS:]
    if k1w:
        k1d = [b for b in k1d if b["time"] >= k1w[0]["time"]]

    if to_stdout:
        payload = {"symbol": entry, "klines": {"4h": k4h, "1d": k1d, "1w": k1w}}
        if k1h is not None:
            payload["klines"]["1h"] = k1h
        print(json.dumps(payload, separators=(",", ":")), flush=True)
    else:
        write_json_atomic(os.path.join(out_dir, "klines_4h.json"), k4h)
        write_json_atomic(os.path.join(out_dir, "klines_1d.json"), k1d)
        write_json_atomic(os.path.join(out_dir, "klines_1w.json"), k1w)
        if k1h is not None:
            write_json_atomic(os.path.join(out_dir, "klines_1h.json"), k1h)

    last_4h = datetime.fromtimestamp(k4h[-1]["time"] / 1000, tz=timezone.utc).strftime("%Y-%m-%d %H:%M") if k4h else "N/A"
    log_stream = sys.stderr if to_stdout else sys.stdout
    h1_part = f" 1h={len(k1h):4d}" if k1h is not None else ""
    print(f"  [{sym_id:7s} | {source:7s} {raw_sym:7s}] 4h={len(k4h):4d} 1d={len(k1d):3d} 1w={len(k1w):2d}{h1_part} (last 4h: {last_4h} UTC)", file=log_stream)


def main():
    script_dir = os.path.dirname(os.path.abspath(__file__))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--months", type=int, default=12, help="months back for Binance fetch (default 12)")
    parser.add_argument("--symbols", type=str, default="", help="comma-separated symbol IDs (default: all)")
    parser.add_argument("--outdir", type=str, default=script_dir, help="base data directory")
    parser.add_argument("--stdout", action="store_true", help="emit NDJSON to stdout instead of writing local JSON files")
    args = parser.parse_args()

    with open(os.path.join(args.outdir, "symbols.json"), "r") as f:
        registry = json.load(f)

    wanted = {s.strip() for s in args.symbols.split(",") if s.strip()} if args.symbols else None
    selected = [e for e in registry if wanted is None or e["id"] in wanted]
    if not selected:
        print("No matching symbols in symbols.json", file=sys.stderr)
        sys.exit(1)

    log_stream = sys.stderr if args.stdout else sys.stdout
    print(f"Fetching {len(selected)} symbol(s)...", file=log_stream)
    for entry in selected:
        fetch_symbol(entry, args.outdir, args.months, to_stdout=args.stdout)
    print("Done.", file=log_stream)


if __name__ == "__main__":
    main()
