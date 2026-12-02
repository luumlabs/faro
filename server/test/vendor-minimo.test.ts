import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * server/scripts/vendor.mjs copies into the Mac app only what the server loads outside its bundle: sherpa-onnx with its
 * Mac libraries, and node-llama-cpp with its prebuilt Metal binaries; not what only their command lines and builds from
 * source use, not other systems' binaries, tests, docs, source maps or type declarations. It works under a folder named
 * docs, and it fails when something the server needs is not installed or did not reach the copy. The Linux server loads
 * nothing outside its bundle, so there is nothing to call it with.
 */

function workspace() {
  // Under a folder named «docs»: the checkout's path never decides what is copied.
  const root = join(mkdtempSync(join(tmpdir(), 'faro-vendor-')), 'docs', 'faro')
  mkdirSync(join(root, 'server/scripts'), { recursive: true })
  cpSync(new URL('../scripts/vendor.mjs', import.meta.url), join(root, 'server/scripts/vendor.mjs'))
  const pkg = (name: string, files: Record<string, string>, extra: object = {}) => {
    const dir = join(root, 'node_modules', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...extra }))
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(join(dir, f, '..'), { recursive: true })
      writeFileSync(join(dir, f), text)
    }
  }
  // sherpa-onnx as npm installs it on a Mac: its code (with tests, docs, a source map and type declarations beside it) and
  // the one platform package of the optional ones that is installed.
  pkg(
    'sherpa-onnx-node',
    { 'sherpa-onnx.js': '', 'sherpa-onnx.js.map': '{}', 'types/index.d.ts': '', 'test/a.js': '', 'docs/guide.md': '', '.github/ci.yml': '', 'lib/docs.js': '' },
    { optionalDependencies: { 'sherpa-onnx-darwin-arm64': '1', 'sherpa-onnx-win-x64': '1' } },
  )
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
  const run = (...args: string[]) => spawnSync(process.execPath, [join(root, 'server/scripts/vendor.mjs'), ...args], { encoding: 'utf8' })
  return { root, run, out: join(root, 'server/build/vendor/node_modules'), done: () => rmSync(join(root, '../..'), { recursive: true, force: true }) }
}

test('vendor.mjs copies only what the server loads, even under a folder named docs', () => {
  const w = workspace()
  try {
    const r = w.run()
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(readdirSync(w.out).sort(), ['@node-llama-cpp', 'ipull', 'node-llama-cpp', 'sherpa-onnx-darwin-arm64', 'sherpa-onnx-node'])
    // node-llama-cpp: what its worker loads, and the Mac's prebuilt binaries; not its command line, its build from
    // source, its type declarations, its downloader's command line nor its native add-on.
    assert.deepEqual(readdirSync(join(w.out, 'node-llama-cpp')).sort(), ['LICENSE', 'dist', 'llama', 'node_modules', 'package.json'])
    assert.deepEqual(readdirSync(join(w.out, 'node-llama-cpp/llama')), ['binariesGithubRelease.json'])
    assert.deepEqual(readdirSync(join(w.out, 'node-llama-cpp/node_modules')), ['which'])
    assert.deepEqual(readdirSync(join(w.out, 'node-llama-cpp/dist')), ['index.js'])
    assert.deepEqual(readdirSync(join(w.out, '@node-llama-cpp')), ['mac-arm64-metal'])
    assert.ok(existsSync(join(w.out, '@node-llama-cpp/mac-arm64-metal/bins/mac-arm64-metal/libggml-metal.so')))
    assert.ok(!existsSync(join(w.out, 'ipull/node_modules/commander')))
    // sherpa-onnx: its code and the Mac's libraries; no tests, docs, CI, source map or type declarations, judged inside
    // the package (a file of its own called docs.js stays).
    for (const f of ['sherpa-onnx.js', 'lib/docs.js']) assert.ok(existsSync(join(w.out, 'sherpa-onnx-node', f)), f)
    for (const f of ['sherpa-onnx.js.map', 'types/index.d.ts', 'test/a.js', 'docs/guide.md', '.github/ci.yml']) assert.equal(existsSync(join(w.out, 'sherpa-onnx-node', f)), false, f)
    assert.ok(existsSync(join(w.out, 'sherpa-onnx-darwin-arm64/libs.dylib')))
    assert.equal(existsSync(join(w.root, 'server/build/vendor/bundled')), false, 'nothing is kept aside any more')
  } finally {
    w.done()
  }
})

test('vendor.mjs fails when a package the server needs is not installed (an optional one of another system is skipped)', () => {
  const w = workspace()
  try {
    rmSync(join(w.root, 'node_modules/ipull'), { recursive: true, force: true })
    const r = w.run()
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /vendor: ipull, which node-llama-cpp needs, is not installed/)
    assert.doesNotMatch(r.stderr, /sherpa-onnx-win-x64|linux-x64/)
  } finally {
    w.done()
  }
})

test('vendor.mjs refuses a missing dictation platform package or either native library (C058)', () => {
  for (const missing of ['', 'sherpa-onnx.node', 'libonnxruntime.dylib']) {
    const w = workspace()
    try {
      rmSync(join(w.root, 'node_modules/sherpa-onnx-darwin-arm64', missing), { recursive: true, force: true })
      const r = w.run()
      assert.notEqual(r.status, 0, `accepted missing ${missing || 'platform package'}`)
      assert.match(r.stderr, /sherpa-onnx-darwin-arm64\/.* is missing from the copy/)
    } finally {
      w.done()
    }
  }
})

test('vendor.mjs takes no arguments: the Linux build no longer calls it, and an old call fails instead of copying the Mac’s', () => {
  const w = workspace()
  try {
    const r = w.run('--headless-linux')
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /takes no arguments/)
    assert.equal(existsSync(w.out), false)
  } finally {
    w.done()
  }
})
