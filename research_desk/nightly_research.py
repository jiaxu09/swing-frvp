#!/usr/bin/env python3
"""
Automated Daily BTC 4h Strategy Research & Verification Loop.
Designed for NZ daytime / boot catch-up via systemd (`Persistent=true`).

Flow (Separation of Duties):
  1. Refresh BTCUSDT 4h klines + 8h funding rates (deterministic).
  2. Build concise context from FRVP/CVD/OI JSON + recent trials.csv.
  3. Call Researcher LLM (127.0.0.1:3425) -> 3 candidate Python signal functions.
  4. Deterministically test causal invariance (prefix check) + 70% IS backtest @ 10 bps/side + DSR.
  5. If any candidate passes (trades>=100, t>3.0, DSR>0.95), call independent Verifier LLM.
  6. Save daily report to reports/daily_YYYY-MM-DD.md (never touches 30% holdout).
"""
import ast
import csv
import json
import math
import os
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from pathlib import Path
import numpy as np

sys.path.insert(0, "/home/jiaxu/Projects/FRVP/scripts")
from send_telegram import load_dotenv_file, send_mail

from backtester import (
    DESK_DIR,
    DATA_DIR,
    REPORTS_DIR,
    TRIALS_CSV,
    evaluate_hypothesis,
    fetch_binance_klines,
)
from db_store import save_daily_run

LLM_BASE = os.environ.get("LLM_BASE_URL", "http://127.0.0.1:3425/v1").rstrip("/")
RESEARCHER_MODELS = [
    m.strip()
    for m in os.environ.get("RESEARCHER_MODELS", "aws-quick/smart,google/models/gemini-4-hydrogen,codex/gpt-6-luna").split(",")
    if m.strip()
]
VERIFIER_MODELS = [
    m.strip()
    for m in os.environ.get("VERIFIER_MODELS", "codex/gpt-6-luna,google/models/gemini-4-hydrogen,aws-quick/smart").split(",")
    if m.strip()
]
NZ_TZ = ZoneInfo("Pacific/Auckland")
FRVP_SUMMARY_JSON = "/home/jiaxu/Projects/FRVP/data/BTC/swing_cvd_oi_frvp_4h.json"


def fetch_btc_funding_map(start_date="2019-09-01"):
    """Fetch BTCUSDT perpetual funding rate history (8h) from Binance Futures public API."""
    os.makedirs(DATA_DIR, exist_ok=True)
    cache_path = os.path.join(DATA_DIR, "btcusdt_funding.json")
    if os.path.exists(cache_path) and time.time() - os.path.getmtime(cache_path) < 3600 * 12:
        with open(cache_path, "r") as f:
            rows = json.load(f)
    else:
        start_ms = int(time.mktime(time.strptime(start_date, "%Y-%m-%d")) * 1000)
        end_ms = int(time.time() * 1000)
        rows = []
        cur = start_ms
        url = "https://fapi.binance.com/fapi/v1/fundingRate"
        while cur < end_ms:
            q = urllib.parse.urlencode({"symbol": "BTCUSDT", "startTime": cur, "limit": 1000})
            with urllib.request.urlopen(f"{url}?{q}", timeout=20) as r:
                batch = json.loads(r.read().decode())
            if not batch:
                break
            rows.extend(batch)
            cur = int(batch[-1]["fundingTime"]) + 1
            if len(batch) < 1000:
                break
            time.sleep(0.08)
        with open(cache_path, "w") as f:
            json.dump(rows, f)
    return [(int(x["fundingTime"]), float(x["fundingRate"])) for x in rows]


def attach_funding_to_klines(klines, funding_rows):
    """Causal attachment: each 4h bar gets the latest funding rate with fundingTime <= bar open time."""
    if not funding_rows:
        for k in klines:
            k["funding"] = 0.0
        return klines
    f_idx = 0
    nf = len(funding_rows)
    cur_f = 0.0
    for k in klines:
        t = k["t"]
        while f_idx < nf and funding_rows[f_idx][0] <= t:
            cur_f = funding_rows[f_idx][1]
            f_idx += 1
        k["funding"] = cur_f
    return klines


