import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The four sign-in callbacks are open routes (no token: a provider's page sends the browser there, and so can any web
 * page): what they answer is a small page that never lets what the caller wrote become markup, they save nothing for
 * a state they did not start, and the Gemini sign-in is kept only when that account can really list models (B101).
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { gemini } = await import('../src/providers/gemini.ts')

const open: (() => void)[] = []
after(() => open.forEach((close) => close()))
const listen = (server: Server): Promise<number> => new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-oauth-'))
  const app = new App({ dataDir: dir })
  const auth = new Auth(app.db, { admin: 'a'.repeat(32), strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: 'k'.repeat(43) })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await listen(server)
  const get = async (path: string) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`)
    return { status: r.status, type: r.headers.get('content-type') ?? '', html: await r.text() }
  }
  let closed = false
  const cleanup = () => {
    if (closed) return
    closed = true
    server.closeAllConnections()
    server.close()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
  open.push(cleanup)
  return { app, get, port, cleanup }
}

const ATTACK = '<img src=x onerror=alert(1)>'
const CALLBACKS = [
  { name: 'mcp', path: '/api/mcp/oauth/callback', bad: `?state=nope&code=x&error=denied&error_description=${encodeURIComponent(ATTACK)}` },
  { name: 'mcp state', path: '/api/mcp/oauth/callback', bad: `?state=${encodeURIComponent(ATTACK)}&code=x` },
  { name: 'openrouter', path: '/api/providers/openrouter/callback', bad: `?s=${encodeURIComponent(ATTACK)}&code=x` },
  { name: 'google', path: '/api/providers/google/callback', bad: `?state=${encodeURIComponent(ATTACK)}&error=access_denied&error_description=${encodeURIComponent(ATTACK)}` },
  { name: 'chatgpt', path: '/auth/callback', bad: `?state=${encodeURIComponent(ATTACK)}&code=x&error_description=${encodeURIComponent(ATTACK)}` },
]

test('B101: every open callback answers a page with no token, escapes what the caller wrote and saves nothing for a state it did not start', async () => {
  const { app, get, cleanup } = await setup()
  const before = JSON.stringify([app.db.setting('google.account', null), app.db.setting('openrouter.model', null)])
  for (const c of CALLBACKS) {
    const r = await get(c.path + c.bad)
    assert.equal(r.status, 200, c.name)
    assert.match(r.type, /^text\/html/, c.name)
    assert.ok(!r.html.includes('<img'), `${c.name}: the markup of the query reached the page`)
    assert.ok(!/onerror=alert\(1\)>/.test(r.html), c.name)
    assert.ok(r.html.includes('M30 30 L70 70'), `${c.name}: it is the failure page`)
  }
  const mcp = await get(`/api/mcp/oauth/callback?error=x&error_description=${encodeURIComponent(ATTACK)}`)
  assert.ok(mcp.html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'the description is shown, as text')
  assert.equal(JSON.stringify([app.db.setting('google.account', null), app.db.setting('openrouter.model', null)]), before)
  assert.equal(app.providers.google.session().signedIn, false)
  cleanup()
})

test('B101: the Gemini sign-in is not kept when the account lists no model or the API is off in its project', async (t) => {
  const { app, get, port, cleanup } = await setup()
  const attempts: [string, () => Promise<unknown[]>, RegExp][] = [
    ['no models', async () => [], /M30 30 L70 70/],
    ['API off', async () => { throw new Error('SERVICE_DISABLED: Generative Language API has not been used in project 1') }, /Generative Language API/],
    ['no answer', async () => { throw new Error('socket hang up') }, /M30 30 L70 70/],
  ]
  for (const [what, models, shown] of attempts) {
    t.mock.method(app.providers.google as any, 'tokenRequest', async () => ({ access_token: 'tok', refresh_token: 'ref', expires_in: 3600 }))
    t.mock.method(gemini as any, 'models', models)
    const { url } = await app.providers.google.start(port, { clientId: '123456789012-abcdefgh12.apps.googleusercontent.com', clientSecret: 'GOCSPX-fake' })
    const state = new URL(url).searchParams.get('state')!
    const r = await get(`/api/providers/google/callback?state=${state}&code=abc`)
    assert.equal(r.status, 200, what)
    assert.match(r.html, shown, what)
    assert.ok(!r.html.includes('M22 52 L42 72'), `${what}: not the success page`)
    assert.equal(app.providers.google.session().signedIn, false, `${what}: no session was kept`)
    t.mock.restoreAll()
  }
  // With models it is kept.
  t.mock.method(app.providers.google as any, 'tokenRequest', async () => ({ access_token: 'tok', refresh_token: 'ref', expires_in: 3600 }))
  t.mock.method(gemini as any, 'models', async () => [{ id: 'gemini-x' }])
  const { url } = await app.providers.google.start(port, { clientId: '123456789012-abcdefgh12.apps.googleusercontent.com', clientSecret: 'GOCSPX-fake' })
  const ok = await get(`/api/providers/google/callback?state=${new URL(url).searchParams.get('state')}&code=abc`)
  assert.ok(ok.html.includes('M22 52 L42 72'))
  assert.equal(app.providers.google.session().signedIn, true)
  cleanup()
})
