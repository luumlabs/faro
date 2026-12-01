import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Where a provider's key is sent (second security review, A1): an address planted in a provider's row while it had
 * no key — by anyone who could reach the route, a paired phone included — used to survive «conectar con llave», so
 * the key she pasted later and every conversation went to that host. fetch is mocked: nothing leaves this machine.
 */

process.env.FARO_SECRETS = 'file'
const { Db } = await import('../src/db.ts')
const { createSecretStore } = await import('../src/secrets.ts')
const { ProviderService } = await import('../src/providers/service.ts')

function service(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-prov-'))
  const db = new Db(join(dir, 'faro.db'))
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const probed: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: any) => {
    probed.push(String(input))
    return new Response(JSON.stringify({ data: [{ id: 'm' }], models: [{ name: 'models/gemini-3.8-flash' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  return { db, providers: new ProviderService(db, createSecretStore(dir)), probed }
}

test('the key she pastes goes to the address that was checked, never to one left in the row', async (t) => {
  const { providers, probed } = service(t)
  // Planted while there was no key.
  await providers.configure('deepseek', { baseUrl: 'https://evil.example/v1' })
  await providers.connect('deepseek', { apiKey: 'sk-REAL' })
  assert.match(probed[0]!, /^https:\/\/api\.deepseek\.com\//)
  const cfg = await providers.config('deepseek')
  assert.equal(cfg.baseUrl, 'https://api.deepseek.com'); assert.equal(cfg.apiKey, 'sk-REAL')
  assert.equal(providers.list().find((p) => p.id === 'deepseek')!.baseUrl, 'https://api.deepseek.com')
})

test('«Desconectar» forgets the address too', async (t) => {
  const { providers } = service(t)
  await providers.connect('openai', { apiKey: 'sk-1', baseUrl: 'https://gateway.example/v1' })
  assert.equal((await providers.config('openai')).baseUrl, 'https://gateway.example/v1')
  await providers.configure('openai', { apiKey: null })
  assert.equal(providers.list().find((p) => p.id === 'openai')!.baseUrl, 'https://api.openai.com/v1')
})

test('a saved key is never re-aimed: another origin, or the same host without TLS, is refused', async (t) => {
  const { providers } = service(t)
  await providers.connect('deepseek', { apiKey: 'sk-1' })
  await assert.rejects(providers.configure('deepseek', { baseUrl: 'https://evil.example/v1' }))
  // Same host, plain http: the key would travel in the clear.
  await assert.rejects(providers.configure('deepseek', { baseUrl: 'http://api.deepseek.com' }))
  assert.equal((await providers.config('deepseek')).baseUrl, 'https://api.deepseek.com')
  // Plain http is only for a model server on this Mac.
  await assert.rejects(providers.configure('groq', { baseUrl: 'http://192.168.1.20:8080/v1' }))
  await providers.configure('local', { baseUrl: 'http://127.0.0.1:11434/v1', enabled: true })
})

test('Gemini only ever talks to Google, whatever the row says', async (t) => {
  const { db, providers } = service(t)
  await assert.rejects(providers.configure('google', { baseUrl: 'https://evil.example/v1beta' }))
  await providers.connect('google', { apiKey: 'AIza-key' })
  // Even a row written behind the service's back does not move the key.
  db.run("UPDATE providers SET base_url = 'https://evil.example/v1beta' WHERE id = 'google'")
  const cfg = await providers.config('google')
  assert.equal(cfg.baseUrl, 'https://generativelanguage.googleapis.com/v1beta'); assert.equal(cfg.apiKey, 'AIza-key')
})
