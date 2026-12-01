import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/*
 * Her Mac is left as she had it when Faro's work there ends (tools/computer.ts tidyMac, agents/runtime.ts):
 *   - an app the agent started itself is asked to quit, never forced; one that stays (unsaved changes) is hidden;
 *   - only the very process it started (its pid and when it was launched go with the request): an app she quit and
 *     opened again is hers, and so is one she brought in front herself meanwhile;
 *   - an app she already had open, one she asked to see, and one she has in front are never touched;
 *   - not while she holds the Mac, a handoff waits for her, or a step waits for her permission;
 *   - it is code that does it, at the end of the run: the model is asked nothing and told nothing.
 * The helper is the fake that speaks `macctl serve`'s JSON lines (fixtures/fake-macctl.mjs).
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { MacEngine, setMacEngine, computerTools, tidyMac, nativeHandoffOwner } = await import('../src/tools/computer.ts')
const { setNativeHeld, nativeViewState } = await import('../src/services/native-view-state.ts')
const { healthProbes } = await import('../src/services/health.ts')
const { bus } = await import('../src/bus.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { Tool } from '../src/tools/types.ts'

healthProbes.macAccess = async () => ({ available: true, accessibility: true, screenRecording: true })

const FAKE = resolve(import.meta.dirname, 'fixtures/fake-macctl.mjs')

type Reply = { text?: string; calls?: { name: string; args: unknown }[] }
let script: (req: ChatRequest, n: number) => Reply = () => ({ text: 'ok' })
let asked = 0
PROVIDERS.push({
  id: 'fake-recoger',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const n = ++asked
    const r = script(req, n)
    yield { type: 'done', finishReason: r.calls ? 'tool_calls' : 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `c${n}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
} as any)

class Spy extends MacEngine {
  calls: { cmd: string; args: any }[] = []
  constructor(env: Record<string, string>) {
    super(() => process.execPath, () => env, [FAKE])
  }
  override call<T = any>(cmd: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    this.calls.push({ cmd, args })
    return super.call<T>(cmd, args, timeoutMs)
  }
  /** What was asked to quit, without which process of it (`asked` has that too). */
  quits() {
    return this.asked().map(({ pid: _pid, launched: _launched, ...rest }) => rest)
  }
  asked() {
    return this.calls.filter((c) => c.cmd === 'quit').map((c) => c.args)
  }
}

const cleanup: (() => void)[] = []
after(() => {
  cleanup.forEach((f) => f())
  setMacEngine(undefined)
})

/** A server that may drive «the Mac» (the fake helper), where she already has Notas open. */
function setup(env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-recoger-'))
  const app = new App({ dataDir: dir, realMac: true })
  app.db.setSetting('autonomy', 'auto')
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-recoger', model: 'm', reasoning: 'off' } as any)
  const engine = new Spy({ FAKE_RUNNING: 'Notas', MACCTL_SECURE_TYPING: '1', ...env })
  setMacEngine(engine)
  const c = app.conversations.create(agent.id)
  const ctx: any = { app, agent, conversationId: c.id, runId: 'run_1', signal: new AbortController().signal, depth: 0, tainted: false }
  cleanup.push(() => {
    engine.stop()
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  const mac = (name: string) => computerTools.find((t) => t.name === name) as Tool<any>
  return { app, agent, engine, ctx, mac, conversationId: c.id }
}

const finished = (conversationId: string) =>
  new Promise<void>((done) => {
    const off = bus.subscribe((e) => {
      if (e.type !== 'run.finished' || e.conversationId !== conversationId) return
      off()
      done()
    })
  })
async function until(check: () => boolean, ms = 4000) {
  const end = Date.now() + ms
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 5))
  assert.ok(check(), 'timed out waiting')
}

