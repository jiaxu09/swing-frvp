#!/usr/bin/env python3
"""
Weekly BTC 4h Research Summary & Synthesis (Chinese HTML + Text email + DB).
Aggregates the last 7 days of trials from desk.db (fallback trials.csv),
ranks Top candidates, summarizes by economic family, asks LLM for next-week
research focus, saves to SQLite + MongoDB, and sends Chinese HTML email.
"""
import csv
import os
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, "/home/jiaxu/Projects/FRVP/scripts")
from send_telegram import load_dotenv_file, send_mail

from backtester import REPORTS_DIR, TRIALS_CSV
from db_store import SQLITE_PATH, backfill_from_trials_csv, save_weekly_report
from nightly_research import RESEARCHER_MODELS, call_llm

NZ_TZ = ZoneInfo("Pacific/Auckland")
FAMILY_CN = {
    "forced_flows": "被迫平仓/资金流",
    "slow_reactions": "慢反应/趋势",
    "slow_reaction": "慢反应/趋势",
    "microstructure": "微观结构/量价",
    "volatility": "波动率/突破",
}


def load_trials(since_utc_iso):
    backfill_from_trials_csv()
    rows = []
    if os.path.exists(SQLITE_PATH):
        con = sqlite3.connect(SQLITE_PATH)
        con.row_factory = sqlite3.Row
        cur = con.execute("SELECT * FROM trials ORDER BY timestamp_utc ASC")
        rows = [dict(r) for r in cur.fetchall()]
        con.close()
    elif os.path.exists(TRIALS_CSV):
        with open(TRIALS_CSV, "r", newline="") as f:
            rows = list(csv.DictReader(f))
    week_rows = [r for r in rows if r["timestamp_utc"] >= since_utc_iso and r.get("verdict") != "ERROR"]
    return rows, week_rows


