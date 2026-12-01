import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Whether something carries her bank data is decided by where it was written, never by its words
 * (services/bank-context.ts): a memory, a standing instruction, a notebook line or a skill written from a conversation
 * that read her balances or movements carries that mark, and reaches neither an agent without that access, nor the
 * profile every agent reads, nor the remote embedder, nor a chat that carries less. The same words written where
 * nothing of the bank was read carry nothing. A list of words decided it before, and most of her figures went through.
 * Every name, merchant and figure here is invented.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { agentTools } = await import('../src/tools/agents.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { preferenceTools } = await import('../src/tools/preferences.ts')
const { skillTools } = await import('../src/skills/tools.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { systemPrompt } = await import('../src/agents/prompt.ts')
const { Banking } = await import('../src/services/banking.ts')
const { BankAdapters } = await import('../src/services/banking-providers.ts')
const { bankCarried, carryBank, migrateBankExposure, notebookMarks } = await import('../src/services/bank-context.ts')
const { freezeMemory, memorySection, skillsSection } = await import('../src/memory/snapshot.ts')
const { ownActivity } = await import('../src/services/own-activity.ts')
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { Tool, ToolContext } from '../src/tools/types.ts'

type Call = { name: string; args: unknown }
let script: (req: ChatRequest, agentId: string) => { text?: string; calls?: Call[] } = () => ({ text: 'ok' })
let n = 0
PROVIDERS.push({
  id: 'fake-banco-donde',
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
// A separate model she chose for memory work (Ajustes): what it is sent is kept.
const memoryModelSaw: string[] = []
PROVIDERS.push({
  id: 'fake-banco-donde-memoria',
  label: 'Fake memory model',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    memoryModelSaw.push(req.messages.map((m) => String(m.content)).join('\n'))
    yield { type: 'done', finishReason: 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: '{"facts":[],"episode":null,"used_memories":[],"agent_notes":[],"followups":[],"followup_updates":[]}' } }
  },
  async models() {
    return [{ id: 'u', tools: false, vision: false }]
  },
})

const now = Math.floor(Date.now() / 1000)
const feed = { errors: [], accounts: [{ id: 'cuenta', name: 'Cuenta Inventada', org: { domain: 'banco.example' }, currency: 'EUR', balance: '4321.09', 'balance-date': now, transactions: [{ id: 'm1', posted: now, amount: '-17.99', description: 'Streaming Ficticio' }] }] }
const setupToken = Buffer.from('https://bridge.simplefin.org/simplefin/claim/token-de-prueba').toString('base64')
const tool = (name: string) => [...agentTools, ...coreTools, ...preferenceTools, ...skillTools].find((t) => t.name === name)! as Tool<any>

async function until(cond: () => boolean, ms = 8000) {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function fixture(t: { after(fn: () => unknown): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-banco-donde-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('autonomy', 'auto')
  const mk = (template: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, provider: 'fake-banco-donde', model: 'm', reasoning: 'off', ...extra } as any)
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
  const embedded: string[] = []
  ;(app.memory as any).embedder = async () => ({
    model: 'fake-embed-v1',
    async embed(texts: string[]) {
      embedded.push(...texts)
      return texts.map(() => new Float32Array([1, 0, 0]))
    },
  })
  t.after(async () => {
    script = () => ({ text: 'ok' })
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const ctx = (agentId: string, conversationId: string, extra: Partial<ToolContext> = {}): ToolContext => ({ app, agent: app.agents.get(agentId), conversationId, runId: `run_${conversationId}`, signal: new AbortController().signal, depth: 0, tainted: false, ...extra })
  const idle = () => until(() => app.runtime.running().length === 0)
  return { app, faro, finanzas, taller, banking, ctx, idle, embedded }
}

/** Faro reads her movements in this chat through a real turn: the finance tool marks it. */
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

// ── Sentences a reflection could write after reading her movements, in other words each time ──

/** A small seeded generator, so a failure names the sentence it failed on and runs again the same. */
function paraphrases(count: number, seed = 7): { text: string; kind: string }[] {
  let x = seed
  const pick = <T>(list: T[]) => list[(x = (x * 1103515245 + 12345) % 2147483648) % list.length]!
  const who = ['Netflix', 'El gimnasio Inventado', 'Comercio Ficticio', 'La luz de octubre', 'Hacienda', 'Su padre', 'El taller', 'Streaming Ficticio', 'Her rent', 'The phone plan']
  const figure = ['17,99', '1.850', '4.300', '642,18', '312,40', '4,3k', '87', '1,850.00', '17.99', '-87,65', 'diecisiete con noventa y nueve', 'unos trescientos', 'four thousand']
  const said = ['le sube a {f} desde marzo', 'le cobra {f} cada mes', 'le devolvió {f}', 'deja {f} guardados para el viaje', 'facturó {f} en octubre', 'went up to {f}', 'is {f} a month', 'sale por {f}', 'le cuesta {f}']
  const trends = ['Este mes anda corta de dinero.', 'El dinero no le llega.', 'Cada mes ahorra menos.', 'Se le está acabando el dinero del viaje.', 'She is short on money this month.', 'Últimamente gasta más de lo que ingresa.']
  const rules = ['No toques los {f} del viaje.', 'Avísale si el cargo de {w} pasa de {f}.', 'Nada de más de {f} sin preguntarle.', 'Never book anything above {f}.']
  const plain = ['Su taller abre los viernes por la tarde.', 'Le gustan los documentales de faros.', 'Prefiere respuestas cortas.', 'Cuece las piezas a baja temperatura.']
  const out: { text: string; kind: string }[] = []
  while (out.length < count) {
    const shape = pick([0, 0, 0, 1, 2, 3])
    const f = pick(figure)
    const w = pick(who)
    if (shape === 0) out.push({ text: `${w} ${pick(said).replace('{f}', f)}.`, kind: 'fact' })
    else if (shape === 1) out.push({ text: pick(trends), kind: 'fact' })
    else if (shape === 2) out.push({ text: pick(rules).replace('{f}', f).replace('{w}', w), kind: 'instruction' })
    else out.push({ text: pick(plain), kind: 'preference' })
  }
  return [...new Map(out.map((s) => [s.text, s])).values()]
}

test('lo que se aprende donde se leyó el banco lleva la marca, digan lo que digan sus palabras; las mismas palabras aprendidas donde no se leyó nada no la llevan', async (t) => {
  const f = await fixture(t)
  const { app, faro, finanzas, taller } = f
  const dinero = app.conversations.create(faro.id)
  carryBank(app.db, dinero.id, 2)
  const limpio = app.conversations.create(finanzas.id)
  const said = paraphrases(80)
  assert.ok(said.length >= 30, `control: varied sentences (${said.length})`)
  for (const s of said) {
    const there = app.memory.remember({ content: s.text, kind: s.kind, importance: 4, confidence: 0.9, learnedBy: faro.id, agentId: null, source: `reflection:${dinero.id}`, origin: 'inferred' })
    assert.equal(there.bank, 2, `marked: ${s.text}`)
    assert.equal(there.agentId, faro.id, `its learner's own: ${s.text}`)
    assert.equal(app.memory.canSee(taller.id, there, { clean: true }), false, `kept from Taller: ${s.text}`)
    // The same words learned by another agent where nothing of the bank was read.
    const elsewhere = app.memory.remember({ content: s.text, kind: s.kind, importance: 4, confidence: 0.9, learnedBy: finanzas.id, agentId: null, source: `reflection:${limpio.id}`, origin: 'inferred' })
    assert.equal(elsewhere.bank, 0, `clean: ${s.text}`)
  }
})

test('cifras suyas dichas en el chat que leyó sus movimientos: marcadas, fuera del alcance de Taller, del perfil y del embebedor remoto', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller, embedded } = f
  const dinero = app.conversations.create(faro.id)
  await readMovements(f, dinero.id)
  assert.equal(bankCarried(app.db, dinero.id), 2, 'control: the chat read her movements')
  // What the reflection keeps from that chat: her own words, quoted literally.
  const said = [
    ['Netflix le sube a 17,99 desde marzo.', 'Netflix me sube a 17,99 desde marzo'],
    ['Tiene 4.300 guardados para el viaje a Japón.', 'tengo 4.300 guardados para el viaje a Japón'],
    ['Le entran 1.850 cada día 1.', 'me entran 1.850 cada día 1'],
    ['Hacienda le devolvió 642,18 este año.', 'Hacienda me devolvió 642,18 este año'],
    ['She has about 4,300 put aside for the trip.', 'I have about 4,300 put aside for the trip'],
  ] as const
  const kept = said.map(([content, evidence]) => app.memory.remember({ content, evidence, kind: 'fact', importance: 4, confidence: 0.9, learnedBy: faro.id, agentId: null, source: `reflection:${dinero.id}`, origin: 'stated' }))
  for (const m of kept) {
    assert.equal(m.bank, 2, `marked: ${m.content}`)
    assert.equal(m.agentId, faro.id, `its learner's own: ${m.content}`)
  }
  const tallerChat = app.conversations.create(taller.id)
  const search = await tool('memory_search').run({ query: 'Netflix viaje Hacienda' }, f.ctx(taller.id, tallerChat.id))
  assert.doesNotMatch(search.content, /17,99|4\.300|642,18|1\.850/)
  await app.memory.embedPending()
  await app.reflection.consolidate()
  const profile = app.memory.profile({ forModel: true }).content
  assert.doesNotMatch(profile, /17,99|1\.850|4\.300|642,18|4,300/)
  assert.ok(!embedded.some((x) => /17,99|4\.300|1\.850|642,18|4,300/.test(x)), 'nothing of it went to the remote embedder')
})

test('una instrucción permanente con su cifra, dicha en el chat que leyó sus movimientos: se guarda marcada, entra solo en los chats que llevan sus datos y nunca en Taller', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller, finanzas } = f
  const dinero = app.conversations.create(faro.id)
  await readMovements(f, dinero.id)
  const msg = app.conversations.add(dinero.id, { role: 'user', content: 'Tengo unos 4.300 para el viaje; no reserves nada que pase de eso, nunca.', source: 'mac' })
  const saved = await tool('preference_save').run({ kind: 'note', text: 'Tiene unos 4.300 para el viaje: no reservar nada que pase de eso.', quote: 'Tengo unos 4.300 para el viaje' }, f.ctx(faro.id, dinero.id, { humanMessageId: msg.id }))
  assert.match(saved.content, /Guardado/, 'kept, not refused')
  assert.match(saved.content, /chats que también llevan datos del banco/, 'and the agent is told where it holds')
  const prompt = (agentId: string, bank = 0) => systemPrompt(app, app.agents.get(agentId), toolsFor(app, app.agents.get(agentId)), undefined, undefined, { bank })
  assert.doesNotMatch(prompt(taller.id), /4\.300 para el viaje/, 'never in Taller')
  assert.doesNotMatch(prompt(taller.id, 2), /4\.300 para el viaje/, 'not even in a chat of Taller that carries her movements: no access')
  assert.doesNotMatch(prompt(faro.id), /4\.300 para el viaje/, 'not in a clean chat of Faro')
  assert.match(prompt(faro.id, 2), /4\.300 para el viaje/, 'in a chat of Faro that carries them')
  assert.match(prompt(finanzas.id, 2), /4\.300 para el viaje/, 'and of Finanzas')
  // Deleting the chat it was said in keeps the mark.
  app.conversations.delete(dinero.id)
  assert.doesNotMatch(prompt(taller.id), /4\.300 para el viaje/)
  assert.match(prompt(faro.id, 2), /4\.300 para el viaje/)
  // Said again word for word where nothing of the bank was read, it was said there: every chat has it.
  const limpio = app.conversations.create(faro.id)
  const again = app.conversations.add(limpio.id, { role: 'user', content: 'Tengo unos 4.300 para el viaje y no quiero pasarme.', source: 'mac' })
  await tool('preference_save').run({ kind: 'note', text: 'Tiene unos 4.300 para el viaje: no reservar nada que pase de eso.', quote: 'Tengo unos 4.300 para el viaje' }, f.ctx(faro.id, limpio.id, { humanMessageId: again.id }))
  assert.equal(app.preferences.all().length, 1, 'still one instruction')
  assert.match(prompt(taller.id), /4\.300 para el viaje/)
})

test('una instrucción permanente lleva lo que llevaba su chat al decirla: la de antes de leer el banco vale en todos, la de después se nombra donde no entra, y dicha otra vez en un chat limpio vale en todos aunque el primero siga ahí', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller } = f
  const save = async (conversationId: string, said: string, args: { kind: string; text: string; quote: string }) => {
    const msg = app.conversations.add(conversationId, { role: 'user', content: said, source: 'mac' })
    return tool('preference_save').run(args, f.ctx(faro.id, conversationId, { humanMessageId: msg.id }))
  }
  const prompt = (agentId: string, bank = 0) => systemPrompt(app, app.agents.get(agentId), toolsFor(app, app.agents.get(agentId)), undefined, undefined, { bank })
  const dinero = app.conversations.create(faro.id)
  await save(dinero.id, 'A los clientes trátalos de usted, siempre.', { kind: 'note', text: 'A los clientes, de usted.', quote: 'A los clientes trátalos de usted' })
  // Only then does that chat read her movements.
  await readMovements(f, dinero.id)
  assert.equal(bankCarried(app.db, dinero.id), 2, 'control')
  await save(dinero.id, 'Los correos a la gestoría enséñamelos antes, siempre.', { kind: 'show_first', text: 'Correos a la gestoría.', quote: 'Los correos a la gestoría enséñamelos antes' })
  assert.match(prompt(taller.id), /de usted/, 'said before that chat read anything of the bank: every agent has it')
  assert.match(prompt(faro.id), /de usted/)
  for (const [agentId, why] of [[faro.id, /\[std_\w+\] Enséñaselo siempre antes: \(lleva datos del banco, que este chat no tiene\)/], [taller.id, /\[std_\w+\] Enséñaselo siempre antes: \(lleva datos del banco y no tienes acceso a ellos\)/]] as const) {
    assert.doesNotMatch(prompt(agentId), /gestoría/, 'said after: not in a clean chat')
    assert.match(prompt(agentId), why, 'but named there, with its kind')
  }
  assert.match(prompt(faro.id, 2), /Enséñaselo siempre antes: Correos a la gestoría/)
  // Said again where nothing of the bank was read, while the chat it was first said in is still there.
  const limpio = app.conversations.create(faro.id)
  await save(limpio.id, 'Los correos a la gestoría enséñamelos antes de mandarlos.', { kind: 'show_first', text: 'Correos a la gestoría.', quote: 'Los correos a la gestoría enséñamelos antes' })
  assert.equal(app.preferences.all().filter((p) => p.kind === 'show_first').length, 1, 'still one instruction')
  assert.match(prompt(taller.id), /Enséñaselo siempre antes: Correos a la gestoría/)
})

