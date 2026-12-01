import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Lucía, an invented person with a small ceramics workshop, through real turns (runtime.send), not by calling the tool
 * by hand: a long chat with the main agent read her movements, and in it she also talks about the workshop. A new chat
 * where she asks for three names for the workshop's agent (no bank access) must stay clean whatever enters it on its
 * own — that long chat as continuity, memories of the workshop's money learned there, a note Finanzas left in the inbox,
 * a decision she took there — and hand the work over. What stayed out is named in the turn, and read on purpose it marks
 * the chat. Every name, merchant and figure is invented.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { agentTools } = await import('../src/tools/agents.ts')
const { Banking } = await import('../src/services/banking.ts')
const { BankAdapters } = await import('../src/services/banking-providers.ts')
const { bankCarried, carryBank } = await import('../src/services/bank-context.ts')
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { Tool, ToolContext } from '../src/tools/types.ts'

type Call = { name: string; args: unknown }
let script: (req: ChatRequest, agentId: string) => { text?: string; calls?: Call[] } = () => ({ text: 'ok' })
let n = 0
PROVIDERS.push({
  id: 'fake-banco-chat-nuevo-limpio',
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
const feed = { errors: [], accounts: [{ id: 'cuenta', name: 'Cuenta Inventada', org: { domain: 'banco.example' }, currency: 'EUR', balance: '4321.09', 'balance-date': now, transactions: [{ id: 'm1', posted: now, amount: '-17.99', description: 'Streaming Ficticio' }] }] }
const setupToken = Buffer.from('https://bridge.simplefin.org/simplefin/claim/token-de-prueba').toString('base64')
const tool = (name: string) => agentTools.find((t) => t.name === name)! as Tool<any>

async function until(cond: () => boolean, ms = 8000) {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function fixture(t: { after(fn: () => unknown): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-banco-chat-nuevo-limpio-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('autonomy', 'auto')
  const mk = (template: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, provider: 'fake-banco-chat-nuevo-limpio', model: 'm', reasoning: 'off', ...extra } as any)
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
  t.after(async () => {
    script = () => ({ text: 'ok' })
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const ctx = (agentId: string, conversationId: string, extra: Partial<ToolContext> = {}): ToolContext => ({ app, agent: app.agents.get(agentId), conversationId, runId: `run_${conversationId}`, signal: new AbortController().signal, depth: 0, tainted: false, ...extra })
  const idle = () => until(() => app.runtime.running().length === 0)
  return { app, faro, finanzas, taller, ctx, idle }
}

/** Faro reads Lucía's movements in this chat through a real turn: the finance tool marks it. */
async function readMovements(f: Awaited<ReturnType<typeof fixture>>, conversationId: string) {
  script = (req, agentId) => {
    const m = req.messages.at(-1)
    if (agentId === f.faro.id && m?.role === 'user' && String(m.content).includes('movimientos')) return { calls: [{ name: 'finance_transactions', args: {} }] }
    return { text: 'Hecho.' }
  }
  f.app.runtime.send(conversationId, { text: '¿Qué movimientos tengo este mes?', source: 'mac' })
  await until(() => f.app.db.get("SELECT 1 FROM messages WHERE conversation_id = ? AND role = 'tool' AND tool_name = 'finance_transactions'", conversationId) !== undefined)
  await f.idle()
}

/**
 * A new chat of Faro where Lucía asks it to hand Taller three names: what entered the turn (`context`, and everything
 * the model was sent), the chat's mark and what came of the task.
 */
async function namesFor(f: Awaited<ReturnType<typeof fixture>>, title: string) {
  const { app, faro } = f
  const chat = app.conversations.create(faro.id)
  const sent: string[] = []
  script = (req, agentId) => {
    if (agentId === faro.id) sent.push(`${req.system}\n${JSON.stringify(req.messages)}`)
    if (agentId === faro.id && req.messages.at(-1)?.role === 'user' && !req.messages.some((m) => m.role === 'tool')) {
      return { calls: [{ name: 'agent_task_create', args: { to: 'Taller', title, instructions: 'Escribe tres nombres para la próxima colección, sobre el faro de Cabo Inventado.', wait_seconds: 0 } }] }
    }
    return { text: 'Hecho.' }
  }
  app.runtime.send(chat.id, { text: 'Pídele a Taller tres nombres para la próxima colección del taller, sobre el faro de Cabo Inventado.', source: 'mac' })
  await until(() => app.db.get("SELECT 1 FROM messages WHERE conversation_id = ? AND role = 'tool'", chat.id) !== undefined)
  await f.idle()
  const result = app.db.get<{ content: string }>("SELECT content FROM messages WHERE conversation_id = ? AND role = 'tool'", chat.id)!.content
  const context = app.db.get<{ context: string }>("SELECT context FROM messages WHERE conversation_id = ? AND role = 'user'", chat.id)?.context ?? ''
  return { chat, result, context, sent: sent.join('\n'), task: app.db.get<{ bank: number; worker_agent_id: string }>('SELECT bank, worker_agent_id FROM agent_tasks WHERE title = ?', title) }
}

/** The same chat, a turn later: the model reads on purpose what was named (one tool call), and what that does. */
async function readOnPurpose(f: Awaited<ReturnType<typeof fixture>>, conversationId: string, call: Call) {
  script = (req, agentId) => (agentId === f.faro.id && req.messages.at(-1)?.role === 'user' ? { calls: [call] } : { text: 'Visto.' })
  f.app.runtime.send(conversationId, { text: 'Ahora mira lo de mis cuentas.', source: 'mac' })
  await until(() => f.app.db.get('SELECT 1 FROM messages WHERE conversation_id = ? AND role = ? AND tool_name = ?', conversationId, 'tool', call.name) !== undefined)
  await f.idle()
}

test('continuidad: un chat largo leyó los movimientos de Lucía y un chat nuevo le pasa a Taller los tres nombres, con lo de ese chat nombrado y no contado', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller } = f
  const largo = app.conversations.create(faro.id)
  await readMovements(f, largo.id)
  // In that same long chat Lucía also talks about her workshop.
  for (const text of ['Quiero que la próxima colección del taller sea de cuencos con esmalte azul.', 'Los nombres de las piezas del taller me gustan cortos y con un color.']) {
    app.conversations.add(largo.id, { role: 'user', content: text, source: 'mac' })
  }
  assert.equal(bankCarried(app.db, largo.id), 2, 'control: the long chat read her movements')

  const r = await namesFor(f, 'Tres nombres (continuidad)')
  assert.equal(bankCarried(app.db, r.chat.id), 0, 'the new chat stays clean')
  assert.match(r.result, /agent_task_create no está disponible/)
  assert.equal(r.task, undefined, 'a retired collaboration call cannot deliver data to a specialist')
  assert.match(r.context, /Fuera de este turno, porque lleva datos del banco, que este chat no tiene/)
  assert.match(r.context, new RegExp(`el chat ${largo.id} \\(conversation_recall\\)`), 'the long chat is named, so it can be read on purpose')
  assert.doesNotMatch(r.sent, /esmalte azul|cortos y con un color|17[.,]99|Streaming Ficticio|4321/, 'nothing of the long chat reached the model')

  // Read on purpose, the long chat marks the new one, and from then on it keeps her data from Taller.
  await readOnPurpose(f, r.chat.id, { name: 'conversation_recall', args: { conversation_id: largo.id } })
  assert.equal(bankCarried(app.db, r.chat.id), 2)
  await assert.rejects(tool('agent_task_create').run({ to: taller.name, title: 'Otro', instructions: 'Otra colección.', wait_seconds: 0 }, f.ctx(faro.id, r.chat.id)), /lleva datos del banco/)
})

test('recuerdos: lo que Faro aprendió del dinero del taller donde leyó los movimientos no entra solo en un chat nuevo, que le pasa los nombres a Taller', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller } = f
  const dinero = app.conversations.create(faro.id)
  await readMovements(f, dinero.id)
  const learned = (content: string, evidence: string, where: string) => app.memory.remember({ content, evidence, kind: 'fact', importance: 3, confidence: 0.8, learnedBy: faro.id, agentId: null, source: `reflection:${where}`, origin: 'stated' })
  // The workshop's money, as Lucía told it in the chat that read her movements.
  const money = [
    learned('El taller ingresó 312,40 € en la feria de octubre con la colección de cuencos de faros.', 'el taller ingresó 312,40 € en la feria de octubre con la colección de cuencos de faros', dinero.id),
    learned('Paga 12,75 € al mes por el horno donde cuece las piezas de la colección del taller.', 'pago 12,75 € al mes por el horno donde cuezo las piezas de la colección del taller', dinero.id),
  ]
  for (const m of money) assert.equal(m.bank, 2, `control, marked: ${m.content}`)
  // An ordinary fact of the workshop, learned in a chat that never read her bank.
  const limpio = app.conversations.create(faro.id)
  const ordinary = learned('Su taller vende la colección de cuencos de faros en el mercado de los sábados.', 'mi taller vende la colección de cuencos de faros en el mercado de los sábados', limpio.id)
  assert.equal(ordinary.bank, 0)

  const r = await namesFor(f, 'Tres nombres (recuerdos)')
  const recalled: string[] = JSON.parse(app.db.get<{ recalled: string }>("SELECT recalled FROM messages WHERE conversation_id = ? AND role = 'user'", r.chat.id)?.recalled ?? '[]')
  assert.ok(recalled.includes(ordinary.id), 'control: the clean workshop fact entered')
  assert.ok(!money.some((m) => recalled.includes(m.id)), 'the marked ones did not')
  assert.match(r.context, /recuerdos? relacionados? \(memory_search\)/, 'they are named')
  assert.doesNotMatch(r.sent, /312,40|12,75/)
  assert.equal(bankCarried(app.db, r.chat.id), 0)
  assert.match(r.result, /agent_task_create no está disponible/)
  assert.equal(r.task, undefined, 'a retired collaboration call cannot deliver data to a specialist')

  // Looked for on purpose, they mark the chat.
  await readOnPurpose(f, r.chat.id, { name: 'memory_search', args: { query: 'taller feria horno' } })
  assert.equal(bankCarried(app.db, r.chat.id), 2)
})

test('buzón: la nota de Finanzas con datos del banco espera a un chat que ya los lleve, y el chat nuevo le pasa los nombres a Taller', async (t) => {
  const f = await fixture(t)
  const { app, faro, finanzas, taller } = f
  const cuentas = app.conversations.create(finanzas.id)
  carryBank(app.db, cuentas.id, 2)
  await tool('agent_message').run({ to: 'Faro', text: 'El cargo de 17,99 € de Streaming Ficticio se repite cada mes.' }, f.ctx(finanzas.id, cuentas.id))

  const r = await namesFor(f, 'Tres nombres (buzón)')
  assert.doesNotMatch(r.sent, /17,99/, 'the note did not reach this chat')
  assert.match(r.context, /1 nota en tu buzón, de Finanzas/)
  assert.equal(bankCarried(app.db, r.chat.id), 0)
  assert.match(r.result, /agent_task_create no está disponible/)
  assert.equal(r.task, undefined, 'a retired collaboration call cannot deliver data to a specialist')

  // A chat of Faro that carries her movements takes it on its next turn (the one that reads them began clean).
  const largo = app.conversations.create(faro.id)
  await readMovements(f, largo.id)
  script = () => ({ text: 'Visto.' })
  app.runtime.send(largo.id, { text: '¿Algo nuevo?', source: 'mac' })
  await until(() => app.db.get("SELECT 1 FROM messages WHERE conversation_id = ? AND role = 'user' AND content = '¿Algo nuevo?' AND context != ''", largo.id) !== undefined)
  await f.idle()
  const context = app.db.get<{ context: string }>("SELECT context FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY seq DESC LIMIT 1", largo.id)!.context
  assert.match(context, /17,99 € de Streaming Ficticio/)
})

test('decisión: la que Lucía tomó en el chat que leyó sus movimientos se nombra en el chat nuevo y no lo marca', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller } = f
  const { createAsk, answerAsk } = await import('../src/services/attention.ts')
  const largo = app.conversations.create(faro.id)
  await readMovements(f, largo.id)
  const resume = app.runtime.resume
  app.runtime.resume = () => true
  const ask = createAsk(app, { agentId: faro.id, conversationId: largo.id, originConversationId: largo.id, question: '¿Le pido a Taller tres nombres para la próxima colección del taller sobre el cargo de Streaming Ficticio de 17,99 €?', options: [{ label: 'Sí', then: 'Hazlos.' }, { label: 'No', then: 'Nada.' }], tainted: false, origin: 'chat', foreground: true }).ask
  answerAsk(app, ask.id, { option: ask.options[0]!.id }, new Date(), { kind: 'desktop', strong: false })
  app.runtime.resume = resume

  const r = await namesFor(f, 'Tres nombres (decisión)')
  assert.match(r.context, /Fuera de este turno/, 'control: the decision was there to be recalled, and is named')
  assert.doesNotMatch(r.sent, /17,99/)
  assert.equal(bankCarried(app.db, r.chat.id), 0)
  assert.match(r.result, /agent_task_create no está disponible/)
  assert.equal(r.task, undefined, 'a retired collaboration call cannot deliver data to a specialist')
})