def build_weekly_bodies(now_nz, week_key, all_rows, week_rows, synthesis, synth_model):
    n_week = len(week_rows)
    n_pass = sum(1 for r in week_rows if r["verdict"] == "PASS")
    n_total = len(all_rows)

    by_fam = {}
    by_fam_cn = {}
    for r in week_rows:
        fam = r["family"]
        by_fam.setdefault(fam, []).append(r)

    top5 = sorted(
        week_rows,
        key=lambda r: (1 if r["verdict"] == "PASS" else 0, float(r["dsr"]), float(r["t_stat"])),
        reverse=True,
    )[:5]

    txt = [
        f"BTC 4h 量化研究周报（{week_key} · {now_nz.strftime('%Y-%m-%d %H:%M %Z')}）",
        f"本周试错：{n_week} 次 ｜ 通过门槛：{n_pass} 次 ｜ 历史累计：{n_total} 次",
        "",
        "【按策略类型统计】",
    ]
    for fam, items in sorted(by_fam.items()):
        label = FAMILY_CN.get(fam, fam)
        by_fam_cn.setdefault(label, []).extend(items)
    for label, items in sorted(by_fam_cn.items()):
        best_t = max(float(x["t_stat"]) for x in items)
        best_d = max(float(x["dsr"]) for x in items)
        txt.append(f"- {label}：{len(items)} 次 ｜ 最高 t={best_t:+.2f} ｜ 最高 DSR={best_d:.4f}")

    txt.append("")
    txt.append("【本周最接近过线 Top 5】")
    for i, r in enumerate(top5, 1):
        txt.append(
            f"{i}. {r['strategy']}（{FAMILY_CN.get(r['family'], r['family'])}）→ {r['verdict']}\n"
            f"   交易 {r['trades']} 笔 ｜ t={float(r['t_stat']):+.2f} ｜ 年化SR={float(r['sr_ann']):+.2f} ｜ "
            f"DSR={float(r['dsr']):.4f} ｜ 收益={float(r['tot_ret_pct']):+.1f}% ｜ 回撤={float(r['max_dd_pct']):.1f}%"
        )
    txt.append("")
    txt.append(f"【AI 周度复盘与下周研究建议（{synth_model}）】")
    txt.append(synthesis)
    text_body = "\n".join(txt)

    esc = lambda s: str(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    fam_rows_html = []
    for label, items in sorted(by_fam_cn.items()):
        best_t = max(float(x["t_stat"]) for x in items)
        best_d = max(float(x["dsr"]) for x in items)
        p_cnt = sum(1 for x in items if x["verdict"] == "PASS")
        fam_rows_html.append(
            f"<tr><td style='padding:8px;border-bottom:1px solid #e5e7eb'><b>{esc(label)}</b></td>"
            f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:right'>{len(items)}</td>"
            f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:right'>{p_cnt}</td>"
            f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:right'>{best_t:+.2f}</td>"
            f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:right'>{best_d:.4f}</td></tr>"
        )

    top_rows_html = []
    for r in top5:
        passed = r["verdict"] == "PASS"
        badge = (
            "<span style='background:#dcfce7;color:#166534;padding:2px 8px;border-radius:10px;font-weight:600'>通过</span>"
            if passed else
            "<span style='background:#fee2e2;color:#991b1b;padding:2px 8px;border-radius:10px;font-weight:600'>淘汰</span>"
        )
        top_rows_html.append(
            f"<tr>"
            f"<td style='padding:8px;border-bottom:1px solid #e5e7eb'><b>{esc(r['strategy'])}</b></td>"
            f"<td style='padding:8px;border-bottom:1px solid #e5e7eb'>{esc(FAMILY_CN.get(r['family'], r['family']))}</td>"
            f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:right'>{r['trades']}</td>"
            f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:right'>{float(r['t_stat']):+.2f}</td>"
            f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:right'>{float(r['dsr']):.4f}</td>"
            f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:right'>{float(r['tot_ret_pct']):+.1f}%</td>"
            f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:right'>{float(r['max_dd_pct']):.1f}%</td>"
            f"<td style='padding:8px;border-bottom:1px solid #e5e7eb;text-align:center'>{badge}</td>"
            f"</tr>"
        )

    synth_html = "<br>".join(esc(line) for line in synthesis.splitlines())
    html_body = f"""<!doctype html>
<html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;color:#111827;line-height:1.6;max-width:760px;margin:0 auto;padding:16px">
  <h2 style="margin:0 0 6px;color:#0f172a">BTC 4h 量化研究周报（{esc(week_key)}）</h2>
  <p style="margin:0 0 14px;font-size:13px;color:#4b5563">
    生成时间：{esc(now_nz.strftime('%Y-%m-%d %H:%M'))} NZT ｜ 本周试错：<b>{n_week}</b> 次 ｜ 通过门槛：<b>{n_pass}</b> 次 ｜ 历史累计：<b>{n_total}</b> 次
  </p>
  <h3 style="margin:14px 0 8px;font-size:15px">一、按策略类型表现</h3>
  <table style="width:100%;border-collapse:collapse;font-size:13px;background:#fff;border:1px solid #e5e7eb">
    <thead><tr style="background:#f3f4f6;color:#374151">
      <th style="padding:8px;text-align:left;border-bottom:1px solid #d1d5db">类型</th>
      <th style="padding:8px;text-align:right;border-bottom:1px solid #d1d5db">试错数</th>
      <th style="padding:8px;text-align:right;border-bottom:1px solid #d1d5db">通过</th>
      <th style="padding:8px;text-align:right;border-bottom:1px solid #d1d5db">最高 t 值</th>
      <th style="padding:8px;text-align:right;border-bottom:1px solid #d1d5db">最高 DSR</th>
    </tr></thead>
    <tbody>{"".join(fam_rows_html)}</tbody>
  </table>
  <h3 style="margin:18px 0 8px;font-size:15px">二、本周最接近过线 Top 5</h3>
  <table style="width:100%;border-collapse:collapse;font-size:13px;background:#fff;border:1px solid #e5e7eb">
    <thead><tr style="background:#f3f4f6;color:#374151">
      <th style="padding:8px;text-align:left;border-bottom:1px solid #d1d5db">策略名称</th>
      <th style="padding:8px;text-align:left;border-bottom:1px solid #d1d5db">类型</th>
      <th style="padding:8px;text-align:right;border-bottom:1px solid #d1d5db">交易数</th>
      <th style="padding:8px;text-align:right;border-bottom:1px solid #d1d5db">t 值</th>
      <th style="padding:8px;text-align:right;border-bottom:1px solid #d1d5db">DSR</th>
      <th style="padding:8px;text-align:right;border-bottom:1px solid #d1d5db">收益</th>
      <th style="padding:8px;text-align:right;border-bottom:1px solid #d1d5db">回撤</th>
      <th style="padding:8px;text-align:center;border-bottom:1px solid #d1d5db">结论</th>
    </tr></thead>
    <tbody>{"".join(top_rows_html)}</tbody>
  </table>
  <div style="margin-top:18px;padding:12px 14px;background:#eff6ff;border-left:4px solid #2563eb;border-radius:4px">
    <div style="font-weight:600;color:#1e40af;margin-bottom:4px">三、周度复盘与下周研究方向（{esc(synth_model)}）</div>
    <div style="font-size:13.5px;color:#1f2937">{synth_html}</div>
  </div>
</body></html>"""
    return text_body, html_body


def main():
    now_utc = datetime.now(timezone.utc)
    now_nz = now_utc.astimezone(NZ_TZ)
    since_utc = (now_utc - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ")
    end_utc = now_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    iso_yr, iso_wk, _ = now_nz.isocalendar()
    week_key = f"{iso_yr}-W{iso_wk:02d}"

    all_rows, week_rows = load_trials(since_utc)
    if not week_rows:
        print("No weekly trials to summarize.")
        return

    summary_lines = []
    for r in week_rows:
        summary_lines.append(
            f"- {r['strategy']} ({r['family']}): trades={r['trades']}, t={float(r['t_stat']):+.2f}, "
            f"SR_ann={float(r['sr_ann']):+.2f}, DSR={float(r['dsr']):.4f}, ret={float(r['tot_ret_pct']):+.1f}%, "
            f"dd={float(r['max_dd_pct']):.1f}%, verdict={r['verdict']}"
        )

    prompt = (
        "你是 BTC 4h 量化研究总监。请根据本周所有策略试错的真实结果（全部在前 70% 训练集、10 bps 单边成本下测试），"
        "用简体中文写一段简练、务实的周度复盘（不超过 250 字，分 3 条要点）：\n"
        "1. 哪类策略机制本周相对最有潜力、卡在什么瓶颈（样本笔数、换手率、还是回撤）；\n"
        "2. 哪类思路已经证明无效、下周应停止重复；\n"
        "3. 下周最值得探索的具体改进方向。\n\n"
        "本周试错数据：\n" + "\n".join(summary_lines)
    )
    synthesis, synth_model = call_llm([{"role": "user", "content": prompt}], RESEARCHER_MODELS, temperature=0.3, max_tokens=700)

    text_body, html_body = build_weekly_bodies(now_nz, week_key, all_rows, week_rows, synthesis, synth_model)
    os.makedirs(REPORTS_DIR, exist_ok=True)
    out_path = os.path.join(REPORTS_DIR, f"weekly_{week_key}.md")
    with open(out_path, "w") as f:
        f.write(text_body)
    print(text_body)
    print(f"Saved weekly report -> {out_path}")

    save_weekly_report({
        "week_key": week_key,
        "created_at_utc": end_utc,
        "window_start_utc": since_utc,
        "window_end_utc": end_utc,
        "week_trials": len(week_rows),
        "week_passed": sum(1 for r in week_rows if r["verdict"] == "PASS"),
        "total_trials": len(all_rows),
        "synthesis": synthesis,
        "text_body": text_body,
        "html_body": html_body,
    })

    if "--no-email" not in sys.argv:
        load_dotenv_file(Path("/home/jiaxu/Projects/FRVP/.env"))
        n_pass = sum(1 for r in week_rows if r["verdict"] == "PASS")
        subj = f"[BTC 4h 研究周报 {week_key}] 本周 {len(week_rows)} 轮 · 通过 {n_pass}"
        send_mail(subject=subj, text_body=text_body, html_body=html_body, require_smtp=False)


if __name__ == "__main__":
    main()
