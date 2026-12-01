#!/bin/bash
# Fails when a piece of code in the app (a Mach-O: executables, .node addons, dylibs) holds one of the given folders as text:
# a build leaves the checkout's path, and with it the name of the home folder, in its debug map or its strings.
# Usage: no-build-paths.sh <Faro.app> <folder/>...
set -uo pipefail
APP="$1"; shift
bad=0
while IFS= read -r -d '' f; do
  grep -q '^Mach-O' <<< "$(file -b "$f" 2>/dev/null)" || continue
  for p in "$@"; do
    [[ -n "$p" && "$p" != / ]] || continue
    if grep -aqF -- "$p" "$f"; then echo "✗ carries a build path ($p): ${f#"$APP"/}" >&2; bad=1; break; fi
  done
done < <(find "$APP/Contents" -type f \( -name '*.node' -o -name '*.dylib' -o -perm -u+x \) -print0)
exit $bad
