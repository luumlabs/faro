#!/bin/bash
# Says whether the libtailscale checkout holds exactly the pinned commit's tracked files: a hand-edited file there
# would be compiled into TailscaleKit and stamped (TailscaleKit.built) as the pinned commit. Faro's own additions
# are untracked files copied in by build-tailscalekit.sh, and build products are untracked too, so only tracked
# files count. Exit 0 when clean; exit 1 listing what differs.
#
#   native/ios/check-libtailscale-clean.sh <libtailscale checkout>
set -euo pipefail
SRC="${1:?usage: check-libtailscale-clean.sh <libtailscale checkout>}"
changed="$(git -C "$SRC" status --porcelain --untracked-files=no)"
if [ -n "$changed" ]; then
  head -20 <<< "$changed" >&2
  echo "libtailscale: the checkout at $SRC has edited tracked files; restore them (git -C \"$SRC\" checkout -- .) and build again" >&2
  exit 1
fi
