import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { Policy } from '../src/gate/policy.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { computerTools, EngineError, setMacEngine } from '../src/tools/computer.ts'
import type { Tool } from '../src/tools/types.ts'

/*
 * mac_click on an [N] that is gone because the app changed: a control with the same name may be there now, in a state
 * of the app the agent never read, where it acts on something else (another row selected). It is named, never
 * pressed. Invented data.
 */

const mac = (name: string) => computerTools.find((t) => t.name === name) as Tool<any>

function makeWorld() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'faro-control-cambio-')))
  const db = new Db(dir)
  db.setSetting('autonomy', 'auto')
  const ts = new Date().toISOString()
  db.insert('agents', { id: 'agt_1', name: 'Manos', glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: ts, updated_at: ts })
  const conversations = new ConversationService(db, dir)
  const c = conversations.create('agt_1')
  const app: any = {
    db,
    policy: new Policy(db),
    conversations,
    options: { dataDir: dir },
    activity: { add() {} },
    notifications: { send() {} },
    runtime: { stop() {}, isRunning: () => false },
    agents: { main: () => ({ id: 'agt_1' }), list: () => [{ id: 'agt_1', name: 'Manos' }] },
    vault: { list: () => [], loginsFor: () => [], cards: () => [], activeAuthorization: () => undefined, canUse: () => true },
  }
  const ctx: any = { app, agent: { id: 'agt_1', name: 'Manos' }, conversationId: c.id, runId: `run_${Math.random().toString(36).slice(2)}`, signal: new AbortController().signal, tainted: false }
  return { ctx, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }) } }
}

function fakeEngine(handler: (cmd: string, args: Record<string, any>) => any) {
  const eng: any = Object.assign(new EventEmitter(), {
    generation: 1, numbering: 1, startedAt: Date.now() - 10_000, info: { version: '1.0' }, lockPolicy: 'background',
    refreshProtectedInstallation() { return true }, follow() {}, async configure() {}, cancel() {}, stop() {}, restartIfIdle() { return false },
    async call(cmd: string, args: Record<string, any>) { return handler(cmd, structuredClone(args)) },
  })
  setMacEngine(eng)
}

after(() => setMacEngine(undefined))

const APP = { name: 'Correo Web', bundleId: 'com.example.correo' }
const WIN = { window: 'Bandeja de entrada', windowId: 700 }

test('mac_click: the [N] it read is gone (another row is selected now) and the «Eliminar» drawn in its place is named, not pressed', async () => {
  const w = makeWorld()
  let changed = false
  const pressed: number[] = []
  fakeEngine((cmd, args) => {
    if (cmd === 'state') {
      // What the agent read: «Factura de marzo» selected and its [12] «Eliminar». What there is afterwards, unread:
      // another row selected and the button drawn again as [88].
      return {
        app: APP, ...WIN,
        text: changed
          ? '[80] Row "Contrato firmado" (seleccionada)\n[81] Row "Factura de marzo"\n[88] Button "Eliminar" (Press)'
          : '[10] Row "Factura de marzo" (seleccionada)\n[11] Row "Contrato firmado"\n[12] Button "Eliminar" (Press)',
      }
    }
    if (cmd === 'describe') {
      if (args.element === 12 && !changed) return { app: APP, ...WIN, id: '12', role: 'AXButton', title: 'Eliminar', line: '[12] Button "Eliminar"' }
      if (args.element === 88) return { app: APP, ...WIN, id: '88', role: 'AXButton', title: 'Eliminar', line: '[88] Button "Eliminar"' }
      return { app: APP, ...WIN }
    }
    if (cmd === 'act') {
      const el = args.steps[0].element
      if (el === 12) {
        changed = true
        throw new EngineError('element 12 is gone (the UI changed); read the app state again', 'ref_not_found', 0)
      }
      pressed.push(el)
      return { ok: true, steps: [{ action: 'click', route: 'ax', element: `[${el}] Button "Eliminar"` }], state: { app: APP, ...WIN, text: '' } }
    }
    return {}
  })
  try {
    await mac('mac_ui').run({ app: 'Correo Web', full: true }, w.ctx)
    const args = { app: 'Correo Web', element: 12, efecto: 'borrar', para_que: 'Eliminar la factura de marzo' }
    const action = await mac('mac_click').describe(args, w.ctx)
    const said = await mac('mac_click').run(args, { ...w.ctx, action }).then(() => 'pulsó', (e: Error) => e.message)
    assert.deepEqual(pressed, [], 'nothing is pressed in a state of the app the agent never read')
    // What it is told: the [12] it approved is gone, nothing was pressed, and the same-named control is [88] now.
    assert.match(said, /ya no está \(la interfaz cambió\)/)
    assert.match(said, /No pulsé nada/)
    assert.match(said, /\[88\]/)
  } finally {
    w.cleanup()
  }
})

