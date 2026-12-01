import { lookup } from 'node:dns/promises'
import { createServer, request, type IncomingMessage, type RequestOptions, type ServerResponse } from 'node:http'
import { connect, isIP, type LookupFunction, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { usableAnswers, type AddressCheck } from '../../shared/inside-address.ts'

/*
 * The agents' browser connects only to addresses Faro checked. Chromium resolves names on its own, so a check made
 * with another lookup can see a public address while Chromium connects to 127.0.0.1 or the router (DNS rebinding:
 * an attacker's name answers one thing, then the other). Every request of the agents' profiles goes through this
 * local proxy instead: it resolves the name once, refuses inside addresses, and connects only to the addresses it
 * checked. Plain http is forwarded; https and WebSockets are tunnelled (CONNECT), so TLS stays end to end.
 *
 * A name usually has several addresses (IPv6 and IPv4): all of them are checked, and the connection tries them in
 * turn (Happy Eyeballs), so a Mac on a network without IPv6 still reaches sites that publish an IPv6 address first.
 *
 * One exception, Faro's own: its Actual Budget on this Mac, at exactly 127.0.0.1 and the port Faro runs it on
 * (`ownLocal`, told by the server). Never a name (a name that answers 127.0.0.1 is still refused: rebinding), never
 * another port, never localhost or [::1]. Which pages may reach it (only its own) is agent-browser.ts's check.
 */

/** Why a connection was refused: an address inside this Mac or the local network, or a name that does not resolve. */
export type RefusedWhy = 'inside' | 'unresolved'

export interface ProxyOptions {
  /**
   * True for this Mac, the local network and the other inside ranges: by default the server's same check
   * (shared/inside-address.ts, which also knows the networks this Mac is on); tests pass their own.
   */
  isPrivate?: AddressCheck
  /** Names that never leave the Mac (localhost, .local…). */
  isLocalName?: (host: string) => boolean
  /** The resolver (tests pass their own). */
  resolve?: (host: string) => Promise<string[]>
  /**
   * Tests only (the unit tests and desktop/test/browser): where a checked address is really reached, so a stand-in
   * public address can lead to a test server on this Mac. The check itself always sees the address the name gave.
   */
  reach?: (ip: string) => string
  /** Told about each refusal (agent-browser.ts turns it into a clear error for the agent). */
  onRefused?: (host: string, why: RefusedWhy) => void
  /** Faro's own service on this Mac: true only for the literal 127.0.0.1 and the port Faro runs its Actual on. */
  ownLocal?: (host: string, port: number) => boolean
  /** How long an upstream connection may stay silent before it is dropped (default UPSTREAM_IDLE_MS; tests pass a short one). */
  upstreamIdleMs?: number
}

/**
 * A plain-http server that neither answers nor sends anything for this long is let go: an abandoned long-poll or a
 * server that accepts and never answers would otherwise hold a socket of Faro's main process for as long as it likes.
 * Long enough for a server-sent stream that only pings now and then.
 */
const UPSTREAM_IDLE_MS = 5 * 60_000

const defaultResolve = async (host: string) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address)

export class Refused extends Error {
  why: RefusedWhy
  constructor(why: RefusedWhy) {
    super(why)
    this.why = why
  }
}

/** Every address a connection to `host` may use (all of them public), or an error saying why there is none. */
export async function checkedAddresses(host: string, opts: ProxyOptions): Promise<string[]> {
  const name = host.replace(/^\[|\]$/g, '')
  if (!name || opts.isLocalName?.(name)) throw new Refused('inside')
  const addrs = isIP(name) ? [name] : await (opts.resolve ?? defaultResolve)(name).catch(() => [] as string[])
  if (!addrs.length) throw new Refused('unresolved')
  // One inside answer is enough to refuse the name: a rebinding name mixes both. One on a network this Mac is on is
  // only left out, and the connection goes to what is left (usableAnswers).
  const usable = await usableAnswers(addrs, opts.isPrivate)
  if (!usable.length) throw new Refused('inside')
  return [...new Set(usable)]
}

/** The first address a connection to `host` may use. */
export async function checkedAddress(host: string, opts: ProxyOptions): Promise<string> {
  return (await checkedAddresses(host, opts))[0]!
}

/**
 * A lookup that answers only with the addresses already checked: Node's own connection logic (Happy Eyeballs across
 * IPv6 and IPv4) then tries them in turn, and never asks DNS again.
 */
