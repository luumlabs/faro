#!/bin/bash
# Faro's stay-running supervisor: keeps the Mac reachable from the iPhone when nobody is in front of it.
#
# The app's Tailscale node (faro-tsnet) is a child of the Electron process: when Faro is not running, the iPhone has
# nothing to reach and no amount of retrying on the phone fixes it. This script is run by the user LaunchAgent
# com.faro.desktop.supervisor every 60 s (and whenever Faro writes
# logs/quit.log, so a crash is noticed at once):
#
#   1. If <data>/stay-running is missing, the last stop was deliberate («Salir de Faro» or --pause): do nothing.
#      If <data>/files-refused is there, Faro found its own files changed and closed: opening that copy again would
#      only refuse again, so do nothing until Faro starts with its files intact or supervision is resumed — or until
#      the app at $APP is no longer the copy that refused (a fresh one put in its place): that one gets the marker
#      back, once, and is supervised as usual; if it refuses too, it leaves a record of its own.
#   2. If the app is running AND http://127.0.0.1:47820/api/health answers as Faro: healthy, reset the failure count.
#   3. Otherwise count a failure. After 3 in a row open the app again (stopping a hung one first with SIGTERM).
#
# It never reads or writes a token: the health route is Faro's open one, and the only files it writes live under
# <data>/logs and <data>/supervisor (0600/0700, same user).
#
# Usage (installed copy or the one in the repo, same behaviour):
#   faro-supervisor.sh            one check (what launchd runs; same as --once)
#   faro-supervisor.sh --status   human summary; exit 0 only when Faro is up and answering
#   faro-supervisor.sh --pause    stop supervising (removes the marker): a deliberate quit is respected
#   faro-supervisor.sh --resume   supervise again (writes the marker) and ask launchd to check now
#   faro-supervisor.sh --help
#
# Install/uninstall with scripts/install-supervisor.sh and scripts/uninstall-supervisor.sh.

set -u

LABEL=com.faro.desktop.supervisor
UID_="$(/usr/bin/id -u)"
if [ -z "${HOME:-}" ]; then
  /usr/bin/printf 'HOME is not set: cannot find Faro data or app\n' >&2
  exit 2
fi

