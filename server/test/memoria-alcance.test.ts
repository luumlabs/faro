import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Who knows what (memory/sensitive.ts, memory/scope.ts): every memory is Compartido (all her agents), Solo de un
 * agente (or a set she chose) or Sensible (main agent + the topics she allows, clean chats only, never between
 * agents). Each read path enforces it in code: prompt, recall, memory_search/about, reflection, consultations,
 * tasks and results, memory_update by id. Plus the one-time migration of existing memories.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { agentTools } = await import('../src/tools/agents.ts')
const { memorySection } = await import('../src/memory/snapshot.ts')
const { decideScope, sensitiveCategory } = await import('../src/memory/sensitive.ts')
const { migrateMemoryScopes, scopeLeak } = await import('../src/memory/scope.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { App as AppT } from '../src/app.ts'
import type { Agent } from '../src/agents/agents.ts'
import type { Tool } from '../src/tools/types.ts'

type Reply = { text?: string; calls?: { name: string; args: unknown }[] }
let script: (req: ChatRequest) => Reply = () => ({ text: 'ok' })
const requests: ChatRequest[] = []
let n = 0

PROVIDERS.push({
  id: 'fake-scope',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push(JSON.parse(JSON.stringify({ ...req, signal: undefined, onRetry: undefined })))
    const r = script(req)
    const k = ++n
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 10, output: 1, cachedInput: 0 },
      message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `c${k}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const isAsk = (req: ChatRequest) => req.cacheKey.endsWith(':ask')

/** The broker's audit as it is stored (append-only rows), newest first. */
const auditRows = (app: AppT) => app.db.all('SELECT * FROM agent_audit ORDER BY seq DESC')

function setup() {
  requests.length = 0
  script = () => ({ text: 'ok' })
  const dir = mkdtempSync(join(tmpdir(), 'faro-scope-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-scope', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  // A skill review must not take this test's scripted answers (skills/index.ts).
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const mk = (template: string, extra: Partial<Agent> = {}) => app.agents.create({ template, provider: 'fake-scope', model: 'm', reasoning: 'off', ...extra } as any)
  const faro = mk('main', { role: 'main' })
  const compras = mk('shopping')
  const inv = mk('research')
  const cleanup = async () => {
    for (let i = 0; i < 200 && app.runtime.running().length; i++) await new Promise((r) => setTimeout(r, 10))
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return { app, faro, compras, inv, dir, cleanup }
}

const ctxOf = (app: AppT, agent: Agent, conversationId: string, extra: Record<string, unknown> = {}) =>
  ({ app, agent: app.agents.get(agent.id), conversationId, humanMessageId: app.conversations.messages(conversationId).filter(m => m.role === 'user').at(-1)?.id, runId: 'run_test', signal: new AbortController().signal, depth: 0, tainted: false, ...extra }) as any
const tool = (name: string) => [...coreTools, ...agentTools].find((t) => t.name === name)! as Tool<any>
const contents = (ms: { content: string }[]) => ms.map((m) => m.content).join(' | ')

// ── The rule ─────────────────────────────────────────────────────────────────────────────────────────────

test('classification: sensitive topics by words, identity is shared, a specialist’s job stays its own', () => {
  assert.equal(sensitiveCategory('Tiene una deuda de 20000 euros con el banco'), 'dinero')
  assert.equal(sensitiveCategory('Toma sertralina cada mañana'), 'salud')
  assert.equal(sensitiveCategory('Está en pleno divorcio y pelea la custodia'), 'familia')
  assert.equal(sensitiveCategory('Va a misa los domingos'), 'creencias')
  assert.equal(sensitiveCategory('Tiene un juicio pendiente por la herencia'), 'legal')
  assert.equal(sensitiveCategory('Es bisexual'), 'sexualidad')
  for (const plain of ['Trabaja de enfermera en Valencia', 'Su hermano es abogado', 'Prefiere tiendas con buena política de devoluciones', 'Le gusta la comida saludable', 'El presupuesto de regalos es de 50 euros'])
    assert.equal(sensitiveCategory(plain), undefined, plain)

  const main = { id: 'agt_main', role: 'main' }
  const shop = { id: 'agt_shop', role: 'specialist' }
  assert.equal(decideScope({ content: 'Se llama Lupe', kind: 'fact', agent: shop }).agentId, null, 'her name, whoever heard it')
  assert.equal(decideScope({ content: 'Su hermana Ana vive en Lima', kind: 'person', agent: shop }).agentId, null)
  assert.equal(decideScope({ content: 'Prefiere que los pedidos lleguen los sábados', kind: 'preference', agent: shop }).agentId, shop.id, 'its job')
  assert.equal(decideScope({ content: 'Prefiere comprar en Mercadona', kind: 'preference', agent: shop, hint: 'todos' }).agentId, null)
  assert.equal(decideScope({ content: 'Se llama Lupe', kind: 'fact', agent: shop, hint: 'agente' }).agentId, shop.id)
  assert.equal(decideScope({ content: 'Se llama Lupe', kind: 'fact', agent: shop, onlyMe: true }).agentId, shop.id)
  assert.equal(decideScope({ content: 'Le gusta el jazz', kind: 'preference', agent: shop, shareAsked: true }).agentId, null)
  assert.equal(decideScope({ content: 'Vive en Valencia', kind: 'place', agent: shop, inTask: true }).agentId, shop.id, 'tasks never write about her')
  assert.equal(decideScope({ content: 'Le gusta el jazz', kind: 'preference', agent: main }).agentId, null)
  assert.equal(decideScope({ content: 'Quiere los resúmenes de Faro en viñetas', kind: 'instruction', agent: main, hint: 'agente' }).agentId, main.id)
  const debt = decideScope({ content: 'Tiene deudas con el banco', kind: 'fact', agent: shop })
  assert.deepEqual([debt.agentId, debt.sensitive, debt.category], [null, true, 'dinero'], 'sensitive: hers, kept back by topic')
})

test('Compartido, Solo de un agente, Sensible: recall, search, about, pinned and the prompt', async () => {
  const { app, faro, compras, inv, cleanup } = setup()
  const name = app.memory.remember({ content: 'Se llama Lupe y vive en Valencia', kind: 'fact', pinned: true })
  const onlyFaro = app.memory.remember({ content: 'Quiere renovar el pasaporte antes de marzo', kind: 'goal', audience: [faro.id] })
  const comprasJob = app.memory.remember({ content: 'Los pedidos de la compra llegan los sábados por la mañana', kind: 'preference', agentId: compras.id })
  const health = app.memory.remember({ content: 'Toma metformina para la diabetes tipo 2', kind: 'health' })
  assert.equal(health.sensitiveCategory, 'salud')

  // Compartido: everyone with access, in the frozen prompt (pinned) and in recall.
  for (const a of [faro, compras, inv]) assert.match(memorySection(app, app.agents.get(a.id)).text, /Lupe/, a.name)
  assert.match(contents(await app.memory.recall('¿Cómo se llama y dónde vive? Lupe Valencia', inv.id)), /Lupe|Valencia/)

  // Solo Faro: Faro yes; Compras and Investigador never (recall, search, about, list).
  assert.match(contents(await app.memory.recall('¿Cuándo renuevo el pasaporte?', faro.id)), /pasaporte/)
  for (const a of [compras, inv]) {
    assert.doesNotMatch(contents(await app.memory.recall('¿Cuándo renuevo el pasaporte?', a.id)), /pasaporte/, a.name)
    assert.equal((await app.memory.find('pasaporte marzo', a.id)).length, 0, a.name)
    const s = await tool('memory_search').run({ query: 'pasaporte' }, ctxOf(app, a, app.conversations.create(a.id).id))
    assert.doesNotMatch(s.content, /pasaporte/, a.name)
  }

  // Solo Compras: its own job, nobody else (Faro included).
  assert.match(contents(await app.memory.recall('¿Qué día llegan los pedidos de la compra?', compras.id)), /sábados/)
  for (const a of [faro, inv]) assert.doesNotMatch(contents(await app.memory.recall('¿Qué día llegan los pedidos de la compra?', a.id)), /sábados/, a.name)

  // Sensible: only the main agent, only in a clean chat (recall's `sensitive`), never a specialist by default.
  const ask = '¿sigo con la metformina para la diabetes?'
  assert.equal((await app.memory.recall(ask, faro.id, { sensitive: true })).length, 1)
  assert.equal((await app.memory.recall(ask, faro.id, { sensitive: false })).length, 0, 'tainted or not a chat')
  assert.equal((await app.memory.recall(ask, compras.id, { sensitive: true })).length, 0)
  const cs = await tool('memory_search').run({ query: 'metformina diabetes' }, ctxOf(app, compras, app.conversations.create(compras.id).id))
  assert.doesNotMatch(cs.content, /metformina/)
  assert.doesNotMatch(memorySection(app, app.agents.get(faro.id)).text, /metformina/, 'never in a prompt prefix')
  assert.ok(app.memory.canSee(faro.id, onlyFaro) && !app.memory.canSee(compras.id, onlyFaro))
  assert.ok(app.memory.canSee(compras.id, comprasJob) && !app.memory.canSee(faro.id, comprasJob))
  assert.ok(!app.memory.canSee(faro.id, health) && app.memory.canSee(faro.id, health, { clean: true }))
  assert.ok(!app.memory.canSee(compras.id, health, { clean: true }))
  assert.ok(name.id)
  await cleanup()
})

test('sensitive topics per agent: off by default; one topic on opens only that topic, only in clean chats', async () => {
  const { app, compras, cleanup } = setup()
  app.memory.remember({ content: 'Es celíaca y no puede comer gluten', kind: 'fact' })
  app.memory.remember({ content: 'Tiene una deuda de 3000 euros con la tarjeta de crédito', kind: 'fact' })
  const q1 = '¿Puedo comprar pan con gluten si soy celíaca?'
  const q2 = '¿Cuánto debo de la tarjeta de crédito? deuda'
  assert.equal((await app.memory.recall(q1, compras.id, { sensitive: true })).length, 0)
  app.agents.update(compras.id, { sensitiveOk: ['salud'] } as any)
  assert.deepEqual(app.agents.get(compras.id).sensitiveOk, ['salud'])
  assert.match(contents(await app.memory.recall(q1, compras.id, { sensitive: true })), /celíaca/)
  assert.equal((await app.memory.recall(q1, compras.id, { sensitive: false })).length, 0, 'not after reading something untrusted')
  assert.doesNotMatch(contents(await app.memory.recall(q2, compras.id, { sensitive: true })), /deuda/, 'money stays closed')
  const c = app.conversations.create(compras.id)
  assert.match((await tool('memory_search').run({ query: 'celíaca gluten' }, ctxOf(app, compras, c.id))).content, /celíaca/)
  assert.doesNotMatch((await tool('memory_search').run({ query: 'celíaca gluten' }, ctxOf(app, compras, c.id, { tainted: true }))).content, /celíaca/)
  // Unknown topics are never opened to a specialist.
  app.agents.update(compras.id, { sensitiveOk: ['salud', 'otro', 'nada'] } as any)
  assert.deepEqual(app.agents.get(compras.id).sensitiveOk, ['salud'])
  await cleanup()
})

test('memory_access still narrows what she shares with everyone; what she names an agent for is always its own', async () => {
  const { app, faro, inv, cleanup } = setup()
  app.memory.setProfile('## Sobre ti\nVives en Valencia.')
  app.memory.remember({ content: 'Le encanta la novela negra nórdica', kind: 'preference' })
  const forInv = app.memory.remember({ content: 'Prefiere fuentes académicas en inglés', kind: 'preference', audience: [inv.id, faro.id] })
  app.agents.update(inv.id, { memoryAccess: 'own' })
  assert.doesNotMatch(contents(await app.memory.recall('¿Qué novela negra nórdica le gusta?', inv.id)), /novela/)
  assert.doesNotMatch(memorySection(app, app.agents.get(inv.id)).text, /Valencia/)
  assert.match(contents(await app.memory.recall('¿Qué fuentes académicas en inglés prefiere?', inv.id)), /académicas/)
  assert.ok(app.memory.canSee(inv.id, forInv))
  await cleanup()
})

// ── Reflection writes each fact where it belongs ─────────────────────────────────────────────────────────

test('reflection: told to Compras, her name is everyone’s, its job stays its own, her debts are sensitive', async () => {
  const { app, faro, compras, inv, cleanup } = setup()
  script = (req) =>
    req.cacheKey !== 'memory'
      ? { text: 'ok' }
      : {
          text: JSON.stringify({
            facts: [
              { op: 'add', content: 'Se llama Lupe', kind: 'fact', importance: 5, evidence: 'me llamo Lupe' },
              { op: 'add', content: 'Prefiere que los pedidos lleguen los sábados', kind: 'preference', importance: 3, evidence: 'los pedidos los sábados' },
              { op: 'add', content: 'Tiene deudas y quiere gastar poco', kind: 'fact', importance: 4, evidence: 'tengo deudas' },
              { op: 'add', content: 'Le encanta cocinar los domingos', kind: 'preference', importance: 3, evidence: 'me encanta cocinar los domingos', scope: 'todos' },
            ],
          }),
        }
  const c = app.conversations.create(compras.id)
  app.conversations.add(c.id, { role: 'user', content: 'Hola, me llamo Lupe. Quiero los pedidos los sábados, tengo deudas así que poco gasto, y me encanta cocinar los domingos.' })
  await app.reflection.reflect(c.id)
  const all = app.memory.list({ limit: 50 })
  const by = (re: RegExp) => all.find((m) => re.test(m.content))!
  assert.deepEqual([by(/Lupe/).agentId, by(/Lupe/).learnedBy], [null, compras.id], 'her name: Compartido, learned by Compras')
  assert.equal(by(/sábados/).agentId, compras.id, 'its job: Solo Compras')
  assert.deepEqual([by(/deudas/).agentId, by(/deudas/).sensitive, by(/deudas/).sensitiveCategory], [null, true, 'dinero'])
  assert.equal(by(/cocinar/).agentId, null, 'the model says it helps everyone')
  assert.match(contents(await app.memory.recall('¿Cómo se llama? Lupe', faro.id)), /Lupe/)
  assert.match(contents(await app.memory.recall('¿Cómo se llama? Lupe', inv.id)), /Lupe/)
  assert.doesNotMatch(contents(await app.memory.recall('¿Qué día quiere los pedidos? sábados', faro.id)), /sábados/)

  // In the main chat, what the model says only helps Faro's own work stays Faro's.
  script = (req) =>
    req.cacheKey !== 'memory' ? { text: 'ok' } : { text: JSON.stringify({ facts: [{ op: 'add', content: 'Quiere que Faro le resuma el correo en tres viñetas', kind: 'instruction', importance: 3, evidence: 'resúmeme el correo en tres viñetas', scope: 'agente' }] }) }
  const fc = app.conversations.create(faro.id)
  app.conversations.add(fc.id, { role: 'user', content: 'Siempre resúmeme el correo en tres viñetas, por favor, recuérdalo' })
  await app.reflection.reflect(fc.id)
  assert.equal(app.memory.list({ limit: 50 }).find((m) => /viñetas/.test(m.content))!.agentId, faro.id)
  await cleanup()
})

test('reflection prompt: a specialist’s never carries her sensitive memories; with memory_access own, not her profile', async () => {
  const { app, compras, inv, cleanup } = setup()
  app.memory.remember({ content: 'Toma metformina para la diabetes tipo 2', kind: 'health' })
  app.memory.remember({ content: 'Tiene una deuda de 20000 euros con el banco', kind: 'fact' })
  app.memory.setProfile('## Sobre ti\nVives en Valencia y trabajas de enfermera.')
  script = (req) => (req.cacheKey === 'memory' ? { text: JSON.stringify({ facts: [] }) } : { text: 'ok' })
  const c = app.conversations.create(compras.id)
  app.conversations.add(c.id, { role: 'user', content: 'Busca metformina más barata para mi diabetes, que tengo una deuda con el banco y no quiero gastar' })
  await app.reflection.reflect(c.id)
  const prompt = requests.find((r) => r.cacheKey === 'memory')!.messages[0]!.content
  assert.doesNotMatch(prompt, /Toma metformina|20000/)
  assert.match(prompt, /Valencia/, 'the profile is shared')

  requests.length = 0
  app.agents.update(inv.id, { memoryAccess: 'own' })
  const ic = app.conversations.create(inv.id)
  app.conversations.add(ic.id, { role: 'user', content: 'Investiga hospitales cerca de mi casa porque quiero cambiar de trabajo pronto, recuérdalo' })
  await app.reflection.reflect(ic.id)
  assert.doesNotMatch(requests.find((r) => r.cacheKey === 'memory')!.messages[0]!.content, /Valencia/)
  await cleanup()
})

test('consolidation: the profile every agent reads is built only from what she shares with all of them', async () => {
  const { app, faro, compras, cleanup } = setup()
  app.memory.remember({ content: 'Vive en Valencia', kind: 'place', origin: 'stated' })
  app.memory.remember({ content: 'Quiere renovar el pasaporte antes de marzo', kind: 'goal', origin: 'stated', audience: [faro.id] })
  app.memory.remember({ content: 'Los pedidos llegan los sábados', kind: 'preference', origin: 'stated', agentId: compras.id })
  app.memory.remember({ content: 'Toma metformina para la diabetes', kind: 'health', origin: 'stated' })
  script = (req) => (req.cacheKey === 'memory' ? { text: '## Sobre ti\n- Vives en Valencia.' } : { text: 'ok' })
  await app.reflection.consolidate()
  assert.equal(requests.filter(r => r.cacheKey === 'memory').length, 0)
  assert.match(app.memory.profile().content, /Valencia/)
  assert.doesNotMatch(app.memory.profile().content, /pasaporte|sábados|metformina/)
  await cleanup()
})

// ── Tools ────────────────────────────────────────────────────────────────────────────────────────────────

test('memory_remember: who knows it is decided in code; debts are sensitive; share needs her words', async () => {
  const { app, faro, compras, cleanup } = setup()
  const fc = app.conversations.create(faro.id)
  app.conversations.add(fc.id, { role: 'user', content: 'Recuerda que debo 20000 euros al banco Santander' })
  await tool('memory_remember').run({ content: 'Tiene una deuda de 20000 euros con el banco Santander', kind: 'fact' }, ctxOf(app, faro, fc.id))
  const debt = app.memory.list().find((m) => /deuda/.test(m.content))!
  assert.deepEqual([debt.agentId, debt.sensitive, debt.sensitiveCategory], [null, true, 'dinero'])
  assert.equal((await app.memory.recall('¿Cuánto debo al banco Santander? deuda', compras.id, { sensitive: true })).length, 0)

  const cc = app.conversations.create(compras.id)
  app.conversations.add(cc.id, { role: 'user', content: 'Me llamo Lupe y prefiero las tiendas pequeñas del barrio', source: 'mac' })
  const r1 = await tool('memory_remember').run({ content: 'Se llama Lupe', kind: 'fact' }, ctxOf(app, compras, cc.id))
  assert.match(r1.content, /todos sus agentes/)
  await tool('memory_remember').run({ content: 'Prefiere las tiendas pequeñas del barrio', kind: 'preference' }, ctxOf(app, compras, cc.id))
  const list = app.memory.list({ limit: 20 })
  assert.equal(list.find((m) => /Lupe/.test(m.content))!.agentId, null)
  assert.equal(list.find((m) => /tiendas pequeñas/.test(m.content))!.agentId, compras.id)
  await assert.rejects(tool('memory_remember').run({ content: 'Le gusta el jazz', share: 'cuéntaselo a todos' }, ctxOf(app, compras, cc.id)), /palabras literales/)
  await assert.rejects(tool('memory_remember').run({ content: 'Su clave del wifi es: gato123' }, ctxOf(app, faro, fc.id)), /secretos/, 'passwords are never memories')
  await cleanup()
})

test('memory_update: an id the agent was never shown is «not found», and nothing changes', async () => {
  const { app, faro, compras, inv, cleanup } = setup()
  const comprasOwn = app.memory.remember({ content: 'El presupuesto mensual de compras es de 300 euros', agentId: compras.id, visibility: 'private' })
  const health = app.memory.remember({ content: 'Toma sertralina cada mañana', kind: 'health' })
  const onlyFaro = app.memory.remember({ content: 'Quiere renovar el pasaporte antes de marzo', kind: 'goal', audience: [faro.id] })
  const ic = app.conversations.create(inv.id)
  for (const [id, args] of [
    [comprasOwn.id, { forget: true }],
    [onlyFaro.id, { content: 'Ya renovó el pasaporte' }],
  ] as const) {
    assert.throws(() => tool('memory_update').describe({ id, ...args }, ctxOf(app, inv, ic.id)), /No encontré/)
    await assert.rejects(tool('memory_update').run({ id, ...args }, ctxOf(app, inv, ic.id)), /No encontré/)
  }
  const cc = app.conversations.create(compras.id)
  await assert.rejects(tool('memory_update').run({ id: health.id, expired: true }, ctxOf(app, compras, cc.id)), /No encontré/)
  assert.equal(app.memory.get(comprasOwn.id).content, comprasOwn.content)
  assert.equal(app.memory.get(health.id).validTo, null)
  assert.equal(app.memory.get(onlyFaro.id).supersededBy, null)
  // Faro may still forget a sensitive one of hers, even after reading something untrusted.
  const fc = app.conversations.create(faro.id)
  await tool('memory_update').run({ id: health.id, forget: true }, ctxOf(app, faro, fc.id, { tainted: true }))
  assert.equal(app.db.get('SELECT 1 FROM memories WHERE id = ?', health.id), undefined)
  await cleanup()
})

test('notebooks: an agent’s cuaderno is only in its own prompt, never in another agent’s or in memory_search', async () => {
  const { app, faro, compras, inv, cleanup } = setup()
  app.agents.update(compras.id, { notes: '- Compara siempre en tres tiendas antes de comprar' })
  assert.match(memorySection(app, app.agents.get(compras.id)).text, /tres tiendas/)
  for (const a of [faro, inv]) {
    assert.doesNotMatch(memorySection(app, app.agents.get(a.id)).text, /tres tiendas/, a.name)
    const s = await tool('memory_search').run({ query: 'tres tiendas comparar' }, ctxOf(app, a, app.conversations.create(a.id).id))
    assert.doesNotMatch(s.content, /tres tiendas/, a.name)
  }
  await cleanup()
})

// ── Between agents ───────────────────────────────────────────────────────────────────────────────────────

test('tasks: Faro never passes what is only his, nor a sensitive memory it found with memory_search; shared is fine', async () => {
  const { app, faro, compras, cleanup } = setup()
  const passport = app.memory.remember({ content: 'Quiere renovar el pasaporte antes de marzo en la comisaría de Ruzafa', kind: 'goal', audience: [faro.id] })
  const debt = app.memory.remember({ content: 'Tiene una deuda de 20000 euros con el banco Santander', kind: 'fact' })
  const city = app.memory.remember({ content: 'Vive en Valencia, en el barrio de Ruzafa', kind: 'place' })
  const c = app.conversations.create(faro.id)
  app.conversations.add(c.id, { role: 'user', content: '¿Qué tengo pendiente?', recalled: [passport.id, city.id] })
  app.conversations.add(c.id, { role: 'tool', content: `[${debt.id}] (fact) ${debt.content}`, toolCallId: 't1', toolName: 'memory_search', source: 'tool' })
  const task = (instructions: string) => tool('agent_task_create').run({ to: compras.name, title: 'Encargo', instructions, wait_seconds: 0 }, ctxOf(app, faro, c.id))
  await assert.rejects(task('Busca fundas de pasaporte: lo renueva antes de marzo en la comisaría de Ruzafa'), /no puede saber.*solo para Faro/)
  await assert.rejects(task('Busca ofertas: tiene una deuda de 20000 euros con el banco Santander'), /sensible/)
  const ok = await task('Busca una frutería cerca: vive en Valencia, en el barrio de Ruzafa')
  assert.match(ok.content, /Encargado/)
  assert.equal(app.agentTasks.list().length, 1)
  assert.ok(auditRows(app).filter((e) => e.event === 'outbound.blocked').length >= 2)
  // The reason in the audit never quotes the memory.
  assert.ok(auditRows(app).every((e) => !/pasaporte|20000/.test(e.reason ?? '')))
  // Once she shares it with Compras, it may go.
  app.memory.shareWith(passport.id, [compras.id])
  assert.match((await task('Busca fundas de pasaporte: lo renueva antes de marzo en la comisaría de Ruzafa, urgente')).content, /Encargado/)
  await cleanup()
})

test('results and messages: a worker’s own memory does not travel back to whoever asked', async () => {
  const { app, faro, compras, cleanup } = setup()
  const budget = app.memory.remember({ content: 'El presupuesto secreto de regalos es de 300 euros al mes', kind: 'preference', agentId: compras.id })
  const c = app.conversations.create(compras.id)
  app.conversations.add(c.id, { role: 'user', content: 'Revisa el presupuesto', recalled: [budget.id], source: `agent:${faro.name}` })
  assert.match(scopeLeak(app, c.id, ['Tu presupuesto secreto de regalos es de 300 euros al mes'], [faro.id]) ?? '', /Faro no puede saber/)
  assert.equal(scopeLeak(app, c.id, ['Encontré tres regalos bonitos'], [faro.id]), undefined)
  await assert.rejects(tool('agent_message').run({ to: faro.name, text: 'El presupuesto secreto de regalos es de 300 euros al mes' }, ctxOf(app, compras, c.id)), /no puede saber/)
  await cleanup()
})

test('agent_ask: the asker never gets, through the answer, one of hers kept for the one answering', async () => {
  const { app, faro, compras, cleanup } = setup()
  app.memory.remember({ content: 'Su talla de abrigo es la M y prefiere el color verde', kind: 'preference', audience: [compras.id] })
  app.memory.remember({ content: 'Su color favorito para abrigos es el verde botella', kind: 'preference' })
  script = (req) => ({ text: isAsk(req) ? 'Verde' : 'ok' })
  const c = app.conversations.create(faro.id)
  await tool('agent_ask').run({ agent: compras.name, question: '¿Qué talla y color de abrigo prefiere?' }, ctxOf(app, faro, c.id))
  const askReq = requests.find(isAsk)!
  assert.doesNotMatch(askReq.messages[0]!.content, /talla de abrigo es la M/, 'kept for Compras: not handed to Faro')
  assert.match(askReq.messages[0]!.content, /verde botella/, 'shared with both: fine')
  await cleanup()
})

// ── What the app shows ───────────────────────────────────────────────────────────────────────────────────

// ── Migration ────────────────────────────────────────────────────────────────────────────────────────────

test('migration: existing memories get a scope once, safely, and nothing is deleted', async () => {
  const { app, faro, compras, dir, cleanup } = setup()
  const ts = new Date().toISOString()
  const c = app.conversations.create(compras.id)
  const row = (id: string, values: Record<string, unknown>) => app.db.insert('memories', { id, kind: 'fact', created_at: ts, updated_at: ts, ...values } as any)
  // As an older Faro left them: hers (agent_id NULL) with no audience, agents' own, health by kind only.
  row('mem_name', { content: 'Se llama Lupe' })
  row('mem_sister', { content: 'Su hermana Ana vive en Lima', kind: 'person' })
  row('mem_taste', { content: 'Le gusta el café sin azúcar', kind: 'preference' })
  row('mem_work', { content: 'Trabaja de enfermera en el turno de noche', kind: 'work' })
  row('mem_goal', { content: 'Quiere ahorrar para un viaje a Japón', kind: 'goal' })
  row('mem_rule', { content: 'Siempre responder en español y en pocas líneas', kind: 'instruction' })
  row('mem_note', { content: 'El presupuesto del proyecto se revisa el viernes', kind: 'fact' })
  row('mem_debt', { content: 'Tiene una deuda con el banco', kind: 'fact' })
  row('mem_health', { content: 'Toma pastillas para la tensión', kind: 'health', sensitivity: 'sensitive' })
  row('mem_own', { content: 'Los pedidos llegan los sábados', kind: 'preference', agent_id: compras.id, visibility: 'private' })
  row('mem_from_chat', { content: 'Su mejor amiga se llama Marta', kind: 'person', source: `reflection:${c.id}` })
  const before = Number(app.db.get('SELECT COUNT(*) AS n FROM memories')!.n)
  app.db.setSetting('upgrade.memoryScopes.v1', false)
  migrateMemoryScopes(app)
  const get = (id: string) => app.memory.get(id)
  for (const id of ['mem_name', 'mem_sister', 'mem_taste', 'mem_work', 'mem_goal', 'mem_from_chat']) assert.deepEqual([get(id).agentId, get(id).audience], [null, null], `${id}: Compartido`)
  for (const id of ['mem_rule', 'mem_note']) assert.deepEqual(get(id).audience, [faro.id], `${id}: unsure → Solo Faro`)
  assert.deepEqual([get('mem_debt').sensitive, get('mem_debt').sensitiveCategory, get('mem_debt').audience], [true, 'dinero', null])
  assert.deepEqual([get('mem_health').sensitive, get('mem_health').sensitiveCategory], [true, 'salud'])
  assert.deepEqual([get('mem_own').agentId, get('mem_own').learnedBy], [compras.id, compras.id])
  assert.equal(get('mem_from_chat').learnedBy, compras.id, 'learned in a chat with Compras')
  assert.equal(Number(app.db.get('SELECT COUNT(*) AS n FROM memories')!.n), before, 'nothing deleted')
  // Once: a second run changes nothing, even if she widened one since.
  app.db.run("UPDATE memories SET audience = NULL WHERE id = 'mem_note'")
  migrateMemoryScopes(app)
  assert.equal(get('mem_note').audience, null)
  // And a fresh start on the same data keeps it.
  app.db.close()
  const again = new App({ dataDir: dir })
  assert.equal(again.memory.get('mem_rule').audience?.[0], faro.id)
  again.db.close()
  rmSync(dir, { recursive: true, force: true })
  void cleanup
})
