import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { createRequire } from 'node:module'
import { transformSync } from 'esbuild'
import * as safeWrite from '../src/safe-write.ts'
import * as serverFiles from '../src/server-files.ts'
import * as appProfile from '../src/app-profile.ts'
import { stopServerChild, stopRecordedServer } from '../src/server-stop.ts'

const require = createRequire(import.meta.url)
const turn = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
class Child extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  connected = true
  exitCode: number | null = null
  signalCode: string | null = null
  sent: unknown[] = []
  readonly pid: number
  constructor(pid: number) { super(); this.pid = pid }
  send(message: unknown, callback?: (error?: Error) => void) { this.sent.push(message); callback?.() }
  end(code = 1) { this.exitCode = code; this.emit('exit', code) }
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'faro-lifecycle-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let now = 1, seq = 0
  const timers = new Map<number, { at: number; run: () => void }>()
  const children: Child[] = []
  const failures: Error[] = []
  const exports: { exports: any } = { exports: {} }
  runInNewContext(transformSync(readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'cjs' }).code, {
    module: exports, exports: exports.exports, Buffer, process: { env: {} },
    Date: { now: () => now },
    setTimeout: (run: () => void, ms: number) => { const id = ++seq; timers.set(id, { at: now + ms, run }); return id },
    clearTimeout: (id: number) => timers.delete(id),
    require(name: string) {
      if (name === 'electron') return { app: { isPackaged: true, getVersion: () => '0.1.0', getPreferredSystemLanguages: () => ['en'], getSystemLocale: () => 'en-US' } }
      if (name === 'node:child_process') return { spawn: () => { const child = new Child(40_000 + children.length); children.push(child); return child } }
      if (name === './app-profile') return appProfile
      if (name === './paths') return { findNode: () => '/fixture/node', loginPath: () => '/fixture', paths: { data: () => root, serverEntry: () => '/fixture/server/dist/main.js', macctl: () => '/fixture/macctl', serverCwd: () => root, serverGuard: () => '' } }
      if (name === './launch-guard') return { serverEnv: () => ({}), serverArgs: () => [] }
      if (name === './safe-write') return safeWrite
      if (name === './server-files') return serverFiles
      if (name === './server-stop') return { stopRecordedServer: async () => { throw new Error('Unexpected stale process in this fixture') }, stopServerChild: async (child: Child) => { if (child.exitCode === null) await once(child, 'exit') } }
      if (name.includes('i18n')) return { t: (key: string, values?: Record<string, unknown>) => key + (values ? JSON.stringify(values) : '') }
      if (name.startsWith('./')) return {}
      return require(name)
    },
  })
  const server = new exports.exports.ServerProcess()
  server.onFailure((error: Error) => failures.push(error))
  return { root, server, children, failures, timers,
    async advance(ms: number) {
      const until = now + ms
      while (true) {
        const due = [...timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        now = due[1].at; timers.delete(due[0]); due[1].run(); await turn()
      }
      now = until; await turn()
    },
    async ready() {
      const pending = server.start(); await turn()
      children[0]!.emit('message', { type: 'ready' }); await pending
    },
  }
}

test('C045: quick post-ready crashes grow backoff and become a visible failure; a stable minute resets it', async (t) => {
  const f = fixture(t); await f.ready()
  f.children[0]!.end(); await f.advance(499); assert.equal(f.children.length, 1)
  await f.advance(1); assert.equal(f.children.length, 2)
  f.children[1]!.emit('message', { type: 'ready' }); f.children[1]!.end()
  await f.advance(999); assert.equal(f.children.length, 2)
  await f.advance(1); assert.equal(f.children.length, 3)
  f.children[2]!.emit('message', { type: 'ready' }); f.children[2]!.end()
  assert.equal(f.failures.length, 1); await f.advance(60_000); assert.equal(f.children.length, 3)
  const stable = fixture(t); await stable.ready(); stable.children[0]!.end(); await stable.advance(500)
  stable.children[1]!.emit('message', { type: 'ready' }); await stable.advance(60_000); stable.children[1]!.end()
  await stable.advance(500); assert.equal(stable.children.length, 3); assert.equal(stable.failures.length, 0)
})

test('C046: a failed pid write leaves the child supervised and receives tokens; rejected restart checks are visible', async (t) => {
  const f = fixture(t); mkdirSync(join(f.root, 'server.pid'))
  await f.ready()
  assert.equal(f.children[0]!.listenerCount('exit'), 1)
  assert.equal((f.children[0]!.sent[0] as { type: string }).type, 'tokens')
  f.server.checkBeforeRestart(async () => { throw new Error('fixture restart check failed') })
  f.children[0]!.end(); await turn(); await f.advance(60_000)
  assert.equal(f.failures.length, 1); assert.match(f.failures[0]!.message, /fixture restart check failed/)
  assert.equal(f.children.length, 1)
})

