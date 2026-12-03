#!/bin/bash
# Builds TailscaleKit.xcframework (iOS device arm64 + iOS Simulator arm64) from the
# official https://github.com/tailscale/libtailscale repository and copies it to
# native/ios/Frameworks/TailscaleKit.xcframework.
#
# Uses the project-local Go toolchain in <root>/.toolchain (see .toolchain/env.sh).
# Nothing is installed system-wide.
#
# Equivalent to libtailscale's `cd swift && make ios-fat`, except:
#   * tailscalekit/faro_nologs.go is added to the Go package: the node never
#     uploads logs to log.tailscale.com (like the Mac's faro-tsnet),
#   * tailscalekit/faro_rebind.go is added too: FaroTsnetWoke, which the app
#     calls when it runs again after a suspension, and FaroTsnetPoll,
#   * the simulator slice is arm64 only (no x86_64 build), and
#   * every path is quoted, because this project lives under a path with spaces
#     (the upstream Makefile's `CC=$(PWD)/...` breaks on spaces).
#
# Env overrides:
#   LIBTAILSCALE_REF   git commit/tag to build (default: pinned commit below)
#   SKIP_GO=1          reuse existing libtailscale_ios*.a archives
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
TC="$ROOT/.toolchain"
SRC="$TC/src/libtailscale"
OUT="$HERE/Frameworks/TailscaleKit.xcframework"
LIBTAILSCALE_REF="${LIBTAILSCALE_REF:-ac7ed43af14e19e1c1810ee9f8319872c6beb412}"

if [ ! -x "$TC/go/bin/go" ]; then
  echo "error: Go toolchain not found at $TC/go (native/tsnet/build.sh says how to put it there)" >&2
  exit 1
fi
if [ ! -f "$TC/env.sh" ]; then bash "$ROOT/native/tsnet/build.sh" setup; fi
# shellcheck source=/dev/null
source "$TC/env.sh"

if [ ! -d "$SRC/.git" ]; then
  mkdir -p "$TC/src"
  git clone https://github.com/tailscale/libtailscale "$SRC"
fi
if [ "$(git -C "$SRC" rev-parse HEAD)" != "$LIBTAILSCALE_REF" ]; then
  git -C "$SRC" fetch --depth 1 origin "$LIBTAILSCALE_REF" || git -C "$SRC" fetch origin
  git -C "$SRC" checkout --detach "$LIBTAILSCALE_REF"
fi
# The commit id alone does not say the files are the commit's: an edited tracked file would be built in as the pin.
"$HERE/check-libtailscale-clean.sh" "$SRC"
echo "::: libtailscale @ $(git -C "$SRC" rev-parse HEAD)"

cd "$SRC"
# Faro's additions to the c-archive (see each file): no log uploads from the iPhone, and a way for the app to tell
# the node it is back from a suspension.
cp "$HERE/tailscalekit/faro_nologs.go" "$SRC/faro_nologs.go"
cp "$HERE/tailscalekit/faro_rebind.go" "$SRC/faro_rebind.go"
export GOPROXY="${GOPROXY-off}"
export CGO_ENABLED=1
overlay=$(mktemp -d)
trap 'rm -rf -- "$overlay"' EXIT
faro_sum="$({
  (cd "$HERE/tailscalekit" && shasum -a 256 faro_nologs.go faro_rebind.go stream-overlay.py)
  (cd "$HERE/_verify" && shasum -a 256 wake_fixture.go)
  (cd "$ROOT/native/tsnet" && shasum -a 256 buildtools/wireguard-init.go go.mod go.sum)
} | shasum -a 256 | awk '{print $1}')"
archive_stamp="$SRC/.faro-ios-archives"
printf '%s\n' "$(git rev-parse HEAD)" "$(go env GOVERSION)" "$faro_sum" > "$overlay/inputs"
if [ "${SKIP_GO:-0}" = "1" ]; then
  cmp -s "$archive_stamp" "$overlay/inputs" || { echo "The cached archives need rebuilding. Run without SKIP_GO." >&2; exit 1; }
  for archive in libtailscale_ios.a libtailscale_ios_sim.a; do
    [ -s "$archive" ] || { echo "Missing $archive" >&2; exit 1; }
  done
