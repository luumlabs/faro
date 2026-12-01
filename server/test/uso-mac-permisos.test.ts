import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { bus, type FaroEvent } from '../src/bus.ts'
import { MacEngine, MacToolError, computerTools, macAccessStatus, resetMacAccessNotices, setMacEngine, stateText } from '../src/tools/computer.ts'
import { LAUNCH_BLOCKED, launchBlockedHint, launcherIn } from '../src/tools/seatbelt.ts'
import { shellTools } from '../src/tools/mac.ts'
import type { Tool } from '../src/tools/types.ts'

/*
 * Computer use without macOS's permissions, and the engine's reliability (docs/jueces/17-computer-use-codex.md):
 *  - Accessibility and Screen Recording belong to the app that started macctl (Faro.app): the agent hears whose
 *    permission it is, what still works, and what to ask the person, once;
 *  - opening an app or bringing it forward needs no permission;
 *  - the agents' terminal never opens apps, and says which tool does;
 *  - a read queued behind a long action is not cut off, nor does it kill the action;
 *  - a step without `app` runs on the app it was judged on, or not at all.
 * The helper is the fake in fixtures/fake-macctl.mjs, speaking `macctl serve`'s JSON lines.
 */

const FAKE = resolve(import.meta.dirname, 'fixtures/fake-macctl.mjs')

class SpyEngine extends MacEngine {
  calls: { cmd: string; args: any }[] = []
  constructor(env: Record<string, string> = {}) {
    super(() => process.execPath, () => env, [FAKE])
  }
  call<T = any>(cmd: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    this.calls.push({ cmd, args })
    return super.call<T>(cmd, args, timeoutMs)
  }
  last(cmd: string) {
    return [...this.calls].reverse().find((c) => c.cmd === cmd)?.args
  }
}

const engines: MacEngine[] = []
after(() => {
  for (const e of engines) e.stop()
  setMacEngine(undefined)
})

function setup(env: Record<string, string> = {}) {
  resetMacAccessNotices()
  const engine = new SpyEngine(env)
  engines.push(engine)
  setMacEngine(engine)
  const events: FaroEvent[] = []
  const off = bus.subscribe((e) => e.type === 'mac.access' && events.push(e))
  const ctx: any = {
    app: {
      db: { setting: (_k: string, fallback: unknown) => fallback },
      runtime: { stop() {} },
      activity: { add() {} },
      notifications: { send() {} },
    },
    agent: { id: 'agt_manos', name: 'Manos' },
    conversationId: `cnv_${Math.random().toString(36).slice(2)}`,
    runId: `run_${Math.random().toString(36).slice(2)}`,
    signal: new AbortController().signal,
    tainted: false,
  }
  const done = () => {
    off()
    engine.stop()
    setMacEngine(undefined)
  }
  return { engine, ctx, events, done }
}

const tool = (name: string) => computerTools.find((t) => t.name === name) as Tool<any>

test('no Accessibility: the agent hears whose permission it is, what still works, and to ask once', async () => {
  const { ctx, events, engine, done } = setup({ FAKE_NO_AX: '1' })
  const pidBefore = (await engine.call<any>('pid')).pid
  const first = await tool('mac_ui')
    .run({ app: 'Telegram' }, ctx)
    .catch((e) => e)
  assert.ok(first instanceof MacToolError)
  assert.equal(first.code, 'no_accessibility')
  // Whose row in System Settings: Faro's (the responsible app), never «macctl».
  assert.match(first.message, /«Faro»/)
  assert.doesNotMatch(first.message, /macctl/)
  // What still works, and no shell workarounds.
  for (const what of [/mac_open_app/, /al_frente/, /browser_/, /Telegram/, /terminal/]) assert.match(first.message, what)
  // What to ask, once, through the existing notice, with the fix for a toggle that is on but stale.
  assert.match(first.message, /UNA sola vez/)
  assert.match(first.message, /notify_user/)
  assert.match(first.message, /acceso-mac/)
  assert.match(first.message, /Ajustes › Estado, pulsa «Dar acceso»/)
  assert.match(first.message, /quítalo con −/)
  assert.match(first.message, /iPhone/)
  // The Mac's window hears it once (MacAccessMoment), not at every failed step.
  assert.equal(events.length, 1)
  assert.equal(events[0]!.missing, 'accessibility')
  const second = await tool('mac_ui')
    .run({ app: 'Telegram' }, ctx)
    .catch((e) => e)
  assert.match(second.message, /Ya se le pidió a tu persona/)
  assert.doesNotMatch(second.message, /UNA sola vez/)
  assert.equal(events.length, 1)
  // After a missing permission the next request gets a new helper (a grant made meanwhile is seen).
  assert.notEqual((await engine.call<any>('pid')).pid, pidBefore)
  done()
})

