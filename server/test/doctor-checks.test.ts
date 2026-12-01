import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

/*
 * P0.3 of the Muse audit (docs/proactividad-v3.md §3): the doctor. A pass cut by a quit or a crash is closed as
 * abandoned (never «running» forever), a check whose pass never started is freed by a 15 min lease (retried once, then
 * failed), attempts are written when a pass starts, and a follow-up that ran five times without telling or asking her
 * anything is marked improductive — shown, suggested for cancel, never deleted or cancelled on its own.
 */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const V = await import('../src/services/vigia.ts')
/** One check as the apps read it, from the list they read (the latest done ones included). */
const checkOf = (app: Parameters<typeof V.listChecks>[0], id: string) => V.listChecks(app, { all: true }).find((c) => c.id === id)!
const R = await import('../src/services/rhythm.ts')

type Reply = { text?: string; calls?: { name: string; args: unknown }[] }
const script = { plan: (_said: string): Reply => ({ text: 'NADA' }), after: (_tool: string): Reply => ({ text: 'NADA' }), calls: 0 }

PROVIDERS.push({
  id: 'fake-doctor',
  label: 'Fake doctor',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    script.calls++
    const last = req.messages.at(-1)
    const r: Reply = last?.role === 'tool' ? script.after(last.content) : script.plan('')
    const n = script.calls
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 10, output: 5, cachedInput: 0, costUsd: 0.0001 },
      message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `d${n}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false, reasoningLevels: ['off', 'low', 'high', 'max'] }]
  },
})

function setup(t: any) {
  script.plan = () => ({ text: 'NADA' })
  script.after = () => ({ text: 'NADA' })
  script.calls = 0
  const dir = mkdtempSync(join(tmpdir(), 'faro-doctor-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-doctor', model: 'm' } as any)
  t.after(() => {
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  return { app, agent }
}

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10))
  assert.ok(cond(), 'timed out waiting')
}

test('P0.3 · a pass cut by a restart is closed as abandoned; Ajustes does not count it as running, but its cost is summed', t => {
  const { app, agent } = setup(t)
  const started = new Date().toISOString()
  app.db.insert('background_runs', { id: 'bgr_cut', kind: 'vigia', agent_id: agent.id, started_at: started, status: 'running', cost_usd: 0.5 })
  app.db.insert('background_runs', { id: 'bgr_quiet', kind: 'check', agent_id: agent.id, started_at: started, ended_at: started, status: 'quiet', cost_usd: 0.25, notified: 1, asked: 0 })
  app.db.insert('background_runs', { id: 'bgr_skipped', kind: 'check', agent_id: agent.id, started_at: started, status: 'skipped' })
  V.initProactive(app)
  const cut = app.db.get<{ status: string; ended_at: string | null }>('SELECT status, ended_at FROM background_runs WHERE id = ?', 'bgr_cut')!
  assert.equal(cut.status, 'abandoned')
  assert.ok(cut.ended_at)
  const today = R.passesToday(app.db)
  assert.equal(today.runs, 1, 'the abandoned pass is not «one still running», and skipped is not a look')
  assert.equal(today.told, 1)
  assert.equal(today.costUsd, 0.75, 'the abandoned pass cost is still counted')
  assert.equal(app.db.get("SELECT status FROM background_runs WHERE id = 'bgr_cut'")!.status, 'abandoned')
})

test('P0.3 · a running check past its 15 min lease is freed once and fails the second time; a live pass is not stolen', t => {
  const { app, agent } = setup(t)
  const made = V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 60, reason: 'Por si contesta', what: 'Si contestó el casero' })
  const stale = (attempts: number) =>
    app.db.run("UPDATE checks SET status = 'running', attempts = ?, last_attempt_at = ? WHERE id = ?", attempts, ago(20), made.check.id)
  stale(1)
  assert.equal(checkOf(app, made.check.id).state, 'stuck', 'the view says it is stuck')
  assert.equal(V.sweepCheckLeases(app), 1)
  const retried = checkOf(app, made.check.id)
  assert.equal(retried.status, 'pending')
  assert.match(retried.result ?? '', /no llegó a empezar; se reintenta/)
  assert.equal(retried.lastAttemptAt, null)
  assert.equal(V.sweepCheckLeases(app), 0, 'it is not running any more: no second sweep')
  // Second lease expiry: it already had its retry, so it fails visibly instead of looping.
  stale(2)
  assert.equal(V.sweepCheckLeases(app), 1)
  const failed = checkOf(app, made.check.id)
  assert.equal(failed.status, 'failed')
  assert.match(failed.result ?? '', /no llegó a empezar/)
  assert.ok(failed.ranAt)

  // Its pass is still queued or running in the agent's background conversation: the doctor waits.
  V.backgroundConversation(app, agent.id)
  stale(2)
  ;(app.runtime as any).isRunning = () => true
  assert.equal(V.sweepCheckLeases(app), 0)
  assert.equal(checkOf(app, made.check.id).status, 'running')
})

test('P0.3 · attempts and last_attempt_at are written when the pass starts', async t => {
  const { app, agent } = setup(t)
  const made = V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 60, reason: 'Por si contesta', what: 'Si contestó el casero' })
  app.db.run('UPDATE checks SET due_at = ? WHERE id = ?', ago(1), made.check.id)
  assert.equal(V.runDueChecks(app), 1)
  await until(() => checkOf(app, made.check.id).status === 'done')
  const done = checkOf(app, made.check.id)
  assert.equal(done.attempts, 1)
  assert.ok(done.lastAttemptAt)
})

test('P0.3 · a check run 5 times without telling or asking her anything shows as improductive, is suggested for cancel and is never deleted', async t => {
  const { app, agent } = setup(t)
  const made = V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 60, reason: 'Mirar si hay algo interesante', what: 'Si hay algo interesante en su correo' })
  app.db.run("UPDATE checks SET status = 'pending', looks = 5, notified = 0, asked = 0 WHERE id = ?", made.check.id)
  const improductive = checkOf(app, made.check.id)
  assert.equal(improductive.improductive, true)
  const prompt = V.vigiaPrompt(app, agent.id)
  assert.match(prompt, /intentos sin decirle ni preguntarle nada/)
  assert.match(prompt, new RegExp(made.check.id))
  // It is not cancelled or deleted on its own.
  assert.ok(app.db.get('SELECT 1 FROM checks WHERE id = ?', made.check.id))
  // One run that told her something is enough to stop calling it improductive.
  app.db.run('UPDATE checks SET notified = 1 WHERE id = ?', made.check.id)
  assert.equal(checkOf(app, made.check.id).improductive, false)
  assert.doesNotMatch(V.vigiaPrompt(app, agent.id), /intentos sin decirle ni preguntarle nada/)
})

test('P0.3 · a pass that told her something counts as productive for the check it was following', async t => {
  const { app, agent } = setup(t)
  const made = V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 60, reason: 'Por si contesta', what: 'Si contestó el casero' })
  app.db.run('UPDATE checks SET due_at = ? WHERE id = ?', ago(1), made.check.id)
  script.plan = () => ({ calls: [{ name: 'notify_user', args: { title: 'El casero contestó', body: 'Dice que sí, que el martes.', nivel: 'resumen' } }] })
  script.after = () => ({ text: 'Hecho.' })
  assert.equal(V.runDueChecks(app), 1)
  await until(() => checkOf(app, made.check.id).status === 'done')
  const done = checkOf(app, made.check.id)
  assert.equal(done.notified, 1, 'it told her something')
  assert.equal(done.improductive, false)
  assert.equal(app.db.get('SELECT notified FROM background_runs ORDER BY started_at DESC LIMIT 1')!.notified, 1)
})

test('A160 · a check that plans its next look from its own pass keeps counting: five empty looks in a row are improductive, and one that told her resets it', async t => {
  const { app, agent } = setup(t)
  const what = 'Si hay algo interesante en su correo'
  V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 60, reason: 'Mirar si hay algo', what })
  const pending = () => app.db.all<{ id: string }>("SELECT id FROM checks WHERE status = 'pending'")
  const lookAgain = async (calls: { name: string; args: unknown }[]) => {
    const [row] = pending()
    app.db.run('UPDATE checks SET due_at = ? WHERE id = ?', ago(1), row!.id)
    script.plan = () => ({ calls })
    script.after = () => ({ text: 'NADA' })
    assert.equal(V.runDueChecks(app), 1)
    await until(() => checkOf(app, row!.id).status === 'done')
    await until(() => pending().length === 1)
  }
  const replan = [{ name: 'plan_check', args: { en_minutos: 60, motivo: 'Por si acaso', que_mirar: what } }]
  for (let i = 0; i < 4; i++) await lookAgain(replan)
  assert.equal(checkOf(app, pending()[0]!.id).looks, 4, 'the new row carries the looks already made')
  assert.equal(checkOf(app, pending()[0]!.id).attempts, 0, 'its own tries start again: a failure is retried as for any check')
  assert.equal(checkOf(app, pending()[0]!.id).improductive, false)
  await lookAgain(replan)
  const chain = checkOf(app, pending()[0]!.id)
  assert.equal(chain.looks, 5)
  assert.equal(chain.improductive, true)
  assert.match(V.vigiaPrompt(app, agent.id), /intentos sin decirle ni preguntarle nada/)
  // A look that tells her something makes the whole chain productive.
  await lookAgain([...replan, { name: 'notify_user', args: { title: 'Hay algo', body: 'Te escribió el casero.', nivel: 'resumen' } }])
  const after = checkOf(app, pending()[0]!.id)
  assert.equal(after.improductive, false)
  assert.ok(after.notified >= 1)
})

test('a try that failed and was retried is not a look: the chain counts only the passes that ended', async t => {
  const { app, agent } = setup(t)
  const what = 'Si llegó la respuesta del banco'
  V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 60, reason: 'Esperando al banco', what })
  const pending = () => app.db.all<{ id: string }>("SELECT id FROM checks WHERE status = 'pending'")
  const [row] = pending()
  // Two tries fail (the network not back yet), the third looks and plans the next one.
  script.plan = () => {
    throw new Error('fetch failed')
  }
  for (let i = 0; i < 2; i++) {
    app.db.run('UPDATE checks SET due_at = ?, retry_at = NULL WHERE id = ?', ago(1), row!.id)
    assert.equal(V.runDueChecks(app), 1)
    await until(() => checkOf(app, row!.id).status === 'pending' && checkOf(app, row!.id).attempts === i + 1)
  }
  app.db.run('UPDATE checks SET due_at = ?, retry_at = NULL WHERE id = ?', ago(1), row!.id)
  script.plan = () => ({ calls: [{ name: 'plan_check', args: { en_minutos: 60, motivo: 'Por si acaso', que_mirar: what } }] })
  script.after = () => ({ text: 'NADA' })
  assert.equal(V.runDueChecks(app), 1)
  await until(() => checkOf(app, row!.id).status === 'done')
  await until(() => pending().length === 1)
  assert.equal(checkOf(app, row!.id).attempts, 3)
  assert.equal(checkOf(app, pending()[0]!.id).looks, 1, 'one look, not three')
})

test('A160 · a check planned again from its own pass keeps its retries: after two looks a passing failure waits for another try, and its lease frees it once', async t => {
  const { app, agent } = setup(t)
  const what = 'Si llegó la respuesta del banco'
  V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 60, reason: 'Esperando al banco', what })
  const pending = () => app.db.all<{ id: string }>("SELECT id FROM checks WHERE status = 'pending'")
  const replan = [{ name: 'plan_check', args: { en_minutos: 60, motivo: 'Por si acaso', que_mirar: what } }]
  for (let i = 0; i < 2; i++) {
    const [row] = pending()
    app.db.run('UPDATE checks SET due_at = ? WHERE id = ?', ago(1), row!.id)
    script.plan = () => ({ calls: replan })
    script.after = () => ({ text: 'NADA' })
    assert.equal(V.runDueChecks(app), 1)
    await until(() => checkOf(app, row!.id).status === 'done')
    await until(() => pending().length === 1)
  }
  const [third] = pending()
  assert.equal(checkOf(app, third!.id).looks, 2)
  // The third look's pass fails (the network not back yet): it waits for another try, as a new check would.
  app.db.run('UPDATE checks SET due_at = ? WHERE id = ?', ago(1), third!.id)
  script.plan = () => {
    throw new Error('fetch failed')
  }
  assert.equal(V.runDueChecks(app), 1)
  await until(() => checkOf(app, third!.id).status !== 'running')
  const after = app.db.get<{ status: string; attempts: number; retry_at: string | null }>('SELECT status, attempts, retry_at FROM checks WHERE id = ?', third!.id)!
  assert.equal(after.status, 'pending')
  assert.equal(after.attempts, 1)
  assert.ok(after.retry_at, 'it has a time to try again')
  // A pass that never started is freed once by its lease, not failed at once.
  app.db.run("UPDATE checks SET status = 'running', attempts = 1, last_attempt_at = ? WHERE id = ?", ago(30), third!.id)
  assert.equal(V.sweepCheckLeases(app), 1)
  assert.equal(checkOf(app, third!.id).status, 'pending')
})
