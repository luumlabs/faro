import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { Tool } from '../src/tools/types.ts'

/*
 * What the new settings screen («Lo que concediste», ui/src/ajustes) leans on at the server's edge. Her rule: what
 * WIDENS what Faro or a paired device can do is hers to decide, on the Mac; what she removes really stops.
 *  - a closing grant between two agents is removed only from the Mac app; an opening is taken away from anywhere;
 *  - removing a routine or a planned check stops the run that belongs to it, and that run writes nothing back;
 *  - removing an agent revokes or removes everything that acted for it;
 *  - the list of standing collaboration permissions carries only live ones and only what a line says; the full
 *    diagnostic of the Mac's protected access is the Mac app's, a phone gets whether it works.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { QueueStore } = await import('../src/agents/queue-store.ts')
const { agentTools } = await import('../src/tools/agents.ts')
const { MacEngine, setMacEngine } = await import('../src/tools/computer.ts')
const { setLanguage } = await import('../src/i18n/index.ts')
const V = await import('../src/services/vigia.ts')
const R = await import('../src/services/rhythm.ts')
const { health } = await import('../src/services/health.ts')
// The check ui's list runs before it draws a standing permission (ui/src/ajustes/concedido.ts collabRow).
const { readableCollaborationPermission } = await import('../../ui/src/components/collaboration-model.ts')

// ── A model that waits until the test lets it answer, and stops when its turn is stopped ──

type Hold = { release: () => void; wait: Promise<void>; signal?: AbortSignal; calls: number }
const holds = new Map<string, Hold>()
PROVIDERS.push({
  id: 'concedido-test',
  label: 'Concedido test',
  auth: 'none',
  defaultBaseUrl: 'http://unused.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const hold = holds.get(req.agentId ?? '')
    if (hold) {
      hold.signal = req.signal
      hold.calls++
      const signal = req.signal
      await Promise.race([hold.wait, new Promise<void>((_, reject) => (signal?.aborted ? reject(signal.reason) : signal?.addEventListener('abort', () => reject(signal.reason), { once: true })))])
    }
    yield { type: 'done', finishReason: 'stop', message: { role: 'assistant', content: 'NADA' }, usage: { input: 1, output: 1, cachedInput: 0 } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const ADMIN = 'a'.repeat(32)
const KEY = 'k'.repeat(43)
const viaTsnet = () => ({ 'x-faro-proxy-key': KEY, 'x-faro-tailnet-user': 'lupe@example.com', 'x-faro-tailnet-node': 'faro-iphone.tail1234.ts.net', 'x-faro-tailnet-addr': '100.64.0.7', 'x-faro-via': 'tailscale' })
const listen = (server: Server): Promise<number> => new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
const tick = () => new Promise<void>((r) => setTimeout(r, 5))
async function until(check: () => boolean, ms = 4000) {
  const end = Date.now() + ms
  while (!check() && Date.now() < end) await tick()
  assert.ok(check(), 'timed out waiting')
}

after(() => setMacEngine(undefined))

async function fixture(t: any, opts: { paused?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-concedido-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('ui.language', 'es')
  setLanguage('es')
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('autonomy', 'ask')
  if (opts.paused) app.db.setSetting('paused', true)
  const make = (name: string, role = 'specialist') => app.agents.create({ template: 'research', name, role, provider: 'concedido-test', model: 'm', reasoning: 'off', tools: [] } as any)
  const faro = make('Faro', 'main')
  const ana = make('Ana')
  const luis = make('Luis')
  const handle = createApi(app, new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: KEY }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await listen(server)
  const call = async (method: string, path: string, o: { token?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...o.headers },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
  /** The Mac app. */
  const mac = (method: string, path: string, body?: unknown) => call(method, path, { token: ADMIN, body })
  /** A paired iPhone: its own device token, over the tailnet. */
  const phone = async () => {
    const start = await mac('POST', '/api/pair/start', { mode: 'tailscale' })
    const done = await call('POST', '/api/pair/complete', { headers: viaTsnet(), body: { secret: start.json.secret, name: 'iPhone de Lupe', platform: 'ios' } })
    assert.equal(done.status, 200)
    const token = done.json.token as string
    return (method: string, path: string, body?: unknown) => call(method, path, { token, headers: viaTsnet(), body })
  }
  const block = (agentId: string): Hold => {
    let release!: () => void
    const wait = new Promise<void>((r) => (release = r))
    const hold: Hold = { release, wait, calls: 0 }
    holds.set(agentId, hold)
    return hold
  }
  /** What waits or runs in the agents' queues, as kept on disk. */
  const queued = () => new QueueStore(app.db).all()
  /** What she was told, apart from «Nuevo dispositivo» (pairing the test's phone). */
  const told = () => app.notifications.list().filter((n) => n.kind !== 'connector')
  t.after(async () => {
    for (const a of [faro, ana, luis]) {
      holds.get(a.id)?.release()
      holds.delete(a.id)
    }
    app.collaboration.stop()
    for (const approval of app.approvals.list('pending')) app.approvals.expire(approval.id, 'stop')
    server.closeAllConnections()
    server.close()
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  return { app, faro, ana, luis, mac, phone, block, queued, told }
}

const ctxOf = (app: any, agent: any, conversationId: string, extra: Record<string, unknown> = {}) =>
  ({ app, agent, conversationId, runId: 'run_test', signal: new AbortController().signal, depth: 0, tainted: false, ...extra }) as any

// ── 1. Grants between agents ──

test('a closing grant between agents is removed only from the Mac app; a paired phone may only take an opening away', async (t) => {
  const { app, faro, ana, luis, mac, phone } = await fixture(t)
  const iphone = await phone()
  // What she granted when an agent asked her (agent_grant_request, through its card): written here as that writes it.
  const grant = (owner: { id: string }, peer: { id: string }, scope: string, mode: string) => app.broker.addGrant({ ownerAgentId: owner.id, peerAgentId: peer.id, scope, mode, createdBy: 'person' })

  // A closed route (a `none` grant): Faro can no longer consult Ana.
  assert.equal(app.broker.route(faro, ana, 'ask').ok, true)
  const closed = grant(ana, faro, 'ask', 'none')
  assert.equal(closed.mode, 'none')
  assert.equal(app.broker.route(faro, ana, 'ask').ok, false)

  // An opening…
  const opened = grant(ana, luis, 'task', 'write')
  assert.equal(app.broker.route(luis, ana, 'task').ok, true)
  // …and the phone may take it away.
  assert.equal((await iphone('DELETE', `/api/grants/${opened.id}`)).status, 200)
  assert.equal(app.broker.route(luis, ana, 'task').ok, false)

  // Removing the closing grant would open the route she closed: not from the phone. It stays closed.
  const reopen = await iphone('DELETE', `/api/grants/${closed.id}`)
  assert.equal(reopen.status, 403)
  assert.deepEqual(app.broker.grants().map((g) => g.id), [closed.id])
  assert.equal(app.broker.route(faro, ana, 'ask').ok, false)
  // From the Mac app she opens it again.
  assert.equal((await mac('DELETE', `/api/grants/${closed.id}`)).status, 200)
  assert.equal(app.broker.route(faro, ana, 'ask').ok, true)
  assert.equal((await iphone('DELETE', '/api/grants/grt_nadie')).status, 404)
})

test('an agent still gets a grant by asking her: agent_grant_request goes through its card, whatever device she answers on', async (t) => {
  const { app, ana, luis } = await fixture(t)
  const c = app.conversations.create(luis.id)
  const tool = agentTools.find((x) => x.name === 'agent_grant_request')! as Tool<any>
  const pending = tool.run({ agent: ana.name, scope: 'ask', mode: 'read', reason: 'Para saber qué tienda prefiere' }, ctxOf(app, luis, c.id))
  await until(() => app.approvals.list('pending').length === 1)
  assert.deepEqual(app.broker.grants(), [], 'nothing before her yes')
  app.approvals.decide(app.approvals.list('pending')[0]!.id, 'approve', { by: 'dev_iphone', strong: false })
  assert.match((await pending).content, /Concedido/)
  assert.equal(app.broker.route(luis, ana, 'ask').ok, true)
})

// ── 2. Removing a routine or a planned check stops its run ──

test('a linked follow-up writes its answer in its own room and leaves her chat free', async (t) => {
  // The case: a scheduled follow-up runs in the chat where she is talking with Faro about something else, and ends
  // with a line meant for the record. She takes it for an answer to her.
  const { taskOrder } = await import('../src/agents/runtime.ts')
  const task = { title: 'Lista de la compra', instructions: 'Prepara, sin enviar, la lista de la compra de la semana.' }
  const start = '[Tarea programada «Lista de la compra»]\nPrepara, sin enviar, la lista de la compra de la semana.\n\nHazla ahora. Si hay algo que tu persona deba saber o decidir, usa notify_user. '
  assert.equal(taskOrder(task, false), `${start}Termina con un resumen de una o dos líneas.`)
  assert.equal(taskOrder(task, true), `${start}Tu último mensaje lo lee ella en este chat, sin haber visto este encargo: escríbeselo a ella, en una o dos líneas, diciendo qué tarea programada era y qué quedó hecho.`)
  // The run in her chat is given that one, and its order stays out of her sight.
  const { app, faro, block } = await fixture(t)
  const chat = app.conversations.create(faro.id)
  const followUp = app.tasks.create({ agentId: faro.id, title: 'Lista de la compra', instructions: task.instructions, schedule: { type: 'interval', minutes: 60 }, conversationId: chat.id })
  const hold = block(faro.id)
  const running = app.runtime.runTask(followUp)
  await until(() => !!hold.signal)
  assert.equal(app.conversations.messages(chat.id, { includeHidden: true }).length, 0)
  const order = app.conversations.messages(followUp.conversationId!, { includeHidden: true }).find((m) => m.source === 'heartbeat')!
  assert.equal(order.content, taskOrder(followUp, true))
  assert.equal(order.hidden, true)
  app.runtime.stop(followUp.conversationId!)
  await running.catch(() => undefined)
})

test('removing a routine stops its run in flight and the one waiting behind it, and nothing else in that chat; the stopped run reports no failure and writes nothing back', async (t) => {
  const { app, faro, ana, phone, block, queued, told } = await fixture(t)
  const every = { type: 'interval', minutes: 60 } as const
  // A follow-up she asked for in her chat runs there, next to her own messages.
  const chat = app.conversations.create(faro.id)
  const routine = app.tasks.create({ agentId: faro.id, title: 'Mirar el correo', instructions: 'Mira el correo', schedule: every, conversationId: chat.id })
  const other = app.tasks.create({ agentId: ana.id, title: 'Otra rutina', instructions: 'Otra cosa', schedule: every })
  const hold = block(faro.id)
  const holdOther = block(ana.id)
  const running = app.runtime.runTask(routine)
  const otherRunning = app.runtime.runTask(other)
  await until(() => !!hold.signal && !!holdOther.signal)
  // «Ejecutar ahora» again while it works, and a message of hers: both wait behind the run in flight.
  const inFlight = hold.signal!
  const again = app.runtime.runTask(routine)
  app.runtime.send(chat.id, { text: '¿Qué tiempo hace hoy?', source: 'mac' })
  await until(() => queued().filter((r) => r.routineId === routine.id).length === 2)
  await until(() => hold.calls === 2)

  // Removing is hers from anywhere: the phone's token is enough.
  const iphone = await phone()
  assert.equal((await iphone('DELETE', `/api/tasks/${routine.id}`)).status, 200)
  assert.equal(inFlight.aborted, true, 'the run in flight is stopped')
  assert.equal(holdOther.signal!.aborted, false, 'another routine goes on')
  await Promise.all([running, again])
  assert.equal(queued().some((r) => r.routineId === routine.id), false)
  // Her own message in that chat still gets its turn: only the routine was stopped.
  await until(() => hold.calls === 2)
  assert.equal(hold.signal!.aborted, false)
  hold.release()
  await until(() => !app.runtime.isRunning(chat.id))
  assert.equal(hold.calls, 2, 'the run that was waiting never started')
  assert.equal(app.conversations.messages(chat.id).at(-1)!.content, 'NADA')
  // Nothing came back: not the row, not a next run to write, not «No pude hacer…».
  assert.deepEqual(app.tasks.list().map((x) => x.id), [other.id])
  assert.equal(app.runtime.routineBlocked(routine.id), false)
  assert.deepEqual(told(), [])
  assert.equal(app.activity.list(100).some((a) => a.kind === 'error'), false)

  holdOther.release()
  await otherRunning
  assert.ok(app.tasks.get(other.id).lastRunAt, 'the other routine ended and was written down')
})

test('removing a planned check stops the pass looking at it, and only that pass; a check removed before its pass starts never runs', async (t) => {
  const { app, ana, phone, block, queued, told } = await fixture(t)
  const plan = (what: string) => {
    const { check } = V.planCheck(app, { agentId: ana.id, conversationId: null, inMinutes: 30, reason: 'Dijo que hoy', what })
    app.db.run('UPDATE checks SET due_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), check.id)
    return check.id
  }
  const status = (id: string) => app.db.get<{ status: string }>('SELECT status FROM checks WHERE id = ?', id)?.status
  const iphone = await phone()
  const hold = block(ana.id)
  const first = plan('Si llegó el paquete de la esterilla')
  const second = plan('Si cambió la hora del vuelo a Lisboa')
  assert.equal(V.runDueChecks(app), 2)
  await until(() => hold.calls === 1 && queued().length === 2)

  // The one waiting its turn: removed, it leaves the queue and the pass in flight (another check's) goes on.
  assert.equal((await iphone('DELETE', `/api/checks/${second}`)).status, 200)
  assert.equal(hold.signal!.aborted, false)
  assert.equal(queued().length, 1)

  // The one being looked at: removed, its pass is stopped. A third one waiting behind it still gets its turn.
  const third = plan('Si el casero contestó sobre la fianza')
  assert.equal(V.runDueChecks(app), 1)
  await until(() => queued().length === 2)
  const looking = hold.signal!
  assert.equal((await iphone('DELETE', `/api/checks/${first}`)).status, 200)
  assert.equal(looking.aborted, true, 'the pass looking at it is stopped')
  await until(() => hold.calls === 2)
  assert.equal(hold.signal!.aborted, false)

  // Removed between «it starts» and its pass being queued (the provider is configured in between): no pass at all.
  const fourth = plan('Si llegó la factura de la luz')
  assert.equal(V.runDueChecks(app), 1)
  assert.equal(status(fourth), 'running')
  V.deleteCheck(app, fourth)

  hold.release()
  await until(() => status(third) === 'done')
  await until(() => queued().length === 0)
  assert.equal(hold.calls, 2, 'only the first and the third were ever looked at')
  // What she removed is gone for good: the passes that ended afterwards wrote no row back and told her nothing.
  assert.deepEqual(app.db.all<{ id: string }>('SELECT id FROM checks').map((r) => r.id), [third])
  assert.deepEqual(told(), [])
  // A pass she stopped by removing its check did not fail: it is written down as one that did not happen (like the
  // one that never got its turn), and the health board is not told that Faro's background passes fail.
  assert.deepEqual(app.db.all('SELECT status FROM background_runs').map((r) => r.status).sort(), ['quiet', 'skipped', 'skipped'])
  assert.equal(health(app.db).failing().some((p) => p.id === 'background'), false)
})

test('removing a check the vigía had taken into its pass stops that pass; the other checks it had taken wait for the next one', async (t) => {
  const { app, faro, mac, block } = await fixture(t)
  // Outside her quiet hours, awake today, and the vigía due.
  const h = new Date().getHours()
  const pad = (n: number) => String(n).padStart(2, '0')
  app.db.setSetting('rhythm.quiet', { start: `${pad((h + 2) % 24)}:00`, end: `${pad((h + 8) % 24)}:00` })
  const now = new Date()
  app.db.setSetting('rhythm.lastWakeDay', R.wakeDay(R.rhythm(app.db).quiet, now))
  app.db.setSetting('vigia.lastRunAt', new Date(now.getTime() - 4 * 3_600_000).toISOString())
  const plan = (what: string) => {
    const { check } = V.planCheck(app, { agentId: faro.id, conversationId: null, inMinutes: 30, reason: 'Dijo que hoy', what })
    app.db.run('UPDATE checks SET due_at = ? WHERE id = ?', new Date(now.getTime() - 1000).toISOString(), check.id)
    return check.id
  }
  const removed = plan('Si llegó el paquete de la esterilla')
  const kept = plan('Si cambió la hora del vuelo a Lisboa')
  const hold = block(faro.id)
  const started = await V.maybeVigia(app, now)
  assert.ok(started)
  await until(() => !!hold.signal)
  assert.equal((await mac('DELETE', `/api/checks/${removed}`)).status, 200)
  assert.equal(hold.signal!.aborted, true)
  // Not a failing provider: no back-off, and the check she kept is still pending, not «failed».
  assert.equal((await started!.run).status, 'skipped')
  assert.equal(app.db.setting('vigia.retryAt', null), null)
  assert.deepEqual(app.db.all<{ id: string; status: string }>('SELECT id, status FROM checks').map((r) => [r.id, r.status]), [[kept, 'pending']])
  assert.deepEqual(app.db.all('SELECT status FROM background_runs').map((r) => r.status), ['skipped'])
  assert.equal(health(app.db).failing().some((p) => p.id === 'background'), false)
})

test('a routine removed while it works in a conversation of its own stops as «Detener» does: what it asked her there is withdrawn; in her chat only its turn stops', async (t) => {
  const { app, faro, ana, mac, block } = await fixture(t)
  const every = { type: 'interval', minutes: 60 } as const
  const card = { tool: 'mail_send', category: 'messages' as const, tier: 2 as const, title: 'Enviar el correo a la gestoría', details: {} }
  // Ana's routine has a conversation of its own; Faro's follow-up runs in her chat, where a card of hers also waits.
  const own = app.conversations.create(ana.id, 'task', 'Mirar ofertas')
  const routine = app.tasks.create({ agentId: ana.id, title: 'Mirar ofertas', instructions: 'Mira las ofertas', schedule: every, conversationId: own.id })
  const chat = app.conversations.create(faro.id)
  const followUp = app.tasks.create({ agentId: faro.id, title: 'Volver a mirar el correo', instructions: 'Mira el correo', schedule: every, conversationId: chat.id })
  const hold = block(ana.id)
  const holdFaro = block(faro.id)
  const runs = [app.runtime.runTask(routine), app.runtime.runTask(followUp)]
  await until(() => !!hold.signal && !!holdFaro.signal)
  const asked = app.approvals.ask({ agentId: ana.id, conversationId: own.id, action: card, tainted: false })
  const hers = app.approvals.ask({ agentId: faro.id, conversationId: chat.id, action: card, tainted: false })

  assert.equal((await mac('DELETE', `/api/tasks/${routine.id}`)).status, 200)
  assert.equal(hold.signal!.aborted, true)
  // Nothing of the routine is left for her to say yes to: a yes afterwards would have gone on with what she removed.
  assert.equal(app.approvals.get(asked.approval.id).status, 'expired')
  assert.throws(() => app.approvals.decide(asked.approval.id, 'approve', { by: 'desktop', strong: false }))

  assert.equal((await mac('DELETE', `/api/tasks/${followUp.id}`)).status, 200)
  assert.equal(holdFaro.signal!.aborted, true)
  // Her chat is hers: the follow-up's turn stops, what waits for her there for another reason stays.
  assert.equal(app.approvals.get(hers.approval.id).status, 'pending')
  await Promise.all(runs)
  await until(() => !app.runtime.isRunning(own.id) && !app.runtime.isRunning(chat.id))
  assert.deepEqual(app.tasks.list(), [])
})

// ── 3. Removing an agent ──

test('removing an agent revokes its grants both ways and its collaboration permissions, cancels what was open with it and removes its routines and planned checks', async (t) => {
  const { app, faro, ana, luis, mac } = await fixture(t, { paused: true })
  t.mock.method(app.runtime, 'resume', () => true)
  // Grants between agents, in both directions, and one that has nothing to do with Ana.
  app.broker.addGrant({ ownerAgentId: ana.id, peerAgentId: luis.id, scope: 'task', mode: 'write', createdBy: 'person' })
  app.broker.addGrant({ ownerAgentId: luis.id, peerAgentId: ana.id, scope: 'memory', mode: 'read', createdBy: 'person' })
  const unrelated = app.broker.addGrant({ ownerAgentId: luis.id, peerAgentId: faro.id, scope: 'ask', mode: 'none', createdBy: 'person' })
  // A standing collaboration permission she approved for Ana («hasta que lo quites»)…
  app.memory.remember({ content: 'La entrega Lirioverde llega los martes.', kind: 'fact', agentId: faro.id })
  const anaChat = app.conversations.create(ana.id)
  const asked = await app.collaboration.request(ctxOf(app, ana, anaChat.id), { question: '¿Cuándo llega la entrega Lirioverde?' })
  assert.equal(asked.state, 'pending_permission')
  const standing = app.collaboration.changeDuration(asked.id, app.approvals.get(asked.approvalId!).action.collaboration!.fingerprint, { kind: 'until_revoked' })
  app.approvals.decide(standing.approval.id, 'approve', { by: 'desktop', strong: false })
  await until(() => app.collaboration.grants().length === 1)
  await until(() => !['pending_permission', 'queued', 'running'].includes(app.collaboration.status(asked.id).state))
  // …and a request from Luis to Ana still waiting for her answer.
  const luisChat = app.conversations.create(luis.id)
  const open = await app.collaboration.request(ctxOf(app, luis, luisChat.id), { to: ana.name, question: '¿Qué sabe Ana de la mudanza?' })
  assert.equal(open.state, 'pending_permission')
  // …and one the other way round: Ana asking Luis, also waiting for her.
  const asking = await app.collaboration.request(ctxOf(app, ana, anaChat.id, { runId: 'run_other' }), { to: luis.name, question: '¿Qué sabe Luis de la mudanza?' })
  assert.equal(asking.state, 'pending_permission')
  // Its routines (one switched off), what it planned to look at, and a check that already ran.
  const every = { type: 'interval', minutes: 60 } as const
  app.tasks.create({ agentId: ana.id, title: 'Mirar ofertas', instructions: 'x', schedule: every })
  app.tasks.create({ agentId: ana.id, title: 'Apagada', instructions: 'x', schedule: every, enabled: false })
  const others = app.tasks.create({ agentId: luis.id, title: 'De Luis', instructions: 'x', schedule: every })
  const planned = V.planCheck(app, { agentId: ana.id, conversationId: null, inMinutes: 30, reason: 'r', what: 'Si llegó el paquete de la esterilla' }).check
  const ran = V.planCheck(app, { agentId: ana.id, conversationId: null, inMinutes: 45, reason: 'r', what: 'Si cambió la hora del vuelo a Lisboa' }).check
  app.db.update('checks', ran.id, { status: 'done', ran_at: new Date().toISOString() })
  const othersCheck = V.planCheck(app, { agentId: luis.id, conversationId: null, inMinutes: 30, reason: 'r', what: 'Si el casero contestó sobre la fianza' }).check
  // What the route keeps on purpose: her password stays in the Cofre (for nobody), what it learned goes to Faro.
  const login = await app.vault.addLogin({ domain: 'tienda.example', username: 'lupe', password: 'x', agents: [ana.id] })
  const learned = app.memory.remember({ content: 'Prefiere la tienda del barrio.', kind: 'preference', agentId: ana.id })

  const gone = await mac('DELETE', `/api/agents/${ana.id}`)
  assert.equal(gone.status, 200)
  assert.deepEqual(gone.json, { ok: true, removed: 0, memories: 1 })

  assert.deepEqual(app.broker.grants().map((g) => g.id), [unrelated.id], 'its grants, given and received, are revoked')
  assert.equal(app.db.all("SELECT seq FROM agent_audit WHERE event = 'grant.revoked' AND (from_agent_id = ? OR to_agent_id = ?)", ana.id, ana.id).length, 2, 'and the audit says so')
  assert.equal(app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM collaboration_grants WHERE revoked_at IS NULL')!.n, 0)
  assert.deepEqual((await mac('GET', '/api/collaboration-grants')).json, [])
  assert.equal(app.collaboration.status(open.id).state, 'cancelled')
  assert.equal(app.approvals.get(open.approvalId!).status, 'expired', 'its card is withdrawn: a yes afterwards opens nothing')
  assert.equal(app.collaboration.status(asking.id).state, 'cancelled', 'as requester too')
  assert.equal(app.approvals.get(asking.approvalId!).status, 'expired')
  assert.deepEqual(app.tasks.list().map((x) => x.id), [others.id], 'its routines are removed, not switched off and kept')
  assert.deepEqual((await mac('GET', '/api/checks')).json.map((c: any) => c.id), [othersCheck.id])
  assert.equal(app.db.get('SELECT 1 FROM checks WHERE id = ?', planned.id), undefined)
  assert.ok(app.db.get('SELECT 1 FROM checks WHERE id = ?', ran.id), 'a check that already ran is history')
  assert.deepEqual(app.vault.get(login.id).agents, [])
  assert.equal(app.memory.get(learned.id).content, 'Prefiere la tienda del barrio.', 'what it learned is kept, now hers for Faro')
})

test('removing an agent: a step that fails while its work is taken back does not keep the rest from being taken back', async (t) => {
  const { app, ana, luis, mac } = await fixture(t)
  app.broker.addGrant({ ownerAgentId: ana.id, peerAgentId: luis.id, scope: 'task', mode: 'write', createdBy: 'person' })
  app.broker.addGrant({ ownerAgentId: luis.id, peerAgentId: ana.id, scope: 'memory', mode: 'read', createdBy: 'person' })
  app.tasks.create({ agentId: ana.id, title: 'Mirar ofertas', instructions: 'x', schedule: { type: 'interval', minutes: 60 } })
  V.planCheck(app, { agentId: ana.id, conversationId: null, inMinutes: 30, reason: 'r', what: 'Si llegó el paquete de la esterilla' })
  const login = await app.vault.addLogin({ domain: 'tienda.example', username: 'lupe', password: 'x', agents: [ana.id] })
  // The first grant cannot be revoked and the collaboration permissions cannot be gone through (a full disk).
  const revoke = app.broker.revokeGrant.bind(app.broker)
  let refused = 0
  t.mock.method(app.broker, 'revokeGrant', (id: string) => {
    if (!refused++) throw new Error('Synthetic storage refusal')
    revoke(id)
  })
  t.mock.method(app.collaboration, 'retireAgent', () => {
    throw new Error('Synthetic storage refusal')
  })
  t.mock.method(console, 'error', () => {})

  const gone = await mac('DELETE', `/api/agents/${ana.id}`)
  assert.equal(gone.status, 500, 'she is told something went wrong')
  assert.equal(app.agents.list().some((a) => a.id === ana.id), false)
  // Everything else was still taken back: the other grant, its routine, its check, and what it could use in the Cofre.
  assert.equal(app.broker.grants().length, 1)
  assert.deepEqual(app.tasks.list(), [])
  assert.equal(app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM checks')!.n, 0)
  assert.deepEqual(app.vault.get(login.id).agents, [])
})

// ── 4. Two routes that answered with more than their screen needs ──

test('GET /api/collaboration-grants: only what still stands, with what one line says; who decided, digests and previews stay on the server', async (t) => {
  const { app, faro, ana, mac, phone } = await fixture(t, { paused: true })
  t.mock.method(app.runtime, 'resume', () => true)
  app.memory.remember({ content: 'La entrega Lirioverde llega los martes.', kind: 'fact', agentId: faro.id })
  const chat = app.conversations.create(ana.id)
  const question = '¿Cuándo llega la entrega Lirioverde?'
  const grant = async (duration: { kind: 'until_revoked' } | { kind: 'until'; expiresAt: string }, q = question) => {
    const asked = await app.collaboration.request(ctxOf(app, ana, chat.id, { runId: `run_${Math.random()}` }), { question: q })
    assert.equal(asked.state, 'pending_permission')
    const changed = app.collaboration.changeDuration(asked.id, app.approvals.get(asked.approvalId!).action.collaboration!.fingerprint, duration)
    app.approvals.decide(changed.approval.id, 'approve', { by: 'desktop', strong: false })
    await until(() => !!app.db.get('SELECT 1 FROM collaboration_grants WHERE request_id = ?', asked.id))
    await until(() => !['pending_permission', 'queued', 'running'].includes(app.collaboration.status(asked.id).state))
    return app.db.get<{ id: string; created_at: string }>('SELECT id, created_at FROM collaboration_grants WHERE request_id = ?', asked.id)!
  }
  const standing = await grant({ kind: 'until_revoked' })
  const revoked = await grant({ kind: 'until_revoked' }, '¿Qué día llega la entrega Lirioverde?')
  const expired = await grant({ kind: 'until', expiresAt: new Date(Date.now() + 3_600_000).toISOString() }, '¿A qué hora llega la entrega Lirioverde?')
  assert.equal((await mac('POST', `/api/collaboration-grants/${revoked.id}/revoke`)).status, 200)
  app.db.run("UPDATE collaboration_grants SET payload = json_set(payload, '$.duration.expiresAt', ?) WHERE id = ?", new Date(Date.now() - 1000).toISOString(), expired.id)

  const iphone = await phone()
  for (const from of [mac, iphone]) {
    const list = (await from('GET', '/api/collaboration-grants')).json
    assert.equal(list.length, 1, 'the revoked and the expired ones are not listed')
    const g = list[0]
    assert.deepEqual(
      { id: g.id, requester: g.requester, recipient: g.recipient, operation: g.operation, origin: g.origin, duration: g.duration, createdAt: g.createdAt },
      { id: standing.id, requester: { id: ana.id, name: 'Ana' }, recipient: { id: faro.id, name: 'Faro' }, operation: 'knowledge', origin: null, duration: { kind: 'until_revoked' }, createdAt: standing.created_at },
    )
    assert.deepEqual(Object.keys(g).sort(), ['createdAt', 'duration', 'id', 'operation', 'origin', 'permission', 'recipient', 'requester'])
    // Not who decided it, not its digest at the top, and nothing of what was shared.
    const text = JSON.stringify(list)
    assert.equal(text.includes('Lirioverde'), false, 'no preview of the shared data')
    assert.equal(text.includes('desktop'), false, 'not who approved it')
    assert.deepEqual([g.permission.sharedData, g.permission.capabilities, g.permission.allowedActions, g.permission.forbiddenActions], [[], [], [], []])
    // ui's list still reads it: it draws a row only from a permission card it can read.
    assert.equal(readableCollaborationPermission(g.permission), true)
    assert.equal(g.permission.requester.id, ana.id)
    assert.equal(g.permission.duration.kind, 'until_revoked')
  }
  // «Quitar» still works on what is listed, from the phone too, and then nothing is listed.
  assert.equal((await iphone('POST', `/api/collaboration-grants/${standing.id}/revoke`)).status, 200)
  assert.deepEqual((await mac('GET', '/api/collaboration-grants')).json, [])
})

test('GET /api/mac/protected-access: the Mac app gets the full diagnostic; a paired phone only whether it works', async (t) => {
  const { mac, phone } = await fixture(t)
  const diagnostic = {
    schemaVersion: 1, stage: 'unavailable', enabled: true, available: false, clientApproved: true, authenticationPolicyIntact: true,
    session: { state: 'unlocked', user: 'lupe' }, accessibility: true, screenRecording: true, inputMonitoring: false,
    installedPluginVersion: '1.2.3', bundledPluginVersion: '1.2.4', pluginInstalled: true, brokerInstalled: true, brokerReachable: true,
    guardianAccessibility: true, guardianInputMonitoring: false, otherAuthorizationPlugins: ['OtroVendedor.bundle'], blockers: ['Run ocu locked-use enable'],
  }
  let answer: Record<string, unknown> | Error = diagnostic
  class Helper extends MacEngine {
    override async call<T = any>(cmd: string): Promise<T> {
      assert.equal(cmd, 'protected_status')
      if (answer instanceof Error) throw answer
      return answer as T
    }
  }
  setMacEngine(new Helper())
  t.after(() => setMacEngine(undefined))
  const iphone = await phone()

  const full = (await mac('GET', '/api/mac/protected-access')).json
  assert.deepEqual({ ...full, checkedAt: 0 }, { ...diagnostic, checkedAt: 0 })
  const brief = (await iphone('GET', '/api/mac/protected-access')).json
  assert.deepEqual(Object.keys(brief).sort(), ['available', 'checkedAt'])
  assert.equal(brief.available, false)
  answer = { ...diagnostic, available: true, stage: 'enabled', blockers: [] }
  assert.deepEqual({ ...(await iphone('GET', '/api/mac/protected-access')).json, checkedAt: 0 }, { available: true, checkedAt: 0 })
  // The helper does not answer: the Mac app is told so; the phone, only that it does not work.
  answer = new Error('helper away')
  assert.deepEqual({ ...(await mac('GET', '/api/mac/protected-access')).json, checkedAt: 0 }, { available: false, stage: 'unavailable', checkedAt: 0 })
  assert.deepEqual({ ...(await iphone('GET', '/api/mac/protected-access')).json, checkedAt: 0 }, { available: false, checkedAt: 0 })
})
