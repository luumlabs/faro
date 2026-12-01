#!/bin/bash
# Installs Faro's stay-running supervisor: a user LaunchAgent that checks every 60 s that Faro is running and that
# its server answers, and opens the app again after three failed checks (scripts/faro-supervisor.sh does the checks).
#
# Why: Faro's Tailscale node is a child of the Electron process, so the iPhone cannot reach the Mac unless Faro is
# open. Faro can be quit, crash, or be closed at login without anything bringing it back; that is what this fixes.
#
# What it writes (nothing secret: no token ever reaches the plist, the script, the environment or the config):
#   ~/Library/LaunchAgents/com.faro.desktop.supervisor.plist   0600, owns the 60 s interval
#   <data>/supervisor/faro-supervisor.sh                       0700, the installed copy of scripts/faro-supervisor.sh
#   <data>/supervisor/config                                   0600, APP and HEALTH_URL for that copy
#   <data>/stay-running                                        0600, the marker «stay running»
#   <data>/logs/supervisor.log                                 what the checks did (the launchd stdout goes to
#   <data>/logs/supervisor-launchd.log                         supervisor-launchd.log)
#
# Usage:
#   scripts/install-supervisor.sh [path/to/Faro.app]            install (or reinstall) and start supervising
#   scripts/install-supervisor.sh --dry-run [path/to/Faro.app]  print what it would do, touch nothing
#   FARO_APP=… FARO_DATA_DIR=…                                  the app bundle or the data folder, by variable
#
# Which Faro it supervises: the one named (argument, then FARO_APP); else the one this checkout built
# (desktop/release/Faro.app), if it is there; else /Applications/Faro.app; else ~/Applications/Faro.app.
#
# Uninstall with scripts/uninstall-supervisor.sh. Pause a running install with
# `bash "$HOME/Library/Application Support/Faro/supervisor/faro-supervisor.sh" --pause`.
set -euo pipefail

LABEL=com.faro.desktop.supervisor
UID_="$(/usr/bin/id -u)"
HOME_="${HOME:?}"
DATA="${FARO_DATA_DIR:-$HOME_/Library/Application Support/Faro}"
SUP_DIR="$DATA/supervisor"
CONFIG="$SUP_DIR/config"
PLIST="$HOME_/Library/LaunchAgents/$LABEL.plist"
MARKER="$DATA/stay-running"
HEALTH_URL="${FARO_HEALTH_URL:-http://127.0.0.1:47820/api/health}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SUPERVISOR_SRC="$SCRIPT_DIR/faro-supervisor.sh"
DRY_RUN=0
APP_ARG=''
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -*)
      /usr/bin/printf 'unknown option: %s\n' "$arg" >&2
      exit 2
      ;;
    *)
      [ -z "$APP_ARG" ] || { /usr/bin/printf 'one app at a time: %s\n' "$arg" >&2; exit 2; }
      APP_ARG="$arg"
      ;;
  esac
done

say() { /usr/bin/printf '%s\n' "$*"; }
die() { /usr/bin/printf 'faro supervisor: %s\n' "$*" >&2; exit 1; }

