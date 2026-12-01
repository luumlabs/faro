import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { createServer as createTcpServer, type AddressInfo } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { healthProof, NotFaro, parseResponse, provenSocket, requestOn } from '../src/server-proof.ts'
import { staysFalse, waitFor } from '../../server/test/support/wait.ts'

/*
 * Before a token goes to 127.0.0.1:<port>, the server there proves on that same connection that it holds the admin
 * token (src/server-proof.ts, server/src/api/auth.ts healthProof). Faro's server passes; a squatter on the port
 * gets the challenge and nothing else.
 */

const KEY = 'admin-token-of-this-launch'

/** A stand-in for Faro's server: /api/health answers challenges like server/src/api/http.ts, the rest needs the token. */
function faroLike(key: string) {
  const seen: { path: string; auth?: string; conn: number }[] = []
  const conns = new WeakMap<object, number>()
  let n = 0
  const conn = (req: IncomingMessage) => {
    if (!conns.has(req.socket)) conns.set(req.socket, ++n)
    return conns.get(req.socket)!
  }
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    seen.push({ path: url.pathname, auth: req.headers.authorization, conn: conn(req) })
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/api/health') {
      const nonce = url.searchParams.get('challenge')
      return send(200, { ok: true, name: 'Faro', ...(nonce ? { proof: { desktop: healthProof(key, nonce) } } : {}) })
    }
    if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: 'no' })
    send(200, { state: 'ok' })
  })
  const wss = new WebSocketServer({ noServer: true })
  const frames: { data: string; conn: number }[] = []
  server.on('upgrade', (req, socket, head) => {
    const c = conn(req)
    seen.push({ path: req.url ?? '', conn: c })
    wss.handleUpgrade(req, socket, head, (ws) => ws.on('message', (d) => frames.push({ data: String(d), conn: c })))
  })
  return { server, seen, frames }
}

const listen = (server: Server | ReturnType<typeof createTcpServer>) => new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)))

describe('the server proves it is Faro’s before any token is sent', () => {
  test("Faro's server: the request with the token goes on the very connection that proved itself", async () => {
    const f = faroLike(KEY)
    const port = await listen(f.server)
    const socket = await provenSocket(port, KEY)
    const res = await requestOn(socket, { port, method: 'GET', path: '/api/state', headers: { authorization: `Bearer ${KEY}` } })
    assert.equal(res.status, 200)
    assert.deepEqual(JSON.parse(res.text), { state: 'ok' })
    assert.deepEqual(
      f.seen.map((s) => [s.path, s.conn]),
      [
        ['/api/health', 1],
        ['/api/state', 1],
      ],
    )
    f.server.close()
  })

  test('the WebSocket (keep-awake, the agents’ bridge) is upgraded on the proven connection too', async () => {
    const f = faroLike(KEY)
    const port = await listen(f.server)
    const socket = await provenSocket(port, KEY)
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`, { createConnection: () => socket })
    await new Promise<void>((r) => ws.on('open', () => r()))
    ws.send(JSON.stringify({ type: 'auth', token: KEY }))
    await waitFor(() => f.frames.length >= 1, { what: 'the auth frame to reach the server' })
    // And nothing after it: a second frame (another token, a leaked one) would come a moment later.
    await staysFalse(() => f.frames.length > 1, 100, 'a second frame')
    assert.deepEqual(f.frames, [{ data: JSON.stringify({ type: 'auth', token: KEY }), conn: 1 }])
    assert.deepEqual(
      f.seen.map((s) => s.conn),
      [1, 1],
    )
    ws.terminate()
    f.server.close()
  })

  test('a squatter on the port (another key) fails the proof and never sees a token', async () => {
    const squatter = faroLike('something-else')
    const port = await listen(squatter.server)
    await assert.rejects(provenSocket(port, KEY), NotFaro)
    assert.deepEqual(
      squatter.seen.map((s) => s.path),
      ['/api/health'],
    )
    assert.ok(squatter.seen.every((s) => !s.auth))
    squatter.server.close()
  })

  test('no proof, garbage, extra bytes, a closed connection or silence: all refused', async () => {
    const answers = [
      'HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{"ok":true}',
      'not http at all\r\n\r\n',
      'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}HTTP/1.1 200 OK\r\n',
      'HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}',
      null, // closes without answering
      '', // says nothing
    ]
    for (const answer of answers) {
      const tcp = createTcpServer((s) => {
        s.once('data', () => {
          if (answer === null) return s.destroy()
          if (answer) s.write(answer)
        })
        s.on('error', () => undefined)
      })
      const port = await listen(tcp)
      await assert.rejects(provenSocket(port, KEY, { timeoutMs: 300 }), NotFaro, String(answer))
      tcp.close()
    }
  })

  test('nothing listening: refused, nothing sent', async () => {
    const tcp = createTcpServer()
    const port = await listen(tcp)
    tcp.close()
    await new Promise((r) => setTimeout(r, 20))
    await assert.rejects(provenSocket(port, KEY, { timeoutMs: 500 }), NotFaro)
  })

  test('the answer is read whole, with a length or in chunks', () => {
    const cl = parseResponse(Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 4\r\n\r\nnull'))!
    assert.deepEqual([cl.status, cl.close, cl.body.toString()], [200, false, 'null'])
    const chunked = parseResponse(Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n'))!
    assert.equal(chunked.body.toString(), '{}')
    assert.equal(parseResponse(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc')), null)
    assert.throws(() => parseResponse(Buffer.from('HTTP/1.1 200 OK\r\n\r\n')), NotFaro)
  })
})
