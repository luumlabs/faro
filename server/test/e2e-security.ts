// Usage: FARO_ADMIN_TOKEN=… FARO_STRONG_TOKEN=… node test/e2e-security.ts — checks the API boundaries of a running dev server (port 47821).
import WebSocket from 'ws'
const base = 'http://127.0.0.1:47821'
const T = process.env.FARO_ADMIN_TOKEN!
const S = process.env.FARO_STRONG_TOKEN!
const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${T}`, 'content-type': 'application/json', ...extra }, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, body: await r.json().catch(() => null) }
}
let failed = 0
const check = (name: string, ok: boolean, info = '') => {
  if (!ok) failed++
  console.log(`${ok ? '✔' : '✖'} ${name}${info ? ` — ${info}` : ''}`)
}

// Rules: broad allow needs strong auth; the desktop's strong token works; ask/deny don't need it.
let r = await call('POST', '/api/rules', { category: 'payments', effect: 'allow', conditions: { domain: 'shop.test' } })
check('allow payments without Touch ID is refused', r.status === 403, r.body?.error)
r = await call('POST', '/api/rules', { category: 'shell', effect: 'allow', conditions: {} })
check('allow shell without Touch ID is refused', r.status === 403)
r = await call('POST', '/api/rules', { category: 'shell', effect: 'ask', conditions: {} })
check('an "ask" rule needs nothing special', r.status === 200)
// Removing a rule can loosen what is asked, so it needs the strong token: without it this run would leave its rule behind.
if (r.body?.id) {
  const weak = await call('DELETE', `/api/rules/${r.body.id}`)
  check('removing a rule without Touch ID is refused', weak.status === 403, String(weak.status))
  const gone = await call('DELETE', `/api/rules/${r.body.id}`, undefined, { 'x-faro-strong': S })
  check('removing it with the strong token works', gone.status === 200, String(gone.status))
}
r = await call('POST', '/api/rules', { category: 'payments', effect: 'allow', conditions: { domain: 'shop.test', currency: 'USD', maxAmountCents: 1000 } }, { 'x-faro-strong': S })
check('allow payments with the strong token works', r.status === 200)
if (r.body?.id) await call('DELETE', `/api/rules/${r.body.id}`, undefined, { 'x-faro-strong': S })
r = await call('POST', '/api/rules', { category: 'payments', effect: 'bogus' }, { 'x-faro-strong': S })
check('invalid effect is refused', r.status === 400)
r = await call('POST', '/api/rules/nonce')
check('nonce endpoint', r.status === 200 && typeof r.body?.nonce === 'string')

// Phone self-revoke is a no-op for the desktop.
r = await call('POST', '/api/devices/me/forget')
check('desktop calling devices/me/forget is harmless', r.status === 200)

// Bearer must be a string; garbage headers are 401, not 500.
const g = await fetch(base + '/api/state', { headers: { authorization: 'Bearer ' } })
check('empty bearer → 401', g.status === 401)

// Bridge: the admin token can no longer drive the agents' browser.
const ws = new WebSocket(base.replace('http', 'ws') + '/api/bridge')
const code = await new Promise<number>((res) => {
  ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: T })))
  ws.on('close', (c) => res(c))
})
check('bridge refuses the admin token', code === 4401, String(code))

// Events socket: non-string token closes 4401, valid token gets ready.
const ws2 = new WebSocket(base.replace('http', 'ws') + '/api/events')
const code2 = await new Promise<number>((res) => {
  ws2.on('open', () => ws2.send(JSON.stringify({ type: 'auth', token: { $gt: '' } })))
  ws2.on('close', (c) => res(c))
})
check('events socket refuses a non-string token', code2 === 4401)

// Tailnet identity headers without faro-tsnet's proxy key are a forgery, on open routes too.
const forged = (await fetch(base + '/api/pair/complete', { method: 'POST', headers: { 'content-type': 'application/json', 'x-faro-tailnet-addr': '100.64.0.9' }, body: JSON.stringify({ secret: 'x' }) })).status
check('tailnet headers without the proxy key are refused', forged === 403, String(forged))

// Pairing: wrong secrets are rate limited per peer. Telling peers apart needs the proxy key the server was
// started with (FARO_PROXY_KEY when run standalone); without it only the local bucket is checked.
const P = process.env.FARO_PROXY_KEY
const peer = (addr: string): Record<string, string> => (P ? { 'x-faro-proxy-key': P, 'x-faro-tailnet-addr': addr, 'x-faro-via': 'tailscale' } : {})
let last = 0
for (let i = 0; i < 9; i++) last = (await fetch(base + '/api/pair/complete', { method: 'POST', headers: { 'content-type': 'application/json', ...peer('100.64.0.9') }, body: JSON.stringify({ secret: 'nope' + i }) })).status
check('pairing brute force is throttled', last === 429, String(last))
if (P) {
  const other = (await fetch(base + '/api/pair/complete', { method: 'POST', headers: { 'content-type': 'application/json', ...peer('100.64.0.10') }, body: JSON.stringify({ secret: 'x' }) })).status
  check('another peer is not locked out by it', other === 401, String(other))
} else console.log('· FARO_PROXY_KEY not set; skipped the per-peer check')

// Provider base URL change keeps the key only for the same host.
const providers = (await call('GET', '/api/providers')).body as any[]
const ds = providers.find((p) => p.id === 'deepseek')
if (ds?.configured) {
  r = await call('PUT', '/api/providers/deepseek', { baseUrl: 'https://evil.example/v1' })
  check('moving a saved key to another host is refused', r.status === 400, r.body?.error)
} else console.log('· deepseek not configured; skipped base URL check')
process.exit(failed ? 1 : 0)
