import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HELPER_TAG } from '../src/update-spawn.ts'
import { QuitIntent, REFUSED_FILE, STAY_RUNNING_FILE, clearStayRunning, inodeOf, isRefused, isStayRunning, markRefused, markStayRunning, readStayRunning, refusedPath, startupChoice, stayRunningPath } from '../src/stay-running.ts'

/*
 * The «stay-running» marker (src/stay-running.ts): the app writes it on every normal start and removes it on a
 * deliberate quit, so the LaunchAgent outside Faro (scripts/faro-supervisor.sh) knows whether it may bring the app
 * back. If it ever went missing, a deliberate quit would be reopened within a minute; if it were never removed, a
 * «Salir de Faro» would never stick.
 */

const root = mkdtempSync(join(tmpdir(), 'faro-stay-'))
after(() => rmSync(root, { recursive: true, force: true }))

test('a normal start writes the marker, and it is readable', () => {
  const data = join(root, 'data')
  assert.equal(isStayRunning(data), false)
  const written = markStayRunning(data, 4242)
  assert.equal(written?.format, 1)
  assert.equal(written?.pid, 4242)
  assert.equal(stayRunningPath(data), join(data, STAY_RUNNING_FILE))
  assert.equal(isStayRunning(data), true)
  const read = readStayRunning(data)
  assert.deepEqual(read, written)
  assert.ok(!Number.isNaN(Date.parse(read!.since)))
})

test('starting again overwrites the same marker (the pid of the last launch wins)', () => {
  const data = join(root, 'data-restart')
  markStayRunning(data, 1)
  markStayRunning(data, 2)
  assert.equal(readStayRunning(data)?.pid, 2)
  assert.equal(existsSync(join(data, STAY_RUNNING_FILE)), true)
})

test('a deliberate quit removes it, once', () => {
  const data = join(root, 'data-quit')
  assert.equal(clearStayRunning(data), false, 'nothing to remove on a first quit')
  markStayRunning(data)
  assert.equal(clearStayRunning(data), true)
  assert.equal(isStayRunning(data), false)
  assert.equal(clearStayRunning(data), false, 'removing twice is harmless')
})

test('a marker that is not one is still «there» but reads as unknown, and can be removed', () => {
  const data = join(root, 'data-garbage')
  markStayRunning(data)
  writeFileSync(stayRunningPath(data), 'not json\n', { mode: 0o644 })
  assert.equal(isStayRunning(data), true, 'its presence is what the supervisor checks')
  assert.equal(readStayRunning(data), undefined)
  assert.equal(clearStayRunning(data), true)
})

test('a data folder that cannot be written is not fatal: Faro still starts', () => {
  // A path below a file cannot be created (mkdir fails with ENOTDIR), which is what a read-only data folder looks
  // like from here without touching permissions.
  const blocked = join(root, 'a-file')
  writeFileSync(blocked, 'x')
  assert.equal(markStayRunning(join(blocked, 'data')), undefined)
  assert.equal(isStayRunning(join(blocked, 'data')), false)
})

test('a quit from the Dock (a plain before-quit) is hers: the marker goes, as with «Salir de Faro» (audit 2026-11-10)', () => {
  const data = join(root, 'dock')
  markStayRunning(data)
  const intent = new QuitIntent(() => data)
  assert.equal(intent.quitting(), true)
  assert.equal(isStayRunning(data), false)
  // The menu item: removed at once, and before-quit agrees.
  markStayRunning(data)
  const menu = new QuitIntent(() => data)
  menu.deliberate()
  assert.equal(isStayRunning(data), false)
  assert.equal(menu.quitting(), true)
  assert.equal(isStayRunning(data), false)
})

test('quits that are not hers keep the marker: an update or rollback, a signal, macOS ending the session', () => {
  const data = join(root, 'not-hers')
  for (const why of ['expected', 'poweringOff'] as const) {
    markStayRunning(data)
    const intent = new QuitIntent(() => data)
    intent[why]()
    assert.equal(intent.quitting(), false, why)
    assert.equal(isStayRunning(data), true, why)
  }
})