DATA="${FARO_DATA_DIR:-$HOME/Library/Application Support/Faro}"
SUP_DIR="$DATA/supervisor"
APP="${FARO_APP:-$HOME/Applications/Faro.app}"
HEALTH_URL="${FARO_HEALTH_URL:-http://127.0.0.1:47820/api/health}"
# A local override written by scripts/install-supervisor.sh (APP / HEALTH_URL; never a token).
# Both the original shell-quoted format and plain KEY=value are data, never shell code.
# Decode only the single-quote escape our installer wrote; command substitutions remain literal.
config_value() {
  local value="$1" escaped="'\\''" quote="'"
  if [[ "$value" == \'*\' ]]; then
    value="${value:1:${#value}-2}"
    value="${value//"$escaped"/$quote}"
  fi
  /usr/bin/printf '%s' "$value"
}
# The installer quotes the whole path, which may contain literal newlines. An escaped apostrophe at
# a line boundary is not the record's closing quote: remove only that exact token before checking.
config_complete() {
  local value="$1" escaped="'\\''"
  value="${value//"$escaped"/}"
  [[ "$value" == \'*\' ]]
}
if [ -f "$SUP_DIR/config" ] && [ ! -L "$SUP_DIR/config" ]; then
  config_key=""
  config_data=""
  while IFS= read -r line || [ -n "$line" ]; do
    if [ -n "$config_key" ]; then
      config_data="$config_data"$'\n'"$line"
    else
      case "$line" in
        APP=*|HEALTH_URL=*) config_key="${line%%=*}"; config_data="${line#*=}" ;;
        *) continue ;;
      esac
    fi
    if [[ "$config_data" == \'* ]] && ! config_complete "$config_data"; then continue; fi
    case "$config_key" in
      APP) APP="$(config_value "$config_data")" ;;
      HEALTH_URL) HEALTH_URL="$(config_value "$config_data")" ;;
    esac
    config_key=""
  done <"$SUP_DIR/config"
fi

APP_NAME="${APP##*/}"
APP_NAME="${APP_NAME%.app}"
EXEC="$APP/Contents/MacOS/$APP_NAME"
MARKER="$DATA/stay-running"
# Written by Faro as it refuses files that changed after it was built (desktop/src/stay-running.ts, markRefused).
REFUSED="$DATA/files-refused"
STATE="$SUP_DIR/state"
LOCKDIR="$SUP_DIR/lock"
LOG="$DATA/logs/supervisor.log"
# The update helper's pid file (desktop/src/update-state.ts); a helper started by a version before keeps it in updates/.
UPDATE_HELPERS=("$DATA/runtimes/updates/helper.pid" "$DATA/updates/helper.pid")
FAIL_THRESHOLD=3
LOG_MAX_BYTES=524288
START_GRACE=180
RESTART_WINDOW=1800
RESTART_MAX=5

# ── small helpers (absolute paths: launchd's PATH is minimal) ────────────────────────────────────────────────────

now() { /bin/date +%s; }
iso() { /bin/date -u +%Y-%m-%dT%H:%M:%SZ; }
iso_of() { /bin/date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || /usr/bin/printf '?'; }

# Appends to the supervisor log; rotates it so a long weekend cannot fill the disk (1 MiB-old, ~900 lines).
log() {
  /bin/mkdir -p "$DATA/logs" 2>/dev/null || return 0
  /usr/bin/printf '%s %s\n' "$(iso)" "$*" >>"$LOG" 2>/dev/null || return 0
  local size
  size="$(/usr/bin/stat -f%z "$LOG" 2>/dev/null || /usr/bin/printf '0')"
  if [ "${size:-0}" -gt "$LOG_MAX_BYTES" ]; then
    /usr/bin/tail -n 400 "$LOG" >"$LOG.tmp" 2>/dev/null && /bin/mv -f "$LOG.tmp" "$LOG" 2>/dev/null
  fi
}

# State: plain KEY=value written atomically, read only from this user's folder (no secrets in it).
load_state() {
  STATUS=init
  FAILURES=0
  LAUNCHES=0
  WINDOW_START=0
  LAST_LAUNCH=0
  LAST_OK=0
  LAST_CHECK=0
  HEALTH=unknown
  local line key value
  if [ -f "$STATE" ] && [ ! -L "$STATE" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      key="${line%%=*}"
      value="${line#*=}"
      case "$key" in
        STATUS) case "$value" in init|paused|refused|starting|updating|backoff|launched|ok|external|failing) STATUS="$value" ;; esac ;;
        HEALTH) case "$value" in unknown|ok|down) HEALTH="$value" ;; esac ;;
        FAILURES|LAUNCHES|WINDOW_START|LAST_LAUNCH|LAST_OK|LAST_CHECK)
          # Bound the decimal value before arithmetic; no expansion, octal or overflow from a state file.
          if [[ "$value" =~ ^[0-9]{1,12}$ ]]; then printf -v "$key" '%s' "$((10#$value))"; fi ;;
      esac
    done <"$STATE"
  fi
  case "$FAILURES" in ''|*[!0-9]*) FAILURES=0 ;; esac
  case "$LAUNCHES" in ''|*[!0-9]*) LAUNCHES=0 ;; esac
  case "$WINDOW_START" in ''|*[!0-9]*) WINDOW_START=0 ;; esac
  case "$LAST_LAUNCH" in ''|*[!0-9]*) LAST_LAUNCH=0 ;; esac
  case "$LAST_OK" in ''|*[!0-9]*) LAST_OK=0 ;; esac
  case "$LAST_CHECK" in ''|*[!0-9]*) LAST_CHECK=0 ;; esac
}