# The Faro to supervise: the one named; else the one this checkout built; else the usual Applications folders.
CHECKOUT_APP="$(cd "$SCRIPT_DIR/.." && pwd)/desktop/release/Faro.app"
if [ -n "$APP_ARG" ]; then APP="$APP_ARG" APP_FROM='named'
elif [ -n "${FARO_APP:-}" ]; then APP="$FARO_APP" APP_FROM='FARO_APP'
elif [ -d "$CHECKOUT_APP" ]; then APP="$CHECKOUT_APP" APP_FROM='built by this checkout'
elif [ -d /Applications/Faro.app ]; then APP=/Applications/Faro.app APP_FROM='Applications'
else APP="$HOME_/Applications/Faro.app" APP_FROM='~/Applications'
fi
# The LaunchAgent opens it from anywhere: a relative path becomes absolute here.
APP="${APP%/}"
case "$APP" in
  /*) ;;
  *) [ -d "$APP" ] || die "there is no Faro app at $APP"; APP="$(cd "$APP" && pwd)" ;;
esac

# XML for the plist and shell single-quotes for the config: paths on this Mac are tame, but do not assume it.
xml() { /usr/bin/sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<<"$1"; }
shq() { /usr/bin/sed -e "s/'/'\\\\''/g" <<<"$1"; }

say "Faro supervisor → $LABEL"
say "  app:  $APP ($APP_FROM)"
say "  data: $DATA"

[ -x "$SUPERVISOR_SRC" ] || die "missing $SUPERVISOR_SRC"
[ -x "$APP/Contents/MacOS/Faro" ] || die "there is no Faro app at $APP (name it: scripts/install-supervisor.sh /path/to/Faro.app)"
[ "$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$APP/Contents/Info.plist" 2>/dev/null)" = "com.faro.desktop" ] \
  || die "$APP is not Faro (CFBundleIdentifier != com.faro.desktop)"
/bin/launchctl print "gui/$UID_" >/dev/null 2>&1 \
  || die "no GUI session for launchd (run this from a Terminal on the Mac's desktop, not over ssh)"

# The health route this Faro actually serves: /api/health is open (no token) and answers {ok:true,name:"Faro"}.
HEALTH_PORT="${HEALTH_URL##*:}"
HEALTH_PORT="${HEALTH_PORT%%/*}"
case "$HEALTH_PORT" in ''|*[!0-9]*) die "FARO_HEALTH_URL does not name a port: $HEALTH_URL" ;; esac

if [ "$DRY_RUN" = "1" ]; then
  say "dry run: would write $PLIST (0600), $SUP_DIR/faro-supervisor.sh (0700), $CONFIG (0600), $MARKER (0600)"
  say "dry run: would bootstrap gui/$UID_/$LABEL and run one check"
  exit 0
fi

# A stale lock from a killed check would only make the next check skip once; remove it here to start clean.
[ -d "$SUP_DIR/lock" ] && /bin/rm -rf "$SUP_DIR/lock"

/bin/mkdir -p "$HOME_/Library/LaunchAgents" "$DATA/logs" "$SUP_DIR"
/bin/chmod 700 "$SUP_DIR" 2>/dev/null || true
/usr/bin/install -m 700 "$SUPERVISOR_SRC" "$SUP_DIR/faro-supervisor.sh"

# The installed copy parses these single-quoted values as data (never sources the file).
# Keep this format so an older supervisor can read the configuration during an upgrade.
(
  umask 077
  {
    /usr/bin/printf '# Written by scripts/install-supervisor.sh on %s. No secrets: APP path and health URL only.\n' "$(/bin/date -u +%Y-%m-%dT%H:%M:%SZ)"
    /usr/bin/printf "APP='%s'\n" "$(shq "$APP")"
    /usr/bin/printf "HEALTH_URL='%s'\n" "$(shq "$HEALTH_URL")"
  } >"$CONFIG"
)
/bin/chmod 600 "$CONFIG"

# The marker «stay running»: while it exists the supervisor repairs Faro; «Salir de Faro» removes it.
/usr/bin/printf '{"format":1,"since":"%s","pid":0}\n' "$(/bin/date -u +%Y-%m-%dT%H:%M:%SZ)" >"$MARKER"
/bin/chmod 600 "$MARKER"
# Installing again is asking for supervision again: a Faro that refused its changed files may be opened once more.
/bin/rm -f "$DATA/files-refused"

# The LaunchAgent: 60 s interval, once at load (login), and immediately when Faro writes logs/quit.log (crash or quit).
PLIST_TMP="$(/usr/bin/mktemp "$PLIST.XXXXXX")"
trap 'rm -f "$PLIST_TMP" "$PLIST_TMP.tmp"' EXIT
cat >"$PLIST_TMP" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$(xml "$SUP_DIR/faro-supervisor.sh")</string>
    <string>--once</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>60</integer>
  <key>WatchPaths</key>
  <array>
    <string>$(xml "$DATA/logs/quit.log")</string>
  </array>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>StandardOutPath</key>
  <string>$(xml "$DATA/logs/supervisor-launchd.log")</string>
  <key>StandardErrorPath</key>
  <string>$(xml "$DATA/logs/supervisor-launchd.log")</string>
</dict>
</plist>
PLIST
/usr/bin/plutil -lint "$PLIST_TMP" >/dev/null || die "generated plist does not parse"
/bin/chmod 600 "$PLIST_TMP"
/bin/mv -f "$PLIST_TMP" "$PLIST"
trap - EXIT

# (Re)load it. bootout first: bootstrap fails when the label is already loaded (reinstall). launchd can take a
# moment to let go of the old instance, so bootstrap is retried and success is decided by `launchctl print`.
/bin/launchctl bootout "gui/$UID_/$LABEL" >/dev/null 2>&1 || true
# A previous uninstall disables the label, and bootstrap refuses a disabled service ("Input/output error"): clear
# that override before loading (a plain reinstall over a loaded service is covered by the bootout above).
/bin/launchctl enable "gui/$UID_/$LABEL" >/dev/null 2>&1 || true
BOOTSTRAP_ERR=''
LOADED=0
for attempt in 1 2 3 4; do
  /bin/sleep 0.5
  if ! BOOTSTRAP_ERR="$(/bin/launchctl bootstrap "gui/$UID_" "$PLIST" 2>&1)"; then
    # A previous attempt may have loaded it even though it answered with an error: believe `print`.
    if /bin/launchctl print "gui/$UID_/$LABEL" >/dev/null 2>&1; then LOADED=1; break; fi
    continue
  fi
  LOADED=1
  break
done
if [ "$LOADED" != "1" ]; then
  /usr/bin/printf 'faro supervisor: launchctl bootstrap failed for %s\n' "$PLIST" >&2
  [ -n "$BOOTSTRAP_ERR" ] && /usr/bin/printf '  launchctl: %s\n' "$BOOTSTRAP_ERR" >&2
  /usr/bin/printf '  The files above are installed; retry with:\n  launchctl bootstrap gui/%s %s\n' "$UID_" "$PLIST" >&2
  exit 1
fi
/bin/launchctl enable "gui/$UID_/$LABEL" >/dev/null 2>&1 || true
/bin/launchctl kickstart -k "gui/$UID_/$LABEL" >/dev/null 2>&1 || true
/bin/sleep 2

say ""
say "Installed and running:"
/bin/launchctl print "gui/$UID_/$LABEL" 2>/dev/null | /usr/bin/grep -E '^\s*(state|program|path) =|^\s*"program" =|last exit code' | /usr/bin/head -8 || true
say ""
"$SUP_DIR/faro-supervisor.sh" --status || true
say ""
say "Next:"
say "  pause now (respect a deliberate quit):  $SUP_DIR/faro-supervisor.sh --pause"
say "  resume:                                 $SUP_DIR/faro-supervisor.sh --resume"
say "  what the checks did:                    tail -n 30 \"$DATA/logs/supervisor.log\""
say "  uninstall:                              $SCRIPT_DIR/uninstall-supervisor.sh"