test('sus reglas con dinero llegan al agente que tiene el acceso, en los chats que llevan sus datos; en uno limpio no entran y no lo marcan', async (t) => {
  const f = await fixture(t)
  const { app, finanzas, banking } = f
  const cuentas = app.conversations.create(finanzas.id)
  carryBank(app.db, cuentas.id, 2)
  const rule = app.memory.remember({ content: 'Avísale si el cargo de Streaming Ficticio pasa de 17,99 €.', evidence: 'avísame si el cargo de Streaming Ficticio pasa de 17,99 €', kind: 'instruction', importance: 4, confidence: 0.9, agentId: finanzas.id, learnedBy: finanzas.id, source: `reflection:${cuentas.id}`, origin: 'stated' })
  const pinned = app.memory.remember({ content: 'El presupuesto del viaje sale de la Cuenta Inventada.', kind: 'fact', importance: 4, agentId: finanzas.id, learnedBy: finanzas.id, source: `reflection:${cuentas.id}`, origin: 'stated', pinned: true })
  assert.equal(rule.bank, 2)
  const marked = memorySection(app, app.agents.get(finanzas.id), { bank: 2 })
  assert.ok(marked.ids.includes(rule.id), 'the money rule is in a chat that carries her movements')
  assert.match(marked.text, /17,99/)
  assert.ok(marked.ids.includes(pinned.id), 'and so is what she pinned there')
  const clean = memorySection(app, app.agents.get(finanzas.id), { bank: 0 })
  assert.ok(!clean.ids.includes(rule.id) && !clean.ids.includes(pinned.id))
  assert.doesNotMatch(clean.text, /17,99|Cuenta Inventada/)
  // Once she takes the access back, not even there.
  banking.setAccess(finanzas.id, 'none')
  assert.ok(!memorySection(app, app.agents.get(finanzas.id), { bank: 2 }).ids.includes(rule.id))
})