/** A helper that keeps, as the real one does, its last reading of the app to say what changed since (Engine.state). */
function baselineEngine(slowHint = false) {
  let changed = false
  let baseline: string | undefined
  const reads: Record<string, any>[] = []
  fakeEngine((cmd, args) => {
    if (cmd === 'state') {
      reads.push(args)
      // The read that builds the hint, when the app takes long to read: it never answers.
      if (slowHint && changed) return new Promise(() => {})
      const now = changed
        ? '[80] Row "Contrato firmado" (seleccionada)\n[81] Row "Factura de marzo"\n[88] Button "Eliminar" (Press)'
        : '[10] Row "Factura de marzo" (seleccionada)\n[11] Row "Contrato firmado"\n[12] Button "Eliminar" (Press)'
      const text = args.full || baseline === undefined ? now : now === baseline ? '(sin cambios)' : now
      baseline = now
      return { app: APP, ...WIN, text }
    }
    if (cmd === 'describe') {
      if (args.element === 12 && !changed) return { app: APP, ...WIN, id: '12', role: 'AXButton', title: 'Eliminar', line: '[12] Button "Eliminar"' }
      return { app: APP, ...WIN }
    }
    if (cmd === 'act') {
      changed = true
      throw new EngineError('element 12 is gone (the UI changed); read the app state again', 'ref_not_found', 0)
    }
    return {}
  })
  return reads
}

test('mac_click: the read behind its hint takes no baseline, so the agent\'s next mac_ui shows what changed; and it is bounded', async () => {
  const w = makeWorld()
  const reads = baselineEngine()
  try {
    await mac('mac_ui').run({ app: 'Correo Web', full: true }, w.ctx)
    const args = { app: 'Correo Web', element: 12, efecto: 'borrar', para_que: 'Eliminar la factura de marzo' }
    const action = await mac('mac_click').describe(args, w.ctx)
    assert.match(await mac('mac_click').run(args, { ...w.ctx, action }).then(() => 'pulsó', (e: Error) => e.message), /\[88\]/)
    // The read the refusal asks for, as the agent asks it (no `full`): the rows as they are now, not «no changes».
    const next = String((await mac('mac_ui').run({ app: 'Correo Web' }, w.ctx)).content)
    assert.match(next, /\[80\] Row "Contrato firmado" \(seleccionada\)/)
    assert.doesNotMatch(next, /sin cambios/)
    // The hint's read asks the helper to stop its crawl soon.
    const hint = reads[1]!
    assert.ok(hint.full === true && typeof hint.budget === 'number' && hint.budget <= 1.5, JSON.stringify(hint))
  } finally {
    w.cleanup()
  }
  // An app the helper cannot read in time: the refusal comes without the hint, and does not wait for it.
  const slow = makeWorld()
  baselineEngine(true)
  try {
    await mac('mac_ui').run({ app: 'Correo Web', full: true }, slow.ctx)
    const args = { app: 'Correo Web', element: 12, efecto: 'borrar', para_que: 'Eliminar la factura de marzo' }
    const action = await mac('mac_click').describe(args, slow.ctx)
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<string>((resolve) => (timer = setTimeout(() => resolve('still waiting'), 15_000)))
    const said = await Promise.race([mac('mac_click').run(args, { ...slow.ctx, action }).then(() => 'pulsó', (e: Error) => e.message), late]).finally(() => clearTimeout(timer))
    assert.match(said, /ya no está/)
    assert.doesNotMatch(said, /\[88\]/)
  } finally {
    slow.cleanup()
  }
})

