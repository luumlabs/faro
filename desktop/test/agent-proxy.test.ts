import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request, Server } from 'node:http'
import { connect } from 'node:net'
import { checkedAddress, checkedAddresses, startAgentProxy, type AgentProxy, type RefusedWhy } from '../src/agent-proxy.ts'
import { insideChecker, type Interfaces } from '../../shared/inside-address.ts'
import { until } from '../../server/test/support/wait.ts'

/*
 * The agents' browser connects only to the address Faro checked (src/agent-proxy.ts), so a name that answers a public
 * address to one lookup and 127.0.0.1 to the next (DNS rebinding) never reaches this Mac or the local network. The
 * test pretends 127.0.0.1 is "public" and 127.0.0.2 is "inside", with its own resolver: nothing leaves the Mac.
 */

const names: Record<string, string[]> = { 'public.test': ['127.0.0.1'], 'rebind.test': ['127.0.0.2'], 'mixed.test': ['127.0.0.1', '127.0.0.2'] }
const opts = {
  isPrivate: (ip: string) => ip !== '127.0.0.1',
  isLocalName: (h: string) => /(^|\.)localhost$/i.test(h),
  resolve: async (h: string) => names[h] ?? [],
}

const target = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain', 'x-host': String(req.headers.host) })
  res.end(`ok ${req.url}`)
})
let port = 0
let proxy: AgentProxy
const ready = new Promise<void>((done) =>
  target.listen(0, '127.0.0.1', async () => {
    port = (target.address() as any).port
    proxy = await startAgentProxy(opts)
    done()
  }),
)
after(async () => {
  await proxy?.close()
  target.close()
})

function viaProxy(url: string): Promise<{ status: number; body: string; host?: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: proxy.port, method: 'GET', path: url, headers: { host: new URL(url).host, 'proxy-connection': 'keep-alive' } }, (res) => {
      let body = ''
      res.on('data', (c) => (body += c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, host: res.headers['x-host'] as string | undefined }))
    })
    req.on('error', reject)
    req.end()
  })
}

function tunnel(authority: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect(proxy.port, '127.0.0.1', () => s.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`))
    let seen = ''
    s.on('data', (c) => {
      seen += c
      if (seen.startsWith('HTTP/1.1 200') && seen.includes('\r\n\r\n') && !seen.includes('ok /')) s.write(`GET /t HTTP/1.1\r\nHost: public.test\r\nConnection: close\r\n\r\n`)
    })
    s.on('end', () => resolve(seen))
    s.on('close', () => resolve(seen))
    s.on('error', reject)
  })
}

test('the address checked is the one connected to; inside answers are refused, and a name with none says so', async () => {
  assert.equal(await checkedAddress('public.test', opts), '127.0.0.1')
  for (const h of ['rebind.test', 'mixed.test', 'localhost', '127.0.0.2']) await assert.rejects(checkedAddress(h, opts), /inside/, h)
  await assert.rejects(checkedAddress('nowhere.test', opts), /unresolved/)
})

test('plain http goes to the checked address with the page\'s own Host; a rebound name gets 403', async () => {
  await ready
  const ok = await viaProxy(`http://public.test:${port}/hola?x=1`)
  assert.deepEqual([ok.status, ok.body, ok.host], [200, 'ok /hola?x=1', `public.test:${port}`])
  assert.equal((await viaProxy(`http://rebind.test:${port}/`)).status, 403)
  assert.equal((await viaProxy(`http://localhost:${port}/`)).status, 403)
})

test('https and WebSockets are tunnelled only to a checked address', async () => {
  await ready
  const ok = await tunnel(`public.test:${port}`)
  assert.match(ok, /^HTTP\/1\.1 200 Connection Established/)
  assert.match(ok, /ok \/t/)
  assert.match(await tunnel(`rebind.test:${port}`), /^HTTP\/1\.1 403/)
  assert.match(await tunnel(`[::1]:${port}`), /^HTTP\/1\.1 403/)
})

/*
 * A name with several addresses (IPv6 first, as most big sites publish) on a Mac whose network has no IPv6: every
 * address is checked, and the connection falls back to the next one instead of failing with the first. Here «::1»
 * stands for the unreachable IPv6 address (the test server listens on 127.0.0.1 only).
 */
