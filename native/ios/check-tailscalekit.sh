#!/bin/bash
# Says whether native/ios/Frameworks/TailscaleKit.xcframework (not in git: built by build-tailscalekit.sh) was built
# from the libtailscale commit pinned in build-tailscalekit.sh and with the Go in <root>/.toolchain. Exit 0 when it
# was; exit 1 with the reason when it was not (Go and Tailscale fixes reach the iPhone only by building it again).
#
#   native/ios/check-tailscalekit.sh [<ios dir>] [<root>]
set -euo pipefail
HERE="${1:-$(cd "$(dirname "$0")" && pwd)}"
ROOT="${2:-$(cd "$HERE/../.." && pwd)}"
FRAMEWORK="$HERE/Frameworks/TailscaleKit.xcframework"
STAMP="$HERE/Frameworks/TailscaleKit.built"
fail() { echo "TailscaleKit: $1; build it again with native/ios/build-tailscalekit.sh" >&2; exit 1; }
[ -d "$FRAMEWORK" ] || fail "no framework at $FRAMEWORK"
[ -f "$STAMP" ] || fail "it does not say what it was built from"
[ "$(sed -n 's/^tags //p' "$STAMP")" = ios,ts_omit_webclient ] || fail "it includes the unused web client or does not record its build tags"
want="$(sed -n 's/^LIBTAILSCALE_REF="\${LIBTAILSCALE_REF:-\([0-9a-f]*\)}"$/\1/p' "$HERE/build-tailscalekit.sh")"
want="${want%%$'\n'*}" # the first one
[ -n "$want" ] || fail "build-tailscalekit.sh pins no libtailscale commit"
built_ref="$(sed -n 's/^libtailscale //p' "$STAMP")"
[ "$built_ref" = "$want" ] || fail "it was built from libtailscale ${built_ref:-?}, and ${want} is pinned"
GO="$ROOT/.toolchain/go/bin/go"
if [ -x "$GO" ]; then
  have="$(GOTOOLCHAIN=local "$GO" env GOVERSION 2>/dev/null || true)"
  built_go="$(sed -n 's/^go //p' "$STAMP")"
  [ -z "$have" ] || [ "$built_go" = "$have" ] || fail "it was built with ${built_go:-an unknown Go}, and the toolchain is $have"
fi
for src in faro_nologs.go faro_rebind.go stream-overlay.py; do
  [ -f "$HERE/tailscalekit/$src" ] || fail "missing Faro tunnel source $src"
done
want_faro="$({
  (cd "$HERE/tailscalekit" && shasum -a 256 faro_nologs.go faro_rebind.go stream-overlay.py)
  (cd "$HERE/_verify" && shasum -a 256 wake_fixture.go)
  (cd "$ROOT/native/tsnet" && shasum -a 256 buildtools/wireguard-init.go go.mod go.sum)
} | shasum -a 256 | awk '{print $1}')"
built_faro="$(sed -n 's/^faro //p' "$STAMP")"
[ "$built_faro" = "$want_faro" ] || fail "Faro tunnel sources changed since TailscaleKit.xcframework was built"
