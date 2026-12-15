#!/usr/bin/env python3
"""
Baseline Hypothesis Battery on BTCUSDT 4h (2018-2026) under the Research Desk rules.
Tests 4 economic-mechanism hypotheses on ONLY the first 70% tuning split,
logs every trial to reports/trials.csv, and applies the DSR > 0.95 & t > 3.0 gate.
"""
import numpy as np
from backtester import fetch_binance_klines, evaluate_hypothesis, random_walk_sanity_check


def sig_pdleg_trend(klines, swing_len=50):
    """Family: Slow reactions / trend. pdLeg(swing_len) BOS trend bias (+1 / -1)."""
    n = len(klines)
    H = [k["h"] for k in klines]
    L = [k["l"] for k in klines]
    C = [k["c"] for k in klines]
    sig = np.zeros(n)
    leg = 0
    prev_leg = 0
    sh = sl = None
    shx = slx = False
    bias = 0
    for i in range(n):
        if i >= swing_len:
            hh = max(H[i - swing_len + 1:i + 1])
            ll = min(L[i - swing_len + 1:i + 1])
            if H[i - swing_len] > hh:
                leg = 0
            elif L[i - swing_len] < ll:
                leg = 1
            if leg != prev_leg:
                if leg == 1:
                    sl = L[i - swing_len]
                    slx = False
                else:
                    sh = H[i - swing_len]
                    shx = False
            prev_leg = leg
        if sh is not None and i > 0 and C[i] > sh >= C[i - 1] and not shx:
            bias = 1
            shx = True
        if sl is not None and i > 0 and C[i] < sl <= C[i - 1] and not slx:
            bias = -1
            slx = True
        sig[i] = bias
    return sig


def sig_donchian_breakout(klines, entry_len=40, exit_len=20):
    """Family: Slow reactions / momentum breakout (long/short channel)."""
    n = len(klines)
    H = np.array([k["h"] for k in klines])
    L = np.array([k["l"] for k in klines])
    C = np.array([k["c"] for k in klines])
    sig = np.zeros(n)
    pos = 0.0
    for i in range(max(entry_len, exit_len), n):
        hi_in = np.max(H[i - entry_len:i])
        lo_in = np.min(L[i - entry_len:i])
        hi_out = np.max(H[i - exit_len:i])
        lo_out = np.min(L[i - exit_len:i])
        if C[i] > hi_in:
            pos = 1.0
        elif C[i] < lo_in:
            pos = -1.0
        elif pos == 1.0 and C[i] < lo_out:
            pos = 0.0
        elif pos == -1.0 and C[i] > hi_out:
            pos = 0.0
        sig[i] = pos
    return sig


def sig_vol_scaled_trend(klines, fast=20, slow=80, target_bar_vol=0.015):
    """Family: Volatility + Slow reaction (vol-scaled EMA crossover, long/flat)."""
    C = np.array([k["c"] for k in klines])
    n = len(C)
    ema_f = np.copy(C)
    ema_s = np.copy(C)
    af = 2.0 / (fast + 1)
    as_ = 2.0 / (slow + 1)
    for i in range(1, n):
        ema_f[i] = af * C[i] + (1 - af) * ema_f[i - 1]
        ema_s[i] = as_ * C[i] + (1 - as_) * ema_s[i - 1]
    rets = np.zeros(n)
    rets[1:] = C[1:] / C[:-1] - 1.0
    sig = np.zeros(n)
    for i in range(slow, n):
        vol = np.std(rets[i - 30:i], ddof=1)
        w = min(1.0, target_bar_vol / max(vol, 1e-6))
        sig[i] = w if ema_f[i] > ema_s[i] else 0.0
    return sig


def sig_fvg_mean_revert_filter(klines, disp=1.5):
    """Family: Microstructure / FVG displacement continuation (hold 6 bars after unmitigated FVG)."""
    n = len(klines)
    O = [k["o"] for k in klines]
    H = [k["h"] for k in klines]
    L = [k["l"] for k in klines]
    C = [k["c"] for k in klines]
    atr = np.zeros(n)
    for i in range(1, n):
        tr = max(H[i] - L[i], abs(H[i] - C[i - 1]), abs(L[i] - C[i - 1]))
        atr[i] = tr if i == 1 else (atr[i - 1] * 13 + tr) / 14
    sig = np.zeros(n)
    hold = 0
    cur_dir = 0.0
    for i in range(20, n):
        body = abs(C[i - 1] - O[i - 1])
        if body >= disp * atr[i - 1]:
            if L[i] > H[i - 2] and C[i - 1] > O[i - 1]:
                cur_dir = 1.0
                hold = 6
            elif H[i] < L[i - 2] and C[i - 1] < O[i - 1]:
                cur_dir = -1.0
                hold = 6
        if hold > 0:
            sig[i] = cur_dir
            hold -= 1
    return sig


if __name__ == "__main__":
    m_mom, m_rev = random_walk_sanity_check()
    print("=== 1. Random-Walk Null Sanity Check (20,000 bars, 10 bps/side) ===")
    print(f"  Momentum : t={m_mom['t_stat']:+.2f} trades={m_mom['trades']} -> {'REJECT' if m_mom['t_stat']<=3 else 'FAIL'}")
    print(f"  Reversion: t={m_rev['t_stat']:+.2f} trades={m_rev['trades']} -> {'REJECT' if m_rev['t_stat']<=3 else 'FAIL'}")

    print("\n=== 2. Fetching BTCUSDT 4h History (2018-01-01 -> now) ===")
    klines = fetch_binance_klines("BTCUSDT", "4h", "2018-01-01")
    n = len(klines)
    cut = int(n * 0.7)
    print(f"  Loaded {n} 4h bars (~{n/2190:.1f} years). Tuning split: first {cut} bars (70%); Holdout untouched: {n-cut} bars (30%).")

    hyps = [
        ("pdLeg50_BOS_Trend", "slow_reaction", lambda k: sig_pdleg_trend(k, 50)),
        ("pdLeg10_BOS_Trend", "slow_reaction", lambda k: sig_pdleg_trend(k, 10)),
        ("Donchian_40_20", "slow_reaction", lambda k: sig_donchian_breakout(k, 40, 20)),
        ("VolScaled_EMA_20_80", "volatility", lambda k: sig_vol_scaled_trend(k, 20, 80)),
        ("Disp_FVG_Cont_6b", "microstructure", lambda k: sig_fvg_mean_revert_filter(k, 1.5)),
    ]

    print("\n=== 3. In-Sample (70%) Evaluation @ 10 bps/side ===")
    print(f"{'Strategy':22s} {'Trades':>6s} {'t-stat':>7s} {'SR_ann':>7s} {'DSR':>7s} {'Ret%':>8s} {'MaxDD%':>7s} {'Verdict':>8s}")
    for name, fam, fn in hyps:
        r = evaluate_hypothesis(name, fam, klines, fn, symbol="BTCUSDT", interval="4h", fee_bps=10.0)
        m = r["is_70"]
        v = "PASS" if r["passed_is"] else "REJECT"
        print(f"{name:22s} {m['trades']:6d} {m['t_stat']:+7.2f} {m['sr_ann']:+7.2f} {r['dsr']:7.4f} {m['tot_ret_pct']:+8.1f} {m['max_dd_pct']:7.1f} {v:>8s}")
