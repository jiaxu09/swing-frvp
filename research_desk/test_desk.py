#!/usr/bin/env python3
"""Unit checks for risk_gate.py and backtester DSR math."""
import numpy as np
from risk_gate import compute_position_size, check_kill_switches
from backtester import compute_dsr, evaluate_returns

# 1. R < 1.5 must be rejected (Section V-A example: entry 100k, stop 98k, target 102k -> R=1.0 -> reject)
r1 = compute_position_size(10000, 100000, 98000, 102000, np.random.normal(0.0005, 0.01, 200))
assert not r1["approved"] and "rr_below" in r1["reason"], r1

# 2. Valid trade (target 104k -> R=2.0) must pass with qty <= q_risk (0.025 BTC for 0.5% of $10k / $2k)
r2 = compute_position_size(10000, 100000, 98000, 104000, np.random.normal(0.001, 0.01, 200))
assert r2["approved"] and r2["qty"] <= 0.025, r2

# 3. Kill switches (Table VIII)
k1 = check_kill_switches(daily_pnl_pct=-2.1, live_dd_pct=10.0, max_backtest_dd_pct=20.0)
assert k1["halt"] and any("daily_loss" in t for t in k1["triggers"]), k1
k2 = check_kill_switches(daily_pnl_pct=0.0, live_dd_pct=31.0, max_backtest_dd_pct=20.0)
assert k2["halt"] and any("drift_dd" in t for t in k2["triggers"]), k2
k3 = check_kill_switches(daily_pnl_pct=0.2, live_dd_pct=5.0, max_backtest_dd_pct=20.0)
assert not k3["halt"], k3

# 4. DSR monotonicity: more trials (N) must raise SR_0 and lower DSR
m = {"T": 10000, "trades": 200, "t_stat": 3.2, "sr_bar": 0.032, "sr_ann": 1.5, "skew": 0.0, "kurt": 3.0}
dsr1, sr0_1, _ = compute_dsr(m, [0.01] * 5)
dsr2, sr0_2, _ = compute_dsr(m, [0.01] * 500)
assert sr0_2 > sr0_1 and dsr2 < dsr1, (dsr1, dsr2, sr0_1, sr0_2)

print("All desk gate & DSR checks passed:", {"sample_sizing": r2, "dsr_N6": dsr1, "dsr_N501": dsr2})
