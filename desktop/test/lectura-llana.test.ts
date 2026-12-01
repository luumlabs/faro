import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/*
 * Faro's own files in the data folder are read as plain files only. Something boxed that may write there (the
 * terminal in «Automático») can put a pipe where one of them goes; a plain read of a pipe blocks the main process
 * for good, before it has a window, a server or a tailnet node (audit 3, B060). Each read runs in a child with a time
 * limit, so a regression ends in red and does not hang the suite.
 */

const root = mkdtempSync(join(tmpdir(), 'faro-pipes-'))
after(() => rmSync(root, { recursive: true, force: true }))
const here = fileURLToPath(new URL('.', import.meta.url))

/** Plants a pipe at `name` in a fresh data folder, runs `body` (ES module code that gets `dir`) in a child, and returns what it printed. */
function withPipeAt(name: string, body: string): string {
  const dir = mkdtempSync(join(root, 'data-'))
  assert.equal(spawnSync('/usr/bin/mkfifo', [join(dir, name)]).status, 0)
  const code = `
    import { registerHooks } from 'node:module'
    registerHooks({ resolve(s, c, next) { try { return next(s, c) } catch (e) { if (s.startsWith('.') && !/\\.[cm]?[jt]s$/.test(s)) return next(s + '.ts', c); throw e } } })
    const dir = ${JSON.stringify(dir)}
    ${body}
  `
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: here, encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' })
  assert.equal(r.error, undefined, `a pipe at ${name} blocked the read (${r.error?.message})`)
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim()
}

test('a pipe where the stay-running marker goes reads as no marker', () => {
  const out = withPipeAt('stay-running', `const { readStayRunning } = await import('../src/stay-running.ts'); console.log(String(readStayRunning(dir)))`)
  assert.equal(out, 'undefined')
})

test('a pipe where the shown-notices or the notifications file goes reads as absent: the notices start fresh', () => {
  for (const name of ['notices-shown.json', 'notifications.json']) {
    const out = withPipeAt(
      name,
      `const { MacNotices } = await import('../src/notifications.ts')
       const m = new MacNotices({ electron: { Notification: { isSupported: () => false }, powerMonitor: { on() {}, getSystemIdleTime: () => 0 } }, dial: async () => { throw new Error('no') }, call: async () => ({}), ready: () => false, token: () => '', window: () => undefined, pageReady: () => false, reveal() {}, command() {}, proof: () => '', dataDir: dir, log() {} })
       console.log('constructed')`,
    )
    assert.equal(out, 'constructed', name)
  }
})

test('the main process reads no file of the data folder with a plain readFileSync', () => {
  // main.ts, server.ts and updater.ts import Electron and cannot be loaded here: what they read from the data folder
  // goes through readPlainFile (language.json, window.json, appearance.json, server.pid, the server's log tail and
  // the updater's journal), and nothing reads a path with readFileSync but the ones named here.
  const allowed: Record<string, number> = {
    'main.ts': 1, // the app's own manifest, inside the bundle (selfcheck)
    'updater.ts': 1, // package.json inside the asar
    'secret-vault.ts': 2, // secrets.enc, which the box cannot touch (seatbelt.ts, faroClosed), and the vault's own temporary copy
  }
  const src = join(here, '..', 'src')
  for (const file of readdirSync(src).filter((f) => /\.m?ts$/.test(f))) {
    const n = (readFileSync(join(src, file), 'utf8').match(/\breadFileSync\(/g) ?? []).length
    // safe-write.ts holds readPlainFile itself; the others must not read a path that way unless listed.
    if (file === 'safe-write.ts') continue
    assert.ok(n <= (allowed[file] ?? 0), `${file} has ${n} readFileSync call(s); the data folder's files are read with readPlainFile (safe-write.ts)`)
  }
})

test('the main process writes no file of the data folder with a plain writeFileSync', () => {
  // A plain write follows a link put where the file goes (to faro.db, secrets.enc) and waits forever on a pipe: the
  // main process writes its files with writeFileReplacing or appendFileNoFollow (safe-write.ts) only.
  const src = join(here, '..', 'src')
  for (const file of readdirSync(src).filter((f) => /\.m?ts$/.test(f) && f !== 'safe-write.ts')) {
    const n = (readFileSync(join(src, file), 'utf8').match(/\b(writeFileSync|appendFileSync)\(/g) ?? []).length
    assert.equal(n, 0, `${file} has ${n} plain write(s); the data folder's files are written with writeFileReplacing (safe-write.ts)`)
  }
})
