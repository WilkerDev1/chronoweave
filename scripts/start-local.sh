#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build
mkdir -p "$HOME/.config/systemd/user"
install -m 644 deploy/local-tracker.service "$HOME/.config/systemd/user/local-tracker.service"
systemctl --user daemon-reload
systemctl --user restart local-tracker.service
systemctl --user is-active local-tracker.service
printf '%s\n' 'Local Tracker: http://127.0.0.1:4311'
