#!/bin/zsh
# Builds bin/faro-voice with its Info.plist embedded (needed for the Speech permission prompt).
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p bin
# Built for the oldest macOS Faro supports (14), not for this Mac's: without a target, the binary only starts on the
# system it was compiled on.
swiftc -O -target arm64-apple-macos14.0 main.swift -o bin/faro-voice -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist
strip -S bin/faro-voice 2>/dev/null || true
codesign --force --sign - --identifier com.faro.voice bin/faro-voice
echo "built $(pwd)/bin/faro-voice"
