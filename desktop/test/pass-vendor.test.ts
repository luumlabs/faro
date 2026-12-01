import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error: standalone JavaScript maintenance script has no declaration file
import { treeHash } from '../scripts/pass-tree.mjs'

/*
 * The Proton Pass extension that is signed into the app is the audited tree (audit 2, A204): vendor-pass.mjs checks
 * the unpacked folder against a pinned hash at every build, not only the marker file it wrote when it unpacked it.
 */

function folder() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-pass-tree-'))
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'manifest.json'), '{}')
  writeFileSync(join(dir, 'background.js'), 'a')
  writeFileSync(join(dir, 'assets/icon.svg'), '<svg/>')
  return dir
}

test('the tree hash follows every file and path, and not Faro’s own marker and license', () => {
  const dir = folder()
  try {
    const first = treeHash(dir)
    writeFileSync(join(dir, 'faro-source.json'), '{"sha256":"x"}')
    writeFileSync(join(dir, 'LICENSE'), 'GPL')
    assert.equal(treeHash(dir), first)
    writeFileSync(join(dir, 'assets/icon.svg'), '<svg onload=x/>')
    assert.notEqual(treeHash(dir), first)
    writeFileSync(join(dir, 'assets/icon.svg'), '<svg/>')
    assert.equal(treeHash(dir), first)
    writeFileSync(join(dir, 'assets/extra.js'), '')
    assert.notEqual(treeHash(dir), first)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a changed vendor folder is not accepted because its marker file says so', () => {
  const script = readFileSync(new URL('../scripts/vendor-pass.mjs', import.meta.url), 'utf8')
  assert.match(script, /treeHash\(output\) === treeSha256/)
  assert.match(script, /treeHash\(unpack\) !== treeSha256/)
  // The pinned hash is the audited package's: checked against the package kept for the release when it is here.
  const pinned = script.match(/const treeSha256 = '([0-9a-f]{64})'/)?.[1]
  assert.ok(pinned)
  const crx = new URL('../../publicar/release-assets/proton-pass-1.43.0.crx', import.meta.url).pathname
  if (!existsSync(crx)) return
  const data = readFileSync(crx)
  const work = mkdtempSync(join(tmpdir(), 'faro-pass-crx-'))
  try {
    writeFileSync(join(work, 'p.zip'), data.subarray(12 + data.readUInt32LE(8)))
    assert.equal(spawnSync('/usr/bin/unzip', ['-q', join(work, 'p.zip'), '-d', join(work, 'u')]).status, 0)
    assert.equal(treeHash(join(work, 'u')), pinned)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})
