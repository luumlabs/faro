// What she writes in the trunk goes to the branch she is answering, the same for every screen (memory/branch-router.ts
// trunkContext): one that waits for her, else what she saw last or wrote since. A question that takes only its buttons
// refuses her words from the trunk too. The router weighs topics by what they are about, asks its model before opening
// one on local words alone, follows a lead the model confirms, and never waits past one deadline. A send pinned to its
// branch never waits behind another screen's. Real App and HTTP API in a temporary folder, fictitious data.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { deriveBranchTitle } = await import('../src/memory/branch-router.ts')

const R = {
  router: (_payload: any): string => '{"action":"stay"}',
  routerCalls: [] as { payload: any; background: unknown }[],
  routerDelayMs: 0,
  modelsDelayMs: 0,
  reply: (_req: any): string => 'ok',
  chatCalls: [] as any[],
}
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const t = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }, { once: true })
})
PROVIDERS.push({
  id: 'fake-tronco', label: 'Fake', auth: 'none', defaultBaseUrl: 'http://fake.invalid', description: '', cacheStrategy: '',
  async *chat(req: any) {
    if (req.cacheKey === 'router') {
      const payload = JSON.parse(req.messages[0].content)
      R.routerCalls.push({ payload, background: req.background })
      if (R.routerDelayMs) await sleep(R.routerDelayMs, req.signal)
      const text = R.router(payload)
      yield { type: 'text', delta: text }
      yield { type: 'done', finishReason: 'stop', usage: { input: 10, output: 5, cachedInput: 0 }, message: { role: 'assistant', content: text } }
      return
    }
    R.chatCalls.push(req)
    yield { type: 'done', finishReason: 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: R.reply(req) } }
  },
  async models() {
    if (R.modelsDelayMs) await sleep(R.modelsDelayMs)
    return [{ id: 'm', tools: true, vision: false }]
  },
} as any)

