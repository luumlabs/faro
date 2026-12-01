#!/bin/bash
# Builds the Faro iPhone app: ui build → cap sync ios → the native parts' licenses (ios-licenses.sh) → xcodebuild for
# the iOS Simulator.
#
# Usage (from anywhere):
#   mobile/scripts/build-ios.sh            # Debug, iOS Simulator (arm64), signed to run locally
#   mobile/scripts/build-ios.sh --device   # also an iOS device build (Release, signing disabled)
#   mobile/scripts/build-ios.sh --sideload # unsigned GitHub IPA for personal signing
#   CONFIGURATION=Release mobile/scripts/build-ios.sh
#
# Output: mobile/build/Build/Products/<Config>-iphonesimulator/App.app
# DerivedData stays in mobile/build (delete it freely). Logs: mobile/build/xcodebuild-*.log
#
# Notes
# * ARCHS=arm64: TailscaleKit.xcframework has no x86_64 simulator slice, and a generic
#   simulator destination otherwise also builds x86_64 for the Swift packages (the App
#   target's EXCLUDED_ARCHS does not reach package targets).
# * To run on a real iPhone: put your team and bundle id in ios/App/Signing.local.xcconfig (see
#   Signing.example.xcconfig; never committed) and build with -xcconfig pointing at it. The project itself
#   carries no personal team (the device build here deliberately skips signing; the Simulator one is signed
#   to run locally, with no identity: without its entitlements the Keychain refuses the pairing key).
set -euo pipefail
MOBILE="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$MOBILE/.." && pwd)"
CONFIG="${CONFIGURATION:-Debug}"
DEVICE=0
SIDELOAD=0
for arg in "$@"; do
  case "$arg" in
    --device) DEVICE=1 ;;
    --sideload) SIDELOAD=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done
mkdir -p "$MOBILE/build"

summarize() { # <log>
  grep -E "error:|warning:|BUILD (SUCCEEDED|FAILED)" "$1" \
    | grep -v -E "DVT|IDERunDestination|appintentsmetadataprocessor" \
    | sed -E 's#^.*/(mobile/[^:]+:)#\1#' | sort -u || true
}

xcbuild() { # <label> <log> <xcodebuild args...>
  local label="$1" log="$2"
  shift 2
  echo "=== xcodebuild: $label ==="
  set +e
  xcodebuild build \
    -project "$MOBILE/ios/App/App.xcodeproj" \
    -scheme App \
    -derivedDataPath "$MOBILE/build" \
    "$@" >"$log" 2>&1
  local rc=$?
  set -e
  summarize "$log"
  if [ $rc -ne 0 ]; then
    echo "FAILED (full log: $log)"
    exit $rc
  fi
}

# Verify that the simulator and installed app use exactly the source tested in native/ios.
bash "$MOBILE/scripts/check-tailscale-sources.sh"

# The tailnet framework is built apart (not in git): say so when it is older than the pinned libtailscale or the Go.
if ! "$ROOT/native/ios/check-tailscalekit.sh"; then
  if [ "$SIDELOAD" = 1 ]; then exit 1; fi
  echo "warning: the app is built with the TailscaleKit that was there" >&2
fi

echo "=== ui build ==="
(cd "$ROOT" && npm run build -w ui)

echo "=== cap sync ios ==="
(cd "$MOBILE" && npx cap sync ios)

echo "=== native licenses ==="
bash "$MOBILE/scripts/ios-licenses.sh"

if [ "$SIDELOAD" = 1 ]; then
  community=$(mktemp -d "$MOBILE/build/sideload.XXXXXXXX")
  trap 'rm -rf "$community"' EXIT
  build_number=${IOS_BUILD:-$(bash "$ROOT/scripts/build-number.sh")}
  xcbuild "GitHub sideload (Release, arm64)" "$MOBILE/build/xcodebuild-sideload.log" \
    -configuration Release -sdk iphoneos -destination 'generic/platform=iOS' \
    FARO_DISTRIBUTION=github FARO_PUSH=NO CODE_SIGNING_ALLOWED=NO \
    "CURRENT_PROJECT_VERSION=$build_number" "CONFIGURATION_BUILD_DIR=$community"
  python3 "$MOBILE/scripts/package-ios-community.py" "$community/App.app" "$MOBILE/build/Faro-Mobile-GitHub.ipa"
  echo "IPA: $MOBILE/build/Faro-Mobile-GitHub.ipa"
  exit 0
fi

xcbuild "iOS Simulator ($CONFIG, arm64)" "$MOBILE/build/xcodebuild-sim.log" \
  -configuration "$CONFIG" -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' ARCHS=arm64 \
  CODE_SIGN_IDENTITY=- CODE_SIGNING_REQUIRED=NO
echo "App: $MOBILE/build/Build/Products/$CONFIG-iphonesimulator/App.app"

if [ "$DEVICE" = 1 ]; then
  xcbuild "iOS device (Release, signing disabled)" "$MOBILE/build/xcodebuild-device.log" \
    -configuration Release -sdk iphoneos -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO
  echo "App: $MOBILE/build/Build/Products/Release-iphoneos/App.app (unsigned)"
fi
