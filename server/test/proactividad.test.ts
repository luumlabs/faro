import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Proactivity after DeepSeek's dsh-superagent design (docs/jueces/16): rules, literal evidence, mandates that are
 * checked again, proposals that expire, follow-ups that later words drop or move, and a decision for each step.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { Db } = await import('../src/db.ts')
const { ActivityLog, Tasks } = await import('../src/services/basics.ts')
const { proposeFollowups } = await import('../src/services/today.ts')
const { eraseData } = await import('../src/gate/privacy.ts')
const P = await import('../src/services/proactivity.ts')

import type { App as AppType } from '../src/app.ts'
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString()

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-proact-'))
  const db = new Db(dir)
  const ts = new Date().toISOString()
  db.insert('agents', { id: 'agt_main', name: 'Faro', role: 'main', glyph: 'sun', color: '#000', provider: 'x', model: 'y', created_at: ts, updated_at: ts })
  db.insert('conversations', { id: 'cnv_1', agent_id: 'agt_main', created_at: ts, updated_at: ts })
  const tasks = new Tasks(db)
  const remembered: { content: string; kind?: string }[] = []
  const app = {
    db,
    tasks,
    activity: new ActivityLog(db),
    agents: { main: () => ({ id: 'agt_main' }) },
    memory: { remember: (m: any) => (remembered.push(m), m), list: () => remembered.map((m) => ({ ...m })) },
    runtime: { runTask: async () => undefined },
  } as unknown as AppType
  return { db, app, tasks, remembered, dir, cleanup: () => (db.close(), rmSync(dir, { recursive: true, force: true })) }
}

