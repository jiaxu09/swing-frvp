#!/usr/bin/env python3
"""
Backtest of the user's 4h Swing High/Low strategy on BTCUSDT 4h (first 70% IS split, 10 bps/side):
  - Reference levels: latest confirmed 4h Swing High (SH) and Swing Low (SL) via causal pdLeg(size)
  - High-volume breakdown below SL -> Short; high-volume breakout above SH -> Long
  - Failed breakdown (sweep below SL then close reclaims > SL within K bars) -> Long;
    Failed breakout (sweep above SH then close reclaims < SH within K bars) -> Short
Also tests pure-breakout vs pure-reclaim decompositions to see which leg carries edge.
"""
import numpy as np
from backtester import fetch_binance_klines, evaluate_hypothesis
from db_store import backfill_from_trials_csv


def causal_pd_levels(klines, size=10):
    """Causal pdLeg(size) returning latest confirmed (SH, SL) arrays available at bar i."""
    n = len(klines)
    H = [k["h"] for k in klines]
    L = [k["l"] for k in klines]
    sh_arr = [None] * n
    sl_arr = [None] * n
    leg = None
    sh = sl = None
    for i in range(n):
        if i >= size:
            peak = i - size
            hh = max(H[peak + 1:i + 1])
            ll = min(L[peak + 1:i + 1])
            new_leg = leg
            if H[peak] > hh:
                new_leg = 0
            elif L[peak] < ll:
                new_leg = 1
            if new_leg != leg:
                if new_leg == 0:
                    sh = H[peak]
                elif new_leg == 1:
                    sl = L[peak]
                leg = new_leg
        sh_arr[i] = sh
        sl_arr[i] = sl
    return sh_arr, sl_arr


def user_strategy_signal(klines, swing_len=10, vol_mult=1.2, reclaim_bars=6, mode="both", hold_max=0):
    """
    mode:
      'both'     = high-vol breakout + reclaim flip
      'breakout' = only high-vol breakout (flat when reclaimed)
      'reclaim'  = only failed breakout/breakdown reclaim
    """
    n = len(klines)
    H = np.array([k["h"] for k in klines], dtype=float)
    L = np.array([k["l"] for k in klines], dtype=float)
    C = np.array([k["c"] for k in klines], dtype=float)
    V = np.array([k["v"] for k in klines], dtype=float)
    sh_arr, sl_arr = causal_pd_levels(klines, swing_len)

    sig = np.zeros(n)
    pos = 0.0
    hold_cnt = 0
    # Track recent sweep/break of SH or SL: (level, bar_idx)
    recent_sl_break = None
    recent_sh_break = None

    for i in range(21, n):
        avg_v = float(np.mean(V[i - 20:i]))
        hi_vol = V[i] > vol_mult * avg_v
        sh = sh_arr[i]
        sl = sl_arr[i]

        if sl is not None:
            if recent_sl_break is not None and recent_sl_break[0] != sl:
                recent_sl_break = None
            # Detect wick or close below SL
            if L[i] < sl:
                if C[i] > sl:
                    # Same-bar SFP reclaim -> Long
                    if mode in ("both", "reclaim"):
                        pos = 1.0
                        hold_cnt = 0
                    elif mode == "breakout" and pos == -1.0:
                        pos = 0.0
                    recent_sl_break = None
                else:
                    # Close below SL
                    if recent_sl_break is None:
                        recent_sl_break = (sl, i)
                    if mode in ("both", "breakout") and hi_vol and C[i - 1] >= sl:
                        pos = -1.0
                        hold_cnt = 0
            elif recent_sl_break is not None:
                lvl, bi = recent_sl_break
                if i - bi <= reclaim_bars and C[i] > lvl:
                    if mode in ("both", "reclaim"):
                        pos = 1.0
                        hold_cnt = 0
                    elif mode == "breakout" and pos == -1.0:
                        pos = 0.0
                    recent_sl_break = None
                elif i - bi > reclaim_bars:
                    recent_sl_break = None

        if sh is not None:
            if recent_sh_break is not None and recent_sh_break[0] != sh:
                recent_sh_break = None
            if H[i] > sh:
                if C[i] < sh:
                    # Same-bar SFP reclaim -> Short
                    if mode in ("both", "reclaim"):
                        pos = -1.0
                        hold_cnt = 0
                    elif mode == "breakout" and pos == 1.0:
                        pos = 0.0
                    recent_sh_break = None
                else:
                    if recent_sh_break is None:
                        recent_sh_break = (sh, i)
                    if mode in ("both", "breakout") and hi_vol and C[i - 1] <= sh:
                        pos = 1.0
                        hold_cnt = 0
            elif recent_sh_break is not None:
                lvl, bi = recent_sh_break
                if i - bi <= reclaim_bars and C[i] < lvl:
                    if mode in ("both", "reclaim"):
                        pos = -1.0
                        hold_cnt = 0
                    elif mode == "breakout" and pos == 1.0:
                        pos = 0.0
                    recent_sh_break = None
                elif i - bi > reclaim_bars:
                    recent_sh_break = None

        if hold_max > 0 and pos != 0.0:
            hold_cnt += 1
            if hold_cnt > hold_max:
                pos = 0.0
                hold_cnt = 0
        sig[i] = pos
    return sig