test('what the agent started itself is put away; what she had open, asked to see or has in front is never touched', async () => {
  const { app, engine, ctx, mac, conversationId } = setup({ FAKE_UNSAVED: 'Pages', FAKE_FRONT: 'Mapas' })
  // Opened by a reading (the helper starts a closed app), by mac_open_app behind, and by a step.
  await mac('mac_ui').run({ app: 'Calculadora' }, ctx)
  assert.match((await mac('mac_open_app').run({ app: 'Pages' }, ctx)).content, /Pages abierta en segundo plano/)
  await mac('mac_click').run({ app: 'Mapas', element: 1 }, ctx)
  // Hers: already open, and used by the agent all the same.
  await mac('mac_ui').run({ app: 'Notas' }, ctx)
  assert.match((await mac('mac_open_app').run({ app: 'Notas' }, ctx)).content, /Notas ya estaba abierta/)
  // She asked to see it («abre Música»): it stays, though Faro started it. One opened behind and then asked for, too.
  await mac('mac_open_app').run({ app: 'Música', al_frente: true }, ctx)
  await mac('mac_ui').run({ app: 'Reloj' }, ctx)
  await mac('mac_open_app').run({ app: 'Reloj', al_frente: true }, ctx)
  assert.deepEqual(engine.quits(), [], 'nothing is put away while the work goes on')

  await tidyMac(app, conversationId)
  // «Faro está usando tu Mac» goes at once, and each app is asked to quit as ⌘Q would: never forced.
  assert.ok(engine.calls.some((c) => c.cmd === 'session' && c.args.op === 'end'))
  assert.deepEqual(engine.quits(), [
    { app: 'test.calculadora', wait: 3, tidy: true },
    { app: 'test.pages', wait: 3, tidy: true },
    { app: 'test.mapas', wait: 3, tidy: true },
  ])
  // Each by the process the agent started: its pid and when it was launched, as the helper said them.
  for (const q of engine.asked()) assert.ok(Number.isInteger(q.pid) && q.pid > 500 && q.launched > 1_700_000_000, JSON.stringify(q))
  assert.equal(new Set(engine.asked().map((q) => q.pid)).size, 3)
  // Calculadora quit; Pages asked about unsaved changes and was hidden; Mapas is in front of her and was left alone.
  const still = (await engine.call<any>('open', { app: 'Calculadora' })).launched
  assert.equal(still, true, 'it had quit: opening it again starts it')
  assert.equal((await engine.call<any>('open', { app: 'Pages' })).launched, false)
  assert.equal((await engine.call<any>('open', { app: 'Mapas' })).launched, false)
  // The window the conversation was last in is one she asked to see: its picture stays hers to look at.
  assert.equal(nativeViewState(app).targets.get(conversationId)?.app, 'Reloj')
  // Once put away, it is not done again.
  const before = engine.calls.length
  await tidyMac(app, conversationId)
  assert.equal(engine.calls.length, before)
})

test('only the very process the agent started is put away: an app she quit and opened again, or brought in front herself meanwhile, is hers', async () => {
  const { app, engine, ctx, mac, conversationId } = setup()
  for (const name of ['Calculadora', 'Pages', 'Mapas']) await mac('mac_ui').run({ app: name }, ctx)
  // Meanwhile she quits Pages and opens it again (her own work is in it now), and she clicks on Mapas and goes back
  // to what she was doing: neither is in front when the agent's work ends.
  await engine.call('her', { does: 'reopens', app: 'Pages' })
  await engine.call('her', { does: 'uses', app: 'Mapas' })
  await tidyMac(app, conversationId)
  // Mapas is not even asked: the helper told the server she brought it in front (`hers`), so it is hers from then on.
  assert.deepEqual(engine.quits(), ['test.calculadora', 'test.pages'].map((bundle) => ({ app: bundle, wait: 3, tidy: true })))
  // Only Calculadora was still the process Faro started and nobody's but Faro's.
  assert.equal((await engine.call<any>('open', { app: 'Calculadora' })).launched, true, 'it had quit: opening it again starts it')
  assert.equal((await engine.call<any>('open', { app: 'Pages' })).launched, false, 'another process of Pages: hers')
  assert.equal((await engine.call<any>('open', { app: 'Mapas' })).launched, false, 'she used it: hers')
})

