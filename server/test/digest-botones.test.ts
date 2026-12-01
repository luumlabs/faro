import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'

process.env.FARO_SECRETS = 'file'
const S = '../src'
const { App } = await import(S + '/app.ts')
const { Auth } = await import(S + '/api/auth.ts')
const { createApi } = await import(S + '/api/http.ts')
const { pushService } = await import(S + '/services/push.ts')
const A = await import(S + '/services/attention.ts')
const R = await import(S + '/services/rhythm.ts')

const ADMIN = 'a'.repeat(32)
const KEY = 'k'.repeat(43)
const viaTsnet = () => ({ 'x-faro-proxy-key': KEY, 'x-faro-tailnet-user': 'lupe@example.com', 'x-faro-tailnet-node': 'faro-iphone.tail1234.ts.net', 'x-faro-tailnet-addr': '100.64.0.7', 'x-faro-via': 'tailscale' })
const listen = (server: Server): Promise<number> => new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))

test('the morning digest question buttons reach the lock screen item', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-sk1-'))
  const app = new App({ dataDir: dir })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'm', reasoning: 'off' } as any)
  const chat = app.conversations.create(agent.id)
  let at = Date.now()
  const push = pushService(app, { clock: () => at, clearDelayMs: 50 })
  const handle = createApi(app, new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: KEY }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await listen(server)
  const call = async (method: string, path: string, o: any = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...o.headers }, body: o.body !== undefined ? JSON.stringify(o.body) : undefined })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
  const start = await call('POST', '/api/pair/start', { token: ADMIN, body: { mode: 'tailscale' } })
  const done = await call('POST', '/api/pair/complete', { headers: viaTsnet(), body: { secret: start.json.secret, name: 'iPhone', platform: 'ios' } })
  assert.equal(done.status, 200)
  const id = done.json.device.id
  app.notifications.markRead('all')
  push.sync(id) // register lock screen row
  at += 1000
  const sec = A.createAsk(app, {
    agentId: agent.id, originConversationId: chat.id, conversationId: chat.id, tainted: true, origin: 'background', foreground: false,
    question: 'Nuevo inicio de sesión en tu cuenta Google desde Lisboa: ¿fuiste tú?',
    why: 'Google avisó de un nuevo inicio de sesión.',
    options: [ { etiqueta: 'Revisar mi cuenta', entonces: 'Guiarla.' }, { etiqueta: 'Fui yo', entonces: 'Nada.' } ],
    nivel: 'resumen', asunto: 'google-login',
  } as any)
  const digest = A.sendDigest(app, { brief: { title: 'Tu día', body: 'Día ligero.' } })!
  assert.equal(digest.kind, 'digest')
  assert.ok(digest.ask?.id)
  at += 1000
  const items = push.sync(id).notices
  const d = items.find((x: any) => x.id === digest.id)
  assert.ok(d, 'the digest reaches the phone\'s lock screen list')
  assert.equal(d.ask?.id, digest.ask!.id, 'the digest carries its question\'s buttons')
  assert.deepEqual(d.ask.options.map((o: any) => o.label).slice(0, 2), ['Revisar mi cuenta', 'Fui yo'])
  assert.equal(d.tap.askId, digest.ask!.id)
  push.stop(); server.closeAllConnections(); server.close(); app.db.close(); rmSync(dir, { recursive: true, force: true })
})