/** A helper that answers one request at a time, in the order they came, as the real one does; the read behind the hint takes `hintMs`. */
function inOrderEngine(hintMs: number) {
  let changed = false
  let baseline: string | undefined
  const said: string[] = []
  let queue: Promise<unknown> = Promise.resolve()
  const handle = async (cmd: string, args: Record<string, any>) => {
    if (cmd === 'state') {
      // The read behind the hint (the only one with a budget): an app slow to answer accessibility.
      if (args.budget !== undefined) await new Promise((r) => setTimeout(r, hintMs))
      const now = changed
        ? '[80] Row "Contrato firmado" (seleccionada)\n[81] Row "Factura de marzo"\n[88] Button "Eliminar" (Press)'
        : '[10] Row "Factura de marzo" (seleccionada)\n[11] Row "Contrato firmado"\n[12] Button "Eliminar" (Press)'
      const text = args.full || baseline === undefined ? now : now === baseline ? '(sin cambios)' : now
      baseline = now
      said.push(`${args.app ?? '(sin app)'} full=${!!args.full}`)
      return { app: APP, ...WIN, text }
    }
    if (cmd === 'describe') return args.element === 12 && !changed ? { app: APP, ...WIN, id: '12', role: 'AXButton', title: 'Eliminar', line: '[12] Button "Eliminar"' } : { app: APP, ...WIN }
    if (cmd === 'act') {
      changed = true
      throw new EngineError('element 12 is gone (the UI changed); read the app state again', 'ref_not_found', 0)
    }
    return {}
  }
  const eng: any = Object.assign(new EventEmitter(), {
    generation: 1, numbering: 1, startedAt: Date.now() - 10_000, info: { version: '1.0' }, lockPolicy: 'background',
    refreshProtectedInstallation() { return true }, follow() {}, async configure() {}, cancel() {}, stop() {}, restartIfIdle() { return false },
    call(cmd: string, args: Record<string, any>) {
      const r = queue.then(() => handle(cmd, structuredClone(args)))
      queue = r.catch(() => undefined)
      return r
    },
  })
  setMacEngine(eng)
  return said
}

/**
 * The agent reads the app, its click on [12] is refused (the row changed), and it reads the app again as the refusal
 * tells it, before the hint's read is answered: that read is queued after it, and still asks for the whole interface,
 * which shows what changed. `clickApp` and `nextApp`: how mac_click and the next mac_ui name the app (or not at all).
 */
async function readAgain(hintMs: number, clickApp: string | undefined, nextApp: string) {
  const w = makeWorld()
  const said = inOrderEngine(hintMs)
  try {
    await mac('mac_ui').run({ app: 'Correo Web', full: true }, w.ctx)
    const args = { ...(clickApp ? { app: clickApp } : {}), element: 12, efecto: 'borrar', para_que: 'Eliminar la factura de marzo' }
    const action = await mac('mac_click').describe(args, w.ctx)
    assert.match(await mac('mac_click').run(args, { ...w.ctx, action }).then(() => 'pulsó', (e: Error) => e.message), /ya no está/)
    const next = String((await mac('mac_ui').run({ app: nextApp }, w.ctx)).content)
    const how = `${hintMs} ms, click ${clickApp ?? '(sin app)'}, then ${nextApp}: ${said.join(' | ')}`
    assert.match(next, /\[80\] Row "Contrato firmado" \(seleccionada\)/, how)
    assert.doesNotMatch(next, /sin cambios/, how)
  } finally {
    w.cleanup()
  }
}

test('mac_click: a hint read slower than the refusal waits for, on a helper that answers one request at a time, still leaves the agent\'s next mac_ui whole', async () => {
  for (const hintMs of [1_500, 3_000]) await readAgain(hintMs, 'Correo Web', 'Correo Web')
})

test('mac_click: the same when the click and the next mac_ui name the app by its name and by its bundle id, or the click names none', async () => {
  for (const [clickApp, nextApp] of [
    ['Correo Web', 'com.example.correo'],
    ['com.example.correo', 'Correo Web'],
    [undefined, 'Correo Web'],
    [undefined, 'com.example.correo'],
  ] as const)
    await readAgain(1_500, clickApp, nextApp)
})

test('mac_scroll sends the requested direction and page count to the selected application', async () => {
  const w = makeWorld()
  const seen: Record<string, any>[] = []
  const state = { app: APP, ...WIN, text: '[2] AXScrollArea' }
  fakeEngine((cmd, args) => {
    if (cmd === 'state') return state
    if (cmd === 'act') {
      seen.push(args)
      return { ok: true, steps: [{ action: 'scroll', route: 'ax' }], state }
    }
    return {}
  })
  try {
    const args = { app: APP.name, direction: 'down', pages: 2 }
    const action = await mac('mac_scroll').describe(args, w.ctx)
    await mac('mac_scroll').run(args, { ...w.ctx, action })
    assert.equal(seen.length, 1)
    assert.equal(seen[0]!.app, APP.name)
    assert.equal(seen[0]!.steps[0].direction, 'down')
    assert.equal(seen[0]!.steps[0].pages, 2)
  } finally { w.cleanup() }
})
