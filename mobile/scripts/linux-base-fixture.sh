#!/usr/bin/env bash
# Run via the mobile integration driver in its own private directory on a disposable base.
set -euo pipefail
umask 077
export HOME="$PWD/home" XDG_DATA_HOME="$PWD/data" XDG_CONFIG_HOME="$PWD/keys"
export FARO_DATA_DIR="$PWD/data/faro" FARO_WORK_DIR="$PWD/work" FARO_PORT=0
server_bin=${1:-/usr/bin/faro-server}
node_bin=${2:-/opt/faro/bin/node}
tunnel_bin=${3:-/opt/faro/bin/faro-tsnet}
export FARO_TSNET_BIN="$PWD/qa-tunnel"
mkdir -p "$HOME"
base=
network=
cleanup() {
  if [[ -n "$base" ]]; then kill "$base" 2>/dev/null || true; wait "$base" || true; fi
  if [[ -n "$network" ]]; then kill "$network" 2>/dev/null || true; wait "$network" || true; fi
}
trap cleanup EXIT
./mobile-network . >network.log 2>&1 &
network=$!
for ((i=0; i<100; i++)); do
  [[ -s network.json ]] && break
  kill -0 "$network"
  sleep 0.1
done
control=$("$node_bin" -p 'JSON.parse(require("fs").readFileSync("network.json")).control')
printf '#!/bin/bash\nexec %q "$@" --control-url http://127.0.0.1:%d\n' "$tunnel_bin" "$control" > "$FARO_TSNET_BIN"
chmod 700 "$FARO_TSNET_BIN"
start_base() {
  "$server_bin" serve >>base.log 2>&1 &
  base=$!
  for ((i=0; i<90; i++)); do
    if "$server_bin" status 2>/dev/null | "$node_bin" -e '
      const fs = require("fs"); const raw = fs.readFileSync(0, "utf8");
      process.exit(raw && JSON.parse(raw).network.state === "running" ? 0 : 1)
    '; then return 0; fi
    kill -0 "$base"
    sleep 1
  done
  echo "The isolated base did not join the test network." >&2
  return 1
}
start_base
touch ready
# EOF leaves the loop and stops only the processes this fixture started.
while IFS= read -r command; do
  case "$command" in
    restart|stop)
      [[ -n "$base" ]] || exit 2
      kill "$base"
      wait "$base" || true
      base=
      touch stopped
      ;;
    start) [[ -z "$base" ]] || exit 2 ;;
    *) exit 2 ;;
  esac
  if [[ "$command" != stop ]]; then
    start_base
    touch restarted
  fi
done
