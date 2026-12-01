import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { App as AppType } from '../src/app.ts'
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

/*
 * P0.1 of the Muse audit (docs/proactividad-v3.md §1): a check that follows a source («avísame si cambia esta cita»).
 * Same revision many times → no model call; a new revision → one pass, one notice at most; the calendar event is
 * never modified; she can cancel it; a revoked source skips it with a reason; a restart between revisions keeps the
 * checkpoint and does not narrate the same change twice.
 */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const V = await import('../src/services/vigia.ts')
/** One check as the apps read it, from the list they read (the latest done ones included). */
const checkOf = (app: Parameters<typeof V.listChecks>[0], id: string) => V.listChecks(app, { all: true }).find((c) => c.id === id)!
const { internalCalendar } = await import('../src/services/internal-calendar.ts')

type Reply = { text?: string; calls?: { name: string; args: unknown }[] }
const script = { plan: (_said: string): Reply => ({ text: 'NADA' }), after: (_tool: string): Reply => ({ text: 'NADA' }), said: [] as string[], calls: 0 }

PROVIDERS.push({
  id: 'fake-fuente',
  label: 'Fake source',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    script.calls++
    const said = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
    script.said.push(said)
    const last = req.messages.at(-1)
    const r: Reply = last?.role === 'tool' ? script.after(last.content) : script.plan(said)
    const n = script.calls
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 10, output: 5, cachedInput: 0, costUsd: 0.0001 },
      message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `f${n}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false, reasoningLevels: ['off', 'low', 'high', 'max'] }]
  },
})

const draft = {
  calendarId: 'faro',
  title: 'Dentista',
  start: '2026-12-01T10:00:00.000Z',
  end: '2026-12-01T11:00:00.000Z',
  allDay: false,
  timeZone: 'America/New_York',
  location: 'Calle Mayor 3',
  notes: 'Llevar la tarjeta',
  repeat: 'none' as const,
  reminderMinutes: 15,
}

const pad = (n: number) => String(n).padStart(2, '0')
/** Her quiet hours around now (inside) or well after it (outside), so triage does not depend on the hour the test runs. */
function quietNow(app: AppType, inside: boolean) {
  const h = new Date().getHours()
  const start = inside ? (h + 23) % 24 : (h + 2) % 24
  app.db.setSetting('rhythm.quiet', { start: `${pad(start)}:00`, end: `${pad((start + 6) % 24)}:00` })
}
const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10))
  assert.ok(cond(), 'timed out waiting')
}

function setup(t: any, dataDir?: string, existing = false) {
  script.plan = () => ({ text: 'NADA' })
  script.after = () => ({ text: 'NADA' })
  script.said = []
  script.calls = 0
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), 'faro-seguimiento-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const agent = existing ? app.agents.main()! : app.agents.create({ template: 'main', role: 'main', provider: 'fake-fuente', model: 'm' } as any)
  quietNow(app, false)
  t.after(() => {
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  return { app, agent, dir }
}

/** A real internal-calendar event (Faro's own, no Apple access) and the revision Faro already has of it. */
function appointment(app: AppType) {
  const calendar = internalCalendar(app)
  const event = calendar.create(draft, randomUUID())
  const record = calendar.record(event.id)!
  return { calendar, event, revision: record.revision, payload: () => app.db.get<{ payload: string }>('SELECT payload FROM faro_calendar_records WHERE id = ?', event.id)!.payload }
}

function follow(app: AppType, agentId: string, event: { id: string }, revision: unknown) {
  return V.planCheck(app, {
    agentId,
    conversationId: null,
    inMinutes: 60,
    reason: 'Por si cambia la hora de la cita',
    what: 'Si la cita del dentista cambió de hora o de día',
    source: { tipo: 'calendar', id: event.id },
    revision,
    doneWhen: 'cuando la cita ya no cambie',
  })
}

test('P0.1 · plan_check with a source is validated and projected: kind, id, revision and what would end it', t => {
  const { app, agent } = setup(t)
  const { event, revision } = appointment(app)
  assert.throws(() => V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 60, reason: 'x', what: 'y', source: { tipo: 'rss', id: 'feed' } }), /calendar, mail, finance o connector/)
  assert.throws(() => V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 60, reason: 'x', what: 'y', source: { tipo: 'calendar', id: '   ' } }), /necesita un id/)
  // What would end it is kept with or without a source (it is words for the look to come): first calls used to be
  // refused for lacking one.
  const loose = V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 60, reason: 'x', what: 'sin fuente', doneWhen: 'cuando cambie' })
  assert.deepEqual([loose.check.doneWhen, loose.check.source], ['cuando cambie', null])
  V.cancelCheck(app, agent.id, loose.check.id)
  const made = follow(app, agent.id, event, revision)
  assert.deepEqual(made.check.source, { kind: 'calendar', id: event.id, revision })
  assert.equal(made.check.doneWhen, 'cuando la cita ya no cambie')
  assert.equal(made.check.attempts, 0)
  assert.equal(made.check.improductive, false)
  const listed = V.listChecks(app, { agentId: agent.id }).find((c) => c.id === made.check.id)!
  assert.deepEqual(listed.source, { kind: 'calendar', id: event.id, revision })
  assert.equal(checkOf(app, listed.id).doneWhen, 'cuando la cita ya no cambie')
  assert.equal(checkOf(app, listed.id).state, 'pending')
  // Without a source it is the same check as v2: no source, no done_when, no early trigger.
  const plain = V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 60, reason: 'x', what: 'Otra cosa distinta' })
  assert.equal(plain.check.source, null)
  assert.equal(plain.check.doneWhen, null)
})

test('P0.1 · the same revision five times wakes nothing; a new revision runs one pass and leaves at most one notice; the event is byte-identical', async t => {
  const { app, agent } = setup(t)
  const { event, revision, payload } = appointment(app)
  const before = payload()
  const { check } = follow(app, agent.id, event, revision)
  for (let i = 0; i < 5; i++) assert.equal(V.runChecksForSource(app, 'calendar', event.id, revision), 0, `synced ${i + 1}`)
  assert.equal(script.calls, 0, 'no model call was made')
  assert.equal(app.notifications.list().length, 0)
  assert.equal(checkOf(app, check.id).status, 'pending', 'still following: the revision did not change')

  // A real change: the model tells her, and the check ends.
  script.plan = () => ({ calls: [{ name: 'notify_user', args: { title: 'La cita del dentista cambió', body: 'Ahora es a las 11:00 el día 1.', nivel: 'ahora', por_que_ahora: 'alguien_espera' } }] })
  script.after = () => ({ text: 'Hecho.' })
  assert.equal(V.runChecksForSource(app, 'calendar', event.id, revision + 1), 1)
  await until(() => checkOf(app, check.id).status === 'done')
  assert.equal(script.calls, 2, 'one pass: the plan step and the after-step')
  assert.equal(app.notifications.list().length, 1, 'one notice, not more')
  const done = checkOf(app, check.id)
  assert.equal(done.attempts, 1)
  assert.ok(done.lastAttemptAt)
  assert.equal(done.source!.revision, revision + 1, 'the checkpoint holds the revision it saw')
  assert.match(script.said.find((s) => s.includes('Sigue esta fuente')) ?? '', /Sigue esta fuente: calendar\/faro:/)
  assert.match(script.said.find((s) => s.includes('Terminado cuando')) ?? '', /cuando la cita ya no cambie/)
  // It is one-shot: after running it, the same source does not wake it again.
  assert.equal(V.runChecksForSource(app, 'calendar', event.id, revision + 2), 0)
  assert.equal(payload(), before, 'the appointment itself was never modified')
})

test('P0.1 · internal calendar.save publishes calendar.changed and the watcher runs the check (not the model by itself)', async t => {
  const { app, agent } = setup(t)
  const { calendar, event, revision } = appointment(app)
  const { check } = follow(app, agent.id, event, revision)
  const off = V.watchCheckSources(app)
  t.after(off)
  calendar.update({ ...event, title: 'Dentista (nueva hora)', start: '2026-12-01T12:00:00.000Z', end: '2026-12-01T13:00:00.000Z' })
  await until(() => checkOf(app, check.id).status === 'done')
  assert.equal(script.calls, 1, 'one pass, no notice tools called')
  // The same source synced again with no change does not start another pass.
  assert.equal(V.runChecksForSource(app, 'calendar', event.id, checkOf(app, check.id).source!.revision), 0)
  off()
})

test('P0.1 · cancelling the check stops any later revision; a revoked source skips it with a reason and runs nothing', async t => {
  const { app, agent } = setup(t)
  const { event, revision } = appointment(app)

  const cancelled = follow(app, agent.id, event, revision)
  V.cancelCheck(app, agent.id, cancelled.check.id)
  assert.equal(V.runChecksForSource(app, 'calendar', event.id, revision + 1), 0)

  const revoked = follow(app, agent.id, event, revision)
  assert.equal(V.skipChecksForSource(app, 'calendar', event.id, 'la persona revocó el permiso del calendario'), 1)
  const skipped = checkOf(app, revoked.check.id)
  assert.equal(skipped.status, 'skipped')
  assert.match(skipped.result ?? '', /revocó el permiso/)
  assert.equal(V.runChecksForSource(app, 'calendar', event.id, revision + 2), 0)
  assert.equal(script.calls, 0)
})

test('P0.1 · a restart between revisions keeps the checkpoint: the change already seen is not narrated again', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-seguimiento-restart-'))
  try {
    script.plan = () => ({ text: 'NADA' })
    script.after = () => ({ text: 'NADA' })
    script.said = []
    script.calls = 0
    // First process: she plans the follow-up and syncs once with the revision it already saw.
    const first = new App({ dataDir: dir, realMac: false })
    first.db.setSetting('memory.reflectDelayMs', 3_600_000)
    first.db.setSetting('skills.reviewDelayMs', 3_600_000)
    const agent = first.agents.create({ template: 'main', role: 'main', provider: 'fake-fuente', model: 'm' } as any)
    quietNow(first, false)
    const calendar = internalCalendar(first)
    const event = calendar.create(draft, randomUUID())
    const revision = calendar.record(event.id)!.revision
    const { check } = follow(first, agent.id, event, revision)
    assert.equal(V.runChecksForSource(first, 'calendar', event.id, revision), 0)
    assert.equal(first.db.get<{ source: string }>('SELECT source FROM checks WHERE id = ?', check.id)!.source.includes(`"revision":${revision}`), true)
    first.db.close()

    // Second process, same database: the same revision does not wake it; a new one does, once.
    const second = new App({ dataDir: dir, realMac: false })
    try {
      second.db.setSetting('memory.reflectDelayMs', 3_600_000)
      second.db.setSetting('skills.reviewDelayMs', 3_600_000)
      quietNow(second, false)
      assert.equal(V.runChecksForSource(second, 'calendar', event.id, revision), 0)
      assert.equal(script.calls, 0)
      assert.equal(V.runChecksForSource(second, 'calendar', event.id, revision + 1), 1)
      await until(() => checkOf(second, check.id).status === 'done')
      assert.equal(script.calls, 1)
      assert.equal(checkOf(second, check.id).source!.revision, revision + 1)
    } finally {
      second.db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P0.1 · the doctor counts attempts when a source check starts, so a repeated follow-up is visible', async t => {
  const { app, agent } = setup(t)
  const { event, revision } = appointment(app)
  const { check } = follow(app, agent.id, event, revision)
  V.runChecksForSource(app, 'calendar', event.id, revision + 1)
  await until(() => checkOf(app, check.id).status === 'done')
  assert.equal(checkOf(app, check.id).attempts, 1)
  assert.ok(checkOf(app, check.id).lastAttemptAt)
})
