---
name: btc-swing-json
description: >-
  Fetch live BTC 4h swing high/low aggregated Spot & Perp CVD, Aggregated OI,
  1h/4h/1d FRVP levels, recent 72h 1h micro series, and derivatives snapshot
  (funding, basis/premium, liquidations & heatmap, top trader position ratio,
  orderbook depth) from CoinGlass and output structured JSON. Use when the user
  invokes /btc-swing-json or asks to run the BTC 4h swing CVD/OI/FRVP JSON export.
---

# BTC 4h Swing CVD / OI / FRVP JSON

Run the unified CoinGlass + FRVP aggregation script using the active BTC 4h
Swing High / Low range (`pdLeg swingSize=50`), then present the JSON output.

## Steps

1. Execute the refresh + export script with `--refresh --summary`:
   ```bash
   node /home/jiaxu/Projects/coinglass/tools/swing_cvd_oi_frvp.js --refresh --summary
   ```
   - `--refresh` updates BTC `1h` / `4h` / `1d` / `1w` klines via `/home/jiaxu/Projects/FRVP/data/fetch_klines.py --symbols BTC` before computing FRVP and querying CoinGlass.
   - The full payload (including all 4h and 72h 1h `series` arrays) is saved to `/home/jiaxu/Projects/FRVP/data/BTC/swing_cvd_oi_frvp_4h.json`.
   - `--summary` prints the concise JSON (without bulky full-leg `series` arrays, keeping `recent_72h.series_tail_12` and full `funding_rate_history_8h`) to stdout.
   - If the user explicitly asks for the complete raw `series` in stdout, pass `--json` instead of `--summary`.

2. Verify the command exits with code `0` and stdout is valid JSON.

3. Reply to the user with:
   - A clickable link to the saved full JSON file: [swing_cvd_oi_frvp_4h.json](file:///home/jiaxu/Projects/FRVP/data/BTC/swing_cvd_oi_frvp_4h.json)
   - The exact JSON output inside a ```json code block (do not fabricate or alter numbers).
