#!/usr/bin/env bash
set -euo pipefail
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/systemd" && pwd)"
DST_DIR="$HOME/.config/systemd/user"
mkdir -p "$DST_DIR"
cp "$SRC_DIR/frvp-research-desk.service" "$DST_DIR/"
cp "$SRC_DIR/frvp-research-desk.timer" "$DST_DIR/"
cp "$SRC_DIR/frvp-research-weekly.service" "$DST_DIR/"
cp "$SRC_DIR/frvp-research-weekly.timer" "$DST_DIR/"
systemctl --user daemon-reload
systemctl --user enable --now frvp-research-desk.timer frvp-research-weekly.timer
systemctl --user list-timers 'frvp-research*' --no-pager
