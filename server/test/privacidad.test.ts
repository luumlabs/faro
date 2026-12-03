import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Privacy (docs/jueces/20): deleting a chat takes its images; incognito is really not kept; side providers respect
 * the agent's provider; «Borrar todo» has one complete list (tables, files, logs, backups, work folders, browsers)
 * and a reflection in flight writes nothing afterwards; forgetting overwrites the search index; the log holds no
 * personal content. Every database and folder lives in a temp directory.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { eraseAll, eraseData, endIncognito, exportData, ERASED_TABLES, KEPT_TABLES } = await import('../src/gate/privacy.ts')
const { applyOperations } = await import('../src/skills/manage.ts')
const { activityScope } = await import('../src/services/basics.ts')
const { localEmbeddings } = await import('../src/services/local-embeddings.ts')
const { staysOnMac } = await import('../src/services/side-providers.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { LEGACY_JAR } = await import('../src/services/profiles.ts')
const { log } = await import('../src/util.ts')
const { bus } = await import('../src/bus.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { App as AppT } from '../src/app.ts'

type Reply = { text?: string; hold?: Promise<unknown> }
let script: (req: ChatRequest) => Reply = () => ({ text: 'ok' })
const requests: ChatRequest[] = []

PROVIDERS.push({
  id: 'fake-priv',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push(req)
    const r = script(req)
    if (r.hold) await r.hold
    yield { type: 'done', finishReason: 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: r.text ?? '' } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'faro-priv-'))
  dirs.push(d)
  return d
}

async function until(cond: () => boolean, ms = 5000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 10))
  }
}

function setup(provider = 'fake-priv') {
  requests.length = 0
  script = () => ({ text: 'ok' })
  const dir = tmp()
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-priv', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  // A skill review must not take this test's scripted answers (skills/index.ts).
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const agent = app.agents.create({ template: 'main', role: 'main', provider, model: 'm', reasoning: 'off' } as any)
  return { app, agent, dir }
}

const count = (app: AppT, table: string, where = '1', ...params: any[]) => Number(app.db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...params)!.n)

/** An embedder that only counts what it is sent. */
function spyEmbedder(app: AppT, model = 'venice/text-embedding-bge-m3') {
  const sent: string[] = []
  ;(app as any).embedder = { at: Date.now(), main: app.agents.main()?.provider, setup: app.providers.setup(app.agents.main()?.provider ?? ''), mac: localEmbeddings(app).key(), value: { model, embed: async (texts: string[]) => (sent.push(...texts), texts.map(() => Float32Array.from([1, 0, 0]))) } }
  return sent
}

// ── Deleting a conversation ─────────────────────────────────────────────────────────────────────────────────────

test('delete: a conversation takes its images and screenshots with it, never another chat\'s', () => {
  const { app, agent, dir } = setup()
  const c = app.conversations.create(agent.id)
  const other = app.conversations.create(agent.id)
  const own = app.conversations.saveImage(Buffer.from('banco'), 'image/png')
  const shared = app.conversations.saveImage(Buffer.from('compartida'), 'image/png')
  app.conversations.add(c.id, { role: 'tool', content: 'captura', toolCallId: 't', toolName: 'browser_screenshot', images: [own, shared] })
  app.conversations.add(other.id, { role: 'user', content: 'mira', images: [shared] })
  app.conversations.delete(c.id)
  assert.equal(existsSync(join(dir, 'media', own.id)), false)
  assert.equal(existsSync(join(dir, 'media', `${own.id}.mime`)), false)
  assert.equal(existsSync(join(dir, 'media', shared.id)), true, 'still shown in another conversation')
  app.db.close()
})

test('media: images nothing refers to any more are swept; recent ones (an upload in flight) are not', () => {
  const { app, dir } = setup()
  const old = app.conversations.saveImage(Buffer.from('vieja'), 'image/png')
  const fresh = app.conversations.saveImage(Buffer.from('nueva'), 'image/png')
  const longAgo = new Date(Date.now() - 3_600_000)
  utimesSync(join(dir, 'media', old.id), longAgo, longAgo)
  assert.equal(app.conversations.sweepMedia(), 1)
  assert.equal(existsSync(join(dir, 'media', old.id)), false)
  assert.equal(existsSync(join(dir, 'media', fresh.id)), true)
  app.db.close()
})

// ── Incognito ───────────────────────────────────────────────────────────────────────────────────────────────────

