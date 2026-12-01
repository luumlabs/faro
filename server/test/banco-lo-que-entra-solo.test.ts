import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Her bank data follows what read it (services/bank-context.ts), and these are the ways it still slipped past that,
 * or blocked clean work again: an agent without access reading a marked subtask of its own chain or a routine's
 * result; a pending check, a routine or a check's result entering every chat of the agent; a decision of hers recalled
 * from where the bank was read; a correction of a memory written from such a chat; the old marks on checks and
 * routines; and the thread of a pair that, once marked, refused every later result. Every name and figure is made up.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { agentTools } = await import('../src/tools/agents.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { Banking } = await import('../src/services/banking.ts')
const { BankAdapters } = await import('../src/services/banking-providers.ts')
const { bankCarried, carryBank, migrateBankExposure } = await import('../src/services/bank-context.ts')
const { planCheck, ownWork, turnNotes } = await import('../src/services/vigia.ts')
const { createAsk, answerAsk } = await import('../src/services/attention.ts')
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { Tool, ToolContext } from '../src/tools/types.ts'

type Call = { name: string; args: unknown }
let script: (req: ChatRequest, agentId: string) => { text?: string; calls?: Call[] } = () => ({ text: 'ok' })
const seen: { agentId: string; text: string }[] = []
let n = 0
PROVIDERS.push({
  id: 'fake-banco-solo',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const agentId = String(req.cacheKey ?? '').replace(/^agent:/, '').replace(/:.*$/, '')
    seen.push({ agentId, text: JSON.stringify(req.messages) })
    const r = script(req, agentId)
    const k = ++n
    yield { type: 'done', finishReason: r.calls?.length ? 'tool_calls' : 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `c${k}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const now = Math.floor(Date.now() / 1000)
const feed = { errors: [], accounts: [{ id: 'cuenta', name: 'Cuenta Inventada', org: { domain: 'banco.example' }, currency: 'EUR', balance: '4321.09', 'balance-date': now, transactions: [{ id: 'm1', posted: now, amount: '-87.65', description: 'Comercio Ficticio' }] }] }
const setupToken = Buffer.from('https://bridge.simplefin.org/simplefin/claim/token-de-prueba').toString('base64')

async function until(cond: () => boolean, ms = 8000) {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 10))
  }
}

const tool = (name: string) => (agentTools.find((t) => t.name === name) ?? coreTools.find((t) => t.name === name))! as Tool<any>

async function fixture(t: { after(fn: () => unknown): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-banco-solo-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('autonomy', 'auto')
  const mk = (template: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, provider: 'fake-banco-solo', model: 'm', reasoning: 'off', ...extra } as any)
  const faro = mk('main', { role: 'main', name: 'Faro' })
  const finanzas = mk('finance', { name: 'Finanzas' })
  // The workshop's agent: no bank access at all.
  const taller = mk('research', { name: 'Taller' })
  const banking = new Banking(app.db, app.secrets, new BankAdapters(async (url) => ({ status: 200, body: url.pathname.includes('/claim/') ? 'https://u:p@bridge.simplefin.org/simplefin' : JSON.stringify(feed) })))
  ;(app as any).banking = banking
  await banking.connect('simplefin', { setupToken })
  app.db.setSetting('banking.agent', finanzas.id)
  banking.setAccess(faro.id, 'transactions')
  banking.setAccess(finanzas.id, 'transactions')
  seen.length = 0
  t.after(async () => {
    script = () => ({ text: 'ok' })
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const ctx = (agentId: string, conversationId: string, extra: Partial<ToolContext> = {}): ToolContext => ({ app, agent: app.agents.get(agentId), conversationId, runId: `run_${conversationId}`, signal: new AbortController().signal, depth: 0, tainted: false, ...extra })
  const idle = () => until(() => app.runtime.running().length === 0)
  return { app, faro, finanzas, taller, banking, ctx, idle }
}

test('agent_task_status: an agent without bank access in the chain does not read a marked subtask, nor its title among the subtasks', async (t) => {
  const f = await fixture(t)
  const { app, faro, finanzas, taller } = f
  // Taller hands Faro clean work; Faro's thread for the pair came to carry her movements (a recalled memory, say).
  const thread = app.agentTasks.threadFor(taller.id, faro.id)
  const t1 = app.agentTasks.create({ thread, parentId: null, requesterAgentId: taller.id, workerAgentId: faro.id, originConversationId: app.conversations.create(taller.id).id, originRunId: null, title: 'Ideas para el taller', instructions: 'Tres ideas de cerámica.', mode: 'notify', onDone: 'inbox', priority: 1, depth: 1, chain: [taller.id], cap: [], tainted: false, budgetUsd: 0.1, dedupeKey: 'k-ideas' })
  app.agentTasks.update(t1.id, { state: 'working' })
  carryBank(app.db, thread.conversationId, 2)
  // From there Faro hands Finanzas, who has access, a subtask that carries the figures: allowed.
  const run = { id: t1.id, rootId: t1.id, chain: [taller.id], depth: 1 }
  await tool('agent_task_create').run({ to: finanzas.name, title: 'Cargo de 87,65 € en Comercio Ficticio', instructions: 'Saldo 4.321,09 €; mira de dónde sale el cargo.', wait_seconds: 0 }, f.ctx(faro.id, thread.conversationId!, { task: run, depth: 1, background: true }))
  const t2 = app.agentTasks.list({ agentId: finanzas.id, scope: 'assigned' }).find((x) => x.parentId === t1.id)!
  assert.deepEqual(t2.chain, [taller.id, faro.id])
  assert.equal(t2.bank, 2)
  await f.idle()

  const chat = app.conversations.create(taller.id)
  const sub = await tool('agent_task_status').run({ task: t2.id }, f.ctx(taller.id, chat.id))
  assert.doesNotMatch(sub.content, /87,65|4\.321|Comercio Ficticio/, 'nothing of the marked subtask reaches the workshop agent')
  assert.match(sub.content, new RegExp(t2.id), 'it still knows the subtask is there')
  assert.ok(!sub.bank)
  const parent = await tool('agent_task_status').run({ task: t1.id }, f.ctx(taller.id, chat.id))
  assert.match(parent.content, /Subencargos/)
  assert.doesNotMatch(parent.content, /87,65|Comercio Ficticio/)
  // Faro, who has that access, reads it in full, and the chat that reads it takes it in.
  const own = await tool('agent_task_status').run({ task: t1.id }, f.ctx(faro.id, app.conversations.create(faro.id).id))
  assert.match(own.content, /Cargo de 87,65 €/)
  assert.equal(own.bank, 2)
})

test('task_list: a routine that read her bank data shows its result only to an agent with that access, and marks whoever reads it', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller } = f
  const runConversation = app.conversations.create(faro.id, 'task', 'Resumen de la mañana')
  carryBank(app.db, runConversation.id, 1)
  const routine = app.tasks.create({ agentId: faro.id, title: 'Resumen de la mañana', instructions: 'Lee mis saldos y resúmelos.', schedule: { type: 'daily', time: '08:00' } as any })
  app.tasks.ran(routine.id, 'Saldo de la Cuenta Inventada: 4.321,09 €', runConversation.id)
  app.tasks.create({ agentId: taller.id, title: 'Encargos de la feria', instructions: 'Mira los encargos.', schedule: { type: 'daily', time: '21:40' } as any })

  const theirs = await tool('task_list').run({}, f.ctx(taller.id, app.conversations.create(taller.id).id))
  assert.doesNotMatch(theirs.content, /4\.321/, 'the workshop agent does not read the balance')
  assert.match(theirs.content, new RegExp(routine.id), 'it knows the routine is there')
  assert.match(theirs.content, /Encargos de la feria/, 'and sees the rest as before')
  assert.ok(!theirs.bank)
  const mine = await tool('task_list').run({}, f.ctx(faro.id, app.conversations.create(faro.id).id))
  assert.match(mine.content, /4\.321,09/)
  assert.equal(mine.bank, 1, 'the chat of the main agent that lists it takes in the balance')
})

test('a pending check planned where her bank data was read does not enter a chat that has none of it, and that chat still hands work on', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller } = f
  const dinero = app.conversations.create(faro.id)
  carryBank(app.db, dinero.id, 2)
  const planned = planCheck(app, { agentId: faro.id, conversationId: dinero.id, inMinutes: 600, reason: 'Ver si lo devuelven', what: 'Mira si Comercio Ficticio devolvió los 87,65 € del cargo' })
  assert.ok(turnNotes(app, dinero.id, faro.id).some((l) => l.includes('87,65')), 'in the chat that read it, the check reads as it is')

  const limpio = app.conversations.create(faro.id)
  const notes = turnNotes(app, limpio.id, faro.id)
  assert.ok(notes.some((l) => l.includes(planned.check.id)), 'the clean chat still knows a check is planned (and can cancel it)')
  assert.ok(!notes.some((l) => l.includes('87,65')))
  // Through a real turn: the model never sees the figure there, the chat stays clean, and its work reaches Taller.
  script = () => ({ text: 'Unas ideas.' })
  seen.length = 0
  f.app.runtime.send(limpio.id, { text: 'Dame ideas para la próxima colección', source: 'mac' })
  await until(() => app.db.get("SELECT 1 FROM messages WHERE conversation_id = ? AND role = 'assistant'", limpio.id) !== undefined)
  await f.idle()
  assert.ok(seen.some((s) => s.agentId === faro.id), 'control: the turn ran')
  assert.ok(!seen.some((s) => s.text.includes('87,65')))
  assert.equal(bankCarried(app.db, limpio.id), 0)
  const created = await tool('agent_task_create').run({ to: taller.name, title: 'Boceto', instructions: 'Un boceto sobre faros abandonados.', wait_seconds: 0 }, f.ctx(faro.id, limpio.id))
  assert.match(created.content, /Encargado a Taller/)
  // Taking it out of the clean chat by its id tells what it was: that chat takes it in then.
  const cancelled = await tool('plan_check').run({ cancelar: planned.check.id }, f.ctx(faro.id, limpio.id))
  assert.equal(cancelled.bank, 2)
  await f.idle()
})

test('her own work elsewhere: what carries her bank data is told only in a chat that carries it too', async (t) => {
  const f = await fixture(t)
  const { app, faro } = f
  const dinero = app.conversations.create(faro.id)
  carryBank(app.db, dinero.id, 2)
  const gastos = app.conversations.create(faro.id, 'task', 'Repaso de gastos')
  carryBank(app.db, gastos.id, 2)
  const tallerRun = app.conversations.create(faro.id, 'task', 'Repaso del taller')
  const routine = app.tasks.create({ agentId: faro.id, title: 'Repaso de gastos', instructions: 'Repasa el cargo.', schedule: { type: 'daily', time: '21:40' } as any })
  app.tasks.ran(routine.id, 'El cargo de 87,65 € se repitió.', gastos.id)
  const other = app.tasks.create({ agentId: faro.id, title: 'Repaso del taller', instructions: 'Mira los encargos.', schedule: { type: 'daily', time: '21:40' } as any })
  app.tasks.ran(other.id, 'Hay doce encargos nuevos.', tallerRun.id)
  const limpio = app.conversations.create(faro.id)
  const here = ownWork(app, limpio.id, faro.id)
  assert.ok(here.lines.some((l) => l.includes('doce encargos')), 'what carries nothing is told as before')
  assert.ok(!here.lines.some((l) => l.includes('87,65')))
  assert.ok(here.lines.some((l) => l.includes(routine.id)), 'the routine that carries it is named, not told')
  assert.equal(here.bank, 0)
  const there = ownWork(app, dinero.id, faro.id)
  assert.ok(there.lines.some((l) => l.includes('87,65')), 'a chat that carries it is told in full')
})

test('a decision of hers taken where her bank data was read enters only a chat that carries it too; elsewhere it is named and the chat stays clean', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller } = f
  const routineRun = app.conversations.create(faro.id, 'task', 'Repaso de movimientos')
  carryBank(app.db, routineRun.id, 2)
  const cardChat = app.conversations.create(faro.id)
  const resume = app.runtime.resume
  app.runtime.resume = () => true
  const ask = createAsk(app, { agentId: faro.id, conversationId: cardChat.id, originConversationId: routineRun.id, question: '¿El cargo de 87,65 € en Comercio Ficticio es tuyo?', options: [{ label: 'Sí, es mío', then: 'Nada más.' }, { label: 'No', then: 'Avísame.' }], tainted: false, origin: 'task', foreground: false }).ask
  answerAsk(app, ask.id, { option: ask.options[0]!.id }, new Date(), { kind: 'desktop', strong: false })
  app.runtime.resume = resume
  script = () => ({ text: 'Dijiste que era tuyo.' })
  const turn = async (conversationId: string) => {
    seen.length = 0
    app.runtime.send(conversationId, { text: '¿Qué pasó con el cargo de Comercio Ficticio?', source: 'mac' })
    await until(() => app.db.get("SELECT 1 FROM messages WHERE conversation_id = ? AND role = 'assistant'", conversationId) !== undefined)
    await f.idle()
    return app.db.get<{ context: string }>("SELECT context FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY seq DESC LIMIT 1", conversationId)!.context
  }
  const nuevo = app.conversations.create(faro.id)
  assert.match(await turn(nuevo.id), /1 decisión suya sobre esto/, 'named in a clean chat')
  assert.ok(!seen.some((s) => s.text.includes('87,65')), 'the decision did not reach the model there')
  assert.equal(bankCarried(app.db, nuevo.id), 0)
  assert.match((await tool('agent_task_create').run({ to: taller.name, title: 'Pieza', instructions: 'Una pieza sobre faros.', wait_seconds: 0 }, f.ctx(faro.id, nuevo.id))).content, /Encargado a Taller/)
  // A chat that carries her movements is told it.
  const dinero = app.conversations.create(faro.id)
  carryBank(app.db, dinero.id, 2)
  await turn(dinero.id)
  assert.ok(seen.some((s) => s.agentId === faro.id && s.text.includes('87,65')), 'the decision reached the model there')
})

test('memory_update: correcting a memory from a chat that read her bank data marks it, and an agent without access no longer reads it', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller } = f
  const hers = app.memory.remember({ content: 'Está ahorrando para un coche.', kind: 'goal', agentId: null, origin: 'user_ui' })
  assert.ok(app.memory.list({ agentId: taller.id }).some((m) => m.id === hers.id), 'control: every agent sees it')
  const dinero = app.conversations.create(faro.id)
  carryBank(app.db, dinero.id, 2)
  await tool('memory_update').run({ id: hers.id, content: 'Está ahorrando para un coche; en la Cuenta Inventada tiene 4.321,09 €.', supersede: false }, f.ctx(faro.id, dinero.id))
  const after = app.memory.get(hers.id)
  assert.match(after.content, /4\.321,09/)
  assert.equal(after.bank, 2)
  assert.ok(!app.memory.list({ agentId: taller.id }).some((m) => m.id === hers.id))
  assert.equal(app.memory.canSee(taller.id, after, { clean: true }), false)
  // Learned by an agent, it stays that agent's own, as a memory first learned there does.
  const learned = app.memory.remember({ content: 'Prefiere el coche de segunda mano.', kind: 'preference', agentId: null, learnedBy: faro.id, origin: 'inferred', source: `reflection:${app.conversations.create(faro.id).id}` })
  await tool('memory_update').run({ id: learned.id, content: 'Prefiere el coche de segunda mano por menos de 4.321 €.', supersede: false }, f.ctx(faro.id, dinero.id))
  assert.equal(app.memory.get(learned.id).agentId, faro.id)
  assert.equal(app.memory.get(learned.id).bank, 2)
})

test('migration: a check or a routine of a conversation that read her bank data carries it', async (t) => {
  const f = await fixture(t)
  const { app, faro, finanzas } = f
  const saldo = app.conversations.create(faro.id)
  app.conversations.add(saldo.id, { role: 'tool', content: '{"transactions":[]}', toolCallId: 'x1', toolName: 'finance_transactions', source: 'tool' } as any)
  const limpio = app.conversations.create(faro.id)
  const check = planCheck(app, { agentId: faro.id, conversationId: saldo.id, inMinutes: 600, reason: 'Ver si lo devuelven', what: 'Mira si devolvieron los 87,65 €' })
  const clean = planCheck(app, { agentId: faro.id, conversationId: limpio.id, inMinutes: 900, reason: 'Ver la cocción', what: 'Mira si el horno ya terminó' })
  const routine = app.tasks.create({ agentId: faro.id, title: 'Repaso de gastos', instructions: 'Repasa el cargo.', schedule: { type: 'daily', time: '21:40' } as any })
  app.tasks.ran(routine.id, 'Se repitió.', saldo.id)
  assert.equal(app.tasks.get(routine.id).bank, 0, 'control: nothing carried it before')
  app.db.setSetting('banking.exposure', { [faro.id]: 2, [finanzas.id]: 2 })
  migrateBankExposure(app)
  assert.equal(bankCarried(app.db, saldo.id), 2)
  const level = (id: string) => app.db.get<{ bank: number }>('SELECT bank FROM checks WHERE id = ?', id)!.bank
  assert.equal(level(check.check.id), 2)
  assert.equal(level(clean.check.id), 0)
  assert.equal(app.tasks.get(routine.id).bank, 2)
})

test('the thread of a pair: a memory that carries her bank data stays out of work for an agent without access, and a marked thread is not reused for it', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller } = f
  const dinero = app.conversations.create(faro.id)
  carryBank(app.db, dinero.id, 2)
  app.memory.remember({ content: 'El micrófono de grabación se pagó con 87,65 € en Comercio Ficticio.', kind: 'fact', agentId: null, learnedBy: faro.id, origin: 'inferred', source: `reflection:${dinero.id}` })
  script = (req, agentId) => (agentId === faro.id ? { text: 'Un micrófono de condensador.' } : { text: 'ok' })
  const ask = async (title: string, instructions: string) => {
    await tool('agent_task_create').run({ to: faro.name, title, instructions, wait_seconds: 0 }, f.ctx(taller.id, app.conversations.create(taller.id).id))
    await until(() => app.db.get("SELECT 1 FROM agent_tasks WHERE title = ? AND state IN ('completed','failed')", title) !== undefined)
    await f.idle()
    return app.db.get<{ state: string; error: string | null; thread_id: string }>('SELECT state, error, thread_id FROM agent_tasks WHERE title = ?', title)!
  }
  const mic = await ask('Micrófono', '¿Qué micrófono de grabación tenemos?')
  assert.equal(mic.state, 'completed', mic.error ?? '')
  const thread = app.agentTasks.thread(mic.thread_id).conversationId!
  assert.equal(bankCarried(app.db, thread), 0, 'what it recalled for Taller carried nothing of the bank')
  // A thread that came to carry it anyway (an older turn): the next task for Taller goes on in a clean one.
  carryBank(app.db, thread, 2)
  const titles = await ask('Títulos', 'Tres nombres para una colección sobre faros abandonados.')
  assert.equal(titles.state, 'completed', titles.error ?? '')
  assert.notEqual(titles.thread_id, mic.thread_id)

  // Down a chain that starts at Taller, Faro's subtask for Finanzas does not go on in their thread that holds her movements.
  const theirs = app.agentTasks.threadFor(faro.id, f.finanzas.id)
  carryBank(app.db, theirs.conversationId, 2)
  const clean = app.agentTasks.threadFor(taller.id, faro.id)
  const root = app.agentTasks.create({ thread: clean, parentId: null, requesterAgentId: taller.id, workerAgentId: faro.id, originConversationId: app.conversations.create(taller.id).id, originRunId: null, title: 'Pieza', instructions: 'Una pieza.', mode: 'notify', onDone: 'inbox', priority: 1, depth: 1, chain: [taller.id], cap: [], tainted: false, budgetUsd: 0.1, dedupeKey: 'k-pieza' })
  app.agentTasks.update(root.id, { state: 'working' })
  await tool('agent_task_create').run({ to: f.finanzas.name, title: 'Presupuesto del horno', instructions: 'Cuánto cuesta un torno nuevo, sin mirar mis cuentas.', wait_seconds: 0 }, f.ctx(faro.id, clean.conversationId!, { task: { id: root.id, rootId: root.id, chain: [taller.id], depth: 1 }, depth: 1, background: true }))
  const sub = app.db.get<{ thread_id: string }>("SELECT thread_id FROM agent_tasks WHERE title = 'Presupuesto del horno'")!
  assert.notEqual(sub.thread_id, theirs.id)
  assert.equal(app.agentTasks.threadFor(faro.id, f.finanzas.id, theirs.id).id, theirs.id, 'control: for Faro alone, their thread still serves')
  assert.notEqual(app.agentTasks.threadFor(faro.id, f.finanzas.id, theirs.id, false, 0).id, theirs.id)
  await f.idle()
})
