#!/usr/bin/env bash
# Builds macctl in release mode and copies the binary to native/macctl/bin/macctl.
# Usage: ./build.sh [--test]   (--test also runs the MacCtlCore unit tests first)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"
python3 "$HERE/../locked-use/prepare.py"
# The Cua Driver macctl delivers background input through, when this Mac has it. Never fails the build: without it
# macctl uses its own input engine.
"$HERE/../cua/prepare.sh" || echo "cua-driver: not prepared; macctl uses its own input engine"

if [[ "${1:-}" == "--test" ]]; then
  swift test
fi

swift build -c release
BIN_DIR="$(swift build -c release --show-bin-path)"

mkdir -p "$HERE/bin"
cp -f "$BIN_DIR/macctl" "$HERE/bin/macctl"
# Debug symbols name the folder it was built in (the builder's home folder): the shipped helper carries none.
strip -S "$HERE/bin/macctl"
# Stable identifier (com.faro.macctl, also in the embedded Info.plist) and, when this Mac has one, a real
# certificate: the designated requirement then stays the same across builds. Ad hoc otherwise.
IDENTITY="$("$HERE/../../desktop/scripts/signing-identity.sh" || true)"
# A release build (FARO_SIGN_TIMESTAMP=1) carries Apple's secure timestamp, which notarization requires.
if [[ -n "${FARO_SIGN_TIMESTAMP:-}" ]]; then STAMP=--timestamp; else STAMP=--timestamp=none; fi
if [[ -n "$IDENTITY" ]] && codesign --force --options runtime --sign "$IDENTITY" --identifier com.faro.macctl "$STAMP" "$HERE/bin/macctl" >/dev/null 2>&1; then
  echo "built $HERE/bin/macctl (signed)"
else
  codesign --force --sign - --identifier com.faro.macctl "$HERE/bin/macctl" >/dev/null 2>&1 || true
  echo "built $HERE/bin/macctl (ad hoc)"
fi
