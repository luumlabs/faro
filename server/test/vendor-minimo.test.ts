import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * server/scripts/vendor.mjs copies into the app only what the server loads: the Actual bundle, the SQLite module it
 * imports (lib and the Mac's prebuild) and sherpa-onnx with its Mac libraries; not the rest of Actual's dependencies
 * (the bundle does not load them), nor other systems' prebuilds. It works under a folder named docs, and it fails
 * when the bundle asks for a package that was not copied.
 */

function workspace(apiCode: string, map: object | null = { sources: ['../../../node_modules/date-fns/index.js', '../../loot-core/src/a.ts'] }) {
  // Under a folder named «docs»: the checkout's path never decides what is copied.
  const root = join(mkdtempSync(join(tmpdir(), 'faro-vendor-')), 'docs', 'faro')
  mkdirSync(join(root, 'server/scripts'), { recursive: true })
  cpSync(new URL('../scripts/vendor.mjs', import.meta.url), join(root, 'server/scripts/vendor.mjs'))
  cpSync(new URL('../scripts/bundled-licenses.mjs', import.meta.url), join(root, 'server/scripts/bundled-licenses.mjs'))
  const pkg = (name: string, files: Record<string, string>, extra: object = {}) => {
    const dir = join(root, 'node_modules', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...extra }))
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(join(dir, f, '..'), { recursive: true })
      writeFileSync(join(dir, f), text)
    }
  }
  pkg('@actual-app/api', { 'dist/index.js': apiCode, 'dist/browser.js': 'unused web client', 'dist/migrations/1.sql': '--', '@types/index.d.ts': '', 'README.md': '', ...(map ? { 'dist/index.js.map': JSON.stringify(map) } : {}) }, { dependencies: { 'better-sqlite3': '1', 'date-fns': '1', handlebars: '1' } })
  pkg('better-sqlite3', { 'lib/index.js': '', 'prebuilds/darwin-arm64.node': 'x', 'prebuilds/linux-x64.node': 'x', 'prebuilds/win32-x64.node': 'x', 'deps/sqlite3.c': 'x', 'src/a.cpp': 'x', LICENSE: 'x' })
  pkg('date-fns', { 'index.js': '', 'LICENSE.md': 'MIT' })
  pkg('@actual-app/core', { 'index.js': '' }, { license: 'ISC' })
  pkg('handlebars', { 'index.js': '' })
  pkg('sherpa-onnx-node', { 'sherpa-onnx.js': '' }, { optionalDependencies: { 'sherpa-onnx-darwin-arm64': '1', 'sherpa-onnx-win-x64': '1' } })
  pkg('sherpa-onnx-darwin-arm64', { 'libs.dylib': 'x', 'sherpa-onnx.node': 'x', 'libonnxruntime.dylib': 'x' })
  // node-llama-cpp as npm installs it: its code, what only its command line and its build from source use (cmake-js,
  // yargs inside its own node_modules, llama.cpp's sources in llama/gitRelease.bundle, templates), its downloader (ipull,
  // with a command line and a native add-on of its own), and the prebuilt binaries of each platform (only the Mac's here).
  pkg(
    'node-llama-cpp',
    {
      'dist/index.js': '',
      'dist/index.d.ts': '',
      'llama/binariesGithubRelease.json': '{"release":"v0.9.0"}',
      'llama/gitRelease.bundle': 'x',
      'llama/addon/addon.cpp': 'x',
      'templates/a.json': '',
      LICENSE: 'MIT',
      'node_modules/which/package.json': JSON.stringify({ name: 'which', version: '5.0.0' }),
      'node_modules/yargs/package.json': JSON.stringify({ name: 'yargs', version: '17.0.0' }),
    },
    { dependencies: { ipull: '1', 'cmake-js': '1', which: '5', yargs: '17' }, optionalDependencies: { '@node-llama-cpp/mac-arm64-metal': '1', '@node-llama-cpp/linux-x64': '1' } },
  )
  pkg('@node-llama-cpp/mac-arm64-metal', { 'dist/index.js': '', 'bins/mac-arm64-metal/llama-addon.node': 'x', 'bins/mac-arm64-metal/libggml-metal.so': 'x', 'bins/mac-arm64-metal/_nlcBuildMetadata.json': '{}', LICENSE: 'MIT' })
  pkg('ipull', { 'dist/index.js': '', 'node_modules/commander/package.json': JSON.stringify({ name: 'commander', version: '10.0.0' }) }, { dependencies: { commander: '10' }, optionalDependencies: { '@reflink/reflink': '1' } })
  pkg('@reflink/reflink', { 'index.js': '' })
  pkg('cmake-js', { 'index.js': '' })
  return { root, run: () => spawnSync(process.execPath, [join(root, 'server/scripts/vendor.mjs')], { encoding: 'utf8' }), out: join(root, 'server/build/vendor/node_modules') }
}

