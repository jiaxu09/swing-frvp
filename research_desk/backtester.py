#!/usr/bin/env python3
"""
Deterministic Backtester & Deflated Sharpe Ratio (DSR) Verification Harness.
Pure Python + NumPy + SciPy. Zero AI in the measurement loop.

Implements:
  - Strict 70/30 in-sample / untouched holdout split
  - 1-bar signal lag (no lookahead): pos[t] = signal[t - 1]
  - Proportional transaction costs + slippage (default 10 bps per side)
  - Trial-adjusted Deflated Sharpe Ratio (Bailey & López de Prado 2014, Eq. 10-11)
  - Append-only audit log in reports/trials.csv
  - 20,000-bar random-walk null sanity check
"""
import csv
import json
import math
import os
import time
import urllib.parse
import urllib.request
import numpy as np
from scipy.stats import norm

DESK_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(DESK_DIR, "data")
REPORTS_DIR = os.path.join(DESK_DIR, "reports")
TRIALS_CSV = os.path.join(REPORTS_DIR, "trials.csv")

EULER_GAMMA = 0.5772156649015329
BARS_PER_YEAR = {"1h": 8760, "4h": 2190, "1d": 365}


def fetch_binance_klines(symbol="BTCUSDT", interval="4h", start_date="2018-01-01"):
    """Fetch full historical klines from Binance public vision API and cache locally."""
    os.makedirs(DATA_DIR, exist_ok=True)
    cache_path = os.path.join(DATA_DIR, f"{symbol.lower()}_{interval}.json")
    if os.path.exists(cache_path) and time.time() - os.path.getmtime(cache_path) < 3600 * 12:
        with open(cache_path, "r") as f:
            return json.load(f)

    step_ms = {"1h": 3600_000, "4h": 14400_000, "1d": 86400_000}[interval]
    start_ms = int(time.mktime(time.strptime(start_date, "%Y-%m-%d")) * 1000)
    end_ms = int(time.time() * 1000)
    rows = []
    url = "https://data-api.binance.vision/api/v3/klines"
    cur = start_ms
    while cur < end_ms:
        q = urllib.parse.urlencode({
            "symbol": symbol,
            "interval": interval,
            "startTime": cur,
            "limit": 1000,
        })
        with urllib.request.urlopen(f"{url}?{q}", timeout=20) as resp:
            batch = json.loads(resp.read().decode())
        if not batch:
            break
        rows.extend(batch)
        cur = batch[-1][0] + step_ms
        time.sleep(0.08)

    # Drop unclosed final bar
    if rows:
        rows = rows[:-1]
    parsed = [
        {
            "t": int(r[0]),
            "o": float(r[1]),
            "h": float(r[2]),
            "l": float(r[3]),
            "c": float(r[4]),
            "v": float(r[5]),
        }
        for r in rows
    ]
    with open(cache_path, "w") as f:
        json.dump(parsed, f)
    return parsed


def run_backtest_vector(closes, signal, fee_bps=10.0, bars_per_year=2190):
    """
    Core backtest matching Listing 2 of the paper:
      pos[t] = signal[t-1] (0 for t=0)
      ret[t] = closes[t]/closes[t-1] - 1
      turnover[t] = |pos[t] - pos[t-1]|
      net[t] = pos[t] * ret[t] - (fee_bps / 1e4) * turnover[t]
    """
    closes = np.asarray(closes, dtype=np.float64)
    sig = np.asarray(signal, dtype=np.float64)
    n = len(closes)
    if len(sig) != n:
        raise ValueError("signal length must match closes length")

    pos = np.zeros(n, dtype=np.float64)
    pos[1:] = np.nan_to_num(sig[:-1], nan=0.0)

    ret = np.zeros(n, dtype=np.float64)
    ret[1:] = (closes[1:] / closes[:-1]) - 1.0

    pos_prev = np.zeros(n, dtype=np.float64)
    pos_prev[1:] = pos[:-1]
    turnover = np.abs(pos - pos_prev)

    cost = turnover * (fee_bps / 1e4)
    net = pos * ret - cost

    # Count entries / position flips where exposure becomes non-zero or reverses
    trades = int(np.sum((turnover > 1e-9) & (np.abs(pos) > 1e-9)))

    return evaluate_returns(net[1:], trades=trades, bars_per_year=bars_per_year)


