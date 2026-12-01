import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { internalCalendar } = await import('../src/services/internal-calendar.ts')

test('Calendar HTTP requires authentication, and connecting on a Mac with no calendar access says so', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'faro-calendar-api-'))
  const app = new App({ dataDir: directory, realMac: false })
  const admin = 'a'.repeat(32)
  const handler = createApi(app, new Auth(app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handler(req, res))
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); app.db.close(); rmSync(directory, { recursive: true, force: true }) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const call = (method: string, path: string, body?: unknown, authenticated = true) => fetch(`http://127.0.0.1:${address.port}${path}`, { method, headers: { ...(authenticated ? { authorization: `Bearer ${admin}` } : {}), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  assert.equal((await call('POST', '/api/calendar/connect')).status, 409)
  assert.equal((await call('GET', '/api/calendar/state', undefined, false)).status, 401)
  const state = await call('GET', '/api/calendar/state'); assert.equal(state.status, 200)
  assert.equal((await state.json() as any).storeId, internalCalendar(app).changes().storeId)
  assert.equal((await call('POST', '/api/calendar/disconnect', {}, false)).status, 401)
  assert.equal((await call('POST', '/api/calendar/disconnect', {})).status, 200)
})
