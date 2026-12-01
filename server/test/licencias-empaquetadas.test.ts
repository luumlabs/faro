import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bundledPackages, keepBundledLicenses } from '../scripts/bundled-licenses.mjs'

/*
 * What a bundle holds inside itself (B021): @actual-app/api's dist/index.js inlines other packages, HyperFormula (GPL-3.0)
 * among them. Their license texts travel with the app: the source map names them, vendor.mjs keeps each one's license
 * files, and scripts/licenses.mjs writes them into THIRD_PARTY_LICENSES.md.
 */

const LICENSES = join(import.meta.dirname, '..', '..', 'scripts', 'licenses.mjs')
const GPL = join(import.meta.dirname, '..', '..', 'desktop', 'licenses', 'GPL-3.0.txt')

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-bundled-'))
  const pkg = (name: string, version: string, license: string, files: Record<string, string> = {}) => {
    const d = join(dir, 'node_modules', name)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'package.json'), JSON.stringify({ name, version, license }))
    for (const [f, text] of Object.entries(files)) writeFileSync(join(d, f), text)
  }
  return { dir, pkg, find: (name: string) => (existsSync(join(dir, 'node_modules', name, 'package.json')) ? join(dir, 'node_modules', name) : null) }
}

const MAP = {
  sources: [
    '../../../node_modules/hyperformula/es/parser/ColumnAddress.mjs',
    '../../../node_modules/hyperformula/es/Config.mjs',
    '../../../node_modules/@bufbuild/protobuf/dist/esm/reflect/names.js',
    '../../../node_modules/.pnpm/date-fns@4.4.0/node_modules/date-fns/constants.js',
    '../../loot-core/src/shared/retry.ts',
    '../../crdt/src/index.ts',
    '../index.ts',
  ],
}

test('the packages inlined in a bundle are the ones its source map names, with Actual\'s own core and crdt, and not the bundle itself', () => {
  assert.deepEqual(bundledPackages(MAP, '@actual-app/api'), ['@actual-app/core', '@actual-app/crdt', '@bufbuild/protobuf', 'date-fns', 'hyperformula'])
})

test('the license file of the app carries the packages inlined in a bundle, HyperFormula\'s GPL-3.0 text among them', () => {
  const { dir, pkg, find } = workspace()
  try {
    pkg('hyperformula', '3.5.0', 'GPL-3.0-only', { 'LICENSE.txt': 'See the GPLv3 for the terms.' })
    pkg('@bufbuild/protobuf', '2.16.0', '(Apache-2.0 AND BSD-3-Clause)')
    pkg('date-fns', '4.4.0', 'MIT', { 'LICENSE.md': 'MIT License\n\nCopyright (c) date-fns authors' })
    pkg('@actual-app/core', '26.11.0', 'ISC')
    pkg('@actual-app/crdt', '3.1.4', 'MIT')
    const map = join(dir, 'index.js.map')
    writeFileSync(map, JSON.stringify(MAP))
    const kept = join(dir, 'bundled')
    assert.equal(keepBundledLicenses({ mapFile: map, find, outDir: kept }).length, 5)
    copyFileSync(GPL, join(dir, 'gpl.txt'))
    const texts = join(dir, 'packages.json')
    writeFileSync(texts, JSON.stringify({
      hyperformula: { files: ['gpl.txt'], source: 'gpl-3.0', append: true },
      '@bufbuild/protobuf': { files: ['gpl.txt'], source: 'x' },
      '@actual-app/core': { files: ['gpl.txt'], source: 'x' },
      '@actual-app/crdt': { files: ['gpl.txt'], source: 'x' },
    }))
    const out = join(dir, 'THIRD_PARTY_LICENSES.md')
    const r = spawnSync(process.execPath, [LICENSES, '--strict', '--out', out, '--texts', texts, '--copied', kept], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    const text = readFileSync(out, 'utf8')
    for (const name of ['hyperformula 3.5.0 (GPL-3.0-only)', 'date-fns 4.4.0 (MIT)', '@bufbuild/protobuf 2.16.0', '@actual-app/core 26.11.0 (ISC)']) assert.ok(text.includes(`## ${name}`), name)
    assert.ok(/GNU GENERAL PUBLIC LICENSE/.test(text.slice(text.indexOf('## hyperformula'))), 'the GPL-3.0 text follows HyperFormula')
    assert.ok(text.includes('Copyright (c) date-fns authors'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a package the map names that is not installed stops the build, and so does a missing map', () => {
  const { dir, find } = workspace()
  try {
    const map = join(dir, 'index.js.map')
    writeFileSync(map, JSON.stringify(MAP))
    assert.throws(() => keepBundledLicenses({ mapFile: map, find, outDir: join(dir, 'bundled') }), /is bundled inside @actual-app\/api but is not installed/)
    assert.throws(() => keepBundledLicenses({ mapFile: join(dir, 'none.map'), find, outDir: join(dir, 'bundled') }), /is missing/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the real @actual-app/api bundle: every package its map names is installed, and the license files are kept for each', (t) => {
  const api = join(import.meta.dirname, '..', '..', 'node_modules', '@actual-app', 'api')
  if (!existsSync(join(api, 'dist', 'index.js.map'))) return t.skip('Actual is not installed')
  const dir = mkdtempSync(join(tmpdir(), 'faro-bundled-real-'))
  try {
    const nodeModules = join(import.meta.dirname, '..', '..', 'node_modules')
    const names = keepBundledLicenses({ mapFile: join(api, 'dist', 'index.js.map'), find: (n) => (existsSync(join(nodeModules, n, 'package.json')) ? join(nodeModules, n) : null), outDir: dir })
    assert.ok(names.includes('hyperformula') && names.includes('date-fns') && names.includes('chevrotain'), names.join(','))
    for (const n of names) assert.ok(existsSync(join(dir, n, 'package.json')), n)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
