import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { request } from 'node:http'
import { connect, type Socket } from 'node:net'

/*
 * Before Faro's main process, keep-awake or the agents' browser send a token to 127.0.0.1:<port>, the server at the
 * other end proves it is Faro's, on the very connection the token will then travel over: GET
 * /api/health?challenge=<nonce> must answer proof.desktop = base64url(HMAC-SHA256(adminToken, "faro-health:v1:" +
 * nonce)), which only the server this app started (it got the admin token over IPC) can compute
 * (server/src/api/auth.ts healthProof). A process that grabbed the port while Faro's server restarted gets the
 * challenge, which carries nothing secret, and nothing else. faro-tsnet does the same with its proxy key
 * (native/tsnet/upstream.go).
 *
 * No Electron import here: the desktop tests run it against a real local server and a squatter.
 */

/** The server's answer to a challenge (server/src/api/auth.ts healthProof). */
export function healthProof(key: string, nonce: string): string {
  return createHmac('sha256', key).update(`faro-health:v1:${nonce}`).digest('base64url')
}

export class NotFaro extends Error {}

const MAX = 64 * 1024

/**
 * One HTTP/1.1 response at the start of `buf`: null while incomplete; throws when malformed. `length` is how many
 * bytes it took (a well-behaved server sends nothing after it).
 */
export function parseResponse(buf: Buffer): { status: number; close: boolean; body: Buffer; length: number } | null {
  const end = buf.indexOf('\r\n\r\n')
  if (end < 0) {
    if (buf.length > MAX) throw new NotFaro('cabeceras demasiado largas')
    return null
  }
  const lines = buf.subarray(0, end).toString('latin1').split('\r\n')
  const status = /^HTTP\/1\.1 (\d{3})(?: |$)/.exec(lines[0] ?? '')
  if (!status) throw new NotFaro('respuesta no HTTP/1.1')
  const headers = new Map<string, string>()
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':')
    if (i <= 0) throw new NotFaro('cabecera inválida')
    const name = line.slice(0, i).trim().toLowerCase()
    if (headers.has(name) && (name === 'content-length' || name === 'transfer-encoding')) throw new NotFaro('cabecera repetida')
    headers.set(name, line.slice(i + 1).trim())
  }
  const close = /(^|,)\s*close\s*(,|$)/i.test(headers.get('connection') ?? '')
  let at = end + 4
  const te = headers.get('transfer-encoding')
  if (te !== undefined) {
    if (te.toLowerCase() !== 'chunked' || headers.has('content-length')) throw new NotFaro('codificación inesperada')
    const parts: Buffer[] = []
    for (;;) {
      const eol = buf.indexOf('\r\n', at)
      if (eol < 0) return null
      const size = Number.parseInt(buf.subarray(at, eol).toString('latin1').split(';')[0]!.trim(), 16)
      if (!Number.isInteger(size) || size < 0 || size > MAX) throw new NotFaro('trozo inválido')
      at = eol + 2
      if (size === 0) {
        if (buf.length < at + 2) return null
        if (buf.subarray(at, at + 2).toString('latin1') !== '\r\n') throw new NotFaro('fin de trozos inválido')
        return { status: Number(status[1]), close, body: Buffer.concat(parts), length: at + 2 }
      }
      if (buf.length < at + size + 2) return null
      parts.push(buf.subarray(at, at + size))
      at += size
      if (buf.subarray(at, at + 2).toString('latin1') !== '\r\n') throw new NotFaro('trozo inválido')
      at += 2
    }
  }
  const cl = headers.get('content-length')
  if (cl === undefined || !/^\d{1,6}$/.test(cl)) throw new NotFaro('sin longitud')
  const length = Number(cl)
  if (length > MAX) throw new NotFaro('respuesta demasiado larga')
  if (buf.length < at + length) return null
  return { status: Number(status[1]), close, body: buf.subarray(at, at + length), length: at + length }
}

/**
 * A connection to the local server that has proved, before anything else is sent on it, that the server holds `key`
 * (the admin token). Rejects with NotFaro otherwise, and the connection is closed. The answer is read to its end, so
 * the socket is ready for the request that carries a token.
 */
export function provenSocket(port: number, key: string, o: { host?: string; timeoutMs?: number } = {}): Promise<Socket> {
  const host = o.host ?? '127.0.0.1'
  return new Promise((resolve, reject) => {
    const nonce = randomBytes(24).toString('base64url')
    const socket = connect({ host, port })
    let buf = Buffer.alloc(0)
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      socket.off('connect', onConnect)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    const fail = (why: string) => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(new NotFaro(`El servidor en ${host}:${port} no demostró ser el de Faro (${why})`))
    }
    const timer = setTimeout(() => fail('tiempo agotado'), o.timeoutMs ?? 5000)
    const onConnect = () => socket.write(`GET /api/health?challenge=${nonce} HTTP/1.1\r\nHost: ${host}:${port}\r\nAccept: application/json\r\nConnection: keep-alive\r\n\r\n`)
    const onError = (e: Error) => fail(e.message)
    const onClose = () => fail('cerró la conexión')
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      let r: ReturnType<typeof parseResponse>
      try {
        r = parseResponse(buf)
      } catch (e) {
        return fail((e as Error).message)
      }
      if (!r) return
      // One answer, kept open, nothing after it: anything else is not Faro's server.
      if (r.length !== buf.length) return fail('respondió de más')
      if (r.status !== 200 || r.close) return fail(`respuesta ${r.status}`)
      let proof: unknown
      try {
        proof = JSON.parse(r.body.toString('utf8'))?.proof?.desktop
      } catch {}
      const want = Buffer.from(healthProof(key, nonce))
      const got = Buffer.from(typeof proof === 'string' ? proof : '')
      if (got.length !== want.length || !timingSafeEqual(got, want)) return fail('prueba incorrecta')
      settled = true
      cleanup()
      resolve(socket)
    }
    socket.on('connect', onConnect)
    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
  })
}

/** One HTTP request on a connection that already proved itself (provenSocket); the server closes it afterwards. */
export function requestOn(socket: Socket, o: { port: number; method: string; path: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { ...o.headers, ...(o.body !== undefined ? { 'content-length': Buffer.byteLength(o.body) } : {}) }
    // No agent: this request goes on this socket and no other.
    const req = request({ host: '127.0.0.1', port: o.port, method: o.method, path: o.path, headers, createConnection: () => socket })
    req.setTimeout(o.timeoutMs ?? 300_000, () => req.destroy(new Error('El servidor de Faro no respondió a tiempo')))
    req.on('response', (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(o.body)
  })
}
