#!/usr/bin/env python3
"""
Detect liquidity traps (bull traps / bear traps): price sweeps above a recent
swing high (or below a recent swing low) to run stops / lure in late
breakout buyers (or panic sellers), then fails to hold and reclaims back
inside the prior range -- usually confirmed by a volume-spiked rejection bar.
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


def detect_liquidity_traps(klines, lookback=20, reclaim_bars=5, z_thresh=1.5, min_sweep_pct=0.0):
    n = len(klines)
    z = volume_zscores(klines, lookback=20)
    events = []

    for i in range(lookback, n):
        bar = klines[i]

        window = klines[max(0, i - lookback):i]
        prior_high = max(k['high'] for k in window)
        prior_high_idx = max(range(max(0, i - lookback), i), key=lambda j: klines[j]['high'])

        if bar['high'] > prior_high * (1 + min_sweep_pct):
            if bar['close'] < prior_high:
                events.append({
                    'type': 'BULL_TRAP', 'level_index': prior_high_idx, 'level_price': prior_high,
                    'level_time': klines[prior_high_idx]['time'], 'sweep_index': i, 'sweep_time': bar['time'],
                    'sweep_extreme': bar['high'], 'reclaim_index': i, 'reclaim_time': bar['time'],
                    'reclaim_close': bar['close'], 'volume_z': z[i], 'note': 'same-bar reclaim',
                })
            else:
                for j in range(i + 1, min(i + 1 + reclaim_bars, n)):
                    if klines[j]['close'] < prior_high and z[j] >= z_thresh:
                        events.append({
                            'type': 'BULL_TRAP', 'level_index': prior_high_idx, 'level_price': prior_high,
                            'level_time': klines[prior_high_idx]['time'], 'sweep_index': i, 'sweep_time': bar['time'],
                            'sweep_extreme': bar['high'], 'reclaim_index': j, 'reclaim_time': klines[j]['time'],
                            'reclaim_close': klines[j]['close'], 'volume_z': z[j], 'note': f'reclaimed bar+{j-i}',
                        })
                        break

        prior_low = min(k['low'] for k in window)
        prior_low_idx = min(range(max(0, i - lookback), i), key=lambda j: klines[j]['low'])

        if bar['low'] < prior_low * (1 - min_sweep_pct):
            if bar['close'] > prior_low:
                events.append({
                    'type': 'BEAR_TRAP', 'level_index': prior_low_idx, 'level_price': prior_low,
                    'level_time': klines[prior_low_idx]['time'], 'sweep_index': i, 'sweep_time': bar['time'],
                    'sweep_extreme': bar['low'], 'reclaim_index': i, 'reclaim_time': bar['time'],
                    'reclaim_close': bar['close'], 'volume_z': z[i], 'note': 'same-bar reclaim',
                })
            else:
                for j in range(i + 1, min(i + 1 + reclaim_bars, n)):
                    if klines[j]['close'] > prior_low and z[j] >= z_thresh:
                        events.append({
                            'type': 'BEAR_TRAP', 'level_index': prior_low_idx, 'level_price': prior_low,
                            'level_time': klines[prior_low_idx]['time'], 'sweep_index': i, 'sweep_time': bar['time'],
                            'sweep_extreme': bar['low'], 'reclaim_index': j, 'reclaim_time': klines[j]['time'],
                            'reclaim_close': klines[j]['close'], 'volume_z': z[j], 'note': f'reclaimed bar+{j-i}',
                        })
                        break

    events.sort(key=lambda e: e['sweep_index'])
    deduped = []
    for e in events:
        if deduped and deduped[-1]['type'] == e['type'] and e['sweep_index'] - deduped[-1]['sweep_index'] <= 3:
            continue
        deduped.append(e)
    return deduped


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('path')
    ap.add_argument('--lookback', type=int, default=20)
    ap.add_argument('--reclaim-bars', type=int, default=5)
    ap.add_argument('--zthresh', type=float, default=1.5)
    ap.add_argument('--min-sweep-pct', type=float, default=0.0)
    ap.add_argument('--tz-offset-hours', type=float, default=13.0)
    ap.add_argument('--year-filter', type=int, default=None)
    args = ap.parse_args()

    klines = load_klines(args.path)
    events = detect_liquidity_traps(
        klines, lookback=args.lookback, reclaim_bars=args.reclaim_bars,
        z_thresh=args.zthresh, min_sweep_pct=args.min_sweep_pct,
    )

    if not events:
        print("No liquidity traps detected with current thresholds.")
        return

    for e in events:
        t_level = datetime.datetime.fromtimestamp(e['level_time'] / 1000, tz=datetime.timezone.utc) + datetime.timedelta(hours=args.tz_offset_hours)
        t_sweep = datetime.datetime.fromtimestamp(e['sweep_time'] / 1000, tz=datetime.timezone.utc) + datetime.timedelta(hours=args.tz_offset_hours)
        t_reclaim = datetime.datetime.fromtimestamp(e['reclaim_time'] / 1000, tz=datetime.timezone.utc) + datetime.timedelta(hours=args.tz_offset_hours)
        if args.year_filter and t_sweep.year != args.year_filter:
            continue
        print(f"[{e['type']}] level {e['level_price']:.0f} @ {t_level.strftime('%Y-%m-%d %H:%M')}  "
              f"-> swept to {e['sweep_extreme']:.0f} @ {t_sweep.strftime('%Y-%m-%d %H:%M')}  "
              f"-> reclaimed @ {t_reclaim.strftime('%Y-%m-%d %H:%M')} close={e['reclaim_close']:.0f} "
              f"vol_z={e['volume_z']:.2f} ({e['note']})")


if __name__ == '__main__':
    main()
