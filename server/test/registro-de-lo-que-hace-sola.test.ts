import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * One ledger for everything Faro does without her (background_runs; agents/runtime.ts unattended).
 *
 * One central, robust mechanism for what Faro does by itself, not a patch for each case. The first piece of that is
 * knowing what it does: until then only the vigía's passes and its planned checks were written down. A routine, the
 * morning summary and the finance review were in no count, and the finance review was most of what Faro spent by
 * itself.
 *   - every turn of something Faro started by itself leaves one row: what it was, its steps, its cost, whether it
 *     told her; no content;
 *   - whoever starts such work says so, and it travels with the work (a later turn of it, what it hands another
 *     agent). Where a turn runs says nothing: what she writes in a routine's conversation or in the finance
 *     review's chat is hers, and so is what follows a step she approved;
 *   - a turn of hers leaves none, and neither does work she asked for that one agent hands another;
 *   - a pass still leaves exactly one (its own);
 *   - a time Faro looked is one that began something: what goes on with it later is its cost, not another look.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const R = await import('../src/services/rhythm.ts')
const V = await import('../src/services/vigia.ts')
const { agentTools } = await import('../src/tools/agents.ts')

import type { App as AppT } from '../src/app.ts'
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

type Reply = { text?: string; calls?: { name: string; args: unknown }[]; fail?: string; hold?: Promise<unknown> }
/** Which agent a request is for. */
const who = (req: ChatRequest) => req.cacheKey.replace(/^agent:/, '').replace(/:ask$/, '')
let script: (req: ChatRequest) => Reply = () => ({ text: 'Hecho.' })
let calls = 0
PROVIDERS.push({
  id: 'fake-ledger',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const r = script(req)
    if (r.hold) await r.hold
    req.signal?.throwIfAborted()
    if (r.fail) throw new Error(r.fail)
    const n = ++calls
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 1000, output: 50, cachedInput: 0, costUsd: 0.01 },
      message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `c${n}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10))
  assert.ok(cond(), 'timed out waiting')
}

function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  script = () => ({ text: 'Hecho.' })
  const dir = mkdtempSync(join(tmpdir(), 'faro-registro-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-ledger', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const mk = (template: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, provider: 'fake-ledger', model: 'm', reasoning: 'off', ...extra } as any)
  const faro = mk('main', { role: 'main' })
  const chat = app.conversations.create(faro.id)
  t.after(async () => {
    await until(() => app.runtime.running().length === 0, 3000).catch(() => undefined)
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { app, faro, chat, mk }
}

type Row = { kind: string; status: string; agent_id: string; steps: number; cost_usd: number | null; notified: number; ended_at: string | null }
const ledger = (app: AppT) => app.db.all<Row>('SELECT kind, status, agent_id, steps, cost_usd, notified, ended_at FROM background_runs ORDER BY started_at, rowid')
const routine = (app: AppT, agentId: string, title = 'Mira el correo') => app.tasks.create({ agentId, title, instructions: 'Mira si llegó algo y dímelo.', schedule: { type: 'interval', minutes: 60 } })
const idle = (app: AppT) => until(() => app.runtime.running().length === 0)

test('a routine leaves one row: what it was, its steps, what it cost and whether it told her; the morning summary is told apart', async (t) => {
  const { app, faro } = setup(t)
  script = (req) => (req.messages.at(-1)?.role === 'tool' ? { text: 'Te lo dejé dicho.' } : { calls: [{ name: 'notify_user', args: { title: 'Llegó la factura', body: '64 € el día 10' } }] })
  await app.runtime.runTask(routine(app, faro.id))
  await idle(app)
  const [row, ...rest] = ledger(app)
  assert.equal(rest.length, 0)
  assert.deepEqual({ kind: row!.kind, status: row!.status, agent: row!.agent_id, steps: row!.steps, notified: row!.notified }, { kind: 'routine', status: 'acted', agent: faro.id, steps: 2, notified: 1 })
  assert.equal(Math.round(row!.cost_usd! * 100), 2)
  assert.ok(row!.ended_at)
  // No content: the table has no column that could hold what it said.
  assert.deepEqual(app.db.all<{ name: string }>("SELECT name FROM pragma_table_info('background_runs')").map((c) => c.name).sort(), ['agent_id', 'asked', 'cost_usd', 'ended_at', 'id', 'input_tokens', 'kind', 'notified', 'output_tokens', 'planned', 'refused', 'started_at', 'status', 'steps'])

  script = () => ({ text: 'Buenos días.' })
  const brief = routine(app, faro.id, 'Resumen de la mañana')
  app.db.setSetting('morningBrief.taskId', brief.id)
  await app.runtime.runTask(app.tasks.get(brief.id))
  await idle(app)
  assert.deepEqual(ledger(app).map((r) => r.kind), ['routine', 'brief'])
})

test('a turn of hers leaves none; a pass leaves its own row and no second one', async (t) => {
  const { app, faro, chat } = setup(t)
  app.runtime.send(chat.id, { text: 'hola', source: 'mac' })
  await idle(app)
  assert.equal(app.conversations.messages(chat.id).at(-1)!.content, 'Hecho.')
  assert.deepEqual(ledger(app), [])
  script = () => ({ text: 'NADA' })
  await V.backgroundRun(app, { agentId: faro.id, text: '[Vigía · pasada de fondo] prueba' })
  assert.deepEqual(ledger(app).map((r) => [r.kind, r.status]), [['vigia', 'quiet']])
})

test('one that fails and one she stops are written as that, with what they had cost', async (t) => {
  const { app, faro } = setup(t)
  // One step done, then its provider stops answering.
  let step = 0
  script = () => (++step === 1 ? { calls: [{ name: 'notify_user', args: { title: 'Voy', body: 'mirando' } }] } : { fail: 'el proveedor no contesta' })
  await app.runtime.runTask(routine(app, faro.id, 'Falla'))
  await idle(app)
  assert.deepEqual(ledger(app).map((r) => [r.kind, r.status, r.steps, Math.round((r.cost_usd ?? 0) * 100)]), [['routine', 'failed', 1, 1]])

  // One step done, the second held: she stops it there.
  let release!: () => void
  const hold = new Promise<void>((resolve) => (release = resolve))
  let n = 0
  script = () => (++n === 1 ? { calls: [{ name: 'notify_user', args: { title: 'Voy', body: 'mirando' } }] } : { hold })
  const stopped = routine(app, faro.id, 'Se para')
  const running = app.runtime.runTask(stopped)
  await until(() => n === 2)
  app.runtime.stop(app.runtime.running()[0]!)
  release()
  await running
  await idle(app)
  const rows = ledger(app)
  assert.deepEqual(rows.map((r) => r.status), ['failed', 'stopped'])
  assert.equal(rows[1]!.steps, 1)
  assert.equal(Math.round(rows[1]!.cost_usd! * 100), 1, 'what it had spent before she stopped it')
})

test('what goes on with a routine in a later turn is its cost, not another time Faro looked; no notice is counted twice', async (t) => {
  const { app, faro } = setup(t)
  // A long routine: at the step ceiling it goes on in a turn of its own (twice), telling her something as each ends.
  app.db.setSetting('turn.maxSteps', 4)
  let n = 0
  script = (req) => (req.messages.at(-1)?.role === 'tool' && ++n % 4 !== 0 && n < 11 ? { calls: [{ name: 'task_list', args: {} }] } : n >= 11 ? { text: 'Terminé.' } : { calls: [{ name: 'notify_user', args: { title: `Parte ${n}`, body: 'sigo' } }] })
  const task = routine(app, faro.id)
  await app.runtime.runTask(task)
  await idle(app)
  const rows = ledger(app)
  assert.deepEqual(rows.map((r) => [r.kind, r.status]), [['routine', 'acted'], ['more', 'acted'], ['more', 'acted']])
  const notices = app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM notifications WHERE conversation_id = ?', app.tasks.get(task.id).conversationId)!.n
  assert.ok(notices >= 2, `it told her as it went: ${notices}`)
  assert.equal(rows.reduce((sum, r) => sum + r.notified, 0), notices, 'each notice is in the row of the turn that sent it, once')
  const today = R.passesToday(app.db)
  assert.equal(today.runs, 1)
  assert.equal(today.costUsd, Math.round(rows.reduce((sum, r) => sum + (r.cost_usd ?? 0), 0) * 10000) / 10000)
  assert.ok(today.costUsd! > 0.08)
})

test('where a turn runs says nothing: a result coming back to Faro’s own work is `more`; what she writes there, or what follows a decision of hers, is hers', async (t) => {
  const { app, faro, chat } = setup(t)
  const task = routine(app, faro.id)
  await app.runtime.runTask(task)
  await idle(app)
  const own = app.tasks.get(task.id).conversationId!
  const kinds = () => ledger(app).map((r) => r.kind)
  assert.deepEqual(kinds(), ['routine'])
  // She writes in the routine's own conversation: her turn.
  app.runtime.send(own, { text: '¿qué encontraste?', source: 'mac' })
  await idle(app)
  // Something comes back there after a decision of hers (a key she gave, a step she refused): hers too.
  app.runtime.resume(own, '[Tu persona no aprobó «Enviar».]', 'approval', false)
  await idle(app)
  assert.deepEqual(kinds(), ['routine'])
  // A result of the routine's own work comes back (what it handed on, a step nobody answered): more of it.
  app.runtime.resume(own, '[Nadie respondió a tiempo a «Enviar».]', 'approval', false, false, undefined, undefined, { alone: true })
  await idle(app)
  assert.deepEqual(kinds(), ['routine', 'more'])
  // The same in her chat, where a follow-up she asked for may run: only what says it is Faro's own is.
  app.runtime.resume(chat.id, '[Resultado de un encargo suyo.]', 'agent:Otro', false)
  await idle(app)
  assert.deepEqual(kinds(), ['routine', 'more'])
  app.runtime.resume(chat.id, '[Resultado de lo que encargó una rutina.]', 'agent:Otro', false, false, undefined, 'entrega-1', { alone: true })
  await idle(app)
  assert.deepEqual(kinds(), ['routine', 'more', 'more'])
  assert.equal(R.passesToday(app.db).runs, 1)
})

test('the finance review is in the ledger, though it runs as a pass in a chat of its own; what she writes there, and what follows it, is hers', async (t) => {
  const { app, mk } = setup(t)
  const finanzas = mk('finance')
  const own = app.conversations.create(finanzas.id, 'chat', 'Revisión de finanzas')
  script = () => ({ text: 'Revisé tres movimientos.' })
  // A look of the review, as services/finance-review.ts queues it (test/finance-review.test.ts pins that it says `alone`).
  app.runtime.enqueue(own.id, { kind: 'scheduled', input: { text: '[Revisión]', source: 'finance-review', hidden: true }, opts: { depth: 0, background: true, pass: true, tainted: true, cap: ['finance', 'web', 'notify'], alone: 'finance' } })
  await idle(app)
  assert.deepEqual(ledger(app).map((r) => [r.kind, r.status, r.agent_id, r.steps]), [['finance', 'acted', finanzas.id, 1]])
  // She asks there, and a step of that turn she approved goes on: none of it is Faro by itself.
  app.runtime.send(own.id, { text: '¿qué viste?', source: 'mac' })
  await idle(app)
  app.runtime.resume(own.id, '[Sigue con la tarea desde aquí.]', 'approval', false)
  await idle(app)
  assert.equal(ledger(app).length, 1)
  assert.equal(R.passesToday(app.db).runs, 1)
  // A routine that happens to run in that chat is a routine.
  await app.runtime.runTask(app.tasks.create({ agentId: finanzas.id, title: 'Cierre del mes', instructions: 'Resume el mes.', schedule: { type: 'interval', minutes: 60 }, conversationId: own.id }))
  await idle(app)
  assert.deepEqual(ledger(app).map((r) => r.kind), ['finance', 'routine'])
})

test('work one agent hands another is in the ledger only when what asked for it was not her', async (t) => {
  const { app, faro, chat, mk } = setup(t)
  const inv = mk('research')
  const compras = mk('shopping')
  app.broker.addGrant({ ownerAgentId: compras.id, peerAgentId: inv.id, scope: 'task', mode: 'write', createdBy: 'person' })
  const tasks = () => app.agentTasks.list({}).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
  // Reconstruct standing legacy assignments at the dispatcher. The model no longer offers a team tool.
  const submit = (unattended: boolean, suffix: number) => {
    const origin = { originConversationId: chat.id, originRunId: null, tainted: false, waitSeconds: 0, unattended }
    const parent = app.dispatch.submit({ ...origin, requester: faro, worker: inv, title: `Dato ${suffix}`, instructions: 'Busca el dato', cap: faro.tools }).task
    const child = app.dispatch.submit({ ...origin, requester: inv, worker: compras, title: `Precio ${suffix}`, instructions: 'Mira el precio', cap: parent.cap, parent }).task
    return [parent, child]
  }
  script = () => ({ text: 'Hecho.' })
  submit(false, 1)
  await until(() => tasks().every(x => x.state === 'completed') && !app.runtime.running().length)
  assert.deepEqual(tasks().map(x => x.unattended), [false, false])
  assert.deepEqual(ledger(app), [])
  await app.runtime.runTask(routine(app, faro.id, 'Dato de cada lunes'))
  submit(true, 2)
  await until(() => tasks().every(x => x.state === 'completed') && !app.runtime.running().length)
  assert.deepEqual(tasks().slice(2).map(x => x.unattended), [true, true])
  const rows = ledger(app)
  assert.ok(rows.some(r => r.kind === 'routine' && r.agent_id === faro.id))
  assert.deepEqual(rows.filter(r => r.kind === 'task').map(r => r.agent_id).sort(), [inv.id, compras.id].sort())
  // The tool takes it from the turn that asks, never from the model.
  const create = agentTools.find((x) => x.name === 'agent_task_create')!
  assert.equal(JSON.stringify(create.parameters).includes('unattended'), false)
  // A day's count: one time Faro started something; handed work and what came back are its cost.
  const today = R.passesToday(app.db)
  assert.equal(today.runs, 1)
  assert.equal(today.costUsd, Math.round(rows.reduce((sum, r) => sum + (r.cost_usd ?? 0), 0) * 10000) / 10000)
})

test('what it told her counts even when it left no notice of its own (the summary’s line, kept for her digest)', async (t) => {
  const { app, faro } = setup(t)
  const c = app.conversations.create(faro.id, 'task', 'Resumen')
  const mark = V.runMark(app.db, c.id)
  app.conversations.add(c.id, { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'notify_user', arguments: '{}' }], usage: { input: 10, output: 1, cachedInput: 0, costUsd: 0.5 } } as any)
  app.conversations.add(c.id, { role: 'tool', content: 'Hecho: lo verá en su resumen.', toolCallId: 'c1', toolName: 'notify_user' })
  app.conversations.add(c.id, { role: 'assistant', content: 'Detenido', source: 'stop' })
  const stats = V.passStats(app.db, c.id, mark)
  assert.deepEqual([stats.steps, stats.notified, stats.asked, stats.cost_usd], [1, 1, 0, 0.5], 'a line Faro writes itself is not a step')
})

test('one cut by Faro quitting is abandoned: it happened and its cost counts, but it is not a look still in progress', async (t) => {
  const { app, faro } = setup(t)
  let release!: () => void
  const hold = new Promise<void>((resolve) => (release = resolve))
  let n = 0
  script = () => (++n === 1 ? { calls: [{ name: 'notify_user', args: { title: 'Voy', body: 'mirando' } }] } : { hold })
  void app.runtime.runTask(routine(app, faro.id))
  await until(() => n === 2)
  app.runtime.stopAll()
  release()
  await idle(app)
  const rows = ledger(app)
  assert.deepEqual(rows.map((r) => [r.kind, r.status, r.steps]), [['routine', 'abandoned', 1]])
  assert.ok(rows[0]!.ended_at)
  assert.deepEqual(R.passesToday(app.db), { runs: 0, told: 1, costUsd: 0.01, refused: 0, capUsd: 2 })
})

test('with the day’s cap on what Faro does by itself reached, nothing new of its own starts — routine, pass, check — what she asked for does, and she hears it once', async (t) => {
  const { app, faro } = setup(t)
  const { agendaTick } = await import('../src/services/agenda.ts')
  const R2 = await import('../src/services/rhythm.ts')
  app.db.setSetting('proactivity.dailyUsd', 0.05)
  const day = new Date().toLocaleDateString('sv')
  const spend = (id: string, state: string, cost: number | null, reserved: number) => app.db.insert('model_spend', { id, created_at: new Date().toISOString(), day, month: day.slice(0, 7), agent_id: faro.id, provider: 'p', model: 'm', purpose: 'background', alone: 1, state, reserved_usd: reserved, cost_usd: cost })
  // Reservations at their maximum (in flight, or cut by a restart) are not spending: the cap does not trip on them.
  spend('spd_flight', 'reserved', null, 1.5)
  spend('spd_kept', 'kept', null, 1.5)
  assert.equal(app.providers.budget.aloneHeld(), false)
  // What was really spent reaches it.
  spend('spd_done', 'settled', 0.06, 0.4)
  const mine = routine(app, faro.id, 'Mira el correo')
  // Faro set it by itself (not in a turn of hers).
  app.db.update('tasks', mine.id, { created_by: 'agent', own: 1 })
  const hers = app.tasks.create({ agentId: faro.id, title: 'Recuérdame llamar al médico', instructions: 'Recuérdale llamar al médico.', schedule: { type: 'once', at: new Date(Date.now() + 60_000).toISOString() }, createdBy: 'user' })
  for (const task of [mine, hers]) app.db.update('tasks', task.id, { next_run_at: new Date(Date.now() - 1000).toISOString() })
  const started: string[] = []
  app.runTaskNow = (task) => void started.push(task.title)
  agendaTick(app)
  agendaTick(app)
  // (This stand-in does not mark a run as under way, so hers is started at each beat.)
  assert.deepEqual([...new Set(started)], ['Recuérdame llamar al médico'], 'hers runs; Faro’s own does not')
  // Faro's own recurring routine moved to its next time, instead of piling up for midnight.
  assert.ok(Date.parse(app.tasks.get(mine.id).nextRunAt!) > Date.now() + 50 * 60_000)
  // A pass of the vigía that was due does not start.
  app.db.setSetting('vigia.lastRunAt', new Date(Date.now() - 24 * 3_600_000).toISOString())
  app.db.setSetting('rhythm.quiet', { start: '00:00', end: '00:00' })
  app.db.setSetting('rhythm.lastWakeDay', R2.wakeDay(R2.rhythm(app.db).quiet, new Date()))
  assert.equal(await V.maybeVigia(app), null)
  app.db.setSetting('proactivity.dailyUsd', 1)
  const pass = await V.maybeVigia(app)
  assert.ok(pass, 'the same vigía starts once the cap allows it')
  await pass!.run
  app.db.setSetting('proactivity.dailyUsd', 0.05)
  // A planned check that is due waits, pending, with no attempt counted.
  const check = V.planCheck(app, { agentId: faro.id, conversationId: null, inMinutes: 15, reason: 'Por si contesta', what: 'Si contestó' }).check
  app.db.update('checks', check.id, { due_at: new Date(Date.now() - 1000).toISOString() })
  assert.equal(V.runDueChecks(app), 0)
  assert.deepEqual({ ...(app.db.get('SELECT status, attempts FROM checks WHERE id = ?', check.id) as Record<string, unknown>) }, { status: 'pending', attempts: 0 })
  // Told once, that day.
  assert.equal(app.notifications.list().filter((n) => /por mi cuenta/.test(n.body ?? '')).length, 1)
})