write_state() {
  LAST_CHECK=$NOW
  /bin/mkdir -p "$SUP_DIR" 2>/dev/null || return 0
  {
    /usr/bin/printf 'STATUS=%s\n' "$STATUS"
    /usr/bin/printf 'FAILURES=%s\n' "$FAILURES"
    /usr/bin/printf 'LAUNCHES=%s\n' "$LAUNCHES"
    /usr/bin/printf 'WINDOW_START=%s\n' "$WINDOW_START"
    /usr/bin/printf 'LAST_LAUNCH=%s\n' "$LAST_LAUNCH"
    /usr/bin/printf 'LAST_OK=%s\n' "$LAST_OK"
    /usr/bin/printf 'LAST_CHECK=%s\n' "$LAST_CHECK"
    /usr/bin/printf 'HEALTH=%s\n' "$HEALTH"
  } >"$STATE.tmp" 2>/dev/null && /bin/chmod 600 "$STATE.tmp" 2>/dev/null && /bin/mv -f "$STATE.tmp" "$STATE" 2>/dev/null
}

set_status() {
  [ "$STATUS" = "$1" ] && return 0
  if [ -n "${2:-}" ]; then log "status: $STATUS -> $1 ($2)"; else log "status: $STATUS -> $1"; fi
  STATUS=$1
}

# The ids of the installed app's own process (exact executable path, like the update helper does).
app_pids() {
  /bin/ps -axo pid=,comm= 2>/dev/null | while read -r p c; do
    [ "$c" = "$EXEC" ] && /usr/bin/printf '%s\n' "$p"
  done
}

app_pid_first() { app_pids | /usr/bin/head -n 1; }

# The health route is open (no token): ok only when it answers as THIS Faro, not as whatever grabbed the port.
health_ok() {
  local body
  body="$(/usr/bin/curl -fsS --max-time 3 "$HEALTH_URL" 2>/dev/null)" || return 1
  /usr/bin/printf '%s' "$body" | /usr/bin/grep -q '"ok":true' || return 1
  /usr/bin/printf '%s' "$body" | /usr/bin/grep -q '"name":"Faro"' || return 1
  return 0
}

port_of_health_url() {
  local p="${HEALTH_URL##*:}"
  /usr/bin/printf '%s' "${p%%/*}"
}

listener_pid() {
  local port
  port="$(port_of_health_url)"
  [ -n "$port" ] || return 0
  /usr/sbin/lsof -nP -t -iTCP:"$port" -sTCP:LISTEN 2>/dev/null | /usr/bin/head -n 1
}

parent_of() {
  [ -n "${1:-}" ] || return 0
  /bin/ps -o ppid= -p "$1" 2>/dev/null | /usr/bin/tr -d ' '
}

# The app's update helper is swapping the bundle: opening Faro now would race it (and can make it roll back).
# UPDATE_PID: the helper's pid when it is. The pid file counts only for a process that is the helper (the app starts it
# as `sh -c <script> faro-update-helper`): a helper killed without running its trap leaves the file, and after a reboot
# that pid may belong to anything, which would keep a crashed Faro from being reopened for as long as it lives.
update_in_progress() {
  local file pid
  for file in "${UPDATE_HELPERS[@]}"; do
    [ -f "$file" ] || continue
    pid="$(/bin/cat "$file" 2>/dev/null)"
    case "$pid" in ''|*[!0-9]*) continue ;; esac
    if kill -0 "$pid" 2>/dev/null && /bin/ps -ww -o command= -p "$pid" 2>/dev/null | /usr/bin/grep -q -F 'faro-update-helper'; then
      UPDATE_PID=$pid
      return 0
    fi
  done
  return 1
}

# launchd runs one instance of the job at a time, but the repo copy can be called by hand while a check runs.
acquire_lock() {
  /bin/mkdir -p "$SUP_DIR" 2>/dev/null || return 0
  if /bin/mkdir "$LOCKDIR" 2>/dev/null; then
    /usr/bin/printf '%s\n' "$$" >"$LOCKDIR/pid" 2>/dev/null
    trap 'release_lock' EXIT
    return 0
  fi
  local other
  other="$(/bin/cat "$LOCKDIR/pid" 2>/dev/null || true)"
  case "$other" in ''|*[!0-9]*) other=0 ;; esac
  if [ "$other" -gt 0 ] && kill -0 "$other" 2>/dev/null; then
    log "another check ($other) is running; skipping"
    return 1
  fi
  case "$LOCKDIR" in "$DATA"/supervisor/lock) ;; *) return 1 ;; esac
  /bin/rm -rf "$LOCKDIR" 2>/dev/null
  /bin/mkdir "$LOCKDIR" 2>/dev/null || return 1
  /usr/bin/printf '%s\n' "$$" >"$LOCKDIR/pid" 2>/dev/null
  trap 'release_lock' EXIT
  return 0
}