test('vendor.mjs copies only what the server loads, even under a folder named docs', () => {
  const w = workspace('const s = require("better-sqlite3"); require("fs"); require("node:crypto")')
  try {
    const r = w.run()
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(readdirSync(w.out).sort(), ['@actual-app', '@node-llama-cpp', 'better-sqlite3', 'ipull', 'node-llama-cpp', 'sherpa-onnx-darwin-arm64', 'sherpa-onnx-node'])
    // node-llama-cpp: what its worker loads, and the Mac's prebuilt binaries; not its command line, its build from
    // source, its type declarations, its downloader's command line nor its native add-on.
    assert.deepEqual(readdirSync(join(w.out, 'node-llama-cpp')).sort(), ['LICENSE', 'dist', 'llama', 'node_modules', 'package.json'])
    assert.deepEqual(readdirSync(join(w.out, 'node-llama-cpp/llama')), ['binariesGithubRelease.json'])
    assert.deepEqual(readdirSync(join(w.out, 'node-llama-cpp/node_modules')), ['which'])
    assert.deepEqual(readdirSync(join(w.out, 'node-llama-cpp/dist')), ['index.js'])
    assert.deepEqual(readdirSync(join(w.out, '@node-llama-cpp')), ['mac-arm64-metal'])
    assert.ok(existsSync(join(w.out, '@node-llama-cpp/mac-arm64-metal/bins/mac-arm64-metal/libggml-metal.so')))
    assert.ok(!existsSync(join(w.out, 'ipull/node_modules/commander')))
    assert.ok(existsSync(join(w.out, '@actual-app/api/dist/index.js')))
    assert.ok(existsSync(join(w.out, '@actual-app/api/dist/migrations/1.sql')))
    assert.equal(existsSync(join(w.out, '@actual-app/api/dist/browser.js')), false)
    assert.ok(!existsSync(join(w.out, '@actual-app/api/@types')))
    assert.deepEqual(readdirSync(join(w.out, 'better-sqlite3/prebuilds')), ['darwin-arm64.node'])
    assert.ok(!existsSync(join(w.out, 'better-sqlite3/deps')) && !existsSync(join(w.out, 'better-sqlite3/src')))
    assert.ok(existsSync(join(w.out, 'sherpa-onnx-darwin-arm64/libs.dylib')))
    // What the bundle inlines is not copied: only its notices are kept aside, for the license file of the app (B021).
    const kept = join(w.root, 'server/build/vendor/bundled')
    assert.deepEqual(readdirSync(kept).sort(), ['@actual-app', 'date-fns'])
    assert.ok(existsSync(join(kept, 'date-fns/package.json')) && existsSync(join(kept, 'date-fns/LICENSE.md')) && existsSync(join(kept, '@actual-app/core/package.json')))
    assert.ok(!existsSync(join(w.out, 'date-fns')))
  } finally {
    rmSync(join(w.root, '../..'), { recursive: true, force: true })
  }
})

test('vendor.mjs fails when the Actual bundle asks for a package that was not copied', () => {
  const w = workspace('require("better-sqlite3"); require("date-fns")')
  try {
    const r = w.run()
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /needs date-fns, which is not in the copy/)
  } finally {
    rmSync(join(w.root, '../..'), { recursive: true, force: true })
  }
})

test('vendor.mjs refuses a missing dictation platform package or either native library (C058)', () => {
  for (const missing of ['', 'sherpa-onnx.node', 'libonnxruntime.dylib']) {
    const w = workspace('require("better-sqlite3")')
    try {
      rmSync(join(w.root, 'node_modules/sherpa-onnx-darwin-arm64', missing), { recursive: true, force: true })
      const r = w.run()
      assert.notEqual(r.status, 0, `accepted missing ${missing || 'platform package'}`)
      assert.match(r.stderr, /sherpa-onnx-darwin-arm64\/.* is missing from the copy/)
    } finally {
      rmSync(join(w.root, '../..'), { recursive: true, force: true })
    }
  }
})

test('vendor.mjs fails when what the bundle inlines cannot have its license kept (no source map, or a package not installed)', () => {
  const noMap = workspace('require("better-sqlite3")', null)
  const gone = workspace('require("better-sqlite3")', { sources: ['../../../node_modules/hyperformula/es/a.mjs'] })
  try {
    const a = noMap.run()
    assert.notEqual(a.status, 0)
    assert.match(a.stderr, /index\.js\.map is missing/)
    const b = gone.run()
    assert.notEqual(b.status, 0)
    assert.match(b.stderr, /hyperformula is bundled inside @actual-app\/api but is not installed/)
  } finally {
    rmSync(join(noMap.root, '../..'), { recursive: true, force: true })
    rmSync(join(gone.root, '../..'), { recursive: true, force: true })
  }
})