test('several checked addresses: the connection tries the next when the first does not answer', async () => {
  await ready
  const refused: [string, RefusedWhy][] = []
  const dual = {
    isPrivate: (ip: string) => ip === '127.0.0.1' || ip === '10.0.0.1',
    resolve: async (h: string) => ({ 'dual.test': ['2001:db8::1', '198.51.100.1'], 'half.test': ['198.51.100.1', '10.0.0.1'] })[h] ?? [],
    reach: (ip: string) => (ip === '2001:db8::1' ? '::1' : ip === '198.51.100.1' ? '127.0.0.1' : ip),
    onRefused: (host: string, why: RefusedWhy) => refused.push([host, why]),
  }
  assert.deepEqual(await checkedAddresses('dual.test', dual), ['2001:db8::1', '198.51.100.1'])
  // One inside address among public ones refuses the whole name (a rebinding name mixes them).
  await assert.rejects(checkedAddresses('half.test', dual), /inside/)
  const p2 = await startAgentProxy(dual)
  try {
    const get = (url: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: p2.port, method: 'GET', path: url, headers: { host: new URL(url).host } }, (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode ?? 0))
        })
        req.on('error', reject)
        req.end()
      })
    assert.equal(await get(`http://dual.test:${port}/x`), 200)
    const s = await new Promise<string>((resolve, reject) => {
      const c = connect(p2.port, '127.0.0.1', () => c.write(`CONNECT dual.test:${port} HTTP/1.1\r\nHost: dual.test:${port}\r\n\r\n`))
      let seen = ''
      c.on('data', (d) => {
        seen += d
        if (seen.includes('\r\n\r\n')) c.end()
      })
      c.on('close', () => resolve(seen))
      c.on('error', reject)
    })
    assert.match(s, /^HTTP\/1\.1 200/)
    // Refusals say why: inside (403) or a name that does not exist (502), and the desktop is told which.
    assert.equal(await get(`http://half.test:${port}/`), 403)
    assert.equal(await get(`http://nowhere.test:${port}/`), 502)
    assert.deepEqual(refused, [
      ['half.test', 'inside'],
      ['nowhere.test', 'unresolved'],
    ])
  } finally {
    await p2.close()
  }
})

/*
 * Faro's own Actual on this Mac (the server says its port: agent-browser.ts setOwnLocal): the literal 127.0.0.1 and
 * exactly that port go through; another port, localhost, [::1] or a name that answers 127.0.0.1 stay refused.
 */
test('Faro\'s own Actual: 127.0.0.1 at exactly its port goes through; nothing else on this Mac does', async () => {
  await ready
  const other = createServer((_req, res) => res.end('otro servicio'))
  await new Promise<void>((done) => other.listen(0, '127.0.0.1', () => done()))
  const otherPort = (other.address() as any).port
  const own = { ...opts, isPrivate: () => true, resolve: async (h: string) => (h === 'rebind.test' ? ['127.0.0.1'] : []), ownLocal: (host: string, p: number) => host === '127.0.0.1' && p === port }
  const p3 = await startAgentProxy(own)
  const get = (url: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: p3.port, method: 'GET', path: url, headers: { host: new URL(url).host } }, (res) => {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      })
      req.on('error', reject)
      req.end()
    })
  const connectTo = (authority: string) =>
    new Promise<string>((resolve, reject) => {
      const c = connect(p3.port, '127.0.0.1', () => c.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`))
      let seen = ''
      c.on('data', (d) => {
        seen += d
        if (seen.includes('\r\n\r\n')) c.end()
      })
      c.on('close', () => resolve(seen))
      c.on('error', reject)
    })
  try {
    assert.deepEqual(await get(`http://127.0.0.1:${port}/budget`), { status: 200, body: 'ok /budget' })
    assert.match(await connectTo(`127.0.0.1:${port}`), /^HTTP\/1\.1 200/)
    for (const u of [`http://127.0.0.1:${otherPort}/`, `http://localhost:${port}/`, `http://rebind.test:${port}/`]) assert.equal((await get(u)).status, 403, u)
    assert.match(await connectTo(`[::1]:${port}`), /^HTTP\/1\.1 403/)
    assert.match(await connectTo(`127.0.0.1:${otherPort}`), /^HTTP\/1\.1 403/)
    // Without the exception (the server said nothing, or «Pregúntame antes» before Actual exists): refused as always.
    assert.equal((await viaProxy(`http://127.0.0.2:${port}/`)).status, 403)
  } finally {
    await p3.close()
    other.close()
  }
})

/*
 * A browser that resets the connection while the proxy is still checking the address (audit 2026-11-10): Node hands
 * over CONNECT and Upgrade sockets with no error listener, so the reset was an uncaught exception in Faro's main
 * process («A JavaScript error occurred in the main process»). It is heard now, and nothing is connected for nobody.
 */
