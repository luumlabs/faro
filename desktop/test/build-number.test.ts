import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isNewer } from '../src/update-core.ts'

/*
 * The build number (CFBundleVersion) of every Mac and iPhone build is the UTC minute it is made in, YYMMDDHHMM
 * (scripts/build-number.sh). Three different Mac builds once carried «0.2.0 (4)»: the number was the one committed in
 * desktop/package.json and nothing raised it between builds, so the updater (which takes an equal number for the same app)
 * and support could not tell them apart. Now each binary has its own, a later one a higher one.
 */

const ROOT = join(import.meta.dirname, '..', '..')
const BUILD_NUMBER = join(ROOT, 'scripts', 'build-number.sh')
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FARO_|MACCTL_|CUA_|TZ$)/.test(k))) as Record<string, string>

/** YYMMDDHHMM of an instant, in UTC. */
const minute = (d: Date) =>
  `${String(d.getUTCFullYear() % 100).padStart(2, '0')}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}`

test('build-number.sh prints the UTC minute, whatever the time zone', () => {
  for (const TZ of ['UTC', 'Pacific/Kiritimati', 'Pacific/Honolulu', 'America/Lima']) {
    const before = minute(new Date())
    const r = spawnSync('/bin/bash', [BUILD_NUMBER], { encoding: 'utf8', env: { ...cleanEnv(), TZ } })
    const after = minute(new Date())
    assert.equal(r.status, 0, r.stderr)
    const printed = r.stdout.trim()
    assert.match(printed, /^[0-9]{10}$/)
    // The minute may turn between the clock reads: the number is the one before or the one after, never another.
    assert.ok(printed === before || printed === after, `${TZ}: ${printed} is not the UTC minute (${before}, ${after})`)
  }
})

test('the number rises with time and is above every number the project has carried', () => {
  const n = Number(spawnSync('/bin/bash', [BUILD_NUMBER], { encoding: 'utf8', env: cleanEnv() }).stdout.trim())
  assert.ok(Number.isSafeInteger(n) && n > 4, 'the committed numbers were 3 and 4: installed copies must see this one as newer')
  // YYMMDDHHMM sorts as the instants do (so a later build is a higher number): same century, fixed width, big end first.
  const instants = [Date.UTC(2026, 10, 23, 9, 30), Date.UTC(2026, 10, 23, 9, 31), Date.UTC(2026, 10, 23, 10, 0), Date.UTC(2026, 11, 1, 0, 0), Date.UTC(2027, 0, 1, 0, 0)]
  const numbers = instants.map((t) => Number(minute(new Date(t))))
  assert.deepEqual([...numbers].sort((a, b) => a - b), numbers)
  assert.equal(minute(new Date(instants[0]!)), '2611230930')
})

test('the updater takes a build of a later minute for newer, and the copies installed with a hand-set number for older', () => {
  const build = Number(minute(new Date(Date.UTC(2026, 10, 23, 9, 30))))
  // What it compares is (version, build): the three binaries that were all «0.2.0 (4)» could not tell which was newer.
  assert.equal(isNewer({ version: '0.2.0', build }, { version: '0.2.0', build: 4 }), true)
  assert.equal(isNewer({ version: '0.2.0', build: build + 1 }, { version: '0.2.0', build }), true)
  assert.equal(isNewer({ version: '0.2.0', build }, { version: '0.2.0', build: build + 1 }), false, 'a build made earlier is never offered over a later one')
  assert.equal(isNewer({ version: '0.2.0', build: 4 }, { version: '0.2.0', build: 4 }), false, 'the old rule: equal numbers were the same app')
  // The version still comes first: a new version is newer whatever minute its build was made in.
  assert.equal(isNewer({ version: '0.3.0', build: 4 }, { version: '0.2.0', build }), true)
})

/** A tree with the real assemble-mac.sh, and stand-ins for what it calls before it starts building. */
function assembleTree(buildNumberOutput: string) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-build-number-'))
  mkdirSync(join(dir, 'desktop', 'scripts'), { recursive: true })
  mkdirSync(join(dir, 'scripts'))
  mkdirSync(join(dir, 'bin'))
  copyFileSync(join(ROOT, 'desktop', 'scripts', 'assemble-mac.sh'), join(dir, 'desktop', 'scripts', 'assemble-mac.sh'))
  writeFileSync(join(dir, 'desktop', 'scripts', 'signing-identity.sh'), '#!/bin/sh\necho -\n')
  writeFileSync(join(dir, 'desktop', 'package.json'), JSON.stringify({ name: 'faro-desktop', version: '0.2.0' }))
  writeFileSync(join(dir, 'scripts', 'build-number.sh'), `#!/bin/sh\necho ${buildNumberOutput}\n`)
  // The first thing assemble-mac.sh builds is `npm run build`: it stops there, and says it got that far.
  writeFileSync(join(dir, 'bin', 'npm'), '#!/bin/sh\necho "npm $*" >> "$CALLS"\nexit 99\n')
  for (const f of ['desktop/scripts/signing-identity.sh', 'scripts/build-number.sh', 'bin/npm']) chmodSync(join(dir, f), 0o755)
  const run = (env: Record<string, string> = {}) => {
    const calls = join(dir, 'calls.txt')
    writeFileSync(calls, '')
    const r = spawnSync('/bin/zsh', [join(dir, 'desktop', 'scripts', 'assemble-mac.sh')], { cwd: dir, encoding: 'utf8', env: { ...cleanEnv(), PATH: `${join(dir, 'bin')}:${process.env.PATH}`, CALLS: calls, ...env } })
    return { status: r.status, err: r.stderr, reachedBuild: readFileSync(calls, 'utf8').includes('npm run build') }
  }
  return { dir, run }
}

