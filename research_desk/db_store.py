#!/usr/bin/env python3
"""
Dual persistence for Research Desk:
  1. Local SQLite: research_desk/reports/desk.db
  2. MongoDB (SwingTrader): research_daily_reports, research_trials, research_weekly_reports
"""
import csv
import hashlib
import json
import os
import sqlite3
import subprocess
import sys

from backtester import DESK_DIR, REPORTS_DIR, TRIALS_CSV

SQLITE_PATH = os.path.join(REPORTS_DIR, "desk.db")
MONGO_BRIDGE = os.path.join(DESK_DIR, "save_to_mongo.js")


def _conn():
    os.makedirs(REPORTS_DIR, exist_ok=True)
    con = sqlite3.connect(SQLITE_PATH)
    con.execute("""
        CREATE TABLE IF NOT EXISTS daily_reports (
            run_id TEXT PRIMARY KEY,
            date_nz TEXT,
            created_at_utc TEXT,
            model TEXT,
            market_note TEXT,
            passed_count INTEGER,
            total_count INTEGER,
            total_trials INTEGER,
            text_body TEXT,
            html_body TEXT
        )
    """)
    con.execute("""
        CREATE TABLE IF NOT EXISTS trials (
            trial_id TEXT PRIMARY KEY,
            run_id TEXT,
            timestamp_utc TEXT,
            date_nz TEXT,
            strategy TEXT,
            family TEXT,
            symbol TEXT,
            interval TEXT,
            fee_bps REAL,
            T INTEGER,
            trades INTEGER,
            t_stat REAL,
            sr_bar REAL,
            sr_ann REAL,
            sr_0 REAL,
            n_trials INTEGER,
            dsr REAL,
            tot_ret_pct REAL,
            max_dd_pct REAL,
            verdict TEXT,
            thesis TEXT,
            code TEXT,
            verifier TEXT,
            error TEXT
        )
    """)
    con.execute("""
        CREATE TABLE IF NOT EXISTS weekly_reports (
            week_key TEXT PRIMARY KEY,
            created_at_utc TEXT,
            window_start_utc TEXT,
            window_end_utc TEXT,
            week_trials INTEGER,
            week_passed INTEGER,
            total_trials INTEGER,
            synthesis TEXT,
            text_body TEXT,
            html_body TEXT
        )
    """)
    con.commit()
    return con


def _push_mongo(payload):
    try:
        proc = subprocess.run(
            ["node", MONGO_BRIDGE],
            input=json.dumps(payload),
            text=True,
            capture_output=True,
            timeout=25,
        )
        if proc.stdout.strip():
            print(proc.stdout.strip())
        if proc.returncode != 0 and proc.stderr.strip():
            print(proc.stderr.strip(), file=sys.stderr)
    except Exception as e:
        print(f"[db_store] Mongo push warning: {e}", file=sys.stderr)


def make_trial_id(timestamp_utc, strategy):
    return hashlib.sha1(f"{timestamp_utc}|{strategy}".encode()).hexdigest()[:16]


