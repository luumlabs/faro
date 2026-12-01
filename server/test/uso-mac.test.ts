import { after, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Db } from '../src/db.ts'
import { Policy, isMoney } from '../src/gate/policy.ts'
import { MacEngine, setMacEngine, computerTools, toScreen } from '../src/tools/computer.ts'
import { macTools } from '../src/tools/mac.ts'
import type { Tool } from '../src/tools/types.ts'
import { waitFor } from './support/wait.ts'

/*
 * Computer use (docs/jueces/17-computer-use-codex.md): the resident engine's protocol, the gate's view of each
 * step (judged from the element the app reports, not from the model's words), Esc, «Tomar el control», and
 * screenshot coordinates. The helper is a fake that speaks the same JSON lines as `macctl serve`.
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

/** `mode` 'ask' is «Pregúntame antes», for the tests about that mode; otherwise the stand-in app is unconfigured («Automático»). */
function setup(env: Record<string, string> = {}, mode?: 'ask') {
  const engine = new SpyEngine(env)
  engines.push(engine)
  setMacEngine(engine)
  const stopped: string[] = []
  const activity: string[] = []
  const notices: any[] = []
  const controller = new AbortController()
  const ctx: any = {
    app: {
      db: { setting: (k: string, fallback: unknown) => (k === 'autonomy' && mode ? mode : fallback) },
      runtime: { stop: (c: string) => stopped.push(c) },
      activity: { add: (_a: string, _k: string, text: string) => activity.push(text) },
      notifications: { send: (n: any) => notices.push(n) },
    },
    agent: { id: 'agt_manos', name: 'Manos' },
    conversationId: `cnv_${Math.random().toString(36).slice(2)}`,
    runId: `run_${Math.random().toString(36).slice(2)}`,
    signal: controller.signal,
    tainted: false,
  }
  const done = () => {
    engine.stop()
    setMacEngine(undefined)
  }
  return { engine, ctx, stopped, activity, notices, controller, done }
}

const tool = (name: string) => computerTools.find((t) => t.name === name) as Tool<any>

test('mac tools: the registry still exposes the names the app and the prompt know', () => {
  const names = macTools.map((t) => t.name)
  for (const n of ['mac_apps', 'mac_open_app', 'mac_ui', 'mac_screenshot', 'mac_click', 'mac_press', 'mac_set_text', 'mac_keyboard', 'mac_menu', 'mac_scroll', 'mac_actions', 'mac_handoff'])
    assert.ok(names.includes(n), n)
})

test('engine: one resident process answers requests and reports events', async () => {
  const { engine, done } = setup()
  const events: any[] = []
  engine.on('event', (e) => events.push(e))
  const a = await engine.call<any>('pid')
  const b = await engine.call<any>('pid')
  assert.equal(a.pid, b.pid, 'the same process serves both requests')
  assert.ok(events.some((e) => e.event === 'ready'))
  await assert.rejects(engine.call('nope'), (e: any) => e.code === 'usage')
  done()
})

test('engine: a request that hangs is cut off and the next one gets a fresh process', async () => {
  const { engine, done } = setup()
  const first = await engine.call<any>('pid')
  await assert.rejects(engine.call('act', { steps: [{ action: 'type', text: 'hang' }] }, 300), /no respondió a tiempo/)
  const second = await engine.call<any>('pid')
  assert.notEqual(first.pid, second.pid)
  // A crash fails what was pending, and the next call starts it again.
  await assert.rejects(engine.call('crash'), /reinició/)
  assert.ok((await engine.call<any>('pid')).pid)
  done()
})

