import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolContext } from '../src/tools/types.ts'

/*
 * P0.4 of the Muse audit (docs/proactividad-v3.md §4): idempotence by fact, not by day. `notify_user` accepts an
 * opaque stable `hecho`; the same fact twice keeps one durable notice (also across a restart), a different fact with
 * the same title does reach her, another agent's same word is another fact, and without `hecho` nothing changes.
 */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { coreTools } = await import('../src/tools/core.ts')

PROVIDERS.push({
  id: 'fixture-hecho', label: 'Fixture hecho', auth: 'none', defaultBaseUrl: 'http://invalid.test', description: '', cacheStrategy: '',
  async *chat() { throw new Error('the fixture never calls a model') },
  async models() { return [{ id: 'm', tools: true, vision: false }] },
})

const notify = () => coreTools.find((x) => x.name === 'notify_user')! as any

function setup(t: any, dataDir?: string, existing = false) {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), 'faro-hecho-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  // Midday, away from the default quiet hours (the test may run at any hour).
  app.db.setSetting('rhythm.quiet', { start: '01:00', end: '02:00' })
  const agent = existing ? app.db.get<{ id: string }>("SELECT id FROM agents WHERE role = 'main' ORDER BY created_at LIMIT 1")!.id : app.agents.create({ template: 'main', role: 'main', provider: 'fixture-hecho', model: 'm' } as any).id
  const chat = app.db.get<{ id: string }>("SELECT id FROM conversations WHERE agent_id = ? AND kind = 'chat' ORDER BY created_at LIMIT 1", agent)?.id ?? app.conversations.create(agent).id
  const ctx = (conversationId = chat): ToolContext => ({ app, agent: app.agents.get(agent), conversationId, runId: 'run-hecho', depth: 0, tainted: false, signal: new AbortController().signal }) as any
  t.after(() => {
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  return { app, agent, chat, ctx, dir }
}

const count = (app: any) => Number(app.db.get('SELECT COUNT(*) AS n FROM notifications')!.n)

test('P0.4 · the same hecho twice, even with different words, leaves one notice', async t => {
  const { app, ctx } = setup(t)
  const made = await notify().run({ title: 'La cita del dentista cambió', body: 'Ahora es a las 11:00.', asunto: 'dentista', hecho: 'cita:evt_123:cambio-hora' }, ctx())
  assert.match(made.content, /Guardado|Aviso enviado|enviada/)
  assert.equal(count(app), 1)
  const again = await notify().run({ title: 'Cambio en tu cita del dentista', body: 'Te la han movido: ahora a las 11:00.', asunto: 'dentista', hecho: 'cita:evt_123:cambio-hora' }, ctx())
  assert.doesNotMatch(again.content, /Error/)
  assert.equal(count(app), 1, 'retries and reformulations of the same fact keep one durable identity')
})

test('B089 · a repeated hecho is answered as already sent, not as «Aviso enviado»', async t => {
  const { app, ctx } = setup(t)
  const first = await notify().run({ title: 'Tómate la pastilla', body: 'Son las 9.', hecho: 'recordatorio-pastilla', urgency: 'high' }, ctx())
  assert.match(first.content, /Guardado|Aviso enviado/)
  // A later day: the receipt is still there, and nothing goes out.
  app.db.run("UPDATE notifications SET created_at = '2026-01-01T09:00:00.000Z'")
  const next = await notify().run({ title: 'Tómate la pastilla', body: 'Son las 9.', hecho: 'recordatorio-pastilla', urgency: 'high' }, ctx())
  assert.equal(count(app), 1)
  assert.doesNotMatch(next.content, /Aviso enviado/)
  assert.match(next.content, /ya se avis[oó] el 2026-01-01.*otro id/s)
})

test('P0.4 · a different hecho with the same title does reach her; without hecho nothing changes; another agent’s same word is another fact', async t => {
  const { app, agent, ctx } = setup(t)
  // The same title, two real revisions: a legitimate change must arrive.
  await notify().run({ title: 'Tu vuelo cambió', body: 'Sale a las 8:40.', hecho: 'vuelo:abc:revision-1' }, ctx())
  await notify().run({ title: 'Tu vuelo cambió', body: 'Sale a las 9:10.', hecho: 'vuelo:abc:revision-2' }, ctx())
  assert.equal(count(app), 2)
  // No hecho: the current behaviour, one notice per call.
  await notify().run({ title: 'Sin hecho', body: 'Uno.' }, ctx())
  await notify().run({ title: 'Sin hecho', body: 'Dos.' }, ctx())
  assert.equal(count(app), 4)
  // Another agent saying the same word is a different producer.
  const other = app.agents.create({ template: 'main', role: 'specialist', provider: 'fixture-hecho', model: 'm' } as any)
  const otherCtx = { ...ctx(), agent: app.agents.get(other.id) } as ToolContext
  const chat = app.conversations.create(other.id)
  await notify().run({ title: 'Tu vuelo cambió', body: 'Sale a las 9:10.', hecho: 'vuelo:abc:revision-2' }, { ...otherCtx, conversationId: chat.id })
  assert.equal(count(app), 5)
  assert.ok(agent)
})

test('P0.4 · the durable identity survives a restart: the same hecho after reopening faro.db is still one notice', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-hecho-restart-'))
  try {
    const first = setup(t, dir)
    await notify().run({ title: 'El cargo de 89 €', body: 'Amazon cobró dos veces.', hecho: 'cargo:amazon:dup-1' }, first.ctx())
    assert.equal(count(first.app), 1)
    const agentId = first.agent
    first.app.db.close()

    const second = setup(t, dir, true)
    const chat = second.app.conversations.create(agentId)
    const ctx = { app: second.app, agent: second.app.agents.get(agentId), conversationId: chat.id, runId: 'run-hecho-2', depth: 0, tainted: false, signal: new AbortController().signal } as any
    await notify().run({ title: 'Cargo duplicado de Amazon', body: 'Dos veces, 89 €.', hecho: 'cargo:amazon:dup-1' }, ctx)
    assert.equal(count(second.app), 1, 'the id was derived from the fact, not from the moment')
    second.app.db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P0.4 · hecho is validated: an id, not a phrase, at most 120 characters', async t => {
  const { ctx } = setup(t)
  await assert.rejects(() => notify().run({ title: 'x', body: 'y', hecho: 'una frase con espacios' }, ctx()), /hecho/)
  await assert.rejects(() => notify().run({ title: 'x', body: 'y', hecho: 'a'.repeat(121) }, ctx()), /hecho/)
  await assert.rejects(() => notify().run({ title: 'x', body: 'y', hecho: '' }, ctx()), /hecho/)
})