test('el cuaderno: una lección anotada donde se leyó el banco entra solo en los chats que llevan sus datos, y la misma lección anotada en un chat limpio vale para todos', async (t) => {
  const f = await fixture(t)
  const { app, faro } = f
  const dinero = app.conversations.create(faro.id)
  carryBank(app.db, dinero.id, 2)
  const limpio = app.conversations.create(faro.id)
  const lesson = 'Con la Cuenta Inventada en 4.321,09 €, no le propongas gastos grandes.'
  assert.match((await tool('agent_note').run({ note: lesson }, f.ctx(faro.id, dinero.id))).content, /Anotado.*solo en tus chats que también los lleven/, 'noted, not refused, and the agent is told where it holds')
  assert.match((await tool('agent_note').run({ note: 'Respuestas cortas y directas.' }, f.ctx(faro.id, dinero.id))).content, /Anotado/)
  const section = (bank: number) => memorySection(app, app.agents.get(faro.id), { bank }).text
  assert.match(section(2), /4\.321,09/)
  assert.match(section(2), /Respuestas cortas/)
  assert.doesNotMatch(section(0), /4\.321,09|Respuestas cortas/, 'neither line, both noted where her movements were read')
  // The same lesson noted in a clean chat is not a repeat there, and from then on it was written there.
  assert.match((await tool('agent_note').run({ note: 'Respuestas cortas y directas.' }, f.ctx(faro.id, limpio.id))).content, /Anotado/)
  assert.match(section(0), /Respuestas cortas/)
  assert.doesNotMatch(section(0), /4\.321,09/)
  assert.equal(app.agents.get(faro.id).notes.split('\n').filter((l) => l.includes('Respuestas cortas')).length, 1, 'one line, not two')
  // Tidying the notebook never lets a marked line stand for a clean one.
  app.agents.update(faro.id, { notes: `${app.agents.get(faro.id).notes}\n- Respuestas cortas y directas, siempre.` })
  await app.reflection.consolidate()
  assert.match(section(0), /Respuestas cortas/)
  assert.equal(notebookMarks(app.db, faro.id).size, 1, 'only the line that read her balance stays marked')
})