test('a connection reset while the address is being checked is not an uncaught exception, and reaches nowhere', async () => {
  await ready
  let asked!: () => void
  let answer!: (addrs: string[]) => void
  let reached = 0
  const slow = {
    ...opts,
    resolve: (h: string) =>
      h === 'slow.test'
        ? new Promise<string[]>((r) => {
            answer = r
            asked()
          })
        : opts.resolve(h),
    reach: (ip: string) => (reached++, ip),
  }
  const p4 = await startAgentProxy(slow)
  const uncaught: unknown[] = []
  const onUncaught = (e: unknown) => void uncaught.push(e)
  process.on('uncaughtException', onUncaught)
  try {
    const requests = [
      `CONNECT slow.test:${port} HTTP/1.1\r\nHost: slow.test:${port}\r\n\r\n`,
      `GET http://slow.test:${port}/echo HTTP/1.1\r\nHost: slow.test:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
    ]
    for (const first of requests) {
      const checking = new Promise<void>((r) => (asked = r))
      const s = connect(p4.port, '127.0.0.1', () => s.write(first))
      s.on('error', () => undefined)
      await checking
      // RST, not a polite close: what a killed renderer or network service leaves behind.
      s.resetAndDestroy()
      await new Promise((r) => setTimeout(r, 100))
      answer(['127.0.0.1'])
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.deepEqual(uncaught, [])
    assert.equal(reached, 0, 'no upstream connection for a browser that left')
    // The proxy is still there for the next request.
    names['slow.test'] = ['127.0.0.1']
    const again = await new Promise<string>((resolve, reject) => {
      const s = connect(p4.port, '127.0.0.1', () => s.write(`CONNECT public.test:${port} HTTP/1.1\r\nHost: public.test:${port}\r\n\r\n`))
      s.once('data', (c) => (resolve(String(c)), s.destroy()))
      s.on('error', reject)
    })
    assert.match(again, /^HTTP\/1\.1 200 Connection Established/)
  } finally {
    process.off('uncaughtException', onUncaught)
    delete names['slow.test']
    await p4.close()
  }
})

/*
 * Which addresses are inside is the server's same check (shared/inside-address.ts): the forms the server already
 * refused (NAT64, 6to4, IPv4-compatible, site-local, multicast) and, with IPv6, the networks this Mac is on. A NAS or a
 * router at home has a global address, public by range alone. The interfaces here are made up: a Mac with IPv4 on a
 * public /24 and IPv6 from a /56 its ISP delegated.
 */
test('the proxy refuses what the server refuses, and the networks this Mac is on, IPv6 included', async () => {
  // The default check, on literal addresses: no DNS, and nothing is connected to.
  for (const ip of ['[::1]', '::127.0.0.1', '64:ff9b::10.0.0.1', '2002:c0a8:101::1', 'fec0::1', 'ff02::1', '::ffff:7f00:1', 'fe80::1%en0'])
    await assert.rejects(checkedAddress(ip, {}), /inside/, ip)
  assert.equal(await checkedAddress('2606:4700:4700::1111', {}), '2606:4700:4700::1111')

  const home: Interfaces = {
    en0: [
      { address: '203.0.113.40', cidr: '203.0.113.40/24', internal: false },
      { address: '2a0c:5a80:1234:5601:1c2b:3d4e:5f60:7a8b', cidr: '2a0c:5a80:1234:5601:1c2b:3d4e:5f60:7a8b/64', internal: false },
    ],
  }
  const lan: Record<string, string[]> = {
    'nas.test': ['2a0c:5a80:1234:5601::99'], // the same /64
    'guest.test': ['2a0c:5a80:1234:56ff::5'], // the same /56, another /64
    'printer.test': ['203.0.113.7'], // the IPv4 subnet
    'both.test': ['2606:4700:4700::1111', '2a0c:5a80:1234:5600::1'], // public first, the router after
    'own.test': ['2a0c:5a80:1234:5601::99', '198.51.100.20'], // her own site: the NAS, and the router's public IPv4
    'rebind.test': ['2606:4700:4700::1111', '192.168.1.1'],
    'site.test': ['2606:4700:4700::1111', '1.1.1.1'],
    'next.test': ['2a0c:5a80:1234:5701::99'], // the next /56: someone else's
  }
  const refused: string[] = []
  const atHome = {
    isPrivate: insideChecker({ interfaces: () => home, nat64: async () => [] }),
    resolve: async (h: string) => lan[h] ?? [],
    onRefused: (host: string) => void refused.push(host),
  }
  for (const h of ['nas.test', 'guest.test', 'printer.test', 'rebind.test']) await assert.rejects(checkedAddresses(h, atHome), /inside/, h)
  // An answer on her network is left out, not the name: the connection goes only to the public ones.
  assert.deepEqual(await checkedAddresses('both.test', atHome), ['2606:4700:4700::1111'])
  assert.deepEqual(await checkedAddresses('own.test', atHome), ['198.51.100.20'])
  assert.deepEqual(await checkedAddresses('site.test', atHome), ['2606:4700:4700::1111', '1.1.1.1'])
  assert.deepEqual(await checkedAddresses('next.test', atHome), ['2a0c:5a80:1234:5701::99'])

  // Through the proxy itself (refused before any connection): https (CONNECT) and plain http get 403, and the desktop is told.
  const p5 = await startAgentProxy(atHome)
  try {
    const connectTo = (authority: string) =>
      new Promise<string>((resolve, reject) => {
        const c = connect(p5.port, '127.0.0.1', () => c.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`))
        let seen = ''
        c.on('data', (d) => {
          seen += d
          if (seen.includes('\r\n\r\n')) c.end()
        })
        c.on('close', () => resolve(seen))
        c.on('error', reject)
      })
    assert.match(await connectTo('guest.test:443'), /^HTTP\/1\.1 403/)
    assert.match(await connectTo('[2a0c:5a80:1234:5601::99]:443'), /^HTTP\/1\.1 403/)
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: p5.port, method: 'GET', path: 'http://nas.test/', headers: { host: 'nas.test' } }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(status, 403)
    assert.deepEqual(refused, ['guest.test', '2a0c:5a80:1234:5601::99', 'nas.test'])
  } finally {
    await p5.close()
  }
})

