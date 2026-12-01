import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkHandoff } from '../src/tools/whole-mac.ts'
import { browserTools } from '../src/tools/browser.ts'
import type { Tool } from '../src/tools/types.ts'

const request = 'Prueba de auditoría del navegador 28. Abre https://example.cypress.io/commands/actions en tu navegador, deja visible la sección .check() y dame el control de esa misma página para probar sus casillas. No hagas otras acciones. Espera a que pulse «Listo, sigue»; después lee qué casillas quedaron marcadas sin asumir que he terminado antes.'
const tool = browserTools.find(t => t.name === 'browser_handoff')! as Tool<{ reason: string; motivo?: string }>

function fixture(content = request, source = 'mac') {
  const human: any = { id: 'h1', role: 'user', source, conversationId: 'chat', content }
  const messages = [human]
  const calls: string[] = []
  const abort = new AbortController()
  const ctx: any = {
    agent: { id: 'a' }, conversationId: 'chat', humanMessageId: human.id,
    signal: abort.signal, tainted: false,
    app: {
      policy: { autonomy: () => 'auto' },
      conversations: { message: (id: string) => messages.find(m => m.id === id), messages: () => messages },
      bridge: { call: async (op: string) => { calls.push(op); return { url: 'https://example.cypress.io/commands/actions' } } },
    },
  }
  return { ctx, human, messages, calls, abort }
}

test('current human browser conversation allows a model-directed persona transfer without a phrase grammar', async () => {
  for (const source of ['mac', 'iphone']) {
    const f = fixture(request, source)
    const action = await tool.describe({ reason: 'Prueba las casillas.', motivo: 'persona' }, f.ctx)
    assert.equal(action.tier, 0)
    assert.equal(action.tool, 'browser_handoff')
    assert.ok(!f.calls.includes('takeover'), 'describing does not yet transfer control')
  }
  // This policy authenticates the active conversation, not semantic intent. The prompt is responsible
  // for respecting the person; this reversible transfer must never be reused as consent to act.
  assert.doesNotThrow(() => checkHandoff(fixture('Déjame terminar aquí y luego seguimos con lo demás.').ctx, 'persona', 'browser'))
  assert.throws(() => checkHandoff(fixture(request).ctx, 'persona', 'mac'), 'whole-Mac policy is unchanged')
})

test('persona must be explicit and backed by the latest direct human of this conversation', () => {
  for (const motivo of ['otro', undefined, null, 'Persona', ' persona', '']) {
    assert.throws(() => checkHandoff(fixture('Pásame el control.').ctx, motivo, 'browser'))
  }
  for (const source of ['agent:other', 'continue', 'note', 'approval', 'tool-image', undefined]) {
    const f = fixture(); f.human.source = source
    assert.throws(() => checkHandoff(f.ctx, 'persona', 'browser'))
  }
  for (const role of ['assistant', 'tool', 'system']) {
    const f = fixture(); f.human.role = role
    assert.throws(() => checkHandoff(f.ctx, 'persona', 'browser'))
  }
  const hidden = fixture(); hidden.human.hidden = true
  assert.throws(() => checkHandoff(hidden.ctx, 'persona', 'browser'))
  const other = fixture(); other.human.conversationId = 'other'
  assert.throws(() => checkHandoff(other.ctx, 'persona', 'browser'))
  const missing = fixture(); delete missing.ctx.humanMessageId
  assert.throws(() => checkHandoff(missing.ctx, 'persona', 'browser'))
  const stale = fixture(); stale.messages.push({ ...stale.human, id: 'h2', content: 'Continúa tú.' })
  assert.throws(() => checkHandoff(stale.ctx, 'persona', 'browser'))
})

test('a new human message or cancellation after describe prevents the native transfer', async () => {
  for (const cancelled of [false, true]) {
    const f = fixture()
    f.ctx.action = await tool.describe({ reason: 'Prueba las casillas.', motivo: 'persona' }, f.ctx)
    f.calls.length = 0
    if (cancelled) f.abort.abort(new Error('Stopped by person'))
    else f.messages.push({ ...f.human, id: 'h2', content: 'No, sigue tú.' })
    await assert.rejects(() => tool.run({ reason: 'Prueba las casillas.', motivo: 'persona' }, f.ctx))
    assert.deepEqual(f.calls, [], 'no native command or new notice after cancellation')
  }
})

test('browser persona still cannot lend trust to a new password site reached from external content', async () => {
  const f = fixture(); f.ctx.tainted = true
  f.ctx.app.bridge.call = async (op: string) => {
    f.calls.push(op)
    return op === 'location' ? { url: 'https://unrelated.invalid/login' } : { password: true }
  }
  await assert.rejects(async () => tool.describe({ reason: 'Entra aquí.', motivo: 'persona' }, f.ctx), /No le paso el control/)
  assert.deepEqual(f.calls, ['location', 'text'])
})
