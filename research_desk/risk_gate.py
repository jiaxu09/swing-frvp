#!/usr/bin/env python3
"""
Locked Code-Only Risk Gate & Kill Switches (Section V of the paper).
NO AI session may modify or bypass this module.

Implements:
  - Fixed-fractional risk sizing (Eq. 17) + R >= 1.5 floor (Eq. 18)
  - EWMA volatility targeting with lambda = 0.94 (Eq. 19-20)
  - Fractional Kelly (1/4 Kelly, Eq. 21-23)
  - Final size q = min(q_risk, q_vol, q_kelly, q_cap) (Eq. 24)
  - Automatic kill switches (Table VIII + Eq. 25)
"""
import math
import numpy as np


def compute_position_size(
    equity_usd,
    entry_price,
    stop_price,
    target_price,
    returns_hist,
    risk_frac=0.005,        # 0.5% fixed risk per trade
    min_rr=1.5,             # minimum reward-to-risk ratio
    target_ann_vol=0.20,    # 20% annualized volatility target
    bars_per_year=2190,     # 4h bars per year
    kelly_fraction=0.25,    # quarter-Kelly
    max_cap_notional_mult=1.0,  # hard cap: <= 1x equity notional
    w_max=2.0,
):
    if equity_usd <= 0 or entry_price <= 0:
        return {"approved": False, "reason": "invalid_equity_or_price", "qty": 0.0}

    risk_per_unit = abs(entry_price - stop_price)
    reward_per_unit = abs(target_price - entry_price)
    if risk_per_unit <= 0:
        return {"approved": False, "reason": "zero_stop_distance", "qty": 0.0}

    rr = reward_per_unit / risk_per_unit
    if rr < min_rr:
        return {"approved": False, "reason": f"rr_below_{min_rr} ({rr:.2f})", "qty": 0.0}

    # 1. Fixed-fractional risk (Eq. 17)
    q_risk = (risk_frac * equity_usd) / risk_per_unit

    # 2. EWMA Volatility targeting (Eq. 19-20, lambda = 0.94)
    rets = np.asarray(returns_hist, dtype=np.float64)
    if len(rets) < 20:
        return {"approved": False, "reason": "insufficient_vol_history", "qty": 0.0}
    lam = 0.94
    var_hat = float(np.var(rets[:20]))
    for r in rets[20:]:
        var_hat = lam * var_hat + (1.0 - lam) * (float(r) ** 2)
    ann_vol = math.sqrt(max(1e-12, var_hat) * bars_per_year)
    w_t = min(target_ann_vol / ann_vol, w_max)
    q_vol = (w_t * equity_usd) / entry_price

    # 3. Fractional Kelly (Eq. 21-23)
    mu_bar = float(np.mean(rets))
    var_bar = float(np.var(rets, ddof=1))
    if mu_bar <= 0 or var_bar <= 1e-12:
        q_kelly = 0.0
    else:
        f_star = mu_bar / var_bar
        q_kelly = (kelly_fraction * f_star * equity_usd) / entry_price

    # 4. Hard notional cap (Eq. 24)
    q_cap = (max_cap_notional_mult * equity_usd) / entry_price
    q_final = max(0.0, min(q_risk, q_vol, q_kelly, q_cap))

    if q_final <= 0:
        return {"approved": False, "reason": "zero_kelly_or_size", "qty": 0.0}

    return {
        "approved": True,
        "qty": round(q_final, 6),
        "notional_usd": round(q_final * entry_price, 2),
        "rr": round(rr, 2),
        "components": {
            "q_risk": round(q_risk, 6),
            "q_vol": round(q_vol, 6),
            "q_kelly": round(q_kelly, 6),
            "q_cap": round(q_cap, 6),
        },
        "ann_vol_pct": round(ann_vol * 100.0, 2),
    }


def check_kill_switches(
    daily_pnl_pct,
    live_dd_pct,
    max_backtest_dd_pct,
    heartbeat_age_sec=0,
    spread_ratio=1.0,
    open_positions=0,
):
    """Evaluate Table VIII + Eq. (25) kill switches."""
    triggers = []
    if daily_pnl_pct <= -2.0:
        triggers.append("daily_loss_limit_2pct -> block_new_orders")
    if heartbeat_age_sec > 120:
        triggers.append("heartbeat_silent_2m -> cancel_all_orders")
    if max_backtest_dd_pct > 0 and live_dd_pct > 1.5 * max_backtest_dd_pct:
        triggers.append("drift_dd_1.5x_backtest -> demote_to_paper_and_halt")
    if spread_ratio >= 5.0:
        triggers.append("spread_5x_normal -> halt_market")
    if open_positions >= 5:
        triggers.append("max_5_open_positions -> block_new_orders")

    return {
        "halt": len(triggers) > 0,
        "triggers": triggers,
    }
