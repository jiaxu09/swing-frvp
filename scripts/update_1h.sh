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

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Refreshing 1h klines (BTC/Binance) and syncing to MongoDB..."
/usr/bin/python3 "$ROOT_DIR/data/fetch_klines.py" --symbols BTC --outdir "$ROOT_DIR/data" --stdout \
  | "$NODE_BIN" "$ROOT_DIR/scripts/save_klines_to_mongo.js" --stdin

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Checking BTC liquidity trap alerts..."
# Note: VA breakout / candle+FVG checks run on the main 4h/1d/1w update_data.sh cycle, not here.
"$NODE_BIN" "$ROOT_DIR/scripts/check_trap_alerts.js" --symbols BTC --mode timer \
  || echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] WARNING: trap alert check failed" >&2

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] 1h update complete."