const followup = (over: Record<string, unknown> = {}) => ({
  rule: 'seguimiento',
  title: 'Preguntar por la entrevista',
  question: '¿Te pregunto el viernes cómo te fue en la entrevista?',
  evidence: 'el jueves tengo una entrevista',
  benefit: 'Que pueda contarlo',
  instructions: 'Pregúntale cómo le fue en la entrevista del jueves',
  when: inHours(48),
  ...over,
})
const personTexts = ['Oye, el jueves tengo una entrevista en Google y estoy nerviosa']
const propose = (app: AppType, mode: 'observe' | 'auto', over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  proposeFollowups(app, { agentId: 'agt_main', followups: [followup(over)], tainted: false, mode, personTexts, conversationId: 'cnv_1', fromSeq: 1, toSeq: 2, ...extra })
const outcomes = (db: InstanceType<typeof Db>) => db.all('SELECT outcome, reason FROM proactive_decisions ORDER BY seq').map((d) => [d.outcome, d.reason])

test('rules: defaults, validation, and a version that follows mode and enabled rules', () => {
  const { db, cleanup } = fresh()
  assert.deepEqual(P.proactivityRules(db).map((r) => r.id), ['seguimiento', 'plazo'])
  const v1 = P.proactivityVersion(db)
  db.setSetting('proactivity', 'auto')
  assert.notEqual(P.proactivityVersion(db), v1)
  assert.throws(() => P.validateRules('x'), /lista/)
  assert.throws(() => P.validateRules([{ name: 'A', instruction: '' }]), /Explica/)
  assert.throws(() => P.validateRules([{ id: 'Mal Id', name: 'A', instruction: 'b' }]), /no vale/)
  assert.throws(() => P.validateRules([{ id: 'a', name: 'A', instruction: 'b' }, { id: 'a', name: 'B', instruction: 'c' }]), /dos reglas/)
  assert.throws(() => P.validateRules(Array.from({ length: 13 }, (_, i) => ({ name: `R${i}`, instruction: 'x' }))), /Como mucho/)
  const rules = P.validateRules([{ name: 'Cumpleaños de mi gente', instruction: '  Recordarme   comprar un regalo ' }])
  assert.deepEqual(rules, [{ id: 'cumpleanos-de-mi-gente', name: 'Cumpleaños de mi gente', enabled: true, instruction: 'Recordarme comprar un regalo' }])
  // A broken saved list never means "no rules": the defaults stay.
  db.setSetting('proactivity.rules', [{ id: 'X X' }])
  assert.equal(P.proactivityRules(db).length, 2)
  cleanup()
})

test('proposals: an enabled rule and her literal words, or nothing; every judgment is recorded', () => {
  const { db, app, tasks, cleanup } = fresh()
  assert.equal(propose(app, 'observe', { evidence: 'Dijo que tiene una entrevista' }), 0)
  assert.equal(propose(app, 'observe', { rule: 'inventada' }), 0)
  db.setSetting('proactivity.rules', [{ id: 'seguimiento', name: 'Seguimiento', enabled: false, instruction: 'x' }])
  assert.equal(propose(app, 'observe'), 0)
  db.run("DELETE FROM settings WHERE key = 'proactivity.rules'")
  assert.equal(tasks.list().length, 0)
  assert.equal(propose(app, 'observe'), 1)
  const [task] = tasks.list()
  assert.equal(task!.createdBy, 'suggested')
  assert.equal(task!.enabled, false)
  assert.deepEqual({ ...task!.mandate, at: undefined, policy: undefined }, { mode: 'observe', rules: ['seguimiento'], evidence: 'el jueves tengo una entrevista', conversationId: 'cnv_1', fromSeq: 1, toSeq: 2, at: undefined, policy: undefined })
  // Tomorrow: the same follow-up again is a repeat, not a second proposal.
  db.setSetting('proposals.lastDay', '2000-01-01')
  assert.equal(propose(app, 'observe', { title: 'Preguntar cómo fue la entrevista', question: '¿Te pregunto mañana por tu entrevista?' }, { toSeq: 9 }), 0)
  assert.deepEqual(outcomes(db), [
    ['ignored', 'sin cita literal de tu persona'],
    ['ignored', 'ninguna regla activa lo cubre'],
    ['ignored', 'ninguna regla activa lo cubre'],
    ['proposed', 'te lo pregunto antes'],
    ['ignored', 'ya hay un seguimiento parecido pendiente'],
  ])
  cleanup()
})

test('proposals: auto schedules it; untrusted content still asks; what she declined and the daily limit are kept', () => {
  const { db, app, tasks, cleanup } = fresh()
  assert.equal(propose(app, 'auto', {}, { tainted: true }), 1)
  assert.equal(tasks.list()[0]!.createdBy, 'suggested')
  assert.equal(tasks.list()[0]!.mandate!.mode, 'observe')
  // A «no» she gave to a proposal is an instruction her memory holds: the proposal is gone and is not made again.
  tasks.delete(tasks.list()[0]!.id)
  app.memory.remember({ content: 'No le propongas «Preguntar por la entrevista»: ya dijo que no.', kind: 'instruction', importance: 3, source: 'today' })
  db.setSetting('proposals.lastDay', '2000-01-01')
  assert.equal(propose(app, 'auto', { question: '¿Te pregunto el viernes por la entrevista?' }), 0, 'she said no to this')
  const plazo = { rule: 'plazo', title: 'Recordar pagar el alquiler', question: '¿Te recuerdo el lunes pagar el alquiler?', evidence: 'pagar el alquiler antes del martes' }
  const texts = ['tengo que pagar el alquiler antes del martes']
  assert.equal(propose(app, 'auto', plazo, { personTexts: texts, toSeq: 5 }), 1)
  const scheduled = tasks.list().find((t) => t.title === 'Recordar pagar el alquiler')!
  assert.equal(scheduled.createdBy, 'agent')
  assert.equal(scheduled.enabled, true)
  assert.equal(scheduled.mandate!.mode, 'auto')
  // A second one the same day is what it would have done: recorded, not created.
  assert.equal(propose(app, 'auto', { ...plazo, title: 'Recordar la ITV', question: '¿Te recuerdo la ITV del coche?', evidence: 'la ITV del coche' }, { personTexts: ['me toca la ITV del coche'], toSeq: 7 }), 0)
  // The same stretch read again (a retry after a failure) proposes nothing new.
  db.setSetting('proposals.lastDay', '2000-01-01')
  assert.equal(propose(app, 'auto', { ...plazo, title: 'Recordar la ITV', question: '¿Te recuerdo la ITV del coche?', evidence: 'la ITV del coche' }, { personTexts: ['me toca la ITV del coche'], toSeq: 5 }), 0)
  assert.deepEqual(outcomes(db).map((o) => o[0]), ['proposed', 'ignored', 'scheduled', 'ignored', 'ignored'])
  assert.equal(outcomes(db)[1]![1], 'ya dijo que no a algo así')
  assert.equal(outcomes(db)[3]![1], 'ya hubo una propuesta hoy')
  assert.equal(outcomes(db)[4]![1], 'ya propuso algo de este tramo')
  cleanup()
})

test('mandates: out of auto a scheduled follow-up asks first; off or a disabled rule withdraws it; her «sí» is hers', () => {
  const { db, app, tasks, cleanup } = fresh()
  db.setSetting('proactivity', 'auto')
  propose(app, 'auto')
  db.setSetting('proposals.lastDay', '')
  propose(app, 'auto', { rule: 'plazo', title: 'Recordar el alquiler', question: '¿Te recuerdo pagar el alquiler?', evidence: 'pagar el alquiler' }, { personTexts: ['tengo que pagar el alquiler'], toSeq: 4 })
  const [a, b] = ['Preguntar por la entrevista', 'Recordar el alquiler'].map((t) => tasks.list().find((x) => x.title === t)!)
  assert.ok(a!.enabled && b!.enabled)
  assert.equal(P.reconcileProactive(app), 0, 'nothing changed: nothing to do')

  db.setSetting('proactivity', 'observe')
  assert.equal(P.enforceMandate(app, tasks.get(a!.id)), false, 'the heartbeat does not run it')
  assert.equal(tasks.get(a!.id).createdBy, 'suggested')
  assert.equal(tasks.get(a!.id).enabled, false)
  assert.equal(P.reconcileProactive(app), 1)

  // She turns one on: from then on it is hers.
  tasks.update(b!.id, { enabled: true })
  assert.equal(tasks.get(b!.id).createdBy, 'user')
  db.setSetting('proactivity.rules', [{ id: 'seguimiento', name: 'Seguimiento', enabled: false, instruction: 'x' }])
  assert.equal(P.reconcileProactive(app), 1)
  assert.throws(() => tasks.get(a!.id), /no encontrada/, 'its rule is off: withdrawn')
  db.setSetting('proactivity', 'off')
  assert.equal(P.reconcileProactive(app), 0)
  assert.equal(tasks.get(b!.id).enabled, true, 'accepted by her: kept even with proactivity off')
  assert.deepEqual(outcomes(db).filter((o) => ['demoted', 'revoked'].includes(o[0]!)), [
    ['demoted', 'ya no está en automático: primero te lo pregunto'],
    ['demoted', 'ya no está en automático: primero te lo pregunto'],
    ['revoked', 'la regla «Seguimiento» ya no está activa'],
  ])
  cleanup()
})

test('expiry: an unanswered proposal leaves once its moment passed, without counting as a «no»', () => {
  const { db, app, tasks, remembered, cleanup } = fresh()
  const stale = tasks.create({ agentId: 'agt_main', title: 'Viejo', instructions: 'x', question: '¿Te pregunto?', schedule: { type: 'once', at: inHours(-13) }, createdBy: 'suggested' })
  const recent = tasks.create({ agentId: 'agt_main', title: 'Reciente', instructions: 'x', question: '¿Te pregunto?', schedule: { type: 'once', at: inHours(-2) }, createdBy: 'suggested' })
  assert.ok(P.isStaleProposal(stale))
  assert.equal(P.expireProposals(app), 1)
  assert.equal(tasks.list().map((t) => t.id).join(), recent.id)
  assert.equal(remembered.length, 0)
  assert.deepEqual(outcomes(db), [['expired', 'pasó su momento sin respuesta']])
  cleanup()
})

test('updates: her later words drop or move a pending follow-up; nothing without a literal quote', () => {
  const { db, app, tasks, cleanup } = fresh()
  propose(app, 'observe')
  const [task] = tasks.list()
  const pending = P.pendingFollowups(app, 'agt_main')
  assert.equal(pending.length, 1)
  assert.ok(P.mentionsPending('se canceló la entrevista', pending))
  assert.ok(!P.mentionsPending('vale, gracias', pending))
  const update = (updates: unknown, texts: string[]) => P.applyFollowupUpdates(app, { agentId: 'agt_main', updates, personTexts: texts, pending, conversationId: 'cnv_1' })
  assert.equal(update([{ id: task!.id, op: 'drop', evidence: 'ya no voy' }], ['al final voy']), 0)
  assert.equal(update([{ id: 'tsk_otra', op: 'drop', evidence: 'al final voy' }], ['al final voy']), 0)
  const monday = inHours(24 * 5)
  assert.equal(update([{ id: task!.id, op: 'reschedule', when: monday, question: '¿Te pregunto el lunes cómo te fue?', evidence: 'la movieron al lunes' }], ['Me la movieron al lunes']), 1)
  assert.equal(tasks.get(task!.id).nextRunAt, new Date(monday).toISOString())
  assert.equal(tasks.get(task!.id).question, '¿Te pregunto el lunes cómo te fue?')
  assert.equal(update([{ id: task!.id, op: 'drop', evidence: 'se canceló' }], ['Se canceló la entrevista']), 1)
  assert.equal(tasks.list().length, 0)
  assert.deepEqual(outcomes(db).slice(1).map((o) => o[0]), ['ignored', 'rescheduled', 'dropped'])
  cleanup()
})

test('decisions: they go with their conversation and with «Borrar todo»', () => {
  const { db, dir, cleanup } = fresh()
  P.recordDecision(db, { outcome: 'proposed', reason: 'x', conversationId: 'cnv_1' })
  assert.equal(P.recordDecision(db, { outcome: 'ignored', reason: 'x', conversationId: 'cnv_gone' }).conversationId, null)
  db.run('DELETE FROM conversations WHERE id = ?', 'cnv_1')
  assert.deepEqual(outcomes(db).map((o) => o[0]), ['ignored'], 'decisions that quote a deleted conversation go with it')
  db.setSetting('proactivity.rules', P.validateRules([{ name: 'Mi regla', instruction: 'algo' }]))
  assert.deepEqual(P.proactivityRules(db).map((r) => r.id), ['mi-regla'])
  eraseData(db, dir)
  assert.equal(outcomes(db).length, 0)
  assert.equal(P.proactivityRules(db).length, 2)
  cleanup()
})

// ── End to end: reflection with a scripted model, and the heartbeat ───────────────────────────────────────

const fake = { requests: [] as ChatRequest[], reply: (_req: ChatRequest) => '{}' }
PROVIDERS.push({
  id: 'fake',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    fake.requests.push(structuredClone({ ...req, signal: undefined, onRetry: undefined }))
    const content = fake.reply(req)
    yield { type: 'text', delta: content }
    yield { type: 'done', finishReason: 'stop', usage: { input: 1000, output: 100, cachedInput: 0 }, message: { role: 'assistant', content } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false, pricing: { input: 1, cachedInput: 0.1, output: 4 } }]
  },
})