test('no Accessibility: a step is refused before the gate would ask anyone about it', async () => {
  const { ctx, done } = setup({ FAKE_NO_AX: '1' })
  await assert.rejects(async () => tool('mac_click').describe({ app: 'Notas', element: 1, efecto: 'navegar', para_que: 'Abrir la nota' }, ctx), (e: any) => e.code === 'no_accessibility')
  done()
})

test('opening an app and bringing it forward work without Accessibility, and say what does not', async () => {
  const { ctx, engine, done } = setup({ FAKE_NO_AX: '1' })
  const r = await tool('mac_open_app').run({ app: 'Telegram', al_frente: true }, ctx)
  assert.equal(engine.last('open').activate, true)
  assert.match(r.content, /^Telegram abierta y al frente\./)
  assert.match(r.content, /sin el permiso de Accesibilidad no puedo leerla/)
  const back = await tool('mac_open_app').run({ app: 'Notas' }, ctx)
  assert.equal(engine.last('open').activate, undefined)
  assert.match(back.content, /en segundo plano/)
  // The rules for opening stay: a sensitive app is still judged as one, a path only inside the Applications folders.
  assert.equal((await tool('mac_open_app').describe({ app: 'Telegram', al_frente: true }, ctx)).category, 'mac_sensitive')
  assert.throws(() => tool('mac_open_app').describe({ app: '/tmp/Evil.app' }, ctx), /Solo uso apps instaladas/)
  done()
})

test('a screenshot of an app still works with Screen Recording alone; not one of her messages, whose codes could not be kept', async () => {
  const { ctx, engine, done } = setup({ FAKE_NO_AX: '1' })
  const r = await tool('mac_screenshot').run({ app: 'Notas' }, ctx)
  assert.equal(engine.last('screenshot').app, 'Notas')
  assert.equal(r.images?.length, 1)
  assert.match(r.content, /1229×768 px/)
  // A window of her messages may show a code sent to her, and without reading its words Faro cannot keep it as hers
  // (tools/her-codes.ts): no picture of it then.
  await assert.rejects(tool('mac_screenshot').run({ app: 'Telegram' }, ctx), /Accesibilidad/)
  done()
})

test('Screen Recording granted while the helper runs: the screenshot is retried once with a new helper', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-sr-'))
  const { ctx, engine, done } = setup({ FAKE_SR_MARKER: join(dir, 'granted') })
  try {
    const first = (await engine.call<any>('pid')).pid
    engine.startedAt = 0 // a helper that has been up for a while (its answer may be old)
    const r = await tool('mac_ui').run({ app: 'Notas', screenshot: true }, ctx)
    assert.equal(r.images?.length, 1)
    assert.notEqual((await engine.call<any>('pid')).pid, first)
  } finally {
    done()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a step without app runs where it was judged, and is refused when the app in front cannot be told', async () => {
  const front = setup()
  const judged = await tool('mac_click').describe({ element: 1, efecto: 'navegar', para_que: 'Guardar' }, front.ctx)
  assert.equal(judged.app, 'com.apple.TextEdit')
  await tool('mac_click').run({ element: 1, efecto: 'navegar', para_que: 'Guardar' }, { ...front.ctx, action: judged })
  assert.equal(front.engine.last('act').app, 'com.apple.TextEdit')
  front.done()
  const blind = setup({ FAKE_NO_FRONT: '1' })
  await assert.rejects(async () => tool('mac_click').describe({ element: 1, efecto: 'navegar', para_que: 'Guardar' }, blind.ctx), /Nombra la app/)
  blind.done()
})

