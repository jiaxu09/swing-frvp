#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

LOCK_FILE="${XDG_RUNTIME_DIR:-/tmp}/frvp-sync.lock"
exec 9>"$LOCK_FILE"
flock 9

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  NODE_BIN="$(ls -1 "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
fi
if [ -z "$NODE_BIN" ]; then
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] ERROR: node not found; cannot sync to MongoDB" >&2
  exit 1
fi

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Fetching klines and syncing directly to MongoDB..."
/usr/bin/python3 "$ROOT_DIR/data/fetch_klines.py" --months 12 --outdir "$ROOT_DIR/data" --stdout \
  | "$NODE_BIN" "$ROOT_DIR/scripts/save_klines_to_mongo.js" --stdin

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Computing FRVP replay snapshots into MongoDB for all symbols..."
"$NODE_BIN" "$ROOT_DIR/scripts/compute_frvp.js"

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Updating macro economic calendar in MongoDB..."
/usr/bin/python3 "$ROOT_DIR/data/fetch_calendar.py" --stdout \
  | "$NODE_BIN" "$ROOT_DIR/scripts/save_calendar_to_mongo.js" \
  || echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] WARNING: calendar update skipped" >&2

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Checking liquidity trap alerts across all symbols (mode=${FRVP_ALERT_MODE:-timer})..."
"$NODE_BIN" "$ROOT_DIR/scripts/check_trap_alerts.js" --mode "${FRVP_ALERT_MODE:-timer}" \
  || echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] WARNING: trap alert check failed" >&2

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Checking 1D/1W candle direction + FVG alerts across all symbols (mode=${FRVP_ALERT_MODE:-timer})..."
"$NODE_BIN" "$ROOT_DIR/scripts/check_candle_fvg_alerts.js" --mode "${FRVP_ALERT_MODE:-timer}" \
  || echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] WARNING: candle+FVG alert check failed" >&2

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Checking BTC 4H big-candle Value-Area breakout alerts (mode=${FRVP_ALERT_MODE:-timer})..."
"$NODE_BIN" "$ROOT_DIR/scripts/check_va_breakout_alerts.js" --mode "${FRVP_ALERT_MODE:-timer}" \
  || echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] WARNING: VA breakout alert check failed" >&2

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Update complete."
