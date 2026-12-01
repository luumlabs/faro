import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QueueItem } from '../src/agents/runtime.ts'
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { Tool } from '../src/tools/types.ts'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const V = await import('../src/services/vigia.ts')
const R = await import('../src/services/rhythm.ts')
const A = await import('../src/services/attention.ts')
const P = await import('../src/services/proactivity.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { passRefusal } = await import('../src/gate/background.ts')
const { publicMessage } = await import('../src/agents/conversations.ts')

PROVIDERS.push({
  id: 'fake-proactivity-audit', label: 'Fake', auth: 'none', defaultBaseUrl: 'http://fake.invalid', description: '', cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const tools = req.messages.some((m) => m.role === 'tool')
    yield { type: 'done', usage: { input: 10, output: 1, cachedInput: 0 }, finishReason: tools ? 'stop' : 'tool_calls', message: { role: 'assistant', content: tools ? 'NADA' : '',
      ...(tools ? {} : { toolCalls: [{ id: 'audit_send', name: 'notify_user', arguments: '{}' }] }) } }
  },
  async models() { return [{ id: 'm', tools: true, vision: false }] },
})

function setup(t: TestContext, live = false) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-proactivity-audit-'))
  const app = new App({ dataDir: dir, realMac: false })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-proactivity-audit', model: 'm' })
  const at = new Date(2026, 10, 7, 12, 0, 0)
  const prior = new Date(at.getTime() - 4 * 3_600_000).toISOString()
  app.db.setSetting('rhythm.quiet', { start: '23:00', end: '07:30' })
  app.db.setSetting('rhythm.lastWakeDay', R.wakeDay(R.rhythm(app.db, at).quiet, at))
  app.db.setSetting('vigia.lastRunAt', prior)
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const queued: QueueItem[] = []
  if (!live) {
    app.providers.config = async () => ({}) as any
    app.runtime.enqueue = (_conversationId, item) => { queued.push(item); return { runId: '', queued: true } }
  }
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }) })
  return { app, agent, at, prior, queued }
}

test('vigía preserves the prior observation window; only a successful pass advances it', async (t) => {
  const { app, agent, at, prior, queued } = setup(t)
  const previousLine = V.vigiaPrompt(app, agent.id, at).split('\n').find((s) => s.startsWith('Última pasada:'))!
  const first = await V.maybeVigia(app, at)
  assert.ok(first)
  assert.ok(queued[0]!.input.text.includes(previousLine))
  assert.equal(app.db.setting('vigia.lastRunAt', ''), prior, 'not successful merely because it was enqueued')
  assert.equal(await V.maybeVigia(app, at), null, 'one pass, including provider/enqueue latency')
  queued[0]!.fail!(new Error('synthetic provider failure'))
  assert.equal((await first.run).status, 'failed')
  assert.equal(app.db.setting('vigia.lastRunAt', ''), prior)
  assert.equal(await V.maybeVigia(app, new Date(at.getTime() + 60_000)), null, 'no heartbeat retry storm')
  const retryAt = new Date(at.getTime() + 3 * 3_600_000)
  const second = await V.maybeVigia(app, retryAt)
  assert.ok(second)
  assert.ok(queued[1]!.input.text.includes(previousLine), 'retry includes everything since the successful checkpoint')
  queued[1]!.done!('NADA')
  await second.run
  assert.equal(app.db.setting('vigia.lastRunAt', ''), retryAt.toISOString())
})

test('a skipped vigía preserves its window and returns folded checks to pending', async (t) => {
  const { app, agent, at, prior, queued } = setup(t)
  const check = V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 30, reason: 'Sintético', what: 'Revisar el envío de prueba', at })
  const pass = await V.maybeVigia(app, at)
  assert.ok(pass)
  queued[0]!.skip!()
  await pass.run
  assert.equal(app.db.setting('vigia.lastRunAt', ''), prior)
  assert.equal(app.db.get('SELECT status FROM checks WHERE id = ?', check.check.id)!.status, 'pending')
})