/*
 * On an IPv6-only network the IPv4 sites come through the network's NAT64. Where the IPv4 address sits in the IPv6
 * one depends on the prefix's length (RFC 6052), so only a prefix known with its length says which are inside: one at
 * another length than /96 must not refuse them all, nor a prefix the DNS could not tell. Made-up interfaces and DNS.
 */
test('the proxy lets IPv4 sites through the network\'s NAT64 at any prefix length, and when the prefix could not be asked', async () => {
  const sixOnly: Interfaces = {
    en0: [{ address: '2a02:1234:5678:ab00:1c2b:3cff:fe4d:5e6f', cidr: '2a02:1234:5678:ab00:1c2b:3cff:fe4d:5e6f/64', internal: false }],
  }
  const names: Record<string, string[]> = {
    'github.test': ['64:ff9b:1:8c52:70:300::'], // 140.82.112.3 under the local-use 64:ff9b:1::/48 (RFC 8215)
    'router.test': ['64:ff9b:1:a00:0:100::'], // 10.0.0.1 under it
    'cloudflare.test': ['64:ff9b::68:1084:e500:0'], // 104.16.132.229 under 64:ff9b::/64: its last 32 bits read 229.0.0.0
    'home64.test': ['2a02:1234:5678:abff::8c52:7003'], // 140.82.112.3 under a home NAT64 cut from her /56
    'nas.test': ['2a02:1234:5678:ab00::99'],
  }
  const resolve = async (h: string) => names[h] ?? []
  // The network's prefix is 64:ff9b:1::/48: learned with its length.
  const learned = { resolve, isPrivate: insideChecker({ interfaces: () => sixOnly, nat64: async () => ['64:ff9b:1:c000:0:aa00::', '64:ff9b:1:c000:0:ab00::'] }) }
  assert.deepEqual(await checkedAddresses('github.test', learned), ['64:ff9b:1:8c52:70:300::'])
  assert.deepEqual(await checkedAddresses('cloudflare.test', learned), ['64:ff9b::68:1084:e500:0'])
  for (const h of ['router.test', 'nas.test']) await assert.rejects(checkedAddresses(h, learned), /inside/, h)
  // The DNS fails when asked for the prefix: no IPv4 site is refused, her /64 still is.
  const failed = { resolve, isPrivate: insideChecker({ interfaces: () => sixOnly, nat64: () => Promise.reject(Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' })) }) }
  for (const h of ['github.test', 'cloudflare.test', 'home64.test']) assert.deepEqual(await checkedAddresses(h, failed), names[h], h)
  await assert.rejects(checkedAddresses('nas.test', failed), /inside/)
})

/*
 * A page that abandons a plain-http request (a stream it stopped reading, a navigation, an upload it cancelled) must not
 * leave the connection to the server open in Faro's main process: one descriptor each, for as long as the server (which
 * the page may control) likes. A server that accepts and never answers is let go after its idle time.
 */
function holdingServer(handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void) {
  const state = { open: 0, closed: 0, requests: 0 }
  const server = createServer((req, res) => {
    state.requests++
    handler(req, res)
  })
  server.on('connection', (s) => {
    state.open++
    s.on('close', () => state.closed++)
  })
  return new Promise<{ port: number; state: typeof state; stop: () => void }>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as any).port, state, stop: () => (server.close(), server.closeAllConnections()) })),
  )
}