test('macOS says it is ending the session only after the quit began: the marker comes back, unless she chose «Salir de Faro»', () => {
  const data = join(root, 'late')
  markStayRunning(data)
  const intent = new QuitIntent(() => data)
  assert.equal(intent.quitting(), true)
  assert.equal(isStayRunning(data), false)
  intent.poweringOff()
  assert.equal(isStayRunning(data), true)
  // «Salir de Faro» and then a logout: it stays out.
  const menu = new QuitIntent(() => data)
  menu.deliberate()
  menu.quitting()
  menu.poweringOff()
  assert.equal(isStayRunning(data), false)
  // No marker to begin with (supervision paused by hand): a late «shutdown» does not invent one.
  const paused = new QuitIntent(() => data)
  assert.equal(paused.quitting(), true)
  paused.poweringOff()
  assert.equal(isStayRunning(data), false)
})

test('«Faro no pudo arrancar»: the button is known by its place, in any language (audit 2026-11-10)', () => {
  // [Reintentar | Try again, Salir | Quit]
  assert.equal(startupChoice(0, false), 'retry')
  assert.equal(startupChoice(1, false), 'quit')
  // [Volver a la … | Go back to …, Reintentar, Salir]
  assert.equal(startupChoice(0, true), 'back')
  assert.equal(startupChoice(1, true), 'retry')
  assert.equal(startupChoice(2, true), 'quit')
  // Closed some other way: as «Salir», never a relaunch loop.
  assert.equal(startupChoice(2, false), 'quit')
  assert.equal(startupChoice(-1, true), 'quit')
  // An update that had already started well: «Reintentar» first, the way back second.
  assert.equal(startupChoice(0, true, true), 'retry')
  assert.equal(startupChoice(1, true, true), 'back')
  assert.equal(startupChoice(2, true, true), 'quit')
  assert.equal(startupChoice(0, false, true), 'retry')
})

test('the supervisor puts the marker back after stopping a hung Faro itself: a SIGTERM cannot be told from her quit', () => {
  // Measured with Electron 45 on macOS: SIGTERM reaches the app as a plain `before-quit` (Node's handler never
  // runs), so the app removes the marker as for the Dock's «Salir». The stop was the supervisor's, so it restores it
  // before opening the app; otherwise a failed `open` would end supervision for good.
  const sh = readFileSync(new URL('../../scripts/faro-supervisor.sh', import.meta.url), 'utf8')
  const launch = sh.slice(sh.indexOf('launch_app() {'), sh.indexOf('# One failed check.'))
  const stop = launch.indexOf('stop_app')
  const restore = launch.indexOf('if [ ! -f "$MARKER" ]')
  const open = launch.indexOf('/usr/bin/open -a "$APP"')
  assert.ok(stop > 0 && restore > stop && open > restore, 'stop, then restore the marker, then open')
  assert.match(launch.slice(restore, open), /write_marker/)
})

/*
 * Faro found its own files changed and closed (integrity.ts; main.ts, refuseChangedFiles). It quits with app.exit,
 * which skips `before-quit`: before, the marker stayed and the supervisor opened the same copy again every few
 * minutes, to refuse and say so again, for as long as it was installed.
 */

test('a refusal takes the marker away and leaves a record of why; the next start with intact files removes it', () => {
  const data = join(root, 'refused')
  markStayRunning(data)
  assert.equal(markRefused(data, 3, 777), true)
  assert.equal(isStayRunning(data), false)
  assert.equal(isRefused(data), true)
  assert.equal(refusedPath(data), join(data, REFUSED_FILE))
  const rec = JSON.parse(readFileSync(refusedPath(data), 'utf8'))
  assert.deepEqual({ format: rec.format, pid: rec.pid, paths: rec.paths }, { format: 1, pid: 777, paths: 3 })
  assert.ok(!Number.isNaN(Date.parse(rec.at)))
  markStayRunning(data)
  assert.equal(isRefused(data), false)
  assert.equal(isStayRunning(data), true)
})

test('a refusal with a data folder it cannot write still takes the marker away', () => {
  const data = join(root, 'refused-readonly')
  markStayRunning(data)
  // The record's path taken by a folder: it cannot be written, the marker still goes.
  mkdirSync(refusedPath(data))
  assert.equal(markRefused(data), false)
  assert.equal(isStayRunning(data), false)
})

