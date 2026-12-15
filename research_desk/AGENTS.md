# Research Desk Operating Rules (4h / 1d Crypto Edition)

Adapted from the "One-Person Hedge Fund" separation-of-duties architecture:

- **MISSION**: Find, test, and reject strategies rigorously. No real orders.
- **SPLIT**: Tune ONLY on the first 70% of bars. The last 30% stays untouched (`--unlock-holdout` is operator-only, run once per candidate).
- **NO PEEKING**: Signals at bar `t` may only use data `<= t`, and positions take effect on bar `t + 1` (`shift(1)`).
- **COSTS**: Default `10 bps` (`0.10%`) per side (fee + spread + slippage) on every change in position (`|pos[t] - pos[t-1]|`).
- **TRIALS**: Every single backtest run (including failures) is appended to `reports/trials.csv`. Never delete or filter rows.
- **THE BAR**:
  - `trades >= 100` on the 70% tuning split
  - `t_stat > 3.0`
  - Trial-adjusted **Deflated Sharpe Ratio** `DSR > 0.95`
- **RISK GATE**: `risk_gate.py` is deterministic code with zero AI involvement (`R >= 1.5`, `0.5%` fixed-fractional risk, EWMA vol target `lambda=0.94`, `1/4 Kelly`, and automatic kill switches at `2%` daily loss or `DD_live > 1.5 * max_DD_backtest`).
