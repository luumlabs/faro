import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { strokesOf } from '../src/art/brands.ts'
import { connectionMark, movementMark, providerMark, type MarkRef } from '../src/finanzas/marks.ts'

/*
 * Asked for (14 nov 2026): in Ajustes › Modelo each AI provider carries its drawn mark, in the hand of the marks in
 * Finanzas (art/brands.ts). The mark comes from the provider's id in Faro's own catalog, never from a name.
 */

const brand = (id: string): MarkRef => ({ kind: 'brand', id }) as MarkRef

/** The providers Faro's server offers: every `id: '…'` followed by its `label:` in server/src/providers. */
function catalogIds(): string[] {
  const dir = new URL('../../server/src/providers/', import.meta.url)
  const ids = new Set<string>()
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    for (const m of readFileSync(new URL(file, dir), 'utf8').matchAll(/\n\s+id: '([a-z0-9-]+)',\n\s+label: '/g)) ids.add(m[1]!)
  }
  return [...ids]
}

test('every provider in the catalog has its own drawn mark, and the drawing exists', () => {
  const ids = catalogIds()
  assert.ok(ids.length >= 11 && ids.includes('anthropic') && ids.includes('google'), ids.join(','))
  for (const id of ids.filter((x) => x !== 'local')) {
    const mark = providerMark(id, 'whatever it is called')
    assert.equal(mark.kind, 'brand', `${id} has no mark of its own`)
    assert.ok(strokesOf(mark).length >= 1, id)
  }
  // Gemini is its sparkle, not Google's G.
  assert.deepEqual(providerMark('google', 'Google Gemini'), brand('gemini'))
})

test('a local model: Ollama and LM Studio by the name Faro gives them; any other, the screen', () => {
  assert.deepEqual(providerMark('local', 'Ollama'), brand('ollama'))
  assert.deepEqual(providerMark('local', 'LM Studio'), brand('lmstudio'))
  assert.deepEqual(providerMark('local', 'Mi servidor'), { kind: 'glyph', id: 'screen' })
  // A provider Faro does not draw yet gets its seal, never another house's mark.
  const unknown = providerMark('nuevo', 'Nuevo Proveedor')
  assert.equal(unknown.kind, 'seal')
  assert.equal(providerMark('constructor', 'x').kind, 'seal', 'an inherited property is not a provider')
})

test('what an AI provider charges carries its mark in Finanzas, and its sites mark a connection', () => {
  const charge = (description: string) => movementMark({ description, amount: -20, category: undefined, categorySource: undefined } as never)
  assert.deepEqual(charge('OPENAI *CHATGPT SUBSCR'), brand('chatgpt'), 'ChatGPT, not the OpenAI that presents it')
  assert.deepEqual(charge('OPENAI'), brand('openai'))
  assert.deepEqual(charge('CLAUDE.AI SUBSCRIPTION'), brand('anthropic'))
  assert.deepEqual(charge('ANTHROPIC, PBC'), brand('anthropic'))
  assert.deepEqual(charge('GROQ INC'), brand('groq'))
  assert.notDeepEqual(charge('GEMINI TRUST COMPANY'), brand('gemini'), 'the crypto exchange is not Gemini')
  assert.deepEqual(connectionMark({ url: 'https://api.openai.com/v1' }), brand('openai'))
  assert.deepEqual(connectionMark({ url: 'https://chat.openai.com/x' }), brand('chatgpt'))
  assert.deepEqual(connectionMark({ url: 'https://openrouter.ai/api' }), brand('openrouter'))
})

test('Ajustes › Modelo puts the mark beside each provider and each model on this Mac', () => {
  const page = readFileSync(new URL('../src/ajustes/Modelo.tsx', import.meta.url), 'utf8')
  assert.match(page, /<Named mark=\{providerMark\(p\.id, p\.label\)\}>\{p\.label\}<\/Named>/)
  assert.match(page, /<Named mark=\{providerMark\('local', s\.label\)\}>\{s\.label\}<\/Named>/)
})
