import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, get, request } from 'node:http'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { randomBytes, randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import { App } from '../src/app.ts'
import { Auth } from '../src/api/auth.ts'
import { createApi } from '../src/api/http.ts'
import { attachSockets } from '../src/api/ws.ts'
import { attachLocalChat } from '../src/headless/base.ts'

const origin = 'faro-app://localhost'
const key = () => randomBytes(32).toString('hex')

test('a Linux window uses the ordinary chat API and event stream with a connection-bound credential', { timeout: 15000 }, async t => {
  const base = randomUUID()
  const dir = mkdtempSync(join(tmpdir(), 'faro-window-'))
  const socketPath = join(dir, 'owner.sock')
  const app = new App({ dataDir: dir })
  const strong = key()
  const auth = new Auth(app.db, { admin: key(), strong, bridge: key(), proxy: key() })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const api = createServer((req, res) => {
    if (req.url === '/test/principal') return res.end(JSON.stringify(auth.authenticate(req)))
    void handle(req, res)
  })
  const events = attachSockets(api, app, auth)
  const owner = createServer()
  attachLocalChat(owner, api, auth, base)
  t.after(async () => {
    events.close()
    api.closeAllConnections()
    await Promise.all([api, owner].map(s => new Promise<void>(done => s.close(() => done()))))
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await Promise.all([new Promise<void>(done => api.listen(0, '127.0.0.1', done)), new Promise<void>(done => owner.listen(socketPath, done))])
  const url = 'http://127.0.0.1:' + (api.address() as { port: number }).port
  const windowKey = key()
  const connect = (grant = windowKey, identity = base) => new Promise<Socket>((resolve, reject) => {
    const req = request({ socketPath, path: '/local-chat', method: 'CONNECT', agent: false,
      headers: { 'X-Faro-Window': grant, 'X-Faro-Base': identity } })
    req.on('error', reject)
    req.once('connect', (res, stream) => res.statusCode === 200 ? resolve(stream as Socket) : reject(new Error('Local window refused')))
    req.end()
  })
  const read = (path: string, socket: Socket, token: string) => new Promise<{ body: string; status: number; origin?: string }>((resolve, reject) => {
    const req = get(url + path, { createConnection: () => socket, headers: {
      connection: 'close', origin, authorization: 'Bearer ' + token, 'X-Faro-Strong': strong,
    } }, res => {
      let body = ''
      res.setEncoding('utf8').on('data', data => { body += data }).on('end', () => resolve({
        body, status: res.statusCode!, origin: res.headers['access-control-allow-origin'],
      }))
    })
    req.once('error', reject)
  })
  const state = await read('/api/state', await connect(), windowKey)
  assert.equal(state.status, 200)
  assert.equal(state.origin, origin)
  assert.ok(Array.isArray(JSON.parse(state.body).agents))
  const principal = await read('/test/principal', await connect(), windowKey)
  assert.deepEqual(JSON.parse(principal.body), { who: { kind: 'desktop', strong: false } })
  assert.equal((await read('/api/state', await connect(key()), windowKey)).status, 401)
  assert.equal((await read('/api/state', await connect(), '')).status, 401)
  const ordinary = await fetch(url + '/api/state', { headers: { origin, Authorization: 'Bearer ' + windowKey } })
  assert.equal(ordinary.status, 401)
  assert.equal(ordinary.headers.get('access-control-allow-origin'), null)
  await assert.rejects(connect(windowKey, randomUUID()))
  const stream = await connect()
  const ws = new WebSocket(url.replace('http:', 'ws:') + '/api/events', { origin, createConnection: () => stream })
  t.after(() => ws.terminate())
  await once(ws, 'open')
  const ready = once(ws, 'message')
  ws.send(JSON.stringify({ type: 'auth', token: windowKey }))
  assert.equal(JSON.parse(String((await ready)[0])).type, 'ready')
  const closed = once(ws, 'close')
  ws.close()
  await closed
})
