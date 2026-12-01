import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The memory model she may choose (memoryModel) is for the agents that already think with a connected service. An
 * agent she put on a model on her Mac keeps its text on the Mac, and an incognito chat keeps its words with the model
 * it thinks with: neither is summarised nor reflected on by the memory model (audit 2, A035).
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

const calls: { provider: string; text: string }[] = []
for (const pid of ['fake-memoria', 'fake-suya']) {
  PROVIDERS.push({
    id: pid,
    label: pid,
    auth: 'none',
    defaultBaseUrl: 'http://fake.invalid',
    description: '',
    cacheStrategy: '',
    async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
      calls.push({ provider: pid, text: req.messages.map((m) => m.content).join('\n') })
      yield { type: 'done', finishReason: 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: '- Resumen.' } }
    },
    async models() {
      return [{ id: 'm', tools: true, vision: false }]
    },
  })
}

function setup() {
  calls.length = 0
  const dir = mkdtempSync(join(tmpdir(), 'faro-modelo-privado-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-memoria', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const faro = app.agents.create({ template: 'main', role: 'main', name: 'Faro', provider: 'fake-suya', model: 'm', reasoning: 'off' } as any)
  const enLaMac = app.agents.create({ template: 'researcher', name: 'En la Mac', provider: 'local', model: 'm', reasoning: 'off' } as any)
  const cleanup = async () => {
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  }
  return { app, faro: app.agents.get(faro.id), enLaMac: app.agents.get(enLaMac.id), cleanup }
}

test('an agent on a model on her Mac, and words of an incognito chat, never go to the memory model', async () => {
  const { app, faro, enLaMac, cleanup } = setup()
  try {
    assert.deepEqual(app.reflection.model(faro), { provider: 'fake-memoria', model: 'm' }, 'her choice holds for the rest')
    assert.deepEqual(app.reflection.model(enLaMac), { provider: 'local', model: 'm' })
    assert.deepEqual(app.reflection.model(faro, true), { provider: 'fake-suya', model: 'm' })
  } finally {
    await cleanup()
  }
})

test('compacting a long incognito chat asks the model that chat thinks with, not the memory model', async () => {
  const { app, faro, cleanup } = setup()
  try {
    const chat = app.conversations.create(faro.id)
    app.db.run('UPDATE conversations SET incognito = 1 WHERE id = ?', chat.id)
    for (let i = 0; i < 12; i++) {
      app.conversations.add(chat.id, { role: 'user', content: `Algo privado número ${i}`, source: 'mac' })
      app.conversations.add(chat.id, { role: 'assistant', content: `Respuesta ${i}`, source: 'agent' })
    }
    await app.reflection.compact(chat.id, faro)
    assert.ok(calls.length >= 1, 'it was compacted')
    assert.deepEqual([...new Set(calls.map((c) => c.provider))], ['fake-suya'])
    // Work carried from an incognito chat (the turn says so) stays the same way.
    calls.length = 0
    const work = app.conversations.create(faro.id, 'task')
    for (let i = 0; i < 12; i++) {
      app.conversations.add(work.id, { role: 'user', content: `Encargo ${i}`, source: 'agent:x' })
      app.conversations.add(work.id, { role: 'assistant', content: `Hecho ${i}`, source: 'agent' })
    }
    await app.reflection.compact(work.id, faro, true)
    assert.ok(calls.length >= 1)
    assert.deepEqual([...new Set(calls.map((c) => c.provider))], ['fake-suya'])
  } finally {
    await cleanup()
  }
})