test('an app opened before the helper restarted is still put away, unless she brought it in front (before or after the restart)', async () => {
  const state = join(mkdtempSync(join(tmpdir(), 'faro-recoger-state-')), 'state.json')
  const { app, engine, ctx, mac, conversationId } = setup({ FAKE_STATE: state })
  cleanup.push(() => rmSync(resolve(state, '..'), { recursive: true, force: true }))
  await mac('mac_ui').run({ app: 'Calculadora' }, ctx)
  await mac('mac_ui').run({ app: 'Pages' }, ctx)
  await mac('mac_ui').run({ app: 'Mapas' }, ctx)
  // She works in Pages with the first helper, which tells the server; then a change of mode or a hung request ends
  // it, and the next call starts another one that never saw the apps start.
  await engine.call('her', { does: 'uses', app: 'Pages' })
  const first = engine.generation
  engine.stop()
  await mac('mac_ui').run({ app: 'Reloj' }, ctx)
  assert.equal(engine.generation, first + 1, 'a new helper started')
  // She brings Mapas in front with the new helper.
  await engine.call('her', { does: 'uses', app: 'Mapas' })
  await tidyMac(app, conversationId)
  // Calculadora was opened by the first helper and nobody touched it: it is put away too. Pages and Mapas are hers.
  assert.deepEqual(engine.quits().map((q) => q.app).sort(), ['test.calculadora', 'test.reloj'])
  assert.equal((await engine.call<any>('open', { app: 'Calculadora' })).launched, true, 'it had quit')
  assert.equal((await engine.call<any>('open', { app: 'Pages' })).launched, false, 'hers')
})

test('nothing is put away while she holds the Mac or a handoff waits for her: it is when a later turn ends', async () => {
  const { app, engine, ctx, mac, conversationId } = setup()
  await mac('mac_ui').run({ app: 'Calculadora' }, ctx)
  setNativeHeld(app, conversationId)
  await tidyMac(app, conversationId)
  assert.deepEqual(engine.quits(), [])
  assert.ok(!engine.calls.some((c) => c.cmd === 'session'), 'the banner is hers to see while she drives')
  setNativeHeld(app, undefined)
  nativeHandoffOwner(conversationId, 'handoff_1')
  await tidyMac(app, conversationId)
  assert.deepEqual(engine.quits(), [])
  // (The handoff ends when she gives the Mac back: the helper's «handback».)
  engine.emit('event', { event: 'handback', handoffId: 'handoff_1' })
  assert.equal(nativeViewState(app).targets.get(conversationId)?.app, 'Calculadora')
  await tidyMac(app, conversationId)
  assert.deepEqual(engine.quits(), [{ app: 'test.calculadora', wait: 3, tidy: true }])
  // The window the conversation was working in is gone: it has no picture of the Mac left to show.
  assert.equal(nativeViewState(app).targets.get(conversationId), undefined)
})

test('her Esc is «hands off»: what the agent had opened stays as it is', async () => {
  const { app, engine, ctx, mac, conversationId } = setup()
  await mac('mac_ui').run({ app: 'Calculadora' }, ctx)
  // Element 99 of the fake: she presses Esc while the step runs.
  await assert.rejects(() => mac('mac_click').run({ app: 'Calculadora', element: 99 }, ctx))
  await tidyMac(app, conversationId)
  assert.deepEqual(engine.quits(), [])
})

test('the run that ends puts the Mac away by itself: the model is neither asked nor told, and a step waiting for her permission keeps its windows', async () => {
  const { app, engine, conversationId } = setup()
  const seen: ChatRequest[] = []
  script = (req, n) => {
    seen.push(req)
    return n === 1 ? { calls: [{ name: 'mac_ui', args: { app: 'Calculadora' } }] } : { text: 'Son 42.' }
  }
  asked = 0
  const done = finished(conversationId)
  app.runtime.send(conversationId, { text: 'cuánto es 6 por 7, con la calculadora', source: 'mac' })
  await done
  await until(() => engine.quits().length === 1)
  assert.deepEqual(engine.quits(), [{ app: 'test.calculadora', wait: 3, tidy: true }])
  // Nothing about it reached the model: it was asked twice (the step, the answer), it has no tool for it, and
  // putting the app away left no message in the conversation, shown or hidden.
  assert.equal(seen.length, 2)
  assert.deepEqual(seen[0]!.tools?.map((t) => t.name).filter((name) => name.startsWith('mac_')), ['mac_apps', 'mac_open_app', 'mac_ui', 'mac_screenshot', 'mac_click', 'mac_press', 'mac_set_text', 'mac_keyboard', 'mac_scroll', 'mac_menu', 'mac_actions', 'mac_handoff', 'mac_code', 'mac_find_files'])
  assert.deepEqual(app.conversations.messages(conversationId, { includeHidden: true }).map((m) => m.role), ['user', 'assistant', 'tool', 'assistant'])

  // A permission pending in the conversation: the same windows go on with her yes.
  script = (_req, n) => (n === 1 ? { calls: [{ name: 'mac_ui', args: { app: 'Reloj' } }] } : { text: 'Listo.' })
  asked = 0
  const real = app.approvals.list.bind(app.approvals)
  ;(app.approvals as any).list = (status?: string) => (status === 'pending' ? [{ id: 'apr_x', conversationId, status: 'pending' }] : real(status as any))
  const again = finished(conversationId)
  app.runtime.send(conversationId, { text: 'y ahora mira el reloj', source: 'mac' })
  await again
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(engine.quits().length, 1, 'nothing more was put away')
  ;(app.approvals as any).list = real
  // Her yes started a turn; when it ends, what waited is put away.
  script = () => ({ text: 'Hecho.' })
  asked = 0
  const last = finished(conversationId)
  app.runtime.send(conversationId, { text: 'vale', source: 'mac' })
  await last
  await until(() => engine.quits().length === 2)
  assert.deepEqual(engine.quits()[1], { app: 'test.reloj', wait: 3, tidy: true })
})