test('incognito: not previewed in the history, not the «current» chat, not in the Bitácora, not exported', async () => {
  const { app, agent } = setup()
  const normal = app.conversations.create(agent.id)
  app.conversations.add(normal.id, { role: 'user', content: 'Lo de siempre' })
  const c = app.conversations.create(agent.id)
  app.conversations.update(c.id, { incognito: true, title: 'Mi diagnóstico' })
  app.conversations.add(c.id, { role: 'user', content: 'Me diagnosticaron algo' })
  const row = app.conversations.list(agent.id).find((x) => x.id === c.id)!
  assert.equal(row.lastMessage, undefined)
  assert.equal(row.title, '')
  assert.equal(app.conversations.current(agent.id).id, normal.id)
  // What it did is not written in the Bitácora, whether the row names the chat or the tool runs inside it.
  app.activity.add(agent.id, 'action', 'Creó «Cita con el oncólogo»', { conversationId: c.id })
  await activityScope.run({ conversationId: c.id }, async () => app.activity.add(agent.id, 'credentials', 'Usó la cuenta del hospital'))
  app.activity.add(agent.id, 'action', 'Algo normal', { conversationId: normal.id })
  assert.deepEqual(app.activity.list(10).map((a) => a.title), ['Algo normal'])
  // What it asked her, announced, planned to check or summed up while it is open: not exported either.
  app.notifications.send({ agentId: agent.id, title: 'Tu cita con el oncólogo', body: 'Mañana a las 9', conversationId: c.id })
  app.approvals.ask({ agentId: agent.id, conversationId: c.id, action: { tool: 'x', category: 'notify', tier: 2, title: 'Pedir cita con el oncólogo', details: {} }, tainted: false, timeoutMs: 600_000 })
  const at = new Date().toISOString()
  app.db.insert('asks', { id: 'ask_inc', agent_id: agent.id, conversation_id: c.id, thread: 'ask_inc', question: '¿Pido la segunda opinión del oncólogo?', options: '[]', status: 'open', expires_at: new Date(Date.now() + 3_600_000).toISOString(), created_at: at, updated_at: at })
  app.db.insert('checks', { id: 'chk_inc', agent_id: agent.id, conversation_id: c.id, due_at: at, reason: 'resultados', what: 'Mirar los resultados del oncólogo', created_at: at })
  app.db.insert('episodes', { id: 'ep_inc', conversation_id: c.id, agent_id: agent.id, title: 'Oncólogo', summary: 'Habló del oncólogo', from_seq: 0, to_seq: 1, started_at: at, ended_at: at, created_at: at })
  // The same of the normal chat (and of none) still goes.
  app.notifications.send({ agentId: agent.id, title: 'Recoger el pan', body: 'A las 7', conversationId: normal.id })
  app.notifications.send({ agentId: agent.id, title: 'Copia hecha', body: 'Todo bien' })
  const out = exportData(app.db) as any
  assert.deepEqual(out.conversations.map((x: any) => x.id), [normal.id])
  assert.doesNotMatch(JSON.stringify(out), /diagnosticaron|oncólogo/)
  assert.deepEqual(out.notifications.map((n: any) => n.title).sort(), ['Copia hecha', 'Recoger el pan'])
  app.db.close()
})

test('incognito: the history list carries neither the summary nor the goal and steps of its task, only that it works and how far', () => {
  const { app, agent } = setup()
  const normal = app.conversations.create(agent.id)
  const c = app.conversations.create(agent.id, 'chat', '', true)
  const progress = { status: 'running' as const, goal: 'Buscar al oncólogo de Marta', done: ['Leí su informe'], pending: ['verify:Pedir cita con el oncólogo'], lastVerified: 'Leí su informe', currentStep: 'Abriendo la clínica', steps: 2, round: 1, updatedAt: '2026-11-23T10:00:00.000Z' }
  app.conversations.setTaskProgress(c.id, progress)
  app.conversations.setTaskProgress(normal.id, progress)
  app.conversations.update(c.id, { summary: '- Marta habló del oncólogo de prueba.' })
  const list = app.conversations.list(agent.id)
  assert.equal(list.find((x) => x.id === c.id)!.summary, '', 'nor does it carry the summary of what was said')
  assert.deepEqual(list.find((x) => x.id === c.id)!.taskProgress, { status: 'running', done: [], pending: [], steps: 2, round: 1, updatedAt: '2026-11-23T10:00:00.000Z' })
  assert.doesNotMatch(JSON.stringify(list.find((x) => x.id === c.id)), /oncólogo|clínica|informe/)
  assert.equal(list.find((x) => x.id === normal.id)!.taskProgress!.goal, 'Buscar al oncólogo de Marta', 'a chat of hers keeps its own')
  app.db.close()
})

