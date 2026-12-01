#!/bin/bash
# The two local native integration checks: a signed peer against temporary code, and macctl against its throwaway
# test app only. No application data, TCC changes or real user apps. Missing prerequisites and skipped cases are said.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [[ "$(uname -s 2>/dev/null)" != Darwin ]] || ! command -v swift >/dev/null 2>&1; then
  echo "Sin comprobar: signed-peer y macctl real: necesitan macOS y Swift (Xcode)."
  exit 0
fi
bad=0
identity="${FARO_SIGNING_IDENTITY:-$(bash "$ROOT/desktop/scripts/signing-identity.sh")}"
if [[ -n "$identity" && "$identity" != '-' ]]; then
  echo "=== Identidad del par firmado (signed-peer) ==="
  (cd "$ROOT" && FARO_SIGNING_IDENTITY="$identity" bash native/protected-peer/test-signed-peer.sh) || bad=1
else
  echo "Sin comprobar: signed-peer: no hay identidad de firma de Apple; no se crea ni importa ninguna."
fi

echo "=== macctl: integración con una app desechable ==="
out="$(cd "$ROOT" && FARO_MACCTL_IT=1 node server/test/hermetico.mjs server/test/macctl-integracion.test.ts 2>&1)"; rc=$?
printf '%s\n' "$out"
(( rc == 0 )) || bad=1
if grep -Eq 'ℹ skipped [1-9]|# (SKIP|skip [1-9])' <<< "$out"; then
  echo "Sin comprobar: macctl real omitió casos; los motivos (Accesibilidad, Grabación de pantalla o el acceso protegido instalado en esta Mac) están en la salida anterior."
fi
exit "$bad"
