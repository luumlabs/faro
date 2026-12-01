import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { Budget, BudgetError, localDay } from '../src/services/budget.ts'
import { Media } from '../src/services/media.ts'
import { embeddingCostUsd, imageCostUsd, speechCostUsd, transcribeCostUsd } from '../src/providers/side-prices.ts'

/* Images, voice, web search and embeddings do not go through a model adapter: their cost is written down anyway. */

function fresh(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-gasto-'))
  const db = new Db(dir)
  t.after(() => (db.close(), rmSync(dir, { recursive: true, force: true })))
  return { db, budget: new Budget(db) }
}
const price = { input: 1, output: 1, source: 'catalog' } as any

test('lo que cuesta una imagen o una voz queda en el registro de gasto y cuenta para los topes, sin negar nada', (t) => {
  const { budget } = fresh(t)
  budget.configure({ dailyUsd: 1 })
  budget.record({ provider: 'openai', model: 'gpt-image-1', purpose: 'image', costUsd: 0.9, agentId: 'a1' })
  const now = () => budget.reserve({ provider: 'p', providerLabel: 'P', model: 'm', purpose: 'chat', price, estimateUsd: 0.2 })
  assert.throws(now, BudgetError, 'el tope diario ya cuenta la imagen')
  assert.equal(budget.status().today.spentUsd.toFixed(2), '0.90')
  // Registrar nunca rechaza ni falla por valores raros.
  budget.record({ provider: 'x', model: 'y', purpose: 'voice', costUsd: NaN })
  budget.record({ provider: 'x', model: 'y', purpose: 'voice', costUsd: -1 })
  assert.equal(budget.status().today.calls, 1)
})

test('un gasto de la propia Faro (alone) cuenta para su tope diario de lo que hace sola', (t) => {
  const { budget } = fresh(t)
  budget.record({ provider: 'openai', model: 'gpt-image-1', purpose: 'image', costUsd: 0.5, alone: true })
  budget.record({ provider: 'openai', model: 'gpt-image-1', purpose: 'image', costUsd: 0.3 })
  assert.equal(budget.aloneSpent(localDay()).toFixed(2), '0.50')
})

test('las tarifas: gpt-image-1 por tokens cuando los da y por imagen si no; voz por caracteres; dictado por minutos; embeddings por millón', () => {
  assert.equal(imageCostUsd('openai', 1024, 1024, { input_tokens: 100, output_tokens: 1000 }), (100 * 5 + 1000 * 40) / 1e6)
  assert.equal(imageCostUsd('openai', 1024, 1024), 0.167)
  assert.equal(imageCostUsd('venice', 1024, 1024), 0.01)
  assert.equal(imageCostUsd('local', 1024, 1024), 0)
  assert.equal(speechCostUsd('openai', 'tts-1-hd', 1_000_000), 30)
  assert.equal(speechCostUsd('local', 'x', 1000), 0)
  assert.ok(Math.abs(transcribeCostUsd('openai', 'whisper-1', 16_000 * 60, false) - 0.006) < 1e-9)
  assert.equal(embeddingCostUsd('openai', 1_000_000), 0.02)
})

test('Media anota lo que costó una imagen, una voz y un dictado de la nube', async (t) => {
  const { db, budget } = fresh(t)
  const media = new Media({ setting: (_k: string, d: unknown) => d } as any, {
    budget,
    list: () => [{ id: 'openai', configured: true, enabled: true }],
    config: async () => ({ baseUrl: 'https://api.example/v1', apiKey: 'synthetic-only' }),
  } as any)
  ;(media as any).imageEngine = () => 'openai'
  ;(media as any).sttEngine = () => 'openai'
  ;(media as any).ttsEngine = () => 'openai'
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/images/generations')) return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('png').toString('base64') }], usage: { input_tokens: 50, output_tokens: 1056 } }))
    if (url.endsWith('/audio/speech')) return new Response(Buffer.from('mp3'), { headers: { 'content-type': 'audio/mpeg' } })
    return new Response(JSON.stringify({ text: 'hola' }))
  })
  await media.generateImage('un faro', 'square', { agentId: 'a1', alone: true })
  await media.speak('Hola, buenos días')
  await media.transcribe(Buffer.alloc(32_000), 'audio/wav', 'es')
  const rows = db.all<{ purpose: string; cost_usd: number; alone: number; agent_id: string | null }>('SELECT purpose, cost_usd, alone, agent_id FROM model_spend ORDER BY created_at, purpose')
  const by = Object.fromEntries(rows.map((r) => [r.purpose, r]))
  assert.equal(rows.length, 3)
  assert.ok(Math.abs(by.image!.cost_usd - (50 * 5 + 1056 * 40) / 1e6) < 1e-9)
  assert.equal(by.image!.alone, 1)
  assert.equal(by.image!.agent_id, 'a1')
  assert.ok(by.voice!.cost_usd > 0)
})

test('la imagen de OpenAI pide solo tamaños que OpenAI admite; Venice y los servidores locales siguen con los suyos (B049)', async (t) => {
  const { budget } = fresh(t)
  const media = new Media({ setting: (_k: string, d: unknown) => d } as any, {
    budget,
    list: () => [{ id: 'openai', configured: true, enabled: true }],
    config: async () => ({ baseUrl: 'https://api.example/v1', apiKey: 'synthetic-only' }),
  } as any)
  const sizes: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: any) => {
    sizes.push(JSON.parse(init.body).size)
    return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('png').toString('base64') }] }))
  })
  ;(media as any).imageEngine = () => 'openai'
  for (const aspect of ['square', 'portrait', 'landscape'] as const) await media.generateImage('un faro', aspect)
  assert.deepEqual(sizes, ['1024x1024', '1024x1536', '1536x1024'])
  sizes.length = 0
  ;(media as any).imageEngine = () => 'local'
  ;(media as any).images = () => ({ url: 'http://127.0.0.1:7860/v1' })
  for (const aspect of ['portrait', 'landscape'] as const) await media.generateImage('un faro', aspect)
  assert.deepEqual(sizes, ['768x1024', '1024x768'])
})