test('incognito: it ends — a new chat with that agent, a restart or hours unused — and nothing of it stays', () => {
  const { app, agent, dir } = setup()
  const make = () => {
    const c = app.conversations.create(agent.id)
    app.conversations.update(c.id, { incognito: true })
    const img = app.conversations.saveImage(Buffer.from('radiografía'), 'image/png')
    app.conversations.add(c.id, { role: 'user', content: 'Mira mi radiografía', images: [img] })
    app.approvals.ask({ agentId: agent.id, conversationId: c.id, action: { tool: 'x', category: 'notify', tier: 2, title: 'Pedir cita', details: {} }, tainted: false, timeoutMs: 600_000 })
    app.notifications.send({ agentId: agent.id, title: 'Tu cita', body: 'Mañana', conversationId: c.id })
    return { c, img }
  }
  const first = make()
  assert.equal(endIncognito(app, { agentId: agent.id }), 1)
  assert.equal(count(app, 'conversations', 'id = ?', first.c.id), 0)
  assert.equal(count(app, 'approvals', 'conversation_id = ?', first.c.id), 0)
  assert.equal(count(app, 'notifications', 'conversation_id = ?', first.c.id), 0)
  assert.equal(existsSync(join(dir, 'media', first.img.id)), false)
  const idle = make()
  assert.equal(endIncognito(app, { idleMs: 3_600_000 }), 0, 'still in use')
  app.db.run('UPDATE conversations SET updated_at = ? WHERE id = ?', new Date(Date.now() - 13 * 3_600_000).toISOString(), idle.c.id)
  assert.equal(endIncognito(app, { idleMs: 12 * 3_600_000 }), 1)
  make()
  assert.equal(endIncognito(app, { all: true }), 1, 'a restart ends it')
  app.db.close()
})

test('incognito: the copies of what it uploaded to a page go when it ends; at start, those of a chat that is gone and old ones go too', async () => {
  const { app, agent, dir } = setup()
  const { sealUploads, uploadRoot } = await import('../src/tools/browser.ts')
  const { agentWorkDir } = await import('../src/tools/seatbelt.ts')
  const { dropUploadCopies, UPLOAD_COPY_KEEP_MS } = await import('../src/tools/upload-copies.ts')
  const work = agentWorkDir(agent.id)
  mkdirSync(work, { recursive: true })
  writeFileSync(join(work, 'formulario.pdf'), 'pdf')
  const inc = app.conversations.create(agent.id)
  app.conversations.update(inc.id, { incognito: true })
  const fromIncognito = await sealUploads(agent.id, dir, [join(work, 'formulario.pdf')], inc.id)
  const fromKept = await sealUploads(agent.id, dir, [join(work, 'formulario.pdf')])
  assert.equal(endIncognito(app, { agentId: agent.id }), 1)
  assert.equal(existsSync(fromIncognito.paths[0]!), false)
  assert.equal(existsSync(fromKept.paths[0]!), true, 'a kept chat\'s copy waits for the page')
  // A quit before the chat ended: its copy is left with a chat that is no longer there.
  const gone = await sealUploads(agent.id, dir, [join(work, 'formulario.pdf')], 'cnv_ya_no_esta')
  const old = new Date(Date.now() - UPLOAD_COPY_KEEP_MS - 60_000)
  const oldFolder = join(fromKept.paths[0]!, '..', '..')
  utimesSync(oldFolder, old, old)
  const fresh = await sealUploads(agent.id, dir, [join(work, 'formulario.pdf')])
  assert.equal(existsSync(fromKept.paths[0]!), false, 'older than the time a page has to read it')
  dropUploadCopies(dir, { olderThanMs: UPLOAD_COPY_KEEP_MS, gone: (id) => !app.db.get('SELECT 1 FROM conversations WHERE id = ?', id) })
  assert.equal(existsSync(gone.paths[0]!), false)
  assert.equal(existsSync(fresh.paths[0]!), true)
  assert.equal(readdirSync(uploadRoot(dir)).length, 1)
  app.db.close()
})

// ── Side providers ──────────────────────────────────────────────────────────────────────────────────────────────

