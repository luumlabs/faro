import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { connect } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { dialLocal } from '../src/bridge-socket.ts'
import { provenSocket } from '../src/server-proof.ts'

/*
 * /api/bridge is reached by one client only: the desktop's Node socket (desktop/src/bridge-socket.ts), which sends no
 * Origin. Any upgrade that carries an Origin header is a web page; it is refused before anything is buffered (the
 * bridge accepts a 16 MB first message, which a page must never be able to make the server hold).
 */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../../server/src/app.ts')
const { Auth } = await import('../../server/src/api/auth.ts')
const { createApi } = await import('../../server/src/api/http.ts')
const { attachSockets } = await import('../../server/src/api/ws.ts')

const ADMIN = 'a'.repeat(32)
const BRIDGE = 'b'.repeat(32)

const cleanups: (() => void)[] = []
after(() => cleanups.forEach((c) => c()))

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-puente-'))
  const app = new App({ dataDir: dir })
  const auth = new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: BRIDGE })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server: Server = createServer((req, res) => void handle(req, res))
  const attached: WebSocket[] = []
  const received: number[] = []
  const bridge = { connected: false, watch() {}, attach: (ws: WebSocket) => { attached.push(ws); ws.on('message', (m) => received.push(String(m).length)) } }
  const sockets = attachSockets(server, { ...app, runtime: { running: () => [] }, bridge } as any, auth)
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
  const cleanup = () => { sockets.close(); server.closeAllConnections(); server.close(); app.db.close(); rmSync(dir, { recursive: true, force: true }) }
  cleanups.push(cleanup)
  return { port, attached, received, cleanup }
}

/** A raw upgrade request: what the server answers (the status line, or nothing when it just drops the socket) and how many bytes it read. */
function rawUpgrade(port: number, path: string, headers: Record<string, string>): Promise<{ answer: string; ended: boolean }> {
  return new Promise((resolve) => {
    const sock = connect({ host: '127.0.0.1', port })
    let answer = ''
    sock.on('connect', () => {
      const h = Object.entries({ Host: `127.0.0.1:${port}`, Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13', ...headers })
      sock.write(`GET ${path} HTTP/1.1\r\n${h.map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`)
    })
    sock.on('data', (d) => (answer += d.toString('latin1')))
    sock.on('error', () => {})
    sock.on('close', () => resolve({ answer, ended: true }))
    setTimeout(() => { sock.destroy() }, 1500)
  })
}

test('bridge: the desktop\'s own client (proven socket, no Origin) connects, authenticates and sends large messages', async () => {
  const s = await setup()
  const proven = await provenSocket(s.port, ADMIN)
  const ws = dialLocal(s.port, '/api/bridge', proven)
  const ready = await new Promise<string>((resolve) => {
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: BRIDGE })))
    ws.on('message', (m) => JSON.parse(String(m)).type === 'ready' && resolve('ready'))
    ws.on('close', (c) => resolve(`closed ${c}`))
    ws.on('error', () => resolve('refused'))
  })
  assert.equal(ready, 'ready')
  assert.equal(s.attached.length, 1)
  // A screenshot-sized answer (a few MB) is still read after authenticating: only the pre-auth surface changed.
  ws.send(JSON.stringify({ id: 'x', result: 'a'.repeat(3 * 1024 * 1024) }))
  for (let i = 0; i < 40 && !s.received.length; i++) await new Promise((r) => setTimeout(r, 50))
  assert.ok(s.received[0] > 3 * 1024 * 1024)
  ws.close()
})

test('bridge: a page (any Origin, "null" included) gets no socket, so nothing it sends is buffered', async () => {
  const s = await setup()
  for (const origin of ['null', 'https://evil.example', 'http://127.0.0.1:5174', 'capacitor://localhost', 'file://']) {
    const r = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${s.port}/api/bridge`, { headers: { origin }, maxPayload: 32 * 1024 * 1024 })
      ws.on('open', () => {
        // What a page would do: a first message of 16 MB before authenticating.
        ws.send(JSON.stringify({ type: 'auth', token: 'x'.repeat(16 * 1024 * 1024 - 100) }))
        resolve('open')
      })
      ws.on('error', () => resolve('refused'))
      ws.on('close', () => resolve('closed'))
    })
    assert.equal(r, 'refused', origin)
  }
  // At the HTTP level: the upgrade is dropped without a 101 or any answer, and nothing was ever attached.
  const raw = await rawUpgrade(s.port, '/api/bridge', { Origin: 'null' })
  assert.equal(raw.answer, '')
  assert.equal(s.attached.length, 0)
  // The same upgrade without an Origin is accepted (101): the refusal is the header, not the path.
  const ok = await rawUpgrade(s.port, '/api/bridge', {})
  assert.match(ok.answer, /^HTTP\/1\.1 101 /)
})

test('bridge: events keeps accepting the apps (Origin «null» file:// page, capacitor://)', async () => {
  const s = await setup()
  for (const origin of ['null', 'capacitor://localhost', 'file://']) {
    const r = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${s.port}/api/events`, { headers: { origin } })
      ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: ADMIN })))
      ws.on('message', (m) => JSON.parse(String(m)).type === 'ready' && (ws.close(), resolve('ready')))
      ws.on('error', () => resolve('refused'))
    })
    assert.equal(r, 'ready', origin)
  }
})
