import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { parseYaml } from './yaml-lite.ts'

/*
 * The build and release scripts run with `set -o pipefail`. There a pipe into `grep -q` (or `head`) fails whenever
 * grep stops at the first match while the command before it is still writing: that command dies of SIGPIPE (141)
 * and the whole pipe counts as failed. release-mac.sh read a good signature as «sin runtime reforzado» and «no es
 * Developer ID» that way, every time, with a real certificate. What a tool says is read whole first.
 */

const ROOT = join(import.meta.dirname, '..', '..')

/** A tool that keeps writing after the line grep looks for, the way codesign writes its details to stderr. */
const talker = `talker() { print -r -- 'flags=0x10000(runtime)'; sleep 0.3; print -r -- 'Authority=Developer ID Application: X'; }`

test('with pipefail, a pipe into grep -q fails on a match when the tool goes on writing; read whole, it does not', () => {
  const piped = spawnSync('/bin/zsh', ['-c', `set -o pipefail; ${talker}; if talker 2>&1 | grep -q 'runtime'; then echo found; else echo missed; fi`], { encoding: 'utf8' })
  assert.equal(piped.stdout.trim(), 'missed', 'the pitfall itself: grep found it, the pipe still failed')
  const whole = spawnSync('/bin/zsh', ['-c', `set -o pipefail; ${talker}; if grep -q 'runtime' <<< "$(talker 2>&1)"; then echo found; else echo missed; fi`], { encoding: 'utf8' })
  assert.equal(whole.stdout.trim(), 'found')
})

function scripts(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'vendor' || name === '.git' || name === '.toolchain' || name === 'build' || name === 'release' || name === 'publish' || name === 'Pods') continue
    const p = join(dir, name)
    const st = statSync(p, { throwIfNoEntry: false })
    if (!st) continue
    if (st.isDirectory()) scripts(p, out)
    else if (name.endsWith('.sh')) out.push(p)
  }
  return out
}

