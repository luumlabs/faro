// A provider's model list asked with one key and answered after she pastes another (or switches it off) is not kept:
// what Faro serves next is asked again with what she has now, not the old account's list for an hour
// (providers/service.ts models). Invented keys and models only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')

let held: Promise<void> = Promise.resolve()
let fail = false
PROVIDERS.push({
  id: 'fake-modelos-clave', label: 'Prueba', auth: 'api-key', defaultBaseUrl: 'https://modelos.invalid/v1', description: '', cacheStrategy: '',
  // The list depends on the account it is asked with, as a real provider's does.
  models: async (cfg: any) => {
    const key = cfg.apiKey
    await held
    if (fail) throw new Error('503 from the provider')
    return key === 'clave-vieja' ? [{ id: 'modelo-de-la-cuenta-vieja' }] : [{ id: 'modelo-de-la-cuenta-nueva' }]
  },
  async *chat() {},
} as any)

function boot(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-modelos-clave-'))
  const app = new App({ dataDir: dir })
  t.after(async () => {
    app.skills.stop()
    app.reflection.erased()
    app.backups.stop()
    await app.skills.idle()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return app
}
const ids = (models: { id: string }[]) => models.map((m) => m.id)

test('a list asked with the old key that lands after she pastes a new one is not what Faro serves next', async (t) => {
  const app = boot(t)
  await app.providers.configure('fake-modelos-clave', { apiKey: 'clave-vieja', enabled: true })
  let open!: () => void
  held = new Promise<void>((r) => (open = r))
  const inFlight = app.providers.models('fake-modelos-clave')
  await new Promise((r) => setTimeout(r, 20))
  await app.providers.configure('fake-modelos-clave', { apiKey: 'clave-nueva', enabled: true })
  open()
  await inFlight
  held = Promise.resolve()
  assert.deepEqual(ids(await app.providers.models('fake-modelos-clave')), ['modelo-de-la-cuenta-nueva'])
})

test('a failed refresh that ends after a change does not bring back the list from before it', async (t) => {
  const app = boot(t)
  await app.providers.configure('fake-modelos-clave', { apiKey: 'clave-vieja', enabled: true })
  assert.deepEqual(ids(await app.providers.models('fake-modelos-clave')), ['modelo-de-la-cuenta-vieja'])
  // An hour later the list is read again and the provider does not answer…
  const realNow = Date.now
  Date.now = () => realNow() + 3_700_000
  t.after(() => (Date.now = realNow))
  let open!: () => void
  held = new Promise<void>((r) => (open = r))
  fail = true
  const inFlight = app.providers.models('fake-modelos-clave')
  await new Promise((r) => setTimeout(r, 20))
  // …while she pastes another key.
  await app.providers.configure('fake-modelos-clave', { apiKey: 'clave-nueva', enabled: true })
  open()
  await inFlight.catch(() => undefined)
  fail = false
  held = Promise.resolve()
  assert.deepEqual(ids(await app.providers.models('fake-modelos-clave')), ['modelo-de-la-cuenta-nueva'])
})
