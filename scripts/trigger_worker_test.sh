#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
SECRET=$(grep '^CRON_SHARED_SECRET=' .env | cut -d= -f2-)
curl -s "https://frvp-alerts-worker.jiaxu99-w.workers.dev/?secret=${SECRET}" | head -c 2000
