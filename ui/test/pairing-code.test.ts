import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodePairingCode, directUrl, encodePairingCode, looksLikeFaroCode, macPairingPayload, pairingFor, pairingMode, PairingCodeError, pairRequest, tailnetHost, tailnetStage, type CodeProblem } from '../src/pairing/code.ts'
import { qrPath } from '../src/pairing/qr.ts'

/*
 * El código que une un iPhone con la Mac (el contrato, §11): `faro://pair?d=` + base64url(JSON). La Mac lo escribe,
 * el iPhone lo lee, lo comprueba y arma con él lo que guarda y lo que manda a `POST /api/pair/complete`.
 */

const problem = (fn: () => unknown): CodeProblem | 'none' => {
  try {
    fn()
    return 'none'
  } catch (e) {
    assert.ok(e instanceof PairingCodeError, 'a bad code fails with its own error, never a raw one')
    return e.problem
  }
}
const raw = (payload: unknown) => `faro://pair?d=${Buffer.from(JSON.stringify(payload)).toString('base64url')}`

test('the Mac writes the code the old interface wrote: faro://pair?d= + unpadded base64url of the JSON', () => {
  const payload = { v: 1, m: 'tailscale', h: 'faro-mac.tail1234.ts.net', p: 80, s: 'a-secret_of-24-bytes', n: 'Faro' } as const
  const code = encodePairingCode(payload)
  assert.ok(code.startsWith('faro://pair?d='))
  assert.doesNotMatch(code.slice('faro://pair?d='.length), /[+/=]/, 'base64url, no padding')
  assert.deepEqual(JSON.parse(Buffer.from(code.slice('faro://pair?d='.length), 'base64url').toString()), payload)
  assert.ok(looksLikeFaroCode(code))
  assert.ok(!looksLikeFaroCode('https://example.com/?d=abc'))
})

test('what goes inside depends on the private network: its name there, or (Simulator) the local address', () => {
  assert.equal(pairingMode({ state: 'running' }), 'tailscale')
  assert.equal(pairingMode({ state: 'needs_login' }), 'direct')
  assert.equal(pairingMode(null), 'direct')
  assert.deepEqual(macPairingPayload({ state: 'running', dnsName: 'faro-mac.tail1234.ts.net.', ips: ['100.101.102.103'] }, 'http://127.0.0.1:47820', 's'), { v: 1, m: 'tailscale', h: 'faro-mac.tail1234.ts.net', p: 80, s: 's', n: 'Faro' })
  assert.deepEqual(macPairingPayload({ state: 'running', ips: ['100.101.102.103'] }, 'http://127.0.0.1:47820', 's'), { v: 1, m: 'tailscale', h: '100.101.102.103', p: 80, s: 's', n: 'Faro' })
  assert.equal(macPairingPayload({ state: 'running' }, 'http://127.0.0.1:47820', 's'), null, 'running, but it does not know its own address yet')
  assert.deepEqual(macPairingPayload({ state: 'starting' }, 'http://127.0.0.1:47820', 's'), { v: 1, m: 'direct', u: 'http://127.0.0.1:47820', s: 's', n: 'Faro' })
  assert.equal(macPairingPayload(null, '', 's'), null)
})

test('a code round-trips: scanned whole, pasted with spaces and line breaks, or only what follows d=', () => {
  const code = encodePairingCode({ v: 1, m: 'tailscale', h: 'faro-mac.tail1234.ts.net', p: 80, s: 'secret', n: 'Faro' })
  const want = { mode: 'tailscale', host: 'faro-mac.tail1234.ts.net', port: 80, secret: 'secret', name: 'Faro' }
  assert.deepEqual(decodePairingCode(code), want)
  assert.deepEqual(decodePairingCode(`  ${code}\n`), want)
  assert.deepEqual(decodePairingCode(code.slice('faro://pair?d='.length)), want)
  assert.deepEqual(decodePairingCode(`${code}&x=1`), want)
  assert.deepEqual(decodePairingCode(`${code.slice(0, 40)}\n ${code.slice(40)}`), want, 'pasted from a message that wrapped it')
  // Standard base64 with padding (another writer) reads the same.
  assert.deepEqual(decodePairingCode(`faro://pair?d=${Buffer.from(JSON.stringify({ v: 1, m: 'tailscale', h: 'faro-mac.tail1234.ts.net', s: 'secret' })).toString('base64')}`), want, 'port 80 and the name «Faro» when it brings none')
})

