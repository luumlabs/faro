// An app that comes back after a gap learns when each turn at work began, and whose it is, from what it reads on its
// return (GET /api/state) and from the socket's first word (`ready`): its clock counts from there, also for a turn that
// began while it was away (audit of 1 Dec 2026, «cliente» #5: it counted from the turn before, or showed no clock).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { attachSockets } = await import('../src/api/ws.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { bus } = await import('../src/bus.ts')

const ADMIN = 'a'.repeat(32)
PROVIDERS.push({
  id: 'fake-inicio', label: 'Fake', auth: 'none', defaultBaseUrl: 'http://fake.invalid', description: '', cacheStrategy: '',
  // A turn that stays at work until it is stopped.
  async *chat(req: any) {
    await new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(req.signal.reason ?? new Error('aborted')), { once: true }))
  },
  async models() { return [{ id: 'm', tools: true, vision: false }] },
} as any)

/** What each test leaves open, closed in order once it is done (its turn stopped before the database goes). */
const closing: (() => unknown)[] = []
after(async () => {
  for (const close of closing) await close()
})

test('what an app reads on its return says when each turn at work began, and whose it is', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-inicio-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const auth = new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: 'k'.repeat(43) })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const sockets = attachSockets(server, app, auth, { authWindowMs: 2000 })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as { port: number }).port
  const finished = async (id: string) => {
    for (let i = 0; i < 400 && app.runtime.isRunning(id); i++) await new Promise((r) => setTimeout(r, 5))
  }

  const main = app.agents.main() ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-inicio', model: 'm', reasoning: 'off' } as any)
  app.agents.update(main.id, { provider: 'fake-inicio', model: 'm', reasoning: 'off' } as any)
  const c = app.conversations.create(main.id)
  const started = new Promise<any>((resolve) => {
    const off = bus.subscribe((e: any) => {
      if (e.type === 'run.started' && e.conversationId === c.id) {
        off()
        resolve(e)
      }
    })
  })
  app.runtime.send(c.id, { text: 'Busca vuelos a Lisboa para el viernes', source: 'iphone' })
  const run = await started
  closing.push(() => app.runtime.stop(c.id), () => finished(c.id), () => sockets.close(), () => server.close(), () => app.db.close(), () => rmSync(dir, { recursive: true, force: true }))

  const state = await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { authorization: `Bearer ${ADMIN}` } })).json()
  assert.deepEqual(state.running, [c.id])
  assert.equal(state.runStarts?.[c.id], run.startedAt, 'the same instant run.started said')

  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`)
  closing.unshift(() => ws.terminate())
  const ready = await new Promise<any>((resolve, reject) => {
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: ADMIN })))
    ws.on('message', (raw) => {
      const e = JSON.parse(String(raw))
      if (e.type === 'ready') resolve(e)
    })
    ws.on('error', reject)
  })
  assert.deepEqual(ready.running, [c.id])
  assert.equal(ready.runStarts?.[c.id], run.startedAt)
  assert.equal(ready.runningAgents?.[c.id], main.id, 'whose turn it is, before the snapshot is read')
})
