#!/bin/bash
# The Node that goes inside the app (it runs the server and every connector) must be the line Faro is built and tested
# with, for Apple silicon, and link nothing outside macOS (check-dylibs.sh): whatever `node` is first on the builder's
# PATH would otherwise ship, a Homebrew one with its own libraries among them.
# Usage: check-node-runtime.sh <node binary> <.nvmrc> [<arm64 copy>]
set -uo pipefail
NODE="$1"
WANT="$(tr -d '[:space:]v' < "$2" | cut -d. -f1)"
[[ "$WANT" =~ ^[0-9]+$ ]] || { echo "✗ no leo la versión de Node en $2" >&2; exit 2; }
HAVE="$("$NODE" -p process.versions.node 2>/dev/null)" || { echo "✗ este Node no arranca: $NODE" >&2; exit 1; }
if [[ "${HAVE%%.*}" != "$WANT" ]]; then
  echo "✗ el Node que se copiaría a la app es el $HAVE y Faro se construye y se prueba con el $WANT ($2): instala el $WANT (nodejs.org, nvm o fnm) y ponlo primero en el PATH." >&2
  exit 1
fi
ARCHS="$(lipo -archs "$NODE" 2>/dev/null)"
if ! grep -qx arm64 <<< "${ARCHS// /$'\n'}"; then
  echo "✗ el Node que se copiaría a la app es para «${ARCHS:-¿?}», sin arm64: los ayudantes y los módulos nativos de la app son de Apple silicon." >&2
  exit 1
fi
# The official macOS installer carries both architectures. Check and ship the arm64 slice, so otool does not mistake
# the second architecture's header for a library and the app does not carry an unused Intel runtime.
WORK="$(mktemp -d "${TMPDIR:-/tmp}/faro-node.XXXXXX")" || exit 1
trap 'rm -rf "$WORK"' EXIT
if [[ "$ARCHS" == arm64 ]]; then
  cp "$NODE" "$WORK/node" || exit 1
else
  lipo "$NODE" -thin arm64 -output "$WORK/node" || exit 1
fi
bash "$(dirname "$0")/check-dylibs.sh" "$WORK/node" || { echo "  Usa el Node de nodejs.org (autocontenido), no uno de Homebrew." >&2; exit 1; }
[[ -z "${3:-}" ]] || cp "$WORK/node" "$3" || exit 1
echo "Node $HAVE (arm64, solo librerías de macOS)"