const ADMIN = 'a'.repeat(32)
let n = 0
const rid = () => `req-${Date.now()}-${++n}`

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-tronco-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  await app.providers.configure('fake-tronco', { enabled: true })
  const main = app.agents.main() ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-tronco', model: 'm', reasoning: 'off' } as any)
  app.agents.update(main.id, { provider: 'fake-tronco', model: 'm', reasoning: 'off' } as any)
  app.db.setSetting('memory.model', { provider: 'fake-tronco', model: 'm' })
  const auth = new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: 'k'.repeat(43) })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as any).port
  const call = async (method: string, path: string, body?: unknown) => {
    const t0 = Date.now()
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` }, body: body !== undefined ? JSON.stringify(body) : undefined })
    return { status: r.status, json: (await r.json().catch(() => null)) as any, ms: Date.now() - t0 }
  }
  const idle = async (ms = 10_000) => {
    const start = Date.now()
    while (app.db.all<{ id: string }>('SELECT id FROM conversations').some((c) => app.runtime.isRunning(c.id))) {
      if (Date.now() - start > ms) throw new Error('turns did not end')
      await sleep(10)
    }
  }
  const top = () => app.db.get<{ seq: number }>('SELECT MAX(seq) AS seq FROM messages')?.seq ?? 0
  const cleanup = async () => {
    await idle().catch(() => undefined)
    await new Promise<void>((r) => server.close(() => r()))
    try { await app.stop() } catch {}
    rmSync(dir, { recursive: true, force: true })
    Object.assign(R, { router: () => '{"action":"stay"}', routerDelayMs: 0, modelsDelayMs: 0, reply: () => 'ok' })
    R.routerCalls.length = 0
    R.chatCalls.length = 0
  }
  return { app, main: main.id, call, idle, top, cleanup }
}

/** Her trunk: a garden and a trip, the trip's question to her the last thing on it. */
function seed(app: any, main: string) {
  const trunk = app.branches.ensureTrunk(main)
  const garden = app.branches.forkBranch(main, { title: 'Huerto de azotea' }).id
  app.conversations.add(garden, { role: 'user', source: 'mac', content: 'Tengo tomates en la azotea y el riego por goteo falla' })
  app.conversations.add(garden, { role: 'assistant', source: 'agent', content: 'Revisa los goteros y la presión del agua.' })
  app.branches.recordTurnSummary(garden)
  const kyoto = app.branches.forkBranch(main, { title: 'Viaje a Kioto en primavera' }).id
  app.conversations.add(kyoto, { role: 'user', source: 'mac', content: 'Quiero planear un viaje a Kioto en primavera con mi pareja' })
  app.conversations.add(kyoto, { role: 'assistant', source: 'agent', content: '¿Prefieres alojarte en un ryokan tradicional o en un hotel moderno cerca de la estación?' })
  app.branches.recordTurnSummary(kyoto)
  return { trunk, garden, kyoto }
}

const ask = (app: any, main: string, conversationId: string, id: string, question: string) => {
  const at = new Date().toISOString()
  app.db.run(
    `INSERT INTO asks (id, agent_id, conversation_id, thread, question, options, status, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, 't', ?, '[]', 'open', '2099-01-01T00:00:00.000Z', ?, ?)`, id, main, conversationId, question, at, at)
}

test('from the trunk, her answer goes to the branch whose question she sees last, and its model reads that question', async () => {
  const h = await boot()
  try {
    const { trunk, kyoto } = seed(h.app, h.main)
    // What this screen last sent to (the trunk, just opened) no longer decides it.
    const r = await h.call('POST', '/api/faro/messages', { text: 'En un ryokan', trunk: true, seenSeq: h.top(), currentBranchId: trunk, requestId: rid() })
    await h.idle()
    assert.equal(r.status, 200)
    assert.equal(r.json.conversationId, kyoto)
    const turn = R.chatCalls.find((req) => JSON.stringify(req.messages).includes('En un ryokan'))
    assert.match(JSON.stringify(turn?.messages ?? []), /ryokan tradicional o en un hotel moderno/)
  } finally { await h.cleanup() }
})

test('a question that takes only its buttons, open in a branch, refuses words written in the trunk: no model reads them', async () => {
  const h = await boot()
  try {
    const { trunk, kyoto } = seed(h.app, h.main)
    ask(h.app, h.main, kyoto, 'ask_unlock', '¿Ya desbloqueaste la Mac?')
    h.app.db.run(`INSERT INTO ask_reply_policy (ask_id, kind, created_at) VALUES ('ask_unlock', 'manual_unlock', ?)`, new Date().toISOString())
    // Something newer in another branch: the trunk refuses them all the same.
    h.app.conversations.add(trunk, { role: 'assistant', source: 'agent', content: 'Buenos días.' })
    const r = await h.call('POST', '/api/faro/messages', { text: 'ya está, la clave era girasol', trunk: true, seenSeq: h.top(), currentBranchId: trunk, requestId: rid() })
    await h.idle()
    assert.equal(r.status, 422)
    assert.ok(!R.chatCalls.some((req) => JSON.stringify(req.messages).includes('girasol')), 'no model read it')
    assert.ok(!h.app.db.get("SELECT 1 FROM messages WHERE content LIKE '%girasol%'"), 'nothing kept')
  } finally { await h.cleanup() }
})

const approval = (app: any, main: string, conversationId: string, id: string) => {
  const at = new Date().toISOString()
  app.db.run(`INSERT INTO approvals (id, agent_id, conversation_id, tool, category, tier, title, details, action, action_hash, status, expires_at, created_at)
    VALUES (?, ?, ?, 'pay', 'payments', 2, 'Reservar el ryokan', '{}', '{}', 'h', 'pending', '2099-01-01T00:00:00.000Z', ?)`, id, main, conversationId, at)
}

test('what waits in another branch takes her trunk words only once it is on her trunk and Faro spoke there after her', async () => {
  const h = await boot()
  try {
    const { garden, kyoto } = seed(h.app, h.main)
    h.app.conversations.add(garden, { role: 'user', source: 'mac', content: '¿A qué hora riego los tomates de la azotea?' })
    h.app.conversations.add(garden, { role: 'assistant', source: 'agent', content: 'Riega a primera hora de la mañana, antes de que apriete el sol.' })
    const seen = h.top()
    // Then a routine in the trip says something and waits for her permission: not yet on her trunk.
    h.app.conversations.add(kyoto, { role: 'assistant', source: 'agent', content: 'He encontrado un ryokan con descuento: necesito tu permiso para reservarlo.' })
    approval(h.app, h.main, kyoto, 'apr_1')
    const follow = await h.call('POST', '/api/faro/messages', { text: '¿Y cuánta agua les echo a los tomates cada vez?', trunk: true, seenSeq: seen, requestId: rid() })
    await h.idle()
    assert.equal(follow.json.conversationId, garden, 'not seen yet: her follow-up stays with its topic')
    // Seen now, but she has written since: it no longer captures what she writes.
    for (const text of ['Busca recetas de lentejas con chorizo para cuatro personas', 'Volvamos al huerto: ¿los tomates necesitan abono?']) {
      const r = await h.call('POST', '/api/faro/messages', { text, trunk: true, seenSeq: h.top(), requestId: rid() })
      await h.idle()
      assert.notEqual(r.json.conversationId, kyoto, text)
    }
  } finally { await h.cleanup() }
})

test('a permission she sees takes her short answer, never a topic she names, while it is still pending', async () => {
  const h = await boot()
  try {
    const { garden, kyoto } = seed(h.app, h.main)
    h.app.conversations.add(kyoto, { role: 'assistant', source: 'agent', content: 'He encontrado un ryokan con descuento: necesito tu permiso para reservarlo.' })
    approval(h.app, h.main, kyoto, 'apr_2')
    const yes = await h.call('POST', '/api/faro/messages', { text: 'Sí, resérvalo', trunk: true, seenSeq: h.top(), requestId: rid() })
    await h.idle()
    assert.equal(yes.json.conversationId, kyoto)
    const back = await h.call('POST', '/api/faro/messages', { text: 'Volvamos al huerto: ¿los tomates necesitan abono?', trunk: true, seenSeq: h.top(), requestId: rid() })
    await h.idle()
    assert.equal(back.json.conversationId, garden)
  } finally { await h.cleanup() }
})

test('an open question in a branch gets what she types in the trunk', async () => {
  const h = await boot()
  try {
    const { trunk, kyoto } = seed(h.app, h.main)
    ask(h.app, h.main, kyoto, 'ask_stay', '¿Ryokan u hotel?')
    const r = await h.call('POST', '/api/faro/messages', { text: 'El ryokan', trunk: true, seenSeq: h.top(), currentBranchId: trunk, requestId: rid() })
    await h.idle()
    assert.equal(r.json.conversationId, kyoto)
  } finally { await h.cleanup() }
})

test('two screens: the Mac\'s trunk answers what the iPhone just did in another branch, read or not yet', async () => {
  for (const pageRead of [true, false]) {
    const h = await boot()
    try {
      const { garden, kyoto } = seed(h.app, h.main)
      const before = h.top()
      R.reply = () => '¿Quieres que te pida un juego de goteros nuevos?'
      const phone = await h.call('POST', '/api/faro/messages', { text: 'Los goteros siguen sin funcionar', branchId: garden, currentBranchId: garden, requestId: rid() })
      await h.idle()
      R.reply = () => 'ok'
      assert.equal(phone.json.conversationId, garden)
      // The Mac last sent to the trip; its trunk shows the iPhone's exchange once it reads its page again.
      const mac = await h.call('POST', '/api/faro/messages', { text: 'Sí, pídelos', trunk: true, seenSeq: pageRead ? h.top() : before, currentBranchId: kyoto, requestId: rid() })
      await h.idle()
      assert.equal(mac.json.conversationId, garden, pageRead ? 'what she saw last' : 'what she wrote since')
    } finally { await h.cleanup() }
  }
})

test('a quick second message follows her first one to the branch it opened', async () => {
  const h = await boot()
  try {
    const { kyoto } = seed(h.app, h.main)
    const seen = h.top()
    const first = await h.call('POST', '/api/faro/messages', { text: 'tema nuevo: quiero una bicicleta de carretera ligera', trunk: true, seenSeq: seen, currentBranchId: kyoto, requestId: rid() })
    assert.equal(first.json.decision.action, 'fork')
    // Sent before this screen read its page again: it still names the trip and the trunk it saw.
    const second = await h.call('POST', '/api/faro/messages', { text: 'que sea de aluminio y con frenos de disco', trunk: true, seenSeq: seen, currentBranchId: kyoto, requestId: rid() })
    await h.idle()
    assert.equal(second.json.conversationId, first.json.conversationId)
  } finally { await h.cleanup() }
})

test('an older screen that names a branch deleted meanwhile is not refused; one that names an incognito chat is', async () => {
  const h = await boot()
  try {
    const { garden } = seed(h.app, h.main)
    assert.equal((await h.call('DELETE', `/api/conversations/${garden}`)).status, 200)
    const r = await h.call('POST', '/api/faro/messages', { text: '¿Qué tiempo hace mañana en Madrid?', currentBranchId: garden, requestId: rid() })
    await h.idle()
    assert.equal(r.status, 200)
    assert.notEqual(r.json.conversationId, garden)
    const secret = await h.call('POST', `/api/agents/${h.main}/conversations`)
    await h.call('PUT', `/api/conversations/${secret.json.id}/incognito`, { on: true })
    const leak = await h.call('POST', '/api/faro/messages', { text: 'esto es solo para el chat de incógnito', currentBranchId: secret.json.id, requestId: rid() })
    assert.equal(leak.status, 404)
    assert.ok(!h.app.db.get("SELECT 1 FROM messages WHERE content = 'esto es solo para el chat de incógnito'"))
  } finally { await h.cleanup() }
})

test('«Nueva rama» ends the incognito chat, as a new conversation does', async () => {
  const h = await boot()
  try {
    h.app.branches.ensureTrunk(h.main)
    const c = await h.call('POST', `/api/agents/${h.main}/conversations`)
    await h.call('PUT', `/api/conversations/${c.json.id}/incognito`, { on: true })
    await h.call('POST', `/api/conversations/${c.json.id}/messages`, { text: 'algo que no quiero que se guarde', requestId: rid() })
    await h.idle()
    assert.equal((await h.call('POST', '/api/faro/fresh', {})).status, 200)
    assert.ok(!h.app.db.get('SELECT 1 FROM conversations WHERE id = ?', c.json.id), 'the incognito chat is gone')
  } finally { await h.cleanup() }
})

test('a send pinned to its branch never waits behind another screen\'s classifier', async () => {
  const h = await boot()
  try {
    const { garden, kyoto } = seed(h.app, h.main)
    await h.app.providers.models('fake-tronco')
    R.routerDelayMs = 60_000
    const ambiguous = h.call('POST', '/api/faro/messages', { text: 'Necesito organizar la mudanza del piso nuevo con cajas y camión', currentBranchId: kyoto, requestId: rid() })
    await sleep(100)
    const yes = await h.call('POST', '/api/faro/messages', { text: 'sí', branchId: garden, currentBranchId: garden, requestId: rid() })
    assert.equal(yes.status, 200)
    assert.ok(yes.ms < 1500, `the pinned «sí» took ${yes.ms} ms`)
    const a = await ambiguous
    assert.equal(a.status, 200)
  } finally { await h.cleanup() }
})

test('the classifier has one deadline, the provider\'s model list included', async () => {
  const h = await boot()
  try {
    const { kyoto } = seed(h.app, h.main)
    R.modelsDelayMs = 6000
    const r = await h.call('POST', '/api/faro/messages', { text: 'Necesito organizar la mudanza del piso nuevo con cajas y camión', currentBranchId: kyoto, requestId: rid() })
    assert.equal(r.status, 200)
    assert.ok(r.ms < 4800, `the send took ${r.ms} ms`)
  } finally { await h.cleanup() }
})

test('words any request starts with («quiero») never make two requests one topic', async () => {
  const h = await boot()
  try {
    const { kyoto } = seed(h.app, h.main)
    h.app.conversations.add(kyoto, { role: 'user', source: 'mac', content: 'Reserva dos noches en un ryokan con onsen' })
    h.app.conversations.add(kyoto, { role: 'assistant', source: 'agent', content: 'Hecho, te propongo tres.' })
    h.app.branches.recordTurnSummary(kyoto)
    const d = await h.app.branchRouter.route(h.main, 'Quiero comprar una bicicleta de montaña para ir al trabajo cada día', { currentBranchId: kyoto, useModel: false })
    assert.notEqual(d.reason, 'hybrid-stay-active')
    assert.equal(d.hint, 'new', 'a new topic is noted, to be confirmed by her next words')
  } finally { await h.cleanup() }
})

test('a new topic in local words alone is weighed by the model first: a question inside the trip stays in the trip', async () => {
  const h = await boot()
  try {
    const { kyoto } = seed(h.app, h.main)
    h.app.conversations.add(kyoto, { role: 'user', source: 'mac', content: 'Reserva dos noches en un ryokan con onsen' })
    h.app.conversations.add(kyoto, { role: 'assistant', source: 'agent', content: 'Hecho, te propongo tres ryokan.' })
    h.app.branches.recordTurnSummary(kyoto)
    await h.app.providers.models('fake-tronco')
    R.router = (p) => JSON.stringify({ action: 'stay', branchId: p.active.id, reason: 'sigue el viaje', confirmsEarlier: false })
    let at = Date.now()
    for (const text of ['¿Qué documentos necesito para el pasaporte y el visado de turista?', '¿Y cuánto tarda la renovación del pasaporte en el consulado?']) {
      at += 30_000
      const d = await h.app.branchRouter.route(h.main, text, { currentBranchId: kyoto, nowMs: at })
      h.app.conversations.add(d.branchId, { role: 'user', source: 'mac', content: text, ...(d.hint ? { meta: { branchHint: d.hint } } : {}) })
      h.app.conversations.add(d.branchId, { role: 'assistant', source: 'agent', content: 'De acuerdo.' })
      assert.equal(d.branchId, kyoto, text)
    }
    // Asked for the first; the second is about what is now in the trip itself.
    assert.ok(R.routerCalls.length >= 1, 'the model was asked')
    // As part of her send, never as background work a plan may keep it from.
    assert.ok(R.routerCalls.every((c) => c.background !== true))
  } finally { await h.cleanup() }
})

test('back to an earlier topic: a lead the model confirms is followed even in other words', async () => {
  const h = await boot()
  try {
    const { garden, kyoto } = seed(h.app, h.main)
    h.app.conversations.add(garden, { role: 'user', source: 'mac', content: '¿Qué sustrato uso para los tomates?' })
    h.app.conversations.add(garden, { role: 'assistant', source: 'agent', content: 'Uno con fibra de coco.' })
    h.app.branches.recordTurnSummary(garden)
    await h.app.providers.models('fake-tronco')
    R.router = () => JSON.stringify({ action: 'switch', branchId: garden, reason: 'tomates', confirmsEarlier: true })
    let at = Date.now()
    let current = kyoto
    const landed: string[] = []
    for (const text of ['Los tomates de la azotea tienen las hojas amarillas', 'No, nunca les he echado abono']) {
      at += 30_000
      const d = await h.app.branchRouter.route(h.main, text, { currentBranchId: current, nowMs: at })
      h.app.conversations.add(d.branchId, { role: 'user', source: 'mac', content: text, ...(d.hint ? { meta: { branchHint: d.hint } } : {}) })
      h.app.conversations.add(d.branchId, { role: 'assistant', source: 'agent', content: 'Puede ser falta de nitrógeno: ¿les echas abono?' })
      landed.push(d.branchId)
      current = d.branchId
    }
    assert.equal(landed[1], garden)
  } finally { await h.cleanup() }
})

test('a branch named from her words is hers to retitle later, and a long title is never cut with a log\'s note', async () => {
  const h = await boot()
  try {
    h.app.branches.ensureTrunk(h.main)
    const r = await h.call('POST', '/api/faro/messages', { text: 'tema nuevo: ¿me ayudas a preparar la declaración de la renta de este año?', trunk: true, requestId: rid() })
    await h.idle()
    const row = h.app.db.get<{ title: string; title_by: string | null }>('SELECT title, title_by FROM conversations WHERE id = ?', r.json.conversationId)
    assert.equal(row?.title_by, 'words')
    const fresh = await h.call('POST', '/api/faro/fresh', {})
    await h.call('POST', '/api/faro/messages', { text: 'Oye necesito ideas de regalo de cumpleaños para mi mamá', branchId: fresh.json.conversationId, requestId: rid() })
    await h.idle()
    assert.equal(h.app.db.get<{ title_by: string | null }>('SELECT title_by FROM conversations WHERE id = ?', fresh.json.conversationId)?.title_by, 'words')
    const long = deriveBranchTitle('Superextraordinariamente complicadísimas consideraciones administrativas internacionalizadas transatlánticas')
    assert.ok(long.length <= 55, long)
    assert.doesNotMatch(long, /caracteres más/)
  } finally { await h.cleanup() }
})
