#!/bin/sh
# Prints the SHA-1 of the code-signing identity Faro is signed with, or nothing (then callers sign ad hoc).
# A stable identity keeps macOS privacy grants (Accessibility, Screen Recording, Automation) across rebuilds:
# TCC remembers the app by its designated requirement, which for a real certificate names the team and the
# bundle id instead of the binary's hash. Order: FARO_SIGN_IDENTITY, then a Developer ID Application
# certificate, then an Apple Development one, from the login keychain. Prints nothing else (no names).
# (assemble-mac.sh exports its choice as FARO_SIGNING_IDENTITY so every native build signs with the same one.)
CHOSEN="${FARO_SIGN_IDENTITY:-${FARO_SIGNING_IDENTITY:-}}"
if [ -n "$CHOSEN" ]; then
  [ "$CHOSEN" = "-" ] && exit 0
  printf '%s\n' "$CHOSEN"
  exit 0
fi
ids="$(security find-identity -v -p codesigning 2>/dev/null)" || exit 0
for kind in "Developer ID Application" "Apple Development"; do
  hash="$(printf '%s\n' "$ids" | awk -v k="\"$kind:" 'index($0, k) { print $2; exit }')"
  if [ -n "$hash" ]; then
    printf '%s\n' "$hash"
    exit 0
  fi
done
exit 0
