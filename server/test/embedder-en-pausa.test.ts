// She switches her provider off («En pausa») or pastes another key: the memory's embedder is chosen again at once, and
// one taken before the change sends her words nowhere it no longer may (app.ts memoryEmbedder, memory/embeddings.ts).
// No real service is called: fetch is replaced and records what would have left. Invented key and text only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')

function boot(t: any) {
  const sent: string[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (url: any, init: any) => {
    sent.push(`${String(url)} ${String(init?.body ?? '')}`)
    return new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }], usage: { total_tokens: 3 } }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as any
  const dir = mkdtempSync(join(tmpdir(), 'faro-embedder-pausa-'))
  const app = new App({ dataDir: dir })
  t.after(async () => {
    globalThis.fetch = realFetch
    app.skills.stop()
    app.reflection.erased()
    app.backups.stop()
    await app.skills.idle()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { app, sent }
}

test('after «En pausa», no embedder sends her words to that provider: neither a new one nor one taken before', async (t) => {
  const { app, sent } = boot(t)
  await app.providers.configure('openai', { apiKey: 'sk-prueba-inventada-000000000000', enabled: true })
  app.agents.create({ template: 'main', role: 'main', provider: 'openai', model: 'gpt-5' } as any)
  const before = await app.memoryEmbedder()
  assert.ok(before, 'her provider embeds while it is on')
  await app.providers.configure('openai', { enabled: false })
  sent.length = 0
  assert.equal(await app.memoryEmbedder(), undefined, 'switched off, the one kept from before is not used')
  await assert.rejects(before!.embed(['Mi hermana Lucía vive en Valencia']))
  assert.deepEqual(sent, [], 'nothing of hers left for the provider she switched off')
})

test('switched on again, her provider searches by meaning at once, not five minutes later', async (t) => {
  const { app, sent } = boot(t)
  await app.providers.configure('openai', { apiKey: 'sk-prueba-inventada-000000000000', enabled: true })
  app.agents.create({ template: 'main', role: 'main', provider: 'openai', model: 'gpt-5' } as any)
  assert.ok(await app.memoryEmbedder())
  await app.providers.configure('openai', { enabled: false })
  assert.equal(await app.memoryEmbedder(), undefined)
  await app.providers.configure('openai', { enabled: true })
  const again = await app.memoryEmbedder()
  assert.ok(again, 'chosen again as soon as she switches it on')
  sent.length = 0
  await again!.embed(['Una frase cualquiera'])
  assert.equal(sent.filter((s) => s.includes('/embeddings')).length, 1)
})
