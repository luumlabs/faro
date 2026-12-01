import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/*
 * Search by meaning on the Mac travels inside Faro.app (server/scripts/vendor.mjs, desktop/scripts/assemble-mac.sh): the
 * worker next to the server, node-llama-cpp with exactly what its worker loads and the prebuilt llama.cpp for Metal,
 * its .so backends signed and checked like every other piece of code, a start of it before a version is published, and
 * the licenses of llama.cpp and of what its binaries compile in. The model itself never ships: she downloads it.
 */

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

test('the app carries the worker, node-llama-cpp and its prebuilt llama.cpp, signed and checked, with their licenses', () => {
  const vendor = read('scripts/vendor.mjs')
  assert.match(vendor, /const macPackages = \['@actual-app\/api', 'sherpa-onnx-node', 'node-llama-cpp'\]/)
  assert.match(vendor, /'@node-llama-cpp\/mac-arm64-metal\/bins\/mac-arm64-metal\/llama-addon\.node'/)
  // Not its command line nor its build from source: not even the llama.cpp sources it carries for that.
  assert.match(vendor, /only: \['package\.json', 'LICENSE', 'dist', 'llama\/binariesGithubRelease\.json'/)
  assert.doesNotMatch(vendor, /'cmake-js'|'yargs'|'templates'|'llama'[,\]]|'llama\/gitRelease\.bundle'/)
  const assemble = read('../desktop/scripts/assemble-mac.sh')
  assert.match(assemble, /cp "\$ROOT\/server\/dist\/embed-worker\.mjs" "\$RES\/server\/dist\/"/)
  assert.match(assemble, /LICENSE-llama\.cpp" "\$ROOT\/server\/licenses\/ThirdPartyNotices-llama\.cpp\.txt" "\$RES\/server\/"/)
  // llama.cpp's backends are .so bundles: signed with the rest, and checked for what they link.
  assert.match(assemble, /-name '\*\.dylib' -o -name '\*\.so' -o -perm -u\+x/)
  assert.match(read('../desktop/scripts/check-dylibs.sh'), /-name '\*\.so'/)
  assert.match(read('../desktop/scripts/check-app-runs.sh'), /la búsqueda por significado de la app no carga node-llama-cpp/)
  const notices = read('../THIRD_PARTY_NOTICES.md')
  for (const name of ['node-llama-cpp', 'llama.cpp', 'bge-m3', 'server/licenses/ThirdPartyNotices-llama.cpp.txt']) assert.ok(notices.includes(name), name)
  const texts = JSON.parse(read('licenses/packages.json'))['@node-llama-cpp/mac-arm64-metal']
  assert.deepEqual([texts.files, texts.append], [['LICENSE-llama.cpp', 'ThirdPartyNotices-llama.cpp.txt'], true])
  assert.match(read('licenses/LICENSE-llama.cpp'), /^MIT License\n\nCopyright \(c\) 2023-2026 The ggml authors\n/)
  // What the binaries compile in, each with its text.
  const compiled = read('licenses/ThirdPartyNotices-llama.cpp.txt')
  for (const part of ['nlohmann/json 3.12.0', 'Copyright (c) 2013-2025 Niels Lohmann', 'cpp-httplib 0.64.0', 'Copyright (c) 2017 yhirose', 'subprocess.h', 'unencumbered software released into the public domain', 'node-addon-api 8.x']) {
    assert.ok(compiled.includes(part), part)
  }
})