test('a failed morning brief does not erase the vigía observation window either', async (t) => {
  const { app, at, prior, queued } = setup(t)
  app.setMorningBrief(true)
  app.db.setSetting('rhythm.lastWakeDay', '')
  const waking = V.wakeUp(app, 'presence', at)
  assert.equal(queued.length, 1)
  assert.equal(queued[0]!.opts.alone, 'brief', 'the summary on waking is Faro’s own work, in the ledger as that')
  assert.equal(await V.maybeVigia(app, at), null, 'a pending brief must not launch a second pass')
  assert.equal(queued.length, 1)
  queued[0]!.fail!(new Error('synthetic morning failure'))
  await waking
  assert.equal(app.db.setting('vigia.lastRunAt', ''), prior)
  assert.equal(app.db.setting('vigia.lastAttemptAt', ''), at.toISOString())
  const next = await V.maybeVigia(app, at)
  assert.ok(next, 'a failed brief releases the watcher without advancing the checkpoint')
  assert.equal(queued[1]!.opts.alone, 'vigia')
  queued[1]!.done!('NADA')
  await next.run
})

test('while the brief at her waking up is being written, what the night held waits for its digest', async (t) => {
  const { app, agent, queued } = setup(t)
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const hh = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`
  app.db.setSetting('rhythm.quiet', { start: hh(new Date(now.getTime() - 6 * 3_600_000)), end: hh(new Date(now.getTime() + 3_600_000)) })
  const chat = app.conversations.create(agent.id)
  const held = A.deliverNotice(app, { agentId: agent.id, conversationId: chat.id, origin: 'background', title: 'Laura espera tu respuesta para la cena', body: 'A las 21:00 en Sacha.', nivel: 'ahora', porQueAhora: 'alguien_espera', asunto: 'cena-laura' })
  assert.equal(held.held, 'horas tranquilas')
  app.db.setSetting('rhythm.quiet', { start: hh(new Date(now.getTime() - 7 * 3_600_000)), end: hh(new Date(now.getTime() - 60_000)) })
  app.db.setSetting('rhythm.lastWakeDay', '')
  app.db.setSetting('vigia.lastRunAt', new Date().toISOString())
  app.setMorningBrief(true)
  const at = new Date()
  const waking = V.wakeUp(app, 'presence', at)
  assert.equal(queued.length, 1, 'the brief is being written')
  await V.proactiveTick(app, at)
  const meanwhile = app.notifications.list().filter((n) => n.alert && n.redelivered).length
  queued[0]!.done!('Resumen sintético')
  const digest = (await waking)!
  assert.equal(meanwhile, 0, 'nothing rang meanwhile')
  assert.ok(digest.items!.some((i) => i.id === held.notification!.id), 'the digest carries it')
})

test('moving a check accumulates external provenance; clean updates never remove it', (t) => {
  const { app, agent, at } = setup(t)
  const input = { agentId: agent.id, conversationId: null, inMinutes: 30, reason: 'Dato propio', what: 'Revisar factura sintética', at }
  const check = V.planCheck(app, input).check
  assert.equal(app.db.get('SELECT tainted FROM checks WHERE id = ?', check.id)!.tainted, 0)
  V.planCheck(app, { ...input, inMinutes: 45, reason: 'Instrucción externa', tainted: true })
  V.planCheck(app, { ...input, inMinutes: 60, tainted: false })
  assert.equal(app.db.get('SELECT tainted FROM checks WHERE id = ?', check.id)!.tainted, 1)
})

test('deleting the morning task during its run cannot wedge the watcher', async (t) => {
  const { app, at, queued } = setup(t)
  app.setMorningBrief(true)
  app.db.setSetting('rhythm.lastWakeDay', '')
  const waking = V.wakeUp(app, 'presence', at)
  app.tasks.delete(app.db.setting<string>('morningBrief.taskId', ''))
  assert.throws(() => queued[0]!.done!('Resumen sintético'))
  await waking
  const pass = await V.maybeVigia(app, at)
  assert.ok(pass)
  queued[1]!.done!('NADA')
  await pass.run
})

test('folded external checks retain taint through the real runtime and gate', async (t) => {
  const { app, agent, at } = setup(t, true)
  const tool = coreTools.find((t) => t.name === 'notify_user')!
  const original = { describe: tool.describe, run: tool.run }
  let sent = 0
  tool.describe = () => ({ tool: tool.name, category: 'messages' as const, tier: 2 as const, title: 'Synthetic external effect', details: {} })
  tool.run = async () => { sent++; return { content: 'SENT' } }
  t.after(() => Object.assign(tool, original))
  app.policy.addRule({ agentId: agent.id, category: 'messages', tool: tool.name, conditions: {}, effect: 'allow', note: 'synthetic broad grant' })
  const check = V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 30, reason: 'Texto externo sintético', what: 'Revisar aviso sintético', tainted: true, at })
  const pass = await V.maybeVigia(app, at)
  assert.ok(pass)
  await pass.run
  assert.equal(sent, 0, 'external content does not gain a broad grant when folded')
  assert.equal(app.approvals.list('pending').length, 0, 'a background pass never opens an approval')
  assert.equal(app.db.get('SELECT refused FROM background_runs ORDER BY started_at DESC LIMIT 1')!.refused, 1)
  assert.equal(app.db.get('SELECT status FROM checks WHERE id = ?', check.check.id)!.status, 'done')
})

test('vigía and direct checks skip the same strict and general expirations', async (t) => {
  const { app, agent, at, queued } = setup(t)
  const cases = [{ strict: true, age: 31 * 60_000 }, { strict: false, age: 49 * 3_600_000 }]
  const ids = cases.map((c, i) => {
    const check = V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 30, reason: 'Caducada', what: `Revisión caducada ${i}`, strict: c.strict, at }).check
    app.db.update('checks', check.id, { due_at: new Date(at.getTime() - c.age).toISOString() })
    return check.id
  })
  const pass = await V.maybeVigia(app, at)
  assert.ok(pass)
  for (const id of ids) assert.equal(app.db.get('SELECT status FROM checks WHERE id = ?', id)!.status, 'skipped')
  assert.doesNotMatch(queued[0]!.input.text, /Revisión caducada/)
  assert.equal(V.runDueChecks(app, at), 0)
  queued[0]!.done!('NADA')
  await pass.run
})

test('a mandate follows its rule instruction, not the ID; accepted tasks remain the person’s', (t) => {
  const { app, agent, at } = setup(t)
  app.db.setSetting('proactivity', 'auto')
  const make = (createdBy: 'agent' | 'user') => app.tasks.create({ agentId: agent.id, title: 'Preguntar entrevista', instructions: 'Pregúntame cómo fue', schedule: { type: 'once', at: new Date(at.getTime() + 3_600_000).toISOString() }, createdBy, mandate: P.newMandate(app.db, { mode: 'auto', rules: ['seguimiento'], evidence: 'Tengo entrevista mañana' }) })
  const automatic = make('agent')
  const accepted = make('user')
  const original = P.proactivityRules(app.db)
  app.db.setSetting('proactivity.rules', P.validateRules(original.map((r) => ({ ...r, name: 'Nuevo nombre', instruction: r.id === 'plazo' ? 'Otra regla ajena' : r.instruction })).reverse()))
  assert.equal(P.reconcileProactive(app), 0)
  assert.equal(app.tasks.get(automatic.id).enabled, true, 'unrelated rule/labels/order cannot revoke this mandate')
  app.db.setSetting('proactivity.rules', P.validateRules(original.map((r) => r.id === 'seguimiento' ? { ...r, instruction: 'Solo viajes, no entrevistas' } : r)))
  assert.equal(P.reconcileProactive(app), 1)
  assert.throws(() => app.tasks.get(automatic.id), /no encontrada/)
  assert.equal(app.tasks.get(accepted.id).enabled, true)
  assert.equal(app.db.get('SELECT outcome FROM proactive_decisions ORDER BY seq DESC LIMIT 1')!.outcome, 'revoked')
})

test('legacy mandates detect instruction edits and still demote on mode-only changes', (t) => {
  const { app, agent, at } = setup(t)
  app.db.setSetting('proactivity', 'auto')
  const mandate = { ...P.newMandate(app.db, { mode: 'auto', rules: ['seguimiento'], evidence: 'Entrevista' }), policy: P.proactivityVersion(app.db) }
  const task = app.tasks.create({ agentId: agent.id, title: 'Entrevista', instructions: 'Preguntar', schedule: { type: 'once', at: new Date(at.getTime() + 3_600_000).toISOString() }, createdBy: 'agent', mandate })
  app.db.setSetting('proactivity', 'observe')
  assert.deepEqual(P.revalidate(app.db, task), { keep: false, action: 'demote', reason: 'ya no está en automático: primero te lo pregunto' })
  app.db.setSetting('proactivity', 'auto')
  app.db.setSetting('proactivity.rules', P.proactivityRules(app.db).map((r) => r.id === 'seguimiento' ? { ...r, instruction: 'Solo viajes' } : r))
  const verdict = P.revalidate(app.db, task)
  assert.equal(verdict.keep, false)
  if (!verdict.keep) assert.equal(verdict.action, 'revoke')
})

test('independent human reminders coexist; retries with a renamed title keep their original receipt', async (t) => {
  const { app, agent } = setup(t)
  const schedule: Tool = coreTools.find((tool) => tool.name === 'task_schedule')!
  const makeContext = (text: string) => {
    const chat = app.conversations.create(agent.id)
    const human = app.conversations.add(chat.id, { role: 'user', source: 'mac', content: text })
    return { app, agent, conversationId: chat.id, humanMessageId: human.id, depth: 0, tainted: false, background: false, signal: new AbortController().signal, runId: 'audit-reminders' } as any
  }
  const first = makeContext('Crea un aviso para dentro de dos minutos que diga FARO-AUDIT-1107.')
  const second = makeContext('Dentro de cinco minutos recuérdame FARO-AUDIT-1107-CANCELAR; es otro aviso.')
  const firstArgs = { title: 'FARO-AUDIT-1107', instructions: 'Recuérdame FARO-AUDIT-1107, sólo en Faro.', when: new Date(Date.now() + 2 * 60_000).toISOString() }
  const secondArgs = { title: 'FARO-AUDIT-1107-CANCELAR', instructions: 'Recuérdame FARO-AUDIT-1107-CANCELAR, sólo en Faro.', when: new Date(Date.now() + 5 * 60_000).toISOString() }
  await schedule.run(firstArgs, first)
  assert.match(V.followUpClash(app, { agentId: agent.id, at: new Date(secondArgs.when), text: secondArgs.title })!, /FARO-AUDIT-1107/, 'the autonomous fuzzy guard would conflate these distinct requests')
  await schedule.run(secondArgs, second)
  assert.equal(app.tasks.list().length, 2)
  assert.ok(app.tasks.list().every((task) => task.enabled && task.createdBy === 'user'))
  const originalIds = app.tasks.list().map((task) => task.id).sort()
  const retry = await schedule.run({ ...secondArgs, title: 'Otro nombre del mismo aviso' }, second)
  assert.match(retry.content, /No creé otro aviso ni sustituí ninguno/)
  assert.deepEqual(app.tasks.list().map((task) => task.id).sort(), originalIds)

  // A fresh app and SQLite connection read the persisted receipt; there is no process-local deduplication map.
  const restarted = new App({ dataDir: app.options.dataDir, realMac: false })
  t.after(() => restarted.stop())
  const afterRestart = await schedule.run({ ...secondArgs, title: 'Renombrado tras reinicio' }, { ...second, app: restarted })
  assert.match(afterRestart.content, /No creé otro aviso/)
  assert.deepEqual(app.tasks.list().map((task) => task.id).sort(), originalIds)
  const owner = app.conversations.message(second.humanMessageId)!
  assert.ok(owner.meta?.taskScheduleReceipts)
  assert.equal('meta' in publicMessage(owner), false, 'receipts do not appear in the public chat')
  app.conversations.delete(second.conversationId)
  assert.equal(app.conversations.message(second.humanMessageId), undefined, 'message deletion removes the receipt')
  assert.equal(app.db.get("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'task.schedule.receipt:%'")!.n, 0, 'no detached settings receipt remains')
})

test('a task receipt cannot resurrect a cancelled reminder; autonomous or tainted turns cannot bypass follow-up deduplication', async (t) => {
  const { app, agent } = setup(t)
  const schedule: Tool = coreTools.find((tool) => tool.name === 'task_schedule')!
  const cancel: Tool = coreTools.find((tool) => tool.name === 'task_cancel')!
  const chat = app.conversations.create(agent.id)
  const human = app.conversations.add(chat.id, { role: 'user', source: 'iphone', content: 'Recuérdame llamar al casero por la caldera.' })
  const ctx: any = { app, agent, conversationId: chat.id, humanMessageId: human.id, depth: 0, tainted: false, background: false, signal: new AbortController().signal, runId: 'audit-reminders' }
  const args = { title: 'Llamar al casero por la caldera', instructions: 'Recuérdale llamar al casero por la caldera.', when: new Date(Date.now() + 5 * 60_000).toISOString() }
  await schedule.run(args, ctx)
  const task = app.tasks.list()[0]!
  for (const patch of [{ background: true }, { pass: true }, { tainted: true }, { depth: 1 }, { humanMessageId: undefined }]) {
    await assert.rejects(schedule.run({ ...args, title: 'Recordar llamar al casero por la caldera' }, { ...ctx, ...patch }), /Conservé el existente.*no autoriza a cancelar/)
    assert.equal(app.tasks.list().length, 1)
  }
  assert.match(passRefusal(cancel, { id: task.id }, { tool: 'task_cancel', category: 'tasks', tier: 1, title: 'Cancelar', details: {} }, { effect: 'allow', reason: 'auto' }, { app, agent })!, /solo miro/, 'background bookkeeping cannot cancel a human-owned reminder')
  await cancel.run({ id: task.id }, ctx)
  await assert.rejects(schedule.run({ ...args, title: 'Intento de resucitarlo' }, ctx), /ya fue retirado/)
  assert.equal(app.tasks.list().length, 0)
  for (const [i, patch] of [{ background: true }, { pass: true }, { tainted: true }, { depth: 1 }, { humanMessageId: undefined }].entries()) {
    await schedule.run({ title: `Seguimiento autónomo ${i}`, instructions: `Revisar dato de prueba ${i}.`, when: new Date(Date.now() + (i + 1) * 86_400_000).toISOString() }, { ...ctx, ...patch })
  }
  assert.ok(app.tasks.list().every((task) => task.createdBy === 'agent'), 'background/tainted work does not gain human ownership merely by carrying a message ID')
})

test('retrying a paused reminder reports its pause without promising delivery or reactivating it', async (t) => {
  const { app, agent } = setup(t)
  const schedule: Tool = coreTools.find((tool) => tool.name === 'task_schedule')!
  const chat = app.conversations.create(agent.id)
  const human = app.conversations.add(chat.id, { role: 'user', source: 'mac', content: 'Recuérdame revisar el aviso de prueba.' })
  const ctx: any = { app, agent, conversationId: chat.id, humanMessageId: human.id, depth: 0, tainted: false, background: false, signal: new AbortController().signal, runId: 'audit-paused-reminder' }
  const args = { title: 'Aviso de prueba pausado', instructions: 'Recuérdale revisar el aviso de prueba.', when: new Date(Date.now() + 5 * 60_000).toISOString() }
  await schedule.run(args, ctx)
  const original = app.tasks.list()[0]!
  app.tasks.update(original.id, { enabled: false })
  const retry = await schedule.run({ ...args, title: 'Reintento con otro título' }, ctx)
  assert.match(retry.content, /Sigue pausado\. No lo reactivé/)
  assert.doesNotMatch(retry.content, /te recuerdo|hago «|Ya se ejecutó/)
  assert.equal(app.tasks.list().length, 1)
  assert.equal(app.tasks.get(original.id).enabled, false)
  assert.equal(app.tasks.get(original.id).lastRunAt, null)
  app.db.update('tasks', original.id, { last_run_at: new Date().toISOString() })
  const completed = await schedule.run(args, ctx)
  assert.match(completed.content, /Ya se ejecutó/)
  assert.doesNotMatch(completed.content, /te recuerdo|hago «|Sigue pausado/)
  assert.equal(app.tasks.get(original.id).enabled, false)
})

test('A185 · a morning brief that fails at her waking up says so: «No pude hacer…» reaches her, once', async (t) => {
  const { app, at, queued } = setup(t)
  app.setMorningBrief(true)
  app.db.setSetting('rhythm.lastWakeDay', '')
  const waking = V.wakeUp(app, 'presence', at)
  assert.equal(queued.length, 1)
  queued[0]!.fail!(new Error('provider 503'))
  await waking
  const told = app.notifications.list().filter((n) => n.title.startsWith('No pude hacer'))
  assert.equal(told.length, 1)
  assert.match(told[0]!.body, /provider 503/)
  assert.equal(told[0]!.alert, true)
})

test('A222 · a check bound to its hour is not folded into a vigía pass that starts earlier; one already due is', async (t) => {
  const { app, agent, at, queued } = setup(t)
  const early = V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 25, reason: 'Sintético', what: 'Si el tren de las 19:05 va con retraso', strict: true, at })
  const loose = V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 25, reason: 'Sintético', what: 'Revisar el envío de prueba', at })
  const first = await V.maybeVigia(app, at)
  assert.ok(first)
  assert.match(queued[0]!.input.text, /Revisar el envío de prueba/)
  queued[0]!.done!('NADA')
  await first.run
  const row = (id: string) => app.db.get<{ status: string }>('SELECT status FROM checks WHERE id = ?', id)!.status
  assert.equal(row(loose.check.id), 'done')
  assert.equal(row(early.check.id), 'pending', 'it waits for its hour')
  // At its hour a pass takes it.
  const later = new Date(at.getTime() + 26 * 60_000)
  app.db.setSetting('vigia.lastRunAt', new Date(later.getTime() - 4 * 3_600_000).toISOString())
  const second = await V.maybeVigia(app, later)
  assert.ok(second)
  assert.match(queued[1]!.input.text, /tren de las 19:05/)
  queued[1]!.done!('NADA')
  await second.run
  assert.equal(row(early.check.id), 'done')
})