test('engine: a helper cut off for not answering gets SIGTERM first (it gives her clipboard back), and SIGKILL only if it stays', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-term-'))
  try {
    for (const ignore of [false, true]) {
      const file = join(dir, ignore ? 'stuck' : 'polite')
      const { engine, done } = setup({ FAKE_TERM_FILE: file, ...(ignore ? { FAKE_TERM_IGNORE: '1' } : {}) })
      engine.killAfterMs = 150
      const first = await engine.call<any>('pid')
      await assert.rejects(engine.call('act', { steps: [{ action: 'type', text: 'hang' }] }, 300), /no respondió a tiempo/)
      // The signal that lets the helper restore the clipboard arrived: a SIGKILL straight away would never write this.
      await waitFor(() => existsSync(file), { what: 'the helper to be told SIGTERM' })
      // It ends either way: by itself, or by the SIGKILL that follows the grace period.
      await waitFor(() => { try { process.kill(first.pid, 0); return false } catch { return true } }, { what: 'the helper to end' })
      done()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('gate: a step is judged from what the agent declares it does, on the element the app reports', async () => {
  const { ctx, done } = setup()
  const click = tool('mac_click')
  const save = await click.describe({ element: 1, efecto: 'navegar', para_que: 'Guardar el documento' }, ctx)
  assert.deepEqual([save.category, save.tier, save.title], ['mac', 1, 'Guardar el documento'])
  assert.match(save.details.Paso!, /Guardar/)
  assert.equal(save.app, 'com.apple.TextEdit')
  // Paying is always asked, with Face ID.
  const pay = await click.describe({ element: 2, efecto: 'pagar', para_que: 'Pagar el pedido' }, ctx)
  assert.deepEqual([pay.category, pay.tier], ['payments', 3])
  assert.ok(isMoney(pay))
  const send = await click.describe({ element: 3, efecto: 'enviar', para_que: 'Enviar el mensaje' }, ctx)
  assert.deepEqual([send.category, send.tier], ['mac_sensitive', 2])
  const del = await click.describe({ element: 6, efecto: 'borrar', para_que: 'Borrar la nota' }, ctx)
  assert.equal(del.tier, 2)
  assert.match(del.details.Efecto!, /Borra/)
  // A press with no declared effect is refused with what to add.
  await assert.rejects(async () => click.describe({ element: 1 }, ctx), /Falta «efecto»/)
  // The person's mail is a sensitive app: any action there is tier 2, whatever is declared.
  const mail = await click.describe({ app: 'Mail', element: 1, efecto: 'navegar', para_que: 'Abrir el correo' }, ctx)
  assert.deepEqual([mail.category, mail.tier], ['mac_sensitive', 2])
  done()
})

test('gate: passwords, cards and codes are never typed; protected apps are refused before acting', async () => {
  // «Pregúntame antes»: its wording for a protected app («está protegida»); «Automático» refuses it too, in other words.
  const { ctx, engine, done } = setup({}, 'ask')
  await assert.rejects(async () => tool('mac_set_text').describe({ element: 4, text: 'hunter2' }, ctx), /contraseña/)
  await assert.rejects(async () => tool('mac_keyboard').describe({ text: 'La tarjeta es 4242 4242 4242 4242' }, ctx), /tarjeta/)
  await assert.rejects(async () => tool('mac_keyboard').describe({ text: 'mi contraseña es: abc123' }, ctx), /contraseña/)
  await assert.rejects(async () => tool('mac_click').describe({ app: 'Llaves', element: 1 }, ctx), /protegida/)
  assert.ok(!engine.calls.some((c) => c.cmd === 'act'), 'nothing was operated')
  done()
})

test('gate: a batch carries one declared effect and lists every step for the approval', async () => {
  const { ctx, done } = setup()
  const a = await tool('mac_actions').describe({ steps: [{ action: 'set_value', element: 5, value: 'Ana' }, { action: 'click', element: 2 }], efecto: 'pagar', para_que: 'Rellenar y pagar el pedido' }, ctx)
  assert.deepEqual([a.category, a.tier], ['payments', 3])
  assert.match(a.details.Pasos!, /1\. Poner «Ana»/)
  assert.match(a.details.Pasos!, /2\. Pulsar «Pagar ahora»/)
  // Only typing: no word needed.
  assert.equal((await tool('mac_actions').describe({ steps: [{ action: 'set_value', element: 5, value: 'Ana' }] }, ctx)).tier, 1)
  await assert.rejects(async () => tool('mac_actions').describe({ steps: [{ action: 'fly' }] }, ctx), /Paso desconocido/)
  done()
})

test('automatic mode: Mac steps run unasked, except money', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-mac-'))
  const db = new Db(dir)
  db.setSetting('autonomy', 'auto')
  const policy = new Policy(db)
  const base = { tool: 'mac_click', title: '', details: {} }
  assert.equal(policy.evaluate('a', { ...base, category: 'mac', tier: 1 }, true).effect, 'allow')
  assert.equal(policy.evaluate('a', { ...base, category: 'mac_sensitive', tier: 2 }, false).effect, 'allow')
  assert.equal(policy.evaluate('a', { ...base, category: 'mac_sensitive', tier: 2 }, true).effect, 'allow')
  assert.equal(policy.evaluate('a', { ...base, category: 'payments', tier: 3 }, false).effect, 'ask')
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

test('acting: steps carry the run as session and the agent name; the new state comes back', async () => {
  const { ctx, engine, done } = setup()
  const r = await tool('mac_keyboard').run({ app: 'TextEdit', text: 'Hola', combo: 'Return' }, ctx)
  const sent = engine.last('act')
  assert.equal(sent.session, ctx.runId)
  assert.equal(sent.conversationId, ctx.conversationId, 'actions retain exact conversation ownership for the live cursor')
  assert.equal(sent.agent, 'Manos')
  assert.deepEqual(sent.steps.map((s: any) => s.action), ['type', 'key'])
  assert.match(r.content, /Cambios desde la última lectura/)
  assert.equal(r.tainted, true)
  done()
})

test('legacy app inventory and both screenshot routes obey the native schema', async () => {
  const {ctx,engine,done}=setup({FAKE_NO_AX:'1'})
  try {
    const apps=await tool('mac_apps').run({},ctx)
    assert.match(apps.content,/TextEdit/)
    assert.deepEqual(engine.last('apps'),{})
    const full=await tool('mac_screenshot').run({},ctx)
    assert.equal(full.images?.length,1)
    assert.equal(engine.last('screenshot').conversationId,undefined)
    const window=await tool('mac_screenshot').run({app:'TextEdit'},ctx)
    assert.equal(window.images?.length,1)
    assert.equal(engine.last('screenshot').app,'TextEdit')
    assert.equal(engine.last('screenshot').conversationId,undefined)
    // The strict fake reproduces Serve.legacy rather than accepting arbitrary transport fields.
    await assert.rejects(engine.call('apps',{conversationId:ctx.conversationId}),/unknown option 'conversationId'/)
    await assert.rejects(engine.call('screenshot',{conversationId:ctx.conversationId}),/unknown option 'conversationId'/)
  } finally { done() }
})

test('coordinates are pixels of the last screenshot of that app', async () => {
  const { ctx, engine, done } = setup()
  assert.throws(() => toScreen(ctx, 'TextEdit', 10, 10), /captura/)
  const seen = await tool('mac_ui').run({ app: 'TextEdit', screenshot: true }, ctx)
  assert.equal(seen.images?.length, 1)
  await tool('mac_click').run({ app: 'TextEdit', x: 40, y: 60 }, ctx)
  const step = engine.last('act').steps[0]
  // origin (100, 200) + pixels / scale 2
  assert.deepEqual([step.x, step.y], [120, 230])
  done()
})

test('x/y go through the last image the conversation was given: a later screen capture maps them, a later other app leaves them to the app\'s own', async () => {
  const { ctx, engine, done } = setup()
  try {
    await tool('mac_ui').run({ app: 'TextEdit', screenshot: true }, ctx) // its window: origin (100, 200), scale 2
    await tool('mac_click').run({ app: 'TextEdit', x: 40, y: 60 }, ctx)
    // Pixels of that window's capture: the helper is told which window, where it was, to press nothing once it moved.
    assert.deepEqual(engine.last('act').steps[0].pictured, { id: 77, x: 100, y: 200 })
    await tool('mac_screenshot').run({}, ctx) // the whole screen, scale 1
    await tool('mac_click').run({ app: 'TextEdit', x: 700, y: 400 }, ctx)
    const step = engine.last('act').steps[0]
    assert.deepEqual([step.x, step.y], [700, 400], 'pixels of the newer screen capture, not of the older TextEdit one (450, 400)')
    assert.equal(step.pictured, undefined)
    // A later picture of another app's window: the step names TextEdit, so its own capture places the pixels (comparing
    // two windows and pressing in the first works), and the helper is told which window it was.
    await tool('mac_ui').run({ app: 'TextEdit', screenshot: true }, ctx)
    await tool('mac_screenshot').run({ app: 'Safari' }, ctx)
    await tool('mac_click').run({ app: 'TextEdit', x: 40, y: 60 }, ctx)
    const placed = engine.last('act').steps[0]
    assert.deepEqual([placed.x, placed.y], [120, 230])
    assert.deepEqual(placed.pictured, { id: 77, x: 100, y: 200 })
    // The model cannot say which window its pixels are of: only Faro does.
    await tool('mac_actions').run({ app: 'Safari', steps: [{ action: 'click', x: 10, y: 10, pictured: { id: 1, x: 0, y: 0 } }] }, ctx)
    assert.deepEqual(engine.last('act').steps[0].pictured, { id: 77, x: 100, y: 200 })
  } finally { done() }
})

test('Esc: the person stops the whole run, and the step says so', async () => {
  const { ctx, stopped, activity, done } = setup()
  await assert.rejects(tool('mac_click').run({ app: 'TextEdit', element: 99 }, ctx), /paró el control/)
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(stopped, [ctx.conversationId])
  assert.ok(activity.some((t) => /Esc/.test(t)))
  done()
})

test('stopping the run cancels what the engine is doing', async () => {
  // «Pregúntame antes», the mode a MacEngine starts in: in another one the tool starts a new helper (MacEngine.follow)
  // and the writes watched below would be the first one's.
  const { ctx, engine, controller, done } = setup({}, 'ask')
  const writes: string[] = []
  await engine.call('pid')
  const proc = (engine as any).proc
  const write = proc.stdin.write.bind(proc.stdin)
  proc.stdin.write = (s: string) => (writes.push(s), write(s))
  const run = tool('mac_keyboard').run({ app: 'TextEdit', text: 'hang' }, ctx).catch((e: Error) => e)
  await new Promise((r) => setTimeout(r, 30))
  controller.abort()
  const cancel = writes.map((w) => JSON.parse(w)).find((w) => w.cmd === 'cancel')
  assert.ok(cancel)
  // Named: the helper stops this run (also an act of it still queued), never another run that happened to act last.
  assert.equal(cancel.args.session, ctx.runId)
  engine.stop()
  await run
  done()
})

test('a Stop that lands while the action is still being prepared never reaches the Mac', async () => {
  const { ctx, engine, controller, done } = setup()
  // The helper's configuration is slow (a cold helper): the Stop fires in the middle of it, before the action registers
  // its abort listener.
  let open!: () => void
  const gate = new Promise<void>((resolve) => (open = resolve))
  ;(engine as any).configure = () => gate
  const run = tool('mac_keyboard').run({ app: 'TextEdit', text: 'hola' }, ctx).then(() => undefined, (e: Error) => e)
  controller.abort()
  open()
  assert.ok(await run, 'the step ends with the Stop')
  assert.equal(engine.calls.filter((c) => c.cmd === 'act').length, 0, 'nothing was sent to the Mac after the Stop')
  done()
})

test('an action that runs longer than the idle time keeps the Mac its own: another conversation waits for it', async () => {
  const { ctx, engine, controller, done } = setup()
  const other = new AbortController()
  const bCtx = { ...ctx, conversationId: `cnv_${Math.random().toString(36).slice(2)}`, runId: `run_${Math.random().toString(36).slice(2)}`, signal: other.signal }
  const acts = () => engine.calls.filter((c) => c.cmd === 'act').length
  // Only the clock is faked: the idle time (30 s) passes while A's action is still running.
  mock.timers.enable({ apis: ['Date'] })
  try {
    const a = tool('mac_keyboard').run({ app: 'TextEdit', text: 'hang' }, ctx).catch((e: Error) => e)
    await waitFor(() => acts() === 1, { what: 'the first action to reach the helper' })
    mock.timers.tick(40_000)
    const b = tool('mac_keyboard').run({ app: 'TextEdit', text: 'listo' }, bCtx).catch((e: Error) => e)
    // The second one is waiting for its turn (it polls every 500 ms): a real wait, a negative cannot be waited for by a condition.
    await new Promise((r) => setTimeout(r, 700))
    assert.equal(acts(), 1, 'the second conversation did not take the Mac while the first action ran')
    // The first one stops: the Mac is free, and the second one goes on.
    controller.abort()
    const result: any = await b
    assert.match(String(result.content ?? result), /Hecho/)
    assert.equal(acts(), 2)
    engine.stop()
    await a
  } finally {
    mock.timers.reset()
    done()
  }
})

test('with the protected access installed, a read holds the Mac only while it runs: the idle time counts from its end', async () => {
  const { ctx, engine, done } = setup({ FAKE_PROTECTED: '1' })
  // This Mac's own installation is not what the test is about: the fake says it is installed.
  ;(engine as any).refreshProtectedInstallation = () => true
  // The desktop grants each run's scope (services/protected-access.ts): here it always does.
  ctx.app.bridge = { call: async () => ({}) }
  const bCtx = { ...ctx, conversationId: `cnv_${Math.random().toString(36).slice(2)}`, runId: `run_${Math.random().toString(36).slice(2)}` }
  const acts = () => engine.calls.filter((c) => c.cmd === 'act').length
  // Only the clock is faked: the read itself takes milliseconds, then the idle time passes.
  mock.timers.enable({ apis: ['Date'] })
  let b: Promise<unknown> | undefined
  try {
    await tool('mac_ui').run({ app: 'TextEdit' }, ctx)
    assert.equal(engine.info.protectedAccess?.installed, true)
    mock.timers.tick(31_000)
    b = tool('mac_keyboard').run({ app: 'TextEdit', text: 'listo' }, bCtx).catch((e: Error) => e)
    // Bounded by the real clock (waitFor reads Date, which is faked here).
    const deadline = performance.now() + 5000
    while (acts() === 0 && performance.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    assert.equal(acts(), 1, 'the other conversation acts once the idle time after the read has passed')
    const result: any = await b
    assert.match(String(result.content ?? result), /Hecho/)
  } finally {
    // Never left waiting: past any hold, the second conversation is let through and the test ends either way.
    mock.timers.tick(600_000)
    await b
    mock.timers.reset()
    done()
  }
})

test('a number [N] read before the helper restarted is not sent to the new one: the agent is told to read again', async () => {
  const { ctx, engine, done } = setup()
  const acts = () => engine.calls.filter((c) => c.cmd === 'act').length
  try {
    await tool('mac_ui').run({ app: 'TextEdit' }, ctx)
    await tool('mac_click').run({ app: 'TextEdit', element: 1 }, ctx)
    assert.equal(acts(), 1)
    // The helper restarts (a change of mode, a grant): its numbers start again at 1, whoever reads the app next.
    engine.stop()
    await assert.rejects(tool('mac_click').run({ app: 'TextEdit', element: 1 }, ctx), /se reinició desde tu última lectura/)
    await assert.rejects(tool('mac_set_text').run({ app: 'TextEdit', element: 5, text: 'x' }, ctx), /se reinició desde tu última lectura/)
    assert.equal(acts(), 1, 'the old number never reached the new helper')
    // Steps that name no number are not affected, and reading again gives numbers that work.
    await tool('mac_keyboard').run({ app: 'TextEdit', text: 'hola' }, ctx)
    await tool('mac_ui').run({ app: 'TextEdit' }, ctx)
    await tool('mac_click').run({ app: 'TextEdit', element: 1 }, ctx)
    assert.equal(acts(), 3)
    // A conversation that never read the app has no numbers of an older helper to be told about.
    const other = { ...ctx, conversationId: `cnv_${Math.random().toString(36).slice(2)}`, runId: `run_${Math.random().toString(36).slice(2)}` }
    await tool('mac_click').run({ app: 'TextEdit', element: 1 }, other)
    assert.equal(acts(), 4)
  } finally { done() }
})

test('mac_handoff: the person gets the Mac and the agent waits for «Devolver el control»', async () => {
  const { ctx, notices, done } = setup()
  const r = await tool('mac_handoff').run({ reason: 'auto: escribe tu contraseña de administrador' }, ctx)
  assert.match(r.content, /devolvió el control/)
  assert.equal(notices[0].urgency, 'high')
  done()
})

test('mac_handoff: a failed notification does not orphan the native lease', async () => {
  const { ctx, engine, done } = setup()
  ctx.app.notifications.send = () => { throw new Error('notification DB unavailable') }
  try {
    const result = await tool('mac_handoff').run({ reason: 'auto: escribe el código' }, ctx)
    assert.match(result.content, /devolvió el control/)
    assert.equal(engine.calls.filter((c) => c.cmd === 'handoff').length, 1)
  } finally { done() }
})

test('mac_handoff: a handback only resumes its own conversation; stale/global events do not release it', async () => {
  const { engine, ctx, done } = setup()
  const other = { ...ctx, conversationId: `${ctx.conversationId}_other`, runId: `${ctx.runId}_other`, signal: new AbortController().signal }
  let returnedFirst = false
  let returnedOther = false
  const first = tool('mac_handoff').run({ reason: 'Escribe el código' }, ctx).then(() => { returnedFirst = true })
  const second = tool('mac_handoff').run({ reason: 'Revisa esta ventana' }, other).then(() => { returnedOther = true })
  for (let i = 0; i < 100 && engine.calls.filter((c) => c.cmd === 'handoff').length < 2; i++) await new Promise((r) => setTimeout(r, 5))
  const calls = engine.calls.filter((c) => c.cmd === 'handoff')
  assert.equal(calls.length, 2)
  assert.notEqual(calls[0]!.args.handoffId, calls[1]!.args.handoffId)
  engine.emit('event', { event: 'handback' })
  engine.emit('event', { event: 'handback', handoffId: 'old-handoff' })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(returnedFirst, false)
  assert.equal(returnedOther, false)
  engine.emit('event', { event: 'handback', handoffId: calls[0]!.args.handoffId })
  await first
  assert.equal(returnedFirst, true)
  assert.equal(returnedOther, false)
  engine.emit('event', { event: 'handback', handoffId: calls[1]!.args.handoffId })
  await second
  done()
})

test('mac_handoff: a helper that restarts while she has the Mac is told again, before any other agent acts there', async () => {
  const { engine, ctx, done } = setup()
  const other = { ...ctx, conversationId: `${ctx.conversationId}_other`, runId: `${ctx.runId}_other`, signal: new AbortController().signal }
  const handoffs = () => engine.calls.filter((c) => c.cmd === 'handoff')
  const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5)) }
  const waiting = tool('mac_handoff').run({ reason: 'Escribe tu contraseña' }, ctx)
  await until(() => handoffs().length === 1)
  const lease = handoffs()[0]!.args.handoffId
  try {
    // The helper dies (a crash, a hang it was killed for): its panel goes with it, and a new one comes up with it.
    await engine.call('crash').catch(() => undefined)
    await until(() => handoffs().length === 2)
    assert.equal(handoffs()[1]!.args.handoffId, lease)
    // Stopped for a change of mode, then another conversation's step: the new helper hears of her first.
    const seen = engine.calls.length
    engine.stop()
    await tool('mac_click').run({ app: 'TextEdit', element: 1 }, other).catch(() => undefined)
    const after = engine.calls.slice(seen).map((c) => c.cmd)
    assert.ok(after.includes('handoff'), after.join(', '))
    assert.ok(after.indexOf('handoff') < after.indexOf('act'), after.join(', '))
  } finally {
    engine.emit('event', { event: 'handback', handoffId: lease })
    assert.match((await waiting).content, /devolvió el control/)
    done()
  }
})

for (const reason of ['esc', 'button', 'server']) {
  test(`a ${reason} cancellation handles the existing Mac queue without blocking a later request`, async () => {
    const { ctx, engine, stopped, done } = setup()
    let checkedOwner = false
    ctx.app.runtime.isRunning = () => { checkedOwner = true; return true }
    const queued = { ...ctx, conversationId: ctx.conversationId + '_queued', runId: ctx.runId + '_queued', signal: new AbortController().signal }
    try {
      await tool('mac_keyboard').run({ app: 'TextEdit', text: 'first' }, ctx)
      const later = tool('mac_keyboard').run({ app: 'TextEdit', text: 'queued' }, queued).catch((error: Error) => error)
      await waitFor(() => checkedOwner, { what: 'the second run to wait for the Mac owner' })
      engine.emit('event', { event: 'cancelled', reason, session: ctx.runId })
      const result = await later
      const acts = () => engine.calls.filter((c) => c.cmd === 'act').length
      if (reason === 'server') {
        assert.match((result as any).content, /Hecho/)
        assert.equal(acts(), 2)
        assert.deepEqual(stopped, [])
      } else {
        assert.ok(result instanceof Error)
        assert.equal(acts(), 1, 'no queued input reached the helper after her Stop')
        assert.deepEqual(new Set(stopped), new Set([ctx.conversationId, queued.conversationId]))
      }
      const fresh = { ...ctx, conversationId: ctx.conversationId + '_fresh', runId: ctx.runId + '_fresh', signal: new AbortController().signal }
      // End the server-only successor's lease, which deliberately remains usable.
      if (reason === 'server') engine.emit('event', { event: 'cancelled', reason: 'server', session: queued.runId })
      assert.match((await tool('mac_keyboard').run({ app: 'TextEdit', text: 'fresh' }, fresh)).content, /Hecho/)
    } finally { done() }
  })
}
