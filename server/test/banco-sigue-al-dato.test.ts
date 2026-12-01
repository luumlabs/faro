import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Her bank data follows what read it, not the agent (services/bank-context.ts). For example: if the main
 * agent had once read bank movements, it must still hand clean work to a specialist without bank access (an
 * invented ceramics workshop's agent), whatever the work was; not even after she approved a card. Now a conversation that read
 * nothing of the bank hands work to anyone, and one that did keeps it from whoever may not see it: directly, through
 * a chain, a board, a result or a memory. Every name and figure here is made up.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { agentTools } = await import('../src/tools/agents.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { Banking } = await import('../src/services/banking.ts')
const { BankAdapters } = await import('../src/services/banking-providers.ts')
const { bankCarried, carryBank, migrateBankExposure } = await import('../src/services/bank-context.ts')
const { planCheck, ownWork } = await import('../src/services/vigia.ts')
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { Tool, ToolContext } from '../src/tools/types.ts'

type Call = { name: string; args: unknown }
let script: (req: ChatRequest, agentId: string) => { text?: string; calls?: Call[] } = () => ({ text: 'ok' })
let n = 0
PROVIDERS.push({
  id: 'fake-banco-dato',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const r = script(req, String(req.cacheKey ?? '').replace(/^agent:/, '').replace(/:.*$/, ''))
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

const last = (req: ChatRequest) => req.messages.at(-1)
const tool = (name: string) => (agentTools.find((t) => t.name === name) ?? coreTools.find((t) => t.name === name))! as Tool<any>

async function fixture(t: { after(fn: () => unknown): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-banco-dato-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('autonomy', 'auto')
  const mk = (template: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, provider: 'fake-banco-dato', model: 'm', reasoning: 'off', ...extra } as any)
  const faro = mk('main', { role: 'main', name: 'Faro' })
  const finanzas = mk('finance', { name: 'Finanzas' })
  // A specialist with no bank access at all: the invented ceramics workshop's agent.
  const taller = mk('research', { name: 'Taller' })
  const banking = new Banking(app.db, app.secrets, new BankAdapters(async (url) => ({ status: 200, body: url.pathname.includes('/claim/') ? 'https://u:p@bridge.simplefin.org/simplefin' : JSON.stringify(feed) })))
  ;(app as any).banking = banking
  await banking.connect('simplefin', { setupToken })
  app.db.setSetting('banking.agent', finanzas.id)
  banking.setAccess(faro.id, 'transactions')
  banking.setAccess(finanzas.id, 'transactions')
  t.after(async () => {
    script = () => ({ text: 'ok' })
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const ctx = (agentId: string, conversationId: string, extra: Partial<ToolContext> = {}): ToolContext => ({ app, agent: app.agents.get(agentId), conversationId, runId: `run_${conversationId}`, signal: new AbortController().signal, depth: 0, tainted: false, ...extra })
  const idle = () => until(() => app.runtime.running().length === 0)
  return { app, faro, finanzas, taller, banking, ctx, idle }
}

/** Faro reads her movements in this chat, through a real turn (the finance tool marks it). */
async function readMovements(f: Awaited<ReturnType<typeof fixture>>, conversationId: string) {
  script = (req, agentId) => {
    const m = last(req)
    if (agentId === f.faro.id && m?.role === 'user' && m.content.includes('movimientos')) return { calls: [{ name: 'finance_transactions', args: {} }] }
    return { text: 'Hecho.' }
  }
  f.app.runtime.send(conversationId, { text: '¿Qué movimientos tengo este mes?', source: 'mac' })
  await until(() => f.app.db.get("SELECT 1 FROM messages WHERE conversation_id = ? AND role = 'tool' AND tool_name = 'finance_transactions'", conversationId) !== undefined)
  await f.idle()
}

test('the case: a clean task from the main agent reaches an agent without bank access, even after it read her movements elsewhere', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller } = f
  // How she had it: the main agent and Finanzas marked for good by an old read.
  app.db.setSetting('banking.exposure', { [faro.id]: 2, [f.finanzas.id]: 2 })
  migrateBankExposure(app)
  assert.equal(app.db.get("SELECT 1 FROM settings WHERE key = 'banking.exposure'"), undefined, 'the old mark per agent is gone')

  const dinero = app.conversations.create(faro.id)
  await readMovements(f, dinero.id)
  assert.equal(bankCarried(app.db, dinero.id), 2, 'the chat that read her movements carries them')

  const limpio = app.conversations.create(faro.id)
  assert.equal(bankCarried(app.db, limpio.id), 0)
  const created = await tool('agent_task_create').run({ to: taller.name, title: 'Boceto de la próxima colección', instructions: 'Prepara un boceto de cinco piezas sobre faros abandonados.', wait_seconds: 0 }, f.ctx(faro.id, limpio.id))
  assert.match(created.content, /Encargado a Taller/)
  const task = app.db.get<{ bank: number; worker_agent_id: string }>("SELECT bank, worker_agent_id FROM agent_tasks WHERE title = 'Boceto de la próxima colección'")!
  assert.equal(task.worker_agent_id, taller.id)
  assert.equal(task.bank, 0)

  // From the chat that read her movements, nothing reaches it: a task, a question, a note, a handoff or a board.
  const refused = /lleva datos del banco.*Taller no tiene acceso/s
  await assert.rejects(tool('agent_task_create').run({ to: taller.name, title: 'Otro boceto', instructions: 'Un catálogo sobre lo que gasto.', wait_seconds: 0 }, f.ctx(faro.id, dinero.id)), refused)
  await assert.rejects(tool('agent_ask').run({ agent: taller.name, question: '¿Qué te parece este gasto?' }, f.ctx(faro.id, dinero.id)), refused)
  await assert.rejects(tool('agent_message').run({ to: taller.name, text: 'Para que lo sepas.' }, f.ctx(faro.id, dinero.id)), refused)
  await assert.rejects(tool('agent_handoff').run({ to: taller.name, summary: 'Lo de sus cuentas', reason: 'Es suyo' }, f.ctx(faro.id, dinero.id)), refused)
  await assert.rejects(tool('board_create').run({ title: 'Plan', members: [taller.name] }, f.ctx(faro.id, dinero.id)), refused)
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM agent_tasks WHERE title = 'Otro boceto'")!.n, 0)
  // The reason says what to do, and no card is offered for what no grant opens; where the way is open, none is needed.
  await assert.rejects(Promise.resolve().then(() => tool('agent_grant_request').describe({ agent: taller.name, scope: 'task', mode: 'write', reason: 'Para encargarle' }, f.ctx(faro.id, dinero.id))), /Una concesión no lo cambia.*sin datos del banco/s)
  await assert.rejects(Promise.resolve().then(() => tool('agent_grant_request').describe({ agent: taller.name, scope: 'task', mode: 'write', reason: 'Para encargarle' }, f.ctx(faro.id, limpio.id))), /No hace falta/)
  const directory = await tool('agent_directory').run({ agent: taller.name }, f.ctx(faro.id, dinero.id))
  assert.match(directory.content, /encargos: Esta conversación lleva datos del banco/)
  assert.match((await tool('agent_directory').run({ agent: taller.name }, f.ctx(faro.id, limpio.id))).content, /encargos: disponibles/)
  // An agent with that access still gets it, from that very chat.
  const toFinance = await tool('agent_message').run({ to: f.finanzas.name, text: 'Revisa el cargo de Comercio Ficticio.' }, f.ctx(faro.id, dinero.id))
  assert.match(toFinance.content, /Nota en el buzón de Finanzas/)
  assert.equal(app.db.get<{ bank: number }>("SELECT bank FROM agent_messages WHERE body LIKE 'Revisa el cargo%'")!.bank, 2)
  await f.idle()
})

test('a chain: what a worker read comes back with its result, and the conversation that asked keeps it from whoever may not see it', async (t) => {
  const f = await fixture(t)
  const { app, faro, finanzas, taller } = f
  const chat = app.conversations.create(faro.id)
  script = (req, agentId) => {
    const m = last(req)
    if (agentId === finanzas.id && m?.role === 'user' && m.content.includes('Lee mis movimientos')) return { calls: [{ name: 'finance_transactions', args: {} }] }
    if (agentId === finanzas.id && m?.role === 'tool' && m.toolName === 'finance_transactions') return { text: 'Gastaste 87,65 € en Comercio Ficticio.' }
    return { text: 'Listo.' }
  }
  // Her request reads nothing of the bank: the task goes out clean.
  await tool('agent_task_create').run({ to: finanzas.name, title: 'Gasto del mes', instructions: 'Lee mis movimientos y dime cuánto gasté.', wait_seconds: 0, on_done: 'resume' }, f.ctx(faro.id, chat.id))
  await until(() => app.db.get("SELECT 1 FROM agent_tasks WHERE title = 'Gasto del mes' AND state = 'completed'") !== undefined)
  await f.idle()
  const task = app.db.get<{ id: string; bank: number; thread_id: string }>("SELECT id, bank, thread_id FROM agent_tasks WHERE title = 'Gasto del mes'")!
  const thread = app.agentTasks.thread(task.thread_id).conversationId!
  assert.equal(bankCarried(app.db, thread), 2, 'the worker read her movements in its thread')
  assert.equal(task.bank, 2, 'and its result carries them')
  await until(() => bankCarried(app.db, chat.id) === 2)
  assert.equal(bankCarried(app.db, chat.id), 2, 'the conversation that asked took them in with the result')
  await assert.rejects(tool('agent_task_create').run({ to: taller.name, title: 'Pieza', instructions: 'Un catálogo con esas cifras.', wait_seconds: 0 }, f.ctx(faro.id, chat.id)), /lleva datos del banco/)

  // Down the chain: the worker, in that thread, cannot pass it on either, even with a grant she gave between the two.
  app.broker.addGrant({ ownerAgentId: taller.id, peerAgentId: finanzas.id, scope: 'task', mode: 'write', createdBy: 'person' })
  const run = { id: task.id, rootId: task.id, chain: [faro.id], depth: 1 }
  await assert.rejects(tool('agent_task_create').run({ to: taller.name, title: 'Catálogo de cuentas', instructions: 'Haz un catálogo con lo que gasta.', wait_seconds: 0 }, f.ctx(finanzas.id, thread, { task: run })), /lleva datos del banco/)
  // Her grants still decide between specialists, from a conversation with nothing of the bank.
  const clean = app.conversations.create(finanzas.id)
  assert.equal(app.broker.route(finanzas, taller, 'task', bankCarried(app.db, clean.id)).ok, true)
  app.broker.revokeGrant(app.broker.grants({ agentId: taller.id })[0]!.id)
  assert.equal(app.broker.route(finanzas, taller, 'task', bankCarried(app.db, clean.id)).ok, false)
  // An agent without access in the chain never makes the worker read: the bank's own check, as before.
  await assert.rejects(app.banking.forAgent(finanzas.id, 'transactions', [taller.id]), /no tiene acceso/)
})

test('a result that carries her bank data is not delivered to a requester without that access', async (t) => {
  const f = await fixture(t)
  const { app, faro, finanzas } = f
  app.banking.setAccess(faro.id, 'none')
  const chat = app.conversations.create(faro.id)
  // Finanzas looks up what it learned where it read her movements: its thread takes them in while it works.
  const learnedThere = app.conversations.create(finanzas.id)
  carryBank(app.db, learnedThere.id, 2)
  app.memory.remember({ content: 'La semana pasada hubo un cargo de 87,65 € en Comercio Ficticio.', kind: 'fact', agentId: finanzas.id, learnedBy: finanzas.id, origin: 'inferred', source: `reflection:${learnedThere.id}` })
  script = (req, agentId) => {
    const m = last(req)
    if (agentId === finanzas.id && m?.role === 'user' && m.content.includes('Resume la semana')) return { calls: [{ name: 'memory_search', args: { query: 'cargo Comercio Ficticio' } }] }
    if (agentId === finanzas.id && m?.role === 'tool' && m.toolName === 'memory_search') return { text: 'Esta semana: 87,65 € en Comercio Ficticio.' }
    return { text: 'ok' }
  }
  await tool('agent_task_create').run({ to: finanzas.name, title: 'Semana', instructions: 'Resume la semana.', wait_seconds: 0 }, f.ctx(faro.id, chat.id))
  await until(() => app.db.get("SELECT 1 FROM agent_tasks WHERE title = 'Semana' AND state IN ('failed','completed')") !== undefined)
  await f.idle()
  const done = app.db.get<{ id: string; state: string; error: string; result: string | null }>("SELECT id, state, error, result FROM agent_tasks WHERE title = 'Semana'")!
  assert.equal(done.state, 'failed')
  assert.match(done.error, /El resultado lleva datos del banco y Faro no tiene acceso/)
  assert.equal(done.result, null)
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM agent_messages WHERE body LIKE '%87,65%'")!.n, 0, 'nothing of it reaches the requester')
  assert.equal(bankCarried(app.db, chat.id), 0)
  // Through the tool the worker is told the same, with no data in it.
  const thread = app.agentTasks.thread(app.agentTasks.get(done.id).threadId)
  assert.equal(bankCarried(app.db, thread.conversationId), 2, 'control: the thread took her movements in')
  const second = app.agentTasks.create({ thread, parentId: null, requesterAgentId: faro.id, workerAgentId: finanzas.id, originConversationId: chat.id, originRunId: null, title: 'Otra', instructions: 'x', mode: 'notify', onDone: 'inbox', priority: 1, depth: 1, chain: [faro.id], cap: [], tainted: false, budgetUsd: 0.1, dedupeKey: 'k-otra' })
  await assert.rejects(tool('agent_task_update').run({ task: second.id, state: 'completed', message: 'Saldo: 4.321,09 €' }, f.ctx(finanzas.id, thread.conversationId!, { task: { id: second.id, rootId: second.id, chain: [faro.id], depth: 1 } })), /El resultado lleva datos del banco/)
})

test('a board: a post from a conversation that read her bank data reaches only members with that access', async (t) => {
  const f = await fixture(t)
  const { app, faro, finanzas, taller } = f
  const limpio = app.conversations.create(faro.id)
  const dinero = app.conversations.create(faro.id)
  carryBank(app.db, dinero.id, 2)
  await tool('board_create').run({ title: 'Lanzamiento', members: [taller.name, finanzas.name] }, f.ctx(faro.id, limpio.id))
  await tool('board_create').run({ title: 'Cuentas', members: [finanzas.name] }, f.ctx(faro.id, limpio.id))
  await assert.rejects(tool('board_post').run({ board: 'Lanzamiento', kind: 'note', text: 'El presupuesto del mes es de 4.321 €.' }, f.ctx(faro.id, dinero.id)), /Taller no tiene acceso/)
  assert.match((await tool('board_post').run({ board: 'Lanzamiento', kind: 'note', text: 'La colección sale el viernes.' }, f.ctx(faro.id, limpio.id))).content, /Publicado/)
  assert.match((await tool('board_post').run({ board: 'Cuentas', kind: 'note', text: 'Revisa el cargo de 87,65 €.' }, f.ctx(faro.id, dinero.id))).content, /Publicado/)
  const finanzasChat = app.conversations.create(finanzas.id)
  const read = await tool('board_read').run({ board: 'Cuentas' }, f.ctx(finanzas.id, finanzasChat.id))
  assert.equal(read.bank, 2, 'whoever reads it takes in what it carries')
  assert.equal(app.boards.unread(taller.id).bank, 0, 'what the workshop agent reads carries nothing')
  assert.ok(!app.boards.unread(taller.id).lines.some((l) => l.includes('4.321')))
})

test('memories: one learned where her bank data was read carries it and does not enter a clean chat on its own; looked for on purpose, it marks the chat; one learned elsewhere is free', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller } = f
  const dinero = app.conversations.create(faro.id)
  carryBank(app.db, dinero.id, 2)
  const limpio = app.conversations.create(faro.id)
  const banked = app.memory.remember({ content: 'El alquiler del estudio de grabación son 640 euros al mes.', kind: 'fact', learnedBy: faro.id, agentId: null, source: `reflection:${dinero.id}`, origin: 'inferred' })
  assert.equal(banked.bank, 2)
  assert.equal(banked.agentId, faro.id, 'it stays its learner\'s own')
  assert.equal(app.memory.canSee(taller.id, banked, { clean: true }), false)
  const free = app.memory.remember({ content: 'Su taller abre los viernes por la tarde.', kind: 'fact', learnedBy: faro.id, agentId: null, source: `reflection:${limpio.id}`, origin: 'inferred' })
  assert.equal(free.bank, 0)
  assert.ok(app.memory.list({ agentId: taller.id }).some((m) => m.id === free.id), 'what was learned with nothing of the bank reaches every agent, as before')
  // A clean chat that asks about it: the marked one is named in the turn, not told, and the chat stays clean.
  script = () => ({ text: 'De acuerdo.' })
  const otro = app.conversations.create(faro.id)
  app.runtime.send(otro.id, { text: '¿Cuánto es el alquiler del estudio de grabación?', source: 'mac' })
  await until(() => app.db.get("SELECT 1 FROM messages WHERE conversation_id = ? AND role = 'assistant'", otro.id) !== undefined)
  await f.idle()
  const asked = app.db.get<{ recalled: string | null; context: string }>("SELECT recalled, context FROM messages WHERE conversation_id = ? AND role = 'user'", otro.id)!
  assert.ok(!(asked.recalled ?? '').includes(banked.id))
  assert.doesNotMatch(asked.context, /640/)
  assert.match(asked.context, /1 recuerdo relacionado \(memory_search\)/)
  assert.equal(bankCarried(app.db, otro.id), 0)
  // Looked for on purpose, it marks the chat from then on.
  const found = await tool('memory_search').run({ query: 'alquiler taller cerámica' }, f.ctx(faro.id, otro.id))
  assert.match(found.content, /640 euros/)
  assert.equal(found.bank, 2)
  // An agent with access reads it through the broker only with her grant, and one without never does.
  app.db.run("UPDATE memories SET visibility = 'shared' WHERE id = ?", banked.id)
  app.broker.addGrant({ ownerAgentId: faro.id, peerAgentId: taller.id, scope: 'memory', mode: 'read', createdBy: 'person' })
  const shared = await app.broker.readMemories({ peer: taller, owner: faro, query: 'alquiler taller cerámica' })
  assert.ok(!shared.memories.some((m) => m.id === banked.id))
})

test('a routine or a check planned where her bank data was read carries it into its runs and into what it reports', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller } = f
  const dinero = app.conversations.create(faro.id)
  carryBank(app.db, dinero.id, 2)
  const limpio = app.conversations.create(faro.id)
  await tool('task_schedule').run({ title: 'Repaso de gastos', instructions: 'Repasa el cargo de 87,65 € cada noche.', daily_at: '21:40', en_esta_conversacion: false }, f.ctx(faro.id, dinero.id))
  await tool('task_schedule').run({ title: 'Repaso del taller', instructions: 'Mira los encargos de la última feria.', daily_at: '21:40', en_esta_conversacion: false }, f.ctx(faro.id, limpio.id))
  const routine = (title: string) => app.tasks.list().find((r) => r.title === title)!
  assert.equal(routine('Repaso de gastos').bank, 2)
  assert.equal(routine('Repaso del taller').bank, 0)
  await assert.rejects(tool('task_schedule').run({ title: 'Catálogo de gastos', instructions: 'Un catálogo con el cargo.', daily_at: '21:40', agent: taller.name }, f.ctx(faro.id, dinero.id)), /lleva datos del banco/)
  // Its run, in a conversation of its own, carries it from its first step; the other one's, nothing.
  script = () => ({ text: 'Hecho.' })
  await app.runtime.runTask(routine('Repaso de gastos'))
  await app.runtime.runTask(routine('Repaso del taller'))
  await f.idle()
  assert.equal(bankCarried(app.db, routine('Repaso de gastos').conversationId!), 2)
  assert.equal(bankCarried(app.db, routine('Repaso del taller').conversationId!), 0)
  // Its result, told in another chat as its own work, carries what its run read.
  app.tasks.ran(routine('Repaso de gastos').id, 'El cargo de 87,65 € se repitió.', routine('Repaso de gastos').conversationId!)
  app.tasks.ran(routine('Repaso del taller').id, 'Hay doce encargos nuevos.', routine('Repaso del taller').conversationId!)
  // In a chat that carries it, as it is; in one that does not, named but not told, so that chat stays clean.
  const own = ownWork(app, dinero.id, faro.id)
  assert.ok(own.lines.some((l) => l.includes('87,65')), 'the routine\'s result is told there')
  assert.equal(own.bank, 2)
  const other = ownWork(app, app.conversations.create(faro.id).id, faro.id)
  assert.ok(!other.lines.some((l) => l.includes('87,65')))
  assert.ok(other.lines.some((l) => l.includes(routine('Repaso de gastos').id)))
  assert.equal(other.bank, 0)
  const check = planCheck(app, { agentId: faro.id, conversationId: dinero.id, inMinutes: 60, reason: 'Ver si se repite', what: 'Mira si el cargo de Comercio Ficticio se repite' })
  assert.equal(app.db.get<{ bank: number }>('SELECT bank FROM checks WHERE id = ?', check.check.id)!.bank, 2)
})

