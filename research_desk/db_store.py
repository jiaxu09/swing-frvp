#!/usr/bin/env python3
"""
Dual persistence for Research Desk:
  1. Local SQLite: research_desk/reports/desk.db
  2. MongoDB (SwingTrader): research_trials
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
