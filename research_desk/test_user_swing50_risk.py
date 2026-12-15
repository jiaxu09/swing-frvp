#!/usr/bin/env python3
"""
Test ATR trailing stop + thresholded EWMA volatility sizing on the user's
4h pdLeg(50) Swing High/Low high-volume breakout + reclaim strategy.
Strictly evaluated on the first 70% IS split (13,720 bars) @ 10 bps/side.
"""
import math
import numpy as np
from backtester import fetch_binance_klines, evaluate_hypothesis
from db_store import backfill_from_trials_csv
from nightly_research import check_causal
from test_user_swing_strategy import causal_pd_levels


def build_risk_managed_signal(
    klines,
    swing_len=50,
    vol_mult=1.2,
    reclaim_bars=6,
    mode="both",
    atr_stop_mult=0.0,      # 0 = disabled, e.g. 3.0 = 3x ATR14 trailing stop
    use_vol_target=False,
    target_ann_vol=0.35,    # annualized vol target for position scaling (capped at 1.0)
    rebalance_tol=0.20,     # only rebalance weight if |new_w - old_w| > 0.20 (controls turnover)
):
    n = len(klines)
    H = np.array([k["h"] for k in klines], dtype=float)
    L = np.array([k["l"] for k in klines], dtype=float)
    C = np.array([k["c"] for k in klines], dtype=float)
    V = np.array([k["v"] for k in klines], dtype=float)
    sh_arr, sl_arr = causal_pd_levels(klines, swing_len)

    # Causal ATR14 & EWMA volatility (lambda = 0.94)
    atr = np.zeros(n)
    ewma_var = np.zeros(n)
    lam = 0.94
    for i in range(1, n):
        tr = max(H[i] - L[i], abs(H[i] - C[i - 1]), abs(L[i] - C[i - 1]))
        atr[i] = tr if i == 1 else (atr[i - 1] * 13.0 + tr) / 14.0
        r = (C[i] / C[i - 1]) - 1.0
        ewma_var[i] = (r * r) if i == 1 else (lam * ewma_var[i - 1] + (1.0 - lam) * (r * r))

    sig = np.zeros(n)
    dir_pos = 0.0
    cur_w = 0.0
    peak_fav = 0.0
    recent_sl_break = None
    recent_sh_break = None

    for i in range(21, n):
        avg_v = float(np.mean(V[i - 20:i]))
        hi_vol = V[i] > vol_mult * avg_v
        sh = sh_arr[i]
        sl = sl_arr[i]

        # 1. Check ATR trailing stop on existing position before new signals
        if atr_stop_mult > 0 and dir_pos != 0.0:
            if dir_pos > 0:
                peak_fav = max(peak_fav, C[i])
                if C[i] < peak_fav - atr_stop_mult * atr[i]:
                    dir_pos = 0.0
            else:
                peak_fav = min(peak_fav, C[i])
                if C[i] > peak_fav + atr_stop_mult * atr[i]:
                    dir_pos = 0.0

        prev_dir = dir_pos

        # 2. Swing Low break / reclaim
        if sl is not None:
            if recent_sl_break is not None and recent_sl_break[0] != sl:
                recent_sl_break = None
            if L[i] < sl:
                if C[i] > sl:
                    if mode in ("both", "reclaim"):
                        dir_pos = 1.0
                    elif mode == "breakout" and dir_pos == -1.0:
                        dir_pos = 0.0
                    recent_sl_break = None
                else:
                    if recent_sl_break is None:
                        recent_sl_break = (sl, i)
                    if mode in ("both", "breakout") and hi_vol and C[i - 1] >= sl:
                        dir_pos = -1.0
            elif recent_sl_break is not None:
                lvl, bi = recent_sl_break
                if i - bi <= reclaim_bars and C[i] > lvl:
                    if mode in ("both", "reclaim"):
                        dir_pos = 1.0
                    elif mode == "breakout" and dir_pos == -1.0:
                        dir_pos = 0.0
                    recent_sl_break = None
                elif i - bi > reclaim_bars:
                    recent_sl_break = None

        # 3. Swing High break / reclaim
        if sh is not None:
            if recent_sh_break is not None and recent_sh_break[0] != sh:
                recent_sh_break = None
            if H[i] > sh:
                if C[i] < sh:
                    if mode in ("both", "reclaim"):
                        dir_pos = -1.0
                    elif mode == "breakout" and dir_pos == 1.0:
                        dir_pos = 0.0
                    recent_sh_break = None
                else:
                    if recent_sh_break is None:
                        recent_sh_break = (sh, i)
                    if mode in ("both", "breakout") and hi_vol and C[i - 1] <= sh:
                        dir_pos = 1.0
            elif recent_sh_break is not None:
                lvl, bi = recent_sh_break
                if i - bi <= reclaim_bars and C[i] < lvl:
                    if mode in ("both", "reclaim"):
                        dir_pos = -1.0
                    elif mode == "breakout" and dir_pos == 1.0:
                        dir_pos = 0.0
                    recent_sh_break = None
                elif i - bi > reclaim_bars:
                    recent_sh_break = None

        if dir_pos != prev_dir:
            peak_fav = C[i]

        # 4. Volatility position sizing (thresholded rebalance to avoid churning fees)
        if dir_pos == 0.0:
            cur_w = 0.0
        elif not use_vol_target:
            cur_w = dir_pos
        else:
            ann_vol = math.sqrt(max(1e-12, ewma_var[i]) * 2190.0)
            target_w = dir_pos * min(1.0, target_ann_vol / ann_vol)
            if prev_dir != dir_pos or cur_w == 0.0 or abs(target_w - cur_w) >= rebalance_tol:
                cur_w = target_w
        sig[i] = cur_w

    return sig


if __name__ == "__main__":
    klines = fetch_binance_klines("BTCUSDT", "4h", "2018-01-01")
    cut = int(len(klines) * 0.7)
    tests = [
        ("user_sw50_atr3_stop", "slow_reactions", dict(atr_stop_mult=3.0, use_vol_target=False)),
        ("user_sw50_atr4_stop", "slow_reactions", dict(atr_stop_mult=4.0, use_vol_target=False)),
        ("user_sw50_vol_target35", "volatility", dict(atr_stop_mult=0.0, use_vol_target=True, target_ann_vol=0.35)),
        ("user_sw50_atr4_vol_target35", "volatility", dict(atr_stop_mult=4.0, use_vol_target=True, target_ann_vol=0.35)),
        ("user_sw50_brk_atr4_vol35", "volatility", dict(mode="breakout", atr_stop_mult=4.0, use_vol_target=True, target_ann_vol=0.35)),
    ]
    print(f"=== BTCUSDT 4h (70% IS = {cut} bars, 10 bps/side) ===")
    print(f"{'Strategy':28s} {'Trades':>6s} {'t-stat':>7s} {'SR_ann':>7s} {'DSR':>7s} {'Ret%':>8s} {'MaxDD%':>7s} {'Verdict':>8s}")
    for name, fam, kw in tests:
        fn = lambda k, kw=kw: build_risk_managed_signal(k, **kw)
        check_causal(fn, klines[:cut])
        r = evaluate_hypothesis(name, fam, klines, fn, symbol="BTCUSDT", interval="4h", fee_bps=10.0)
        m = r["is_70"]
        v = "PASS" if r["passed_is"] else "REJECT"
        print(f"{name:28s} {m['trades']:6d} {m['t_stat']:+7.2f} {m['sr_ann']:+7.2f} {r['dsr']:7.4f} {m['tot_ret_pct']:+8.1f} {m['max_dd_pct']:7.1f} {v:>8s}")
    backfill_from_trials_csv()
