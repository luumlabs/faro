#!/bin/bash
# Apple's accepted ticket can take a little longer to reach stapler. Retry its not-yet-found result without building
# or submitting the app again. Other failures are reported immediately. Usage: staple-ticket.sh <Faro.app>
set -uo pipefail
APP="$1"
for attempt in {1..9}; do
  out="$(xcrun stapler staple "$APP" 2>&1)"; rc=$?
  if (( rc == 0 )); then exit 0; fi
  if (( rc != 65 || attempt == 9 )); then
    printf '%s\n' "$out" >&2
    echo "No se pudo grapar el recibo. La app ya aceptada sigue en $APP; puedes reintentar xcrun stapler staple sobre ella sin volver a enviarla." >&2
    exit "$rc"
  fi
  echo "Apple aún no entrega el recibo; reintento $attempt/8 en 15 segundos…" >&2
  sleep 15
done