test('side providers: an agent on a local model and an incognito chat never reach the remote embedder', async () => {
  const { app, agent } = setup()
  const local = app.agents.create({ name: 'Médico', provider: 'local', model: 'llama', reasoning: 'off' } as any)
  app.memory.remember({ content: 'Su hermana Ana vive en Lima', source: 'user' })
  const sent = spyEmbedder(app)
  await app.memory.recall('¿Dónde vive mi hermana Ana ahora mismo?', local.id)
  await app.memory.find('hermana Ana', local.id)
  assert.equal(sent.length, 0, 'a local agent keeps its words on the Mac')
  await app.memory.recall('¿Dónde vive mi hermana Ana ahora mismo?', agent.id, { remote: false })
  assert.equal(sent.length, 0, 'incognito: search by words only')
  await app.memory.recall('¿Dónde vive mi hermana Ana ahora mismo?', agent.id)
  assert.equal(sent.length, 1, 'the person\'s own choice of a remote embedder still works elsewhere')
  // A turn in an incognito chat: its words are not embedded.
  const c = app.conversations.create(agent.id)
  app.conversations.update(c.id, { incognito: true })
  await app.runtime.turn(c.id, { text: '¿Dónde vive mi hermana Ana ahora mismo, te acuerdas?', source: 'mac' }, { depth: 0 })
  assert.equal(sent.length, 1)
  assert.equal(staysOnMac(app, { conversationId: c.id }), 'incognito')
  assert.equal(staysOnMac(app, { agentId: local.id }), 'local')
  assert.equal(staysOnMac(app, { agentId: agent.id }), undefined)
  app.db.close()
})

test('side providers: memory_search in an incognito chat looks by words on the Mac and sends nothing to the embedder', async () => {
  const { app, agent } = setup()
  app.memory.remember({ content: 'Su hermana Ana vive en Lima', source: 'user' })
  const sent = spyEmbedder(app)
  const search = coreTools.find((t) => t.name === 'memory_search')! as any
  const ctxFor = (conversationId: string, extra: Record<string, unknown> = {}) => ({ app, agent: app.agents.get(agent.id), conversationId, runId: 'run_test', signal: new AbortController().signal, depth: 0, tainted: false, ...extra }) as any
  const open = app.conversations.create(agent.id)
  await search.run({ query: 'hermana Ana' }, ctxFor(open.id))
  assert.equal(sent.length, 1, 'a normal chat still uses the embedder she chose')
  sent.length = 0
  const hidden = app.conversations.create(agent.id)
  app.conversations.update(hidden.id, { incognito: true })
  const found = await search.run({ query: 'hermana Ana' }, ctxFor(hidden.id))
  assert.match(found.content, /Lima/, 'it still finds by words')
  assert.equal(sent.length, 0, 'incognito: the query stays on the Mac')
  await search.run({ query: 'hermana Ana' }, ctxFor(open.id, { incognito: true }))
  assert.equal(sent.length, 0, 'a run born in an incognito chat is the same')
  app.db.close()
})

test('side providers: sensitive memories go only to the main agent\'s own provider; nothing if it is local', async () => {
  const { app, agent } = setup()
  app.memory.remember({ content: 'Le gusta el café solo', source: 'user' })
  app.memory.remember({ content: 'Tiene diabetes tipo 2', kind: 'health', source: 'user', sensitive: true } as any)
  const local = app.agents.create({ name: 'Local', provider: 'local', model: 'llama', reasoning: 'off' } as any)
  app.memory.remember({ content: 'El agente local aprendió que prefiere té', source: 'user', learnedBy: local.id } as any)
  let sent = spyEmbedder(app, 'venice/x')
  await app.memory.embedPending()
  assert.deepEqual(sent, ['Le gusta el café solo'])
  // The main agent thinks with Venice: the same provider may embed her sensitive memories.
  app.db.run('UPDATE agents SET provider = ? WHERE id = ?', 'venice', agent.id)
  sent = spyEmbedder(app, 'venice/x')
  await app.memory.embedPending()
  assert.deepEqual(sent, ['Tiene diabetes tipo 2'])
  app.db.run('UPDATE memories SET embedding = NULL, embedding_model = NULL')
  app.db.run('UPDATE agents SET provider = ? WHERE id = ?', 'local', agent.id)
  sent = spyEmbedder(app, 'venice/x')
  assert.equal(await app.memory.embedPending(), 0, 'the main agent is on the Mac: no memory leaves it')
  assert.deepEqual(sent, [])
  app.db.close()
})

test('side providers: reading aloud for an incognito chat uses the Mac\'s own voice, never the cloud', { skip: process.platform !== 'darwin' }, async () => {
  const { app } = setup()
  await app.providers.configure('venice', { apiKey: 'clave-de-prueba', enabled: true })
  const realFetch = globalThis.fetch
  let called = 0
  globalThis.fetch = (async () => {
    called++
    throw new Error('no network in this test')
  }) as typeof fetch
  try {
    const out = await app.media.speak('Hola', { onDevice: true })
    assert.equal(out.mime, 'audio/mp4')
    assert.equal(called, 0)
  } finally {
    globalThis.fetch = realFetch
    app.db.close()
  }
})

