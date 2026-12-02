#!/bin/bash
# Verifies native/ios/FaroTailscale:
#   1. runtime test of LoopbackForwarder.swift on macOS (fake tailnet dialer)
#   2. compile + link the plugin against TailscaleKit.xcframework and
#      Capacitor (capacitor-swift-pm) with xcodebuild for:
#        - iOS Simulator (arm64), Swift 6 language mode
#        - iOS Simulator (arm64), Swift 5 language mode
#        - iOS device (arm64),    Swift 6 language mode
#
# Usage: native/ios/_verify/verify.sh            (Capacitor 8.x)
#        FARO_CAPACITOR=7 native/ios/_verify/verify.sh   (Capacitor 7.x)
# Build products/caches go to native/ios/_verify/.derived*/ (safe to delete).
set -euo pipefail
cd "$(dirname "$0")"
if [ $# -gt 1 ] || { [ $# -eq 1 ] && [ "$1" != --forwarder-only ]; }; then
  echo "Usage: $0 [--forwarder-only]" >&2
  exit 2
fi
bash ../../../mobile/scripts/check-tailscale-sources.sh

CAP="${FARO_CAPACITOR:-8}"
export FARO_CAPACITOR="$CAP"
DERIVED=".derived"
[ "$CAP" = "8" ] || DERIVED=".derived-cap$CAP"
mkdir -p "$DERIVED"

filter() {
  grep -E 'error:|warning:|BUILD (SUCCEEDED|FAILED)|capacitor-swift-pm[:@]' \
    | grep -v -E 'DVT|CoreSimulator|IDERunDestination|DTDKRemoteDeviceConnection|appintentsmetadataprocessor' \
    | sed -E 's#^.*/(FaroTailscale/[^:]+:)#\1#' | sort -u || true
}

echo "=== LoopbackForwarder runtime test (macOS) ==="
xcrun swiftc -swift-version 6 -O -target arm64-apple-macos15.0 \
  ../FaroTailscale/LoopbackForwarder.swift ForwarderTest/main.swift \
  -o "$DERIVED/forwarder-test"
"$DERIVED/forwarder-test"
echo "=== ForegroundGate runtime test (macOS) ==="
xcrun swiftc -swift-version 6 -O -target arm64-apple-macos15.0 \
  ../FaroTailscale/ForegroundGate.swift ForegroundTest/main.swift \
  -o "$DERIVED/foreground-test"
"$DERIVED/foreground-test"
echo "=== TailnetController node lifecycle test (macOS) ==="
NODE_TEST="$DERIVED/node-test"
mkdir -p "$NODE_TEST/home"
xcrun swiftc -swift-version 6 -target arm64-apple-macos15.0 -emit-module -emit-module-path "$NODE_TEST/TailscaleKit.swiftmodule" \
  -emit-library -static -module-name TailscaleKit NodeTest/TailscaleKit.swift -o "$NODE_TEST/libTailscaleKit.a"
xcrun clang -target arm64-apple-macos15.0 -c NodeTest/shim.c -o "$NODE_TEST/shim.o"
xcrun swiftc -swift-version 6 -target arm64-apple-macos15.0 -parse-as-library -I "$NODE_TEST" -L "$NODE_TEST" -lTailscaleKit \
  ../FaroTailscale/{ForegroundGate,LoopbackForwarder,TailnetController}.swift NodeTest/main.swift "$NODE_TEST/shim.o" -o "$NODE_TEST/run"
CFFIXED_USER_HOME="$PWD/$NODE_TEST/home" "$NODE_TEST/run" "$PWD/$NODE_TEST/home"
[ "${1:-}" != --forwarder-only ] || exit 0

build() { # <label> <destination> [extra build settings...]
  local label="$1" dest="$2"
  shift 2
  echo "=== xcodebuild: $label (Capacitor $CAP.x) ==="
  local log="$DERIVED/build-$(echo "$label" | tr ' /' '__').log"
  set +e
  xcodebuild build \
    -scheme FaroTailscaleVerify \
    -destination "$dest" \
    -derivedDataPath "$DERIVED" \
    -clonedSourcePackagesDirPath "$DERIVED/SourcePackages" \
    ARCHS=arm64 ONLY_ACTIVE_ARCH=NO CODE_SIGNING_ALLOWED=NO \
    "$@" >"$log" 2>&1
  local rc=$?
  set -e
  filter <"$log"
  if [ $rc -ne 0 ]; then
    echo "FAILED (see $PWD/$log)"
    exit $rc
  fi
}

build "iOS Simulator, Swift 6" 'generic/platform=iOS Simulator'
build "iOS Simulator, Swift 5" 'generic/platform=iOS Simulator' SWIFT_VERSION=5
build "iOS device, Swift 6" 'generic/platform=iOS'

echo "=== linked dependencies of the built framework (device) ==="
for fw in "$DERIVED"/Build/Products/Debug-iphone*/PackageFrameworks/FaroTailscaleVerify.framework/FaroTailscaleVerify; do
  [ -f "$fw" ] || continue
  echo "$fw:"
  otool -L "$fw" | grep -E 'TailscaleKit|Capacitor|Cordova' || true
  # TailscaleKit C symbols the plugin calls directly must resolve from TailscaleKit:
  nm -um "$fw" | grep -E '_tailscale_(dial|errmsg)' || true
done
echo "ALL OK"
