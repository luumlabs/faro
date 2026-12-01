import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/* El sustituto de «Mientras dormías» que el iPhone programa: la lista del servidor deja de ofrecerlo cuando el resumen real de ese despertar ya salió. */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const R = await import('../src/services/rhythm.ts')
const A = await import('../src/services/attention.ts')
const V = await import('../src/services/vigia.ts')
const { PushService } = await import('../src/services/push.ts')

PROVIDERS.push({
  id: 'fake-sk',
  label: 'F',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat() {
    yield { type: 'done', finishReason: 'stop', usage: { input: 1, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: 'NADA' } } as any
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
} as any)

const tomorrowAt = (h: number, m = 0) => {
  const d = new Date()
  d.setDate(d.getDate() + 1)
  d.setHours(h, m, 0, 0)
  return d
}

test('con el resumen del despertar ya enviado, la lista no vuelve a ofrecer el sustituto de esa mañana', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-sk1-'))
  const app = new App({ dataDir: dir })
  try {
    const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-sk', model: 'm', reasoning: 'off' } as any)
    const chat = app.conversations.create(agent.id)
    ;(app.runtime as any).resume = () => {}
    app.db.setSetting('rhythm.quiet', { start: '23:00', end: '07:30' })
    app.db.setSetting('rhythm.lastWakeDay', R.dayOf(new Date()))
    A.createAsk(app, { agentId: agent.id, originConversationId: chat.id, conversationId: chat.id, question: '¿Renuevo el seguro?', options: [{ etiqueta: 'Sí', entonces: 'a' }, { etiqueta: 'No', entonces: 'b' }], tainted: false, origin: 'background', foreground: false } as any)
    const digests = (h: number, m: number) => new PushService(app, { clock: () => tomorrowAt(h, m).getTime() }).upcoming().filter((u) => u.key.startsWith('digest:'))
    const before = digests(2, 0)
    assert.equal(before.length, 1)
    const r = V.notePresence(app, { device: 'iphone' }, tomorrowAt(7, 35))
    assert.ok(r.wake)
    assert.ok(await r.delivery)
    // Mañana a las 07:40 el resumen real ya salió: no queda el sustituto de las 08:01 de ese mismo día.
    const after = digests(7, 40)
    assert.ok(after.every((u) => u.key !== before[0].key), `sigue ofreciendo ${after.map((u) => u.key)}`)
  } finally {
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