// ── «Borrar todo» ───────────────────────────────────────────────────────────────────────────────────────────────

test('erase: one complete list — proactivity, queues, scopes, logs, icons, backups and the agents\' work folders', async () => {
  const { app, agent, dir } = setup()
  const ts = new Date().toISOString()
  app.db.insert('presence', { at: ts, device: 'mac', reason: 'active' })
  app.db.insert('asks', { id: 'ask_1', agent_id: agent.id, thread: 't', question: '¿Vas al médico?', expires_at: ts, created_at: ts, updated_at: ts })
  app.db.insert('checks', { id: 'chk_1', agent_id: agent.id, due_at: ts, reason: 'r', what: 'Mirar la cita', created_at: ts })
  app.db.insert('automation_proposals', { id: 'ap_1', signature: 's', title: 'Cada lunes', created_at: ts })
  app.db.setSetting('rhythm.quiet', { start: '23:00', end: '07:00' })
  app.db.setSetting('vigia.conversations', ['x'])
  app.db.run("UPDATE agents SET sensitive_ok = '[\"health\"]'")
  const c = app.conversations.create(agent.id)
  app.db.insert('run_queue', { id: 'rq_1', conversation_id: c.id, kind: 'person', input: '{"text":"hola","source":"mac"}', created_at: ts })
  mkdirSync(join(dir, 'logs'), { recursive: true })
  writeFileSync(join(dir, 'logs', 'server.log'), 'reflection: dropped «vive en Lima»\n')
  writeFileSync(join(dir, 'logs', 'server.log.1'), 'antiguo\n')
  mkdirSync(join(dir, 'favicons'), { recursive: true })
  writeFileSync(join(dir, 'favicons', 'mibanco.com.json'), '{}')
  mkdirSync(join(dir, 'previews'), { recursive: true })
  writeFileSync(join(dir, 'previews', 'abc123.json'), '{"final":"https://clinica.example/fertilidad?q=fiv"}')
  writeFileSync(join(dir, 'previews', 'abc123.img'), 'png')
  await app.backups.backup()
  const work = join(dir, 'Trabajo')
  mkdirSync(join(work, agent.id), { recursive: true })
  writeFileSync(join(work, agent.id, 'informe-medico.txt'), 'privado')
  // A copy browser_upload made for a page (runtimes/subidas/<id>/<n>/<name>).
  const upload = join(dir, 'runtimes', 'subidas', '627241ab-0000-4000-8000-000000000000', '0')
  mkdirSync(upload, { recursive: true })
  writeFileSync(join(upload, 'dni-escaneado.pdf'), 'pdf')
  eraseData(app.db, dir, { workDir: work })
  for (const table of ERASED_TABLES) assert.equal(count(app, table), 0, table)
  for (const table of ['presence', 'asks', 'checks', 'automation_proposals', 'run_queue']) assert.ok((ERASED_TABLES as readonly string[]).includes(table), table)
  assert.equal(count(app, 'settings', "key LIKE 'rhythm.%' OR key = 'vigia.conversations'"), 0)
  assert.equal(app.db.get('SELECT sensitive_ok FROM agents WHERE id = ?', agent.id)!.sensitive_ok, '[]')
  assert.equal(statSync(join(dir, 'logs', 'server.log')).size, 0, 'emptied in place (the desktop keeps appending)')
  assert.equal(existsSync(join(dir, 'logs', 'server.log.1')), false)
  assert.deepEqual(readdirSync(join(dir, 'favicons')), [])
  assert.deepEqual(readdirSync(join(dir, 'previews')), [])
  assert.deepEqual(readdirSync(join(dir, 'backups')), [])
  assert.deepEqual(readdirSync(work), [])
  assert.deepEqual(readdirSync(join(dir, 'runtimes', 'subidas')), [])
  app.db.close()
})

