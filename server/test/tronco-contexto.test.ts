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
  reply: (_req: any): string | Promise<string> => 'ok',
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
    yield { type: 'done', finishReason: 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: await R.reply(req) } }
  },
  async models() {
    if (R.modelsDelayMs) await sleep(R.modelsDelayMs)
    return [{ id: 'm', tools: true, vision: false }]
  },
} as any)

const ADMIN = 'a'.repeat(32)
let n = 0
const rid = () => `req-${Date.now()}-${++n}`

async function boot(dir = mkdtempSync(join(tmpdir(), 'faro-tronco-'))) {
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
  const cleanup = async (keep = false) => {
    await idle().catch(() => undefined)
    await new Promise<void>((r) => server.close(() => r()))
    try { await app.stop() } catch {}
    if (!keep) rmSync(dir, { recursive: true, force: true })
    Object.assign(R, { router: () => '{"action":"stay"}', routerDelayMs: 0, modelsDelayMs: 0, reply: () => 'ok' })
    R.routerCalls.length = 0
    R.chatCalls.length = 0
  }
  return { app, dir, main: main.id, call, idle, top, cleanup }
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

test('a trunk correction belongs only to the uniquely named personal task; its queued note and receipt survive restart and completion', async () => {
  let h = await boot()
  try {
    const trunk = h.app.branches.ensureTrunk(h.main)
    const task = h.app.tasks.create({ agentId: h.main, originConversationId: trunk, title: 'Informe de inventario', instructions: 'Revisa las cantidades', schedule: { type: 'once', at: new Date(Date.now() + 86_400_000).toISOString() }, cap: ['tasks'] })
    const body = { text: 'Añade un desglose por sede al informe de inventario.', requestId: rid(), trunk: true, useModel: false }
    const replies = await Promise.all([h.call('POST', '/api/faro/messages', body), h.call('POST', '/api/faro/messages', body)])
    assert.ok(replies.every(r => r.status === 200 && r.json.task?.id === task.id && r.json.conversationId === task.conversationId))
    assert.equal(replies[0]!.json.messageId, replies[1]!.json.messageId)
    assert.equal(R.chatCalls.length, 0, 'a clarification is not a second job or an early execution')
    assert.equal(h.app.tasks.get(task.id).lastRunAt, null)
    assert.equal(h.app.conversations.messages(trunk).length, 0)
    const withdrawn = { ...body, text: 'Quita el resumen al informe de inventario.', requestId: rid() }
    const staged = await h.call('POST', '/api/faro/messages', withdrawn)
    assert.equal(staged.json.task.id, task.id)
    assert.equal((await h.call('DELETE', `/api/conversations/${task.conversationId}/queue/${staged.json.messageId}`)).json.removed, true)
    const dir = h.dir
    await h.cleanup(true)
    h = await boot(dir)
    const late = await h.call('POST', '/api/faro/messages', withdrawn)
    assert.ok(late.json.duplicate && !late.json.queued)
    assert.equal(late.json.messageId, staged.json.messageId)
    await h.app.runtime.runTask(h.app.tasks.get(task.id))
    assert.equal(h.app.tasks.get(task.id).enabled, false)
    assert.ok(R.chatCalls.some(req => JSON.stringify(req.messages).includes(body.text)))
    assert.ok(R.chatCalls.every(req => !JSON.stringify(req.messages).includes(withdrawn.text)))
    const after = await h.call('POST', '/api/faro/messages', body)
    assert.equal(after.json.duplicate, true)
    assert.equal(after.json.task.id, task.id)
    assert.equal(after.json.messageId, replies[0]!.json.messageId)
    const notes = h.app.conversations.messages(task.conversationId!).filter(m => m.source === 'task-followup')
    assert.equal(notes.length, 1)
    assert.equal(notes[0]!.meta?.queued, undefined)
    assert.deepEqual(h.app.tasks.get(task.id).cap, ['tasks'])
    assert.equal(h.app.conversations.messages(trunk).length, 0)
    const reference = await h.call('GET', `/api/tasks/${task.id}`)
    assert.equal(reference.json.conversationId, after.json.task.conversationId)
    const opened = await h.call('GET', `/api/conversations/${reference.json.conversationId}`)
    assert.equal(opened.json.kind, 'task')
  } finally { await h.cleanup() }
})

test('new topics, attachments, uncertain titles, private data and approvals cannot be routed as task corrections', async () => {
  const h = await boot()
  try {
    const trunk = h.app.branches.ensureTrunk(h.main)
    const create = (title: string) => h.app.tasks.create({ agentId: h.main, originConversationId: trunk, title, instructions: 'Ejemplo', schedule: { type: 'interval', minutes: 30 } })
    const t = create('Inventario del taller')
    const send = (text: string, more = {}) => h.call('POST', '/api/faro/messages', { text, requestId: rid(), trunk: true, useModel: false, ...more })
    for (const [text, more] of [
      ['Hola, ¿qué tal?', {}], ['Quiero crear otro inventario del taller', {}],
      ['Añade una nota al inventario del taller y aprueba el permiso', {}],
      ['Añade una nota al inventario del taller', { files: [{ name: 'test.txt', data: Buffer.from('dato').toString('base64') }] }],
      ['Añade una nota al inventario del taller', { branchId: trunk }],
    ] as const) assert.notEqual((await send(text, more)).json?.conversationId, t.conversationId)
    await h.idle()
    const credential = await send('la contraseña es sinteticatest123!')
    assert.equal(credential.json?.task, undefined)
    const other = create(t.title)
    assert.equal((await send('Añade la columna de medidas al inventario del taller')).json?.task, undefined)
    await h.idle()
    assert.equal((await send(`Incluye una columna de medidas en la tarea ${t.id}`)).json?.task, undefined, 'an exact id does not lift the scope of the trunk')
    await h.idle()
    const clean = h.app.branches.forkBranch(h.main, { title: 'Medidas del taller' }).id
    h.app.conversations.add(clean, { role: 'user', source: 'mac', content: 'Voy a ajustar las cantidades.' })
    const pointed = await send(`Incluye una columna de medidas en la tarea ${t.id}`)
    assert.equal(pointed.json.task.id, t.id)
    const card = h.app.approvals.ask({ agentId: h.main, conversationId: t.conversationId!, action: { tool: 'browser_verification', tier: 1, category: 'browser', title: 'Synthetic verification', details: {} }, tainted: false })
    for (const text of ['Sí, adelante', `Actualiza la tarea ${t.id} con esta nota`]) {
      assert.equal((await send(text)).json?.task, undefined)
      await h.idle()
      assert.equal(h.app.approvals.get(card.approval.id).status, 'pending')
    }
    assert.equal(h.app.conversations.messages(other.conversationId!).length, 0)
    assert.equal(h.app.conversations.messages(t.conversationId!).filter(m => m.source === 'task-followup').length, 1)
  } finally { await h.cleanup() }
})

test('one immediate assignment releases the trunk, files the real answer in the matching branch and survives duplicate delivery and restart', async () => {
  let h = await boot()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  try {
    const trunk = h.app.branches.ensureTrunk(h.main)
    const filed = h.app.branches.forkBranch(h.main, { title: 'Inventario del taller' }).id
    h.app.branches.setActiveBranch(trunk)
    const input = { text: 'Prepara en segundo plano un inventario del taller.', trunk: true, requestId: rid(), useModel: false }
    let began!: () => void
    const started = new Promise<void>(resolve => { began = resolve })
    let calls = 0
    const output = 'El inventario contiene tres estanterías y dos cajas.'
    R.reply = async req => {
      if (JSON.stringify(req.messages.at(-1)).includes('[Encargo en segundo plano')) { calls++; began(); await held; return output }
      return 'Estamos hablando del mapa.'
    }
    const [a, b] = await Promise.all([h.call('POST', '/api/faro/messages', input), h.call('POST', '/api/faro/messages', input)])
    assert.equal(a.status, 200)
    assert.equal(a.json.decision?.reason, 'task-assignment')
    assert.equal(a.json.task.id, b.json.task.id)
    assert.equal(a.json.messageId, b.json.messageId)
    await Promise.race([started, sleep(4000).then(() => { throw new Error('background job never started') })])
    const room = a.json.task.conversationId
    const stale = h.app.tasks.get(a.json.task.id)
    assert.notEqual(room, trunk)
    const follow = await h.call('POST', '/api/faro/messages', { text: 'Describe el mapa de las colinas.', trunk: true, requestId: rid(), useModel: false })
    assert.notEqual(follow.json.conversationId, room)
    for (let i = 0; i < 250 && !h.app.conversations.messages(follow.json.conversationId).some(m => m.role === 'assistant'); i++) await sleep(10)
    assert.ok(h.app.conversations.messages(follow.json.conversationId).some(m => m.content === 'Estamos hablando del mapa.'))
    assert.equal(h.app.runtime.routineIn(room), a.json.task.id)
    assert.equal(h.app.tasks.get(a.json.task.id).resultBranchId, null)
    release()
    await h.idle()
    await h.app.runtime.runTask(stale)
    assert.equal(calls, 1)
    const task = h.app.tasks.get(a.json.task.id)
    assert.equal(task.assignmentState, 'filed')
    assert.equal(task.resultBranchId, filed)
    assert.equal(task.conversationId, room)
    assert.equal(h.app.branches.activeBranchId(h.main), follow.json.conversationId)
    assert.equal(h.app.db.get('SELECT COUNT(*) AS n FROM messages WHERE content=?', output)?.n, 1)
    const focused = (await h.call('GET', '/api/faro/stream?branch=' + filed)).json.messages
    assert.ok(focused.some((m: any) => m.content === output && m.source === 'task-result' && m.branchId === filed && !m.toolCalls))
    const shown = (await h.call('GET', '/api/conversations/' + filed + '/messages?limit=1')).json
    assert.equal(shown[0].content, output)
    assert.equal(shown[0].conversationId, filed)
    assert.deepEqual((await h.call('GET', '/api/conversations/' + filed + '/messages?after=' + shown[0].seq)).json, [])
    assert.ok(!(await h.call('GET', '/api/faro/stream')).json.messages.some((m: any) => m.content === output || m.content === input.text))
    const dir = h.dir
    await h.cleanup(true)
    h = await boot(dir)
    const replay = (await h.call('POST', '/api/faro/messages', input)).json
    assert.equal(replay.duplicate, true)
    assert.equal(replay.decision.reason, 'task-assignment')
    assert.deepEqual(replay.task, a.json.task)
    assert.equal(replay.messageId, a.json.messageId)
    assert.equal(R.chatCalls.length, 0)
    assert.equal(h.app.tasks.get(a.json.task.id).resultBranchId, filed)
    // Private ancestry changed after filing: both the screen and the model lose access immediately.
    h.app.db.run('UPDATE conversations SET bank=2 WHERE id=?', room)
    assert.equal(h.app.branches.filedResults(filed, h.main, 10).length, 0)
    assert.ok(!(await h.call('GET', '/api/faro/stream?branch=' + filed)).json.messages.some((m: any) => m.content === output))
    // Deleting the canonical room and then waking a phone with an unacknowledged send cannot repeat the work.
    assert.equal((await h.call('DELETE', '/api/conversations/' + room)).status, 200)
    assert.equal(h.app.tasks.find(task.id), undefined)
    await h.cleanup(true)
    h = await boot(dir)
    const erased = await h.call('POST', '/api/faro/messages', input)
    assert.equal(erased.status, 410)
    assert.equal(R.chatCalls.length, 0)
    assert.equal(h.app.tasks.list(h.main).length, 0)

  } finally { release(); await h.cleanup() }
})

test('only an explicit immediate instruction creates a task; a pending approval keeps its original authority and cannot file a result', async () => {
  const h = await boot()
  try {
    const { assignmentTitle } = await import('../src/services/task-followup.ts')
    for (const text of ['Hola', '¿Qué es una tarea en segundo plano?', 'No prepares esa lista en segundo plano', 'Prepara mañana un inventario en segundo plano', 'Haz eso en segundo plano', 'Paga la factura en segundo plano', 'Revisa el inventario en segundo plano y aprueba el permiso']) assert.equal(assignmentTitle(text), undefined, text)
    assert.equal(assignmentTitle('Research the workshop inventory in the background.'), 'Workshop inventory')
    const trunk = h.app.branches.ensureTrunk(h.main)
    const task = h.app.tasks.create({ agentId: h.main, originConversationId: trunk, assignment: true, title: 'Catálogo de pruebas', instructions: 'Revisa el catálogo', schedule: { type: 'once', at: new Date().toISOString() } })
    const room = task.conversationId!
    const held = h.app.approvals.ask({ agentId: h.main, conversationId: room, action: { tool: 'browser_verification', tier: 1, category: 'browser', title: 'Synthetic verification', details: {} }, tainted: false })
    await h.app.runtime.runTask(task)
    assert.equal(h.app.tasks.get(task.id).assignmentState, 'waiting')
    assert.ok(h.app.tasks.live().some(t => t.id === task.id))
    assert.equal(h.app.tasks.get(task.id).resultBranchId, null)
    assert.equal(h.app.approvals.get(held.approval.id).status, 'pending')
    // Clean background result after that specific wait ends. Historical results never move task actions into the branch.
    h.app.approvals.expire(held.approval.id, 'stop')
    const response = 'He revisado doce fichas del catálogo.'
    h.app.conversations.add(room, { role: 'assistant', source: 'agent', content: response })
    h.app.branches.fileAssignment(task.id, response)
    h.app.branches.fileAssignment(task.id, response)
    const filed = h.app.tasks.get(task.id).resultBranchId!
    assert.ok(filed && filed !== trunk)
    assert.equal(h.app.branches.activeBranchId(h.main), trunk)
    assert.equal(h.app.branches.filedResults(filed, h.main, 10).length, 1)
    assert.equal(h.app.approvals.get(held.approval.id).conversationId, room)
    assert.equal(h.app.db.get('SELECT COUNT(*) AS n FROM approvals WHERE conversation_id=?', filed)?.n, 0)
    assert.throws(() => h.app.tasks.update(task.id, { enabled: true }), /una sola vez/)
  } finally { await h.cleanup() }
})

test('standalone bilingual research orders with a deliverable release the trunk, while contextual, quick, delayed and ambiguous requests keep the regular route', async () => {
  const h = await boot()
  try {
    const { assignmentTitle } = await import('../src/services/task-followup.ts')
    const send = (text: string) => h.call('POST', '/api/faro/messages', { text, trunk: true, requestId: rid(), useModel: false })
    for (const text of [
      'Investiga los horarios del museo del Prado y prepara una comparativa.',
      'Compare these two cameras, Ricoh GR and Fuji X100, and write a comparison.',
      'Redacta un informe sobre los humedales de Doñana.',
      'Write a guide for Alpine trail navigation.'
    ]) {
      const result = await send(text)
      assert.equal(result.json.decision?.reason, 'task-assignment', text)
      await h.idle()
    }
    for (const text of [
      '¿Qué horario tiene el Prado?', 'Compara los horarios.', 'Investiga eso y prepara una comparativa.',
      'Compare these two cameras and write a report.', 'Study the archive and tell me what you think.',
      'Prepara en segundo plano la tabla que te pedí.', 'Revisa en segundo plano el artículo anterior.',
      'Create a task to compare the two designs we just discussed.', 'Prepara un informe sobre lo que hablamos.', 'Prepara un informe sobre mis documentos adjuntos.',
      'Crea una tarea para revisar el inventario el próximo viernes.', 'Create a task to review the workshop inventory next Monday.',
      'Abre una tarea para revisar el taller dentro de dos días.', 'Crea una tarea para recordarme las tintas a mediodía.',
      'Revisa el inventario en segundo plano el 14 de enero.', 'Prepare a report on the wetland survey at 9:30.',
      'Create a task to scan the workshop inventory at half past seven.', 'Prepare the workshop inventory in the background on the 14th.',
      'Revisa los inventarios en segundo plano cuando vuelva Julia.', 'Create a task to compare plants on 2027-02-13.',
    ]) assert.equal(assignmentTitle(text), undefined, text)
    const room = h.app.branches.forkBranch(h.main, { title: 'Cosecha de aguacates del valle' }).id
    h.app.conversations.add(room, { role: 'user', source: 'mac', content: 'Tengo estas cifras de la cosecha de aguacates del valle.' })
    const continuation = await send('Analiza la cosecha de aguacates del valle y prepara una tabla.')
    assert.equal(continuation.json.task, undefined)
    assert.equal(continuation.json.conversationId, room)
  } finally { await h.cleanup() }
})

test('a scoped task archive goes to the current wire only and a restricted trunk cannot move its correction into an ordinary task', async () => {
  const h = await boot()
  try {
    const trunk = h.app.branches.ensureTrunk(h.main)
    const t = h.app.tasks.create({ agentId: h.main, originConversationId: trunk, assignment: true, title: 'Catálogo local', instructions: 'Ejemplo', schedule: { type: 'once', at: new Date().toISOString() } })
    const room = t.conversationId!
    const result = 'Los especímenes de muestra se guardan en la sala Violeta.'
    R.reply = () => result
    await h.app.runtime.runTask(t)
    const branch = h.app.tasks.get(t.id).resultBranchId!
    assert.ok(branch)
    R.reply = () => 'Respuesta breve.'
    const ask = async (text: string) => {
      R.chatCalls.length = 0
      await h.call('POST', '/api/faro/messages', { text, branchId: branch, requestId: rid(), useModel: false })
      await h.idle()
      return R.chatCalls.some(q => JSON.stringify(q.messages).includes(result))
    }
    assert.equal(await ask('Describe la colección.'), true)
    assert.equal(h.app.db.get('SELECT COUNT(*) AS n FROM messages WHERE conversation_id=? AND instr(context,?)>0', branch, result)?.n, 0, h.app.db.get('SELECT substr(context,max(1,instr(context,?)-150),300) AS area FROM messages WHERE conversation_id=? AND instr(context,?)>0', result, branch, result)?.area)
    h.app.db.run('UPDATE conversations SET bank=2, tainted=1 WHERE id=?', room)
    assert.equal(await ask('Continúa con un resumen.'), false)
    const other = h.app.tasks.create({ agentId: h.main, originConversationId: trunk, title: 'Tintas para arcilla', instructions: 'Inventario', schedule: { type: 'interval', minutes: 15 } })
    h.app.conversations.add(branch, { role: 'assistant', source: 'agent', content: '¿Qué anotación deseas añadir?' })
    h.app.db.run('UPDATE conversations SET bank=2, tainted=1 WHERE id=?', branch)
    const restricted = await h.call('POST', '/api/faro/messages', { text: 'Incluye tintas para arcilla en el lote Violeta.', trunk: true, requestId: rid(), useModel: false })
    assert.equal(restricted.json.task, undefined)
    assert.equal(h.app.conversations.messages(other.conversationId!).length, 0)
  } finally { await h.cleanup() }
})

test('an ambiguous adjustment stays a draft across restart; choosing one offered public task adds exactly one note with its own permissions', async () => {
  let h = await boot()
  try {
    const trunk = h.app.branches.ensureTrunk(h.main)
    const create = (day: number) => h.app.tasks.create({ agentId: h.main, originConversationId: trunk, title: 'Inventario del taller', instructions: 'Cuenta las piezas',
      cap: ['tasks'], schedule: { type: 'once', at: new Date(Date.now() + day*86_400_000).toISOString() } })
    const first = create(1), second = create(2)
    const request = { trunk: true, text: 'Añade un recuento de tubos al inventario del taller.', useModel: false, requestId: rid() }
    const send = (fields = {}) => h.call('POST','/api/faro/messages',{ ...request, ...fields })
    const offered = await send()
    assert.equal(offered.status, 200)
    assert.equal(offered.json.taskChoice.requestId, request.requestId)
    assert.deepEqual(offered.json.taskChoice.options.map((o: any) => o.id).sort(), [first.id,second.id].sort())
    assert.ok(offered.json.taskChoice.options.every((o: any) => Object.keys(o).sort().join(',') === 'createdAt,id,nextRunAt,title'))
    assert.equal(offered.json.messageId, undefined)
    assert.equal(h.app.db.get('SELECT COUNT(*) AS n FROM messages WHERE content=?', request.text)?.n, 0)
    const privateForm = h.app.db.get('SELECT * FROM task_followup_choices')!
    assert.ok(!JSON.stringify(privateForm).includes(request.text))
    assert.ok(!JSON.stringify(privateForm).includes(first.title))
    const dir = h.dir
    await h.cleanup(true)
    h = await boot(dir)
    assert.deepEqual((await send()).json.taskChoice, offered.json.taskChoice)
    for (const extra of [{ taskChoiceId: 'tsk_unknown' }, { taskChoiceId: first.id, text: 'Otro borrador.' },
      { taskChoiceId: first.id, requestId: rid() }, { taskChoiceId: first.id, text: 'Apruebo el permiso.' },
      { taskChoiceId: first.id, files: [{ name: 'sample.txt', data: Buffer.from('test').toString('base64') }] }])
      assert.equal((await send(extra)).status, 409)
    assert.equal(R.chatCalls.length, 0)
    const confirm = (fields = {}) => h.call('POST', '/api/faro/task-choice', { ...request, taskChoiceId: second.id, ...fields })
    for (const fields of [{ taskChoiceId: null }, { taskChoiceId: '' }, { trunk: false }, { requestId: null }, { text: '' }]) {
      assert.equal((await confirm(fields)).status,409)
    }
    const [a,b] = await Promise.all([confirm(),send({ taskChoiceId: second.id })])
    for (const response of [a,b]) {
      assert.equal(response.status, 200)
      assert.equal(response.json.task.id, second.id)
      assert.equal(response.json.decision.reason, 'task-followup')
    }
    assert.equal(a.json.messageId, b.json.messageId)
    assert.equal(h.app.conversations.messages(first.conversationId!).length, 0)
    assert.equal(h.app.conversations.messages(trunk).length, 0)
    assert.equal(h.app.conversations.messages(second.conversationId!).length, 1)
    assert.deepEqual(h.app.tasks.get(second.id).cap, ['tasks'])
    assert.equal(h.app.approvals.list().length, 0)
    assert.equal(R.chatCalls.length, 0)
    await h.cleanup(true)
    h = await boot(dir)
    const recovered = await confirm()
    assert.equal(recovered.json.duplicate, true)
    assert.equal(recovered.json.messageId, a.json.messageId)
    for (const conflict of [{ taskChoiceId: first.id },{ text:'Incluye pintura negra en el inventario del taller.' }]) {
      const reused = await confirm(conflict)
      assert.equal(reused.status,409)
      assert.equal(reused.json.task,undefined)
    }
    for (const changed of [{ plain:true, text:'Otro contenido.' }, { fresh:true }, { branchId:trunk, text:'Otra instrucción.' }]) {
      assert.equal((await send(changed)).status,409)
    }
    assert.equal(h.app.conversations.messages(trunk).length,0)
    h.app.db.run('UPDATE conversations SET bank=2 WHERE id=?', second.conversationId)
    for (const response of [await confirm(), await send()]) {
      assert.equal(response.status,409)
      assert.ok(!JSON.stringify(response.json).includes(second.title))
    }
    h.app.db.run('UPDATE conversations SET bank=0 WHERE id=?', second.conversationId)
    h.app.conversations.delete(second.conversationId!)
    const gone = await confirm()
    assert.equal(gone.status,409)
    assert.equal(gone.json.task,undefined)
  } finally { await h.cleanup() }
})

test('a choice cannot disclose a restricted match or send an old draft to a finished, newly protected or newly waiting task', async () => {
  const h = await boot()
  try {
    const trunk = h.app.branches.ensureTrunk(h.main)
    const make = () => h.app.tasks.create({ agentId: h.main, originConversationId: trunk, title: 'Catálogo del taller', instructions: 'Ejemplo', schedule: { type: 'interval', minutes: 30 } })
    const [a,b] = [make(),make()]
    const request = { text:'Incluye una tabla de muestras en el catálogo del taller.', trunk:true, useModel:false }
    const send=(requestId: string, more={}) => h.call('POST','/api/faro/messages',{...request,requestId,...more})
    const key=rid()
    assert.equal((await send(key)).json.taskChoice.options.length,2)
    h.app.db.run('UPDATE conversations SET bank=2 WHERE id=?', b.conversationId)
    assert.equal((await send(key,{taskChoiceId:a.id})).status,409)
    assert.equal((await send(rid())).json.taskChoice,undefined)
    await h.idle()
    h.app.db.run('UPDATE conversations SET bank=0 WHERE id=?', b.conversationId)
    const waiting=rid()
    assert.equal((await send(waiting)).json.taskChoice.options.length,2)
    const approval=h.app.approvals.ask({agentId:h.main,conversationId:a.conversationId!,action:{tool:'browser_verification',tier:1,category:'browser',title:'Synthetic approval',details:{}},tainted:false})
    assert.equal((await send(waiting,{taskChoiceId:a.id})).status,409)
    assert.equal(h.app.approvals.get(approval.approval.id).status,'pending')
    h.app.approvals.expire(approval.approval.id,'stop')
    const ended=rid()
    assert.equal((await send(ended)).json.taskChoice.options.length,2)
    h.app.tasks.update(a.id,{enabled:false})
    assert.equal((await send(ended,{taskChoiceId:a.id})).status,409)
    const stillPending=await send(ended)
    assert.equal(stillPending.json.messageId,undefined)
    assert.deepEqual(stillPending.json.taskChoice.options.map((o:any)=>o.id),[b.id])
    const { pruneTaskChoices } = await import('../src/services/task-followup.ts')
    pruneTaskChoices(h.app.db,Date.now()+2*86_400_000)
    assert.equal(h.app.db.get('SELECT COUNT(*) AS n FROM task_followup_choices')?.n,0)
    assert.equal((await send(ended)).status,410)
    assert.equal((await send(ended,{taskChoiceId:b.id})).status,410)
    assert.equal(h.app.db.get("SELECT COUNT(*) AS n FROM messages WHERE source='task-followup'")?.n,0)
  } finally { await h.cleanup() }
})

test('task choices fail closed on a changed source, a private title, and more options than the screen can offer', async () => {
  const h = await boot()
  try {
    const trunk = h.app.branches.ensureTrunk(h.main)
    const title = 'Inventario de pigmentos'
    const create = (name = title) => h.app.tasks.create({ agentId: h.main, originConversationId: trunk, title: name,
      instructions: 'Cuenta los frascos', schedule: { type: 'interval', minutes: 180 } })
    const [first, second] = [create(), create()]
    const body = { text: 'Incluye el recuento por año en el inventario de pigmentos.', trunk: true, useModel: false, requestId: rid() }
    const send = (more = {}) => h.call('POST','/api/faro/messages',{...body, ...more})
    const confirm = (more = {}) => h.call('POST','/api/faro/task-choice',{...body,taskChoiceId:first.id,...more})
    assert.equal((await send()).json.taskChoice.options.length,2)
    h.app.db.run('UPDATE conversations SET tainted=1 WHERE id=?',trunk)
    assert.equal((await confirm()).status,409)
    h.app.db.run('UPDATE conversations SET tainted=0 WHERE id=?',trunk)
    h.app.db.run('UPDATE conversations SET incognito=1 WHERE id=?',second.conversationId)
    const privateReply = await confirm()
    assert.equal(privateReply.status,409)
    assert.equal(privateReply.json.taskChoice,undefined)
    h.app.db.run('UPDATE conversations SET incognito=0 WHERE id=?',second.conversationId)
    const contact = 'Inventario de pigmentos muestras@invalid.example'
    h.app.db.run('UPDATE tasks SET title=? WHERE id=?',contact,second.id)
    const contactReply = await send({ requestId:rid(), text:'Incluye inventario de pigmentos muestras@invalid.example con los colores.' })
    assert.equal(contactReply.json.taskChoice,undefined)
    await h.idle()
    h.app.db.run('UPDATE tasks SET title=? WHERE id=?',title,second.id)
    for (let i=0;i<7;i++) create()
    const overflow = await send({ requestId:rid() })
    assert.equal(overflow.status,409)
    assert.equal(overflow.json.code,'task_choice_ambiguous')
    assert.equal(overflow.json.task,undefined)
    assert.equal(overflow.json.taskChoice,undefined)
    assert.ok(!JSON.stringify(overflow.json).includes(first.id))
    const secretMatch = create()
    h.app.db.run('UPDATE conversations SET bank=2 WHERE id=?',secretMatch.conversationId)
    const mixed = await send({requestId:rid()})
    assert.equal(mixed.json.code,undefined)
    assert.equal(mixed.json.task,undefined)
    assert.equal(mixed.json.taskChoice,undefined)
    await h.idle()
    assert.equal((await confirm()).status,409)
    assert.equal(h.app.db.get("SELECT COUNT(*) AS n FROM messages WHERE source='task-followup'")?.n,0)
    const narrow = await send({ requestId:rid(), text:'Añade el lote nuevo a la tarea ' + first.id })
    assert.equal(narrow.json.task.id,first.id)
  } finally { await h.cleanup() }
})

test('an immediate job recovers after a process dies at acceptance; a synthetic effect received before its reply is never dispatched again', async () => {
  const { spawnSync } = await import('node:child_process')
  const { existsSync,readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const { agendaTick } = await import('../src/services/agenda.ts')
  for (const cut of ['accepted','effect'] as const) {
    const dir = mkdtempSync(join(tmpdir(),'faro-cut-assignment-'))
    const crash = spawnSync(process.execPath,[fileURLToPath(new URL('./fixtures/assignment-crash.mjs',import.meta.url)),dir,cut],
      {encoding:'utf8',env:{...process.env,FARO_SECRETS:'file'},timeout:20_000})
    if (crash.status !== (cut==='accepted'?71:72)) { rmSync(dir,{recursive:true,force:true}); assert.fail(crash.stderr+crash.stdout+String(crash.error??'')) }
    const h = await boot(dir)
    try {
      const t = h.app.tasks.list().find(t => t.assignmentState === 'pending')!
      const room = t.conversationId!
      const ledger=join(dir,'synthetic-effect.log')
      const receipts = () => existsSync(ledger) ? readFileSync(ledger,'utf8').trim().split('\n').length : 0
      assert.equal(receipts(),cut==='effect'?1:0)
      assert.equal(h.app.db.get("SELECT COUNT(*) AS n FROM run_queue WHERE conversation_id=?",room)?.n,cut==='effect'?1:0)
      h.app.recoverCut()
      const req={trunk:true,text:'Prepara en segundo plano un inventario de tarjetas.',requestId:'crash-acceptance',useModel:false}
      const retry=await h.call('POST','/api/faro/messages',req)
      assert.equal(retry.json.duplicate,true)
      assert.equal(retry.json.task.id,t.id)
      R.reply=()=> 'Una tarjeta de muestra.'
      agendaTick(h.app)
      agendaTick(h.app)
      await h.idle()
      const settled=h.app.tasks.get(t.id)
      const resultMessage=h.app.db.get('SELECT result_message_id AS id FROM tasks WHERE id=?',t.id)?.id
      assert.equal(settled.enabled,false)
      assert.equal(h.app.conversations.messages(room).filter(m=>m.source==='task-assignment').length,1)
      if(cut==='accepted') {
        assert.equal(settled.assignmentState,'filed')
        assert.equal(settled.lastResult,'Una tarjeta de muestra.')
        assert.equal(R.chatCalls.length,1)
        assert.ok(resultMessage)
      } else {
        assert.equal(settled.assignmentState,'ended')
        assert.match(settled.lastResult!,/interrump/i)
        assert.equal(resultMessage,null)
        assert.equal(R.chatCalls.length,0)
        assert.equal(receipts(),1)
        assert.ok(h.app.notifications.list().some(n => n.conversationId === room && n.body.includes('Revisa')))
        assert.equal((await h.call('POST','/api/faro/messages',req)).json.messageId,retry.json.messageId)
        assert.equal(h.app.approvals.list().length,0)
        assert.ok(h.app.conversations.messages(room).some(m=>m.source==='interrupted' && /puede que|a medias/.test(m.content)))
      }
    } finally { await h.cleanup() }
  }
})

test('correcting and then cancelling the second immediate job leaves the first job running and its own result intact', async () => {
  const h = await boot()
  const aStarted=Promise.withResolvers<void>(), bStarted=Promise.withResolvers<void>(), bCorrected=Promise.withResolvers<void>()
  const releaseA=Promise.withResolvers<void>(), releaseB=Promise.withResolvers<void>(), stopB=Promise.withResolvers<void>()
  const note='Añade la medida al catálogo de pinceles.'
  const wait = (p: Promise<void>) => Promise.race([p,sleep(4000).then(()=>{ throw new Error('task did not reach barrier') })])
  let aTurns=0, bTurns=0
  try {
    R.reply=async req => {
      const words=JSON.stringify(req.messages)
      if (words.includes('inventario de pigmentos')) {
        aTurns++
        aStarted.resolve()
        await releaseA.promise
        return 'Pigmentos contados.'
      }
      bTurns++
      if (words.includes(note)) {
        bCorrected.resolve()
        await Promise.race([stopB.promise,new Promise<void>(resolve=>req.signal.addEventListener('abort',()=>resolve(),{once:true}))])
      } else {
        bStarted.resolve()
        await releaseB.promise
      }
      return 'Resultado de pinceles que ya se canceló.'
    }
    const send=(text:string)=>h.call('POST','/api/faro/messages',{trunk:true,text,requestId:rid(),useModel:false})
    const a=(await send('Prepara en segundo plano un inventario de pigmentos.')).json.task
    await wait(aStarted.promise)
    const b=(await send('Prepara en segundo plano un catálogo de pinceles.')).json.task
    await wait(bStarted.promise)
    assert.notEqual(a.conversationId,b.conversationId)
    const adjustment=(await send(note)).json
    assert.equal(adjustment.task.id,b.id)
    releaseB.resolve()
    await wait(bCorrected.promise)
    assert.equal(h.app.runtime.routineIn(a.conversationId),a.id)
    assert.equal((await h.call('DELETE','/api/tasks/'+b.id)).json.ok,true)
    assert.equal(h.app.runtime.routineIn(a.conversationId),a.id)
    releaseA.resolve()
    await h.idle()
    assert.equal(aTurns,1)
    assert.equal(bTurns,2)
    assert.equal(h.app.tasks.get(a.id).assignmentState,'filed')
    assert.equal(h.app.tasks.get(a.id).lastResult,'Pigmentos contados.')
    assert.equal(h.app.tasks.find(b.id),undefined)
    assert.ok(!h.app.conversations.messages(a.conversationId).some(m=>m.content.includes(note)))
    assert.equal(h.app.db.get("SELECT COUNT(*) AS n FROM messages WHERE source='task-followup' AND content=?",note)?.n,1)
    assert.equal(h.app.db.get("SELECT COUNT(*) AS n FROM messages WHERE role='assistant' AND content=?", 'Resultado de pinceles que ya se canceló.')?.n,0)
    assert.equal(h.app.approvals.list().length,0)
  } finally {
    releaseA.resolve();releaseB.resolve();stopB.resolve()
    await h.cleanup()
  }
})

test('a short ES or EN format amendment in the trunk reaches the live assignment once, without its title or id', async () => {
  let h = await boot()
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const note = 'Añade también una tabla.'
  const english = 'Please also include an executive summary.'
  try {
    R.reply = async request => {
      const visible = JSON.stringify(request.messages)
      if (visible.includes(note) && visible.includes(english)) return 'Tabla y resumen preparados.'
      started.resolve()
      await finish.promise
      return 'Borrador inicial.'
    }
    const send = (text: string, key = rid()) => h.call('POST', '/api/faro/messages', { trunk: true, useModel: false, text, requestId: key })
    const trunk = h.app.branches.ensureTrunk(h.main)
    const task = (await send('Investiga los horarios del Museo del Prado y prepara una comparativa.')).json.task
    await started.promise
    const key = rid()
    const [first, retry] = await Promise.all([send(note, key), send(note, key)])
    assert.equal(first.json.task?.id, task.id)
    assert.equal(retry.json.messageId, first.json.messageId)
    assert.equal((await send(english)).json.task?.id, task.id)
    assert.equal((await send('Also add a chart.', key)).status, 409)
    const forged = await h.call('POST', '/api/faro/task-choice', { trunk: true, requestId: key, text: note, taskChoiceId: task.id })
    assert.equal(forged.status, 409)
    finish.resolve()
    await h.idle()
    assert.equal(h.app.tasks.get(task.id).lastResult, 'Tabla y resumen preparados.')
    assert.equal(h.app.conversations.messages(trunk).length, 0)
    assert.deepEqual(h.app.conversations.messages(task.conversationId).filter(m => m.source === 'task-followup').map(m => m.content), [note, english])
    const dir = h.dir
    await h.cleanup(true)
    h = await boot(dir)
    const late = await send(note, key)
    assert.equal(late.json.duplicate, true)
    assert.equal(late.json.messageId, first.json.messageId)
    assert.equal((await send('Also add a chart.')).json.task, undefined, 'closed work cannot be restarted by an implicit note')
    assert.equal(h.app.tasks.get(task.id).assignmentState, 'filed')
  } finally { finish.resolve(); await h.cleanup() }
})

test('two recently accepted jobs require the existing task chooser for a generic amendment', async t => {
  const h = await boot()
  try {
    t.mock.method(h.app, 'runTaskNow', () => {})
    const send = (text: string) => h.call('POST', '/api/faro/messages', { trunk: true, text, useModel: false, requestId: rid() })
    const first = (await send('Prepara en segundo plano el inventario de pigmentos.')).json.task
    const second = (await send('Prepara en segundo plano el catálogo de pinceles.')).json.task
    const text = 'Also add a table.'
    const request = { trunk: true, text, useModel: false, requestId: rid() }
    const options = (await h.call('POST', '/api/faro/messages', request)).json.taskChoice
    assert.deepEqual(options?.options.map((row: any) => row.id).sort(), [first.id, second.id].sort())
    const notes = (id: string) => h.app.conversations.messages(id).filter(m => m.source === 'task-followup').length
    assert.equal(notes(first.conversationId) + notes(second.conversationId), 0)
    h.app.db.run("UPDATE messages SET created_at='2000-01-01T00:00:00.000Z' WHERE source='task-assignment'")
    const choose = () => h.call('POST', '/api/faro/task-choice', { ...request, taskChoiceId: second.id })
    assert.equal((await choose()).json.task?.id, second.id, 'an explicit choice still has its own lifetime')
    assert.equal((await choose()).json.duplicate, true)
    assert.deepEqual([notes(first.conversationId), notes(second.conversationId)], [0, 1])
    const next = await send('Incluye también un resumen.')
    assert.equal(next.json.task?.id, second.id, 'the explicit choice resolved which deliverable she is editing')
    assert.deepEqual([notes(first.conversationId), notes(second.conversationId)], [0, 2])
  } finally { await h.cleanup() }
})

test('implicit format changes stop at a new topic, an expired anchor, a protected sibling or pending authority', async t => {
  const h = await boot()
  try {
    t.mock.method(h.app, 'runTaskNow', () => {})
    const send = (text: string) => h.call('POST', '/api/faro/messages', { trunk: true, text, useModel: false, requestId: rid() })
    const newJob = () => send('Prepara en segundo plano el inventario de pigmentos.')
    const regular = async (text: string) => {
      const response = await send(text)
      assert.equal(response.json.task, undefined)
      assert.equal(response.json.taskChoice, undefined)
      await h.idle()
    }

    for (const unrelated of ['Añade también una tabla de posiciones para el torneo.', 'Also add a meeting to my calendar.',
      '¿Incluye una tabla?', 'Aprueba también la tabla.', 'Add a table and send it to the organizer.']) {
      assert((await newJob()).json.task)
      await regular(unrelated)
    }
    await newJob()
    await regular('Necesito hablar del riego de los tomates.')
    await regular('Añade también una tabla.')
    await newJob()
    h.app.db.run("UPDATE messages SET created_at='2000-01-01T00:00:00.000Z' WHERE source='task-assignment'")
    await regular('Also add a table.')
    await newJob()
    const restricted = (await send('Prepara en segundo plano el catálogo de pinceles.')).json.task
    h.app.db.run('UPDATE conversations SET bank=2 WHERE id=?', restricted.conversationId)
    const concealed = await send('Añade también una tabla.')
    assert.equal(concealed.json.task, undefined)
    assert.equal(concealed.json.taskChoice, undefined)
    assert(!JSON.stringify(concealed.json).includes(restricted.title))
    await h.idle()
    const waiting = (await newJob()).json.task
    const held = h.app.approvals.ask({ agentId: h.main, conversationId: waiting.conversationId,
      action: { tool: 'browser_verification', tier: 1, category: 'browser', title: 'Synthetic verification', details: {} }, tainted: false })
    await regular('Also include a summary.')
    assert.equal(h.app.approvals.get(held.approval.id).status, 'pending')
    assert.equal(h.app.db.get("SELECT count(*) AS n FROM messages WHERE source='task-followup'")?.n, 0)
  } finally { await h.cleanup() }
})


test('a cancelled recent sibling or a switch to another branch cannot move an implicit correction to a different task', async t => {
  const h = await boot()
  try {
    t.mock.method(h.app, 'runTaskNow', () => {})
    const send = (text: string, key = rid()) => h.call('POST', '/api/faro/messages', { trunk: true, text, useModel: false, requestId: key })
    const first = (await send('Prepara en segundo plano el inventario de pigmentos.')).json.task
    const request = rid()
    assert.equal((await send('Also add a table.', request)).json.task?.id, first.id)
    const second = (await send('Prepara en segundo plano el catálogo de pinceles.')).json.task
    await h.call('DELETE', '/api/tasks/' + second.id)
    const uncertain = await send('Also add a chart.')
    assert.equal(uncertain.json.task, undefined)
    assert.equal(uncertain.json.taskChoice, undefined)
    await h.idle()
    const another = h.app.branches.forkBranch(h.main, { title: 'Semillero de pruebas' }).id
    h.app.conversations.add(another, { role: 'user', source: 'mac', content: 'Hoy empezamos con las semillas.' })
    assert.equal((await send('Also add a table.', request)).status, 409, 'an old request cannot reveal the task from a different origin')
    assert.equal(h.app.conversations.messages(first.conversationId).filter(m => m.source === 'task-followup').length, 1)
  } finally { await h.cleanup() }
})

test('a queued adjustment stays in the same scheduled task room and only an explicit promotion changes that execution', async () => {
  for (const promote of [false,true]) {
    const h=await boot(); let release!:()=>void
    const held=new Promise<void>(resolve=>{release=resolve})
    const started=Promise.withResolvers<void>()
    const trunk=h.app.branches.ensureTrunk(h.main)
    try {
      let calls=0
      R.reply=async req => {
        if (++calls===1) { started.resolve(); await held; return 'Inventario original listo.' }
        return req.messages.some((m:any)=>m.role==='user' && m.content.startsWith('Añade una tabla')) ? 'Tabla de inventario incluida.' : 'Sin corrección.'
      }
      const opened=await h.call('POST','/api/faro/messages',{text:'Investiga el inventario del taller en segundo plano.',trunk:true,requestId:rid(),useModel:false,delivery:'queue'})
      const {id,conversationId:room}=opened.json.task
      await started.promise
      const body={text:'Añade una tabla',trunk:true,requestId:rid(),useModel:false,delivery:'queue'}
      const queued=await h.call('POST','/api/faro/messages',body)
      assert.equal(queued.status,200)
      assert.equal(queued.json.task?.id,id)
      const mid=queued.json.messageId
      const call=()=>h.call('POST',`/api/conversations/${room}/queue/${mid}/steer`,{})
      assert.equal(h.app.conversations.message(mid)?.meta?.steering,'available')
      assert.equal((await h.call('POST',`/api/conversations/${trunk}/queue/${mid}/steer`,{})).status,404)
      if(promote) assert.deepEqual((await call()).json,{status:'requested'})
      else release()
      for(let i=0;i<500 && h.app.runtime.isRunning(room);i++) await sleep(10)
      assert.equal(h.app.runtime.isRunning(room),false)
      release()
      assert.deepEqual((await call()).json,{status:promote?'incorporated':'too_late'})
      const messages=h.app.conversations.messages(room)
      assert.ok(messages.some(m=>m.content==='Tabla de inventario incluida.'))
      assert.equal(messages.some(m=>m.content==='Inventario original listo.'),!promote)
      assert.equal(messages.filter(m=>m.source==='task-followup' && m.id===mid).length,1)
      assert.ok(!h.app.conversations.messages(trunk).some(m=>m.content==='Tabla de inventario incluida.'))
      const again=await h.call('POST','/api/faro/messages',body)
      assert.equal(again.json.duplicate,true)
      assert.equal(again.json.messageId,mid)
      assert.equal(h.app.tasks.list(h.main).filter(t=>t.id===id).length,1)
    } finally { release(); await h.cleanup() }
  }
})

test('a clarification can select a sibling by its subject, preserve the last choice and keep an unrelated new subject in chat', async t => {
  const h = await boot()
  try {
    t.mock.method(h.app, 'runTaskNow', () => {})
    const send = (text: string, key = rid()) => h.call('POST', '/api/faro/messages', { text, requestId: key, trunk: true, useModel: false })
    const a = (await send('Prepara en segundo plano el catálogo de pigmentos del taller.')).json.task
    const b = (await send('Prepara en segundo plano el catálogo de pigmentos del museo.')).json.task
    const note = 'Añade también una tabla.'
    const offered = (await send(note)).json.taskChoice
    assert.deepEqual(new Set(offered.options.map((o: any) => o.id)), new Set([a.id,b.id]))
    assert.equal((await h.call('POST','/api/faro/task-choice',{trunk:true,text:note,taskChoiceId:b.id,requestId:offered.requestId})).json.task.id,b.id)
    const amount = 'Cambia el peso del azul a doce gramos en el catálogo del museo.'
    const request = rid()
    assert.equal((await send(amount,request)).json.task.id,b.id)
    assert.equal((await send(amount,request)).json.duplicate,true)
    assert.equal(h.app.conversations.messages(b.conversationId).filter(m => m.content === amount).length,1)
    const correction = 'Me refería al catálogo del taller, no al del museo.'
    const amendKey = rid()
    const moved = (await send(correction,amendKey)).json
    assert.equal(moved.task.id,a.id)
    assert.equal(moved.task.redirect,'moved')
    const replay = (await send(correction,amendKey)).json
    assert.equal(replay.duplicate,true)
    assert.equal(replay.messageId,moved.messageId)
    assert.equal(replay.task.redirect,'moved')
    assert.equal((await send(amount,request)).status,409)
    assert.equal((await send('I meant that report should have compact headings.')).json.task.id,a.id)
    const unknown = (await send('O sea, quiero hablar de la lluvia del fin de semana.')).json
    assert.equal(unknown.task,undefined)
    assert.equal(unknown.taskChoice,undefined)
    assert.ok(!h.app.conversations.messages(b.conversationId).some(m => m.content.includes(amount)))
    assert.equal(h.app.conversations.messages(a.conversationId).filter(m => m.content.includes(amount) && m.content.includes(correction)).length,1)
  } finally { await h.cleanup() }
})

test('long assignments retain their distinguishing subject in the choice shown to the user', async t => {
  const h = await boot()
  try {
    t.mock.method(h.app, 'runTaskNow', () => {})
    const send = (text: string) => h.call('POST','/api/faro/messages',{trunk:true,text,requestId:rid(),useModel:false})
    const first = (await send('Prepara en segundo plano el informe de los avances del proyecto de restauración de frescos barrocos.')).json.task
    const second = (await send('Prepara en segundo plano el informe de los avances del proyecto de ampliación del telescopio lunar.')).json.task
    const choices = (await send('Añade un resumen.')).json.taskChoice.options
    assert.match(choices.find((o: any) => o.id === first.id).title,/frescos barrocos/)
    assert.match(choices.find((o: any) => o.id === second.id).title,/telescopio lunar/)
    assert.equal((await send('Corrige el informe del telescopio lunar con las nuevas medidas.')).json.task.id,second.id)
  } finally { await h.cleanup() }
})

test('older homonymous jobs keep the distinguishing words of the saved brief, even in the middle of a long title', async t => {
  const h = await boot()
  try {
    t.mock.method(h.app, 'runTaskNow', () => {})
    const send = (text: string) => h.call('POST','/api/faro/messages',{trunk:true,text,requestId:rid(),useModel:false})
    const common = 'Prepara en segundo plano el informe de los avances del proyecto de '
    const ending = ' con una bibliografía comentada y una lista de los materiales utilizados en la última fase del estudio.'
    const first = (await send(common + 'restauración de frescos barrocos' + ending)).json.task
    const second = (await send(common + 'ampliación del telescopio lunar' + ending)).json.task
    // The old version retained the full, separate user instructions, but the task table only kept six words.
    h.app.db.run('UPDATE tasks SET title=? WHERE id IN (?,?)','Informe de los avances del proyecto',first.id,second.id)
    const offered = (await send('Añade una tabla.')).json.taskChoice
    const options = offered.options
    assert.match(options.find((o: any) => o.id === first.id).title,/frescos/i)
    assert.match(options.find((o: any) => o.id === second.id).title,/telescopio/i)
    const selection = {trunk:true,text:'Añade una tabla.',taskChoiceId:first.id,requestId:offered.requestId}
    const selected = (await h.call('POST','/api/faro/task-choice',selection)).json
    assert.equal(selected.task.title, options.find((o: any) => o.id === first.id).title)
    const replay = (await h.call('POST','/api/faro/task-choice',selection)).json
    assert.equal(replay.task.title, selected.task.title)
    const destination = await send('Me refería al informe del telescopio lunar, no al de los frescos.')
    assert.match(destination.json.task.title, /telescopio/i)
    assert.equal(destination.json.task.id,second.id)
    assert.equal((await send('No me refería al telescopio lunar.')).json.task,undefined)
  } finally { await h.cleanup() }
})

test('“the other one” binds the chooser to the original instruction across devices and never moves an earlier withdrawn note', async t => {
  const h = await boot()
  try {
    t.mock.method(h.app, 'runTaskNow', () => {})
    const send = (text: string) => h.call('POST', '/api/faro/messages', { text, requestId: rid(), trunk: true, useModel: false })
    const a = (await send('Prepara en segundo plano el catálogo del taller de pintura.')).json.task
    const b = (await send('Prepara en segundo plano el catálogo del museo de dibujo.')).json.task
    const c = (await send('Prepara en segundo plano el catálogo del jardín botánico.')).json.task
    const blue = 'Cambia el peso del azul a doce gramos en el catálogo del museo de dibujo.'
    const yellow = 'Cambia el peso del amarillo a catorce gramos en el catálogo del museo de dibujo.'
    assert.equal((await send(blue)).json.task.id, b.id)
    const text = 'No, me refería al otro.'
    const offered = (await send(text)).json.taskChoice
    assert.deepEqual(new Set(offered.options.map((o: any) => o.id)), new Set([a.id,c.id]))
    const choice = { trunk: true, text, requestId: offered.requestId, taskChoiceId: a.id }
    const latest = (await send(yellow)).json
    assert.equal(latest.task.id,b.id)
    assert.equal((await h.call('POST','/api/faro/task-choice',choice)).status,409)
    assert.equal(h.app.conversations.messages(b.conversationId).filter(m => [blue,yellow].includes(m.content)).length,2)
    assert.equal((await h.call('DELETE', '/api/conversations/' + b.conversationId + '/queue/' + latest.messageId)).json.removed,true)
    assert.equal((await h.call('POST','/api/faro/task-choice',choice)).status,409)
    const corrected = (await send('No, me refería al catálogo del taller de pintura.')).json
    assert.equal(corrected.task.id,a.id)
    assert.equal(corrected.task.redirect,undefined)
    assert.ok(h.app.conversations.messages(b.conversationId).some(m => m.content === blue))
    assert.ok(!h.app.conversations.messages(a.conversationId).some(m => m.content.includes(blue) || m.content.includes(yellow)))
  } finally { await h.cleanup() }
})

test('a read correction keeps the filed job’s history and subsequent clarifications in the surviving job', async t => {
  const h = await boot()
  try {
    t.mock.method(h.app, 'runTaskNow', () => {})
    const send = (text: string) => h.call('POST','/api/faro/messages',{ text, trunk: true, requestId: rid(), useModel: false })
    const a = (await send('Prepara en segundo plano el catálogo del taller de pintura.')).json.task
    const b = (await send('Prepara en segundo plano el catálogo del museo de dibujo.')).json.task
    const amount = 'Cambia el peso del azul a doce gramos en el catálogo del museo de dibujo.'
    const accepted = (await send(amount)).json
    const original = h.app.conversations.message(accepted.messageId)!
    const { queued: _queued, ...meta } = original.meta!
    h.app.conversations.updateMessage(original.id, { meta: { ...meta, readAfter: original.seq } })
    h.app.db.run("UPDATE tasks SET enabled=0,assignment_state='filed' WHERE id=?", b.id)
    const result = (await send('No, me refería al otro.')).json
    assert.equal(result.task.id, a.id)
    assert.equal(result.task.redirect, 'already-received')
    assert.equal((await send('I meant that report should have compact headings.')).json.task.id, a.id)
    assert.equal(h.app.conversations.messages(b.conversationId).filter(m => m.content === amount).length,1)
    assert.equal(h.app.conversations.messages(a.conversationId).filter(m => m.content.includes(amount)).length,1)
  } finally { await h.cleanup() }
})

test('a task note between queue recovery and consumption moves atomically or can be retried', async t => {
  const h = await boot()
  try {
    t.mock.method(h.app, 'runTaskNow', () => {})
    const send = (text: string, requestId = rid()) => h.call('POST','/api/faro/messages',{ text, trunk: true, requestId, useModel: false })
    const a = (await send('Prepara en segundo plano el catálogo del taller de pintura.')).json.task
    const b = (await send('Prepara en segundo plano el catálogo del museo de dibujo.')).json.task
    const amount = 'Cambia el peso del azul a doce gramos en el catálogo del museo de dibujo.'
    const note = (await send(amount)).json
    const old = h.app.conversations.message(note.messageId)!
    h.app.conversations.updateMessage(old.id, { meta: { ...old.meta, queuedTaskRun: true, delivery: 'queue' } })
    const row = rid()
    h.app.db.insert('run_queue', { id: row, conversation_id: b.conversationId, kind: 'person', state: 'running', created_at: old.createdAt,
      input: JSON.stringify({ text: amount, source: 'task-followup', delivery: 'queue', messageId: old.id }) })
    const key = rid()
    const correct = () => send('No, me refería al otro.', key)
    assert.equal((await correct()).status,409)
    assert.equal(h.app.conversations.message(old.id)?.hidden,false)
    assert.ok(!h.app.conversations.messages(a.conversationId).some(m => m.content.includes(amount)))
    h.app.db.run("UPDATE run_queue SET state='queued' WHERE id=?",row)
    const accepted = (await correct()).json
    assert.equal(accepted.task.redirect,'moved')
    assert.equal(accepted.task.id,a.id)
    assert.equal((await correct()).json.messageId,accepted.messageId)
    assert.equal(h.app.db.get('SELECT id FROM run_queue WHERE id=?',row), undefined)
    assert.equal(h.app.conversations.message(old.id)?.content,'')
    assert.equal(h.app.conversations.messages(a.conversationId).filter(m => m.content.includes(amount)).length,1)
  } finally { await h.cleanup() }
})
