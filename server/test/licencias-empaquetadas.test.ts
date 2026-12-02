import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The license file a built Faro carries (scripts/licenses.mjs) for the packages copied whole into the app
 * (server/scripts/vendor.mjs): each one's own license files, those of the packages nested inside it, and the texts kept
 * in server/licenses for one that ships none, or whose own file only names what its binaries compile in (`append`, as
 * for llama.cpp's). A package left without any text stops a version to publish (--strict).
 */

const LICENSES = join(import.meta.dirname, '..', '..', 'scripts', 'licenses.mjs')
const KEPT = join(import.meta.dirname, '..', 'licenses')

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-licenses-'))
  const pkg = (path: string, name: string, version: string, license: string, files: Record<string, string> = {}) => {
    const d = join(dir, 'node_modules', path)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'package.json'), JSON.stringify({ name, version, license }))
    for (const [f, text] of Object.entries(files)) writeFileSync(join(d, f), text)
  }
  const run = (texts: object, ...extra: string[]) => {
    writeFileSync(join(dir, 'packages.json'), JSON.stringify(texts))
    writeFileSync(join(dir, 'kept.txt'), 'The full text, kept in the repository.')
    writeFileSync(join(dir, 'compiled-in.txt'), 'What the binaries compile in, each with its text.')
    const out = join(dir, 'THIRD_PARTY_LICENSES.md')
    const r = spawnSync(process.execPath, [LICENSES, ...extra, '--out', out, '--texts', join(dir, 'packages.json'), '--copied', join(dir, 'node_modules')], { encoding: 'utf8' })
    return { ...r, text: existsSync(out) ? readFileSync(out, 'utf8') : '' }
  }
  return { dir, pkg, run, done: () => rmSync(dir, { recursive: true, force: true }) }
}

/** The section of the license file about one package: from its heading to the next. */
const section = (text: string, heading: string) => {
  const at = text.indexOf(`## ${heading}`)
  assert.ok(at >= 0, heading)
  const next = text.indexOf('\n## ', at + 3)
  return text.slice(at, next < 0 ? undefined : next)
}

test('each package copied whole carries its own text, those nested inside it theirs, and the kept texts where needed', () => {
  const w = workspace()
  try {
    w.pkg('dictation-node', 'dictation-node', '2.0.1', 'Apache-2.0')
    w.pkg('@prebuilt/mac-metal', '@prebuilt/mac-metal', '3.22.3', 'MIT', { LICENSE: 'MIT License\n\nCopyright (c) the prebuilt authors' })
    w.pkg('worker', 'worker', '1.0.0', 'MIT', { 'LICENSE.md': 'MIT License\n\nCopyright (c) worker authors' })
    mkdirSync(join(w.dir, 'node_modules/worker/node_modules'), { recursive: true })
    w.pkg('worker/node_modules/which', 'which', '5.0.0', 'ISC', { LICENSE: 'The ISC License\n\nCopyright (c) Isaac Z. Schlueter' })
    const r = w.run(
      {
        'dictation-node': { files: ['kept.txt'], source: 'its repository' },
        '@prebuilt/mac-metal': { files: ['compiled-in.txt'], source: 'its release', append: true },
        // Kept texts are only for packages without one, or with `append`: this one's own file is enough.
        worker: { files: ['kept.txt'], source: 'unused' },
      },
      '--strict',
    )
    assert.equal(r.status, 0, r.stderr)
    assert.match(section(r.text, 'dictation-node 2.0.1 (Apache-2.0)'), /kept\.txt, from its repository:[\s\S]*The full text, kept in the repository\./)
    const metal = section(r.text, '@prebuilt/mac-metal 3.22.3 (MIT)')
    assert.ok(metal.indexOf('Copyright (c) the prebuilt authors') < metal.indexOf('What the binaries compile in'), 'its own text first, then what it compiles in')
    const worker = section(r.text, 'worker 1.0.0 (MIT)')
    assert.ok(worker.includes('Copyright (c) worker authors') && !worker.includes('kept in the repository'))
    assert.ok(section(r.text, 'which 5.0.0 (ISC)').includes('Isaac Z. Schlueter'), 'a package nested inside another is listed too')
  } finally {
    w.done()
  }
})

test('a package with no text at all stops a version to publish, and is named; a development build only says so', () => {
  const w = workspace()
  try {
    w.pkg('silent', 'silent', '1.2.3', 'MIT')
    const strict = w.run({}, '--strict')
    assert.notEqual(strict.status, 0)
    assert.match(strict.stderr, /no license text for silent@1\.2\.3/)
    const dev = w.run({})
    assert.equal(dev.status, 0, dev.stderr)
    assert.match(dev.stderr, /silent@1\.2\.3/)
    assert.match(section(dev.text, 'silent 1.2.3 (MIT)'), /No license text found in the package\./)
  } finally {
    w.done()
  }
})

test('every text server/licenses/packages.json names is in the repository, with where it came from', () => {
  const texts = JSON.parse(readFileSync(join(KEPT, 'packages.json'), 'utf8')) as Record<string, { files: string[]; source: string; append?: boolean }>
  assert.ok(Object.keys(texts).length > 0)
  for (const [name, t] of Object.entries(texts)) {
    assert.ok(t.files.length > 0 && t.source.length > 0, name)
    for (const f of t.files) assert.ok(readFileSync(join(KEPT, f), 'utf8').trim().length > 0, `${name}: ${f}`)
  }
})