test('erase: every agent\'s browser is wiped (now or when the Mac app connects); a reflection in flight writes nothing', async () => {
  const { app, agent, dir } = setup()
  const other = app.agents.create({ name: 'Compras', provider: 'fake-priv', model: 'm', reasoning: 'off' } as any)
  app.db.setSetting(LEGACY_JAR, agent.id)
  // A reflection whose model answers after «Borrar todo».
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  const fact = { facts: [{ op: 'add', target: null, content: 'Su hermana Ana vive en Lima', kind: 'person', importance: 4, evidence: 'mi hermana Ana vive en Lima', valid_to: null, volatility: 'stable', subject: null, sensitive: false, sensitive_category: null, scope: 'todos' }], episode: null, used_memories: [], agent_notes: [] }
  script = (req) => (req.cacheKey === 'memory' ? { text: JSON.stringify(fact), hold: held } : { text: 'ok' })
  const c = app.conversations.create(agent.id)
  app.conversations.add(c.id, { role: 'user', content: 'Te cuento que mi hermana Ana vive en Lima desde hace años y la echo mucho de menos', source: 'mac' })
  const reflecting = app.reflection.reflect(c.id)
  await until(() => requests.some((r) => r.cacheKey === 'memory'))
  await eraseAll(app, { workDir: join(dir, 'Trabajo') })
  release()
  await reflecting
  assert.equal(count(app, 'memories'), 0, 'facts from an erased conversation never come back')
  const pending = app.profiles.pending()
  assert.deepEqual(pending.map((j) => [j.agentId, j.legacy]).sort(), [[agent.id, true], [other.id, false]].sort())
  // Control: the same reflection, with nothing erased, does learn the fact.
  const d = app.conversations.create(agent.id)
  app.conversations.add(d.id, { role: 'user', content: 'Te cuento que mi hermana Ana vive en Lima desde hace años y la echo mucho de menos', source: 'mac' })
  script = (req) => (req.cacheKey === 'memory' ? { text: JSON.stringify(fact) } : { text: 'ok' })
  await app.reflection.reflect(d.id)
  assert.equal(count(app, 'memories'), 1)
  app.db.close()
})

test('«Borrar todo» tells every screen once it is done, after the updates', async () => {
  const { app } = setup()
  const seen: string[] = []
  const stop = bus.subscribe((e) => seen.push(e.type))
  await eraseAll(app, {})
  stop()
  assert.equal(seen.filter((t) => t === 'data.erased').length, 1)
  assert.ok(seen.indexOf('data.erased') > seen.indexOf('conversation.updated'))
  app.db.close()
})

// ── Forgetting and the log ──────────────────────────────────────────────────────────────────────────────────────

test('forget: the words leave the FTS5 index pages too (secure-delete), not only the table', () => {
  const { app } = setup()
  const m = app.memory.remember({ content: 'Tiene una cita con el doctor Quetzalcoatlxyz', source: 'user' })
  assert.equal(app.memory.search('Quetzalcoatlxyz').length, 1)
  app.memory.forget(m.id)
  const term = Buffer.from('quetzalcoatlxyz')
  const blocks = app.db.all<{ block: Uint8Array }>('SELECT block FROM memories_fts_data')
  assert.ok(!blocks.some((b) => b.block && Buffer.from(b.block).includes(term)), 'no index page still holds the word')
  app.db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  assert.ok(!readFileSync(join(app.options.dataDir, 'faro.db')).includes(term), 'nor any page of the file')
  app.db.close()
})

