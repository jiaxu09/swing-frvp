#!/usr/bin/env python3
"""SMC FVG v2: displacement-filtered FVG, CE entry, stop beyond candle-1, TP at swing extreme.
Rules:
 1. FVG middle candle body >= DISP*ATR14 and volume > SMA20(volume)
 2. Long only if bias==+1 and close > last swing low (short mirrored)
 3. Limit entry at CE (gap midpoint); stop = low of first candle (bull) / high (bear)
 4. TP = trailing top (Weak/Strong High) for long, trailing bottom for short; also fixed RR2 variant
Conservative: entry bar that also touches stop -> loss; SL+TP same bar -> loss.
"""
import json, os, time, urllib.request, urllib.parse
URL = "https://data-api.binance.vision/api/v3/klines"
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "backtest_smc_fvg")
SWING, FEE, MAX_AGE = 50, 0.0004, 100

def fetch(interval, days):
    step = {"1h": 3600_000, "4h": 14400_000}[interval]
    end = int(time.time() * 1000); start = end - days * 86400_000; rows = []
    while start < end:
        q = urllib.parse.urlencode({"symbol": "BTCUSDT", "interval": interval, "startTime": start, "limit": 1000})
        d = json.load(urllib.request.urlopen(f"{URL}?{q}", timeout=20))
        if not d: break
        rows += d; start = d[-1][0] + step; time.sleep(0.1)
    return [dict(t=r[0], o=float(r[1]), h=float(r[2]), l=float(r[3]), c=float(r[4]), v=float(r[5])) for r in rows[:-1]]

def run(k, disp=1.5, use_vol=True, tp_mode="swing", min_rr=1.0):
    n = len(k); O=[b["o"] for b in k]; H=[b["h"] for b in k]; L=[b["l"] for b in k]; C=[b["c"] for b in k]; V=[b["v"] for b in k]
    atr=[None]*n; tr=[0]*n; a=None
    for i in range(n):
        tr[i] = H[i]-L[i] if i==0 else max(H[i]-L[i], abs(H[i]-C[i-1]), abs(L[i]-C[i-1]))
        a = tr[i] if a is None else (a*13+tr[i])/14; atr[i]=a if i>=14 else None
    leg=prev=0; bias=0; sh=sl=None; shx=slx=False; top=bot=None
    pend=[]; pos=[]; trades=[]
    for i in range(n):
        top = H[i] if top is None else max(top, H[i]); bot = L[i] if bot is None else min(bot, L[i])
        keep=[]
        for p in pos:
            hs = L[i]<=p["sl"] if p["d"]==1 else H[i]>=p["sl"]
            ht = H[i]>=p["tp"] if p["d"]==1 else L[i]<=p["tp"]
            if hs or ht:
                R = (-1.0 if hs else p["rr"]) - 2*FEE*p["e"]/p["risk"]
                trades.append(dict(p, R=R, xt=k[i]["t"]))
            else: keep.append(p)
        pos=keep
        keep=[]
        for f in pend:
            if i-f["i"]>MAX_AGE: continue
            d=f["d"]
            if (d==1 and L[i]<=f["e"]) or (d==-1 and H[i]>=f["e"]):
                e=f["e"]; s=f["s"]; risk=abs(e-s)
                tp = (top if d==1 else bot) if tp_mode=="swing" else e+d*2*risk
                rr = (tp-e)*d/risk if risk>0 else 0
                if risk>0 and rr>=min_rr:
                    p=dict(d=d,e=e,sl=s,tp=tp,risk=risk,rr=rr,t=k[i]["t"],i=i)
                    if (d==1 and L[i]<=s) or (d==-1 and H[i]>=s):
                        trades.append(dict(p, R=-1-2*FEE*e/risk, xt=k[i]["t"]))
                    else: pos.append(p)
                continue
            if (d==1 and C[i]<f["s"]) or (d==-1 and C[i]>f["s"]): continue
            keep.append(f)
        pend=keep
        if i>=SWING:
            hh=max(H[i-SWING+1:i+1]); ll=min(L[i-SWING+1:i+1])
            if H[i-SWING]>hh: leg=0
            elif L[i-SWING]<ll: leg=1
            if leg!=prev:
                if leg==1: sl=L[i-SWING]; slx=False; bot=sl
                else: sh=H[i-SWING]; shx=False; top=sh
            prev=leg
        if sh is not None and i and C[i]>sh>=C[i-1] and not shx: bias=1; shx=True
        if sl is not None and i and C[i]<sl<=C[i-1] and not slx: bias=-1; slx=True
        if i>=22 and atr[i-1]:
            m=i-1; body=abs(C[m]-O[m]); volok = (not use_vol) or V[m] > sum(V[m-20:m])/20
            if body>=disp*atr[m] and volok:
                if L[i]>H[i-2] and C[m]>O[m] and bias==1 and sl is not None and C[i]>sl:
                    pend.append(dict(d=1,e=(L[i]+H[i-2])/2,s=L[i-2],i=i))
                elif H[i]<L[i-2] and C[m]<O[m] and bias==-1 and sh is not None and C[i]<sh:
                    pend.append(dict(d=-1,e=(H[i]+L[i-2])/2,s=H[i-2],i=i))
    return trades

def summ(tr):
    if not tr: return "n=   0"
    w=sum(t["R"]>0 for t in tr); s=sum(t["R"] for t in tr); eq=pk=dd=0
    for t in sorted(tr,key=lambda x:x["xt"]): eq+=t["R"]; pk=max(pk,eq); dd=max(dd,pk-eq)
    gw=sum(t["R"] for t in tr if t["R"]>0); gl=-sum(t["R"] for t in tr if t["R"]<0)
    return f"n={len(tr):4d} win={w/len(tr)*100:5.1f}% avgRR={sum(t['rr'] for t in tr)/len(tr):4.2f} totR={s:+7.1f} avgR={s/len(tr):+.3f} PF={gw/gl if gl else 0:4.2f} maxDD={dd:5.1f}R"

if __name__=="__main__":
    for tf,days in [("1h",730),("4h",1825)]:
        k=fetch(tf,days); json.dump(k,open(f"{OUT}/btcusdt_{tf}.json","w"))
        print(f"\n=== BTCUSDT {tf} {len(k)} bars")
        variants=[("A full rules, TP=swing", {}),
                  ("B full rules, TP=RR2", dict(tp_mode="rr2",min_rr=0)),
                  ("C no volume filter, TP=swing", dict(use_vol=False)),
                  ("D disp>=1.0 ATR, TP=swing", dict(disp=1.0)),
                  ("E disp>=2.0 ATR, TP=swing", dict(disp=2.0))]
        for name,kw in variants:
            t=run(k,**kw); print(f" {name:30s} {summ(t)}")
            if name.startswith("A"):
                print(f"   {'LONG':28s} {summ([x for x in t if x['d']==1])}")
                print(f"   {'SHORT':28s} {summ([x for x in t if x['d']==-1])}")
                yrs={}
                for x in t: yrs.setdefault(time.gmtime(x['t']/1000).tm_year,[]).append(x)
                for y in sorted(yrs): print(f"   {y:<28d} {summ(yrs[y])}")