export function fixedLookup(addrs: string[]): LookupFunction {
  const list = addrs.map((address) => ({ address, family: isIP(address) === 6 ? 6 : 4 }))
  return ((_host: string, options: any, cb: any) => {
    const done = typeof options === 'function' ? options : cb
    const all = typeof options === 'object' && options?.all
    if (all) return process.nextTick(done, null, list)
    process.nextTick(done, null, list[0]!.address, list[0]!.family)
  }) as LookupFunction
}

/** How to connect to `host` through its checked addresses (as reached; tests may map them). */
function route(host: string, addrs: string[], opts: ProxyOptions) {
  const reached = addrs.map((a) => (opts.reach ? opts.reach(a) : a))
  const name = host.replace(/^\[|\]$/g, '')
  // An address as host connects directly; a name connects through the checked list (never a new lookup).
  if (reached.length === 1 || isIP(name)) return { host: reached[0]!, lookup: undefined }
  return { host: name, lookup: fixedLookup(reached) }
}

/** "example.com:443", "[2001:db8::1]:443" → host and port. */
function hostPort(authority: string, fallbackPort: number): { host: string; port: number } {
  const m = authority.match(/^\[([^\]]+)\](?::(\d+))?$/) ?? authority.match(/^([^:]+)(?::(\d+))?$/)
  if (!m) throw new Error('bad authority')
  const port = Number(m[2] ?? fallbackPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('bad port')
  return { host: m[1]!, port }
}

