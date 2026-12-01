#!/bin/bash
# Writes THIRD_PARTY_LICENSES-ios.md into the iPhone and iPad app (ios/App/App/public, which goes into the bundle):
# the full license texts of its native parts, taken from what the build uses. Capacitor for iOS and the plugins whose
# Swift code is compiled in (their npm packages), Apache Cordova's iOS code inside Capacitor (mobile/licenses/cordova),
# and TailscaleKit: libtailscale, the Go modules inside the framework (`go version -m` on it) and the Go runtime, with
# their PATENTS grants. The interface's own are in THIRD_PARTY_LICENSES.md, which `cap sync` copies from ui/dist.
#
#   mobile/scripts/ios-licenses.sh      (build-ios.sh and build-ios-push.sh run it; it fails when a text is missing)
set -euo pipefail
MOBILE="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$MOBILE/.." && pwd)"
PUBLIC="$MOBILE/ios/App/App/public"
OUT="$PUBLIC/THIRD_PARTY_LICENSES-ios.md"
TSK="$ROOT/native/ios/Frameworks/TailscaleKit.xcframework/ios-arm64/TailscaleKit.framework/TailscaleKit"
LIBTS="$ROOT/.toolchain/src/libtailscale"

[ -f "$PUBLIC/index.html" ] || { echo "ios-licenses: $PUBLIC no tiene la interfaz: antes, npx cap sync ios (build-ios.sh lo hace)" >&2; exit 1; }
[ -f "$TSK" ] || { echo "ios-licenses: falta TailscaleKit ($TSK): native/ios/build-tailscalekit.sh" >&2; exit 1; }
[ -f "$LIBTS/LICENSE" ] || { echo "ios-licenses: falta libtailscale en $LIBTS: native/ios/build-tailscalekit.sh lo trae" >&2; exit 1; }
[ -x "$ROOT/.toolchain/go/bin/go" ] || { echo "ios-licenses: falta Go en $ROOT/.toolchain (native/tsnet/build.sh dice cómo)" >&2; exit 1; }
# The go that built TailscaleKit, and its module cache: where the modules' texts are.
# shellcheck source=/dev/null
source "$ROOT/.toolchain/env.sh"

ARGS=(--strict --out "$OUT")
for pkg in ios app browser haptics keyboard local-notifications status-bar; do
  ARGS+=(--package "$ROOT/node_modules/@capacitor/$pkg")
done
CAP="$(node -p "require('$ROOT/node_modules/@capacitor/ios/package.json').version")"
ARGS+=(--dir "Apache Cordova's iOS code, inside Capacitor for iOS|$CAP|Apache-2.0|$MOBILE/licenses/cordova")
ARGS+=(--dir "libtailscale (TailscaleKit)|$(git -C "$LIBTS" rev-parse --short=12 HEAD)|BSD-3-Clause|$LIBTS")
ARGS+=(--go "$TSK")
node "$ROOT/scripts/licenses.mjs" "${ARGS[@]}"