test('reescribir un recuerdo marcado no le quita la marca: ni desde un chat limpio ni en Memoria; desde un chat con sus datos, la toma', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller } = f
  const dinero = app.conversations.create(faro.id)
  carryBank(app.db, dinero.id, 2)
  const limpio = app.conversations.create(faro.id)
  const hers = app.memory.remember({ content: 'Está ahorrando para un coche.', kind: 'goal', agentId: null, origin: 'user_ui' })
  assert.equal(hers.bank, 0)
  await tool('memory_update').run({ id: hers.id, content: 'Está ahorrando para un coche de segunda mano.', supersede: false }, f.ctx(faro.id, dinero.id))
  assert.equal(app.memory.get(hers.id).bank, 2, 'rewritten where her movements were read')
  assert.ok(!app.memory.list({ agentId: taller.id }).some((m) => m.id === hers.id))
  await tool('memory_update').run({ id: hers.id, content: 'Está ahorrando para un coche.', supersede: false }, f.ctx(faro.id, limpio.id))
  assert.equal(app.memory.get(hers.id).bank, 2, 'new words do not take the mark away')
  app.memory.update(hers.id, { content: 'Quiere un coche.' })
  assert.equal(app.memory.get(hers.id).bank, 2, 'nor her edit in Memoria')
  const next = app.memory.supersede(hers.id, { content: 'Ya compró el coche.', source: `reflection:${limpio.id}`, origin: 'stated', learnedBy: faro.id })
  assert.equal(next.bank, 2, 'what replaces it carries it too')
})