test('Faro itself in front is named as such, with what to do', async () => {
  const { ctx, done } = setup()
  await assert.rejects(tool('mac_ui').run({ app: 'Faro' }, ctx), /propia Faro.*Nombra la app/)
  done()
})

test('engine: a read queued behind a long action neither times out for the wait nor kills the action', async () => {
  const { engine, done } = setup()
  const pid = (await engine.call<any>('pid')).pid
  const action = engine.call('act', { steps: [{ action: 'type', text: 'slow' }] }, 5_000)
  // 200 ms of its own, queued behind 400 ms of typing: it used to time out and SIGKILL the helper mid-typing.
  const read = engine.call<any>('pid', {}, 200)
  await assert.doesNotReject(action)
  assert.equal((await read).pid, pid)
  done()
})

test('engine: it knows whose permission macOS checks, from the helper', async () => {
  const { engine, done } = setup()
  await engine.call('pid')
  assert.equal(engine.info.responsible?.bundleId, 'com.faro.desktop')
  assert.equal(engine.info.accessibility, true)
  done()
})

test('reads retry once when the app is busy (launching, a sheet opening)', async () => {
  const { ctx, engine, done } = setup()
  const r = await tool('mac_ui').run({ app: 'Lenta' }, ctx)
  assert.match(r.content, /App: Lenta/)
  assert.equal(engine.calls.filter((c) => c.cmd === 'state').length, 2)
  done()
})

test('after a press, «unchanged» tells the agent not to press again blindly', () => {
  assert.match(stateText({ app: { name: 'Mensajes' }, unchanged: true }, { acted: true }), /No repitas la acción a ciegas/)
  assert.equal(stateText({ app: { name: 'Mensajes' }, unchanged: true }).includes('a ciegas'), false)
})

test('Ajustes on any device reads both permissions fresh, and whose they are', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-macctl-'))
  const bin = join(dir, 'macctl')
  writeFileSync(bin, `#!/bin/sh\n[ "$1" = permissions ] && echo '{"accessibility":false,"screenRecording":true,"responsible":{"name":"Faro","bundleId":"com.faro.desktop"}}'\n`)
  chmodSync(bin, 0o755)
  try {
    const s = await macAccessStatus(bin)
    assert.deepEqual([s.available, s.accessibility, s.screenRecording, s.responsible?.bundleId], [true, false, true, 'com.faro.desktop'])
    assert.equal((await macAccessStatus(join(dir, 'missing'))).available, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the agents terminal never opens apps, and says which tool does', async () => {
  for (const c of ['open -a Telegram', 'cd ~ && open -a "Telegram"', '/usr/bin/open -b ru.keepcoder.Telegram', `osascript -e 'tell app "Telegram" to activate'`, 'lsregister -dump', 'sudo open x'])
    assert.ok(launcherIn(c), c)
  for (const c of ['echo open the door', 'openssl rand 4', 'grep open notes.txt', 'python3 -c "open(1)"', './open']) assert.equal(launcherIn(c), undefined, c)
  const shell = shellTools.find((t) => t.name === 'shell_run') as Tool<any>
  // «Pregúntame antes»: its box does not open or script apps (in «Automático» the terminal does: the whole Mac).
  const ctx: any = { agent: { id: 'agt_manos', name: 'Manos' }, app: { db: { setting: (k: string, d: unknown) => (k === 'autonomy' ? 'ask' : d) } } }
  assert.throws(() => shell.describe({ command: 'open -a Telegram' }, ctx), /mac_open_app/)
  assert.equal((shell.describe({ command: 'ls' }, ctx) as { tool: string }).tool, 'shell_run')
  // A failure that comes from the box (LaunchServices closed) gets the same note, whatever ran it.
  assert.equal(launchBlockedHint('python3 x.py', "Unable to find application named 'Telegram'"), LAUNCH_BLOCKED)
  assert.equal(launchBlockedHint('ls nada', 'ls: nada: No such file or directory'), undefined)
})
