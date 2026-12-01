// A forget cleans what Faro keeps (memory/forget.ts) and tells the screens that hold it: the steps of a chat open on
// her iPhone, the chat's title in the list, a notice on Hoy, a line of the Bitácora. Before, only «memory.updated» went
// out, and an open screen kept the words she asked to forget until it read them again. Invented data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { bus } = await import('../src/bus.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
PROVIDERS.push({ id: 'fake-olvido-pantallas', label: 'Prueba', auth: 'none', defaultBaseUrl: 'http://fake.invalid', description: '', cacheStrategy: '', models: async () => [{ id: 'm', tools: true }], async *chat() { yield { type: 'done', finishReason: 'stop', message: { role: 'assistant', content: 'ok' }, usage: { input: 1, output: 1, cachedInput: 0 } } } } as any)

test('a forget tells the open screens about the steps, the title, the notice and the Bitácora line it cleaned', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-olvido-pantallas-'))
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
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-olvido-pantallas', model: 'm' } as any)
  const c = app.conversations.create(agent.id)
  const fact = 'Su hermana Lucía vive en Valencia con su perro Trufa'
  app.conversations.add(c.id, { role: 'user', content: 'Te cuento algo de mi familia.', source: 'mac' })
  const call = app.conversations.add(c.id, { role: 'assistant', content: '', source: 'agent', toolCalls: [{ id: 'k1', name: 'memory_remember', arguments: JSON.stringify({ content: fact }) }] })
  const result = app.conversations.add(c.id, { role: 'tool', toolCallId: 'k1', toolName: 'memory_remember', content: `Guardado: ${fact}` })
  app.db.run("UPDATE conversations SET title = ?, title_by = 'faro' WHERE id = ?", 'Su hermana Lucía vive en Valencia con su perro Trufa', c.id)
  const notice = app.notifications.send({ agentId: agent.id, title: 'Lucía vive en Valencia con su perro Trufa', body: fact })
  app.activity.add(agent.id, 'action', `Guardó: ${fact}`)
  const m = app.memory.remember({ content: fact, kind: 'fact', importance: 3, origin: 'stated', learnedBy: agent.id })

  const events: any[] = []
  const off = bus.subscribe((e: any) => events.push(e))
  app.memory.forget(m.id)
  off()

  // The chat open on a screen: each step it cleaned, as it is now.
  const updated = events.filter((e) => e.type === 'message.updated').map((e) => e.message)
  for (const id of [call.id, result.id]) {
    const sent = updated.find((x) => x.id === id)
    assert.ok(sent, `the screens hear about ${id === call.id ? 'the step' : 'its result'}`)
    assert.equal(sent.conversationId, c.id)
    assert.doesNotMatch(JSON.stringify(sent), /Trufa/)
  }
  assert.ok(!updated.some((x) => x.id !== call.id && x.id !== result.id), 'only what changed')
  // The list of chats, with its title.
  assert.ok(events.some((e) => e.type === 'conversation.updated' && e.conversation?.id === c.id && !/Trufa/.test(e.conversation.title)))
  // The notice: read again (and the copy the iPhone showed is taken away).
  assert.ok(events.some((e) => e.type === 'notification.seen' && Array.isArray(e.ids) && e.ids.includes(notice.id)))
  // The Bitácora.
  assert.ok(events.some((e) => e.type === 'activity'))
  // What the screens read again no longer says it.
  assert.doesNotMatch(JSON.stringify(app.db.all('SELECT title, body FROM notifications')), /Trufa/)
  assert.doesNotMatch(JSON.stringify(app.db.all('SELECT title, detail FROM activity')), /Trufa/)
})