def evaluate_returns(net, trades, bars_per_year=2190):
    """Compute t-stat, non-annualized & annualized Sharpe, skewness, kurtosis, maxDD."""
    net = np.asarray(net, dtype=np.float64)
    T = len(net)
    if T < 30:
        return {"T": T, "trades": trades, "t_stat": 0.0, "sr_bar": 0.0, "sr_ann": 0.0,
                "skew": 0.0, "kurt": 3.0, "tot_ret_pct": 0.0, "max_dd_pct": 0.0}

    mean_r = float(np.mean(net))
    std_r = float(np.std(net, ddof=1))
    if std_r <= 1e-12:
        return {"T": T, "trades": trades, "t_stat": 0.0, "sr_bar": 0.0, "sr_ann": 0.0,
                "skew": 0.0, "kurt": 3.0, "tot_ret_pct": 0.0, "max_dd_pct": 0.0}

    sr_bar = mean_r / std_r
    t_stat = sr_bar * math.sqrt(T)
    sr_ann = sr_bar * math.sqrt(bars_per_year)

    z = (net - mean_r) / std_r
    skew = float(np.mean(z ** 3))
    kurt = float(np.mean(z ** 4))  # Pearson kurtosis (3.0 for Gaussian)

    eq = np.cumprod(1.0 + net)
    peak = np.maximum.accumulate(eq)
    dd = (peak - eq) / peak
    max_dd_pct = float(np.max(dd) * 100.0)
    tot_ret_pct = float((eq[-1] - 1.0) * 100.0)

    return {
        "T": T,
        "trades": int(trades),
        "t_stat": round(t_stat, 4),
        "sr_bar": round(sr_bar, 6),
        "sr_ann": round(sr_ann, 4),
        "skew": round(skew, 4),
        "kurt": round(kurt, 4),
        "tot_ret_pct": round(tot_ret_pct, 2),
        "max_dd_pct": round(max_dd_pct, 2),
    }


def load_trial_sharpes():
    """Read past per-bar Sharpe ratios from append-only trials.csv."""
    if not os.path.exists(TRIALS_CSV):
        return []
    srs = []
    with open(TRIALS_CSV, "r", newline="") as f:
        reader = csv.DictReader(f)
        for row in reader:
            try:
                srs.append(float(row["sr_bar"]))
            except (KeyError, ValueError):
                pass
    return srs


def compute_dsr(metrics, prior_srs):
    """
    Bailey & López de Prado (2014) Deflated Sharpe Ratio, Equations (10) & (11):
      SR_0 = sqrt(V{SR_n}) * ((1 - gamma) * Phi^-1(1 - 1/N) + gamma * Phi^-1(1 - 1/(N*e)))
      DSR  = Phi( (SR_hat - SR_0) * sqrt(T - 1) / sqrt(1 - skew*SR_hat + ((kurt - 1)/4)*SR_hat^2) )
    Note: SR_hat and V{SR_n} are on the per-bar scale matching T.
    """
    T = metrics["T"]
    sr_hat = metrics["sr_bar"]
    skew = metrics["skew"]
    kurt = metrics["kurt"]

    all_srs = list(prior_srs) + [sr_hat]
    N = max(1, len(all_srs))

    # Variance floor at theoretical 1/T (independent null trials) so clustered
    # failures in trials.csv can never artificially shrink SR_0 below Table V.
    emp_var = float(np.var(all_srs, ddof=1)) if len(all_srs) >= 5 else 0.0
    var_sr = max(1.0 / max(1, T), emp_var)

    if N <= 1:
        sr_0 = 0.0
    else:
        z1 = norm.ppf(1.0 - 1.0 / N)
        z2 = norm.ppf(1.0 - 1.0 / (N * math.e))
        sr_0 = math.sqrt(var_sr) * ((1.0 - EULER_GAMMA) * z1 + EULER_GAMMA * z2)

    denom_inner = 1.0 - skew * sr_hat + ((kurt - 1.0) / 4.0) * (sr_hat ** 2)
    denom = math.sqrt(max(1e-9, denom_inner))
    dsr_z = (sr_hat - sr_0) * math.sqrt(max(1, T - 1)) / denom
    dsr = float(norm.cdf(dsr_z))
    return round(dsr, 6), round(sr_0, 6), N


