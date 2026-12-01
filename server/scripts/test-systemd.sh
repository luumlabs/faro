#!/usr/bin/env bash
# Exercise the installed Debian package in a disposable user's systemd session.
set -euo pipefail
unit=faro-server.service
if systemctl --user is-active --quiet "$unit"; then
  echo "Run this check under a test account with Faro stopped." >&2
  exit 1
fi
sh "$(dirname "$0")/test-phone-photo.sh"
systemctl --user daemon-reload
systemd-analyze --user verify "$unit"
systemctl --user start "$unit"
trap 'systemctl --user stop "$unit"' EXIT
base_id() {
  faro-server status | /opt/faro/bin/node -pe 'JSON.parse(require("node:fs").readFileSync(0)).baseId'
}
before=$(base_id)
[[ "$before" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]
pid=$(systemctl --user show "$unit" --property=MainPID --value)
[[ "$pid" -gt 0 ]]
systemctl --user kill --kill-whom=main --signal=KILL "$unit"
for ((i=0; i<60; i++)); do
  next=$(systemctl --user show "$unit" --property=MainPID --value)
  if [[ "$next" -gt 0 && "$next" != "$pid" ]] && systemctl --user is-active --quiet "$unit"; then break; fi
  sleep 1
done
[[ "$next" -gt 0 && "$next" != "$pid" ]]
systemctl --user is-active --quiet "$unit"
[[ "$(base_id)" == "$before" ]]
echo "PASS: the first status after systemd startup succeeded, and crash recovery retained the base identity."