test('log: a dropped fact is logged as a count and a reason, never its words; long text is cut', async () => {
  const { app, agent } = setup()
  const lines: string[] = []
  const realLog = console.log
  console.log = (...args: unknown[]) => void lines.push(args.map(String).join(' '))
  try {
    const c = app.conversations.create(agent.id)
    app.conversations.update(c.id, { tainted: true })
    app.conversations.add(c.id, { role: 'user', content: 'Léeme este correo y dime qué opinas de lo que cuenta sobre mi salud y mi casa en Lima', source: 'mac' })
    const fact = { facts: [{ op: 'add', target: null, content: 'Vive en una casa de la calle Inventada', kind: 'place', importance: 3, evidence: 'según el correo', valid_to: null, volatility: 'stable', subject: null, sensitive: false, sensitive_category: null, scope: 'todos' }], episode: null }
    script = (req) => (req.cacheKey === 'memory' ? { text: JSON.stringify(fact) } : { text: 'ok' })
    await app.reflection.reflect(c.id)
    log.info('x'.repeat(5000))
  } finally {
    console.log = realLog
  }
  const dropped = lines.find((l) => /dropped/.test(l))
  assert.ok(dropped, 'the drop is logged')
  assert.match(dropped!, /dropped 1 \(1 /)
  assert.doesNotMatch(lines.join('\n'), /Inventada/)
  assert.ok(lines.at(-1)!.length < 600)
  app.db.close()
})


// ── Habilidades (docs/hermes/04-diseno.md §13.4) ──────────────────────────────────────────────────────────────────

const skillMd = (name: string, description: string, body = 'Siempre que toque.') => `---\nname: ${name}\ndescription: ${description}\n---\n# Título de ${name}\n## Cuándo usarla\n${body}\n## Pasos\n1. Hazlo con cuidado.`
const learn = (app: AppT, agent: any, ops: unknown, actor = 'turn', marks?: Map<string, string>) => applyOperations({ app, actor, agent, conversationId: null, runId: 'run_t', clean: true, readMarks: marks } as any, ops)

/** A skill she deleted from her library, as it is stored: the row and its ledger gone, a tombstone of hashes left. */
function deleteAsShe(app: AppT, skill: { id: string; agentId: string; name: string; description: string; content: string }) {
  app.skills.store.tombstone(skill.agentId, skill)
  app.db.run('DELETE FROM skills WHERE id = ?', skill.id)
  app.db.run('DELETE FROM skill_events WHERE skill_id = ?', skill.id)
}

test('habilidades: «Borrar todo» empties them, and every table of faro.db is either erased or kept on purpose', async () => {
  const { app, agent } = setup()
  learn(app, agent, [{ action: 'create', name: 'resumir-correo', content: skillMd('resumir-correo', 'Cuando pida un resumen del correo. Formato.') }])
  learn(app, agent, [{ action: 'write_file', name: 'resumir-correo', file_path: 'references/formato.md', file_content: 'Tres viñetas.' }])
  learn(app, agent, [{ action: 'create', name: 'borrar-esta', content: skillMd('borrar-esta', 'Cuando toque borrar.') }])
  deleteAsShe(app, app.skills.store.live(agent.id, 'borrar-esta')!)
  for (const key of ['skills.curator.lastRunAt', 'skills.curator.lastRun', 'skills.curator.consolidated', 'skills.curator.pending']) app.db.setSetting(key, 'x')
  const { acceptAssignment, resolveTaskAdjustment } = await import('../src/services/task-followup.ts')
  const { snapshotSync, listBackups } = await import('../src/services/backups.ts')
  const origin = app.branches.ensureTrunk(agent.id)
  const requestId = 'synthetic-unacknowledged-send'
  const text = 'Prepara en segundo plano un inventario de pigmentos bermellón.'
  const assignment = acceptAssignment(app, agent.id, origin, text, requestId)!
  assert.ok(assignment?.reference.conversationId)
  app.tasks.create({ agentId: agent.id, title: 'Privado', instructions: 'private synthetic assignment', incognito: true, schedule: { type: 'interval', minutes: 60 } })
  assert.ok(!JSON.stringify(exportData(app.db)).includes('private synthetic assignment'))
  for (let i=0;i<2;i++) app.tasks.create({ agentId:agent.id, originConversationId:origin, title:'Inventario de tintas', instructions:'Cuenta tubos', schedule:{ type:'interval',minutes:90 } })
  const draft = 'Añade tubos verdes al inventario de tintas.'
  const form = resolveTaskAdjustment(app,agent.id,origin,draft,'synthetic-unsent-choice')
  assert.ok(form && 'choice' in form)
  assert.equal(count(app, 'task_followup_choices'),1)
  assert.ok(!JSON.stringify(exportData(app.db)).includes(draft))
  assert.equal(count(app, 'task_assignment_receipts'), 1)
  assert.ok(snapshotSync(app.db.raw, app.options.dataDir, 'antes-de-borrar'))
  assert.ok(listBackups(app.options.dataDir).length)
  await eraseAll(app, {})
  assert.equal(count(app, 'task_assignment_receipts'), 0)
  assert.equal(count(app, 'task_followup_choices'),0)
  assert.equal(count(app, 'tasks'), 0)
  assert.ok(!app.db.get('SELECT 1 FROM messages WHERE id=?', assignment.messageId))
  assert.deepEqual(listBackups(app.options.dataDir), [])
  assert.deepEqual(app.db.all('PRAGMA foreign_key_check'), [])
  for (const table of ['skills', 'skill_files', 'skill_events', 'skill_tombstones']) assert.equal(count(app, table), 0, table)
  for (const key of ['skills.curator.lastRunAt', 'skills.curator.lastRun', 'skills.curator.consolidated', 'skills.curator.pending']) assert.equal(app.db.setting(key, null), null, key)

  const tables = app.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((t) => t.name).filter((t) => !/_fts($|_)/.test(t))
  const known = new Set<string>([...ERASED_TABLES, ...Object.keys(KEPT_TABLES)])
  assert.deepEqual(tables.filter((t) => !known.has(t)), [], 'a new table must be erased or kept on purpose')
  assert.deepEqual([...known].filter((t) => !tables.includes(t)), [], 'no list names a table that does not exist')
  app.db.close()
})

test('habilidades: forgetting reaches them — the line leaves the body and the ledger; a skill whose name or description says it goes whole', async () => {
  const { app, agent } = setup()
  const store = app.skills.store
  // An older skill that still carries a line about her sister (the guards keep new ones from it).
  learn(app, agent, [{ action: 'create', name: 'organizar-cena', content: skillMd('organizar-cena', 'Cuando organice una cena. Menú.') }])
  const cena = store.live(agent.id, 'organizar-cena')!
  const withLine = cena.content.replace('1. Hazlo con cuidado.', '1. Hazlo con cuidado.\n2. Su hermana Ana es alérgica a los frutos secos.')
  store.setContent(cena.id, { content: withLine, title: cena.title, description: cena.description, sensitiveCategory: 'salud' })
  store.event({ skill: cena, actor: 'turn', action: 'patch', before: { content: cena.content, files: {} }, after: { content: withLine, files: {} } })
  const m = app.memory.remember({ content: 'Su hermana Ana es alérgica a los frutos secos', kind: 'person', importance: 5 })
  learn(app, agent, [{ action: 'create', name: 'regalo-familia', content: skillMd('regalo-familia', 'Cuando compre un regalo. Ideas.') }])
  const regalo = store.live(agent.id, 'regalo-familia')!
  app.db.run("UPDATE skills SET description = 'Cuando compre algo para Ana, su hermana.' WHERE id = ?", regalo.id)
  const ana = app.memory.remember({ content: 'Ana es su hermana', kind: 'person', importance: 5 })
  app.memory.forget(m.id)
  assert.doesNotMatch(store.get(cena.id)!.content, /frutos secos/)
  assert.ok(!store.events(cena.id).some((e) => JSON.stringify(e).includes('frutos secos')), 'the ledger entries that quoted it are gone')
  app.memory.forget(ana.id)
  assert.equal(store.get(regalo.id), undefined, 'its description said it: the whole skill goes')
  assert.equal(count(app, 'skill_events', 'skill_id = ?', regalo.id), 0)
  assert.equal(count(app, 'skill_tombstones', 'agent_id = ?', agent.id), 1)
  app.db.close()
})

test('habilidades: export carries each SKILL.md as written; dismissing an agent takes its skills, ledger and tombstones', async () => {
  const { app, agent } = setup()
  const other = app.agents.create({ template: 'shopping', provider: 'fake-priv', model: 'm' } as any)
  const content = skillMd('resumir-correo', 'Cuando pida un resumen del correo. Formato.')
  learn(app, agent, [{ action: 'create', name: 'resumir-correo', content }])
  learn(app, agent, [{ action: 'write_file', name: 'resumir-correo', file_path: 'templates/correo.md', file_content: 'Hola:' }])
  const out = exportData(app.db) as any
  assert.equal(out.skills.length, 1)
  assert.equal(out.skills[0].skillMd, content)
  assert.deepEqual(out.skills[0].files, { 'templates/correo.md': 'Hola:' })
  assert.deepEqual(out.skills[0].versions.map((v: any) => v.action), ['create', 'write_file'])
  for (const k of ['agentId', 'name', 'state', 'pinned', 'origin', 'useCount', 'lastUsedAt', 'createdAt', 'updatedAt']) assert.ok(k in out.skills[0], k)

  learn(app, other, [{ action: 'create', name: 'devolver-pedido', content: skillMd('devolver-pedido', 'Cuando quiera devolver algo comprado.') }])
  learn(app, other, [{ action: 'create', name: 'borrada', content: skillMd('borrada', 'Cuando toque.') }])
  deleteAsShe(app, app.skills.store.live(other.id, 'borrada')!)
  app.agents.archive(other.id)
  for (const table of ['skills', 'skill_events', 'skill_tombstones']) assert.equal(count(app, table, 'agent_id = ?', other.id), 0, table)
  assert.equal(count(app, 'skills', 'agent_id = ?', agent.id), 1, 'the others keep theirs')
  app.db.close()
})

test('habilidades: the ledger keeps before and after, and keeps 30 entries', async () => {
  const { app, agent } = setup()
  const store = app.skills.store
  learn(app, agent, [{ action: 'create', name: 'contar', content: skillMd('contar', 'Cuando cuente algo. Números.', 'Paso 0.') }])
  const s = store.live(agent.id, 'contar')!
  for (let i = 1; i <= 34; i++) learn(app, agent, [{ action: 'patch', name: 'contar', old_string: `Paso ${i - 1}.`, new_string: `Paso ${i}.` }])
  const events = store.events(s.id)
  assert.equal(events.length, 30)
  for (const e of events) {
    assert.ok(e.before && e.after, 'each write keeps both')
    assert.ok(e.before.content !== e.after.content)
  }
  app.db.close()
})