def save_daily_run(run_id, date_nz, created_at_utc, model, market_note, results, total_trials, text_body, html_body):
    n_pass = sum(1 for x in results if x.get("status") == "EVALUATED" and x["res"]["passed_is"])
    con = _conn()
    con.execute(
        """INSERT OR REPLACE INTO daily_reports
           (run_id, date_nz, created_at_utc, model, market_note, passed_count, total_count, total_trials, text_body, html_body)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (run_id, date_nz, created_at_utc, model, market_note, n_pass, len(results), total_trials, text_body, html_body),
    )

    trial_docs = []
    for item in results:
        if item.get("status") == "EVALUATED":
            r = item["res"]
            m = r["is_70"]
            ts = item.get("timestamp_utc", created_at_utc)
            tid = make_trial_id(ts, item["name"])
            doc = {
                "trial_id": tid,
                "run_id": run_id,
                "timestamp_utc": ts,
                "date_nz": date_nz,
                "strategy": item["name"],
                "family": item["family"],
                "symbol": "BTCUSDT",
                "interval": "4h",
                "fee_bps": 10.0,
                "T": m["T"],
                "trades": m["trades"],
                "t_stat": m["t_stat"],
                "sr_bar": m["sr_bar"],
                "sr_ann": m["sr_ann"],
                "sr_0": r["sr_0"],
                "n_trials": r["n_trials"],
                "dsr": r["dsr"],
                "tot_ret_pct": m["tot_ret_pct"],
                "max_dd_pct": m["max_dd_pct"],
                "verdict": "PASS" if r["passed_is"] else "REJECT",
                "thesis": item.get("thesis", ""),
                "code": item.get("code", ""),
                "verifier": item.get("verifier") or "",
                "error": "",
            }
        else:
            ts = item.get("timestamp_utc", created_at_utc)
            tid = make_trial_id(ts, item["name"])
            doc = {
                "trial_id": tid,
                "run_id": run_id,
                "timestamp_utc": ts,
                "date_nz": date_nz,
                "strategy": item["name"],
                "family": item["family"],
                "symbol": "BTCUSDT",
                "interval": "4h",
                "fee_bps": 10.0,
                "T": 0,
                "trades": 0,
                "t_stat": 0.0,
                "sr_bar": 0.0,
                "sr_ann": 0.0,
                "sr_0": 0.0,
                "n_trials": total_trials,
                "dsr": 0.0,
                "tot_ret_pct": 0.0,
                "max_dd_pct": 0.0,
                "verdict": "ERROR",
                "thesis": item.get("thesis", ""),
                "code": item.get("code", ""),
                "verifier": "",
                "error": item.get("status", ""),
            }
        con.execute(
            """INSERT OR REPLACE INTO trials
               (trial_id, run_id, timestamp_utc, date_nz, strategy, family, symbol, interval,
                fee_bps, T, trades, t_stat, sr_bar, sr_ann, sr_0, n_trials, dsr,
                tot_ret_pct, max_dd_pct, verdict, thesis, code, verifier, error)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            tuple(doc[k] for k in [
                "trial_id", "run_id", "timestamp_utc", "date_nz", "strategy", "family",
                "symbol", "interval", "fee_bps", "T", "trades", "t_stat", "sr_bar",
                "sr_ann", "sr_0", "n_trials", "dsr", "tot_ret_pct", "max_dd_pct",
                "verdict", "thesis", "code", "verifier", "error",
            ]),
        )
        trial_docs.append(doc)
    con.commit()
    con.close()

    report_doc = {
        "run_id": run_id,
        "date_nz": date_nz,
        "created_at_utc": created_at_utc,
        "model": model,
        "market_note": market_note,
        "passed_count": n_pass,
        "total_count": len(results),
        "total_trials": total_trials,
        "text_body": text_body,
        "html_body": html_body,
    }
    _push_mongo({"kind": "daily", "report": report_doc, "trials": trial_docs})


def save_weekly_report(doc):
    con = _conn()
    con.execute(
        """INSERT OR REPLACE INTO weekly_reports
           (week_key, created_at_utc, window_start_utc, window_end_utc,
            week_trials, week_passed, total_trials, synthesis, text_body, html_body)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            doc["week_key"], doc["created_at_utc"], doc["window_start_utc"], doc["window_end_utc"],
            doc["week_trials"], doc["week_passed"], doc["total_trials"], doc["synthesis"],
            doc["text_body"], doc["html_body"],
        ),
    )
    con.commit()
    con.close()
    _push_mongo({"kind": "weekly", "report": doc})


def backfill_from_trials_csv():
    """Backfill existing rows from reports/trials.csv into SQLite & MongoDB."""
    if not os.path.exists(TRIALS_CSV):
        return 0
    con = _conn()
    docs = []
    with open(TRIALS_CSV, "r", newline="") as f:
        for row in csv.DictReader(f):
            tid = make_trial_id(row["timestamp_utc"], row["strategy"])
            doc = {
                "trial_id": tid,
                "run_id": f"csv_{row['timestamp_utc'][:10]}",
                "timestamp_utc": row["timestamp_utc"],
                "date_nz": row["timestamp_utc"][:10],
                "strategy": row["strategy"],
                "family": row["family"],
                "symbol": row["symbol"],
                "interval": row["interval"],
                "fee_bps": float(row["fee_bps"]),
                "T": int(row["T"]),
                "trades": int(row["trades"]),
                "t_stat": float(row["t_stat"]),
                "sr_bar": float(row["sr_bar"]),
                "sr_ann": float(row["sr_ann"]),
                "sr_0": float(row["sr_0"]),
                "n_trials": int(row["n_trials"]),
                "dsr": float(row["dsr"]),
                "tot_ret_pct": float(row["tot_ret_pct"]),
                "max_dd_pct": float(row["max_dd_pct"]),
                "verdict": row["verdict"],
                "thesis": "",
                "code": "",
                "verifier": "",
                "error": "",
            }
            con.execute(
                """INSERT OR IGNORE INTO trials
                   (trial_id, run_id, timestamp_utc, date_nz, strategy, family, symbol, interval,
                    fee_bps, T, trades, t_stat, sr_bar, sr_ann, sr_0, n_trials, dsr,
                    tot_ret_pct, max_dd_pct, verdict, thesis, code, verifier, error)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                tuple(doc[k] for k in [
                    "trial_id", "run_id", "timestamp_utc", "date_nz", "strategy", "family",
                    "symbol", "interval", "fee_bps", "T", "trades", "t_stat", "sr_bar",
                    "sr_ann", "sr_0", "n_trials", "dsr", "tot_ret_pct", "max_dd_pct",
                    "verdict", "thesis", "code", "verifier", "error",
                ]),
            )
            docs.append(doc)
    con.commit()
    con.close()
    _push_mongo({"kind": "backfill_trials", "trials": docs})
    return len(docs)
