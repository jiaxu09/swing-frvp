#!/usr/bin/env bash
# Triggers the FRVP daily digest (1h/4h/1d/1w FRVP position vs latest UTC 1D close)
# by calling the frvp-api cron-sync relay, which asynchronously executes the
# frvp-sync Appwrite function with body {"digest": true}.
#
# Installed via crontab at UTC 00:10, shortly after the daily candle closes.
set -euo pipefail
cd "$(dirname "$0")/.."

# shellcheck disable=SC1091
source .env

API_BASE="https://frvp-api.sgp.appwrite.run"
HEADER_NAME="x-cron-secret"

curl -fsS -H "${HEADER_NAME}: ${CRON_API}" "${API_BASE}/api/cron-sync?mode=digest"
echo
