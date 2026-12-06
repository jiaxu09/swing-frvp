#!/usr/bin/env python3
"""
Detect classic top/bottom reversal structures from OHLCV klines.

Approach (trigger-centric, more robust than pivot-window matching):
  1. Compute rolling volume z-score for every bar.
  2. For each bar with z-score >= z_thresh ("anomaly bar"):
       - TOP candidate: look back `lookback` bars for the highest high
         reached before/at this bar (recent swing high). If this bar (or
         one of the next `confirm_bars`) closes meaningfully below that
         recent high and is followed by lower highs/lows -> TOP.
       - BOTTOM candidate: look back for the lowest low reached before/at
         this bar (recent swing low). If this bar marks a low that holds
         and is followed by higher highs/lows -> BOTTOM.
  3. De-duplicate overlapping events, keep the most extreme per cluster.

Usage:
    python3 detect_reversal_structures.py <klines_json_path> [options]

Input JSON: list of {time, open, high, low, close, volume}; time = epoch ms (UTC).
"""
import json
import argparse
import statistics
import datetime


def load_klines(path):
    with open(path) as f:
        data = json.load(f)
    data.sort(key=lambda k: k['time'])
    return data


def volume_zscores(klines, lookback=20):
    vols = [k['volume'] for k in klines]
    z = [0.0] * len(vols)
    for i in range(len(vols)):
        start = max(0, i - lookback)
        window = vols[start:i]
        if len(window) < 3:
            continue
        mu = statistics.mean(window)
        sd = statistics.pstdev(window) or 1e-9
        z[i] = (vols[i] - mu) / sd
    return z


def detect_structures(klines, z_thresh=2.0, lookback=12, confirm_bars=3, min_retrace_pct=0.015):
    z = volume_zscores(klines, lookback=20)
    events = []
    L = len(klines)

    for i in range(lookback, L):
        if z[i] < z_thresh:
            continue

        window_highs = [klines[j]['high'] for j in range(max(0, i - lookback), i + 1)]
        recent_high = max(window_highs)
        recent_high_idx = max(range(max(0, i - lookback), i + 1), key=lambda j: klines[j]['high'])
        bar = klines[i]
        is_bear_bar = bar['close'] < bar['open']
        drop_pct = (recent_high - bar['close']) / recent_high
        if is_bear_bar and drop_pct >= min_retrace_pct and recent_high_idx <= i:
            end = min(i + 1 + confirm_bars, L)
            confirmed = all(klines[j]['high'] <= recent_high for j in range(i, end))
            if confirmed:
                events.append({
                    'type': 'TOP',
                    'pivot_index': recent_high_idx,
                    'pivot_time': klines[recent_high_idx]['time'],
                    'pivot_price': recent_high,
                    'trigger_index': i,
                    'trigger_time': bar['time'],
                    'trigger_close': bar['close'],
                    'drop_pct': round(drop_pct * 100, 2),
                    'volume_z': round(z[i], 2),
                })

        window_lows = [klines[j]['low'] for j in range(max(0, i - lookback), i + 1)]
        recent_low = min(window_lows)
        makes_new_low = bar['low'] <= recent_low * 1.0005
        if makes_new_low:
            end = min(i + 1 + confirm_bars, L)
            held = all(klines[j]['low'] >= recent_low * (1 - 0.003) for j in range(i, end))
            if held:
                events.append({
                    'type': 'BOTTOM',
                    'pivot_index': i,
                    'pivot_time': bar['time'],
                    'pivot_price': bar['low'],
                    'trigger_index': i,
                    'trigger_time': bar['time'],
                    'trigger_close': bar['close'],
                    'volume_z': round(z[i], 2),
                })

    events.sort(key=lambda e: e['trigger_index'])
    deduped = []
    for e in events:
        if deduped and deduped[-1]['type'] == e['type'] and e['trigger_index'] - deduped[-1]['trigger_index'] <= lookback:
            if e['volume_z'] > deduped[-1]['volume_z']:
                deduped[-1] = e
        else:
            deduped.append(e)

    filtered = []
    continuation_window = lookback * 2
    last_top = None
    last_bottom = None
    for e in deduped:
        if e['type'] == 'TOP':
            if (last_top is not None
                    and e['trigger_index'] - last_top['index'] <= continuation_window
                    and e['pivot_price'] <= last_top['price']):
                continue
            last_top = {'price': e['pivot_price'], 'index': e['trigger_index']}
            filtered.append(e)
        else:
            if (last_bottom is not None
                    and e['trigger_index'] - last_bottom['index'] <= continuation_window
                    and e['pivot_price'] >= last_bottom['price']):
                continue
            last_bottom = {'price': e['pivot_price'], 'index': e['trigger_index']}
            filtered.append(e)
    return filtered


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('path')
    ap.add_argument('--zthresh', type=float, default=2.0)
    ap.add_argument('--lookback', type=int, default=12)
    ap.add_argument('--confirm', type=int, default=3)
    ap.add_argument('--min-retrace-pct', type=float, default=0.015)
    ap.add_argument('--tz-offset-hours', type=float, default=13.0)
    args = ap.parse_args()

    klines = load_klines(args.path)
    events = detect_structures(
        klines,
        z_thresh=args.zthresh,
        lookback=args.lookback,
        confirm_bars=args.confirm,
        min_retrace_pct=args.min_retrace_pct,
    )

    if not events:
        print("No structures detected with current thresholds.")
        return

    for e in events:
        t_pivot = datetime.datetime.fromtimestamp(e['pivot_time'] / 1000, tz=datetime.timezone.utc) + datetime.timedelta(hours=args.tz_offset_hours)
        t_trigger = datetime.datetime.fromtimestamp(e['trigger_time'] / 1000, tz=datetime.timezone.utc) + datetime.timedelta(hours=args.tz_offset_hours)
        extra = f" drop={e['drop_pct']}%" if 'drop_pct' in e else ""
        print(f"[{e['type']}] pivot {t_pivot.strftime('%m-%d %H:%M')} @ {e['pivot_price']:.2f}  "
              f"-> trigger {t_trigger.strftime('%m-%d %H:%M')} close={e['trigger_close']:.2f} "
              f"vol_z={e['volume_z']}{extra}")


if __name__ == '__main__':
    main()