test('what is not a Faro code says so, each failure with its reason', () => {
  assert.equal(problem(() => decodePairingCode('hola')), 'unreadable')
  assert.equal(problem(() => decodePairingCode('')), 'unreadable')
  assert.equal(problem(() => decodePairingCode('faro://pair?d=%%%')), 'unreadable')
  assert.equal(problem(() => decodePairingCode(raw([1, 2]))), 'unreadable')
  assert.equal(problem(() => decodePairingCode(raw('text'))), 'unreadable')
  assert.equal(problem(() => decodePairingCode(raw({ v: 1, s: 'x', h: 'faro-mac' }))), 'unreadable', 'no mode: not ours')
  assert.equal(problem(() => decodePairingCode(raw({ v: 1, m: 'tailscale', h: 'faro-mac' }))), 'secret')
  assert.equal(problem(() => decodePairingCode(raw({ v: 1, m: 'tailscale', h: 'faro-mac', s: '' }))), 'secret')
  assert.equal(problem(() => decodePairingCode(raw({ v: 1, m: 'tailscale', s: 'x' }))), 'host')
  assert.equal(problem(() => decodePairingCode(raw({ v: 1, m: 'tailscale', h: 'evil.com/path?x', s: 'x' }))), 'host', 'a host is letters, digits, dots and hyphens')
  assert.equal(problem(() => decodePairingCode(raw({ v: 1, m: 'tailscale', h: 'faro-mac', p: 70000, s: 'x' }))), 'host')
  assert.equal(problem(() => decodePairingCode(raw({ v: 1, m: 'direct', s: 'x' }))), 'address')
  assert.equal(problem(() => decodePairingCode(raw({ v: 1, m: 'direct', u: 'http://example.com', s: 'x' }))), 'insecure')
})

test('a direct code only names a private or HTTPS address — whole addresses, not look-alikes', () => {
  for (const ok of ['http://127.0.0.1:47820', 'http://localhost:47820', 'http://192.168.1.20:47820', 'http://10.0.0.5', 'http://172.16.0.1', 'http://100.64.0.1', 'http://[::1]:47820', 'http://[fd7a:115c:a1e0::1]', 'http://faro-mac.local:47820', 'http://faro-mac.tail1234.ts.net', 'https://faro.example.com'])
    assert.equal(problem(() => directUrl(ok)), 'none', ok)
  for (const bad of ['http://example.com', 'http://10.evil.com', 'http://localhost.evil.com', 'http://172.32.0.1', 'http://100.128.0.1', 'http://192.169.1.1', 'ftp://127.0.0.1', 'javascript:alert(1)'])
    assert.equal(problem(() => directUrl(bad)), 'insecure', bad)
  assert.equal(problem(() => directUrl('no es una dirección')), 'address')
  assert.equal(problem(() => directUrl(undefined)), 'address')
  assert.deepEqual(decodePairingCode(raw({ v: 1, m: 'direct', u: 'http://127.0.0.1:47820/x?y=1', s: 'x', n: 'Mi Mac' })), { mode: 'direct', origin: 'http://127.0.0.1:47820', host: '127.0.0.1:47820', secret: 'x', name: 'Mi Mac' })
})

test('what the iPhone keeps: the pairing JSON, never the one-time secret nor the token', () => {
  const tail = decodePairingCode(raw({ v: 1, m: 'tailscale', h: 'faro-mac.tail1234.ts.net', p: 80, s: 'secret', n: 'Faro' }))
  assert.deepEqual(pairingFor(tail, { publicKey: 'PK', calendarStoreId: 'store-1' }), { mode: 'tailscale', host: 'faro-mac.tail1234.ts.net', port: 80, name: 'Faro', publicKey: 'PK', calendarStoreId: 'store-1' })
  assert.deepEqual(pairingFor(tail), { mode: 'tailscale', host: 'faro-mac.tail1234.ts.net', port: 80, name: 'Faro' })
  assert.deepEqual(pairingFor(tail, { publicKey: 'PK', calendarStoreId: 42 }), { mode: 'tailscale', host: 'faro-mac.tail1234.ts.net', port: 80, name: 'Faro', publicKey: 'PK' }, 'a calendar store id that is not a string is not kept')
  const direct = decodePairingCode(raw({ v: 1, m: 'direct', u: 'http://127.0.0.1:47820', s: 'secret' }))
  assert.deepEqual(pairingFor(direct, { publicKey: 'PK' }), { mode: 'direct', host: '', port: 0, url: 'http://127.0.0.1:47820', name: 'Faro', publicKey: 'PK' })
  assert.ok(!JSON.stringify(pairingFor(tail, { publicKey: 'PK' })).includes('secret'))
})

