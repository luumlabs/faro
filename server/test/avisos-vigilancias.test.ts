import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * A watch of hers looks every few minutes by running its command (a look that changes nothing). agendaTick is the beat
 * (every 20 s); a due watch looks again whenever its next_run_at is not moved, and what moves it is the write at the end
 * of the look. When that write fails (a full or read-only disk) the command must not run at every beat; when the look left
 * the watch due on purpose (Faro paused, or its run under way, while the command ran) it must not wait a whole interval
 * either. Data invented.
 */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { agendaTick, looker } = await import('../src/services/agenda.ts')

const settle = async () => { for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r)) }
const MINUTE = 60_000

function setup(t: any, minutes = 10) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const dir = mkdtempSync(join(tmpdir(), 'faro-avisos-vigilancia-'))
  const app = new App({ dataDir: dir, realMac: true })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'm', reasoning: 'off', tools: ['shell', 'tasks', 'notify'] } as any)
  const task = app.tasks.create({ agentId: agent.id, title: 'Correo de Laura', instructions: 'Avísale si escribió Laura.', schedule: { type: 'watch', minutes, command: 'echo hola' }, createdBy: 'user' })
  /** `during`: what happens while its command runs (she pauses Faro, its run starts). */
  const calls = { looks: 0, during: () => {} }
  const original = looker.look
  looker.look = async () => {
    calls.looks++
    calls.during()
    return { ok: true, out: 'linea fija\n' } as any
  }
  app.db.run('UPDATE tasks SET next_run_at = ? WHERE id = ?', new Date(Date.now() - MINUTE).toISOString(), task.id)
  t.after(() => {
    looker.look = original
    t.mock.timers.reset()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  /** The beat, every 20 s, for this long. */
  const beats = async (minutes: number) => {
    for (let n = 0; n < minutes * 3; n++) {
      t.mock.timers.tick(20_000)
      agendaTick(app)
      await settle()
    }
  }
  return { app, task, calls, beats }
}

test('a watch whose bookkeeping write fails looks once per interval, not at every beat', async (t) => {
  const { app, calls, beats } = setup(t)
  // The disk refuses the write that moves next_run_at.
  t.mock.method(app.tasks, 'looked', () => {
    throw new Error('disk I/O error')
  })
  await beats(2)
  assert.equal(calls.looks, 1, `${calls.looks} runs of its command in 6 beats (2 minutes)`)
  // Its own interval after the first look it looks again, once, and so on: every 10 minutes, not every 20 seconds.
  await beats(9)
  assert.equal(calls.looks, 2)
  await beats(10)
  assert.equal(calls.looks, 3)
})

test('with the write working, a watch still looks every interval and its due time moves', async (t) => {
  const { app, task, calls, beats } = setup(t)
  await beats(9)
  assert.equal(calls.looks, 1)
  const due = Date.parse(app.tasks.find(task.id)!.nextRunAt!)
  assert.ok(due - Date.now() > 0 && due - Date.now() <= 10 * MINUTE, 'next look is within its interval')
  await beats(2)
  assert.equal(calls.looks, 2, 'looks again when its interval passes')
})

test('a look that ended waiting because she paused Faro while its command ran looks again at the next beat after she resumes, not an hour later', async (t) => {
  const { app, task, calls, beats } = setup(t, 60)
  const due = app.tasks.find(task.id)!.nextRunAt
  calls.during = () => app.db.setSetting('paused', true)
  await beats(1 / 3)
  assert.equal(calls.looks, 1)
  assert.equal(app.tasks.find(task.id)!.nextRunAt, due, 'the look waited: it kept nothing and did not move its due time')
  // Paused, the beat does nothing.
  await beats(1)
  assert.equal(calls.looks, 1)
  calls.during = () => {}
  app.db.setSetting('paused', false)
  await beats(1 / 3)
  assert.equal(calls.looks, 2, 'the first beat after she resumes looks again')
  // That look wrote its due time: the watch keeps its hour.
  await beats(5)
  assert.equal(calls.looks, 2)
})

test('a look that ended waiting because its run was under way looks again at the next beat once that run is over', async (t) => {
  const { app, calls, beats } = setup(t, 60)
  let running = false
  t.mock.method(app, 'runningSince', () => (running ? Date.now() : undefined))
  calls.during = () => {
    running = true
  }
  await beats(1 / 3)
  assert.equal(calls.looks, 1)
  calls.during = () => {}
  await beats(1)
  assert.equal(calls.looks, 1, 'not while its run goes on')
  running = false
  await beats(1 / 3)
  assert.equal(calls.looks, 2)
})

test('a watch whose due time was moved by hand (she edited it, or a repair) looks at once even within its interval', async (t) => {
  const { app, task, calls, beats } = setup(t)
  t.mock.method(app.tasks, 'looked', () => {
    throw new Error('disk I/O error')
  })
  await beats(1)
  assert.equal(calls.looks, 1)
  app.db.run('UPDATE tasks SET next_run_at = ? WHERE id = ?', new Date(Date.now() - MINUTE).toISOString(), task.id)
  await beats(1)
  assert.equal(calls.looks, 2, 'a due time that moved is a new moment')
})