test('C046: a spawn preparation exception rejects startup instead of becoming an unhandled timer failure', async (t) => {
  const f = fixture(t); writeFileSync(join(f.root, 'logs'), 'fixture blocked directory')
  await assert.rejects(f.server.start(), /EEXIST/)
  assert.equal(f.children.length, 0)
})

test('C050: a busy database phase survives 45 seconds; a silent startup still expires', async (t) => {
  const f = fixture(t); const pending = f.server.start(); await turn()
  f.children[0]!.emit('message', { type: 'starting', phase: 'database' })
  await f.advance(60_000); assert.equal(f.failures.length, 0)
  f.children[0]!.emit('message', { type: 'starting', phase: 'services' })
  f.children[0]!.emit('message', { type: 'ready' }); await pending
  const silent = fixture(t); const rejected = assert.rejects(silent.server.start(), /noRespondioATiempo/)
  await turn(); await silent.advance(45_000); await rejected
})

test('C140: a port conflict is explained without retrying a server that cannot bind', async (t) => {
  const f = fixture(t); const rejected = assert.rejects(f.server.start(), /puertoOcupado.*47820/); await turn()
  f.children[0]!.emit('message', { type: 'startup:error', code: 'EADDRINUSE' }); f.children[0]!.end()
  await rejected; await f.advance(60_000); assert.equal(f.children.length, 1)
})

test('C017: stop retains the pid until exit and cancels a scheduled restart', async (t) => {
  const f = fixture(t); await f.ready()
  const stopped = f.server.stop(); let done = false; void stopped.then(() => { done = true }); await turn()
  assert.equal(done, false); assert.equal(existsSync(join(f.root, 'server.pid')), true)
  f.children[0]!.end(0); await stopped
  assert.equal(existsSync(join(f.root, 'server.pid')), false)
  await f.advance(60_000); assert.equal(f.children.length, 1)
  const restarting = fixture(t); await restarting.ready(); restarting.children[0]!.end(); await restarting.server.stop()
  await restarting.advance(60_000); assert.equal(restarting.children.length, 1)
})

