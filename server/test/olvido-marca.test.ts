// A forget that cleans a hidden mark (another agent's answer in this thread, source agent:…) tells the screens nothing
// about it: a mark carries no words (publicMark), and the app (store.ts replaceMessage) would read «hidden» as taken
// back and remove the mark from the open chat. Invented data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const W = '../src'
process.env.FARO_SECRETS = 'file'
const { App } = await import(`${W}/app.ts`)
const { bus } = await import(`${W}/bus.ts`)
const { PROVIDERS } = await import(`${W}/providers/catalog.ts`)
const { isMark } = await import(`${W}/agents/conversations.ts`)
PROVIDERS.push({ id: 'fake-olvido-marca', label: 'Prueba', auth: 'none', defaultBaseUrl: 'http://fake.invalid', description: '', cacheStrategy: '', models: async () => [{ id: 'm', tools: true }], async *chat() { yield { type: 'done', finishReason: 'stop', message: { role: 'assistant', content: 'ok' }, usage: { input: 1, output: 1, cachedInput: 0 } } } } as any)

test('a forget that cleans a mark tells the screens nothing that would take it off', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-rev-marca-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('skills.enabled', false)
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  t.after(async () => {
    app.skills.stop()
    app.reflection.erased()
    app.backups.stop()
    await app.skills.idle()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-olvido-marca', model: 'm' } as any)
  const c = app.conversations.create(agent.id)
  const fact = 'Su hermana Lucía vive en Valencia con su perro Trufa'
  app.conversations.add(c.id, { role: 'user', content: 'Pregunta a Otro.', source: 'mac' })
  const markEvents: any[] = []
  const off0 = bus.subscribe((e: any) => { if (e.type === 'message.mark') markEvents.push(e) })
  const mark = app.conversations.add(c.id, { role: 'user', content: `Otro responde: ${fact}`, source: 'agent:Otro', hidden: true })
  off0()
  assert.ok(isMark(mark))
  const m = app.memory.remember({ content: fact, kind: 'fact', importance: 3, origin: 'stated', learnedBy: agent.id })
  const events: any[] = []
  const off = bus.subscribe((e: any) => events.push(e))
  app.memory.forget(m.id)
  off()
  const sent = events.filter((e) => e.type === 'message.updated' && e.message?.id === mark.id)
  assert.doesNotMatch(String(app.conversations.message(mark.id)?.content), /Trufa/, 'its stored words are cleaned')
  assert.equal(sent.length, 0, 'and no screen is told it was taken back')
})
