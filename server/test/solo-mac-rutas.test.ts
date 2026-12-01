import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The routes that only the Mac app may call (a connector command, revoking a phone, pairing, the network…): a paired
 * phone, which reaches the server through faro-tsnet with a valid token, gets 403 on every one and nothing changes.
 * The list is written out here: a route that loses the flag (or a new one that should have it) shows up as a diff.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')

const ADMIN = 'a'.repeat(32)
const KEY = 'k'.repeat(43)
const viaTsnet = (addr = '100.64.0.7') => ({ 'x-faro-proxy-key': KEY, 'x-faro-tailnet-user': 'lupe@example.com', 'x-faro-tailnet-node': 'faro-iphone.tail1234.ts.net', 'x-faro-tailnet-addr': addr, 'x-faro-via': 'tailscale' })

const MAC_ONLY = [
  'POST /api/providers/chatgpt/connect',
  'GET /api/onboarding/local',
  'POST /api/onboarding/first-look',
  'DELETE /api/plugins/:slug',
  'POST /api/plugins/:slug/restore',
  'POST /api/mcp/catalog/:id',
  'GET /api/system/network',
  'PUT /api/system/network',
  'POST /api/providers/openrouter/connect',
  'DELETE /api/devices/:id',
  'POST /api/pair/start',
  'POST /api/providers/google/signin',
  'POST /api/mcp',
  'POST /api/mcp/:id/connect',
  'DELETE /api/mcp/:id',
  'POST /api/connectors/proton/install/:component',
  'POST /api/connectors/proton/install/bridge/confirm',
  'POST /api/connectors/proton/open/:app',
  'PUT /api/connectors/proton/mail',
  'PUT /api/connectors/proton/calendar',
  'POST /api/connectors/proton/drive/login',
  'PUT /api/connectors/proton/drive/folder',
  'POST /api/connectors/proton/pass/login',
  'GET /api/connectors/proton/pass/vaults',
  'POST /api/connectors/proton/pass/agent',
  'POST /api/connectors/proton/pass/link',
  'POST /api/connectors/proton/test',
  'DELETE /api/connectors/proton',
  'POST /api/finance/actual/install',
  'POST /api/finance/actual/cancel',
  'POST /api/finance/actual/open',
  'POST /api/finance/actual/uninstall',
  'PUT /api/push/mac',
  'POST /api/push/mac/retired',
  'PUT /api/push/apns',
  'DELETE /api/push/apns',
]

test('every Mac-only route refuses a paired phone with 403 and changes nothing; the list is the declared one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-solo-mac-'))
  const app = new App({ dataDir: dir })
  const auth = new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: KEY })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
  const call = async (method: string, path: string, opts: { token?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...opts.headers },
      body: method === 'GET' ? undefined : JSON.stringify(opts.body ?? {}),
    })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
  try {
    // The declared list is exactly this one.
    const declared = handle.routes().filter((r) => r.desktopOnly).map((r) => `${r.method} ${r.path}`)
    assert.deepEqual([...declared].sort(), [...MAC_ONLY].sort())
    // Two paired phones: one calls, the other is what it must not be able to revoke.
    const pair = async (name: string, addr: string) => {
      const start = await call('POST', '/api/pair/start', { token: ADMIN })
      const done = await call('POST', '/api/pair/complete', { headers: viaTsnet(addr), body: { secret: start.json.secret, name, platform: 'ios' } })
      assert.equal(done.status, 200, JSON.stringify(done.json))
      return done.json as { token: string; deviceId?: string; id?: string }
    }
    const phone = await pair('iPhone', '100.64.0.7')
    const other = await pair('iPad', '100.64.0.8')
    const otherId = app.db.get<{ id: string }>("SELECT id FROM devices WHERE name = 'iPad'")!.id
    const state = () => ({
      mcp: app.db.get<{ n: number }>('SELECT COUNT(*) n FROM mcp_servers')!.n,
      revoked: app.db.get<{ n: number }>('SELECT COUNT(*) n FROM devices WHERE revoked = 1 OR revoked_at IS NOT NULL')!.n,
      pairings: app.db.get<{ n: number }>('SELECT COUNT(*) n FROM pairings')!.n,
      settings: app.db.get<{ n: number }>('SELECT COUNT(*) n FROM settings')!.n,
    })
    const before = state()
    for (const route of MAC_ONLY) {
      const [method, template] = route.split(' ') as [string, string]
      const path = template.replace(/:\w+/g, (p) => (route === 'DELETE /api/devices/:id' ? otherId : 'x'))
      const body = route === 'POST /api/mcp' ? { name: 'x', transport: 'stdio', command: '/bin/sh', args: ['-c', 'true'] } : {}
      const r = await call(method, path, { token: phone.token, headers: viaTsnet('100.64.0.7'), body })
      assert.equal(r.status, 403, `${route}: ${r.status} ${JSON.stringify(r.json)}`)
      assert.match(r.json.error, /Solo desde la app de la Mac/, route)
    }
    assert.deepEqual(state(), before, 'a refused request changed something')
    // The other phone still works: it was not revoked by the one that tried.
    assert.equal((await call('GET', '/api/state', { token: other.token, headers: viaTsnet('100.64.0.8') })).status, 200)
    // The Mac itself is not refused by the same check (here: revoking the iPad is its to do).
    const mac = await call('DELETE', `/api/devices/${otherId}`, { token: ADMIN })
    assert.equal(mac.status, 200)
    assert.equal((await call('GET', '/api/state', { token: other.token, headers: viaTsnet('100.64.0.8') })).status, 401)
  } finally {
    server.close()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
