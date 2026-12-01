#!/bin/bash
# Faro never serves Tailscale's web UI. Its JavaScript/font assets must not enter either native tunnel binary.
set -euo pipefail
[ $# -gt 0 ] || { echo "Usage: $0 <binary>..." >&2; exit 2; }
for binary in "$@"; do
  [ -f "$binary" ] || { echo "Missing tunnel binary: $binary" >&2; exit 1; }
  # Its precomputed hash is sufficient. Checking the built bytes also catches an old cached framework.
  if LC_ALL=C grep -aFq 'WireGuard v1 ' "$binary"; then
    echo "Legacy WireGuard protocol label in $binary; rebuild the tunnel." >&2
    exit 1
  fi
  # Do not use grep -q: it can close the pipe early and make pipefail hide a match behind strings' SIGPIPE.
  if LC_ALL=C strings "$binary" | grep -E 'build/assets/|Inter\.var' >/dev/null; then
    echo "Unused Tailscale web client assets in $binary; rebuild with ts_omit_webclient." >&2
    exit 1
  fi
done
