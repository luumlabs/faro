#!/bin/bash
# Every test Faro has, in one go, for before a release: the typecheck, the untranslated-text check, the scan the public
# copy has to pass (in the private repository, which has the tools to make that copy) and the tests of
# the server, the interface and the desktop app (what `npm test` runs), the agents' browser in Electron (test:browser),
# the iPhone app's Swift tests (mobile), those of native/locked-use and native/macctl, and faro-tsnet's Go tests. What
# needs a tool this Mac lacks (swift, go) is said and skipped; the rest still runs. Each part runs even when an earlier
# one failed, and the end lists the ones that failed (exit 1 then).
# Usage: bash scripts/check-all.sh   (or: npm run check)
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
failed=()
skipped=()

run() {
  local name="$1"
  shift
  echo
  echo "=== $name ==="
  if ! (cd "$ROOT" && "$@"); then failed+=("$name"); fi
}

run "typecheck" npm run typecheck
run "textos sin traducir (i18n:check)" npm run i18n:check
# The public copy's own gate, now and not at publication: the tree as it is (changed and new files too), without what
# publicar/exclude.txt leaves out, has to pass publicar/scan-public.py, so a fixture shaped like a key, or a name in a test,
# shows red when it is written. The public copy itself has no publicar/: it is what the scan protects.
if [ -f "$ROOT/publicar/scan-tree.sh" ]; then
  if command -v python3 >/dev/null 2>&1; then
    run "copia pública: escaneo del árbol (publicar/scan-tree.sh)" bash publicar/scan-tree.sh
  else
    skipped+=("el escaneo de la copia pública (publicar/scan-tree.sh): falta python3")
  fi
fi
run "server" npm test -w server
run "interfaz" npm test -w ui
run "escritorio" npm test -w desktop
# The agents' browser for real (hidden Electron windows on a temporary profile): what no unit test reaches.
run "navegador de los agentes (test:browser)" npm run test:browser -w desktop

run "iPhone: guion de compilación con avisos (test:build-push)" npm run test:build-push -w mobile

if command -v swift >/dev/null 2>&1; then
  run "iPhone: firma (test:secure)" npm run test:secure -w mobile
  run "iPhone: entorno de avisos (test:aps)" npm run test:aps -w mobile
  run "iPhone: avisos (test:notices)" npm run test:notices -w mobile
  run "iPhone: túnel local (LoopbackForwarder)" bash native/ios/_verify/verify.sh --forwarder-only
  # native/macctl builds against the sources prepare.py generates (not in git); it only applies local patches.
  run "native/locked-use: prepare.py" python3 native/locked-use/prepare.py
  run "native/locked-use" swift test --package-path native/locked-use
  run "native/macctl" swift test --package-path native/macctl
else
  skipped+=("las pruebas en Swift (iPhone, native/locked-use, native/macctl): falta swift (Xcode o sus herramientas de línea de comandos)")
fi

# Signed peer and real-helper checks report missing signing identities and macOS privacy grants explicitly.
run "integración nativa: identidad firmada y macctl real" bash scripts/check-native-integrations.sh

# The project's pinned toolchain (<root>/.toolchain/go, what native/tsnet/build.sh uses) when it is there: with the
# same environment build.sh sets (GOPATH, build and module caches under .toolchain, the toolchain's own Go, no network,
# no cgo), so the tests run the bytes the release build verifies and write nothing to the home folder. Else a go in PATH.
if [ -x "$ROOT/.toolchain/go/bin/go" ]; then
  run "native/tsnet" env ROOT="$ROOT" bash -c '
    if [ -f "$ROOT/.toolchain/env.sh" ]; then source "$ROOT/.toolchain/env.sh"; else export PATH="$ROOT/.toolchain/go/bin:$PATH"; fi
    export GOPROXY=off CGO_ENABLED=0 GOFLAGS="${GOFLAGS:-} -mod=readonly"
    go -C "$ROOT/native/tsnet" test -tags ts_omit_webclient -count=1 ./...'
elif command -v go >/dev/null 2>&1; then
  run "native/tsnet" env GOFLAGS=-mod=readonly go -C native/tsnet test -tags ts_omit_webclient ./...
else
  skipped+=("las pruebas en Go de native/tsnet: falta go (ni en .toolchain/go ni en el PATH)")
fi

echo
for s in "${skipped[@]+"${skipped[@]}"}"; do echo "Sin comprobar: $s"; done
if [ ${#failed[@]} -gt 0 ]; then
  echo "Fallaron:"
  for f in "${failed[@]}"; do echo "  - $f"; done
  exit 1
fi
echo "Todo en verde."