test('the browser abandons a response stream: the connection to the server is closed too', async () => {
  await ready
  const up = await holdingServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: 1\n\n')
  })
  try {
    await new Promise<void>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: proxy.port, method: 'GET', path: `http://public.test:${up.port}/stream`, headers: { host: `public.test:${up.port}` } }, (res) => {
        res.once('data', () => {
          req.destroy()
          resolve()
        })
      })
      req.on('error', () => {})
      req.end()
    })
    await until(() => up.state.closed === 1, 3000, 'the upstream connection to close after the browser left')
  } finally {
    up.stop()
  }
})

test('the browser cancels an upload half way: the connection to the server is closed too', async () => {
  await ready
  const up = await holdingServer(() => {})
  try {
    const req = request({ host: '127.0.0.1', port: proxy.port, method: 'POST', path: `http://public.test:${up.port}/up`, headers: { host: `public.test:${up.port}`, 'content-length': '1000000' } })
    req.on('error', () => {})
    req.write('x'.repeat(1000))
    await until(() => up.state.requests === 1, 3000, 'the server to receive the request')
    req.destroy()
    await until(() => up.state.closed === 1, 3000, 'the upstream connection to close after the upload was cancelled')
  } finally {
    up.stop()
  }
})

test('a server that accepts and never answers is let go after its idle time, and the browser is told', async () => {
  const quick = await startAgentProxy({ ...opts, upstreamIdleMs: 150 })
  const up = await holdingServer(() => {})
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: quick.port, method: 'GET', path: `http://public.test:${up.port}/never`, headers: { host: `public.test:${up.port}` } }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on('error', reject)
      // Without the idle time the browser would wait for ever: it fails here instead.
      req.setTimeout(3000, () => req.destroy(new Error('the proxy never answered')))
      req.end()
    })
    assert.equal(status, 502)
    await until(() => up.state.closed === 1, 3000, 'the silent upstream connection to close')
  } finally {
    up.stop()
    await quick.close()
  }
})

test('a normal answer is not cut by the idle time, and a server that dies mid-body ends the browser\'s response too', async () => {
  const quick = await startAgentProxy({ ...opts, upstreamIdleMs: 2000 })
  const up = await holdingServer((req, res) => {
    if (req.url === '/dies') {
      res.writeHead(200, { 'content-length': '100' })
      res.write('partial')
      setImmediate(() => res.destroy())
      return
    }
    res.end('fine')
  })
  const get = (path: string) =>
    new Promise<{ status: number; body: string; aborted: boolean }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: quick.port, method: 'GET', path: `http://public.test:${up.port}${path}`, headers: { host: `public.test:${up.port}` } }, (res) => {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, aborted: false }))
        res.on('error', () => resolve({ status: res.statusCode ?? 0, body, aborted: true }))
        res.on('close', () => resolve({ status: res.statusCode ?? 0, body, aborted: !res.complete }))
      })
      req.on('error', reject)
      req.setTimeout(3000, () => req.destroy(new Error('the response never ended')))
      req.end()
    })
  try {
    assert.deepEqual(await get('/ok'), { status: 200, body: 'fine', aborted: false })
    assert.deepEqual(await get('/dies'), { status: 200, body: 'partial', aborted: true })
  } finally {
    up.stop()
    await quick.close()
  }
})

test('an error of the proxy server after it is listening is not an uncaught exception', async () => {
  const seen: Server[] = []
  const listen = Server.prototype.listen
  Server.prototype.listen = function (this: Server, ...args: any[]) {
    seen.push(this)
    return (listen as any).apply(this, args)
  } as any
  let p: AgentProxy
  try {
    p = await startAgentProxy(opts)
  } finally {
    Server.prototype.listen = listen
  }
  try {
    assert.equal(seen.length, 1)
    // Twice: the listener of the start-up (which rejects the promise, long settled) must not be the only one.
    for (let i = 0; i < 2; i++) assert.doesNotThrow(() => seen[0]!.emit('error', Object.assign(new Error('accept failed'), { code: 'EMFILE' })), `error ${i + 1}`)
    assert.equal((await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: p.port, method: 'GET', path: `http://public.test:${port}/x`, headers: { host: `public.test:${port}` } }, (res) => (res.resume(), res.on('end', () => resolve(res.statusCode ?? 0))))
      req.on('error', reject)
      req.end()
    })), 200, 'still serving')
  } finally {
    await p.close()
  }
})
