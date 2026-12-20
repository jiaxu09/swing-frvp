#!/usr/bin/env python3
"""SMC [Robust] Pine logic port: PD leg swings (strong/weak high/low, trend bias) + FVG,
backtested on Binance BTCUSDT 1h/4h. Stdlib only.

Strategy (per FVG, first touch only):
  Bull FVG (low > high[2]) active & bias==+1 -> limit long at FVG top when price retraces,
  stop = FVG bottom (== Pine 'filled' condition), TP = entry + RR*risk.
  Bear mirrored. Conservative: if SL and TP hit in same bar -> SL.
"""
import json, os, sys, time, urllib.request, urllib.parse, csv

URL = "https://data-api.binance.vision/api/v3/klines"
OUT = os.path.join(os.path.dirname(__file__), "..", "data", "backtest_smc_fvg")
SWING = 50
FEE = 0.0004          # per side
MAX_AGE = 100         # bars an FVG stays tradable
RRS = [1.0, 1.5, 2.0, 3.0]

def fetch(interval, days):
    step = {"1h": 3600_000, "4h": 14400_000}[interval]
    end = int(time.time() * 1000); start = end - days * 86400_000
    rows = []
    while start < end:
        q = urllib.parse.urlencode({"symbol": "BTCUSDT", "interval": interval, "startTime": start, "limit": 1000})
        data = json.load(urllib.request.urlopen(f"{URL}?{q}", timeout=20))
        if not data: break
        rows += data; start = data[-1][0] + step
        time.sleep(0.15)
    rows = rows[:-1]  # drop unclosed bar
    return [dict(t=r[0], o=float(r[1]), h=float(r[2]), l=float(r[3]), c=float(r[4])) for r in rows]

def run(k):
    n = len(k); H = [b["h"] for b in k]; L = [b["l"] for b in k]; C = [b["c"] for b in k]
    leg = 0; prev_leg = 0; bias = 0
    sh = sl = None; sh_x = sl_x = False
    fvgs = []; trades = {rr: [] for rr in RRS}; stats = dict(bull=0, bear=0, filled=0, touched=0)
    pos = {rr: [] for rr in RRS}
    for i in range(n):
        # ---- manage open positions on this bar ----
        for rr in RRS:
            keep = []
            for p in pos[rr]:
                if p["dir"] == 1:
                    hit_sl = L[i] <= p["sl"]; hit_tp = H[i] >= p["tp"]
                else:
                    hit_sl = H[i] >= p["sl"]; hit_tp = L[i] <= p["tp"]
                if hit_sl or hit_tp:
                    r = -1.0 if hit_sl else rr
                    r -= 2 * FEE * p["entry"] / p["risk"]
                    trades[rr].append({**p, "exit_t": k[i]["t"], "R": r, "bars": i - p["i"]})
                else:
                    keep.append(p)
            pos[rr] = keep
        # ---- PD leg / bias (Pine pdLeg) ----
        if i >= SWING:
            hh = max(H[i - SWING + 1:i + 1]); ll = min(L[i - SWING + 1:i + 1])
            if H[i - SWING] > hh: leg = 0
            elif L[i - SWING] < ll: leg = 1
            if leg != prev_leg:
                if leg == 1: sl = L[i - SWING]; sl_x = False
                else: sh = H[i - SWING]; sh_x = False
            prev_leg = leg
        if sh is not None and i and C[i] > sh >= C[i - 1] and not sh_x: bias = 1; sh_x = True
        if sl is not None and i and C[i] < sl <= C[i - 1] and not sl_x: bias = -1; sl_x = True
        # ---- FVG touches / fills on existing gaps ----
        alive = []
        for f in fvgs:
            if i - f["i"] > MAX_AGE: continue
            if f["bull"]:
                touch = L[i] <= f["top"]; fill = L[i] <= f["bot"]
            else:
                touch = H[i] >= f["bot"]; fill = H[i] >= f["top"]
            if touch and not f["touched"]:
                f["touched"] = True; stats["touched"] += 1
                d = 1 if f["bull"] else -1
                if f["bias"] == d:  # bias at FVG creation must agree
                    entry = f["top"] if f["bull"] else f["bot"]
                    stop = f["bot"] if f["bull"] else f["top"]
                    risk = abs(entry - stop)
                    if risk > 0:
                        for rr in RRS:
                            p = dict(dir=d, i=i, t=k[i]["t"], entry=entry, sl=stop, risk=risk,
                                     tp=entry + d * rr * risk, gap_pct=risk / entry * 100)
                            # same-bar resolution (conservative)
                            if fill:
                                trades[rr].append({**p, "exit_t": k[i]["t"], "R": -1 - 2 * FEE * entry / risk, "bars": 0})
                            else:
                                pos[rr].append(p)
            if fill:
                stats["filled"] += 1; continue
            alive.append(f)
        fvgs = alive
        # ---- new FVG on this bar ----
        if i >= 2:
            if L[i] > H[i - 2]:
                fvgs.append(dict(bull=True, top=L[i], bot=H[i - 2], i=i, bias=bias, touched=False)); stats["bull"] += 1
            elif H[i] < L[i - 2]:
                fvgs.append(dict(bull=False, top=L[i - 2], bot=H[i], i=i, bias=bias, touched=False)); stats["bear"] += 1
    return stats, trades

def summ(tr):
    if not tr: return "n=0"
    w = sum(1 for t in tr if t["R"] > 0); tot = sum(t["R"] for t in tr)
    eq = pk = dd = 0
    for t in sorted(tr, key=lambda x: x["exit_t"]):
        eq += t["R"]; pk = max(pk, eq); dd = max(dd, pk - eq)
    return f"n={len(tr):4d} win={w/len(tr)*100:5.1f}% totR={tot:7.1f} avgR={tot/len(tr):+.3f} maxDD={dd:.1f}R"

if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    for tf, days in [("1h", 730), ("4h", 1825)]:
        k = fetch(tf, days)
        json.dump(k, open(f"{OUT}/btcusdt_{tf}.json", "w"))
        st, tr = run(k)
        print(f"\n=== BTCUSDT {tf}: {len(k)} bars  {time.strftime('%Y-%m-%d', time.gmtime(k[0]['t']/1000))} -> {time.strftime('%Y-%m-%d', time.gmtime(k[-1]['t']/1000))}")
        print(f"FVG bull={st['bull']} bear={st['bear']} touched(<= {MAX_AGE} bars)={st['touched']} fully filled={st['filled']}")
        for rr in RRS:
            t = tr[rr]
            print(f" RR {rr}: ALL {summ(t)}")
            print(f"         LONG {summ([x for x in t if x['dir']==1])}")
            print(f"         SHORT {summ([x for x in t if x['dir']==-1])}")
            big = [x for x in t if x['gap_pct'] >= 0.3]
            print(f"         gap>=0.3% {summ(big)}")
        with open(f"{OUT}/trades_{tf}_rr2.csv", "w", newline="") as fh:
            w = csv.DictWriter(fh, fieldnames=list(tr[2.0][0].keys())); w.writeheader(); w.writerows(tr[2.0])