const HOP = new Set(['proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'keep-alive', 'te', 'trailer', 'upgrade'])

function refuse(socket: Duplex, status = '403 Forbidden') {
  try {
    socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
  } catch {}
  socket.destroy()
}

async function check(host: string, port: number, opts: ProxyOptions): Promise<string[] | RefusedWhy> {
  // Faro's own Actual: the literal address, never a name, never another port.
  if (host === '127.0.0.1' && opts.ownLocal?.(host, port)) return ['127.0.0.1']
  try {
    return await checkedAddresses(host, opts)
  } catch (e) {
    const why = e instanceof Refused ? e.why : 'inside'
    try {
      opts.onRefused?.(host.replace(/^\[|\]$/g, ''), why)
    } catch {}
    return why
  }
}

/** Refusal statuses: an inside address is forbidden; a name that does not resolve is a bad gateway. */
const STATUS: Record<RefusedWhy, string> = { inside: '403 Forbidden', unresolved: '502 Bad Gateway' }

/**
 * A raw tunnel to the checked addresses of `host:port`. `reply` goes back to the browser once connected (CONNECT's
 * «200»); `preface` goes to the server first (a WebSocket's request line and headers).
 */
async function tunnel(socket: Duplex, host: string, port: number, head: Buffer, io: { reply?: string; preface?: Buffer }, opts: ProxyOptions) {
  const addrs = await check(host, port, opts)
  // The browser gave up while the address was being checked: nothing to answer, and no connection made for nobody.
  if (socket.destroyed) return
  if (typeof addrs === 'string') return refuse(socket, STATUS[addrs])
  let connected = false
  const r = route(host, addrs, opts)
  const upstream: Socket = connect({ host: r.host, port, lookup: r.lookup, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 500 })
  const idleMs = opts.upstreamIdleMs ?? UPSTREAM_IDLE_MS
  upstream.setKeepAlive(true, 30_000)
  upstream.setTimeout(idleMs, () => {
    upstream.destroy()
    socket.destroy()
  })
  if ('setTimeout' in socket && typeof (socket as Socket).setTimeout === 'function') {
    ;(socket as Socket).setTimeout(idleMs, () => {
      upstream.destroy()
      socket.destroy()
    })
  }
  upstream.once('connect', () => {
    connected = true
    if (io.reply) socket.write(io.reply)
    if (io.preface?.length) upstream.write(io.preface)
    if (head?.length) upstream.write(head)
    upstream.pipe(socket)
    socket.pipe(upstream)
  })
  upstream.on('error', () => {
    if (!connected) return refuse(socket, '502 Bad Gateway')
    upstream.destroy()
    socket.destroy()
  })
  upstream.on('close', () => socket.destroy())
  socket.on('error', () => upstream.destroy())
  socket.on('close', () => upstream.destroy())
}

function forward(req: IncomingMessage, res: ServerResponse, opts: ProxyOptions) {
  let u: URL
  try {
    u = new URL(String(req.url))
  } catch {
    res.writeHead(400).end()
    return
  }
  if (u.protocol !== 'http:') {
    res.writeHead(400).end()
    return
  }
  const headers: Record<string, string | string[]> = {}
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP.has(k)) headers[k] = v
  void check(u.hostname, Number(u.port || 80), opts).then((addrs) => {
    if (typeof addrs === 'string') {
      res.writeHead(Number(STATUS[addrs].slice(0, 3)), { 'content-type': 'text/plain; charset=utf-8' }).end(addrs === 'inside' ? 'Faro: esta dirección está en este Mac o en la red local.' : 'Faro: ese nombre no existe.')
      return
    }
    const r = route(u.hostname, addrs, opts)
    // autoSelectFamily: Happy Eyeballs over the checked addresses (Node's net option, passed through by http).
    const options = { host: r.host, lookup: r.lookup as RequestOptions['lookup'], autoSelectFamily: true, port: Number(u.port || 80), method: req.method, path: `${u.pathname}${u.search}`, headers, setHost: false }
    const up = request(options as RequestOptions, (rr) => {
      const raw: string[] = []
      for (let i = 0; i < rr.rawHeaders.length; i += 2) if (!HOP.has(rr.rawHeaders[i]!.toLowerCase())) raw.push(rr.rawHeaders[i]!, rr.rawHeaders[i + 1]!)
      res.writeHead(rr.statusCode ?? 502, rr.statusMessage, raw)
      rr.pipe(res)
      // The server's end went away mid-body: it never reaches 'end', so the browser would wait for ever. Told as it is.
      rr.on('error', () => res.destroy())
      rr.on('close', () => {
        if (!rr.complete) res.destroy()
      })
    })
    up.setTimeout(opts.upstreamIdleMs ?? UPSTREAM_IDLE_MS, () => up.destroy())
    up.on('error', () => (res.headersSent ? res.destroy() : res.writableEnded || res.destroyed ? undefined : res.writeHead(502).end()))
    // The browser went away (a stream the page abandoned, a navigation, an upload it cancelled): the connection to the
    // server goes with it, never kept open for a page that is no longer reading.
    res.on('close', () => {
      if (!res.writableFinished) up.destroy()
    })
    req.on('close', () => {
      if (!req.complete) up.destroy()
    })
    if (res.destroyed) return up.destroy()
    req.pipe(up)
  })
}

export interface AgentProxy {
  port: number
  close: () => Promise<void>
}

/** Starts the proxy on 127.0.0.1 (a free port). */
export function startAgentProxy(opts: ProxyOptions): Promise<AgentProxy> {
  const server = createServer((req, res) => forward(req, res, opts))
  // Node hands over a CONNECT or Upgrade socket with no error listener of its own, and the address check below takes
  // a while (a DNS lookup): a browser that resets the connection meanwhile would be an uncaught exception in Faro's
  // main process. Heard from the first moment; tunnel() adds its own once there is an upstream to close.
  const quiet = (socket: Duplex) => socket.on('error', () => socket.destroy())
  server.on('connect', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    quiet(socket)
    let target: { host: string; port: number }
    try {
      target = hostPort(String(req.url), 443)
    } catch {
      return refuse(socket, '400 Bad Request')
    }
    void tunnel(socket, target.host, target.port, head, { reply: 'HTTP/1.1 200 Connection Established\r\n\r\n' }, opts)
  })
  // A WebSocket sent as a plain request (ws://): the same request, raw, to the checked address.
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    quiet(socket)
    let u: URL
    try {
      u = new URL(String(req.url))
    } catch {
      return refuse(socket, '400 Bad Request')
    }
    const lines = [`${req.method} ${u.pathname}${u.search} HTTP/1.1`]
    for (let i = 0; i < req.rawHeaders.length; i += 2) if (!/^proxy-/i.test(req.rawHeaders[i]!)) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`)
    void tunnel(socket, u.hostname, Number(u.port || 80), head, { preface: Buffer.from(`${lines.join('\r\n')}\r\n\r\n`) }, opts)
  })
  server.on('clientError', (_e, socket) => refuse(socket, '400 Bad Request'))
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      // Once listening, a later error of the server (running out of descriptors on an accept) is not an uncaught
      // exception of Faro's main process: the connection that hit it fails, the proxy keeps serving.
      server.off('error', reject)
      server.on('error', () => {})
      const addr = server.address()
      if (!addr || typeof addr === 'string') return reject(new Error('no port'))
      resolve({
        port: addr.port,
        close: () =>
          new Promise((done) => {
            server.close(() => done())
            server.closeAllConnections?.()
          }),
      })
    })
  })
}
