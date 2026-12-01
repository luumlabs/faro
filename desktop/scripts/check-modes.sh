#!/bin/bash
# Fails when anything in the app is only for its owner to read (or to open, or to run), or can be written by others:
# a folder that is not r-x for everyone, a file that is not readable by everyone, an executable only its owner can
# run, anything writable by its group or by others, a setuid or setgid bit, or something that is neither file, folder
# nor link. Build 12 was assembled under umask 077 and shipped all 0600/0700: the protected-access installer copied
# its components to /Library with those modes, and macctl could no longer verify the broker (macOS reads its file).
# Usage: check-modes.sh <Faro.app>
set -uo pipefail
APP="${1:?usage: check-modes.sh <Faro.app>}"
[[ -d "$APP" ]] || { echo "check-modes.sh: no such app: $APP" >&2; exit 2; }
bad=0
say() {
  local why="$1" f
  while IFS= read -r -d '' f; do
    echo "✗ $why: ${f#"$APP"/}" >&2
    bad=1
  done
}
say 'folder others cannot open' < <(find "$APP" -type d ! -perm -0555 -print0)
say 'file others cannot read' < <(find "$APP" -type f ! -perm -0444 -print0)
say 'executable only its owner can run' < <(find "$APP" -type f -perm -0100 ! -perm -0111 -print0)
say 'writable by others' < <(find "$APP" \( -type d -o -type f \) -perm +0022 -print0)
say 'setuid or setgid' < <(find "$APP" \( -type d -o -type f \) -perm +6000 -print0)
say 'neither file, folder nor link' < <(find "$APP" ! -type d ! -type f ! -type l -print0)
exit $bad
