import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * «Dar acceso a tu Mac» (docs/jueces/17 §4): Ajustes › Cómo lo quieres › Tu Mac reads and changes what Faro does with
 * the screen locked (`mac.whileLocked`, which tools/computer.ts hands to the engine on every step).
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')

function listen(server: Server): Promise<number> {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
}

test('settings: «Con la pantalla bloqueada» is background by default, takes stop/background and nothing else', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-macaccess-'))
  const app = new App({ dataDir: dir })
  const admin = 'a'.repeat(32)
  const auth = new Auth(app.db, { admin, strong: 's'.repeat(32), bridge: 'b'.repeat(32) })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await listen(server)
  const call = async (method: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/settings`, { method, headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    return r.json() as Promise<any>
  }
  try {
    assert.equal((await call('GET')).macWhileLocked, 'background')
    assert.equal((await call('PATCH', { macWhileLocked: 'stop' })).macWhileLocked, 'stop')
    assert.equal(app.db.setting('mac.whileLocked', 'background'), 'stop')
    assert.equal((await call('PATCH', { macWhileLocked: 'unlock' })).macWhileLocked, 'stop')
    assert.equal((await call('PATCH', { macWhileLocked: 'background' })).macWhileLocked, 'background')
  } finally {
    server.close()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
