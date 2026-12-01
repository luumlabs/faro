// A forget cleans a chat's task progress, and the cleaned copy says it is newer: an open screen only takes a stored
// copy newer than the one it shows (ui/src/api/store.ts setTaskProgress), so it keeps no forgotten words. Invented data.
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
PROVIDERS.push({ id: 'fake-olvido-progreso', label: 'Prueba', auth: 'none', defaultBaseUrl: 'http://fake.invalid', description: '', cacheStrategy: '', models: async () => [{ id: 'm', tools: true }], async *chat() { yield { type: 'done', finishReason: 'stop', message: { role: 'assistant', content: 'ok' }, usage: { input: 1, output: 1, cachedInput: 0 } } } } as any)

test('a forget cleans a chat\'s task progress, and the cleaned copy is newer than the one on screen', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-rev-progreso-'))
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
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-olvido-progreso', model: 'm' } as any)
  const c = app.conversations.create(agent.id)
  const fact = 'Su hermana Lucía vive en Valencia con su perro Trufa'
  const updatedAt = '2026-12-01T10:00:00.000Z'
  app.conversations.setTaskProgress(c.id, { status: 'done', goal: fact, done: [`Guardó: ${fact}`], pending: [], steps: 1, round: 1, updatedAt })
  const m = app.memory.remember({ content: fact, kind: 'fact', importance: 3, origin: 'stated', learnedBy: agent.id })
  const events: any[] = []
  const off = bus.subscribe((e: any) => events.push(e))
  app.memory.forget(m.id)
  off()
  const after = app.conversations.get(c.id).taskProgress
  assert.doesNotMatch(JSON.stringify(after), /Trufa/, 'the stored copy is cleaned')
  assert.ok(Date.parse(after.updatedAt) > Date.parse(updatedAt), 'and says it is newer than the copy screens show')
  assert.ok(events.some((e) => e.type === 'conversation.updated' && e.conversation?.id === c.id && Date.parse(e.conversation.taskProgress?.updatedAt) > Date.parse(updatedAt)), 'screens are told the newer copy')
})
