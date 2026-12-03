import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createElement, type ComponentType } from 'react'
import { FakeElement, FakeEvent, installDom, settle } from './support/dom.ts'
import { typeInto, valueOf, withFields } from './support/fields.ts'
import { withWindowAsks } from './support/window.ts'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../../server/src/app.ts')
const { Auth } = await import('../../server/src/api/auth.ts')
const { createApi } = await import('../../server/src/api/http.ts')
const { attachSockets } = await import('../../server/src/api/ws.ts')
const { PROVIDERS } = await import('../../server/src/providers/catalog.ts')

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return 'http://127.0.0.1:' + address.port
}

async function until(check: () => boolean, description: string) {
  const deadline = Date.now() + 7000
  while (!check()) {
    assert.ok(Date.now() < deadline, description)
    await settle(10)
  }
}

test('a paired iPhone loses the HTTP receipt after SQLite commits; retry preserves the other task and its draft', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'faro-mobile-receipt-'))
  const app = new App({ dataDir: folder })
  const result = 'Resultado sintético: cuatro piezas.'
  let executions = 0
  const provider = {
    id: 'qa-mobile-receipt', label: 'QA', description: 'Local fixture', auth: 'none' as const, defaultBaseUrl: 'http://unused.invalid', cacheStrategy: '',
    async models() { return [{ id: 'fixture', tools: true, vision: false }] },
    async *chat(req: { messages: unknown[] }) {
      const assignment = JSON.stringify(req.messages.at(-1)).includes('[Encargo en segundo plano')
      if (assignment) executions++
      yield { type: 'done' as const, finishReason: 'stop', message: { role: 'assistant' as const, content: assignment ? result : '{}' }, usage: { input: 1, output: 1, cachedInput: 0 } }
    },
  }
  PROVIDERS.push(provider)
  t.after(async () => {
    await app.stop()
    PROVIDERS.splice(PROVIDERS.indexOf(provider), 1)
    rmSync(folder, { recursive: true, force: true })
  })
  await app.providers.configure(provider.id, { enabled: true })
  const main = app.agents.create({ template: 'main', role: 'main', provider: provider.id, model: 'fixture', reasoning: 'off' })
  const trunk = app.branches.ensureTrunk(main.id)
  const other = app.tasks.create({ agentId: main.id, originConversationId: trunk, title: 'Restaurar el marco', instructions: 'Revisar la pintura',
    schedule: { type: 'once', at: new Date(Date.now() + 86_400_000).toISOString() } })
  const auth = new Auth(app.db, { admin: crypto.randomUUID(), strong: crypto.randomUUID(), bridge: crypto.randomUUID() })
  const pairing = auth.completePairing({ secret: auth.startPairing().secret, name: 'Móvil de prueba', platform: 'ios' }, 'loopback')
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const upstream = createServer((req, res) => void handle(req, res))
  const base = await listen(upstream)
  // Only this POST passes through the gate. GETs, WebSocket and navigation stay live throughout.
  const deliveries: { body: { requestId: string; text: string }; reply: { messageId: string; duplicate?: boolean; task: { id: string; conversationId: string } } }[] = []
  let cutConnection!: () => void
  const mayCut = new Promise<void>(resolve => { cutConnection = resolve })
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/faro/messages') return void handle(req, res)
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = Buffer.concat(chunks).toString()
    try {
      const response = await fetch(base + req.url, { method: 'POST', body, headers: { authorization: req.headers.authorization!, 'content-type': 'application/json' } })
      const reply = await response.text()
      deliveries.push({ body: JSON.parse(body), reply: JSON.parse(reply) })
      if (deliveries.length === 1) {
        await mayCut
        req.socket.destroy()
      } else {
        res.writeHead(response.status, { 'content-type': 'application/json' }).end(reply)
      }
    } catch { res.destroy() }
  })
  const sockets = attachSockets(server, app, auth)
  const publicBase = await listen(server)
  t.after(() => {
    cutConnection()
    sockets.close()
    for (const listener of [server, upstream]) { listener.closeAllConnections(); listener.close() }
  })
  const read = new DatabaseSync(join(folder, 'faro.db'), { readOnly: true })
  t.after(() => read.close())

  const page = installDom()
  withFields(page)
  withWindowAsks(page)
  const location = { search: '', pathname: '/', hash: '', href: 'capacitor://localhost/', origin: 'capacitor://localhost' }
  const saved = new Map<string, string>()
  const storage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => { saved.set(key, value) },
    removeItem: (key: string) => { saved.delete(key) },
    key: (index: number) => [...saved.keys()][index] ?? null,
    get length() { return saved.size },
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  Object.assign(globalThis, { location, HTMLTextAreaElement: FakeElement, CustomEvent: FakeEvent, webkit: { messageHandlers: { bridge: {} } } })
  Object.assign(page.window, { location, innerWidth: 402, innerHeight: 874 })
  Object.assign(FakeElement.prototype, { scrollTo() {} })
  const bundle = await build({ stdin: { contents: "import '../src/App.tsx'; export * from './support/chat-view.ts'", resolveDir: fileURLToPath(new URL('.', import.meta.url)), loader: 'ts' }, bundle: true, write: false,
    platform: 'node', format: 'cjs', jsx: 'automatic', external: ['react', 'react-dom', 'react/jsx-runtime'], loader: { '.css': 'empty' },
    define: { 'import.meta.env.DEV': 'false', 'import.meta.env': '{"DEV":false,"PROD":true}' } })
  const module = { exports: {} as typeof import('./support/chat-view.ts') }
  new Function('require', 'module', 'exports', bundle.outputFiles[0]!.text)(createRequire(new URL('../package.json', import.meta.url)), module, module.exports)
  const ui = module.exports
  assert.equal(ui.platform, 'mobile')
  const client = new ui.FaroClient({ baseUrl: publicBase, token: pairing.token })
  const received: string[] = []
  const request = client.request.bind(client)
  client.request = async <T>(...args: Parameters<typeof request>) => {
    const response = await request<T>(...args)
    if (args[0] === 'POST' && args[1] === '/api/faro/messages') received.push((response as { messageId: string }).messageId)
    return response
  }
  ui.attachClient(client)
  t.after(() => ui.detachClient())
  await until(() => ui.getState().conn === 'online' && ui.getState().agents.some(a => a.id === main.id), 'paired client receives real state')
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(page.document.body as unknown as Element)
  root.render(createElement(ui.Faro as ComponentType<{ active?: boolean }>, { active: true }))
  t.after(() => root.unmount())
  const field = () => page.document.body.querySelector('textarea')
  await until(() => !!field() && !field()!.hasAttribute('disabled') && !!ui.getState().messages[trunk], 'trunk opens')
  const command = 'Prepara en segundo plano un inventario del taller.'
  typeInto(field()!, command)
  await settle()
  assert.equal(ui.readDraft('trunk:' + main.id), command)
  page.document.body.querySelector('form.composer')!.dispatchEvent(new FakeEvent('submit', { bubbles: true, cancelable: true }))
  await until(() => deliveries.length === 1, 'Mac accepted the first POST')
  const first = deliveries[0]!
  assert.ok(first.reply.task?.id, 'the producer returned a task receipt')
  assert.equal(first.body.text, command)
  const id = first.reply.task.conversationId
  // Another connection already sees the committed rows while the HTTP client still has zero reply bytes.
  const rows = () => read.prepare('SELECT id, conversation_id FROM messages WHERE content=?').all(command)
  assert.deepEqual(rows().map(r => [r.id, r.conversation_id]), [[first.reply.messageId, id]])
  assert.notEqual(id, trunk)
  assert.notEqual(id, other.conversationId)
  ui.requestConversation(main.id, other.conversationId!)
  await until(() => !!ui.getState().messages[other.conversationId!] && !!field() && !field()!.hasAttribute('disabled'), 'other task opens while the receipt is pending')
  const otherDraft = 'Revisar la esquina del marco.'
  typeInto(field()!, otherDraft)
  await until(() => ui.readDraft(other.conversationId!) === otherDraft, 'a new draft belongs to the other task')
  assert.deepEqual(received, [], 'the first committed acknowledgement never reached the client')
  cutConnection()
  await until(() => received.length === 1 && deliveries.length === 2 && !!ui.getState().messages[id]?.some(m => m.id === first.reply.messageId || m.storedId === first.reply.messageId), 'the store reconciles the replay in its task')
  await settle()
  assert.deepEqual(received, [first.reply.messageId])
  const replay = deliveries[1]!
  assert.ok(first.body.requestId)
  assert.deepEqual(replay.body, first.body)
  assert.equal(replay.reply.duplicate, true)
  assert.equal(replay.reply.messageId, first.reply.messageId)
  assert.deepEqual(replay.reply.task, first.reply.task)
  await until(() => app.tasks.get(first.reply.task.id).assignmentState === 'filed', 'the durable job files its single synthetic result')
  assert.equal(executions, 1)
  assert.equal(read.prepare('SELECT COUNT(*) AS n FROM tasks WHERE assignment_state IS NOT NULL').get()?.n, 1)
  assert.equal(rows().length, 1)
  assert.equal(read.prepare('SELECT COUNT(*) AS n FROM task_assignment_receipts WHERE message_id=?').get(first.reply.messageId)?.n, 1)
  assert.equal(read.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id=? AND content=?').get(id, result)?.n, 1)
  assert.equal(read.prepare('SELECT COUNT(*) AS n FROM messages WHERE content=?').get(result)?.n, 1)
  assert.equal(app.conversations.messages(other.conversationId!).length, 0)
  assert.ok(!ui.getState().messages[trunk]?.some(m => m.content === command))
  assert.equal(valueOf(field()!), otherDraft)
  ui.flushDrafts()
  assert.equal(ui.readDraft(other.conversationId!), otherDraft)
  assert.ok(saved.get('faro.draft.' + other.conversationId)?.includes(otherDraft))
  assert.equal(ui.readDraft('trunk:' + main.id), '')
  assert.equal(page.document.body.querySelector('.task-receipt'), null)
})