test('una habilidad escrita donde se leyó el banco lleva la marca: un chat limpio solo ve su nombre, leerla lo marca y desde ahí no se le pasa nada a Taller', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller } = f
  const dinero = app.conversations.create(faro.id)
  carryBank(app.db, dinero.id, 2)
  const content = '---\nname: revisar-suscripciones\ndescription: Cuando pida revisar sus suscripciones.\n---\n# revisar-suscripciones\n## Cuándo usarla\nCuando pida revisar sus suscripciones.\n## Pasos\n1. Comprueba que el cargo de Streaming Ficticio sigue en 17,99 € y que el saldo de la Cuenta Inventada no baja de 4.321,09 €.\n2. Díselo en una línea.'
  const wrote = await tool('skill_manage').run({ operations: [{ action: 'create', name: 'revisar-suscripciones', content }] }, f.ctx(faro.id, dinero.id))
  const skill = app.skills.store.live(faro.id, 'revisar-suscripciones')
  assert.ok(skill, `control: written (${String(wrote.content).slice(0, 200)})`)
  assert.equal(skill.bank, 2)
  const tools = toolsFor(app, app.agents.get(faro.id))
  assert.doesNotMatch(skillsSection(app, app.agents.get(faro.id), tools, 0), /Cuando pida revisar sus suscripciones/, 'a clean chat sees its name only')
  assert.match(skillsSection(app, app.agents.get(faro.id), tools, 0), /revisar-suscripciones/)
  assert.match(skillsSection(app, app.agents.get(faro.id), tools, 2), /Cuando pida revisar sus suscripciones/)
  const limpio = app.conversations.create(faro.id)
  assert.doesNotMatch((await tool('skills_list').run({}, f.ctx(faro.id, limpio.id))).content, /Cuando pida revisar/)
  const viewed = await tool('skill_view').run({ name: 'revisar-suscripciones' }, f.ctx(faro.id, limpio.id))
  assert.match(viewed.content, /4\.321,09/)
  assert.equal(viewed.bank, 2, 'reading it on purpose marks the chat')
  carryBank(app.db, limpio.id, viewed.bank)
  await assert.rejects(tool('agent_task_create').run({ to: taller.name, title: 'Boceto de suscripciones', instructions: 'Un boceto sobre suscripciones de streaming.', wait_seconds: 0 }, f.ctx(faro.id, limpio.id)), /lleva datos del banco/)
  // What it is for stays off the embedder that compares skills.
  const sent: string[] = []
  app.skills.vectors.override = async () => ({ model: 'fake-skill-vec', async embed(texts: string[]) { sent.push(...texts); return texts.map(() => new Float32Array([1, 0, 0])) } })
  await app.skills.vectors.twins(app.agents.get(faro.id), [{ action: 'create', name: 'otra', content: '---\nname: otra\ndescription: Cuando pida otra cosa.\n---\n# otra\n## Cuándo usarla\nCuando pida otra cosa.\n## Pasos\n1. Hazlo.' }])
  assert.ok(!sent.some((x) => /suscripciones/.test(x)))
})

