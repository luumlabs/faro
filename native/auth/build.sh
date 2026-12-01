#!/bin/zsh
# Builds bin/faro-auth (owner authentication for Faro's sensitive actions: Touch ID, else the login password) with
# its Info.plist embedded, so the system prompt names Faro. desktop/scripts/assemble-mac.sh signs it again with
# hardened runtime when it goes into the app; here it is signed ad hoc for development (paths.ts finds it in bin/).
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p bin
# Built for the oldest macOS Faro supports (14), not for this Mac's: without a target, the binary only starts on the
# system it was compiled on.
swiftc -O -target arm64-apple-macos14.0 main.swift -o bin/faro-auth -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist
strip -S bin/faro-auth 2>/dev/null || true
codesign --force --sign - --identifier com.faro.auth bin/faro-auth
echo "built $(pwd)/bin/faro-auth"
