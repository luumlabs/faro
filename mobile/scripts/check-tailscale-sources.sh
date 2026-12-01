#!/bin/bash
# The Capacitor package and native verification target must compile the same tunnel code.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NATIVE="$ROOT/native/ios/FaroTailscale"
PLUGIN="$ROOT/mobile/plugins/faro-tailscale/ios/Sources/FaroTailscalePlugin"
for source in "$NATIVE/"*.swift "$PLUGIN/"*.swift; do
  name="$(basename "$source")"
  if ! cmp -s "$NATIVE/$name" "$PLUGIN/$name"; then
    echo "Las copias de $name en native/ios/FaroTailscale y mobile/plugins/faro-tailscale no coinciden; sincronízalas antes de compilar." >&2
    exit 2
  fi
done