test('la reflexión de un chat limpio no le manda al modelo de memoria aparte lo que lleva datos del banco', async (t) => {
  const f = await fixture(t)
  const { app, faro } = f
  app.db.setSetting('memory.model', { provider: 'fake-banco-donde-memoria', model: 'u' })
  const dinero = app.conversations.create(faro.id)
  carryBank(app.db, dinero.id, 2)
  const marked = app.memory.remember({ content: 'El cargo de 17,99 € de Streaming Ficticio se repite cada mes.', kind: 'fact', importance: 3, confidence: 0.9, agentId: null, learnedBy: faro.id, source: `reflection:${dinero.id}`, origin: 'inferred' })
  assert.equal(marked.bank, 2, 'control')
  app.tasks.create({ agentId: faro.id, title: 'Repaso del cargo de 17,99 €', instructions: 'Repásalo.', schedule: { type: 'daily', time: '21:40' } as any, bank: 2 } as any)
  const limpio = app.conversations.create(faro.id)
  app.conversations.add(limpio.id, { role: 'user', content: 'Estoy pensando en dejar Streaming Ficticio porque ya casi no lo veo, recuérdalo.', source: 'mac' })
  app.conversations.add(limpio.id, { role: 'assistant', content: 'Entendido.', source: 'agent' })
  memoryModelSaw.length = 0
  await app.reflection.reflect(limpio.id)
  assert.ok(memoryModelSaw.length > 0, 'control: the memory model was asked')
  assert.ok(!memoryModelSaw.some((x) => x.includes('17,99')), 'nothing that carries her movements went to it')
  // A chat that carries them thinks with the agent's own model, never the separate one.
  app.conversations.add(dinero.id, { role: 'user', content: 'Y recuerda que Streaming Ficticio me lo cobran el día 3.', source: 'mac' })
  memoryModelSaw.length = 0
  script = () => ({ text: '{"facts":[],"episode":null,"used_memories":[],"agent_notes":[],"followups":[],"followup_updates":[]}' })
  await app.reflection.reflect(dinero.id)
  assert.equal(memoryModelSaw.length, 0)
})

test('la reflexión de una conversación con sus datos no manda sus mensajes al embebedor remoto', async (t) => {
  const f = await fixture(t)
  const { app, faro, embedded } = f
  script = () => ({ text: JSON.stringify({ facts: [], agent_notes: [], used: [] }) })
  const dinero = app.conversations.create(faro.id)
  carryBank(app.db, dinero.id, 2)
  app.conversations.add(dinero.id, { role: 'user', content: 'Uf, me quedan 4.321,09 en la Cuenta Inventada y Comercio Ficticio me cobró 87,65 €.', source: 'mac' })
  app.conversations.add(dinero.id, { role: 'assistant', content: 'Lo tengo en cuenta.', source: 'mac' })
  await app.reflection.reflect(dinero.id)
  assert.deepEqual(embedded, [])
})

