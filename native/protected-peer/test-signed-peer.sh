#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
zsh build.sh
python3 ../locked-use/prepare.py
(cd ../locked-use && swift build --product FaroPeerProbe)
products="$(cd ../locked-use && swift build --show-bin-path)"
identity="${FARO_SIGNING_IDENTITY:-$(../../desktop/scripts/signing-identity.sh)}"
[[ -n "$identity" ]] || exit 1
audit="$(mktemp -d "${TMPDIR:-/tmp}/faro-signed-peers.XXXXXX")"
trap 'rm -rf -- "$audit"' EXIT
cp "$products/FaroPeerProbe" "$audit/peer"
cp "$(node -p process.execPath)" "$audit/node"
cp bin/faro_protected_peer.node "$audit/verify.node"
cat > "$audit/node.plist" <<'PLIST'
<plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>
PLIST
codesign --force --options runtime --timestamp=none --sign "$identity" --identifier com.faro.macctl "$audit/peer"
codesign --force --options runtime --timestamp=none --sign "$identity" --identifier com.faro.desktop --entitlements "$audit/node.plist" "$audit/node"
codesign --force --options runtime --timestamp=none --sign "$identity" "$audit/verify.node"
"$audit/node" test-signed-peer.mjs "$audit/peer" "$audit/verify.node"
node test-signed-peer.mjs "$audit/peer" "$audit/verify.node" reject
cp "$audit/node" "$audit/wrong-client"
codesign --force --options runtime --timestamp=none --sign "$identity" --identifier com.faro.unapproved-client --entitlements "$audit/node.plist" "$audit/wrong-client"
"$audit/wrong-client" test-signed-peer.mjs "$audit/peer" "$audit/verify.node" reject
printf 'Signed peer checks passed.\n'
