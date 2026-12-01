import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Her bank data in the turn, through real turns (runtime.send, runtime.runTask) where it matters: in a clean chat what is
 * marked stays out before recall fills its places and is named only when it is about the turn; reading a marked chat's
 * episodes marks the reader as memory_search does; the money rules reach the model in the very turn Finanzas reads her
 * movements; a routine born in an incognito chat pays as privately as the chat; without any grant of hers, what another
 * agent paid is told as before; and a note she no longer lets an agent read waits for her to let it again. Every name,
 * merchant and figure is invented.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { Banking } = await import('../src/services/banking.ts')
const { BankAdapters } = await import('../src/services/banking-providers.ts')
const { bankCarried } = await import('../src/services/bank-context.ts')
const { ownActivity } = await import('../src/services/own-activity.ts')
const { until } = await import('./support/wait.ts')
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { Tool, ToolContext } from '../src/tools/types.ts'

type Call = { name: string; args: unknown }
let script: (req: ChatRequest, agentId: string) => { text?: string; calls?: Call[] } = () => ({ text: 'ok' })
let n = 0
PROVIDERS.push({
  id: 'fake-banco-turno',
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
// The invented bridge address is put together here, so that no address of a real service sits in the source.
const setupToken = Buffer.from(['https://bridge.simplefin.org', 'simplefin', 'claim', 'token-de-prueba'].join('/')).toString('base64')
const tool = (name: string) => coreTools.find((t) => t.name === name)! as Tool<any>

async function fixture(t: { after(fn: () => unknown): void }, o: { banking?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-banco-turno-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('autonomy', 'auto')
  const mk = (template: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, provider: 'fake-banco-turno', model: 'm', reasoning: 'off', ...extra } as any)
  const faro = mk('main', { role: 'main', name: 'Faro' })
  const finanzas = mk('finance', { name: 'Finanzas' })
  const taller = mk('research', { name: 'Taller' })
  const banking = new Banking(app.db, app.secrets, new BankAdapters(async (url) => ({ status: 200, body: url.pathname.includes('/claim/') ? 'https://u:p@bridge.simplefin.org/simplefin' : JSON.stringify(feed) })))
  ;(app as any).banking = banking
  if (o.banking !== false) {
    await banking.connect('simplefin', { setupToken })
    app.db.setSetting('banking.agent', finanzas.id)
    banking.setAccess(faro.id, 'transactions')
    banking.setAccess(finanzas.id, 'transactions')
  }
  t.after(async () => {
    script = () => ({ text: 'ok' })
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const ctx = (agentId: string, conversationId: string): ToolContext => ({ app, agent: app.agents.get(agentId), conversationId, runId: `run_${conversationId}`, signal: new AbortController().signal, depth: 0, tainted: false })
  const idle = () => until(() => app.runtime.running().length === 0, 8000, 'the turns to end')
  /** One turn of hers in a chat; what entered it (its <contexto>). */
  const turn = async (conversationId: string, text: string) => {
    const before = app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND role = 'assistant'", conversationId)!.n
    app.runtime.send(conversationId, { text, source: 'mac' })
    await until(() => app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND role = 'assistant'", conversationId)!.n > before, 8000, 'its answer')
    await idle()
    return app.db.get<{ context: string }>("SELECT context FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY seq DESC LIMIT 1", conversationId)!.context
  }
  return { app, banking, faro, finanzas, taller, ctx, idle, turn }
}

const marked = (app: InstanceType<typeof App>, content: string, o: Record<string, unknown> = {}) =>
  app.memory.remember({ content, kind: 'fact', importance: 4, confidence: 0.9, agentId: null, origin: 'stated', bank: 2, ...o } as any)

test('V2c: un recuerdo delicado y marcado, de los que «importan en todos los chats», no se anuncia en turnos que no tratan de él; sí cuando tratan de él', async (t) => {
  const f = await fixture(t)
  const { app, faro } = f
  marked(app, 'Debe 3.000 € de la tarjeta y no quiere gastos grandes hasta junio.', { importance: 5, sensitive: true, sensitiveCategory: 'dinero' })
  script = () => ({ text: 'Hecho.' })
  const chat = app.conversations.create(faro.id)
  for (const text of ['Dame tres nombres para el cuenco del faro de Cabo Inventado.', 'Y una etiqueta con el faro de noche.']) {
    const context = await f.turn(chat.id, text)
    assert.doesNotMatch(context, /recuerdos? relacionados? \(memory_search\)/, `${text}\n${context}`)
    assert.doesNotMatch(context, /3\.000/)
  }
  const about = await f.turn(chat.id, '¿Cómo va lo de la tarjeta y los gastos grandes?')
  assert.match(about, /Fuera de este turno.*1 recuerdo relacionado \(memory_search\)/)
  assert.doesNotMatch(about, /3\.000/)
  assert.equal(bankCarried(app.db, chat.id), 0, 'named, not read: the chat stays clean')
})

test('V2d: en un chat limpio, lo marcado queda fuera antes de que el recuerdo llene sus plazas, y no se cuenta como usado', async (t) => {
  const f = await fixture(t)
  const { app, faro } = f
  // Learned where her movements were read: important, related and each about something else, so that they would take
  // every place of a recall that counted them.
  const heavy = ['subieron tras pagar 45 € en anuncios', 'con sorteo rinden más desde que hay 120 € del patrocinador', 'pagan la cuota de 9,99 € del editor', 'cuestan 30 € al mes de miniaturas', 'traen 200 € de la marca de linternas', 'mejoran con el curso de 59 € de marzo'].map((tail) =>
    marked(app, `Los nombres del taller de faros ${tail}.`, { importance: 5 }),
  )
  const clean = [
    app.memory.remember({ content: 'Los nombres del taller de faros llevan una pregunta.', kind: 'preference', importance: 2, confidence: 0.6, agentId: null, origin: 'stated' }),
    app.memory.remember({ content: 'Los nombres del taller de faros van sin emojis.', kind: 'preference', importance: 2, confidence: 0.6, agentId: null, origin: 'stated' }),
  ]
  script = () => ({ text: 'Hecho.' })
  const chat = app.conversations.create(faro.id)
  const context = await f.turn(chat.id, 'Dame ideas de nombres del taller de faros.')
  for (const m of clean) assert.match(context, new RegExp(m.id), 'both clean memories have their place')
  assert.match(context, /Fuera de este turno.*5 recuerdos relacionados \(memory_search\)/, context)
  for (const m of heavy) assert.equal(app.memory.get(m.id).useCount, 0, 'what stayed out was not used')
  assert.doesNotMatch(context, /€/)
})

test('V1e: memory_about trata los episodios de un chat marcado como memory_search: quien lee su título lo lleva', async (t) => {
  const f = await fixture(t)
  const { app, faro } = f
  const largo = app.conversations.create(faro.id)
  app.db.run('UPDATE conversations SET bank = 2 WHERE id = ?', largo.id)
  const at = new Date().toISOString()
  app.db.insert('episodes', { id: 'epi_cargo', conversation_id: largo.id, agent_id: faro.id, title: 'Cargo de 17,99 € de Streaming Ficticio', summary: 'Repasó el cargo de Streaming Ficticio.', open_loops: '[]', from_seq: 1, to_seq: 2, started_at: at, ended_at: at, created_at: at })
  const limpio = app.conversations.create(faro.id)
  const about = await tool('memory_about').run({ name: 'Streaming Ficticio' }, f.ctx(faro.id, limpio.id))
  assert.match(about.content, /Streaming Ficticio/)
  assert.equal(about.bank, 2, 'its title is that chat\'s words')
  const search = await tool('memory_search').run({ query: 'Streaming Ficticio', type: 'episodes' }, f.ctx(faro.id, limpio.id))
  assert.equal(search.bank, about.bank, 'as memory_search reads it')
  // In a real turn, the chat that reads it takes the mark (and can no longer hand that to an agent without access).
  script = (req, agentId) => (agentId === faro.id && !req.messages.some((m) => m.role === 'tool') ? { calls: [{ name: 'memory_about', args: { name: 'Streaming Ficticio' } }] } : { text: 'Hecho.' })
  const chat = app.conversations.create(faro.id)
  await f.turn(chat.id, '¿Qué sabes de Streaming Ficticio?')
  assert.equal(bankCarried(app.db, chat.id), 2)
})

test('V7a: el turno en que Finanzas lee sus movimientos ya trae sus reglas con dinero, y el siguiente no las repite', async (t) => {
  const f = await fixture(t)
  const { app, finanzas } = f
  app.memory.remember({ content: 'Avísale si el cargo de Streaming Ficticio pasa de 17,99 €.', kind: 'instruction', importance: 4, confidence: 0.9, agentId: finanzas.id, learnedBy: finanzas.id, origin: 'stated', bank: 2 } as any)
  app.db.insert('standing_instructions', { id: 'std_recibos', kind: 'show_first', text: 'Los recibos del banco, enséñaselos antes.', quote: '', conversation_id: null, bank: 2, created_at: new Date().toISOString() })
  const systems: string[] = []
  script = (req, agentId) => {
    if (agentId !== finanzas.id) return { text: 'Hecho.' }
    systems.push(req.system ?? '')
    const last = req.messages.at(-1)
    if (last?.role === 'user' && String(last.content).includes('gastos') && !req.messages.some((m) => m.role === 'tool')) return { calls: [{ name: 'finance_transactions', args: {} }] }
    return { text: 'Hecho.' }
  }
  const chat = app.conversations.create(finanzas.id)
  await f.turn(chat.id, '¿Cómo van mis gastos este mes?')
  assert.equal(systems.length, 2, 'one call to read, one to answer')
  assert.doesNotMatch(systems[0]!, /Streaming Ficticio pasa de 17,99/, 'control: a clean chat when the turn began')
  assert.match(systems[0]!, /Enséñaselo siempre antes: \(lleva datos del banco, que este chat no tiene\)/)
  assert.equal(bankCarried(app.db, chat.id), 2)
  assert.match(systems[1]!, /Avísale si el cargo de Streaming Ficticio pasa de 17,99 €/, 'the rule is there when it answers')
  assert.match(systems[1]!, /Enséñaselo siempre antes: Los recibos del banco/)
  const next = await f.turn(chat.id, 'Gracias.')
  assert.doesNotMatch(next, /Avísale si el cargo/, 'not told again as something that changed')
  assert.match(systems.at(-1)!, /Avísale si el cargo de Streaming Ficticio/)
})

test('V8a: lo que paga una rutina nacida en un chat de incógnito es tan privado como lo pagado en él: «según tus registros» no lo cuenta', async (t) => {
  const f = await fixture(t)
  const { app, faro } = f
  const alert = 'Alerta: cargo de 58,40 € en Tienda Discreta.'
  const routine = (incognito: boolean, title: string) => app.tasks.create({ agentId: faro.id, title, instructions: 'Haz la compra semanal.', schedule: { type: 'once', at: new Date(Date.now() + 3_600_000).toISOString() }, incognito })
  // Its run pays, as payment_authorize does, in the conversation it runs in.
  const pays = (task: { id: string }) => {
    script = (req, agentId) => {
      const running = app.db.get<{ conversation_id: string }>('SELECT conversation_id FROM run_queue WHERE routine_id = ?', task.id)
      if (agentId === faro.id && running && !req.messages.some((m) => m.role === 'tool' || m.role === 'assistant')) {
        const entry = app.vault.authorize({ agentId: faro.id, conversationId: running.conversation_id, approvalId: null, ruleId: null, merchant: 'Tienda Discreta', domain: 'tiendadiscreta.test', amountCents: 5840, currency: 'EUR', description: 'Compra semanal', vaultItem: null })
        app.db.run("UPDATE ledger SET status = 'submitted' WHERE id = ?", entry.id)
      }
      return { text: 'Hecho.' }
    }
  }
  const secret = app.conversations.create(faro.id, 'chat', '', true)
  const discreta = routine(true, 'Compra semanal discreta')
  assert.equal(app.tasks.list().find((x) => x.id === discreta.id)?.incognito, true, `control: born in ${secret.id}, an incognito chat`)
  pays(discreta)
  await app.runtime.runTask(discreta)
  const ran = app.db.get<{ conversation_id: string }>('SELECT conversation_id FROM tasks WHERE id = ?', discreta.id)!.conversation_id
  assert.equal(app.conversations.get(ran).incognito, false, 'control: it ran in a conversation that is not incognito')
  assert.equal(ownActivity(app.db, alert, { agentId: faro.id }).line, '')
  // Paid before this was kept on its row (an install that ran it already): its routine still says where it was born.
  app.db.run('UPDATE ledger SET incognito = 0')
  assert.equal(ownActivity(app.db, alert, { agentId: faro.id }).line, '')
  // A routine of hers that is not incognito is told, with its amount.
  app.db.run('DELETE FROM ledger')
  const semanal = routine(false, 'Compra semanal')
  pays(semanal)
  await app.runtime.runTask(semanal)
  assert.match(ownActivity(app.db, alert, { agentId: faro.id }).line, /pagaste 58\.40 EUR en tiendadiscreta\.test .*\(encargo «Compra semanal»\)/)
})

test('V10a: sin Finanzas, lo que pagó otro agente se cuenta con su importe y se encuentra por él; con sus permisos puestos, se respetan', async (t) => {
  const f = await fixture(t, { banking: false })
  const { app, faro, taller } = f
  const compras = app.agents.create({ template: 'research', provider: 'fake-banco-turno', model: 'm', reasoning: 'off', name: 'Compras' } as any)
  const chat = app.conversations.create(compras.id)
  app.db.insert('ledger', { id: 'pay_compras', agent_id: compras.id, approval_id: null, rule_id: null, merchant: 'Tienda Inventada', domain: 'tienda.example', amount_cents: 5840, currency: 'EUR', description: 'Compra', status: 'submitted', vault_item: null, conversation_id: chat.id, expires_at: null, created_at: new Date().toISOString() })
  const byName = 'Alerta: cargo de 58,40 € en tienda.example.'
  const byAmount = 'Cargo de 58,40 € con tu tarjeta.'
  for (const agentId of [faro.id, taller.id]) {
    assert.match(ownActivity(app.db, byName, { agentId }).line, /«Compras» pagó 58\.40 EUR en tienda\.example/)
    assert.match(ownActivity(app.db, byAmount, { agentId }).line, /«Compras» pagó 58\.40 EUR/)
  }
  // Once she gives anyone access to her bank, an agent without access to her movements hears neither.
  f.banking.setAccess(faro.id, 'transactions')
  assert.match(ownActivity(app.db, byAmount, { agentId: faro.id }).line, /«Compras» pagó 58\.40 EUR/)
  assert.doesNotMatch(ownActivity(app.db, byName, { agentId: taller.id }).line, /58[.,]40/)
  assert.equal(ownActivity(app.db, byAmount, { agentId: taller.id }).line, '')
})

test('V6b: una nota que ella ya no deja leer a ese agente espera en su buzón, sin nombrarse, hasta que se lo vuelva a dejar', async (t) => {
  const f = await fixture(t)
  const { app, faro, taller, banking } = f
  banking.setAccess(taller.id, 'transactions')
  app.agentTasks.message({ from: faro.id, to: taller.id, type: 'inform', body: 'El cargo de Streaming Ficticio es de 17,99 €.', tainted: false, bank: 2 })
  banking.setAccess(taller.id, 'none')
  assert.deepEqual(app.agentTasks.takeInbox(taller.id), [], 'it is not handed over')
  assert.equal(app.agentTasks.inboxWaiting(taller.id, 0, 2).count, 0, 'nor named: Taller could not read it')
  // A turn of Taller leaves it where it is too.
  script = () => ({ text: 'Hecho.' })
  const context = await f.turn(app.conversations.create(taller.id).id, 'Dame tres nombres para el cuenco del faro.')
  assert.doesNotMatch(context, /17,99|buzón/)
  banking.setAccess(taller.id, 'transactions')
  assert.deepEqual(app.agentTasks.takeInbox(taller.id).map((m) => m.body), ['El cargo de Streaming Ficticio es de 17,99 €.'], 'given back the access, it reads it')
})