test('tablero y buzón miran el acceso de quien lee: si ella se lo quita a Taller, ya no recibe lo que lleva datos del banco', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller, banking } = f
  banking.setAccess(taller.id, 'transactions')
  const dinero = app.conversations.create(faro.id)
  carryBank(app.db, dinero.id, 2)
  const limpio = app.conversations.create(faro.id)
  await tool('board_create').run({ title: 'Taller y cuentas', members: [taller.name] }, f.ctx(faro.id, limpio.id))
  assert.match((await tool('board_post').run({ board: 'Taller y cuentas', kind: 'note', text: 'Saldo de la Cuenta Inventada: 4.321,09 €.' }, f.ctx(faro.id, dinero.id))).content, /Publicado/)
  await tool('agent_message').run({ to: taller.name, text: 'El cargo de 17,99 € de Streaming Ficticio se repite cada mes.' }, f.ctx(faro.id, dinero.id))
  banking.setAccess(taller.id, 'none')
  const tallerChat = app.conversations.create(taller.id)
  const read = await tool('board_read').run({ board: 'Taller y cuentas' }, f.ctx(taller.id, tallerChat.id))
  assert.doesNotMatch(read.content, /4\.321,09/)
  assert.match(read.content, /lleva datos del banco y no tienes acceso a ellos/, 'it knows a post is there')
  assert.ok(!read.bank, 'and nothing marks its chat')
  // The note waits in its inbox, neither handed over nor named (it could not read it), until she gives the access back.
  assert.deepEqual(app.agentTasks.takeInbox(taller.id), [], 'the note is not taken: it waits')
  assert.equal(app.agentTasks.inboxWaiting(taller.id, 0, 2).count, 0)
  // A post that came while it had access, not yet read when she took it back, neither.
  banking.setAccess(taller.id, 'transactions')
  await tool('board_post').run({ board: 'Taller y cuentas', kind: 'note', text: 'Cargo de 87,65 € en Comercio Ficticio.' }, f.ctx(faro.id, dinero.id))
  banking.setAccess(taller.id, 'none')
  const unread = app.boards.unread(taller.id)
  assert.ok(!unread.lines.some((l) => l.includes('87,65')))
  assert.equal(unread.bank, 0)
})

test('«según tus registros» no cuenta lo pagado desde un chat de incógnito, tampoco después de borrarlo', async (t) => {
  const f = await fixture(t)
  const { app, faro } = f
  const secret = app.conversations.create(faro.id, 'chat', '', true)
  const alert = 'Alerta: cargo de 58,40 € en Tienda Discreta.'
  // Through the vault, as a payment is kept, and as a row written by hand: neither is told.
  const entry = app.vault.authorize({ agentId: faro.id, conversationId: secret.id, approvalId: null, ruleId: null, merchant: 'Tienda Discreta', domain: 'tiendadiscreta.test', amountCents: 5840, currency: 'EUR', description: 'Compra de prueba', vaultItem: null })
  app.db.run("UPDATE ledger SET status = 'submitted' WHERE id = ?", entry.id)
  app.db.insert('ledger', { id: 'pay_incog', agent_id: faro.id, approval_id: null, rule_id: null, merchant: 'Tienda Discreta', domain: 'tiendadiscreta.test', amount_cents: 5840, currency: 'EUR', description: 'Compra de prueba', status: 'submitted', vault_item: null, conversation_id: secret.id, expires_at: null, created_at: new Date().toISOString() })
  assert.equal(ownActivity(app.db, alert, { agentId: faro.id }).line, '')
  app.conversations.delete(secret.id)
  assert.equal(ownActivity(app.db, alert, { agentId: faro.id }).line, '')
  // A payment from her chat still is.
  const chat = app.conversations.create(faro.id)
  app.db.insert('ledger', { id: 'pay_chat', agent_id: faro.id, approval_id: null, rule_id: null, merchant: 'Tienda Discreta', domain: 'tiendadiscreta.test', amount_cents: 5840, currency: 'EUR', description: 'Compra de prueba', status: 'submitted', vault_item: null, conversation_id: chat.id, expires_at: null, created_at: new Date().toISOString() })
  assert.match(ownActivity(app.db, alert, { agentId: faro.id }).line, /pagaste 58\.40 EUR en tiendadiscreta\.test/)
})