test('migration: the old mark per agent becomes marks on what holds her bank data, and clean work is no longer blocked', async (t) => {
  const f = await fixture(t)
  const { app, faro, finanzas, taller } = f
  const add = (conversationId: string, m: Record<string, unknown>) => app.conversations.add(conversationId, { role: 'user', content: '', source: 'mac', ...m } as any)
  const leyo = app.conversations.create(faro.id)
  add(leyo.id, { content: '¿Cuánto tengo?' })
  add(leyo.id, { role: 'tool', content: '{"accounts":[]}', toolCallId: 'x1', toolName: 'finance_accounts', source: 'tool' })
  const saldo = app.conversations.create(faro.id)
  add(saldo.id, { role: 'tool', content: '{"transactions":[]}', toolCallId: 'x2', toolName: 'finance_transactions', source: 'tool' })
  const resultado = app.conversations.create(faro.id)
  add(resultado.id, { role: 'user', content: 'Finanzas terminó:\n<mensaje_de_agente de="Finanzas" tipo="reply" valla="abc">\nGastaste poco.\n</mensaje_de_agente valla="abc">', source: 'agent:Finanzas', hidden: true })
  const deTaller = app.conversations.create(faro.id)
  add(deTaller.id, { role: 'user', content: '<mensaje_de_agente de="Taller" tipo="reply" valla="abd">\nEl boceto está listo.\n</mensaje_de_agente valla="abd">', source: 'agent:Taller', hidden: true })
  const limpio = app.conversations.create(faro.id)
  add(limpio.id, { content: 'Hazme un guion sobre faros.' })
  const learned = app.memory.remember({ content: 'Tiene la cuenta de ahorro en el banco inventado.', kind: 'fact', learnedBy: faro.id, agentId: faro.id, source: `reflection:${saldo.id}`, origin: 'inferred' })
  const hers = app.memory.remember({ content: 'Le gustan los documentales de faros.', kind: 'preference', learnedBy: faro.id, agentId: null, source: `reflection:${limpio.id}`, origin: 'inferred' })
  const orphan = app.memory.remember({ content: 'Prefiere revisar los cargos de la cuenta corriente los domingos.', kind: 'preference', learnedBy: finanzas.id, agentId: finanzas.id, origin: 'inferred' })
  // A later chat recalled the marked memory: it is marked too.
  const recordo = app.conversations.create(faro.id)
  const asked = add(recordo.id, { content: '¿Dónde ahorro?' })
  app.conversations.updateMessage(asked.id, { recalled: [learned.id] })
  const thread = app.agentTasks.threadFor(faro.id, taller.id)
  const old = app.agentTasks.create({ thread, parentId: null, requesterAgentId: faro.id, workerAgentId: taller.id, originConversationId: saldo.id, originRunId: null, title: 'Antiguo', instructions: 'x', mode: 'notify', onDone: 'inbox', priority: 1, depth: 1, chain: [faro.id], cap: [], tainted: false, budgetUsd: 0.1, dedupeKey: 'k-antiguo' })
  const fresh = app.agentTasks.create({ thread, parentId: null, requesterAgentId: faro.id, workerAgentId: taller.id, originConversationId: limpio.id, originRunId: null, title: 'Nuevo', instructions: 'y', mode: 'notify', onDone: 'inbox', priority: 1, depth: 1, chain: [faro.id], cap: [], tainted: false, budgetUsd: 0.1, dedupeKey: 'k-nuevo' })

  app.db.setSetting('banking.exposure', { [faro.id]: 2, [finanzas.id]: 2 })
  migrateBankExposure(app)
  const level = (id: string) => bankCarried(app.db, id)
  assert.equal(level(leyo.id), 1, 'balances read there')
  assert.equal(level(saldo.id), 2, 'movements read there')
  assert.equal(level(resultado.id), 2, 'Finanzas\' words reached it')
  assert.equal(level(recordo.id), 2, 'it recalled a marked memory')
  assert.equal(level(deTaller.id), 0, 'words of an agent with no mark carry nothing')
  assert.equal(level(limpio.id), 0)
  assert.equal(app.memory.get(learned.id).bank, 2)
  assert.equal(app.memory.get(hers.id).bank, 0)
  assert.equal(app.memory.get(orphan.id).bank, 2, 'with no conversation to go by, as its learner was')
  assert.ok(app.memory.list({ agentId: taller.id }).some((m) => m.id === hers.id), 'hers, learned by Faro in a clean chat, reaches the workshop agent')
  assert.equal(app.agentTasks.get(old.id).bank, 2)
  assert.equal(app.agentTasks.get(fresh.id).bank, 0)
  assert.equal(app.db.get("SELECT 1 FROM settings WHERE key = 'banking.exposure'"), undefined)
  // Once: a second start changes nothing.
  migrateBankExposure(app)
  assert.equal(level(saldo.id), 2)
  // Clean work flows: a new chat of Faro reaches the workshop agent.
  const nuevo = app.conversations.create(faro.id)
  assert.equal(app.broker.route(faro, taller, 'task', level(nuevo.id)).ok, true)
  assert.equal(app.broker.route(faro, taller, 'task', level(saldo.id)).ok, false)
})
