import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * publicar/build-public.sh makes the public copy: the first build is one orphan commit; every later one is a child of
 * the public commit already pushed (and of what was merged on GitHub since), so that it can be pushed without a force
 * push (B040). Run here on a miniature private repository, with a scan that always passes (scan-public.py has its own
 * rules and reads this Mac) and the Pass package given by FARO_PASS_CRX (nothing is downloaded or pushed).
 */

const ROOT = join(import.meta.dirname, '..', '..')
const PUBLICAR = join(ROOT, 'publicar')

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' })
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}

/** The smallest MP4 build-public.sh can read: a `ftyp` and a `moov` with its `mvhd` (version 0), `seconds` long. */
function mp4(seconds: number): Buffer {
  const box = (kind: string, body: Buffer) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(8 + body.length, 0)
    head.write(kind, 4, 'latin1')
    return Buffer.concat([head, body])
  }
  // version and flags, creation, modification, then the timescale (1000 a second) and the duration
  const mvhd = Buffer.alloc(100)
  mvhd.writeUInt32BE(1000, 12)
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16)
  return Buffer.concat([box('ftyp', Buffer.from('isom\0\0\0\0', 'latin1')), box('moov', box('mvhd', mvhd))])
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-publicar-'))
  const priv = join(dir, 'privado')
  const put = (rel: string, text: string | Buffer) => {
    mkdirSync(join(priv, rel, '..'), { recursive: true })
    writeFileSync(join(priv, rel), text)
  }
  mkdirSync(priv)
  git(priv, 'init', '-q', '-b', 'main')
  mkdirSync(join(priv, 'publicar'))
  for (const f of ['build-public.sh', 'exclude.txt', 'release-notes.md']) copyFileSync(join(PUBLICAR, f), join(priv, 'publicar', f))
  return { dir, priv, put }
}

// The READMEs' Sponsors paragraph, as the profile is: 5, 25 or 100 US$, monthly or once (a line break may fall anywhere).
const SPONSOR_EN = 'Sponsor on [GitHub Sponsors](https://github.com/sponsors/luumlabs), monthly or just\nonce: US$5, US$25 or US$100.'
const SPONSOR_ES = 'Patrocina en [GitHub Sponsors](https://github.com/sponsors/luumlabs), cada mes o una sola\nvez: US$5, US$25 o US$100.'

function populate(f: ReturnType<typeof fixture>, version: string) {
  const crx = Buffer.from('fixture proton pass package')
  const sha = createHash('sha256').update(crx).digest('hex')
  const base = 'https://github.com/luumlabs/faro/releases/download/v0.1.0'
  f.put('publicar/exclude.txt', 'publicar/\n.github/media/film/\n')
  f.put('publicar/scan-public.py', 'import sys\nsys.exit(0)\n')
  // The markers are built, never written out: this file is in the public tree, where build-public.sh refuses any left.
  const mark = (name: string) => `${'@'.repeat(2)}${name}${'@'.repeat(2)}`
  f.put('publicar/release-notes.md', `Faro ${mark('VERSION')} on ${mark('REPO')}, Pass ${mark('PASS_VERSION')} (${mark('PASS_SHA')})\n`)
  f.put('publicar/opcional/FUNDING.yml', 'github: luumlabs\n')
  f.put('.github/media/film/faro-short-film-en.mp4', mp4(87))
  f.put('.github/media/film/faro-corto-es.mp4', mp4(87))
  f.put('server/src/services/mcp.ts', "const a = { client_uri: 'https://github.com/luumlabs/faro', }\n")
  f.put('server/src/providers/catalog.ts', "const h = { 'HTTP-Referer': 'https://github.com/luumlabs/faro' }\n")
  // The real script, as the public tree carries it: only the pinned hash is the fixture package's.
  f.put('desktop/scripts/vendor-pass.mjs', readFileSync(join(ROOT, 'desktop', 'scripts', 'vendor-pass.mjs'), 'utf8').replace(/^const sha256 = '[0-9a-f]{64}'/m, `const sha256 = '${sha}'`))
  f.put('desktop/licenses/GPL-3.0.txt', 'GNU GENERAL PUBLIC LICENSE\n')
  f.put('desktop/package.json', JSON.stringify({ name: 'faro-desktop', version }))
  f.put('README.md', `[film](${base}/faro-short-film-en.mp4)\n[corto](${base}/faro-corto-es.mp4)\n\n${SPONSOR_EN}\n`)
  f.put('README.es.md', `[film](${base}/faro-short-film-en.mp4)\n[corto](${base}/faro-corto-es.mp4)\n\n${SPONSOR_ES}\n`)
  f.put('app.txt', `app ${version}\n`)
  writeFileSync(join(f.dir, 'proton-pass.crx'), crx)
  git(f.priv, 'add', '-A')
  git(f.priv, 'commit', '-q', '-m', `privado ${version}`)
}