function setup() {
  fake.requests = []
  const dir = mkdtempSync(join(tmpdir(), 'faro-proact-app-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake', model: 'm' })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake', model: 'm', reasoning: 'off' })
  return { app, agent, cleanup: () => (app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}

const answer = (followups: unknown[], followup_updates: unknown[] = []) => JSON.stringify({ facts: [], episode: null, used_memories: [], agent_notes: [], followups, followup_updates })

test('reflection: sees the rules and its pending follow-ups, and drops one when she says it was cancelled', async () => {
  const { app, agent, cleanup } = setup()
  const c = app.conversations.create(agent.id)
  app.conversations.add(c.id, { role: 'user', content: 'El jueves tengo una entrevista en Google y la verdad estoy bastante nerviosa', source: 'mac' })
  fake.reply = () => answer([followup({ evidence: 'El jueves tengo una entrevista' })])
  await app.reflection.reflect(c.id)
  const user = fake.requests[0]!.messages[0]!.content
  assert.match(user, /## Reglas de proactividad.*\n- seguimiento: /)
  assert.doesNotMatch(user, /## Seguimientos pendientes/)
  const [task] = app.tasks.list()
  assert.equal(task!.createdBy, 'suggested')
  assert.equal(task!.mandate!.conversationId, c.id)

  // Short, nothing "personal" in it: still read, because it names a pending follow-up.
  app.conversations.add(c.id, { role: 'user', content: 'Se canceló la entrevista', source: 'mac' })
  fake.reply = () => answer([], [{ id: task!.id, op: 'drop', evidence: 'Se canceló la entrevista' }])
  await app.reflection.reflect(c.id)
  assert.equal(fake.requests.length, 2)
  assert.match(fake.requests[1]!.messages[0]!.content, new RegExp(`## Seguimientos pendientes[^]*\\[${task!.id}\\] Preguntar por la entrevista`))
  assert.equal(app.tasks.list().length, 0)
  assert.equal(outcomes(app.db).at(-1)![0], 'dropped')
  assert.match(app.activity.list(5).map((a) => a.title).join('\n'), /reflexionó: 1 seguimiento al día/)
  cleanup()
})

test('heartbeat: an automatic follow-up whose mandate lapsed is not run, it becomes a question', async () => {
  const { app, agent, cleanup } = setup()
  app.db.setSetting('proactivity', 'auto')
  const c = app.conversations.create(agent.id)
  proposeFollowups(app, { agentId: agent.id, followups: [followup()], tainted: false, mode: 'auto', personTexts, conversationId: c.id })
  const [task] = app.tasks.list()
  assert.equal(task!.enabled, true)
  app.db.run('UPDATE tasks SET next_run_at = ? WHERE id = ?', inHours(-0.1), task!.id)
  app.db.setSetting('proactivity', 'observe') // changed without the API: the heartbeat still checks
  ;(app as any).tick()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(fake.requests.length, 0, 'no model call')
  assert.equal(app.tasks.get(task!.id).createdBy, 'suggested')
  assert.equal(outcomes(app.db).at(-1)![0], 'demoted')
  cleanup()
})