release_lock() { /bin/rm -rf "$LOCKDIR" 2>/dev/null; }

# Which copy refused: the inode of its executable as the record names it ("exec", desktop/src/stay-running.ts), and
# the inode of the one at $APP now (links followed on both sides). A reinstall replaces it. Empty when unknown: a
# record from an older Faro, or no app at $APP.
refused_exec() { /usr/bin/sed -n 's/.*"exec":"\([0-9][0-9]*\)".*/\1/p' "$REFUSED" 2>/dev/null | /usr/bin/head -n 1; }
exec_inode() { /usr/bin/stat -L -f %i "$EXEC" 2>/dev/null; }

stop_app() {
  local p i
  for p in $(app_pids); do kill -TERM "$p" 2>/dev/null; done
  i=0
  while [ -n "$(app_pid_first)" ] && [ "$i" -lt 24 ]; do /bin/sleep 0.5; i=$((i + 1)); done
  for p in $(app_pids); do kill -KILL "$p" 2>/dev/null; done
  i=0
  while [ -n "$(app_pid_first)" ] && [ "$i" -lt 10 ]; do /bin/sleep 0.5; i=$((i + 1)); done
}

launch_app() {
  log "launch: stopping whatever is left, then opening $APP"
  stop_app
  # Faro refused its own files while this check ran (it takes the marker away and leaves the record first): opening
  # that copy again would only refuse again, so the marker is not put back and nothing is opened.
  if [ -f "$REFUSED" ]; then
    set_status refused "Faro found its own files changed and closed; not reopening it"
    write_state
    log "launch: not opening $APP: $REFUSED is there"
    return 0
  fi
  # The app cannot tell this SIGTERM from her own quit (Electron ends on the signal before the app sees it), so a
  # Faro that was only hung takes the marker away as it goes. This stop was ours, not hers: put it back, or a failed
  # open below would leave the Mac unsupervised until someone opened Faro by hand.
  if [ ! -f "$MARKER" ]; then
    if write_marker; then log "launch: restored the stay-running marker our own stop removed"; else log "launch: could not restore $MARKER"; fi
  fi
  /bin/sleep 1
  if /usr/bin/open -a "$APP"; then OPENER=ok; else OPENER=failed; fi
  LAST_LAUNCH=$NOW
  LAUNCHES=$((LAUNCHES + 1))
  FAILURES=0
  HEALTH=unknown
  set_status launched "open $OPENER"
  write_state
  log "launch: open $OPENER; pid now $(app_pid_first)"
}

# One failed check. Returns via exit: either waits (starting/updating/backoff) or relaunches the app.
failure() {
  FAILURES=$((FAILURES + 1))
  [ "$FAILURES" -eq 1 ] && log "fail: $*"
  # Right after a relaunch the app is starting, not stuck: give it the startup grace before counting strikes.
  if [ "$LAST_LAUNCH" -gt 0 ] && [ $((NOW - LAST_LAUNCH)) -lt "$START_GRACE" ]; then
    set_status starting "app=${APP_PID:-none} health=$HEALTH; grace ${START_GRACE}s"
    write_state
    exit 0
  fi
  if update_in_progress; then
    FAILURES=0
    set_status updating "update helper is swapping the app"
    write_state
    exit 0
  fi
  if [ "$FAILURES" -lt "$FAIL_THRESHOLD" ]; then
    set_status failing "$FAILURES/$FAIL_THRESHOLD; app=${APP_PID:-none} health=$HEALTH"
    write_state
    exit 0
  fi
  # A Faro that dies again and again must not open a dialog every three minutes for ever: cap the restarts.
  if [ "$WINDOW_START" -eq 0 ] || [ $((NOW - WINDOW_START)) -ge "$RESTART_WINDOW" ]; then
    WINDOW_START=$NOW
    LAUNCHES=0
  fi
  if [ "$LAUNCHES" -ge "$RESTART_MAX" ]; then
    set_status backoff "$LAUNCHES restarts in $((NOW - WINDOW_START))s without staying healthy"
    write_state
    exit 0
  fi
  launch_app
  exit 0
}

