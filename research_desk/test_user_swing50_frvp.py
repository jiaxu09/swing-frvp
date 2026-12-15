#!/usr/bin/env python3
"""Test whether 4h FRVP VAL/VAH + Swing 50 confluence filters improve the user's risk-managed strategy.
Uses exact project FRVP defaults (pdLeg 50, 100 rows, 70% VA), and only the prior
closed-bar snapshot for signals. Entry events require both the swing and VA boundary
confluence within tol*ATR, then a close-through-both breakout or sweep/reclaim-through-both.
"""
import json
import os
import numpy as np
from backtester import fetch_binance_klines, evaluate_hypothesis
from db_store import backfill_from_trials_csv
from test_user_swing50_risk import build_risk_managed_signal
from test_user_swing_strategy import causal_pd_levels

DATA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
FRVP_PATH = os.path.join(DATA_DIR, "btcusdt_4h_frvp.json")


def atr14(klines):
    n = len(klines)
    out = np.zeros(n)
    for i in range(1, n):
        tr = max(klines[i]["h"]-klines[i]["l"], abs(klines[i]["h"]-klines[i-1]["c"]), abs(klines[i]["l"]-klines[i-1]["c"]))
        out[i] = tr if i == 1 else (out[i-1]*13+tr)/14
    return out


def confluence_signal(klines, frvp, tol_atr=0.5, base_signal=None, breakout_only=False):
    n = len(klines)
    if len(frvp) != n:
        raise ValueError(f"FRVP length {len(frvp)} != bars {n}")
    if base_signal is None:
        base_signal = build_risk_managed_signal(
            klines, swing_len=50, vol_mult=1.2, reclaim_bars=6,
            mode="breakout" if breakout_only else "both",
            atr_stop_mult=4.0, use_vol_target=True, target_ann_vol=0.35,
        )
    H=np.array([k["h"] for k in klines]); L=np.array([k["l"] for k in klines]); C=np.array([k["c"] for k in klines]); V=np.array([k["v"] for k in klines])
    shs,sls=causal_pd_levels(klines,50); atr=atr14(klines)
    out=np.zeros(n); pos=0.0
    for i in range(21,n):
        # Preserve exits from the reference strategy; gate only new directional entries/reversals.
        target=float(base_signal[i])
        if abs(target)<1e-12:
            pos=0.0; out[i]=0.0; continue
        if abs(pos-target)<1e-9:
            out[i]=pos; continue
        # FRVP value boundary must have been known before the current bar opened/closed.
        snap=frvp[i-1]
        sh=shs[i]; sl=sls[i]
        if snap is None or sh is None or sl is None or atr[i]<=0:
            out[i]=pos; continue
        vah=snap.get("vah"); val=snap.get("val")
        if vah is None or val is None:
            out[i]=pos; continue
        prev_close=C[i-1]
        vol_ok=V[i] > 1.2*np.mean(V[i-20:i])
        lower_confl=abs(sl-val) <= tol_atr*atr[i]
        upper_confl=abs(sh-vah) <= tol_atr*atr[i]
        # Breakout through both co-located levels on above-average volume.
        short_break=lower_confl and vol_ok and C[i] < min(sl,val) and prev_close >= max(sl,val)
        long_break=upper_confl and vol_ok and C[i] > max(sh,vah) and prev_close <= min(sh,vah)
        # Failed sweep must penetrate beyond both levels and close back beyond both.
        long_reclaim=lower_confl and L[i] < min(sl,val) and C[i] > max(sl,val)
        short_reclaim=upper_confl and H[i] > max(sh,vah) and C[i] < min(sh,vah)
        valid=(target<0 and (short_break or short_reclaim)) or (target>0 and (long_break or long_reclaim))
        if valid:
            pos=target
        out[i]=pos
    return out


if __name__ == "__main__":
    klines=fetch_binance_klines("BTCUSDT","4h","2018-01-01")
    if not os.path.exists(FRVP_PATH):
        raise SystemExit(f"Missing FRVP snapshots: run node {os.path.join(os.path.dirname(__file__),'export_frvp_snapshots.js')}")
    with open(FRVP_PATH) as f: frvp=json.load(f)
    if frvp and frvp[0].get("time") != klines[0]["t"]:
        raise SystemExit("FRVP snapshots and cached klines are not aligned; regenerate snapshots")
    base=build_risk_managed_signal(klines,swing_len=50,vol_mult=1.2,reclaim_bars=6,mode="both",atr_stop_mult=4.0,use_vol_target=True,target_ann_vol=0.35)
    tests=[
      ("user_sw50_atr4_vol35_valvah025",0.25,False),
      ("user_sw50_atr4_vol35_valvah050",0.50,False),
      ("user_sw50_atr4_vol35_valvah100",1.00,False),
      ("user_sw50_atr4_vol35_valvah050_brk",0.50,True),
    ]
    cut=int(len(klines)*0.7)
    print(f"=== BTCUSDT 4h FRVP confluence | {len(klines)} bars, IS={cut}, prior-bar VA snapshot, 10 bps/side ===")
    print(f"{'Strategy':39s} {'Trades':>6s} {'t-stat':>7s} {'SR_ann':>7s} {'DSR':>7s} {'Ret%':>8s} {'MaxDD%':>7s} {'Verdict':>8s}")
    for name,tol,brk in tests:
        fn=lambda k,tol=tol,brk=brk: confluence_signal(k,frvp[:len(k)],tol,base[:len(k)] if len(k)==len(klines) else None,brk)
        r=evaluate_hypothesis(name,"volatility",klines,fn,symbol="BTCUSDT",interval="4h",fee_bps=10.0)
        m=r["is_70"]
        print(f"{name:39s} {m['trades']:6d} {m['t_stat']:+7.2f} {m['sr_ann']:+7.2f} {r['dsr']:7.4f} {m['tot_ret_pct']:+8.1f} {m['max_dd_pct']:7.1f} {'PASS' if r['passed_is'] else 'REJECT':>8s}")
    print("Reference already tested: t=+3.49, DSR=0.5344, maxDD=32.2% (4x ATR + 35% EWMA vol target)")
    backfill_from_trials_csv()
