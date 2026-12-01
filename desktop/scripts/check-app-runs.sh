#!/bin/bash
# The built app is started, with a throwaway home folder, before it is notarized or published: a change that leaves
# every signature and hash valid but gets a process killed at launch (an entitlement, an Electron or asar change, a
# native add-on with the wrong Team ID) is found here and not by whoever downloads it.
#   - Faro --faro-self-check: the app's own files against its list; it exits 0 with {"ok":true} and touches nothing else
#   - the bundled Node loads node:sqlite and prints its version
#   - the dictation and search-by-meaning runtimes load from the bundled server (sherpa-onnx; node-llama-cpp, started)
#   - macctl --version
# Usage: check-app-runs.sh <Faro.app>
set -uo pipefail
APP="$1"
# Absolute: release-mac.sh and assemble-mac.sh pass publish/<version>/Faro.app, and Node's createRequire (below) only
# takes an absolute path.
[[ -d "$APP" ]] || { echo "✗ no existe $APP" >&2; exit 1; }
APP="$(cd "$APP" && pwd)"
RES="$APP/Contents/Resources"
HOMEDIR="$(mktemp -d "${TMPDIR:-/tmp}/faro-arranque.XXXXXX")"
trap 'rm -rf "$HOMEDIR"' EXIT
bad=0
run() { env -i HOME="$HOMEDIR" TMPDIR="$HOMEDIR" PATH=/usr/bin:/bin "$@" 2>&1; }
fail() { echo "✗ $1" >&2; bad=1; }

out="$(run "$APP/Contents/MacOS/Faro" --faro-self-check)"; rc=$?
if (( rc != 0 )) || ! grep -q '"ok":true' <<< "$out"; then fail "Faro --faro-self-check no termina bien (código $rc): ${out:0:300}"; fi

out="$(run "$RES/node/bin/node" -e "require('node:sqlite'); console.log(process.versions.node)")"; rc=$?
(( rc == 0 )) || fail "el Node de la app no arranca o no carga node:sqlite (código $rc): ${out:0:300}"

# Resolve from the bundled server, as its dictation worker does, rather than from the build checkout.
out="$(run "$RES/node/bin/node" -e "require(require('node:module').createRequire(process.argv[1]).resolve('sherpa-onnx-node'))" "$RES/server/sensevoice-worker.cjs")"; rc=$?
(( rc == 0 )) || fail "el dictado de la app no carga sherpa-onnx-node (código $rc): ${out:0:300}"

# Search by meaning on the Mac: from the bundled server, as its worker does, node-llama-cpp loads and starts its prebuilt
# llama.cpp (Metal), signed as the app is, without building or downloading anything.
LLAMA="const { createRequire } = require('node:module'); const { pathToFileURL } = require('node:url');
import(pathToFileURL(createRequire(process.argv[1]).resolve('node-llama-cpp')).href)
  .then(async ({ getLlama }) => (await getLlama({ build: 'never', usePrebuiltBinaries: true, skipDownload: true, progressLogs: false })).dispose())
  .then(() => process.exit(0), (e) => { console.error(String(e?.message ?? e)); process.exit(1) })"
out="$(run "$RES/node/bin/node" -e "$LLAMA" "$RES/server/dist/embed-worker.mjs")"; rc=$?
(( rc == 0 )) || fail "la búsqueda por significado de la app no carga node-llama-cpp (código $rc): ${out:0:300}"

if [[ -x "$RES/bin/macctl" ]]; then
  out="$(run "$RES/bin/macctl" --version)"; rc=$?
  (( rc == 0 )) || fail "macctl --version no termina bien (código $rc): ${out:0:300}"
fi
(( bad == 0 )) && echo "La app arranca: --faro-self-check, su Node y macctl responden."
exit $bad