if __name__ == "__main__":
    import sys
    interval = "1h" if "1h" in sys.argv else "4h"
    klines = fetch_binance_klines("BTCUSDT", interval, "2018-01-01")
    if interval == "1h":
        # Note: 1h bars = 4x 4h bars, so swing_len 40 ≈ 4h swing 10, swing_len 200 ≈ 4h swing 50
        tests = [
            ("user_1h_sw10_vol15_both", "microstructure", dict(swing_len=10, vol_mult=1.5, reclaim_bars=6, mode="both")),
            ("user_1h_sw40_vol15_both", "slow_reactions", dict(swing_len=40, vol_mult=1.5, reclaim_bars=6, mode="both")),
            ("user_1h_sw50_vol15_both", "slow_reactions", dict(swing_len=50, vol_mult=1.5, reclaim_bars=6, mode="both")),
            ("user_1h_sw200_vol15_both", "slow_reactions", dict(swing_len=200, vol_mult=1.5, reclaim_bars=12, mode="both")),
            ("user_1h_sw200_only_breakout", "slow_reactions", dict(swing_len=200, vol_mult=1.5, reclaim_bars=12, mode="breakout")),
            ("user_1h_sw200_only_reclaim", "microstructure", dict(swing_len=200, vol_mult=1.5, reclaim_bars=12, mode="reclaim")),
        ]
    else:
        tests = [
            ("user_swing10_vol12_both", "microstructure", dict(swing_len=10, vol_mult=1.2, reclaim_bars=6, mode="both")),
            ("user_swing10_vol15_both", "microstructure", dict(swing_len=10, vol_mult=1.5, reclaim_bars=6, mode="both")),
            ("user_swing50_vol12_both", "slow_reactions", dict(swing_len=50, vol_mult=1.2, reclaim_bars=6, mode="both")),
            ("user_swing10_only_breakout", "slow_reactions", dict(swing_len=10, vol_mult=1.2, reclaim_bars=6, mode="breakout")),
            ("user_swing10_only_reclaim", "microstructure", dict(swing_len=10, vol_mult=1.2, reclaim_bars=6, mode="reclaim")),
        ]
    print(f"=== BTCUSDT {interval}: {len(klines)} bars (70% IS = {int(len(klines)*0.7)} bars) ===")
    print(f"{'Strategy':28s} {'Trades':>6s} {'t-stat':>7s} {'SR_ann':>7s} {'DSR':>7s} {'Ret%':>8s} {'MaxDD%':>7s} {'Verdict':>8s}")
    for name, fam, kw in tests:
        r = evaluate_hypothesis(name, fam, klines, lambda k, kw=kw: user_strategy_signal(k, **kw),
                                symbol="BTCUSDT", interval=interval, fee_bps=10.0)
        m = r["is_70"]
        v = "PASS" if r["passed_is"] else "REJECT"
        print(f"{name:28s} {m['trades']:6d} {m['t_stat']:+7.2f} {m['sr_ann']:+7.2f} {r['dsr']:7.4f} {m['tot_ret_pct']:+8.1f} {m['max_dd_pct']:7.1f} {v:>8s}")
    backfill_from_trials_csv()