async function realChild(t: TestContext, handler: string) {
  const root = mkdtempSync(join(tmpdir(), 'faro-child-stop-'))
  const entry = join(root, 'server', 'dist', 'main.js')
  mkdirSync(join(root, 'server', 'dist'), { recursive: true })
  writeFileSync(entry, `process.on('SIGTERM', () => { ${handler} }); setInterval(() => {}, 1000); process.stdout.write('ready\\n')`)
  const child = spawn(process.execPath, [entry], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit') }; rmSync(root, { recursive: true, force: true }) })
  await once(child.stdout!, 'data')
  return { child, entry }
}

test('C017: a real slow child gets time to close; a real wedged child is reaped with SIGKILL', async (t) => {
  const slow = await realChild(t, 'setTimeout(() => process.exit(0), 100)')
  await stopServerChild(slow.child, 2000, 1000)
  assert.equal(slow.child.exitCode, 0)
  const stuck = await realChild(t, '')
  await stopServerChild(stuck.child, 50, 2000)
  assert.equal(stuck.child.signalCode, 'SIGKILL')
  const stale = await realChild(t, '')
  await stopRecordedServer({ pid: stale.child.pid!, entry: stale.entry }, stale.entry, 50, 2000)
  if (stale.child.signalCode === null && stale.child.exitCode === null) await once(stale.child, 'exit')
  assert.equal(stale.child.signalCode, 'SIGKILL')
  const other = await realChild(t, '')
  await stopRecordedServer({ pid: other.child.pid!, entry: '/fixture/other/entry.js' }, '/fixture/other/entry.js', 50, 100)
  assert.equal(other.child.signalCode, null, 'a pid belonging to a different command is never signalled')
})

test('C017: the real quit handlers hold Electron’s instance lock until the server exits', async () => {
  const source = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
  const handlers = source.slice(source.indexOf('  let serverStopped = false'), source.indexOf("  app.on('window-all-closed'"))
  const events = new EventEmitter()
  const exits: number[] = [], signals: number[] = []
  const cancelled: number[] = []
  let stopped!: () => void
  const stop = new Promise<void>((resolve) => { stopped = resolve })
  const noop = () => undefined
  const app = { on: events.on.bind(events), exit: (code: number) => exits.push(code), quit() {
    let prevented = false
    events.emit('before-quit', { preventDefault() { prevented = true } })
    if (!prevented) events.emit('will-quit')
  } }
  runInNewContext(transformSync(handlers, { loader: 'ts' }).code, {
    app, quitting: false, quitIntent: { quitting: () => true }, quitLog: noop,
    setTimeout: (_fn: () => void, ms: number) => { signals.push(ms); return 1 }, clearInterval: noop, pollTimer: 1,
    clearTimeout: (timer: number) => cancelled.push(timer), attentionTimer: 2,
    spawn: () => ({ unref: noop }), process: { pid: 1, exit: (code: number) => exits.push(code) },
    actualView: { close: noop }, browser: { stop: noop }, closeProtectedSetup: noop, keepAwake: { stop: noop },
    notices: { stop: noop }, tailnet: { stop: noop }, server: { stop: () => stop }, globalShortcut: { unregisterAll: noop },
  })
  app.quit(); await turn(); assert.deepEqual(exits, [])
  assert.deepEqual(cancelled, [2], 'a queued badge read stops before the base exits')
  app.quit(); await turn(); assert.deepEqual(exits, [], 'a second quit still waits for the same shutdown')
  stopped(); await turn(); assert.deepEqual(exits, [0])
  assert.ok(signals[0]! >= 10_000, 'the parent deadline leaves room for graceful stop and escalation')
})

test('C017: the real server shutdown has a hard deadline and a second signal forces exit', async () => {
  const source = readFileSync(new URL('../../server/src/main.ts', import.meta.url), 'utf8')
  const shutdown = source.slice(source.indexOf('let stopping = false'), source.indexOf("process.on('unhandledRejection'"))
  const events = new EventEmitter(), exits: number[] = []
  let forced!: () => void, deadline = 0, closed = 0
  runInNewContext(transformSync(shutdown, { loader: 'ts' }).code, {
    process: { on: events.on.bind(events), exit: (code: number) => exits.push(code) },
    setTimeout: (run: () => void, ms: number) => { forced = run; deadline = ms; return { unref() {} } },
    base: undefined, server: { close: () => { closed++ } }, app: { stop: () => new Promise<void>(() => {}) }, log: { info() {} },
  })
  events.emit('SIGTERM'); await turn(); assert.equal(closed, 1); assert.deepEqual(exits, [])
  assert.ok(deadline > 0 && deadline < 8_000); forced(); assert.deepEqual(exits, [1])
  events.emit('SIGINT'); await turn(); assert.deepEqual(exits, [1, 1]); assert.equal(closed, 1)
})

test('C050/C140: main flushes the database phase before construction and sends a typed port conflict before exit', async () => {
  const source = readFileSync(new URL('../../server/src/main.ts', import.meta.url), 'utf8').replace(/^import .*\n/gm, '')
  const phases: string[] = [], exits: number[] = []
  const events = new EventEmitter()
  const server = Object.assign(new EventEmitter(), { listen() {}, close() {} })
  let databaseFlushed = false, portErrorFlushed = false
  const result = runInNewContext(transformSync(`(async () => {${source}\n})()`, { loader: 'ts' }).code, {
    process: { env: { FARO_DATA_DIR: '/fixture/never-opened', FARO_PORT: '49999' }, on: events.on.bind(events), off: events.off.bind(events),
      exit: (code: number) => { assert.equal(portErrorFlushed, true); exits.push(code) },
      send(message: { type: string; phase?: string; code?: string }, callback?: () => void) {
        phases.push(message.phase ?? message.code ?? message.type)
        queueMicrotask(() => { if (message.phase === 'database') databaseFlushed = true; if (message.code === 'EADDRINUSE') portErrorFlushed = true; callback?.() })
      },
    },
    App: class { db = {}; constructor() { assert.equal(databaseFlushed, true) } },
    Auth: class {}, NewerDatabase: class extends Error {}, NEWER_DATA_EXIT: 78,
    createServer: () => server, createApi: () => () => undefined, attachSockets() {}, token: () => 'fixture',
    log: { info() {}, error() {} }, setTimeout, clearTimeout,
  })
  await result; assert.deepEqual(phases, ['database', 'services'])
  server.emit('error', { code: 'EADDRINUSE' }); await turn()
  assert.deepEqual(phases, ['database', 'services', 'EADDRINUSE']); assert.deepEqual(exits, [1])
})
