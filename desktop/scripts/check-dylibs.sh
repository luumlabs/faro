#!/bin/bash
# Fails when a piece of code (a Mach-O: executables, .node addons, dylibs, .so bundles) links a library from anywhere but macOS itself
# (/usr/lib, /System/Library) or the app's own folders (@rpath, @loader_path, @executable_path): a Homebrew or other
# Node links libuv, openssl or icu from /opt/homebrew/…, runs on the Mac that built it and fails at dyld on any other.
# Usage: check-dylibs.sh <Faro.app | file>
set -uo pipefail
TARGET="$1"
bad=0
check() {
  local f="$1" self dep
  # The first line of otool -L is the file itself; a dylib's next one is its own install name (otool -D).
  self="$(otool -D "$f" 2>/dev/null | sed -n '2p')"
  while IFS= read -r dep; do
    [[ -n "$dep" && "$dep" != "$self" ]] || continue
    case "$dep" in
      /usr/lib/*|/System/Library/*|@rpath/*|@loader_path/*|@executable_path/*) ;;
      *) echo "✗ links a library from outside macOS and the app ($dep): ${f#"$TARGET"/}" >&2; bad=1 ;;
    esac
  done < <(otool -L "$f" 2>/dev/null | sed '1d' | sed -E 's/^[[:space:]]+//; s/ \(compatibility version.*$//')
}
if [[ -d "$TARGET" ]]; then
  while IFS= read -r -d '' f; do
    grep -q '^Mach-O' <<< "$(file -b "$f" 2>/dev/null)" || continue
    check "$f"
  done < <(find "$TARGET/Contents" -type f \( -name '*.node' -o -name '*.dylib' -o -name '*.so' -o -perm -u+x \) -print0)
else
  check "$TARGET"
fi
exit $bad