else
  rm -f "$archive_stamp"
  python3 "$HERE/tailscalekit/stream-overlay.py" "$SRC" "$overlay" "$HERE/_verify/stream_test.go"

  CGO_ENABLED=0 go run -mod=readonly "$ROOT/native/tsnet/buildtools/wireguard-init.go" "$(command -v go)" "$overlay"
  export GOWORK="$overlay/go.work"
  # Build both ends from the same checksummed Tailscale core. The Swift SDK
  # wrapper stays pinned independently of upstream discovery/relay fixes.
  go work use "$ROOT/native/tsnet"
  selected=$(go list -m -f '{{.Version}}' tailscale.com)
  expected=$(awk '$1 == "tailscale.com" { print $2; exit }' "$ROOT/native/tsnet/go.mod")
  [ -n "$expected" ] && [ "$selected" = "$expected" ] || { echo "Mobile/base core versions differ." >&2; exit 1; }
  CGO_ENABLED=1 go test -overlay="$overlay/stream.json" -mod=readonly -tags ts_omit_webclient -count=1 -run '^TestFaro(StreamHalfClose|WakePeerPaths|RefreshControl|CloseSilentVirtualReader)$' .
  echo "::: Building libtailscale_ios.a (iphoneos arm64)"
  # Go splits $CC on whitespace unless quoted; the path contains spaces.
  GOOS=ios GOARCH=arm64 CC="'$SRC/swift/script/clangwrap-ios.sh'" \
    go build -overlay="$overlay/stream.json" -buildvcs=false -trimpath -ldflags -w -tags ios,ts_omit_webclient -buildmode=c-archive -o libtailscale_ios.a
  echo "::: Building libtailscale_ios_sim_arm64.a (iphonesimulator arm64)"
  GOOS=ios GOARCH=arm64 CC="'$SRC/swift/script/clangwrap-ios-sim-arm.sh'" \
    go build -overlay="$overlay/stream.json" -buildvcs=false -trimpath -ldflags -w -tags ios,ts_omit_webclient,faro_simulator_qa -buildmode=c-archive -o libtailscale_ios_sim_arm64.a
  # The Xcode "TailscaleKit iOS Sim" target links ../libtailscale_ios_sim.a
  lipo -create -output libtailscale_ios_sim.a libtailscale_ios_sim_arm64.a
  cp "$overlay/inputs" "$archive_stamp"
fi

cd "$SRC/swift"
mkdir -p build
echo "::: xcodebuild TailscaleKit (iOS)"
xcodebuild build -scheme "TailscaleKit (iOS)" \
  -derivedDataPath build \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  ARCHS=arm64 ONLY_ACTIVE_ARCH=NO \
  CODE_SIGNING_ALLOWED=NO -quiet
echo "::: xcodebuild TailscaleKit (Simulator)"
xcodebuild build -scheme "TailscaleKit (Simulator)" \
  -derivedDataPath build \
  -configuration Release \
  -destination 'generic/platform=iOS Simulator' \
  ARCHS=arm64 ONLY_ACTIVE_ARCH=NO \
  CODE_SIGNING_ALLOWED=NO -quiet

echo "::: Creating $OUT"
rm -rf "$OUT"
mkdir -p "$(dirname "$OUT")"
xcodebuild -create-xcframework \
  -framework "$SRC/swift/build/Build/Products/Release-iphoneos/TailscaleKit.framework" \
  -framework "$SRC/swift/build/Build/Products/Release-iphonesimulator/TailscaleKit.framework" \
  -output "$OUT"
# The upstream framework ships no privacy manifest, and its binary uses two «required reason» APIs (App Store
# Connect refuses the upload without them: ITMS-91053).
for d in "$OUT"/*/TailscaleKit.framework; do cp "$HERE/TailscaleKit.PrivacyInfo.xcprivacy" "$d/PrivacyInfo.xcprivacy"; done
# Debug symbols name the folders it was built in (the builder's home): the shipped framework carries none (the Go
# part already leaves its paths out with -trimpath).
for f in "$OUT"/*/TailscaleKit.framework/TailscaleKit; do strip -S "$f"; done
bash "$ROOT/native/tsnet/check-no-webclient.sh" "$OUT"/*/TailscaleKit.framework/TailscaleKit

# What it was built from, for check-tailscalekit.sh (the framework is not in git: a newer pinned libtailscale, Go
# toolchain, or Faro addition would otherwise leave an old one in every build of the app without a word).
printf 'libtailscale %s\ngo %s\ntags ios,ts_omit_webclient\nfaro %s\n' "$(git -C "$SRC" rev-parse HEAD)" "$(go env GOVERSION)" "$faro_sum" > "$HERE/Frameworks/TailscaleKit.built"

echo "::: Done"
for f in "$OUT"/*/TailscaleKit.framework/TailscaleKit; do
  echo "$f: $(lipo -archs "$f")"
done
