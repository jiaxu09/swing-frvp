#!/usr/bin/env bash
# Boot catch-up script: wait until network/DNS is ready after machine power-on,
# then run a full kline sync across all 11 symbols and send email alerts if any
# new bull/bear traps occurred while the machine was shut down overnight.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Boot check started; waiting for network readiness..."
for i in $(seq 1 30); do
  if curl -fsS --max-time 3 "https://data-api.binance.vision/api/v3/ping" >/dev/null 2>&1; then
    echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Network ready (attempt $i)."
    break
  fi
  sleep 2
done

export FRVP_ALERT_MODE=boot
exec /bin/bash "$ROOT_DIR/scripts/update_data.sh"
