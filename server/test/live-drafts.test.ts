import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LiveDrafts } from '../src/api/live-drafts.ts'
import type { FaroEvent } from '../src/bus.ts'

const delta = (conversationId: string, messageId: string, kind: string, delta: string) => ({ type: 'message.delta', conversationId, messageId, agentId: 'agt', kind, delta }) as unknown as FaroEvent

test('ready carries the reply in flight whole: an app that connects mid-reply does not start from a hole', () => {
  const d = new LiveDrafts()
  d.note(delta('c1', 'm1', 'reasoning', 'pienso '))
  d.note(delta('c1', 'm1', 'text', 'Hola, '))
  d.note(delta('c1', 'm1', 'text', 'Marta.'))
  d.note(delta('c1', 'm1', 'tool_call', 'web_search'))
  d.note(delta('c1', 'm1', 'retry', 'Reconectando…'))
  assert.deepEqual(d.snapshot(), { c1: { messageId: 'm1', text: 'Hola, Marta.', reasoning: 'pienso ', tools: ['web_search'] } })
})

test('a new reply in the same conversation starts clean; other conversations are not touched', () => {
  const d = new LiveDrafts()
  d.note(delta('c1', 'm1', 'text', 'uno'))
  d.note(delta('c2', 'x1', 'text', 'otro chat'))
  d.note(delta('c1', 'm2', 'text', 'dos'))
  assert.equal(d.snapshot().c1?.text, 'dos')
  assert.equal(d.snapshot().c1?.messageId, 'm2')
  assert.equal(d.snapshot().c2?.text, 'otro chat')
})

test('a draft ends when its message is saved or its run finishes, and only then', () => {
  const d = new LiveDrafts()
  d.note(delta('c1', 'm1', 'text', 'uno'))
  // Another message of the conversation (her own, a tool result) does not end the reply being written.
  d.note({ type: 'message.created', message: { id: 'other', conversationId: 'c1' } } as unknown as FaroEvent)
  assert.equal(d.snapshot().c1?.text, 'uno')
  d.note({ type: 'message.created', message: { id: 'm1', conversationId: 'c1' } } as unknown as FaroEvent)
  assert.deepEqual(d.snapshot(), {})
  d.note(delta('c1', 'm2', 'text', 'dos'))
  d.note({ type: 'run.finished', conversationId: 'c1', agentId: 'agt', runId: 'r' } as unknown as FaroEvent)
  assert.deepEqual(d.snapshot(), {})
})

test('the snapshot is a copy: what an app is sent does not change under it, and odd events are ignored', () => {
  const d = new LiveDrafts()
  d.note(delta('c1', 'm1', 'tool_call', 'a'))
  const s = d.snapshot()
  d.note(delta('c1', 'm1', 'tool_call', 'b'))
  assert.deepEqual(s.c1?.tools, ['a'])
  d.note({ type: 'message.delta', conversationId: 7, messageId: null, kind: 'text', delta: 'x' } as unknown as FaroEvent)
  d.note({ type: 'message.created' } as unknown as FaroEvent)
  assert.deepEqual(Object.keys(d.snapshot()), ['c1'])
})

test('the events socket sends the reply in flight with ready: an app that connects mid-reply gets it whole', async () => {
  process.env.FARO_SECRETS = 'file'
  const { App } = await import('../src/app.ts')
  const { Auth } = await import('../src/api/auth.ts')
  const { attachSockets } = await import('../src/api/ws.ts')
  const { bus } = await import('../src/bus.ts')
  const { default: WebSocket } = await import('ws')
  const dir = mkdtempSync(join(tmpdir(), 'faro-drafts-'))
  const app = new App({ dataDir: dir })
  const ADMIN = 'a'.repeat(32)
  const auth = new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32) })
  const server = createServer()
  const sockets = attachSockets(server, { ...app, runtime: { running: () => [] }, bridge: { connected: false, watch() {}, attach() {} } } as any, auth)
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
  const clients: { close(): void }[] = []
  try {
    // A reply is being written before any app is connected: the socket layer has to be listening to the bus on its own.
    bus.publish(delta('c1', 'm1', 'text', 'Hola, ') as any)
    bus.publish(delta('c1', 'm1', 'text', 'Marta.') as any)
    const ready = await new Promise<any>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`)
      clients.push(ws)
      ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: ADMIN })))
      ws.on('message', (m) => { const e = JSON.parse(String(m)); if (e.type === 'ready') resolve(e) })
      ws.on('close', (code) => reject(new Error(`closed ${code} before ready`)))
      ws.on('error', reject)
    })
    assert.deepEqual(ready.drafts, { c1: { messageId: 'm1', text: 'Hola, Marta.', reasoning: '', tools: [] } })
  } finally {
    clients.forEach((c) => c.close())
    sockets.close()
    server.closeAllConnections()
    server.close()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