function build(f: ReturnType<typeof fixture>, extra: Record<string, string> = {}) {
  const env = { ...process.env, FARO_PUBLIC_DIR: join(f.dir, 'publico'), FARO_PASS_CRX: join(f.dir, 'proton-pass.crx'), TMPDIR: f.dir, ...extra }
  return spawnSync('/bin/bash', [join(f.priv, 'publicar', 'build-public.sh')], { cwd: f.priv, env, encoding: 'utf8' })
}

test('the first build is one commit; after a push, the next is a child of it and pushes without force; merged work is kept and an unchanged tree is refused (B040)', (t) => {
  if (!existsSync(join(PUBLICAR, 'build-public.sh'))) return t.skip('the public copy does not carry publicar/')
  const f = fixture()
  try {
    populate(f, '0.1.0')
    const publico = join(f.dir, 'publico')
    const first = build(f)
    assert.equal(first.status, 0, first.stdout + first.stderr)
    // The pinned Pass is read from the script as it is written (its addresses may be overridden by a variable).
    assert.match(first.stdout, /proton-pass-1\.43\.0\.crx \(de FARO_PASS_CRX; SHA-256 comprobado\)/)
    assert.equal(git(publico, 'rev-list', '--count', 'main'), '1')
    assert.equal(git(publico, 'log', '-1', '--format=%s'), 'Faro: primera versión pública (early access)')
    const firstSha = git(publico, 'rev-parse', 'HEAD')
    assert.ok(!existsSync(join(publico, 'publicar')) && !existsSync(join(publico, '.github', 'media', 'film')))

    // Pushed: a bare repository stands in for GitHub.
    const github = join(f.dir, 'github.git')
    git(f.dir, 'init', '-q', '--bare', '-b', 'main', github)
    git(publico, 'remote', 'add', 'origin', github)
    git(publico, 'push', '-q', '-u', 'origin', 'main')

    // Someone merges a pull request on GitHub.
    const other = join(f.dir, 'otra')
    git(f.dir, 'clone', '-q', github, other)
    writeFileSync(join(other, 'CONTRIBUTORS.txt'), 'una persona\n')
    git(other, 'add', '-A')
    git(other, 'commit', '-q', '-m', 'Add contributors (#1)')
    git(other, 'push', '-q', 'origin', 'main')
    const merged = git(other, 'rev-parse', 'HEAD')
    // The release of the first version tags it on GitHub; the fetch brings the tag, which is GitHub's, not a change.
    git(other, 'tag', 'v0.1.0', firstSha)
    git(other, 'push', '-q', 'origin', 'v0.1.0')
    git(publico, 'fetch', '-q', '--tags', 'origin')
    assert.equal(git(publico, 'rev-parse', 'v0.1.0^{commit}'), firstSha)
    // An annotated tag made here by hand on the pushed commit: not a change that blocks the build, and never lost.
    git(publico, 'tag', '-a', 'nota', '-m', 'hecha a mano', firstSha)

    // A new version in the private repository: the build hangs from the merged tip.
    writeFileSync(join(f.priv, 'app.txt'), 'app 0.2.0\n')
    writeFileSync(join(f.priv, 'desktop', 'package.json'), JSON.stringify({ name: 'faro-desktop', version: '0.2.0' }))
    git(f.priv, 'commit', '-q', '-am', 'privado 0.2.0')
    const second = build(f)
    assert.equal(second.status, 0, second.stdout + second.stderr)
    assert.equal(git(publico, 'log', '-1', '--format=%s'), 'Faro 0.2.0')
    assert.equal(git(publico, 'rev-parse', 'HEAD^'), merged)
    assert.equal(git(publico, 'rev-parse', 'HEAD^^'), firstSha)
    assert.equal(git(publico, 'rev-list', '--count', 'main'), '3')
    assert.equal(git(publico, 'show', 'HEAD:app.txt'), 'app 0.2.0')
    // The release tag GitHub has is still there, and so is the one made by hand, with its message.
    assert.equal(git(publico, 'rev-parse', 'v0.1.0^{commit}'), firstSha)
    assert.equal(git(publico, 'cat-file', '-t', 'refs/tags/nota'), 'tag')
    assert.equal(git(publico, 'tag', '-l', '--format=%(contents:subject)', 'nota'), 'hecha a mano')
    // The tree is the private repository's: the merged file is not in it, but it stays in the history (and the
    // checklist says so, with no warning about a commit that was already pushed).
    assert.match(second.stdout, /un commit más, sobre/)
    assert.match(second.stdout, /push origin main/)
    assert.doesNotMatch(second.stdout, /AVISO: .* un commit anterior que ya se subió/)
    // A plain push, no force.
    git(publico, 'push', '-q', 'origin', 'main')
    assert.equal(git(github, 'rev-parse', 'main'), git(publico, 'rev-parse', 'HEAD'))

    // Nothing changed since: no empty release.
    const again = build(f)
    assert.notEqual(again.status, 0)
    assert.match(again.stderr, /nada cambió desde el commit público/)
    assert.equal(git(publico, 'rev-parse', 'HEAD'), git(github, 'rev-parse', 'main'), 'the public folder is as it was')

    // A build that was not pushed is replaced by the next one, not stacked on it.
    writeFileSync(join(f.priv, 'app.txt'), 'app 0.2.1\n')
    git(f.priv, 'commit', '-q', '-am', 'privado 0.2.1')
    assert.equal(build(f).status, 0)
    const unpushed = git(publico, 'rev-parse', 'HEAD')
    writeFileSync(join(f.priv, 'app.txt'), 'app 0.2.2\n')
    git(f.priv, 'commit', '-q', '-am', 'privado 0.2.2')
    const third = build(f)
    assert.equal(third.status, 0, third.stdout + third.stderr)
    assert.equal(git(publico, 'rev-list', '--count', 'main'), '4')
    assert.equal(git(publico, 'rev-parse', 'HEAD^'), git(github, 'rev-parse', 'main'))
    assert.notEqual(git(publico, 'rev-parse', 'HEAD'), unpushed)
    assert.equal(git(publico, 'fsck', '--unreachable', '--no-reflogs', '--no-progress'), '', 'nothing of the replaced build is left')
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test('GitHub Sponsors is on by default: both READMEs must link to it and .github/FUNDING.yml goes in; with FARO_SPONSORS=0 nothing may link to it', (t) => {
  if (!existsSync(join(PUBLICAR, 'build-public.sh'))) return t.skip('the public copy does not carry publicar/')
  const f = fixture()
  try {
    populate(f, '0.1.0')
    const publico = join(f.dir, 'publico')
    // Off, while the READMEs link to it: no copy.
    const off = build(f, { FARO_SPONSORS: '0' })
    assert.notEqual(off.status, 0)
    assert.match(off.stderr, /FARO_SPONSORS=0 pero enlazan al GitHub Sponsors de luumlabs: .*README\.md/)
    assert.ok(!existsSync(publico), 'nothing is built')
    // A README that lost the link: no copy either.
    const es = readFileSync(join(f.priv, 'README.es.md'), 'utf8')
    f.put('README.es.md', es.replace(SPONSOR_ES, 'Gracias.'))
    git(f.priv, 'commit', '-q', '-am', 'sin enlace')
    const lost = build(f)
    assert.notEqual(lost.status, 0)
    assert.match(lost.stderr, /README\.es\.md no lleva «https:\/\/github\.com\/sponsors\/luumlabs»/)
    assert.ok(!existsSync(publico), 'nothing is built')
    // A paragraph that offers only the monthly way, or not the amounts: no copy.
    f.put('README.es.md', es.replace('cada mes o una sola\nvez', 'cada mes'))
    git(f.priv, 'commit', '-q', '-am', 'solo cada mes')
    const monthly = build(f)
    assert.notEqual(monthly.status, 0)
    assert.match(monthly.stderr, /README\.es\.md: el párrafo que enlaza a GitHub Sponsors no dice «una sola vez»/)
    f.put('README.es.md', es.replace(' o US$100', ''))
    git(f.priv, 'commit', '-q', '-am', 'sin 100')
    const amounts = build(f)
    assert.notEqual(amounts.status, 0)
    assert.match(amounts.stderr, /no dice «US\$100»/)
    assert.ok(!existsSync(publico), 'nothing is built')
    // The default: FUNDING.yml is in the public commit, named as the owner.
    f.put('README.es.md', es)
    git(f.priv, 'commit', '-q', '-am', 'con enlace')
    const on = build(f)
    assert.equal(on.status, 0, on.stdout + on.stderr)
    assert.match(on.stdout, /GitHub Sponsors: sí/)
    assert.equal(git(publico, 'show', 'HEAD:.github/FUNDING.yml'), 'github: luumlabs')
    assert.match(on.stdout, /hasSponsorshipsEnabled:true/)
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test('a public folder with commits of its own on top of what was pushed is still refused', (t) => {
  if (!existsSync(join(PUBLICAR, 'build-public.sh'))) return t.skip('the public copy does not carry publicar/')
  const f = fixture()
  try {
    populate(f, '0.1.0')
    const publico = join(f.dir, 'publico')
    assert.equal(build(f).status, 0)
    const github = join(f.dir, 'github.git')
    git(f.dir, 'init', '-q', '--bare', '-b', 'main', github)
    git(publico, 'remote', 'add', 'origin', github)
    git(publico, 'push', '-q', '-u', 'origin', 'main')
    // A tag made here on a commit that is not on GitHub is a change of its own too.
    git(publico, 'tag', 'prueba')
    for (const n of ['uno', 'dos']) {
      writeFileSync(join(publico, `${n}.txt`), n)
      git(publico, 'add', '-A')
      git(publico, 'commit', '-q', '-m', n)
    }
    writeFileSync(join(f.priv, 'app.txt'), 'app 0.1.1\n')
    git(f.priv, 'commit', '-q', '-am', 'privado 0.1.1')
    const r = build(f)
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /cambios propios/)
    // Only the commits on top count: the tag is on the pushed commit, which GitHub has.
    assert.doesNotMatch(r.stderr, /refs\/tags\/prueba/)
    git(publico, 'tag', '-f', 'prueba', 'HEAD')
    const tagged = build(f)
    assert.match(tagged.stderr, /refs\/tags\/prueba/)
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test('the films that go to the release are as long and as heavy as the READMEs and the release notes say', (t) => {
  if (!existsSync(join(PUBLICAR, 'build-public.sh'))) return t.skip('the public copy does not carry publicar/')
  const f = fixture()
  try {
    populate(f, '0.1.0')
    const base = 'https://github.com/luumlabs/faro/releases/download/v0.1.0'
    const said = (s: number) => `Full film (${s} s): [film](${base}/faro-short-film-en.mp4) · [corto](${base}/faro-corto-es.mp4) (MP4, about 0 MB)\n\n${SPONSOR_EN}\n`
    // A film left from an earlier, shorter cut, under the READMEs' «(87 s)»: no copy.
    f.put('README.md', said(87))
    f.put('.github/media/film/faro-corto-es.mp4', mp4(70))
    git(f.priv, 'commit', '-q', '-am', 'corto viejo')
    const old = build(f)
    assert.notEqual(old.status, 0)
    assert.match(old.stderr, /faro-corto-es\.mp4 dura 70\.0 s y README\.md dice 87 s/)
    assert.doesNotMatch(old.stderr, /faro-short-film-en\.mp4 dura/)
    assert.ok(!existsSync(join(f.dir, 'publico')), 'nothing is built')
    // The film of now: it goes.
    f.put('.github/media/film/faro-corto-es.mp4', mp4(86.84))
    git(f.priv, 'commit', '-q', '-am', 'corto nuevo')
    const now = build(f)
    assert.equal(now.status, 0, now.stdout + now.stderr)
    assert.match(now.stdout, /faro-corto-es\.mp4: 86\.8 s/)
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test('no file of the tree that is published carries a release-notes marker (a name between two @ on each side): build-public.sh refuses the copy if one is left', (t) => {
  const marker = `${'@'.repeat(2)}[A-Z_]+${'@'.repeat(2)}`
  const listed = spawnSync('git', ['grep', '-lIE', marker], { cwd: ROOT, encoding: 'utf8' })
  if (listed.status === 128) return t.skip('not a git checkout')
  // What exclude.txt leaves out of the copy (publicar/ itself among it) may carry them.
  const excluded = existsSync(join(PUBLICAR, 'exclude.txt'))
    ? readFileSync(join(PUBLICAR, 'exclude.txt'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    : []
  const out = listed.stdout.split('\n').filter(Boolean).filter((f) => !excluded.some((e) => (e.endsWith('/') ? f.startsWith(e) : f === e)))
  assert.deepEqual(out, [])
})

test('the scan of the public copy passes the coding agent’s model ids, the cua notice and the memory test, with this Mac’s own history and identities', (t) => {
  // It learns what is personal from the private repository's history and this Mac's signing identities: only here.
  if (!existsSync(join(ROOT, '.git')) || spawnSync('git', ['-C', ROOT, 'cat-file', '-e', '5b9c7cd35f57f376f0dfe5e392aea7c5199e1cdc^{commit}']).status !== 0) return t.skip('only in the private repository')
  const tree = mkdtempSync(join(tmpdir(), 'faro-escaneo-'))
  t.after(() => rmSync(tree, { recursive: true, force: true }))
  for (const rel of ['server/src/providers/prices.json', 'shared/model-policy.ts', 'server/src/tools/computer.ts', 'desktop/src/agent-browser.ts', 'native/cua/THIRD_PARTY-cua-driver.txt', 'server/test/memory-authentication.test.ts']) {
    mkdirSync(join(tree, rel, '..'), { recursive: true })
    copyFileSync(join(ROOT, rel), join(tree, rel))
  }
  // A file named after the coding agent, as the tests are.
  mkdirSync(join(tree, 'server', 'test'), { recursive: true })
  writeFileSync(join(tree, 'server', 'test', 'navegador-codex.test.ts'), "const model = 'gpt-5.1-codex'\n")
  const r = spawnSync('python3', ['-I', join(PUBLICAR, 'scan-public.py'), tree, ROOT], { encoding: 'utf8' })
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
  assert.match(r.stdout, /scan: clean/)
})
