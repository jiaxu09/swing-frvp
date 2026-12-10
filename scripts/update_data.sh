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

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Fetching klines (writes data/<SYMBOL>/klines_*.json)..."
/usr/bin/python3 "$ROOT_DIR/data/fetch_klines.py" --months 12 --outdir "$ROOT_DIR/data"

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Syncing klines + FRVP snapshots + calendar into MongoDB..."
"$NODE_BIN" "$ROOT_DIR/scripts/sync_to_mongo.js"

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Updating macro economic calendar in MongoDB..."
/usr/bin/python3 "$ROOT_DIR/data/fetch_calendar.py" --stdout \
  | "$NODE_BIN" "$ROOT_DIR/scripts/save_calendar_to_mongo.js" \
  || echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] WARNING: calendar update skipped" >&2

# Alerts are handled by Appwrite frvp-sync; this machine is a MongoDB data backup only.

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Update complete."
