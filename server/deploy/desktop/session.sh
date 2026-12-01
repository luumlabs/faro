#!/usr/bin/env bash
set -euo pipefail
umask 077
mkdir -p "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
if [[ ${1:-} != session ]]; then exec dbus-run-session -- bash "$0" session; fi
exec 8>"$HOME/.faro-desktop.lock" 9>/run/faro-desktop/session.lock
flock -n 8 && flock -n 9 || { echo "The guest home or its control directory is already in use." >&2; exit 1; }
mkdir -p "$HOME/Documents"
export XAUTHORITY="$XDG_RUNTIME_DIR/Xauthority"
touch "$XAUTHORITY"
xauth -f "$XAUTHORITY" add "$DISPLAY" . "$(mcookie)"
children=()
cleanup() {
  if (( ${#children[@]} )); then
    kill "${children[@]}" 2>/dev/null || true
    wait || true
  fi
}
trap cleanup EXIT
trap 'exit 0' TERM INT
Xtigervnc "$DISPLAY" -geometry 1280x800 -depth 24 -rfbport -1 -nolisten tcp -auth "$XAUTHORITY" >"$XDG_RUNTIME_DIR/display.log" 2>&1 &
children+=("$!")
for ((i=0; i<100; i++)); do
  xdpyinfo >/dev/null 2>&1 && break
  kill -0 "${children[0]}"
  sleep 0.1
done
xdpyinfo >/dev/null
openbox >"$XDG_RUNTIME_DIR/window-manager.log" 2>&1 &
children+=("$!")
# Window focus and geometry are part of each observation.
for ((i=0; i<100; i++)); do
  if xprop -root _NET_SUPPORTING_WM_CHECK | grep -q 'window id'; then break; fi
  kill -0 "${children[1]}"
  sleep 0.1
done
tint2 >"$XDG_RUNTIME_DIR/panel.log" 2>&1 &
children+=("$!")
python3 /usr/local/lib/faro/bridge.py &
children+=("$!")
wait -n
exit 1
