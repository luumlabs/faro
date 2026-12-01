#!/bin/bash
# Removes Faro's stay-running supervisor (installed by scripts/install-supervisor.sh): the LaunchAgent, the installed
# copy of the script, its config and the «stay running» marker. Keeps the logs (what it did is evidence) and never
# touches the app, its data or the tailnet state.
#
# Usage: scripts/uninstall-supervisor.sh
set -euo pipefail

LABEL=com.faro.desktop.supervisor
UID_="$(/usr/bin/id -u)"
HOME_="${HOME:?}"
DATA="${FARO_DATA_DIR:-$HOME_/Library/Application Support/Faro}"
SUP_DIR="$DATA/supervisor"
PLIST="$HOME_/Library/LaunchAgents/$LABEL.plist"
MARKER="$DATA/stay-running"

say() { /usr/bin/printf '%s\n' "$*"; }
die() { /usr/bin/printf 'faro supervisor: %s\n' "$*" >&2; exit 1; }

say "Removing Faro supervisor ($LABEL)"

# Only ever remove the supervisor's own folder, below the data folder we expect.
case "$SUP_DIR" in
  "$DATA"/supervisor) ;;
  *) die "refusing to remove unexpected path: $SUP_DIR" ;;
esac

/bin/launchctl bootout "gui/$UID_/$LABEL" >/dev/null 2>&1 || true
/bin/launchctl disable "gui/$UID_/$LABEL" >/dev/null 2>&1 || true
/bin/rm -f "$PLIST"
/bin/rm -f "$MARKER"
/bin/rm -rf "$SUP_DIR"

if /bin/launchctl print "gui/$UID_/$LABEL" >/dev/null 2>&1; then
  say "Still loaded: check launchctl print gui/$UID_/$LABEL" >&2
  exit 1
fi
say "Removed $PLIST, $SUP_DIR and $MARKER"
say "The app keeps running; logs stay in $DATA/logs/supervisor*.log"
say "To supervise again: $(cd "$(dirname "$0")" && pwd)/install-supervisor.sh"