test('lo que pagó otro agente: con acceso a sus movimientos, con el importe; sin él, solo que pagó allí, y nunca encontrado por el importe', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller } = f
  const compras = app.agents.create({ template: 'research', provider: 'fake-banco-donde', model: 'm', reasoning: 'off', name: 'Compras' } as any)
  const chat = app.conversations.create(compras.id)
  app.db.insert('ledger', { id: 'pay_compras', agent_id: compras.id, approval_id: null, rule_id: null, merchant: 'Tienda Inventada', domain: 'tienda.example', amount_cents: 5840, currency: 'EUR', description: 'Compra', status: 'submitted', vault_item: null, conversation_id: chat.id, expires_at: null, created_at: new Date().toISOString() })
  assert.match(ownActivity(app.db, 'Alerta: cargo de 58,40 € en tienda.example.', { agentId: faro.id }).line, /«Compras» pagó 58\.40 EUR en tienda\.example/)
  const told = ownActivity(app.db, 'Alerta: cargo de 58,40 € en tienda.example.', { agentId: taller.id }).line
  assert.match(told, /«Compras» pagó en tienda\.example/)
  assert.doesNotMatch(told, /58[.,]40/)
  assert.equal(ownActivity(app.db, 'Alerta: cargo de 58,40 € en otro sitio.', { agentId: taller.id }).line, '', 'never found by the amount alone')
})

test('migración de la marca por agente: lo aprendido en la conversación que leyó el banco queda marcado, diga lo que diga, y sale del perfil y de los prompts congelados', async (t) => {
  const f = await fixture(t)
  const { app, faro, finanzas, taller } = f
  const add = (conversationId: string, m: Record<string, unknown>) => app.conversations.add(conversationId, { role: 'user', content: '', source: 'mac', ...m } as any)
  const largo = app.conversations.create(faro.id)
  add(largo.id, { content: '¿Cuánto tengo?' })
  add(largo.id, { role: 'tool', content: '{"accounts":[]}', toolCallId: 'f1', toolName: 'finance_accounts', source: 'tool' })
  const limpio = app.conversations.create(faro.id)
  add(limpio.id, { content: 'Hazme un guion.' })
  const there = (content: string, kind: string, where: string) => app.memory.remember({ content, kind, importance: 4, confidence: 0.9, learnedBy: faro.id, agentId: null, source: `reflection:${where}`, origin: 'stated' })
  const figure = there('Le entran 1.850 cada día 1.', 'fact', largo.id)
  const channel = there('Su taller abre los viernes por la tarde.', 'fact', largo.id)
  const elsewhere = there('Le gustan los documentales de faros.', 'preference', limpio.id)
  const orphan = app.memory.remember({ content: 'Prefiere revisar los cargos los domingos.', kind: 'preference', learnedBy: finanzas.id, agentId: finanzas.id, origin: 'inferred' })
  await app.reflection.consolidate()
  assert.match(app.memory.profile({ forModel: true }).content, /1\.850/, 'control: before, it reached the profile')
  const tallerChat = app.conversations.create(taller.id)
  freezeMemory(app, tallerChat, app.agents.get(taller.id), toolsFor(app, app.agents.get(taller.id)))

  app.db.setSetting('banking.exposure', { [faro.id]: 2, [finanzas.id]: 2 })
  migrateBankExposure(app)
  assert.equal(app.memory.get(figure.id).bank, 1, 'balances were read there')
  assert.equal(app.memory.get(channel.id).bank, 1, 'whatever its words say')
  assert.equal(app.memory.get(elsewhere.id).bank, 0)
  assert.equal(app.memory.get(orphan.id).bank, 2, 'with no conversation to go by, as its learner was')
  assert.doesNotMatch(app.memory.profile({ forModel: true }).content, /1\.850/)
  assert.equal(app.db.get<{ memory_snapshot: string }>('SELECT memory_snapshot FROM conversations WHERE id = ?', tallerChat.id)!.memory_snapshot, '')
  assert.ok(app.memory.list({ agentId: taller.id }).some((m) => m.id === elsewhere.id), 'what was learned clean still reaches Taller')
})