test('an app one conversation started and another then works in is not put away under it (A086)', async () => {
  const { app, agent, engine, ctx, mac, conversationId } = setup()
  const other = app.conversations.create(agent.id)
  const ctx2: any = { ...ctx, conversationId: other.id, runId: 'run_2' }
  // C opens Calculadora; D, another chat, then clicks in it.
  await mac('mac_ui').run({ app: 'Calculadora' }, ctx)
  await mac('mac_click').run({ app: 'Calculadora', element: 1 }, ctx2)
  // C's work ends first: what D is using is not asked to quit.
  await tidyMac(app, conversationId)
  assert.deepEqual(engine.quits(), [], 'D is working in it')
  // D started nothing, but took it over: it is put away when D's work ends.
  await tidyMac(app, other.id)
  assert.deepEqual(engine.quits(), [{ app: 'test.calculadora', wait: 3, tidy: true }])
})

test('a new turn that starts while the apps are being put away keeps the ones still left (A086)', async () => {
  const { app, engine, ctx, mac, conversationId } = setup()
  for (const name of ['Calculadora', 'Pages']) await mac('mac_ui').run({ app: name }, ctx)
  let running = false
  const call = engine.call.bind(engine)
  engine.call = ((cmd: string, args: any, timeoutMs?: number) => {
    const r = call(cmd, args, timeoutMs)
    // Her quick follow-up starts a turn of this conversation as soon as the first app is asked to quit.
    if (cmd === 'quit') running = true
    return r
  }) as any
  ;(app.runtime as any).isRunning = (id: string) => id === conversationId && running
  await tidyMac(app, conversationId)
  assert.deepEqual(engine.quits(), [{ app: 'test.calculadora', wait: 3, tidy: true }], 'the second one was left for the end of that turn')
  running = false
  await tidyMac(app, conversationId)
  assert.deepEqual(engine.quits(), [{ app: 'test.calculadora', wait: 3, tidy: true }, { app: 'test.pages', wait: 3, tidy: true }])
})

test('a picture the helper wrote is deleted when she takes the Mac in the middle of the reading and the reading is refused', async () => {
  const { app, engine, ctx, mac, conversationId } = setup()
  const call = engine.call.bind(engine)
  engine.call = (async (cmd: string, args: Record<string, unknown> = {}, timeoutMs?: number) => {
    const r = await call(cmd, args, timeoutMs)
    if (typeof args.out === 'string') setNativeHeld(app, conversationId) // she presses «Tomar el control» while it is in flight
    return r
  }) as typeof engine.call
  for (const [name, args] of [['mac_ui', { app: 'Calculadora', screenshot: true }], ['mac_screenshot', {}], ['mac_screenshot', { app: 'Calculadora' }]] as const) {
    setNativeHeld(app, undefined)
    const before = engine.calls.length
    await assert.rejects(() => mac(name).run(args as any, ctx), /control/i, name)
    const outs = engine.calls.slice(before).map((c) => c.args.out).filter((o): o is string => typeof o === 'string')
    assert.ok(outs.length > 0, name)
    for (const o of outs) assert.equal(existsSync(o), false, `${name}: ${o} was left in the temporary folder`)
  }
  setNativeHeld(app, undefined)
})