def log_trial(name, family, symbol, interval, fee_bps, metrics, dsr, sr_0, n_trials, passed, split="IS_70"):
    os.makedirs(REPORTS_DIR, exist_ok=True)
    exists = os.path.exists(TRIALS_CSV)
    fields = [
        "timestamp_utc", "strategy", "family", "symbol", "interval", "split",
        "fee_bps", "T", "trades", "t_stat", "sr_bar", "sr_ann", "sr_0",
        "n_trials", "dsr", "tot_ret_pct", "max_dd_pct", "verdict",
    ]
    with open(TRIALS_CSV, "a", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fields)
        if not exists:
            w.writeheader()
        w.writerow({
            "timestamp_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "strategy": name,
            "family": family,
            "symbol": symbol,
            "interval": interval,
            "split": split,
            "fee_bps": fee_bps,
            "T": metrics["T"],
            "trades": metrics["trades"],
            "t_stat": metrics["t_stat"],
            "sr_bar": metrics["sr_bar"],
            "sr_ann": metrics["sr_ann"],
            "sr_0": sr_0,
            "n_trials": n_trials,
            "dsr": dsr,
            "tot_ret_pct": metrics["tot_ret_pct"],
            "max_dd_pct": metrics["max_dd_pct"],
            "verdict": "PASS" if passed else "REJECT",
        })


def evaluate_hypothesis(name, family, klines, signal_fn, symbol="BTCUSDT", interval="4h",
                        fee_bps=10.0, unlock_holdout=False, log=True):
    """Run strict 70% tuning evaluation (and optionally 30% holdout if unlocked)."""
    n = len(klines)
    cut = int(n * 0.7)
    closes = np.array([k["c"] for k in klines], dtype=np.float64)
    sig_full = np.asarray(signal_fn(klines), dtype=np.float64)

    # Evaluate ONLY on first 70% for tuning
    m_is = run_backtest_vector(closes[:cut], sig_full[:cut], fee_bps=fee_bps, bars_per_year=BARS_PER_YEAR[interval])
    prior_srs = load_trial_sharpes()
    dsr, sr_0, n_trials = compute_dsr(m_is, prior_srs)

    passed_is = (m_is["trades"] >= 100) and (m_is["t_stat"] > 3.0) and (dsr > 0.95)
    if log:
        log_trial(name, family, symbol, interval, fee_bps, m_is, dsr, sr_0, n_trials, passed_is, split="IS_70")

    res = {"name": name, "family": family, "is_70": m_is, "dsr": dsr, "sr_0": sr_0,
           "n_trials": n_trials, "passed_is": passed_is}

    if unlock_holdout:
        # Evaluate on last 30% using a 1-bar warm boundary from cut-1
        sig_oos = sig_full[cut - 1:]
        m_oos = run_backtest_vector(closes[cut - 1:], sig_oos, fee_bps=fee_bps, bars_per_year=BARS_PER_YEAR[interval])
        res["oos_30"] = m_oos
    return res


def random_walk_sanity_check(n_bars=20000, seed=42):
    """Verify the harness rejects simple momentum/reversion rules on pure random walks."""
    rng = np.random.default_rng(seed)
    rets = rng.normal(0.0, 0.015, size=n_bars)
    closes = 50000.0 * np.exp(np.cumsum(rets))

    # Test both trend-following (20-bar breakout) and mean-reversion (-1 * 5-bar z-score)
    sig_mom = np.zeros(n_bars)
    sig_rev = np.zeros(n_bars)
    for i in range(20, n_bars):
        sig_mom[i] = 1.0 if closes[i] > np.mean(closes[i - 20:i]) else -1.0
        sig_rev[i] = -1.0 if closes[i] > np.mean(closes[i - 5:i]) else 1.0

    m_mom = run_backtest_vector(closes, sig_mom, fee_bps=10.0)
    m_rev = run_backtest_vector(closes, sig_rev, fee_bps=10.0)
    return m_mom, m_rev


if __name__ == "__main__":
    m_mom, m_rev = random_walk_sanity_check()
    print("=== 20,000-bar Random Walk Sanity Check (10 bps/side) ===")
    print(" Momentum side:", m_mom, "REJECTED?" , m_mom["t_stat"] <= 3.0)
    print(" Reversion side:", m_rev, "REJECTED?", m_rev["t_stat"] <= 3.0)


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