# ── the check launchd runs ───────────────────────────────────────────────────────────────────────────────────────

check() {
  NOW="$(now)"
  acquire_lock || exit 0
  load_state
  HEALTH=unknown
  APP_PID=''

  # A marker written after the record means the refusal is over: a Faro that started again with its files intact
  # removes the record itself, but an older Faro does not know it, and --resume or a reinstall of this supervisor
  # write the marker too. So is an app at $APP that is not the copy that refused: she put a fresh one in its place
  # (or the one that refused was another copy). It gets the marker back, once: if it refuses too, it writes its own
  # record, which names it.
  if [ -f "$REFUSED" ]; then
    local was is
    was="$(refused_exec)"
    is="$(exec_inode)"
    if [ -f "$MARKER" ] && [ "$MARKER" -nt "$REFUSED" ]; then
      /bin/rm -f "$REFUSED" 2>/dev/null
      log "refused: $MARKER is newer than $REFUSED; supervising again"
    elif [ -n "$was" ] && [ -n "$is" ] && [ "$was" != "$is" ] && write_marker; then
      /bin/rm -f "$REFUSED" 2>/dev/null
      log "refused: $EXEC is not the copy that refused (inode $is, the record names $was); marker written again, supervising it"
    else
      FAILURES=0
      set_status refused "Faro found its own files changed and closed; not reopening it ($REFUSED)"
      write_state
      exit 0
    fi
  fi

  if [ ! -f "$MARKER" ]; then
    FAILURES=0
    set_status paused "no $MARKER: deliberate quit or --pause"
    write_state
    exit 0
  fi

  if update_in_progress; then
    FAILURES=0
    set_status updating "update helper pid $UPDATE_PID"
    write_state
    exit 0
  fi

  APP_PID="$(app_pid_first)"
  if health_ok; then
    HEALTH=ok
    if [ -n "$APP_PID" ]; then
      FAILURES=0
      LAST_OK=$NOW
      set_status ok "pid $APP_PID answers on $HEALTH_URL"
      # A long healthy stretch gives the next incident a full restart budget again.
      if [ "$LAST_LAUNCH" -gt 0 ] && [ $((NOW - LAST_LAUNCH)) -ge "$RESTART_WINDOW" ]; then
        LAUNCHES=0
        WINDOW_START=0
      fi
      write_state
      exit 0
    fi
    # A Faro server answers but the GUI is not there: a server orphaned by a crashed Electron (its parent is launchd)
    # has to be replaced by opening the app (which stops the stale pid file server); another Faro (a development
    # build, a test) is alive and must not be duplicated.
    local lp pp
    lp="$(listener_pid)"
    pp="$(parent_of "$lp")"
    if [ -n "$lp" ] && [ "$pp" = "1" ]; then
      APP_PID=''
      failure "health answers from orphan server $lp"
    fi
    FAILURES=0
    LAST_OK=$NOW
    set_status external "$HEALTH_URL answers (pid ${lp:-unknown}) but $APP is not running; not opening a second one"
    write_state
    exit 0
  fi

  HEALTH=down
  failure "app=${APP_PID:-none} health=down"
}

# ── actions ─────────────────────────────────────────────────────────────────────────────────────────────────────