test('assemble-mac.sh takes the build number from scripts/build-number.sh, checks it, and lets FARO_BUILD override it', () => {
  // What the helper says is the number: a good one goes on to build; one that is not digits stops the build.
  const good = assembleTree('2611230930')
  try {
    const ok = good.run()
    assert.equal(ok.status, 99, ok.err)
    assert.ok(ok.reachedBuild, 'a valid number goes on to the build')
    const forced = good.run({ FARO_BUILD: '12abc' })
    assert.equal(forced.status, 2)
    assert.match(forced.err, /número de build no válido: 12abc/, 'FARO_BUILD wins over the helper')
    assert.equal(forced.reachedBuild, false)
  } finally {
    rmSync(good.dir, { recursive: true, force: true })
  }
  const bad = assembleTree('not-a-number')
  try {
    const r = bad.run()
    assert.equal(r.status, 2)
    assert.match(r.err, /número de build no válido: not-a-number/, 'the number comes from the helper, whatever package.json says')
    assert.equal(r.reachedBuild, false)
    // And an explicit one sidesteps the helper altogether.
    const given = bad.run({ FARO_BUILD: '7' })
    assert.equal(given.status, 99, given.err)
  } finally {
    rmSync(bad.dir, { recursive: true, force: true })
  }
})

test('neither script reads a build number from desktop/package.json any more, and the package does not carry one', () => {
  const assemble = readFileSync(join(ROOT, 'desktop', 'scripts', 'assemble-mac.sh'), 'utf8')
  const release = readFileSync(join(ROOT, 'desktop', 'scripts', 'release-mac.sh'), 'utf8')
  for (const [name, text] of [['assemble-mac.sh', assemble], ['release-mac.sh', release]] as const) {
    assert.doesNotMatch(text, /faro\?\.build/, `${name} does not read faro.build`)
    assert.match(text, /scripts\/build-number\.sh/, `${name} asks scripts/build-number.sh`)
  }
  assert.equal(JSON.parse(readFileSync(join(ROOT, 'desktop', 'package.json'), 'utf8')).faro.build, undefined)
  // The iPhone and iPad build takes the same number.
  assert.match(readFileSync(join(ROOT, 'mobile', 'scripts', 'build-ios-push.sh'), 'utf8'), /scripts\/build-number\.sh/)
})

test('release-mac.sh --bump commits only the version; the version it already has leaves nothing to commit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-bump-'))
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' })
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  try {
    mkdirSync(join(dir, 'desktop', 'scripts'), { recursive: true })
    mkdirSync(join(dir, 'publicar'))
    copyFileSync(join(ROOT, 'desktop', 'scripts', 'release-mac.sh'), join(dir, 'desktop', 'scripts', 'release-mac.sh'))
    writeFileSync(join(dir, 'publicar', 'exclude.txt'), 'publicar/\n')
    const pkg = { name: 'faro-desktop', version: '0.2.0', faro: { updates: { repos: ['example/faro'], repo: 'example/faro', publicKey: 'KEY' } } }
    writeFileSync(join(dir, 'desktop', 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Marta')
    git('config', 'user.email', 'marta@example.com')
    git('add', '-A')
    git('commit', '-q', '-m', 'inicio')
    const bump = (version: string) => spawnSync('/bin/zsh', [join(dir, 'desktop', 'scripts', 'release-mac.sh'), version, '--bump'], { cwd: dir, encoding: 'utf8', env: cleanEnv() })

    const first = bump('0.3.0')
    assert.equal(first.status, 0, first.stderr)
    const written = JSON.parse(readFileSync(join(dir, 'desktop', 'package.json'), 'utf8'))
    assert.equal(written.version, '0.3.0')
    assert.equal(written.faro.build, undefined, 'no build number is written to the source')
    assert.deepEqual(written.faro.updates, pkg.faro.updates)
    assert.equal(git('log', '-1', '--format=%s'), 'Faro 0.3.0: la versión que se publica')
    assert.equal(git('show', '--name-only', '--format=', 'HEAD'), 'desktop/package.json')

    const again = bump('0.3.0')
    assert.equal(again.status, 0, again.stderr)
    assert.match(again.stdout, /ya es la 0\.3\.0: no hay nada que subir/)
    assert.equal(git('rev-list', '--count', 'HEAD'), '2', 'no commit for a version that is already there')

    writeFileSync(join(dir, 'stray.txt'), 'x\n')
    const dirty = bump('0.4.0')
    assert.equal(dirty.status, 1)
    assert.match(dirty.stderr, /Hay cambios sin commit/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
