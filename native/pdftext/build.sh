#!/bin/zsh
# Builds bin/faro-pdftext: the text of an attached PDF (PDFKit). It asks macOS for nothing, so it carries no
# Info.plist and no entitlement.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p bin
# Built for the oldest macOS Faro supports (14), not for this Mac's: without a target, the binary only starts on the
# system it was compiled on.
swiftc -O -target arm64-apple-macos14.0 main.swift -o bin/faro-pdftext
strip -S bin/faro-pdftext 2>/dev/null || true
codesign --force --sign - --identifier com.faro.pdftext bin/faro-pdftext
echo "built $(pwd)/bin/faro-pdftext"