const SUPERVISOR = fileURLToPath(new URL('../../scripts/faro-supervisor.sh', import.meta.url))

/** A port nothing listens on: the health check fails at once, as with a Faro that is not running. */
async function closedPort(): Promise<number> {
  const s = createServer()
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const port = (s.address() as { port: number }).port
  await new Promise((r) => s.close(r))
  return port
}

/**
 * The supervisor as launchd runs it, against a data folder of its own: an app that does not exist (nothing to stop,
 * and `open` could only fail) and a health URL nothing answers. `body` is run after sourcing the script with its
 * functions, instead of one check, when given. `app` is the app it supervises, when one is given: opened only after
 * three failed checks in a row, which no test here reaches.
 */
async function supervisor(data: string, body?: string, app = join(root, 'no-such-folder', 'Faro.app')) {
  const env = {
    HOME: root,
    PATH: '/usr/bin:/bin',
    FARO_DATA_DIR: data,
    FARO_APP: app,
    FARO_HEALTH_URL: `http://127.0.0.1:${await closedPort()}/api/health`,
    SUPERVISOR,
  }
  const args = body ? ['-c', `set -- --help; . "$SUPERVISOR" >/dev/null; ${body}`] : [SUPERVISOR, '--once']
  const r = spawnSync('/bin/bash', args, { env, encoding: 'utf8', timeout: 30_000 })
  assert.equal(r.status, 0, r.stderr)
  const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '')
  const state = Object.fromEntries(
    read(join(data, 'supervisor', 'state'))
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split('=') as [string, string]),
  )
  return { state, log: read(join(data, 'logs', 'supervisor.log')), out: r.stdout }
}

test('the supervisor does not open a Faro that refused its files', async () => {
  const data = join(root, 'sup-refused')
  markStayRunning(data)
  // Three failed checks in a row would open it again; one is enough to see that nothing is counted or opened.
  mkdirSync(join(data, 'supervisor'), { recursive: true })
  writeFileSync(join(data, 'supervisor', 'state'), 'STATUS=failing\nFAILURES=2\n')
  markRefused(data)
  const r = await supervisor(data)
  assert.equal(r.state.STATUS, 'refused')
  assert.equal(r.state.FAILURES, '0')
  assert.doesNotMatch(r.log, /launch:/)
  assert.equal(isStayRunning(data), false)
  assert.equal(isRefused(data), true)
})

test('nor when something put the marker back next to the record (an older supervisor copy, the same second)', async () => {
  const data = join(root, 'sup-refused-marker')
  markRefused(data)
  markStayRunning(data)
  // markStayRunning removes the record: written again as the older copy of this script would have left things.
  writeFileSync(refusedPath(data), '{}\n')
  const past = new Date(Date.now() - 60_000)
  utimesSync(stayRunningPath(data), past, past)
  mkdirSync(join(data, 'supervisor'), { recursive: true })
  writeFileSync(join(data, 'supervisor', 'state'), 'STATUS=failing\nFAILURES=2\n')
  const r = await supervisor(data)
  assert.equal(r.state.STATUS, 'refused')
  assert.doesNotMatch(r.log, /launch:/)
  assert.equal(isRefused(data), true)
})

test('a marker written after the record (an older Faro that started again) ends the refusal: supervised as before', async () => {
  const data = join(root, 'sup-refused-over')
  markStayRunning(data)
  writeFileSync(refusedPath(data), '{}\n')
  const past = new Date(Date.now() - 60_000)
  utimesSync(refusedPath(data), past, past)
  const r = await supervisor(data)
  assert.equal(isRefused(data), false)
  assert.equal(r.state.STATUS, 'failing')
  assert.equal(r.state.FAILURES, '1')
  assert.match(r.log, /refused: .* is newer than/)
})

test('a Faro that refuses its files while the supervisor stops it is not opened again, and its marker not put back', async () => {
  const data = join(root, 'sup-refused-race')
  markStayRunning(data)
  // What the app does as it refuses (markRefused), while launch_app is stopping it.
  const r = await supervisor(data, 'stop_app() { /usr/bin/printf "{}\\n" >"$REFUSED"; /bin/rm -f "$MARKER"; }; NOW="$(now)"; load_state; launch_app')
  assert.equal(isStayRunning(data), false)
  assert.equal(isRefused(data), true)
  assert.equal(r.state.STATUS, 'refused')
  assert.match(r.log, /launch: stopping whatever is left/)
  assert.match(r.log, /launch: not opening .*files-refused is there/)
  assert.doesNotMatch(r.log, /launch: open/)
})