test('no build or release script with pipefail pipes a tool into grep -q or head', () => {
  const found: string[] = []
  const checked: string[] = []
  for (const file of ['desktop', 'native', 'scripts', 'publicar', 'mobile/scripts'].filter((d) => existsSync(join(ROOT, d))).flatMap((d) => scripts(join(ROOT, d)))) {
    const text = readFileSync(file, 'utf8')
    if (!/set -[a-z]*o pipefail|set -o pipefail|pipefail/.test(text)) continue
    checked.push(relative(ROOT, file))
    text.split('\n').forEach((line, i) => {
      if (/^\s*#/.test(line)) return
      // grep -q (or -qx, -Fq…) at the end of a pipe; head at the end of a pipe that is not inside $( … ), where only
      // the text matters, not the pipe's status.
      const grepQ = /\|\s*grep\s+-[A-Za-z]*q/.test(line)
      const head = /\|\s*head\b/.test(line) && !/\$\([^()]*\|\s*head\b[^()]*\)/.test(line)
      if (grepQ || head) found.push(`${relative(ROOT, file)}:${i + 1}: ${line.trim()}`)
    })
  }
  assert.ok(checked.includes(join('desktop', 'scripts', 'release-mac.sh')) && checked.includes(join('desktop', 'scripts', 'assemble-mac.sh')), checked.join(', '))
  assert.deepEqual(found, [])
})

/*
 * Native code Faro builds must not carry the folders it was built in: a release build's debug map (stabs SO/OSO) holds
 * the checkout's absolute path, so the name of the home folder of whoever built it. locked-use/build.sh strips it
 * before signing, and assemble-mac.sh refuses an app where any Mach-O still holds the checkout or the home folder.
 */
test('locked-use/build.sh strips the debug map of what it ships, before it signs', () => {
  const sh = readFileSync(join(ROOT, 'native', 'locked-use', 'build.sh'), 'utf8')
  const strip = sh.indexOf('strip -S')
  assert.ok(strip > 0)
  for (const exe of ['FaroLockService', 'FaroLockInstaller', 'FaroGuardian', 'FaroLockValidation']) assert.ok(sh.slice(strip, sh.indexOf('\n', strip)).includes(exe), exe)
  assert.ok(strip < sh.indexOf('sign --identifier com.faro.locked-use.broker'))
})

test('no-build-paths.sh refuses an app with a Mach-O that names a build folder, and passes one without', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-build-paths-'))
  try {
    const bin = join(dir, 'Faro.app', 'Contents', 'Resources', 'bin')
    mkdirSync(bin, { recursive: true })
    copyFileSync('/usr/bin/true', join(bin, 'helper'))
    const script = join(ROOT, 'desktop', 'scripts', 'no-build-paths.sh')
    const run = () => spawnSync('/bin/bash', [script, join(dir, 'Faro.app'), '/Users/ana/faro/', '/Users/ana/'], { encoding: 'utf8' })
    assert.equal(run().status, 0)
    // The debug map of a built binary: an OSO entry with the absolute path of the object.
    appendFileSync(join(bin, 'helper'), '/Users/ana/faro/native/x/.build/out/Objects-normal/arm64/main.o\0')
    const r = run()
    assert.equal(r.status, 1)
    assert.match(r.stderr, /carries a build path \(\/Users\/ana\/faro\/\): Contents\/Resources\/bin\/helper/)
    // A text file that names it is not code: not this check's business.
    rmSync(join(bin, 'helper'))
    writeFileSync(join(bin, 'notes.txt'), '/Users/ana/faro/')
    chmodSync(join(bin, 'notes.txt'), 0o755)
    assert.equal(run().status, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/*
 * release-mac.sh and release-tool.mjs: what the operator types is checked before anything is built, and a missing key
 * never turns into a new one that pairs with nothing.
 */
const RELEASE_MAC = join(ROOT, 'desktop', 'scripts', 'release-mac.sh')
const RELEASE_TOOL = join(ROOT, 'desktop', 'scripts', 'release-tool.mjs')
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FARO_|MACCTL_|CUA_)/.test(k)))

test('release-mac.sh reads --notes-file from where it was called and refuses a missing one before building', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-notes-'))
  try {
    // Valid arguments, an invalid version: the first complaint says which check came first.
    const run = (args: string[]) => spawnSync('/bin/zsh', [RELEASE_MAC, ...args], { cwd: dir, encoding: 'utf8', env: cleanEnv() })
    const missing = run(['no-es-version', '--notes-file', 'notas.md'])
    assert.equal(missing.status, 2)
    assert.match(missing.stderr, /no puedo leer --notes-file: .*notas\.md/)
    assert.ok(missing.stderr.includes(dir) || missing.stderr.includes(`/private${dir}`), 'resolved against the caller, not desktop/')
    writeFileSync(join(dir, 'notas.md'), 'Arreglos.\n')
    const present = run(['no-es-version', '--notes-file', 'notas.md'])
    assert.doesNotMatch(present.stderr, /--notes-file/)
    assert.match(present.stderr, /versión no válida/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('release-tool key --ensure does not create a key when the build already carries a public one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-key-'))
  try {
    const file = join(dir, 'Faro-release', 'update-ed25519.pem')
    const r = spawnSync(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', RELEASE_TOOL, 'key', '--ensure'], { encoding: 'utf8', env: { ...cleanEnv(), FARO_RELEASE_KEY_FILE: file } })
    assert.equal(r.status, 1)
    assert.match(r.stderr, /ya lleva su clave pública/)
    assert.match(r.stderr, /FARO_RELEASE_KEY_FILE/)
    assert.doesNotMatch(r.stderr, /creada/)
    assert.equal(statSync(join(dir), { throwIfNoEntry: false })?.isDirectory(), true)
    assert.equal(statSync(join(dir, 'Faro-release'), { throwIfNoEntry: false }), undefined, 'nothing was written')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('release-mac.sh refuses oversized trimmed notes before any build, for files and inline text (C104)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-notes-size-'))
  try {
    const run = (args: string[]) => spawnSync('/bin/zsh', [RELEASE_MAC, 'not-a-version', ...args], { cwd: dir, encoding: 'utf8', env: cleanEnv() })
    writeFileSync(join(dir, 'notes.md'), `  ${'a'.repeat(20_001)}  \n`)
    for (const args of [['--notes-file', 'notes.md'], ['--notes', 'a'.repeat(20_001)]]) {
      const r = run(args)
      assert.equal(r.status, 2)
      assert.match(r.stderr, /20.000 caracteres/)
      assert.doesNotMatch(r.stderr, /versión no válida/)
    }
    writeFileSync(join(dir, 'notes.md'), `  ${'a'.repeat(20_000)}  \n`)
    assert.match(run(['--notes-file', 'notes.md']).stderr, /versión no válida/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('staple-ticket.sh retries an unavailable ticket, stops after eight waits, and does not retry other failures (C104)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-stapler-'))
  try {
    const count = join(dir, 'count')
    standIn(join(dir, 'xcrun'), `n=$(cat '${count}' 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > '${count}'; [[ "$1 $2 $3" == 'stapler staple test.app' ]] || exit 99; target="$SUCCEED_AT"; [[ -n "$target" ]] || target=99; failure="$FAILURE"; [[ -n "$failure" ]] || failure=65; if (( n < target )); then exit "$failure"; fi`)
    standIn(join(dir, 'sleep'), `echo wait >> '${join(dir, 'waits')}'`)
    const run = (over: Record<string, string>) => {
      rmSync(count, { force: true }); rmSync(join(dir, 'waits'), { force: true })
      return spawnSync('/bin/bash', [join(ROOT, 'desktop/scripts/staple-ticket.sh'), 'test.app'], { encoding: 'utf8', env: { ...cleanEnv(), PATH: `${dir}:/usr/bin:/bin`, ...over } })
    }
    assert.equal(run({ SUCCEED_AT: '3' }).status, 0)
    assert.equal(readFileSync(count, 'utf8').trim(), '3')
    assert.equal(readFileSync(join(dir, 'waits'), 'utf8').trim().split('\n').length, 2)
    const exhausted = run({})
    assert.equal(exhausted.status, 65)
    assert.equal(readFileSync(count, 'utf8').trim(), '9')
    assert.equal(readFileSync(join(dir, 'waits'), 'utf8').trim().split('\n').length, 8)
    assert.match(exhausted.stderr, /sin volver a enviarla/)
    assert.equal(run({ FAILURE: '73' }).status, 73)
    assert.equal(readFileSync(count, 'utf8').trim(), '1')
    assert.equal(existsSync(join(dir, 'waits')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the release zip is made without «._» entries for extended attributes, and the signature still verifies', () => {
  assert.match(readFileSync(RELEASE_MAC, 'utf8'), /ditto -c -k --keepParent --norsrc "\$APP" "\$ZIP"/)
  assert.match(readFileSync(RELEASE_MAC, 'utf8'), /ditto -c -k --keepParent --norsrc "\$APP" "\$SUBMIT"/)
  const dir = mkdtempSync(join(tmpdir(), 'faro-zip-'))
  try {
    const app = join(dir, 'T.app')
    mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true })
    mkdirSync(join(app, 'Contents', 'Resources'))
    copyFileSync('/bin/echo', join(app, 'Contents', 'MacOS', 'T'))
    writeFileSync(join(app, 'Contents', 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>T</string><key>CFBundleIdentifier</key><string>x.t</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>')
    writeFileSync(join(app, 'Contents', 'Resources', 'd.txt'), 'data')
    assert.equal(spawnSync('/usr/bin/xattr', ['-w', 'com.apple.test', '1', join(app, 'Contents', 'Resources', 'd.txt')]).status, 0)
    assert.equal(spawnSync('/usr/bin/codesign', ['--force', '--deep', '-s', '-', app]).status, 0)
    const zip = (name: string, extra: string[]) => {
      const out = join(dir, name)
      assert.equal(spawnSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', ...extra, app, out]).status, 0)
      return out
    }
    const entries = (z: string) => spawnSync('/usr/bin/unzip', ['-l', z], { encoding: 'utf8' }).stdout.split('\n').filter((l) => /\/\._|__MACOSX/.test(l)).length
    assert.ok(entries(zip('with.zip', [])) > 0, 'the pitfall itself: the default keeps AppleDouble entries')
    const clean = zip('clean.zip', ['--norsrc'])
    assert.equal(entries(clean), 0)
    const out = join(dir, 'out')
    mkdirSync(out)
    assert.equal(spawnSync('/usr/bin/ditto', ['-x', '-k', clean, out]).status, 0)
    assert.equal(spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', join(out, 'T.app')]).status, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('every home folder and tailnet name the tracked files use is one the public scan accepts, so a new fixture cannot break build-public.sh (B045)', (t) => {
  const scanPath = join(ROOT, 'publicar', 'scan-public.py')
  if (!existsSync(scanPath)) return t.skip('the public copy does not carry publicar/')
  const scan = readFileSync(scanPath, 'utf8')
  const setOf = (name: string): Set<string> => {
    const body = new RegExp(`^${name} = \\{([^}]*)\\}`, 'm').exec(scan)?.[1]
    assert.ok(body, `${name} is in scan-public.py`)
    return new Set([...body.matchAll(/b"([^"]+)"/g)].map((m) => m[1]!))
  }
  const users = setOf('USERS_OK'), tailnets = setOf('TAILNETS_OK')
  assert.ok(users.size > 5 && tailnets.size > 2)
  const listed = spawnSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
  if (listed.status !== 0) return t.skip('not a git checkout')
  const bad: string[] = []
  for (const rel of listed.stdout.split('\0').filter(Boolean)) {
    if (rel.startsWith('publicar/') || !/\.(ts|tsx|mjs|js|sh|py|md|json|swift|go|txt|yml|plist)$/.test(rel)) continue
    const p = join(ROOT, rel)
    const st = statSync(p, { throwIfNoEntry: false })
    if (!st?.isFile() || st.size > 2_000_000) continue
    const text = readFileSync(p, 'utf8')
    for (const m of text.matchAll(/\/Users\/([A-Za-z0-9._-]+)/g)) if (!users.has(m[1]!)) bad.push(`${rel}: /Users/${m[1]}`)
    for (const m of text.matchAll(/([A-Za-z0-9-]+)\.ts\.net\b/g)) if (!tailnets.has(m[1]!)) bad.push(`${rel}: ${m[1]}.ts.net`)
  }
  assert.deepEqual(bad, [])
})

test('check-all.sh runs the untranslated-text check and the agents\' browser, and the Go tests in the pinned toolchain\'s own environment (B106, B108)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-check-all-'))
  try {
    mkdirSync(join(dir, 'scripts'))
    copyFileSync(join(ROOT, 'scripts', 'check-all.sh'), join(dir, 'scripts', 'check-all.sh'))
    copyFileSync(join(ROOT, 'scripts', 'check-native-integrations.sh'), join(dir, 'scripts', 'check-native-integrations.sh'))
    mkdirSync(join(dir, 'native', 'tsnet'), { recursive: true })
    mkdirSync(join(dir, '.toolchain', 'go', 'bin'), { recursive: true })
    const log = join(dir, 'log.txt')
    // The toolchain's own env.sh, as native/tsnet/build.sh writes it, and a go that only says what it was given.
    writeFileSync(join(dir, '.toolchain', 'env.sh'), 'export PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/go/bin:$PATH"\nexport GOMODCACHE=/pinned/modcache\nexport GOTOOLCHAIN=local\n')
    writeFileSync(join(dir, '.toolchain', 'go', 'bin', 'go'), `#!/bin/bash\necho "go $* GOPROXY=$GOPROXY CGO=$CGO_ENABLED MODCACHE=$GOMODCACHE TOOLCHAIN=$GOTOOLCHAIN FLAGS=$GOFLAGS" >> '${log}'\n`)
    chmodSync(join(dir, '.toolchain', 'go', 'bin', 'go'), 0o755)
    // A PATH with no swift and no other go: only these tools exist.
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'npm'), `#!/bin/bash\necho "npm $*" >> '${log}'\n`)
    chmodSync(join(bin, 'npm'), 0o755)
    for (const tool of ['bash', 'env', 'dirname']) {
      const found = spawnSync('/usr/bin/which', [tool], { encoding: 'utf8' }).stdout.trim()
      if (found) spawnSync('/bin/ln', ['-s', found, join(bin, tool)])
    }
    const r = spawnSync('/bin/bash', [join(dir, 'scripts', 'check-all.sh')], { encoding: 'utf8', env: { PATH: bin, HOME: dir } })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const ran = readFileSync(log, 'utf8').split('\n')
    assert.ok(ran.includes('npm run i18n:check'), 'check-all runs the untranslated-text check CONTRIBUTING promises')
    assert.ok(ran.includes('npm run test:browser -w desktop'), 'and the agents\' browser')
    const go = ran.find((l) => l.startsWith('go '))
    assert.ok(go, 'the Go tests ran with the pinned toolchain')
    assert.match(go!, /GOPROXY=off CGO=0 MODCACHE=\/pinned\/modcache TOOLCHAIN=local FLAGS=.*-mod=readonly/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('every npm script check-all.sh runs for the three apps is a step of the CI workflow too (B071)', (t) => {
  const workflow = join(ROOT, '.github', 'workflows', 'ci.yml')
  if (!existsSync(workflow)) return t.skip('no CI workflow here')
  // The commands of the steps themselves: a mention in a comment does not run anything.
  const ci = Object.values<any>((parseYaml(readFileSync(workflow, 'utf8')) as any).jobs).flatMap((job) => job.steps.flatMap((step: any) => (typeof step.run === 'string' ? step.run.split('\n').map((l: string) => l.trim()) : []))).join('\n')
  const mine = readFileSync(join(ROOT, 'scripts', 'check-all.sh'), 'utf8')
  const commands = [...mine.matchAll(/^\s*run "[^"]+" (npm (?:run [\w:-]+|test)(?: -w \w+)?)\s*$/gm)].map((m) => m[1]!)
  assert.ok(commands.length >= 8, commands.join(' | '))
  // The agents' browser too: it opens hidden Electron windows, which the macOS runner can (the `browser` job; ci-workflow.test.ts).
  assert.deepEqual(commands.filter((c) => !ci.includes(c)), [])
})

/*
 * What the release gate starts and links (B018, B100, B102): the built app is launched once before it is published, and
 * the Node inside it is the line Faro is built with and links nothing but macOS.
 */
const CHECK_RUNS = join(ROOT, 'desktop', 'scripts', 'check-app-runs.sh')
const CHECK_DYLIBS = join(ROOT, 'desktop', 'scripts', 'check-dylibs.sh')
const CHECK_NODE = join(ROOT, 'desktop', 'scripts', 'check-node-runtime.sh')

function standIn(path: string, body: string) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `#!/bin/bash\n${body}\n`)
  chmodSync(path, 0o755)
}

test('check-app-runs.sh starts the app\'s own check, its Node and macctl, and fails when any of them dies or says no (C058)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-app-runs-'))
  try {
    const app = join(dir, 'Faro.app', 'Contents')
    const good = (faro = 'echo \'{"ok":true,"mismatches":[]}\'') => {
      standIn(join(app, 'MacOS', 'Faro'), faro)
      standIn(join(app, 'Resources', 'node', 'bin', 'node'), 'echo 26.0.0')
      standIn(join(app, 'Resources', 'bin', 'macctl'), 'echo faro-macctl 1')
    }
    const run = () => spawnSync('/bin/bash', [CHECK_RUNS, join(dir, 'Faro.app')], { encoding: 'utf8' })
    good()
    const ok = run()
    assert.equal(ok.status, 0, ok.stderr)
    // A process killed at launch (a missing entitlement under the hardened runtime), or a self-check that says no.
    good('kill -9 $$')
    const killed = run()
    assert.equal(killed.status, 1)
    assert.match(killed.stderr, /--faro-self-check no termina bien/)
    good('echo \'{"ok":false,"mismatches":["app.asar"]}\'; exit 1')
    assert.equal(run().status, 1)
    // Exit 0 without the verdict is no verdict.
    good('echo hola')
    assert.match(run().stderr, /--faro-self-check/)
    good()
    standIn(join(app, 'Resources', 'node', 'bin', 'node'), 'kill -9 $$')
    assert.match(run().stderr, /el Node de la app no arranca/)
    good()
    standIn(join(app, 'Resources', 'node', 'bin', 'node'), 'if [[ "$*" == *sherpa-onnx-node* ]]; then exit 1; fi; echo 26.0.0')
    assert.match(run().stderr, /el dictado de la app no carga sherpa-onnx-node/)
    // Search by meaning on the Mac: node-llama-cpp loads and starts its prebuilt llama.cpp from the bundled server.
    good()
    standIn(join(app, 'Resources', 'node', 'bin', 'node'), 'if [[ "$*" == *node-llama-cpp* ]]; then exit 1; fi; echo 26.0.0')
    const llama = run()
    assert.equal(llama.status, 1)
    assert.match(llama.stderr, /la búsqueda por significado de la app no carga node-llama-cpp/)
    good()
    standIn(join(app, 'Resources', 'node', 'bin', 'node'), 'for a in "$@"; do [[ "$a" == */embed-worker.mjs && "$a" != /* ]] && exit 1; done; if [[ "$*" == *node-llama-cpp* && "$*" != *"build: \'never\'"* ]]; then exit 2; fi; echo 26.0.0')
    assert.equal(spawnSync('/bin/bash', [CHECK_RUNS, 'Faro.app'], { cwd: dir, encoding: 'utf8' }).status, 0, 'an absolute path, and never a build')
    // release-mac.sh passes publish/<version>/Faro.app: the dictation check hands Node an absolute path all the same.
    good()
    standIn(join(app, 'Resources', 'node', 'bin', 'node'), 'for a in "$@"; do [[ "$a" == */sensevoice-worker.cjs && "$a" != /* ]] && exit 1; done; echo 26.0.0')
    const relative = spawnSync('/bin/bash', [CHECK_RUNS, 'Faro.app'], { cwd: dir, encoding: 'utf8' })
    assert.equal(relative.status, 0, relative.stderr)
    good()
    standIn(join(app, 'Resources', 'bin', 'macctl'), 'exit 3')
    assert.match(run().stderr, /macctl --version/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('check-dylibs.sh refuses code that links a library from outside macOS and the app, and passes the rest', (t) => {
  const cc = spawnSync('/usr/bin/which', ['cc'], { encoding: 'utf8' }).stdout.trim()
  if (!cc) return t.skip('no C compiler')
  const dir = mkdtempSync(join(tmpdir(), 'faro-dylibs-'))
  try {
    writeFileSync(join(dir, 'lib.c'), 'int foo(void) { return 1; }\n')
    writeFileSync(join(dir, 'main.c'), 'int foo(void);\nint main(void) { return foo(); }\n')
    const build = (...args: string[]) => {
      const r = spawnSync(cc, args, { encoding: 'utf8' })
      assert.equal(r.status, 0, r.stderr)
    }
    // A program on its own, one that links its neighbour through @rpath, and one that links a Homebrew-style path.
    const bin = join(dir, 'Faro.app', 'Contents', 'Resources', 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(dir, 'plain.c'), 'int main(void) { return 0; }\n')
    build(join(dir, 'plain.c'), '-o', join(bin, 'plain'))
    const check = (target: string) => spawnSync('/bin/bash', [CHECK_DYLIBS, target], { encoding: 'utf8' })
    assert.equal(check(join(dir, 'Faro.app')).status, 0)
    build('-dynamiclib', join(dir, 'lib.c'), '-install_name', '@rpath/libfoo.dylib', '-o', join(bin, 'libfoo.dylib'))
    build(join(dir, 'main.c'), '-L' + bin, '-lfoo', '-Wl,-rpath,@loader_path', '-o', join(bin, 'inapp'))
    assert.equal(check(join(dir, 'Faro.app')).status, 0, 'a library of the app itself is fine')
    const brew = join(dir, 'brew')
    mkdirSync(brew)
    build('-dynamiclib', join(dir, 'lib.c'), '-install_name', '/opt/homebrew/opt/foo/lib/libfoo.dylib', '-o', join(brew, 'libfoo.dylib'))
    build(join(dir, 'main.c'), '-L' + brew, '-lfoo', '-o', join(bin, 'brewed'))
    const r = check(join(dir, 'Faro.app'))
    assert.equal(r.status, 1)
    assert.match(r.stderr, /\/opt\/homebrew\/opt\/foo\/lib\/libfoo\.dylib\): Contents\/Resources\/bin\/brewed/)
    assert.equal(check(join(bin, 'plain')).status, 0)
    // A bundle loaded as a .so (llama.cpp's backends), not executable: looked at too.
    rmSync(join(bin, 'brewed'))
    const backends = join(dir, 'Faro.app', 'Contents', 'Resources', 'server', 'node_modules', 'backends')
    mkdirSync(backends, { recursive: true })
    build('-bundle', join(dir, 'main.c'), '-L' + brew, '-lfoo', '-o', join(backends, 'libggml-x.so'))
    chmodSync(join(backends, 'libggml-x.so'), 0o644)
    const so = check(join(dir, 'Faro.app'))
    assert.equal(so.status, 1)
    assert.match(so.stderr, /libfoo\.dylib\): Contents\/Resources\/server\/node_modules\/backends\/libggml-x\.so/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const CHECK_MODES = join(ROOT, 'desktop', 'scripts', 'check-modes.sh')

/*
 * Build 12 was assembled from a shell with umask 077: every file in Faro.app was 0600 or 0700. The protected-access
 * installer copies its components with the modes they bring, so the broker went to /Library as root:wheel 0700, and
 * macctl (her user) could no longer verify its signature (macOS reads the file for that): every step on her unlocked
 * Mac was refused as «locked». What the app ships is readable by everyone and writable only by its owner.
 */
test('check-modes.sh refuses an app with something only its owner can read, or others can write, and passes a normal one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-modes-'))
  try {
    const app = join(dir, 'Faro.app')
    const lockedUse = join(app, 'Contents', 'Resources', 'LockedUse')
    const guardian = join(lockedUse, 'Faro Guardian.app')
    const broker = join(lockedUse, 'FaroLockService')
    const plist = join(guardian, 'Contents', 'Info.plist')
    mkdirSync(join(guardian, 'Contents', 'MacOS'), { recursive: true })
    standIn(broker, 'exit 0')
    standIn(join(guardian, 'Contents', 'MacOS', 'FaroGuardian'), 'exit 0')
    writeFileSync(plist, '<plist/>')
    chmodSync(plist, 0o644)
    const run = () => spawnSync('/bin/bash', [CHECK_MODES, app], { encoding: 'utf8' })
    const ok = run()
    assert.equal(ok.status, 0, ok.stderr)
    for (const [path, mode, normal] of [
      [broker, 0o700, 0o755],
      [guardian, 0o700, 0o755],
      [plist, 0o600, 0o644],
      [plist, 0o664, 0o644],
      [broker, 0o757, 0o755],
      [broker, 0o4755, 0o755],
    ] as const) {
      chmodSync(path, mode)
      const r = run()
      assert.equal(r.status, 1, `${relative(dir, path)} ${mode.toString(8)}`)
      assert.ok(r.stderr.includes(relative(app, path)), r.stderr)
      chmodSync(path, normal)
    }
    assert.equal(run().status, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the app is assembled under umask 022, its modes set before it is signed, and both the build and the release check them', () => {
  const assemble = readFileSync(join(ROOT, 'desktop', 'scripts', 'assemble-mac.sh'), 'utf8')
  const release = readFileSync(join(ROOT, 'desktop', 'scripts', 'release-mac.sh'), 'utf8')
  const lockedUse = readFileSync(join(ROOT, 'native', 'locked-use', 'build.sh'), 'utf8')
  assert.match(assemble, /^umask 022$/m)
  assert.match(release, /^umask 022$/m)
  assert.match(lockedUse, /^umask 022$/m)
  const normalize = assemble.indexOf('chmod -R u+rwX,go+rX,go-w "$APP"')
  assert.ok(normalize > 0 && normalize < assemble.indexOf('\nsign_inside\n'), 'modes are set before anything is signed')
  assert.ok(assemble.indexOf('check-modes.sh" "$APP"') > assemble.indexOf('sign "$APP" "$ENT/app.plist"'))
  assert.ok(release.includes('check-modes.sh "$APP"'))
})

test('check-node-runtime.sh refuses a Node of another major than .nvmrc, and says which', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-node-runtime-'))
  try {
    const major = process.versions.node.split('.')[0]!
    writeFileSync(join(dir, 'other'), `${Number(major) + 1}\n`)
    const r = spawnSync('/bin/bash', [CHECK_NODE, process.execPath, join(dir, 'other')], { encoding: 'utf8' })
    assert.equal(r.status, 1)
    assert.match(r.stderr, new RegExp(`es el ${process.versions.node} y Faro se construye y se prueba con el ${Number(major) + 1}`))
    // A version it cannot read is a mistake of the repository, not a pass.
    writeFileSync(join(dir, 'odd'), 'lts/*\n')
    assert.equal(spawnSync('/bin/bash', [CHECK_NODE, process.execPath, join(dir, 'odd')], { encoding: 'utf8' }).status, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('check-node-runtime.sh accepts a universal Node and copies only its arm64 slice (C073, C146)', (t) => {
  const cc = spawnSync('/usr/bin/which', ['cc'], { encoding: 'utf8' }).stdout.trim()
  if (!cc) return t.skip('no C compiler')
  const dir = mkdtempSync(join(tmpdir(), 'faro-node-universal-'))
  try {
    writeFileSync(join(dir, 'node.c'), '#include <stdio.h>\nint main(void) { puts("26.0.0"); return 0; }\n')
    writeFileSync(join(dir, '.nvmrc'), '26\n')
    const source = join(dir, 'node')
    const built = spawnSync(cc, ['-arch', 'arm64', '-arch', 'x86_64', join(dir, 'node.c'), '-o', source], { encoding: 'utf8' })
    assert.equal(built.status, 0, built.stderr)
    const copy = join(dir, 'copy')
    const run = (input: string, output: string) => spawnSync('/bin/bash', [CHECK_NODE, input, join(dir, '.nvmrc'), output], { encoding: 'utf8' })
    const universal = run(source, copy)
    assert.equal(universal.status, 0, universal.stderr)
    assert.equal(spawnSync('lipo', ['-archs', copy], { encoding: 'utf8' }).stdout.trim(), 'arm64')
    assert.equal(spawnSync('/bin/bash', [CHECK_DYLIBS, copy], { encoding: 'utf8' }).status, 0)
    const thin = run(copy, join(dir, 'thin-copy'))
    assert.equal(thin.status, 0, thin.stderr)
    assert.equal(spawnSync('lipo', ['-archs', join(dir, 'thin-copy')], { encoding: 'utf8' }).stdout.trim(), 'arm64')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the release and the build call the launch and library checks (B018, B100, B102)', () => {
  const assemble = readFileSync(join(ROOT, 'desktop', 'scripts', 'assemble-mac.sh'), 'utf8')
  const release = readFileSync(join(ROOT, 'desktop', 'scripts', 'release-mac.sh'), 'utf8')
  for (const [name, text, needle] of [
    ['assemble', assemble, 'NODE_BINARY="$NODE_HOME/bin/node"'],
    ['assemble', assemble, 'NODE_BINARY="$FARO_MAC_NODE_RUNTIME/node"'],
    ['assemble', assemble, '"$NODE_BINARY" "$ROOT/server/deploy/node-runtime/verify.mjs" arm64 "$FARO_MAC_NODE_RUNTIME" darwin'],
    ['assemble', assemble, 'fi\nbash "$ROOT/desktop/scripts/check-node-runtime.sh" "$NODE_BINARY" "$ROOT/.nvmrc" "$RES/node/bin/node" || exit 1'],
    ['assemble', assemble, 'check-dylibs.sh" "$APP"'],
    ['assemble', assemble, 'check-app-runs.sh" "$APP"'],
    ['release', release, 'check-app-runs.sh "$APP"'],
    ['assemble', assemble, '--copied "$ROOT/server/build/vendor/bundled"'],
    ['vendor', readFileSync(join(ROOT, 'server', 'scripts', 'vendor.mjs'), 'utf8'), 'keepBundledLicenses({'],
    ['assemble', assemble, 'if "$ROOT/native/cua/prepare.sh" && [[ -x "$ROOT/native/cua/bin/cua-driver" ]]; then'],
    ['assemble', assemble, '"$ROOT/native/cua/THIRD_PARTY-cua-driver.txt" "$RES/bin/"'],
    ['assemble', assemble, 'cp "$ROOT/native/cua/CUA-CRYPTO-NOTICE" "$RES/bin/"'],
    ['ci', readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8'), '--copied server/build/vendor/bundled'],
  ] as const) assert.ok(text.includes(needle), `${name} calls ${needle}`)
})

test('Cua notices are collected from pinned checksummed archives and regenerate without the network (C057)', () => {
  const r = spawnSync('python3', [join(ROOT, 'native/cua/test_licenses.py')], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
})

/*
 * «Is this tree the public commit?» is one script (scripts/public-tree-check.sh) that the Mac release and the iPhone
 * production build both run (B086), so the two never disagree about what the public copy is.
 */
const TREE_CHECK = join(ROOT, 'scripts', 'public-tree-check.sh')

test('public-tree-check.sh: the public commit is HEAD without what exclude.txt leaves out; any other tree, or no commit, is told', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-public-tree-'))
  const git = (cwd: string, ...a: string[]) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' })
  const check = (...args: string[]) => {
    const r = spawnSync('/bin/bash', [TREE_CHECK, ...args], { encoding: 'utf8', env: cleanEnv() })
    return { status: r.status, out: Object.fromEntries(r.stdout.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])) as Record<string, string> }
  }
  try {
    const repo = join(dir, 'privado')
    const pub = join(dir, 'publico')
    mkdirSync(join(repo, 'publicar'), { recursive: true })
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'publicar', 'exclude.txt'), '# what the copy leaves out\npublicar/\nsrc/interno.txt\n')
    writeFileSync(join(repo, 'src', 'a.txt'), 'a\n')
    writeFileSync(join(repo, 'src', 'interno.txt'), 'only here\n')
    git(dir, 'init', '-q', repo)
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'one')
    // What build-public.sh commits for HEAD.
    mkdirSync(join(pub, 'src'), { recursive: true })
    writeFileSync(join(pub, 'src', 'a.txt'), 'a\n')
    git(dir, 'init', '-q', pub)
    git(pub, 'add', '-A')
    git(pub, 'commit', '-qm', 'public one')
    const first = git(pub, 'rev-parse', 'HEAD').stdout.trim()

    const same = check(repo, pub)
    assert.equal(same.status, 0, JSON.stringify(same.out))
    assert.deepEqual([same.out.status, same.out.sha], ['ok', first])

    // Code that is not in the public copy yet: another tree.
    writeFileSync(join(repo, 'src', 'a.txt'), 'changed\n')
    git(repo, 'commit', '-qam', 'two')
    const differs = check(repo, pub)
    assert.equal(differs.status, 1)
    assert.deepEqual([differs.out.status, differs.out.sha], ['differs', first])
    assert.match(differs.out.message, /no es este código/)
    // A later public commit that carries it is the same tree again; an older one named by hand is not.
    writeFileSync(join(pub, 'src', 'a.txt'), 'changed\n')
    git(pub, 'commit', '-qam', 'public two')
    assert.equal(check(repo, pub).status, 0)
    assert.equal(check(repo, pub, first).status, 1)
    assert.equal(check(pub, pub).status, 0, 'a clone of the public tree can produce its release')
    assert.equal(check(pub, pub, first).status, 1, 'every tracked byte must match the public target')
    git(repo, 'mv', 'publicar/exclude.txt', 'publicar/notes')
    git(repo, 'commit', '-qm', 'incomplete private packaging configuration')
    assert.equal(check(repo, repo).status, 1, 'a private publication directory needs its exclusion list')

    // No public copy, or a commit that is not in it: nothing to compare with.
    const none = check(repo, join(dir, 'no-hay'))
    assert.deepEqual([none.status, none.out.status, none.out.sha], [1, 'missing', ''])
    assert.equal(check(repo, pub, 'deadbeef').out.status, 'missing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the Mac release and the iPhone production build make that check with the one script, not each their own', () => {
  const mac = readFileSync(RELEASE_MAC, 'utf8')
  const ios = readFileSync(join(ROOT, 'mobile', 'scripts', 'build-ios-push.sh'), 'utf8')
  for (const [name, text] of [['release-mac.sh', mac], ['build-ios-push.sh', ios]] as const) {
    assert.ok(text.includes('scripts/public-tree-check.sh'), `${name} runs the shared check`)
    assert.ok(!text.includes('write-tree'), `${name} does not build the public tree by itself`)
  }
  // In the iPhone build it comes before anything is built or installed, and only for --production.
  assert.ok(ios.indexOf('bash "$ROOT/scripts/public-tree-check.sh"') < ios.indexOf('(cd "$ROOT" && npm run build -w ui)'))
})
