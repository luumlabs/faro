#!/usr/bin/env bash
# Puts Cua Driver inside Faro: native/cua/bin/cua-driver, from a verified local app or a build of the pinned source. macctl starts that copy as its own child (Sources/macctl/CuaDriver.swift) to deliver clicks, text and
# keys to apps in the background; without it macctl uses its own input engine, so this step never fails a build.
#
#   native/cua/prepare.sh                          # from /Applications/CuaDriver.app
#   CUA_DRIVER_SRC=/path/CuaDriver.app native/cua/prepare.sh
#
# FARO_CUA_SOURCE selects a verified Git archive of the same release. Both paths use a private staging directory
# and run the binary after signing it. The app source path also verifies the original publisher and machine code.
set -euo pipefail

VERSION=0.47.10
# SHA-256 of the arm64 code of that release's cua-driver, as lipo takes it out of the publisher's binary. Whatever
# the checks before it let through, only these bytes are signed as Faro's. It changes with VERSION:
#   lipo /Applications/CuaDriver.app/Contents/MacOS/cua-driver -thin arm64 -output /tmp/cua-arm64 && shasum -a 256 /tmp/cua-arm64
ARM64_SHA256=4d4bc3a342aca7ca32f8aa68f5a4c4fb4af2658d4f6a892f19763e58abb65e28
# Developer ID Application, issued by Apple to Cua AI, Inc.
REQUIREMENT='identifier "com.trycua.driver" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "YCK386LBJ7"'

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="${CUA_DRIVER_SRC:-/Applications/CuaDriver.app}"
OUT="$HERE/bin/cua-driver"
# The driver's own commands report usage and look for updates unless told not to; a build does neither.
quiet=(env CUA_DRIVER_RS_TELEMETRY_ENABLED=0 CUA_DRIVER_RS_UPDATE_CHECK=0)

WORK=""
trap 'rm -f "$OUT.new"; [[ -z "$WORK" ]] || rm -rf "$WORK"' EXIT
without() {
  rm -f "$OUT"
  echo "cua-driver: $1; not bundled (Faro uses its own input engine)"
  exit 0
}

# The app can change under a build between one check and the next; a copy only this script holds cannot.
WORK="$(mktemp -d)"
if [[ -n "${FARO_CUA_SOURCE:-}" ]]; then
  python3 "$HERE/build-macos.py" "$FARO_CUA_SOURCE" "$WORK/runtime"
  cmp "$WORK/runtime/CUA-CRYPTO-NOTICE" "$HERE/CUA-CRYPTO-NOTICE"
  TMP="$WORK/runtime/cua-driver"
else
  [[ -d "$SRC" ]] || without "no Cua Driver at $SRC"
  TMP="$WORK/cua-driver"
  APP="$WORK/CuaDriver.app"
  cp -R "$SRC" "$APP" 2>/dev/null || without "$SRC could not be copied"
  codesign --verify --strict -R="$REQUIREMENT" "$APP" 2>/dev/null || without "$SRC is not Cua Driver as Cua AI, Inc. (YCK386LBJ7) signed it"
  found="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist" 2>/dev/null || true)"
  [[ "$found" == "$VERSION" ]] || without "$SRC is version ${found:-unknown}, Faro is tested with $VERSION"
  BIN="$APP/Contents/MacOS/cua-driver"
  grep -qx arm64 <<< "$(lipo -archs "$BIN" 2>/dev/null | tr ' ' '\n')" || without "$BIN has no arm64 code"

  # Faro ships for Apple silicon only: the Intel half would double the size for nothing.
  lipo "$BIN" -thin arm64 -output "$TMP" 2>/dev/null || cp -f "$BIN" "$TMP"
  [[ "$(shasum -a 256 "$TMP" | cut -d' ' -f1)" == "$ARM64_SHA256" ]] || without "the arm64 code of $SRC is not that of release $VERSION"
fi
# Signed like macctl (same identity, hardened runtime, an identifier of Faro's own): inside the app every executable
# carries Faro's team, and macctl only runs a driver signed by its own team. No entitlements of its own.
IDENTITY="$("$HERE/../../desktop/scripts/signing-identity.sh" || true)"
if [[ -n "${FARO_SIGN_TIMESTAMP:-}" ]]; then STAMP=--timestamp; else STAMP=--timestamp=none; fi
if [[ -n "$IDENTITY" ]] && codesign --force --options runtime --sign "$IDENTITY" --identifier com.faro.cua-driver "$STAMP" "$TMP" >/dev/null 2>&1; then
  SIGNED=signed
else
  codesign --force --sign - --identifier com.faro.cua-driver "$TMP" >/dev/null 2>&1
  SIGNED="ad hoc"
fi
[[ "$("${quiet[@]}" "$TMP" --version 2>/dev/null)" == "cua-driver $VERSION" ]] || without "the copy does not run once signed"
mkdir -p "$HERE/bin"
# Into place in one step, from the same volume: nothing ever runs a half-written driver.
cp -f "$TMP" "$OUT.new" && mv -f "$OUT.new" "$OUT"
echo "prepared $OUT ($VERSION, arm64, $SIGNED, $(du -h "$OUT" | cut -f1 | tr -d ' '))"