def call_llm(messages, models, temperature=0.4, max_tokens=2400):
    last_err = None
    for model in models:
        payload = json.dumps({
            "model": model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
        }).encode()
        req = urllib.request.Request(
            f"{LLM_BASE}/chat/completions",
            data=payload,
            headers={"Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                data = json.loads(resp.read().decode())
            txt = data["choices"][0]["message"]["content"]
            if txt and txt.strip():
                return txt.strip(), data.get("model", model)
        except Exception as e:
            last_err = f"{model}: {e}"
    raise RuntimeError(f"All LLM models failed ({last_err})")


def build_market_context(klines):
    last = klines[-1]
    recent = klines[-12:]
    closes = np.array([k["c"] for k in klines[-60:]], dtype=float)
    rets = np.diff(closes) / closes[:-1]
    ann_vol = float(np.std(rets, ddof=1) * math.sqrt(2190) * 100)
    lines = [
        f"BTCUSDT 4h bars={len(klines)}, latest_bar_utc={datetime.fromtimestamp(last['t']/1000, timezone.utc).strftime('%Y-%m-%d %H:%M')}, close={last['c']:.2f}, 10d_ann_vol={ann_vol:.1f}%, latest_funding={last.get('funding', 0)*100:.4f}%",
        "Last 6 4h bars (time_utc, O, H, L, C, V, funding%):",
    ]
    for b in recent[-6:]:
        ts = datetime.fromtimestamp(b["t"] / 1000, timezone.utc).strftime("%m-%d %H:%M")
        lines.append(f"  {ts} O={b['o']:.1f} H={b['h']:.1f} L={b['l']:.1f} C={b['c']:.1f} V={b['v']:.0f} F={b.get('funding',0)*100:.4f}%")

    if os.path.exists(FRVP_SUMMARY_JSON):
        try:
            j = json.load(open(FRVP_SUMMARY_JSON))
            f4 = j.get("frvp", {}).get("4h", {})
            f1d = j.get("frvp", {}).get("1d", {})
            legs = j.get("orderflow_and_oi_by_leg", {})
            h2l = legs.get("swing_high_to_low") or {}
            l2n = legs.get("swing_low_to_now") or {}
            lines.append(f"FRVP 4h: H={f4.get('swing_high')}({f4.get('high_strength')}) VAH={f4.get('vah')} POC={f4.get('poc')} VAL={f4.get('val')} L={f4.get('swing_low')}({f4.get('low_strength')}) pos={f4.get('price_position')}")
            lines.append(f"FRVP 1d: H={f1d.get('swing_high')} VAH={f1d.get('vah')} POC={f1d.get('poc')} VAL={f1d.get('val')} L={f1d.get('swing_low')} pos={f1d.get('price_position')}")
            if h2l:
                lines.append(f"CoinGlass 4h Swing H->L: price {h2l.get('price',{}).get('change_pct')}%, futCVD={h2l.get('futures_cvd',{}).get('net_btc')} BTC, spotCVD={h2l.get('spot_cvd',{}).get('net_btc')} BTC, OI {h2l.get('aggregated_oi',{}).get('change_pct')}% ({h2l.get('aggregated_oi',{}).get('quadrant')})")
            if l2n:
                lines.append(f"CoinGlass 4h Swing L->Now: price {l2n.get('price',{}).get('change_pct')}%, futCVD={l2n.get('futures_cvd',{}).get('net_btc')} BTC, spotCVD={l2n.get('spot_cvd',{}).get('net_btc')} BTC, OI {l2n.get('aggregated_oi',{}).get('change_pct')}% ({l2n.get('aggregated_oi',{}).get('quadrant')})")
        except Exception:
            pass

    if os.path.exists(TRIALS_CSV):
        with open(TRIALS_CSV, "r", newline="") as f:
            rows = list(csv.DictReader(f))
        lines.append(f"Past trials logged in trials.csv: {len(rows)} (last 10 shown to avoid repeating):")
        for r in rows[-10:]:
            lines.append(f"  - {r['strategy']} [{r['family']}]: trades={r['trades']} t={r['t_stat']} dsr={r['dsr']} verdict={r['verdict']}")
    return "\n".join(lines)


def extract_json(text):
    s = text.strip()
    if "```" in s:
        parts = s.split("```")
        for p in parts:
            p2 = p.strip()
            if p2.startswith("json"):
                p2 = p2[4:].strip()
            if p2.startswith("{") or p2.startswith("["):
                s = p2
                break
    return json.loads(s)


def compile_signal_fn(code_str):
    """Safely compile LLM-generated `def generate_signal(klines):` with AST restrictions."""
    tree = ast.parse(code_str)
    for node in ast.walk(tree):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            raise ValueError("Imports are forbidden inside generate_signal")
        if isinstance(node, ast.Attribute) and node.attr.startswith("_"):
            raise ValueError(f"Dunder/private attribute forbidden: {node.attr}")
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
            if node.func.id in {"open", "eval", "exec", "__import__", "compile", "globals", "locals", "getattr", "setattr", "delattr"}:
                raise ValueError(f"Forbidden builtin: {node.func.id}")
    safe_builtins = {
        "len": len, "range": range, "min": min, "max": max, "abs": abs, "sum": sum,
        "float": float, "int": int, "bool": bool, "enumerate": enumerate, "zip": zip,
        "list": list, "dict": dict, "tuple": tuple, "sorted": sorted, "round": round,
        "any": any, "all": all, "True": True, "False": False, "None": None,
        "__import__": __import__,  # AST already blocks direct user imports; numpy internals need this
    }
    ns = {"np": np, "math": math, "__builtins__": safe_builtins}
    exec(compile(tree, "<candidate>", "exec"), ns, ns)
    fn = ns.get("generate_signal")
    if not callable(fn):
        raise ValueError("Missing callable generate_signal(klines)")
    return fn


def check_causal(fn, klines_is):
    """Verify signal at bar i does NOT change when future bars are truncated (zero lookahead)."""
    cut_short = len(klines_is) - 100
    s_full = np.asarray(fn(klines_is), dtype=float)
    s_short = np.asarray(fn(klines_is[:cut_short]), dtype=float)
    if len(s_full) != len(klines_is) or len(s_short) != cut_short:
        raise ValueError("Signal length mismatch")
    if not np.all(np.isfinite(s_full)):
        raise ValueError("Non-finite values in signal")
    if np.max(np.abs(s_full)) > 1.0001:
        raise ValueError("Signal magnitude exceeds [-1, 1]")
    if not np.allclose(s_full[:cut_short], s_short, atol=1e-9):
        raise ValueError("LOOKAHEAD DETECTED: signal changed when future bars were removed")


def build_email_bodies(now_nz, res_model, plan, results, ctx_stats):
    """Build both clean Chinese plain-text and styled HTML email bodies (no raw Markdown tables)."""
    family_cn = {
        "forced_flows": "被迫平仓/资金流",
        "slow_reactions": "慢反应/趋势",
        "microstructure": "微观结构/量价",
        "volatility": "波动率/突破",
    }
    n_pass = sum(1 for x in results if x.get("status") == "EVALUATED" and x["res"]["passed_is"])
    market_note = plan.get("market_note", "暂无")

    # 1. Plain-text fallback (readable without Markdown table pipes)
    txt = [
        f"BTC 4h 量化研究日报（{now_nz.strftime('%Y-%m-%d %H:%M %Z')}）",
        f"研究模型：{res_model} ｜ 通过门槛：{n_pass}/{len(results)} ｜ 历史累计试错：{ctx_stats['total_trials']} 次",
        f"测试口径：前 70% 训练集（{ctx_stats['is_bars']} 根 4h K线），单边 10 bps 成本，滞后 1 根 K 线，后 30% 保持封存",
        "",
        "【当前市场环境】",
        market_note,
        "",
        "【本轮候选策略结果】",
    ]
    for i, item in enumerate(results, 1):
        fam = family_cn.get(item["family"], item["family"])
        if item["status"] != "EVALUATED":
            txt.append(f"{i}. {item['name']}（{fam}）→ 异常：{item['status']}")
        else:
            r = item["res"]
            m = r["is_70"]
            verdict = "通过初筛（进入复核）" if r["passed_is"] else "淘汰"
            txt.append(
                f"{i}. {item['name']}（{fam}）→ {verdict}\n"
                f"   交易 {m['trades']} 笔 ｜ t值 {m['t_stat']:+.2f} ｜ 年化夏普 {m['sr_ann']:+.2f} ｜ "
                f"DSR {r['dsr']:.4f} ｜ 收益 {m['tot_ret_pct']:+.1f}% ｜ 最大回撤 {m['max_dd_pct']:.1f}%\n"
                f"   逻辑：{item['thesis']}"
            )
            if item.get("verifier"):
                txt.append(f"   独立复核：{item['verifier']}")
    txt.append("")
    txt.append("注：淘汰标准为 交易数<100、t<=3.0 或 经多重检验校正后的 DSR<=0.95。")
    text_body = "\n".join(txt)

    # 2. Clean HTML email
    esc = lambda s: (
        str(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    )
    rows_html = []
    cards_html = []
    for item in results:
        fam = family_cn.get(item["family"], item["family"])
        if item["status"] != "EVALUATED":
            rows_html.append(
                f"<tr><td style='padding:8px;border-bottom:1px solid #e5e7eb'><b>{esc(item['name'])}</b></td>"
                f"<td style='padding:8px;border-bottom:1px solid #e5e7eb'>{esc(fam)}</td>"
                f"<td colspan='6' style='padding:8px;border-bottom:1px solid #e5e7eb;color:#b91c1c'>运行异常：{esc(item['status'])}</td></tr>"
            )
            cards_html.append(
                f"<div style='margin:10px 0;padding:10px 12px;background:#fef2f2;border-left:3px solid #dc2626;border-radius:4px'>"
                f"<b>{esc(item['name'])}</b>（{esc(fam)}）<br>"
                f"<span style='color:#4b5563'>思路：{esc(item['thesis'])}</span><br>"
                f"<span style='color:#b91c1c'>错误：{esc(item['status'])}</span></div>"
            )
        else:
            r = item["res"]
            m = r["is_70"]
            passed = r["passed_is"]
            badge = (
                "<span style='background:#dcfce7;color:#166534;padding:2px 8px;border-radius:10px;font-weight:600'>通过</span>"
                if passed else
                "<span style='background:#fee2e2;color:#991b1b;padding:2px 8px;border-radius:10px;font-weight:600'>淘汰</span>"
            )
            rows_html.append(
                f"<tr>"
                f"<td style='padding:8px;border-bottom:1px solid #e5e7eb'><b>{esc(item['name'])}</b></td>"
                f"<td style='padding:8px;border-bottom:1px solid #e5e7eb'>{esc(fam)}</td>"
                f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:right'>{m['trades']}</td>"
                f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:right'>{m['t_stat']:+.2f}</td>"
                f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:right'>{m['sr_ann']:+.2f}</td>"
                f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:right'>{r['dsr']:.4f}</td>"
                f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:right'>{m['tot_ret_pct']:+.1f}%</td>"
                f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:right'>{m['max_dd_pct']:.1f}%</td>"
                f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:center'>{badge}</td>"
                f"</tr>"
            )
            reasons = []
            if m["trades"] < 100:
                reasons.append(f"交易笔数不足（{m['trades']} < 100）")
            if m["t_stat"] <= 3.0:
                reasons.append(f"t 值未过线（{m['t_stat']:+.2f} <= 3.0）")
            if r["dsr"] <= 0.95:
                reasons.append(f"DSR 未过线（{r['dsr']:.4f} <= 0.95）")
            reason_line = "、".join(reasons) if reasons else "全部通过初筛门槛"
            ver_html = f"<br><span style='color:#1d4ed8'><b>独立复核：</b>{esc(item['verifier'])}</span>" if item.get("verifier") else ""
            bg = "#f0fdf4" if passed else "#f9fafb"
            bd = "#16a34a" if passed else "#9ca3af"
            cards_html.append(
                f"<div style='margin:10px 0;padding:10px 12px;background:{bg};border-left:3px solid {bd};border-radius:4px'>"
                f"<b>{esc(item['name'])}</b>（{esc(fam)}）<br>"
                f"<span style='color:#374151'><b>核心逻辑：</b>{esc(item['thesis'])}</span><br>"
                f"<span style='color:#6b7280'><b>判定依据：</b>{esc(reason_line)}</span>"
                f"{ver_html}</div>"
            )

    html_body = f"""<!doctype html>
<html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;color:#111827;line-height:1.6;max-width:760px;margin:0 auto;padding:16px">
  <h2 style="margin:0 0 6px;color:#0f172a">BTC 4h 量化研究日报（{esc(now_nz.strftime('%Y-%m-%d %H:%M'))} NZT）</h2>
  <p style="margin:0 0 14px;font-size:13px;color:#4b5563">
    研究模型：<code>{esc(res_model)}</code> ｜ 本轮通过：<b>{n_pass}/{len(results)}</b> ｜ 历史累计试错：<b>{ctx_stats['total_trials']}</b> 次<br>
    检验口径：前 70% 训练集（{ctx_stats['is_bars']} 根 4h K线），单边 10 bps 成本，信号滞后 1 根 K 线，后 30% 验证集保持封存
  </p>
  <div style="padding:12px 14px;background:#eff6ff;border-left:4px solid #2563eb;border-radius:4px;margin-bottom:16px">
    <div style="font-weight:600;color:#1e40af;margin-bottom:4px">当前市场状态</div>
    <div style="font-size:14px;color:#1f2937">{esc(market_note)}</div>
  </div>
  <h3 style="margin:16px 0 8px;font-size:15px">候选策略回测表现（前 70% 样本内）</h3>
  <table style="width:100%;border-collapse:collapse;font-size:13px;background:#fff;border:1px solid #e5e7eb">
    <thead>
      <tr style="background:#f3f4f6;color:#374151">
        <th style="padding:8px;text-align:left;border-bottom:1px solid #d1d5db">策略名称</th>
        <th style="padding:8px;text-align:left;border-bottom:1px solid #d1d5db">类型</th>
        <th style="padding:8px;text-align:right;border-bottom:1px solid #d1d5db">交易数</th>
        <th style="padding:8px;text-align:right;border-bottom:1px solid #d1d5db">t 值</th>
        <th style="padding:8px;text-align:right;border-bottom:1px solid #d1d5db">年化夏普</th>
        <th style="padding:8px;text-align:right;border-bottom:1px solid #d1d5db">DSR</th>
        <th style="padding:8px;text-align:right;border-bottom:1px solid #d1d5db">总收益</th>
        <th style="padding:8px;text-align:right;border-bottom:1px solid #d1d5db">最大回撤</th>
        <th style="padding:8px;text-align:center;border-bottom:1px solid #d1d5db">结论</th>
      </tr>
    </thead>
    <tbody>
      {"".join(rows_html)}
    </tbody>
  </table>
  <h3 style="margin:18px 0 8px;font-size:15px">策略思路与淘汰原因</h3>
  {"".join(cards_html)}
  <p style="margin-top:16px;font-size:12px;color:#6b7280">
    说明：初筛门槛为 <b>交易笔数 ≥ 100</b>、<b>t 值 &gt; 3.0</b> 且 <b>DSR &gt; 0.95</b>（按累计试错次数校正，防止反复试参碰运气）。
  </p>
</body></html>"""
    return text_body, html_body


def run_daily(dry_run=False):
    klines = fetch_binance_klines("BTCUSDT", "4h", "2018-01-01")
    funding = fetch_btc_funding_map("2019-09-01")
    attach_funding_to_klines(klines, funding)

    ctx = build_market_context(klines)
    cut = int(len(klines) * 0.7)
    klines_is = klines[:cut]

    prompt = f"""You are the Researcher on a systematic BTCUSDT 4h trading desk.
Read the market context and past trials below, then propose 3 distinct, non-overfit variations focused STRICTLY on the operator's core 4h Swing High/Low framework:
- Core framework: detect causal 4h Swing High (SH) and Swing Low (SL) (e.g. pdLeg(size) confirmed after `size` bars: peak `i-size` > max of `[i-size+1..i]` for SH, or < min for SL).
  1) High-volume breakdown below SL -> Short; high-volume breakout above SH -> Long.
  2) Failed breakdown (sweep below SL then close reclaims > SL within K bars) -> flip/enter Long; failed breakout above SH -> flip/enter Short.
- Observed benchmark facts in trials.csv:
  * Raw `user_swing50_vol12_both`: t=+2.79 (199 trades), MaxDD=74.0%.
  * `user_sw50_atr4_vol_target35` (4x ATR14 trailing stop + 35% EWMA vol target with 20% rebalance deadband): lifted t-stat to +3.49 (SR_ann=+1.39, 429 trades) and cut MaxDD to 32.2%, though DSR=0.5344 is still below 0.95.
  * `user_sw50_brk_atr4_vol35` (breakout-only, flat on reclaim, same risk rules): t=+3.38, MaxDD=24.2%, DSR=0.4680.
  * Bare `only_reclaim` without trend/breakout context lost -82%.
- Your job: build ON TOP of the `pdLeg(50) + 4x ATR stop + thresholded EWMA vol targeting` insight—test meaningful structural/regime filters (e.g. higher-timeframe EMA/Donchian trend alignment, funding-rate crowding filter, volume-spike quality, asymmetric breakout vs reclaim rules, or multi-swing confirmation) to push t-stat > 3.8 and DSR > 0.95 without overfitting. Do NOT repeat bare `only_reclaim` or raw unscaled `swing50`.
Rules:
- Only use causal information <= bar index i (NEVER look at i+1 or future bars, no global min/max/mean over the whole array).
- Each candidate must belong to one family: forced_flows, slow_reactions, microstructure, volatility.
- Each bar dict k in `klines` has keys: 't' (ms), 'o', 'h', 'l', 'c', 'v', 'funding' (latest known 8h funding rate, e.g. 0.0001 = 0.01%).
- `np` (numpy) and `math` are already in scope. Do NOT write import statements.
- Write `market_note` and every `thesis` in clear, concise Simplified Chinese (简体中文).
- Output strictly valid JSON:
{{
  "market_note": "用2句简体中文概括当前 BTC 4h 市场状态与资金结构",
  "candidates": [
    {{
      "name": "unique_snake_case_name",
      "family": "slow_reactions",
      "thesis": "用1句简体中文说明该变体如何改进 4h Swing 突破/收回策略（风控或过滤机制）",
      "code": "def generate_signal(klines):\\n    ..."
    }}
  ]
}}
`generate_signal(klines)` must return a list or numpy array of floats in [-1.0, 1.0] of length len(klines). Aim for >= 120 trades on {cut} bars with controlled turnover (remember 10 bps/side fee+slippage).

CONTEXT:
{ctx}
"""

    raw_resp, res_model = call_llm([{"role": "user", "content": prompt}], RESEARCHER_MODELS, temperature=0.5)
    plan = extract_json(raw_resp)
    candidates = plan.get("candidates", [])[:3]

    results = []
    for cand in candidates:
        name = cand.get("name", "unnamed")
        fam = cand.get("family", "unknown")
        thesis = cand.get("thesis", "")
        code = cand.get("code", "")
        try:
            fn = compile_signal_fn(code)
            check_causal(fn, klines_is)
            if dry_run:
                results.append({"name": name, "family": fam, "thesis": thesis, "status": "DRY_RUN_OK"})
                continue
            r = evaluate_hypothesis(name, fam, klines, fn, symbol="BTCUSDT", interval="4h", fee_bps=10.0, unlock_holdout=False, log=True)
            verifier_note = None
            if r["passed_is"]:
                v_prompt = (
                    f"You are the independent read-only Verifier. Inspect this BTCUSDT 4h candidate that passed IS gates "
                    f"(trades={r['is_70']['trades']}, t={r['is_70']['t_stat']}, DSR={r['dsr']}).\n"
                    f"Thesis: {thesis}\nCode:\n```python\n{code}\n```\n"
                    "Check strictly for subtle lookahead bias, parameter overfitting, or hidden turnover bugs. "
                    "Reply in Simplified Chinese: start with VERDICT: APPROVE or VERDICT: REJECT, followed by 3 concise bullet points."
                )
                verifier_note, ver_model = call_llm([{"role": "user", "content": v_prompt}], VERIFIER_MODELS, temperature=0.1, max_tokens=600)
                verifier_note = f"[{ver_model}] {verifier_note}"
            results.append({
                "name": name, "family": fam, "thesis": thesis, "code": code,
                "res": r, "verifier": verifier_note, "status": "EVALUATED",
                "timestamp_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            })
        except Exception as e:
            results.append({
                "name": name, "family": fam, "thesis": thesis, "code": code,
                "status": f"ERROR: {e}",
                "timestamp_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            })

    now_nz = datetime.now(NZ_TZ)
    total_trials = 0
    if os.path.exists(TRIALS_CSV):
        with open(TRIALS_CSV, "r", newline="") as f:
            total_trials = max(0, sum(1 for _ in f) - 1)
    ctx_stats = {"total_trials": total_trials, "is_bars": cut}

    text_body, html_body = build_email_bodies(now_nz, res_model, plan, results, ctx_stats)
    os.makedirs(REPORTS_DIR, exist_ok=True)
    report_path = os.path.join(REPORTS_DIR, f"daily_{now_nz.strftime('%Y-%m-%d')}.md")
    with open(report_path, "w") as f:
        f.write(text_body)
    print(text_body)
    print(f"Saved report -> {report_path}")

    if not dry_run:
        run_id = now_nz.strftime("%Y-%m-%d_%H%M%S")
        save_daily_run(
            run_id=run_id,
            date_nz=now_nz.strftime("%Y-%m-%d"),
            created_at_utc=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            model=res_model,
            market_note=plan.get("market_note", ""),
            results=results,
            total_trials=total_trials,
            text_body=text_body,
            html_body=html_body,
        )
        try:
            load_dotenv_file(Path("/home/jiaxu/Projects/FRVP/.env"))
            n_pass = sum(1 for x in results if x.get("status") == "EVALUATED" and x["res"]["passed_is"])
            subj = f"[BTC 4h 研究日报 {now_nz.strftime('%m-%d')}] 通过 {n_pass}/{len(results)} · {res_model}"
            send_mail(subject=subj, text_body=text_body, html_body=html_body, require_smtp=False)
        except Exception as e:
            print(f"[nightly_research] Email failed: {e}", file=sys.stderr)


if __name__ == "__main__":
    dry = "--dry-run" in sys.argv
    run_daily(dry_run=dry)
