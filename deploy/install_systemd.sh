#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

mkdir -p "$UNIT_DIR"
cp "$ROOT_DIR/deploy/frvp-web.service" "$UNIT_DIR/"
cp "$ROOT_DIR/deploy/frvp-update.service" "$UNIT_DIR/"
cp "$ROOT_DIR/deploy/frvp-update.timer" "$UNIT_DIR/"

systemctl --user daemon-reload
systemctl --user enable --now frvp-web.service
systemctl --user enable --now frvp-update.timer

echo "Installed and enabled systemd user units:"
systemctl --user status frvp-web.service --no-pager || true
systemctl --user list-timers frvp-update.timer --no-pager || true