test('what the iPhone sends to redeem the code', () => {
  const code = decodePairingCode(raw({ v: 1, m: 'tailscale', h: 'faro-mac', s: 'secret' }))
  assert.deepEqual(pairRequest(code, { name: ' iPhone de Ana ', publicKey: 'PK', secureEnclave: true, previousTokenHash: 'abc' }), { secret: 'secret', name: 'iPhone de Ana', platform: 'ios', publicKey: 'PK', secureEnclave: true, previousTokenHash: 'abc' })
  assert.deepEqual(pairRequest(code, { name: '  ', publicKey: 'PK', secureEnclave: false }), { secret: 'secret', name: 'iPhone', platform: 'ios', publicKey: 'PK', secureEnclave: false }, 'a nameless phone is «iPhone»; no previous token, no field')
})

test('what to tell her while the phone joins the private network', () => {
  assert.equal(tailnetStage('starting', undefined), 'network')
  assert.equal(tailnetStage('needsLogin', undefined), 'network', 'nothing to open yet')
  assert.equal(tailnetStage('needsLogin', 'https://login.tailscale.com/a/1'), 'login')
  assert.equal(tailnetStage('starting', 'https://login.tailscale.com/a/1'), 'login', 'the address stays while she signs in')
  assert.equal(tailnetStage('needsMachineAuth', 'https://login.tailscale.com/a/1'), 'approve')
  assert.equal(tailnetStage('running', 'https://login.tailscale.com/a/1'), 'network')
})

test('the QR is one path: a strip per run of dark modules', () => {
  // 3×3:  ■ ■ □ / □ □ □ / ■ □ ■
  assert.equal(qrPath(3, [1, 1, 0, 0, 0, 0, 1, 0, 1]), 'M0 0h2v1h-2zM0 2h1v1h-1zM2 2h1v1h-1z')
  assert.equal(qrPath(2, new Uint8Array([0, 0, 0, 0])), '')
  assert.equal(qrPath(2, new Uint8Array([1, 1, 1, 1])), 'M0 0h2v1h-2zM0 1h2v1h-2z', 'a run that reaches the edge closes there')
})

test('a private-network code only points inside the private network', () => {
  for (const h of ['faro-mac.tail1234.ts.net', 'faro-mac.tail1234.ts.net.', 'faro-mac', '100.64.0.1', '100.101.102.103', '100.127.255.254']) assert.equal(tailnetHost(h), true, h)
  for (const h of ['evil.example.com', 'ts.net.evil.example', 'evil-ts.net', '203.0.113.9', '100.128.0.1', '100.63.0.1', '127.0.0.1', '192.168.1.5', '2130706433', '0x7f000001', '1e100', '']) assert.equal(tailnetHost(h), false, h)
  assert.equal(problem(() => decodePairingCode(raw({ v: 1, m: 'tailscale', h: 'evil.example.com', p: 8080, s: 'x' }))), 'insecure')
  assert.equal(problem(() => decodePairingCode(raw({ v: 1, m: 'tailscale', h: '203.0.113.9', s: 'x' }))), 'insecure')
  // The Mac never writes a name from outside either: with a network of its own names it gives its address there.
  assert.deepEqual(macPairingPayload({ state: 'running', dnsName: 'faro-mac.casa.example.', ips: ['100.101.102.103'] }, 'http://127.0.0.1:47820', 's'), { v: 1, m: 'tailscale', h: '100.101.102.103', p: 80, s: 's', n: 'Faro' })
  assert.equal(macPairingPayload({ state: 'running', dnsName: 'faro-mac.casa.example.' }, 'http://127.0.0.1:47820', 's'), null)
})