status() {
  NOW="$(now)"
  load_state
  HEALTH=unknown
  APP_PID="$(app_pid_first)"
  if health_ok; then HEALTH=ok; else HEALTH=down; fi

  local cp="no"
  /bin/launchctl print "gui/$UID_/$LABEL" >/dev/null 2>&1 && cp=yes
  local marker="absent"
  [ -f "$MARKER" ] && marker="present ($MARKER)"
  [ -f "$REFUSED" ] && marker="$marker; Faro refused its changed files ($REFUSED, $(iso_of "$REFUSED"))"

  /usr/bin/printf 'Faro supervisor (%s)\n' "$LABEL"
  /usr/bin/printf '  app:        %s\n' "$APP"
  /usr/bin/printf '  process:    %s\n' "${APP_PID:-not running}"
  /usr/bin/printf '  health:     %s  %s\n' "$HEALTH" "$HEALTH_URL"
  /usr/bin/printf '  marker:     %s\n' "$marker"
  /usr/bin/printf '  state:      %s (failures=%s, launches=%s, window=%ss)\n' "$STATUS" "$FAILURES" "$LAUNCHES" "$([ "$WINDOW_START" -gt 0 ] && /usr/bin/printf '%s' "$((NOW - WINDOW_START))" || /usr/bin/printf '0')"
  /usr/bin/printf '  launchd:    %s\n' "$cp"
  /usr/bin/printf '  last check: %s\n' "$([ "$LAST_CHECK" -gt 0 ] && iso_of "$LAST_CHECK" || /usr/bin/printf 'never')"
  /usr/bin/printf '  log:        %s\n' "$LOG"

  [ -n "$APP_PID" ] && [ "$HEALTH" = "ok" ]
}

write_marker() {
  /bin/mkdir -p "$DATA" 2>/dev/null || true
  /usr/bin/printf '{"format":1,"since":"%s","pid":0}\n' "$(iso)" >"$MARKER" 2>/dev/null || return 1
  /bin/chmod 600 "$MARKER" 2>/dev/null || true
}

pause() {
  NOW="$(now)"
  load_state
  if /bin/rm -f "$MARKER" 2>/dev/null; then
    FAILURES=0
    set_status paused "--pause"
    write_state
    /usr/bin/printf 'Faro: supervision paused (removed the stay-running marker).\n'
    /usr/bin/printf 'The app will not be reopened until you run: %s --resume  (or open Faro again with an app that writes the marker)\n' "$0"
    return 0
  fi
  /usr/bin/printf 'Faro: could not remove %s\n' "$MARKER" >&2
  return 1
}

resume() {
  NOW="$(now)"
  load_state
  if ! write_marker; then
    /usr/bin/printf 'Faro: could not write %s\n' "$MARKER" >&2
    return 1
  fi
  # She asks for supervision again: a copy that refused its files may be opened once more (and refuses again if so).
  /bin/rm -f "$REFUSED" 2>/dev/null
  FAILURES=0
  LAST_LAUNCH=0
  LAUNCHES=0
  WINDOW_START=0
  set_status init "resumed with --resume"
  write_state
  /usr/bin/printf 'Faro: supervision resumed (%s).\n' "$MARKER"
  if /bin/launchctl print "gui/$UID_/$LABEL" >/dev/null 2>&1; then
    /bin/launchctl kickstart -k "gui/$UID_/$LABEL" >/dev/null 2>&1 || true
    /usr/bin/printf 'Asked launchd to check now.\n'
  else
    /usr/bin/printf 'The LaunchAgent is not installed: run scripts/install-supervisor.sh\n'
  fi
  return 0
}

usage() {
  /usr/bin/printf 'usage: %s [--once|--status|--pause|--resume|--help]\n' "$0"
  /usr/bin/printf '  no argument / --once  one check (what the LaunchAgent runs)\n'
  /usr/bin/printf '  --status              show whether Faro is up and answering\n'
  /usr/bin/printf '  --pause               stop supervising (a deliberate quit is respected)\n'
  /usr/bin/printf '  --resume              supervise again and ask launchd to check now\n'
}

case "${1:---once}" in
  --once) check ;;
  --status) status ;;
  --pause) pause ;;
  --resume) resume ;;
  --help | -h) usage ;;
  *)
    /usr/bin/printf 'unknown option: %s\n' "$1" >&2
    usage >&2
    exit 2
    ;;
esac