/*
 * The record is about the copy that refused, not about Faro: she replaces it with a fresh one where it was installed
 * (dragged over it now that it is closed, or the bundle rewritten in place was what made it refuse) and walks away.
 * Before the record, the marker stayed and the supervisor opened that place again within minutes, bringing the fresh
 * copy back by itself: it still does, once.
 */

/** A stand-in for an installed Faro.app: only its executable, which the supervisor finds and never runs here. */
function installedApp(name: string) {
  const app = join(root, name, 'Faro.app')
  const exec = join(app, 'Contents/MacOS/Faro')
  const install = () => {
    rmSync(app, { recursive: true, force: true })
    mkdirSync(join(app, 'Contents/MacOS'), { recursive: true })
    // Built next to it and moved in, as a copy dragged over the old one or an installer would: a new file.
    writeFileSync(`${exec}.new`, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    renameSync(`${exec}.new`, exec)
  }
  install()
  return { app, exec, install }
}

test('a refusal names the executable that refused, by the inode the supervisor reads', () => {
  const data = join(root, 'refused-exec')
  const { exec } = installedApp('refused-exec-app')
  markRefused(data, 2, 778, inodeOf(exec) ?? null)
  const rec = JSON.parse(readFileSync(refusedPath(data), 'utf8'))
  assert.equal(rec.exec, inodeOf(exec))
  const stat = spawnSync('/usr/bin/stat', ['-L', '-f', '%i', exec], { encoding: 'utf8' })
  assert.equal(rec.exec, stat.stdout.trim())
  // Through a link to it: the same file.
  const link = join(root, 'refused-exec-link')
  symlinkSync(exec, link)
  assert.equal(inodeOf(link), rec.exec)
  // Nothing there: no name, and the record is still written.
  assert.equal(inodeOf(join(root, 'no-such-file')), undefined)
  assert.equal(markRefused(data, 0, 779, inodeOf(join(root, 'no-such-file')) ?? null), true)
  assert.equal('exec' in JSON.parse(readFileSync(refusedPath(data), 'utf8')), false)
})

test('the same copy that refused stays refused', async () => {
  const data = join(root, 'sup-same-copy')
  const { app, exec } = installedApp('sup-same-copy-app')
  markStayRunning(data)
  markRefused(data, 1, 780, inodeOf(exec) ?? null)
  const r = await supervisor(data, undefined, app)
  assert.equal(r.state.STATUS, 'refused')
  assert.equal(isRefused(data), true)
  assert.equal(isStayRunning(data), false)
})

test('a fresh copy put where the refused one was gets the marker back, once; if it refuses too, it stays refused', async () => {
  const data = join(root, 'sup-reinstalled')
  const { app, exec, install } = installedApp('sup-reinstalled-app')
  markStayRunning(data)
  markRefused(data, 1, 781, inodeOf(exec) ?? null)
  const old = inodeOf(exec)
  install()
  assert.notEqual(inodeOf(exec), old)
  // With no app where the supervisor looks, there is nothing to compare: the record stands.
  assert.equal((await supervisor(data)).state.STATUS, 'refused')
  const fresh = await supervisor(data, undefined, app)
  assert.equal(isRefused(data), false)
  assert.equal(isStayRunning(data), true)
  // Supervised as usual from here: a first failed check (it is not running), counted towards opening it.
  assert.equal(fresh.state.STATUS, 'failing')
  assert.equal(fresh.state.FAILURES, '1')
  assert.ok(fresh.log.includes(`refused: ${exec} is not the copy that refused (inode ${inodeOf(exec)}, the record names ${old})`), fresh.log)
  // The fresh copy refuses as well: its own record names it, and that is the end of it.
  markRefused(data, 1, 782, inodeOf(exec) ?? null)
  const again = await supervisor(data, undefined, app)
  assert.equal(again.state.STATUS, 'refused')
  assert.equal(isRefused(data), true)
  assert.equal(isStayRunning(data), false)
})

test('a refusal by another copy does not keep the installed one from being supervised', async () => {
  const data = join(root, 'sup-other-copy')
  const installed = installedApp('sup-other-copy-app')
  const downloaded = installedApp('sup-other-copy-downloads')
  markStayRunning(data)
  markRefused(data, 1, 783, inodeOf(downloaded.exec) ?? null)
  const r = await supervisor(data, undefined, installed.app)
  assert.equal(isRefused(data), false)
  assert.equal(isStayRunning(data), true)
  assert.equal(r.state.STATUS, 'failing')
})

test('a refusal caused by the swap itself names the copy that opened, so the fresh copy that caused it is supervised again', async () => {
  const data = join(root, 'sup-swap-refusal')
  const { app, exec, install } = installedApp('sup-swap-refusal-app')
  // Faro opens: the inode is taken once, before anything can swap the bundle.
  const launched = inodeOf(exec) ?? null
  markStayRunning(data)
  // The swap is what makes it refuse: the path already names the fresh copy when the record is written.
  install()
  assert.notEqual(inodeOf(exec), launched)
  markRefused(data, 1, 784, launched)
  assert.equal(JSON.parse(readFileSync(refusedPath(data), 'utf8')).exec, launched)
  const r = await supervisor(data, undefined, app)
  assert.equal(isRefused(data), false)
  assert.equal(isStayRunning(data), true)
  assert.equal(r.state.STATUS, 'failing')
  // Stat at refusal time (what main did before) would name the fresh copy and keep it down for good.
  markRefused(data, 1, 785, inodeOf(exec) ?? null)
  assert.equal((await supervisor(data, undefined, app)).state.STATUS, 'refused')
})

test('a record that names no copy (an older Faro) stays until Faro starts intact or supervision is resumed', async () => {
  const data = join(root, 'sup-older-record')
  const { app } = installedApp('sup-older-record-app')
  mkdirSync(data, { recursive: true })
  writeFileSync(refusedPath(data), '{"format":1,"at":"2026-11-13T00:00:00.000Z","pid":1,"paths":1}\n')
  const r = await supervisor(data, undefined, app)
  assert.equal(r.state.STATUS, 'refused')
  assert.equal(isRefused(data), true)
  assert.equal(isStayRunning(data), false)
})

test('the supervisor waits while an update helper works, its pid file in runtimes/updates or, for one a version before started, in updates/', async (t) => {
  // The app starts the helper as `sh -c <script> faro-update-helper` (update-spawn.ts).
  const helper = spawn('/bin/sh', ['-c', 'sleep 30; :', HELPER_TAG], { stdio: 'ignore' })
  t.after(() => helper.kill())
  for (const at of [join('runtimes', 'updates'), 'updates']) {
    const data = join(root, `sup-updating-${at.replace('/', '-')}`)
    markStayRunning(data)
    mkdirSync(join(data, at), { recursive: true })
    writeFileSync(join(data, at, 'helper.pid'), `${helper.pid}\n`)
    const r = await supervisor(data)
    assert.equal(r.state.STATUS, 'updating', at)
    assert.equal(r.state.FAILURES, '0', at)
    assert.match(r.log, new RegExp(`update helper pid ${helper.pid}`), at)
  }
})

test('a stale helper.pid whose number another process now holds does not keep the supervisor from reopening Faro (audit 3 B107)', async (t) => {
  // A helper killed with SIGKILL, or a power cut, leaves its pid file; after a reboot that pid belongs to something else.
  const stranger = spawn('/bin/sleep', ['30'], { stdio: 'ignore' })
  t.after(() => stranger.kill())
  const data = join(root, 'sup-stale-helper')
  markStayRunning(data)
  mkdirSync(join(data, 'runtimes', 'updates'), { recursive: true })
  writeFileSync(join(data, 'runtimes', 'updates', 'helper.pid'), `${stranger.pid}\n`)
  const r = await supervisor(data)
  assert.notEqual(r.state.STATUS, 'updating', r.log)
  assert.doesNotMatch(r.log, /update helper pid/)
})
