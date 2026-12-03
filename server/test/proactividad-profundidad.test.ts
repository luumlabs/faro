import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Proactivity in depth (docs/profundidad/02-proactividad.md): one test per finding (A1–A8, M1–M11), each on the path
 * the running app takes — the triage and budget, held notices ringing later, questions that outlive the night, her
 * own reminders at night, read-only background passes (in the runtime), the security flow, the learned rhythm,
 * routines Faro proposes itself, answers typed in the chat, news on an open question, cheap passes, what a pass saw,
 * late and duplicate follow-ups, digests that count as seen, the brief without repeats, what came of her answer, and
 * the record of passes.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { bus } = await import('../src/bus.ts')
const R = await import('../src/services/rhythm.ts')
const A = await import('../src/services/attention.ts')
const V = await import('../src/services/vigia.ts')
const Auto = await import('../src/services/automations.ts')
const { Briefs } = await import('../src/services/today.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { passRefusal } = await import('../src/gate/background.ts')
const { systemIdleSeconds } = await import('../src/services/activity-signal.ts')

import type { App as AppType } from '../src/app.ts'
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

// ── A scripted model ──────────────────────────────────────────────────────────────────────────────────────

type Reply = { text?: string; calls?: { name: string; args: unknown }[] }
const script = { plan: (_said: string): Reply => ({ text: 'NADA' }), after: (_tool: string): Reply => ({ text: 'Listo' }), reasoning: [] as string[], said: [] as string[] }
let calls = 0
PROVIDERS.push({
  id: 'fake-pd',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    script.reasoning.push(String(req.reasoning))
    const last = req.messages.at(-1)
    const said = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
    script.said.push(said)
    const r: Reply = last?.role === 'tool' ? script.after(last.content) : script.plan(said)
    const n = ++calls
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 1000, output: 50, cachedInput: 0, costUsd: 0.001 },
      message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `c${n}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false, reasoningLevels: ['off', 'low', 'high', 'max'] }]
  },
})

/** Midday today: a moment that is «today» whatever the hour the tests run at (at 23:40, now is already tomorrow's night). */
const todayAtNoon = () => {
  const d = new Date()
  d.setHours(12, 0, 0, 0)
  return d
}

function setup(opts: { reasoning?: string; provider?: string } = {}) {
  script.plan = () => ({ text: 'NADA' })
  script.after = () => ({ text: 'Listo' })
  script.reasoning = []
  script.said = []
  const dir = mkdtempSync(join(tmpdir(), 'faro-proact-pd-'))
  const app = new App({ dataDir: dir })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: opts.provider ?? 'fake-pd', model: 'm', reasoning: opts.reasoning ?? 'off' } as any)
  const chat = app.conversations.create(agent.id)
  // Today's waking up already happened: a heartbeat in a test is not her waking up.
  app.db.setSetting('rhythm.lastWakeDay', R.wakeDay(R.rhythm(app.db).quiet, todayAtNoon())) // she woke up today (at night «today's wake» would be tomorrow's)
  const resumed: { conversationId: string; text: string }[] = []
  const ctx = (over: Record<string, unknown> = {}) => ({ app, agent, conversationId: chat.id, runId: 'run_1', signal: new AbortController().signal, depth: 0, tainted: false, background: false, ...over }) as any
  const stubResume = () => ((app.runtime as any).resume = (conversationId: string, text: string) => resumed.push({ conversationId, text }))
  return { app, agent, chat, ctx, resumed, stubResume, cleanup: () => (app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}

const pad = (n: number) => String(n).padStart(2, '0')
/** Her quiet hours set by hand around now (inside) or well after it (outside). */
function quietNow(app: AppType, inside: boolean) {
  const h = new Date().getHours()
  const start = inside ? (h + 23) % 24 : (h + 2) % 24
  app.db.setSetting('rhythm.quiet', { start: `${pad(start)}:00`, end: `${pad((start + 6) % 24)}:00` })
}
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
const tool = (name: string) => coreTools.find((t) => t.name === name)! as any
const until = async (cond: () => boolean, ms = 4000) => {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10))
  assert.ok(cond(), 'timed out waiting')
}
const twoOptions = [
  { etiqueta: 'No lo reconozco', entonces: 'Le digo cómo bloquear la tarjeta llamando al número de su banco que tiene en la app.' },
  { etiqueta: 'Es mío', entonces: 'No hago nada más con este cargo.' },
]
const askBase = (agentId: string, conversationId: string) => ({ agentId, originConversationId: conversationId, conversationId, tainted: false, origin: 'background' as const, foreground: false })

// ── A1 · M9: the budget and the hour count only what an agent's triage rang ──────────────────────────────

test('A1 · M9 · handoffs («Te toca…») and held notices spend neither the budget nor the hour: after four handoffs, a question that must ring, rings', () => {
  const { app, agent, chat, cleanup } = setup()
  quietNow(app, false)
  for (let i = 0; i < 4; i++) app.notifications.send({ agentId: agent.id, title: 'Te toca en accounts.google.com', body: 'Necesita que hagas algo tú en la página.', urgency: 'high', conversationId: chat.id, thread: `browser:${chat.id}` })
  assert.equal(app.notifications.sentToday(), 0, 'a handoff is not proactive')
  assert.equal(A.alertsSince(app.db, new Date(Date.now() - 3_600_000)), 0)
  const made = A.createAsk(app, { ...askBase(agent.id, chat.id), question: '¿Le confirmo a Laura la cena del jueves?', options: twoOptions, nivel: 'ahora', porQueAhora: 'alguien_espera', asunto: 'cena-laura' })
  assert.equal(made.delivered, 'ahora', 'it rings')
  assert.equal(app.notifications.sentToday(), 1)
  // Held by the hour (a turn that read outside content): it does not count (it did not ring).
  const held = A.deliverNotice(app, { agentId: agent.id, conversationId: chat.id, title: 'Cargo duplicado de 89 €', body: 'Amazon cobró dos veces.', nivel: 'ahora', porQueAhora: 'dinero', origin: 'background', tainted: true })
  assert.equal(held.held, 'ya hubo un aviso en la última hora')
  assert.equal(app.notifications.sentToday(), 1, 'what was held spent nothing')
  cleanup()
})

// ── A2: what was held rings when it may ──────────────────────────────────────────────────────────────────

test('A2 · a held «ahora» rings once the hour has passed (one per beat); the budget-held go out in one catch-up digest when she is back; a passed deadline stops it; never in her quiet hours', () => {
  const { app, agent, chat, cleanup } = setup()
  quietNow(app, false)
  // She is awake now (quietNow(false) keeps now outside her quiet hours, which end later today or early tomorrow): the
  // wake day is the one these hours give now, not the one setup() took from the default hours at noon.
  app.db.setSetting('rhythm.lastWakeDay', R.wakeDay(R.rhythm(app.db).quiet, new Date()))
  // Turns that read outside content: the hour and the day's count are theirs.
  const base = { agentId: agent.id, conversationId: chat.id, origin: 'background' as const, tainted: true }
  const first = A.deliverNotice(app, { ...base, title: 'Nuevo inicio de sesión en tu cuenta de Google', body: 'Desde Windows, Lagos.', nivel: 'ahora', porQueAhora: 'seguridad', asunto: 'alerta-google' })
  assert.equal(first.nivel, 'ahora')
  const laura = A.deliverNotice(app, { ...base, title: 'Laura espera tu respuesta para la cena de hoy', body: 'A las 21:00 en Sacha.', nivel: 'ahora', porQueAhora: 'Laura espera tu respuesta y la cena es hoy', asunto: 'cena-laura' })
  assert.equal(laura.held, 'ya hubo un aviso en la última hora')
  assert.deepEqual(A.redeliverHeld(app).rang, [], 'still within the hour')
  // An hour later it rings, by itself, replacing the held copy.
  app.db.run('UPDATE notifications SET created_at = ? WHERE id = ?', ago(61), first.notification!.id)
  const r = A.redeliverHeld(app)
  assert.equal(r.rang.length, 1)
  const rang = app.notifications.get(r.rang[0]!)!
  assert.equal(rang.alert, true)
  assert.equal(rang.redelivered, true)
  assert.equal(rang.why, 'Laura espera tu respuesta y la cena es hoy')
  assert.equal(rang.thread, 'cena-laura')
  assert.equal(app.notifications.get(laura.notification!.id)!.replacedBy, rang.id)
  app.db.run('UPDATE notifications SET created_at = ? WHERE id = ?', ago(61), rang.id)
  assert.deepEqual(A.redeliverHeld(app).rang, [], 'once')

  // A deadline that passed: it stops trying (it stays in the inbox for the next digest).
  A.deliverNotice(app, { ...base, title: 'Otro inicio de sesión en tu cuenta', body: 'Desde Linux, Lyon.', nivel: 'ahora', porQueAhora: 'seguridad', asunto: 'alerta-google-2' })
  const dentist = A.deliverNotice(app, { ...base, title: 'Dentista a las 17:30', body: 'C/ Velázquez 12.', nivel: 'ahora', porQueAhora: 'plazo_antes_del_resumen', until: new Date(Date.now() + 3_600_000).toISOString() })
  assert.equal(dentist.held, 'ya hubo un aviso en la última hora')
  app.db.run("UPDATE notifications SET data = json_set(data, '$.retry.until', ?) WHERE id = ?", ago(1), dentist.notification!.id)
  app.db.run('UPDATE notifications SET created_at = ? WHERE alert = 1', ago(61))
  assert.deepEqual(A.redeliverHeld(app).rang, [])
  assert.match(app.db.get('SELECT data FROM notifications WHERE id = ?', dentist.notification!.id)!.data, /pasó su momento/)

  // The budget: held, then bundled into one free «Lo que te esperaba» once she is back (or by the net).
  app.db.setSetting('attention.maxAlertsPerDay', 0)
  const charge = A.deliverNotice(app, { ...base, title: 'Cargo duplicado de 89 € en tu Visa', body: 'Amazon te cobró dos veces.', nivel: 'ahora', porQueAhora: 'dinero', asunto: 'cargo' })
  assert.equal(charge.held, 'presupuesto de hoy agotado')
  assert.equal(A.redeliverHeld(app).digest, null, 'not yet: she has not been back')
  app.db.run('UPDATE notifications SET created_at = ? WHERE id = ?', ago(20), charge.notification!.id)
  R.recordPresence(app.db, 'iphone', new Date())
  const catchUp = A.redeliverHeld(app).digest!
  assert.equal(catchUp.title, 'Lo que te esperaba')
  assert.equal(catchUp.kind, 'digest')
  assert.equal(catchUp.alert, true, 'free')
  assert.deepEqual(catchUp.items!.map((i) => i.id), [charge.notification!.id])
  assert.equal(A.redeliverHeld(app).digest, null, 'once')

  // Never inside her quiet hours (the digest at her waking up takes them).
  app.db.setSetting('attention.maxAlertsPerDay', 10)
  A.deliverNotice(app, { ...base, title: 'Otra cosa con plazo', body: 'x', nivel: 'ahora', porQueAhora: 'alguien_espera' })
  app.db.run('UPDATE notifications SET created_at = ? WHERE alert = 1', ago(120))
  quietNow(app, true)
  assert.deepEqual(A.redeliverHeld(app).rang, [])
  cleanup()
})

test('A2 · what her quiet hours held does not ring one by one once they end while she still sleeps: her waking digest takes it, as the agent told it', async () => {
  const { app, agent, chat, cleanup } = setup()
  const now = new Date()
  const hh = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`
  app.db.setSetting('rhythm.quiet', { start: hh(new Date(now.getTime() - 6 * 3_600_000)), end: hh(new Date(now.getTime() + 3_600_000)) })
  app.db.setSetting('rhythm.lastWakeDay', '2000-01-01')
  const base = { agentId: agent.id, conversationId: chat.id, origin: 'background' as const }
  const held = [
    A.deliverNotice(app, { ...base, title: 'Intento de inicio de sesión bloqueado en Google', body: 'Desde Lagos.', nivel: 'ahora', porQueAhora: 'seguridad', asunto: 'g1' }),
    A.deliverNotice(app, { ...base, title: 'Intento de inicio de sesión bloqueado en Apple', body: 'Desde Lyon.', nivel: 'ahora', porQueAhora: 'seguridad', asunto: 'g2' }),
  ]
  for (const h of held) assert.equal(h.held, 'horas tranquilas')
  // Her quiet hours end (her usual waking time); she is still asleep: no heartbeat, the net is 30 min away.
  app.db.setSetting('rhythm.quiet', { start: hh(new Date(now.getTime() - 7 * 3_600_000)), end: hh(new Date(now.getTime() - 60_000)) })
  assert.equal(R.isQuiet(R.rhythm(app.db).quiet), false)
  assert.equal(R.netDue(app.db, now), false)
  assert.deepEqual([...A.redeliverHeld(app).rang, ...A.redeliverHeld(app).rang], [], 'nothing rings before she wakes')
  const digest = await V.wakeUp(app, 'presence', new Date(Date.now() + 60_000))
  assert.ok(digest, 'her waking digest')
  assert.deepEqual(A.listAsks(app.db, 'open'), [], 'no question is written for them by code')
  assert.deepEqual(digest.items?.filter((i) => i.kind === 'notice').map((i) => i.id).sort(), held.map((h) => h.notification!.id).sort())
  cleanup()
})

// ── A3: a question she never saw is not lost overnight ───────────────────────────────────────────────────

test('A3 · an unseen question lives until the digest after her next waking up (with its buttons); seen and expired = ignored, unseen = not; money is carried to the morning; paused, nothing expires', async () => {
  const { app, agent, chat, cleanup } = setup()
  quietNow(app, false)
  const base = askBase(agent.id, chat.id)
  const charge = A.createAsk(app, { ...base, question: '¿Reconoces un cargo de 1.249 € en MediaMarkt con tu tarjeta?', options: twoOptions, nivel: 'ahora', porQueAhora: 'dinero', expiresInHours: 1, asunto: 'cargo-mediamarkt' })
  assert.equal(charge.delivered, 'ahora')
  assert.equal(A.expireAsks(app, new Date(Date.now() + 2 * 3_600_000)), 0, 'not seen: it waits for her waking up')
  const kept = A.getAsk(app.db, charge.ask.id)
  assert.equal(kept.status, 'open')
  assert.ok(Date.parse(kept.expiresAt) > R.nextAt(R.rhythm(app.db).quiet.end, new Date()).getTime(), 'past her next waking up')
  // The morning digest carries it, with its buttons on the notice.
  const digest = A.sendDigest(app)!
  assert.equal(digest.ask!.id, charge.ask.id)
  assert.deepEqual(digest.ask!.options.map((o) => o.label), ['No lo reconozco', 'Es mío', 'Más tarde'])
  assert.match(digest.body, /1 pregunta te espera/)
  // She saw the digest; after it, unanswered, it expires and counts as ignored.
  app.notifications.markSeen([digest.id])
  assert.equal(A.getAsk(app.db, charge.ask.id).seen, true)
  app.db.setSetting('digest.lastAt', new Date(Date.now() + 1000).toISOString())
  assert.equal(A.expireAsks(app, new Date(Date.parse(A.getAsk(app.db, charge.ask.id).expiresAt) + 60_000)), 1)
  assert.throws(() => A.createAsk(app, { ...base, question: '¿Reconoces un cargo de 1.249 € en MediaMarkt con tu tarjeta?', options: twoOptions, asunto: 'cargo-mediamarkt' }), /lo vio y no respondió/)

  // Never shown to her (no device, no digest she opened): expired but not ignored — it may be asked again.
  const unseen = A.createAsk(app, { ...base, question: '¿Renuevo la suscripción del gimnasio?', options: twoOptions, expiresInHours: 1, asunto: 'gimnasio' })
  app.db.run('UPDATE asks SET created_at = ? WHERE id = ?', ago(10), unseen.ask.id)
  app.db.setSetting('digest.lastAt', ago(1))
  assert.equal(A.expireAsks(app, new Date(Date.now() + 2 * 3_600_000)), 1)
  assert.equal(A.getAsk(app.db, unseen.ask.id).status, 'expired')
  assert.doesNotThrow(() => A.createAsk(app, { ...base, question: '¿Renuevo la suscripción del gimnasio?', options: twoOptions, asunto: 'gimnasio' }))

  // Paused: the beat moves nothing, not even expiry.
  const paused = A.createAsk(app, { ...base, question: '¿Te reservo mesa en Sacha?', options: twoOptions, expiresInHours: 1, foreground: true })
  app.db.run("UPDATE asks SET expires_at = ? WHERE id = ?", ago(5), paused.ask.id)
  app.db.setSetting('paused', true)
  await V.proactiveTick(app)
  assert.equal(A.getAsk(app.db, paused.ask.id).status, 'open')
  app.db.setSetting('paused', false)
  cleanup()
})

test('A3 · at her waking up, a question held and unseen since the afternoon (its own deadline gone overnight) rides in that digest with its buttons, and lives two hours more', async () => {
  const { app, agent, chat, cleanup } = setup()
  app.db.setSetting('rhythm.quiet', { start: '23:00', end: '07:30' })
  const d = (day: number, h: number, m = 0) => new Date(2026, 10, day, h, m)
  app.db.setSetting('rhythm.lastWakeDay', '2026-11-03')
  const q = A.createAsk(app, { ...askBase(agent.id, chat.id), question: '¿Le confirmo a Laura la cena del jueves?', options: twoOptions, expiresInHours: 6, asunto: 'cena-laura', at: d(3, 16, 25) })
  const digest = await V.wakeUp(app, 'presence', d(4, 7, 40))
  assert.ok(digest)
  assert.deepEqual(digest!.items!.map((i) => i.id), [q.ask.id])
  assert.equal(digest!.ask!.id, q.ask.id)
  const kept = A.getAsk(app.db, q.ask.id)
  assert.equal(kept.status, 'open')
  assert.equal(kept.expiresAt, new Date(d(4, 9, 40)).toISOString())
  cleanup()
})

// ── A4: her own reminders ring at their hour ─────────────────────────────────────────────────────────────

test('A4 · a reminder she set rings at its hour inside her quiet hours, free of the budget; one Faro scheduled on its own initiative waits', async () => {
  const { app, agent, ctx, cleanup } = setup()
  quietNow(app, true)
  app.db.setSetting('attention.maxAlertsPerDay', 0)
  const inFuture = new Date(Date.now() + 86_400_000).toISOString()
  // A routine she asked for (scheduled by the agent in her chat): its conversation is known.
  const hers = app.tasks.create({ agentId: agent.id, title: 'Sal hacia el aeropuerto', instructions: 'Recuérdale salir.', schedule: { type: 'once', at: inFuture }, createdBy: 'agent' })
  const conv = app.conversations.get(hers.conversationId!)
  const r = await tool('notify_user').run({ title: 'Sal ya hacia el aeropuerto', body: 'Tu vuelo sale a las 8:40.', nivel: 'ahora', por_que_ahora: 'lo_pidio' }, ctx({ conversationId: conv.id, background: true }))
  assert.equal(r.content, 'Aviso enviado.')
  const n = app.notifications.list()[0]!
  assert.equal(n.alert, true)
  assert.equal(n.why, null, 'the code an older order told the model to write is not a reason she reads')
  assert.equal(app.notifications.sentToday(), 0, 'her alarm is free')
  // Its first run already has a durable owner, before it asks to notify.
  const first = app.tasks.create({ agentId: agent.id, title: 'Llama al casero', instructions: 'Recuérdale llamar.', schedule: { type: 'once', at: inFuture }, createdBy: 'user' })
  const conv2 = app.conversations.get(first.conversationId!)
  app.conversations.add(conv2.id, { role: 'user', content: `[Tarea programada «${first.title}»]\n${first.instructions}`, source: 'heartbeat' })
  assert.equal((await tool('notify_user').run({ title: 'Llama al casero', body: 'Por la caldera.', nivel: 'ahora', por_que_ahora: 'lo_pidio' }, ctx({ conversationId: conv2.id, background: true }))).content, 'Aviso enviado.')
  const unrelated = app.conversations.create(agent.id, 'task', first.title)
  app.conversations.add(unrelated.id, { role: 'user', content: `[Tarea programada «${first.title}»]\n${first.instructions}`, source: 'heartbeat' })
  const echo = await tool('notify_user').run({ title: 'Otra revisión', body: 'Una actualización.', nivel: 'ahora', por_que_ahora: 'lo_pidio' }, ctx({ conversationId: unrelated.id, background: true }))
  assert.doesNotMatch(echo.content, /^Aviso enviado/, 'copied task words cannot authorize an unrelated room to ring')
  // Faro's own initiative (an automatic follow-up with a mandate): not hers, it waits.
  const own = app.tasks.create({
    agentId: agent.id,
    title: 'Preguntar cómo fue la entrevista',
    instructions: 'Pregúntale.',
    schedule: { type: 'once', at: inFuture },
    createdBy: 'agent',
    mandate: { mode: 'auto', rules: ['seguimientos'], evidence: 'mañana tengo una entrevista', conversationId: null, fromSeq: null, toSeq: null, policy: 'x', at: new Date().toISOString() },
  })
  const conv3 = app.conversations.create(agent.id, 'task', own.title)
  app.db.run('UPDATE tasks SET conversation_id = ? WHERE id = ?', conv3.id, own.id)
  assert.match((await tool('notify_user').run({ title: 'La entrevista', body: 'Cuéntame cómo fue.', nivel: 'ahora', por_que_ahora: 'lo_pidio' }, ctx({ conversationId: conv3.id, background: true }))).content, /no sonó: horas tranquilas/)
  cleanup()
})

// ── A5: background passes only look ──────────────────────────────────────────────────────────────────────

test('A5 · a background pass only looks: deleting, sending, organizing, creating in her apps or scheduling is not run (her rule may allow it); it never asks; the prompt no longer says «hazlo tú»', async () => {
  const allow = { effect: 'allow' as const, reason: 'Modo automático: solo te pregunto por dinero' }
  const act = (over: Record<string, unknown>) => ({ tool: 't', category: 'browser', tier: 1, title: 'Un paso', details: {}, ...over }) as any
  const browserTool = { name: 'browser_click', group: 'browser' } as any
  assert.equal(passRefusal(browserTool, { efecto: 'navegar' }, act({}), allow), null, 'opening an email to read it')
  assert.equal(passRefusal(browserTool, {}, act({}), allow), null, 'browser_open has no declared effect: it navigates')
  assert.match(passRefusal(browserTool, { efecto: 'organizar' }, act({}), allow)!, /^En una pasada de fondo solo miro/)
  assert.match(passRefusal(browserTool, { efecto: 'borrar' }, act({ category: 'browser_submit', tier: 2 }), allow)!, /solo miro/)
  assert.equal(passRefusal(browserTool, { efecto: 'borrar' }, act({ category: 'browser_submit', tier: 2 }), { ...allow, rule: { effect: 'allow' } as any }), null, 'her own rule allows it')
  assert.match(passRefusal({ name: 'calendar_create_event', group: 'apps' } as any, {}, act({ category: 'apps', tier: 1 }), allow)!, /solo miro/)
  assert.equal(passRefusal({ name: 'mail_search', group: 'apps' } as any, {}, act({ category: 'apps', tier: 0 }), allow), null)
  assert.equal(passRefusal({ name: 'notify_user', group: 'notify' } as any, {}, act({ category: 'notify', tier: 0 }), allow), null)
  assert.equal(passRefusal({ name: 'memory_remember', group: 'memory' } as any, {}, act({ category: 'memory', tier: 1 }), allow), null)
  assert.match(passRefusal({ name: 'memory_remember', group: 'memory' } as any, {}, act({ category: 'memory', tier: 2 }), { effect: 'ask', reason: 'x' })!, /no le pido permisos/)

  // In the runtime: a pass that tries to schedule a routine on its own does not, and the row counts the refusal.
  const { app, agent, cleanup } = setup()
  app.db.setSetting('autonomy', 'auto')
  script.plan = (said) => (said.startsWith('[Vigía') ? { calls: [{ name: 'task_schedule', args: { title: 'Revisar el spam', instructions: 'Borra el spam.', daily_at: '09:00' } }] } : { text: 'NADA' })
  script.after = () => ({ text: 'NADA' })
  const res = await V.backgroundRun(app, { agentId: agent.id, text: '[Vigía · pasada de fondo] prueba', kind: 'vigia' })
  assert.equal(res.status, 'quiet')
  assert.equal(app.tasks.list().length, 0, 'nothing scheduled')
  assert.equal(app.db.get('SELECT refused FROM background_runs ORDER BY started_at DESC LIMIT 1')!.refused, 1)
  // Taking back a one-off follow-up it scheduled itself is its bookkeeping; a routine of hers is not its to cancel.
  const mine = app.tasks.create({ agentId: agent.id, title: 'Recordarle llamar al casero', instructions: 'x', schedule: { type: 'once', at: new Date(Date.now() + 86_400_000).toISOString() }, createdBy: 'agent' })
  const hers = app.tasks.create({ agentId: agent.id, title: 'Pagar el alquiler', instructions: 'x', schedule: { type: 'daily', time: '09:00' }, createdBy: 'user' })
  const cancel = { name: 'task_cancel', group: 'tasks' } as any
  const tasksAction = act({ category: 'tasks', tier: 1 })
  assert.equal(passRefusal(cancel, { id: mine.id }, tasksAction, allow, { app, agent }), null)
  assert.match(passRefusal(cancel, { id: hers.id }, tasksAction, allow, { app, agent })!, /solo miro/)
  const prompt = V.vigiaPrompt(app, agent.id)
  assert.doesNotMatch(prompt, /hazlo tú/)
  assert.match(prompt, /solo mira: no borras, no envías/)
  assert.match(prompt, /Tu respuesta final no la lee nadie/)
  cleanup()
})

// ── A6: security at night, the digest's buttons, the vigía knows what the digest said ───────────────────

test('A6 · at night a security notice waits (as a question for her waking up) and only a question that cannot wait rings; a notice never asks; the digest carries the first question’s buttons; the vigía knows what she was told', async () => {
  const { app, agent, ctx, cleanup } = setup()
  quietNow(app, true)
  const bg = V.backgroundConversation(app, agent.id)
  const night = await tool('notify_user').run({ title: 'Intento de acceso bloqueado', body: 'Google bloqueó un intento con tu contraseña.', nivel: 'ahora', por_que_ahora: 'seguridad', asunto: 'google' }, ctx({ conversationId: bg, background: true }))
  assert.match(night.content, /no sonó: horas tranquilas/)
  assert.match(night.content, /urgente_de_noche/)
  const options = [
    { etiqueta: 'Revisar mi cuenta', entonces: 'Le doy los pasos: escribir myaccount.google.com y revisar la actividad.' },
    { etiqueta: 'Olvídalo', entonces: 'No hago nada.' },
  ]
  const wait = await tool('ask_person').run({ pregunta: 'Google bloqueó un intento de entrar en tu cuenta. ¿Lo revisamos?', opciones: options, nivel: 'ahora', por_que_ahora: 'seguridad', asunto: 'google-intento' }, ctx({ conversationId: bg, background: true }))
  assert.match(wait.content, /guardada para su próximo resumen/)
  const urgent = await tool('ask_person').run(
    { pregunta: 'Te acaban de cambiar la contraseña de Google. ¿Fuiste tú?', opciones: options, nivel: 'ahora', por_que_ahora: 'seguridad', urgente_de_noche: 'contraseña_cambiada', asunto: 'google-cambio' },
    ctx({ conversationId: bg, background: true }),
  )
  assert.match(urgent.content, /enviada ya a sus dispositivos/)
  // A notice that asks is refused (a decision has buttons), also in her chat; her own reminder may be a question.
  await assert.rejects(tool('notify_user').run({ title: 'Alerta de Google', body: '¿Quieres que te prepare el cambio de contraseña?' }, ctx()), /ask_person/)
  const passport = app.tasks.create({ agentId: agent.id, title: 'Pasaporte', instructions: 'Recuérdale el pasaporte.', schedule: { type: 'once', at: new Date(Date.now() + 86_400_000).toISOString() }, createdBy: 'user' })
  const reminderConv = app.conversations.create(agent.id, 'task', passport.title)
  app.db.run('UPDATE tasks SET conversation_id = ? WHERE id = ?', reminderConv.id, passport.id)
  assert.equal((await tool('notify_user').run({ title: '¿Llevas el pasaporte?', body: 'Sales en una hora.', nivel: 'ahora', por_que_ahora: 'lo_pidio' }, ctx({ conversationId: reminderConv.id, background: true }))).content, 'Aviso enviado.')

  // The digest: the money/security question first, its buttons on the notice.
  quietNow(app, false)
  const digest = A.sendDigest(app)!
  assert.ok(digest.ask)
  assert.equal(A.getAsk(app.db, digest.ask!.id).question, 'Google bloqueó un intento de entrar en tu cuenta. ¿Lo revisamos?')
  // What the digest carried, the vigía is told not to repeat.
  assert.match(V.vigiaPrompt(app, agent.id), /Hoy ya le contaste[\s\S]*Google bloqueó un intento de entrar en tu cuenta/)
  cleanup()
})

// ── A7: her rhythm follows her sleep ─────────────────────────────────────────────────────────────────────

test('A7 · learned quiet hours apply only within bounds (±2 h, ≤ 9 h); the rest is a proposal for her «Sí»; the Mac’s own activity shapes the rhythm but is not «in Faro»', async () => {
  assert.deepEqual(R.boundRhythm({ start: '22:15', end: '10:15' }), { start: '22:30', end: '07:30' }, 'a late pattern (Faro used 10:20–18:30)')
  assert.deepEqual(R.boundRhythm({ start: '21:00', end: '09:00' }), { start: '23:00', end: '08:00' }, 'Mac only on weekdays')
  assert.deepEqual(R.boundRhythm({ start: '23:30', end: '07:00' }), { start: '23:30', end: '07:00' }, 'a real night is kept')
  const { app, cleanup } = setup()
  const db = app.db
  const day = (d: number, h: number, m = 0) => new Date(2026, 9, 10 + d, h, m)
  for (let d = 0; d < 8; d++) for (const [h, m] of [[10, 20], [13, 0], [18, 30]] as const) R.recordPresence(db, 'mac', day(d, h, m))
  const later = day(8, 12)
  assert.deepEqual(R.learnedRhythm(db, later), { start: '22:15', end: '10:15', nights: 7 })
  const r = R.rhythm(db, later)
  assert.deepEqual(r.quiet, { start: '22:30', end: '07:30' })
  assert.equal(r.source, 'learned')
  assert.deepEqual(R.rhythmProposal(db, later), { start: '22:15', end: '10:15', nights: 7 })
  assert.deepEqual(R.rhythmView(db, later).proposal, { start: '22:15', end: '10:15', nights: 7 })
  // «Not that one», then «yes», as her answers to the proposal are stored.
  db.setSetting('rhythm.dismissed', { start: '22:15', end: '10:15' })
  assert.equal(R.rhythmProposal(db, later), null, 'not that one again')
  db.setSetting('rhythm.confirmed', { start: '22:15', end: '10:15' })
  db.run("DELETE FROM settings WHERE key = 'rhythm.dismissed'")
  assert.deepEqual(R.rhythm(db, later).quiet, { start: '22:15', end: '10:15' })
  assert.equal(R.rhythm(db, later).confirmed, true)

  // Her Mac in use at 07:00 (not Faro): she is awake then, though she opens Faro at 10:20.
  db.run('DELETE FROM settings WHERE key = ?', 'rhythm.confirmed')
  for (let d = 0; d < 8; d++) R.recordPresence(db, R.SYSTEM_DEVICE, day(d, 7, 0), 'system')
  assert.equal(R.learnedRhythm(db, new Date(later.getTime() + 11 * 60_000))!.end, '07:00')
  assert.equal(R.lastPresence(db, day(0, 8, 0), { inFaro: true }), null, 'the Mac being used is not Faro on her screen')
  assert.ok(R.lastPresence(db, day(0, 8, 0)))
  const idle = await systemIdleSeconds()
  assert.ok(idle === null || (Number.isFinite(idle) && idle >= 0), 'reads the idle time without any permission, or nothing')
  cleanup()
})

// ── A8: routines proposed by Faro itself ─────────────────────────────────────────────────────────────────

/** A card as the model writes it for her weather requests (each button says what it schedules). */
const rainCard = {
  pregunta: '¿Te digo cada mañana si va a llover?',
  por_que: 'Me lo preguntas casi a diario.',
  opciones: [
    { etiqueta: 'Sí, cada mañana', entonces: 'Te lo digo cada mañana.', rutina: 'cada_dia' },
    { etiqueta: 'Solo entre semana', entonces: 'Te lo digo de lunes a viernes.', rutina: 'entre_semana' },
    { etiqueta: 'No, gracias', entonces: 'No lo programo.', rutina: 'no' },
  ],
  recomendada: 1,
}

test('A8 · her daily wish is recognised however she words it, and Faro itself proposes the routine in her chat right after the third day', async () => {
  const { app, agent, chat, cleanup } = setup()
  const say = (text: string, daysAgo: number, min = 0) => {
    const m = app.conversations.add(chat.id, { role: 'user', content: text, source: 'iphone' })
    // Calendar days back at the same clock time (24-hour steps drift across a DST change and can land two on one day).
    const at = new Date(Date.now() - min * 60_000)
    at.setDate(at.getDate() - daysAgo)
    app.db.run('UPDATE messages SET created_at = ? WHERE id = ?', at.toISOString(), m.id)
    return at
  }
  const weather = ['¿qué tiempo va a hacer hoy?', 'dime el tiempo de hoy', 'va a llover hoy en madrid?', 'necesito paraguas hoy?']
  const mail = ['mira si tengo correos importantes', 'algún correo importante?', 'revisa mi correo y dime si hay algo urgente']
  mail.forEach((t, i) => say(t, 3 - i, 600))
  // The fourth time about the weather is today, a couple of minutes ago: the turn answering it just ended.
  weather.forEach((t, i) => say(t, 3 - i, 2))
  const candidates = Auto.repeatedRequests(app.db)
  const tiempo = candidates.find((c) => c.signature.startsWith('tiempo'))!
  assert.ok(tiempo, 'four ways to ask about the weather are one wish')
  assert.equal(tiempo.days.length, 4)
  assert.ok(candidates.some((c) => c.signature.startsWith('correo')), 'and three ways to ask about mail')
  // A model's reasonable title for it is accepted.
  assert.equal(Auto.checkRoutine(app, { titulo: 'Resumen del tiempo', instrucciones: 'Cada mañana, el pronóstico.' }).signature, tiempo.signature)

  // Code decides a proposal may be made now, right after the turn that answered the latest one; the model writes the
  // card, once, from the facts of her requests.
  const written: { system: string; user: string }[] = []
  ;(app.reflection as any).own = async (_agent: unknown, system: string, user: string) => {
    written.push({ system, user })
    return { text: JSON.stringify(rainCard), costUsd: 0 }
  }
  const ask = await V.proposeAfterTurn(app, chat.id)
  assert.ok(ask)
  assert.equal(written.length, 1)
  assert.match(written[0]!.user, /4 días/)
  assert.match(written[0]!.user, /necesito paraguas hoy\?/)
  assert.match(written[0]!.user, new RegExp(tiempo.time))
  const made = A.getAsk(app.db, ask!)
  assert.equal(made.routine, true)
  assert.equal(made.conversationId, chat.id)
  assert.equal(made.question, rainCard.pregunta)
  assert.equal(made.why, rainCard.por_que)
  assert.deepEqual(made.options.map((o) => o.label), rainCard.opciones.map((o) => o.etiqueta), 'her card shows the buttons the model wrote')
  assert.equal(app.notifications.list().filter((n) => n.ask?.id === ask).length, 0, 'a card in her chat, never a notice')
  assert.deepEqual({ ...app.db.get<{ status: string; asked: number }>("SELECT status, asked FROM background_runs WHERE kind = 'rutina'")! }, { status: 'acted', asked: 1 }, 'the call is in what Faro did by itself')
  assert.equal(await V.proposeAfterTurn(app, chat.id), null, 'one at a time, one a week')
  assert.equal(written.length, 1, 'and the model is not woken again for it')
  // Accepting it creates the routine with her own words as its name.
  ;(app.runtime as any).resume = () => undefined
  A.answerAsk(app, ask!, { option: made.options.find((o) => o.label === 'Sí, cada mañana')!.id })
  const routine = app.tasks.list().find((t) => t.createdBy === 'user')!
  assert.equal(routine.title, 'Necesito paraguas hoy')
  assert.match(routine.instructions, /notify_user, nivel ahora/)
  assert.doesNotMatch(routine.instructions, /lo_pidio/)
  cleanup()
})

test('A8 · the model may see no routine worth proposing: no card, nothing counted, and her same request does not wake it again', async () => {
  const { app, chat, cleanup } = setup()
  ;['¿qué tiempo va a hacer hoy?', 'dime el tiempo de hoy', 'va a llover hoy en madrid?', 'necesito paraguas hoy?'].forEach((text, i) => {
    const m = app.conversations.add(chat.id, { role: 'user', content: text, source: 'iphone' })
    const at = new Date(Date.now() - 2 * 60_000)
    at.setDate(at.getDate() - (3 - i))
    app.db.run('UPDATE messages SET created_at = ? WHERE id = ?', at.toISOString(), m.id)
  })
  let woken = 0
  ;(app.reflection as any).own = async () => (woken++, { text: '{"nada": true}', costUsd: 0 })
  assert.equal(await V.proposeAfterTurn(app, chat.id), null)
  assert.equal(await V.proposeAfterTurn(app, chat.id), null)
  assert.equal(woken, 1)
  assert.equal(app.db.all("SELECT id FROM asks WHERE routine IS NOT NULL").length, 0, 'no card written by code instead')
  assert.equal(app.db.get('SELECT COUNT(*) AS n FROM automation_proposals')!.n, 0, 'no proposal counted: another one may come this week')
  cleanup()
})

/** Her requests at `min` minutes from now, `d` calendar days from today (the same clock time across a DST change). */
const dayAt = (d: number, min: number) => {
  const at = new Date(Date.now() + min * 60_000)
  at.setDate(at.getDate() + d)
  return at
}
const sayAt = (app: AppType, chatId: string, text: string, at: Date) => {
  const m = app.conversations.add(chatId, { role: 'user', content: text, source: 'iphone' })
  app.db.run('UPDATE messages SET created_at = ? WHERE id = ?', at.toISOString(), m.id)
}
const villaWeather = ['¿qué tiempo va a hacer hoy en Villaficticia?', 'dime el tiempo de hoy en Villaficticia', 'va a llover hoy en Villaficticia?']

test('A8 · the routine is written right after her own turn, in her chat: an agent on a plan Faro may not use in the background (like ChatGPT’s) still gets its card, counted in what Faro spends by itself', async () => {
  const seen: ChatRequest[] = []
  const plan = {
    id: 'fake-plan-pd',
    label: 'Plan',
    auth: 'oauth',
    defaultBaseUrl: 'http://fake.invalid',
    description: '',
    cacheStrategy: '',
    async models() {
      return [{ id: 'm', tools: true }]
    },
    async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
      seen.push(req)
      yield { type: 'done', finishReason: 'stop', usage: { input: 300, output: 60, cachedInput: 0 }, message: { role: 'assistant', content: JSON.stringify(rainCard) } } as StreamEvent
    },
  }
  PROVIDERS.push(plan as any)
  const { app, chat, cleanup } = setup({ provider: plan.id })
  try {
    ;(app.providers as any).chatgpt.accessToken = async () => 'tok-invented'
    assert.equal(app.providers.backgroundUseBlocked(plan.id), true, 'her plan is not used for scheduled work (the default)')
    villaWeather.forEach((t, i) => sayAt(app, chat.id, t, dayAt(i - 2, -2)))
    const ask = await V.proposeAfterTurn(app, chat.id)
    assert.ok(ask, 'her card is made')
    assert.equal(seen.length, 1)
    assert.ok(!seen[0]!.background, 'it follows her own turn: not background work')
    assert.equal(seen[0]!.alone, true, 'still something Faro started by itself')
    assert.equal(app.db.get<{ alone: number }>('SELECT alone FROM model_spend WHERE provider = ?', plan.id)?.alone, 1)
    assert.deepEqual({ ...app.db.get<{ status: string }>("SELECT status FROM background_runs WHERE kind = 'rutina'")! }, { status: 'acted' })
  } finally {
    PROVIDERS.splice(PROVIDERS.indexOf(plan as any), 1)
    cleanup()
  }
})

test('A8 · her request in a chat that carries her bank data is quoted to that chat’s own model, never to a separate memory model', async () => {
  const memoryModelSaw: string[] = []
  const memoryModel = {
    id: 'fake-memoria-pd',
    label: 'Memory model',
    auth: 'none',
    defaultBaseUrl: 'http://fake.invalid',
    description: '',
    cacheStrategy: '',
    async models() {
      return [{ id: 'u', tools: false }]
    },
    async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
      memoryModelSaw.push(JSON.stringify(req.messages))
      yield { type: 'done', finishReason: 'stop', usage: { input: 30, output: 6, cachedInput: 0 }, message: { role: 'assistant', content: JSON.stringify(rainCard) } } as StreamEvent
    },
  }
  PROVIDERS.push(memoryModel as any)
  const { carryBank } = await import('../src/services/bank-context.ts')
  try {
    for (const marked of [false, true]) {
      const { app, chat, cleanup } = setup()
      try {
        app.db.setSetting('memory.model', { provider: memoryModel.id, model: 'u' })
        villaWeather.forEach((t, i) => sayAt(app, chat.id, t, dayAt(i - 2, -2)))
        if (marked) carryBank(app.db, chat.id, 2)
        memoryModelSaw.length = 0
        script.said = []
        script.plan = () => ({ text: JSON.stringify(rainCard) })
        assert.ok(await V.proposeAfterTurn(app, chat.id), 'her card is made')
        if (marked) {
          assert.equal(memoryModelSaw.length, 0, 'nothing of that chat went to the memory model')
          assert.ok(script.said.some((s) => /Villaficticia/.test(s)), 'the chat’s own model wrote it')
        } else assert.ok(memoryModelSaw.some((s) => /Villaficticia/.test(s)), 'control: from a clean chat, the memory model she chose writes it')
      } finally {
        cleanup()
      }
    }
  } finally {
    PROVIDERS.splice(PROVIDERS.indexOf(memoryModel as any), 1)
  }
})

test('A8 · with the day’s cap on what Faro spends by itself reached, no routine call starts, and her request is not spent by it', async () => {
  const { app, agent, chat, cleanup } = setup()
  villaWeather.forEach((t, i) => sayAt(app, chat.id, t, dayAt(i - 2, -2)))
  let woken = 0
  ;(app.reflection as any).own = async () => (woken++, { text: JSON.stringify(rainCard), costUsd: 0.001 })
  app.db.setSetting('proactivity.dailyUsd', 0.01)
  app.providers.budget.record({ provider: 'fake-pd', model: 'm', agentId: agent.id, purpose: 'background', costUsd: 0.02, alone: true })
  assert.equal(await V.proposeAfterTurn(app, chat.id), null)
  assert.equal(woken, 0, 'the model is not woken')
  assert.equal(app.db.all("SELECT id FROM background_runs WHERE kind = 'rutina'").length, 0)
  // She raises the cap: the same request is proposed then.
  app.db.setSetting('proactivity.dailyUsd', 1)
  assert.ok(await V.proposeAfterTurn(app, chat.id))
  assert.equal(woken, 1)
  cleanup()
})

test('A8 · once the model saw no routine worth proposing for a wish, that wish does not wake it again for a week, whatever day she asks; then it may', async () => {
  const { app, chat, cleanup } = setup()
  villaWeather.forEach((t, i) => sayAt(app, chat.id, t, dayAt(i - 2, -2)))
  let woken = 0
  ;(app.reflection as any).own = async () => (woken++, { text: '{"nada": true}', costUsd: 0.0004 })
  assert.equal(await V.proposeAfterTurn(app, chat.id), null)
  assert.equal(woken, 1)
  // The same morning, ten minutes later, and on each of the next three days.
  sayAt(app, chat.id, 'dime el tiempo de hoy en Villaficticia', dayAt(0, 10))
  assert.equal(await V.proposeAfterTurn(app, chat.id, dayAt(0, 11)), null)
  for (let d = 1; d <= 3; d++) {
    sayAt(app, chat.id, '¿qué tiempo va a hacer hoy en Villaficticia?', dayAt(d, -2))
    assert.equal(await V.proposeAfterTurn(app, chat.id, dayAt(d, -1)), null)
  }
  assert.equal(woken, 1, 'not woken again for the same wish this week')
  assert.equal(app.db.all("SELECT id FROM background_runs WHERE kind = 'rutina'").length, 1)
  // A week on, she still asks: the model is asked again.
  sayAt(app, chat.id, '¿qué tiempo va a hacer hoy en Villaficticia?', dayAt(8, -2))
  assert.equal(await V.proposeAfterTurn(app, chat.id, dayAt(8, -1)), null)
  assert.equal(woken, 2)
  cleanup()
})

test('A8 · a card the model writes that does not hold spends that wish for the week too, and another wish of hers is still looked at', async () => {
  const { app, chat, cleanup } = setup()
  let woken = 0
  let answer = ''
  ;(app.reflection as any).own = async () => (woken++, { text: answer, costUsd: 0.0004 })
  // No button schedules it: Faro does not ask it.
  answer = JSON.stringify({ ...rainCard, pregunta: '¿Te miro el correo cada mañana?', opciones: [{ etiqueta: 'Vale', entonces: 'Lo miro.' }, { etiqueta: 'No', entonces: 'Nada.', rutina: 'no' }] })
  ;['mira si tengo correos importantes', 'algún correo importante?', 'revisa mi correo y dime si hay algo urgente'].forEach((t, i) => sayAt(app, chat.id, t, dayAt(i - 3, -5)))
  assert.equal(await V.proposeAfterTurn(app, chat.id, dayAt(-1, -4)), null)
  assert.equal(woken, 1)
  assert.equal(app.db.get<{ status: string }>("SELECT status FROM background_runs WHERE kind = 'rutina'")!.status, 'failed')
  sayAt(app, chat.id, 'algún correo importante?', dayAt(0, -5))
  assert.equal(await V.proposeAfterTurn(app, chat.id, dayAt(0, -4)), null)
  assert.equal(woken, 1, 'the same wish the next day: not woken again')
  // Her weather requests make another routine: that one is looked at.
  answer = JSON.stringify(rainCard)
  villaWeather.forEach((t, i) => sayAt(app, chat.id, t, dayAt(i - 2, -2)))
  assert.ok(await V.proposeAfterTurn(app, chat.id))
  assert.equal(woken, 2)
  cleanup()
})

test('A096 · a chat turn that ends proposes the routine off the bus’s synchronous turn, not inside it', async () => {
  const { app, agent, chat, cleanup } = setup()
  const say = (text: string, daysAgo: number, min = 0) => {
    const m = app.conversations.add(chat.id, { role: 'user', content: text, source: 'iphone' })
    const at = new Date(Date.now() - min * 60_000)
    at.setDate(at.getDate() - daysAgo)
    app.db.run('UPDATE messages SET created_at = ? WHERE id = ?', at.toISOString(), m.id)
  }
  ;['¿qué tiempo va a hacer hoy?', 'dime el tiempo de hoy', 'va a llover hoy en madrid?', 'necesito paraguas hoy?'].forEach((t, i) => say(t, 3 - i, 2))
  const open = () => app.db.all("SELECT id FROM asks WHERE status = 'open' AND routine IS NOT NULL").length
  ;(app.reflection as any).own = async () => ({ text: JSON.stringify(rainCard), costUsd: 0 })
  const off = V.watchPresence(app, { macSignal: false })
  try {
    bus.publish({ type: 'run.finished', conversationId: chat.id, agentId: agent.id })
    assert.equal(open(), 0, 'nothing is read or proposed while the bus is still delivering the event')
    await new Promise<void>((r) => setImmediate(r))
    for (let i = 0; i < 20 && !open(); i++) await new Promise<void>((r) => setTimeout(r, 5))
    assert.equal(open(), 1, 'and it is proposed right after, once the turn has been handed back')
  } finally {
    off()
    cleanup()
  }
})

// ── M1: answering by typing ──────────────────────────────────────────────────────────────────────────────

test('M1 · writing in the chat while a card is open: the agent sees the open question, closes it with her words; typed-at is never «ignored»', async () => {
  const { app, agent, chat, ctx, cleanup } = setup()
  const card = A.createAsk(app, { ...askBase(agent.id, chat.id), question: '¿Cancelo Disney+?', options: [{ etiqueta: 'Cancélala', entonces: 'Cancelo la suscripción.' }, { etiqueta: 'Déjala', entonces: 'No hago nada.' }], asunto: 'disney' })
  const notes = V.turnNotes(app, chat.id, agent.id).join('\n')
  assert.match(notes, new RegExp(`\\(${card.ask.id}\\) «¿Cancelo Disney\\+\\?»`))
  assert.match(notes, /ask_resolve/)
  // Her message in that chat (as the presence watcher sees it).
  const off = V.watchPresence(app, { macSignal: false })
  bus.publish({ type: 'message.created', message: { role: 'user', source: 'iphone', conversationId: chat.id } })
  off()
  assert.equal(A.getAsk(app.db, card.ask.id).seen, true)
  const closed = await tool('ask_resolve').run({ id: card.ask.id, respuesta: 'No, déjala, la uso los domingos' }, ctx())
  assert.match(closed.content, /Cerrada con su respuesta/)
  const answered = A.getAsk(app.db, card.ask.id)
  assert.equal(answered.status, 'answered')
  assert.equal(answered.answer!.text, 'No, déjala, la uso los domingos')
  // Typed in its chat but never closed: expired, not ignored.
  const other = A.createAsk(app, { ...askBase(agent.id, chat.id), question: '¿Te apunto al yoga del jueves?', options: twoOptions, expiresInHours: 1, asunto: 'yoga' })
  A.noteReply(app, chat.id)
  app.db.run('UPDATE asks SET created_at = ? WHERE id = ?', ago(10), other.ask.id)
  app.db.setSetting('digest.lastAt', ago(1))
  assert.equal(A.expireAsks(app, new Date(Date.now() + 2 * 3_600_000)), 1)
  assert.doesNotThrow(() => A.createAsk(app, { ...askBase(agent.id, chat.id), question: '¿Te apunto al yoga del jueves?', options: twoOptions, asunto: 'yoga' }))
  await assert.rejects(tool('ask_resolve').run({ id: card.ask.id, respuesta: 'x' }, ctx()), /ya no está abierta/)
  // Taking back one that no longer makes sense leaves a line in the Bitácora.
  const moot = A.createAsk(app, { ...askBase(agent.id, chat.id), question: '¿Le digo a Laura que reserve antes de las 18:00?', options: twoOptions, asunto: 'laura-reserva' })
  assert.match((await tool('ask_resolve').run({ id: moot.ask.id, retirar: true }, ctx())).content, /^Retirada/)
  assert.equal(A.getAsk(app.db, moot.ask.id).status, 'withdrawn')
  assert.match(app.activity.list(5).find((a) => a.kind === 'ask')!.title, /^Retiró la pregunta «¿Le digo a Laura/)
  cleanup()
})

// ── M2: news on a subject with an open question ──────────────────────────────────────────────────────────

test('M2 · a notice never withdraws an open question on its subject: the news go into its card, and an urgent one makes the card ring', () => {
  const { app, agent, chat, cleanup } = setup()
  quietNow(app, false)
  const q = A.createAsk(app, { ...askBase(agent.id, chat.id), question: '¿Respondo al casero que el técnico puede ir el viernes?', options: twoOptions, asunto: 'casero' })
  const info = A.deliverNotice(app, { agentId: agent.id, conversationId: chat.id, title: 'El casero aún no confirmó la hora', body: 'Sigo pendiente.', asunto: 'casero', origin: 'background' })
  assert.equal(info.mergedInto, q.ask.id)
  assert.equal(A.getAsk(app.db, q.ask.id).status, 'open')
  assert.equal(app.notifications.list().length, 0)
  const urgent = A.deliverNotice(app, { agentId: agent.id, conversationId: chat.id, title: 'El casero necesita saberlo hoy', body: 'Antes de las 18:00.', nivel: 'ahora', porQueAhora: 'alguien_espera', asunto: 'casero', origin: 'background' })
  assert.equal(urgent.rang, true)
  const n = app.notifications.list()[0]!
  assert.equal(n.kind, 'ask')
  assert.equal(n.ask!.id, q.ask.id)
  assert.match(n.body, /^Novedad \(\d\d:\d\d\): El casero necesita saberlo hoy/)
  assert.equal(A.getAsk(app.db, q.ask.id).nivel, 'ahora')
  cleanup()
})

// ── M3: passes are cheap ─────────────────────────────────────────────────────────────────────────────────

test('M3 · a pass reasons low whatever the agent’s level, stops within a dozen steps, and checks due around the vigía are folded into it', async () => {
  const { app, agent, cleanup } = setup({ reasoning: 'high' })
  script.plan = () => ({ calls: [{ name: 'task_list', args: {} }] })
  script.after = () => ({ calls: [{ name: 'task_list', args: {} }] })
  await V.backgroundRun(app, { agentId: agent.id, text: '[Vigía · pasada de fondo] prueba', kind: 'vigia' })
  assert.ok(script.reasoning.length > 0 && script.reasoning.every((r) => r === 'low'), `reasoning: ${script.reasoning.join(',')}`)
  assert.ok(script.reasoning.length <= 12, `${script.reasoning.length} steps`)
  assert.equal(app.db.get('SELECT steps FROM background_runs ORDER BY started_at DESC LIMIT 1')!.steps, script.reasoning.length)
  // A check due now with the vigía due in ten minutes: one pass looks at both.
  quietNow(app, false)
  script.plan = () => ({ text: 'NADA' })
  script.said = []
  // She is awake now (quietNow(false) keeps now outside her quiet hours): the wake day is now's.
  app.db.setSetting('rhythm.lastWakeDay', R.wakeDay(R.rhythm(app.db).quiet, new Date()))
  app.db.setSetting('vigia.lastRunAt', new Date(Date.now() - 3 * 3_600_000 + 10 * 60_000).toISOString())
  const check = V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 30, reason: 'Dijo que contestaría hoy', what: 'Si Antonio contestó sobre la caldera' })
  app.db.run('UPDATE checks SET due_at = ? WHERE id = ?', ago(1), check.check.id)
  const started = await V.maybeVigia(app)
  assert.ok(started, 'the vigía starts early')
  await started!.run
  assert.equal(V.runDueChecks(app), 0)
  assert.equal(app.db.get('SELECT status FROM checks WHERE id = ?', check.check.id)!.status, 'done')
  assert.match(script.said.join('\n'), /mira también lo que te apuntaste para ahora:\n- Si Antonio contestó sobre la caldera/)
  cleanup()
})

// ── M4: what a pass saw but did not tell ─────────────────────────────────────────────────────────────────

test('M4 · a pass’s last words reach no one: when it says something without telling her, it stays in the Bitácora; «NADA …» stays silent', async () => {
  const { app, agent, cleanup } = setup()
  script.plan = () => ({ text: 'Llegó la factura de la luz (64 €), nada urgente.' })
  const said = await V.backgroundRun(app, { agentId: agent.id, text: '[Vigía · pasada de fondo] prueba' })
  assert.equal(said.status, 'acted')
  assert.match(app.activity.list(5).find((a) => a.kind === 'quiet')!.title, /^Miré y no te escribí: Llegó la factura de la luz/)
  const activity = app.activity.list(50).length
  script.plan = () => ({ text: 'NADA. Solo llegó una promo de Glovo.' })
  const quiet = await V.backgroundRun(app, { agentId: agent.id, text: '[Vigía · pasada de fondo] prueba' })
  assert.equal(quiet.status, 'quiet')
  assert.equal(app.activity.list(50).length, activity)
  // News added to an open question's card is telling her: no «Miré y no te escribí» for it.
  const chat = app.conversations.current(agent.id)
  A.createAsk(app, { ...askBase(agent.id, chat.id), question: '¿Respondo al casero que sí al viernes?', options: twoOptions, asunto: 'casero' })
  script.plan = (said) => (said.startsWith('[Vigía') ? { calls: [{ name: 'notify_user', args: { title: 'El casero insiste', body: 'Quiere saberlo hoy.', asunto: 'casero' } }] } : { text: 'NADA' })
  script.after = () => ({ text: 'Le añadí la novedad a su pregunta.' })
  await V.backgroundRun(app, { agentId: agent.id, text: '[Vigía · pasada de fondo] prueba' })
  assert.equal(app.activity.list(50).filter((a) => a.kind === 'quiet').length, 1)
  cleanup()
})

test('M4 · a quiet pass, erased, gives back what it took from the mailbox and the boards: her next chat turn gets them', async () => {
  const { app, agent, chat, cleanup } = setup()
  const other = app.agents.create({ template: 'shopping', provider: 'fake-pd', model: 'm', reasoning: 'off' } as any)
  app.agentTasks.message({ from: other.id, to: agent.id, type: 'inform', body: 'MARCA-INBOX: el vuelo a Lima cuesta 230 EUR', tainted: false })
  const board = app.boards.create(other, { title: 'Viaje', members: [{ agent, role: 'writer' }] })
  app.boards.post(other, board.id, { kind: 'note', text: 'MARCA-TABLERO: hotel reservado', tainted: false })
  const quiet = await V.backgroundRun(app, { agentId: agent.id, text: '[Vigía · pasada de fondo] prueba' })
  assert.equal(quiet.status, 'quiet')
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM agent_messages WHERE body LIKE '%MARCA-INBOX%' AND delivered_at IS NULL")!.n, 1, 'waiting again in the mailbox')
  script.said = []
  script.plan = () => ({ text: 'Sí: 230 EUR, y el hotel ya está.' })
  app.runtime.send(chat.id, { text: '¿Cuánto costaba el vuelo?', source: 'mac' })
  await until(() => !app.runtime.isRunning(chat.id) && script.said.length > 0)
  const read = script.said.join('\n')
  assert.match(read, /MARCA-INBOX/, 'her chat gets the note')
  assert.match(read, /MARCA-TABLERO/, 'and the board post')
  cleanup()
})

// ── M5: late checks, checks bound to their hour, taking one back ─────────────────────────────────────────

test('M5 · a late check runs once told it is late; one bound to its hour is skipped with the reason; the agent can take one back; its chats list them', async () => {
  const { app, agent, chat, ctx, cleanup } = setup()
  const late = V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 30, reason: 'El casero dijo que contestaría esta noche', what: 'Si el casero respondió' })
  const strict = V.planCheck(app, { agentId: agent.id, conversationId: null, inMinutes: 30, reason: 'Sale a las 6', what: 'Si el vuelo de las 6 sale a su hora', strict: true })
  app.db.run('UPDATE checks SET due_at = ? WHERE id = ?', ago(7 * 60), late.check.id)
  app.db.run('UPDATE checks SET due_at = ? WHERE id = ?', ago(45), strict.check.id)
  assert.equal(V.runDueChecks(app), 1)
  await until(() => app.db.get('SELECT status FROM checks WHERE id = ?', late.check.id)!.status === 'done')
  assert.match(script.said.join('\n'), /Llega tarde: era para el/)
  const skipped = V.listChecks(app, { all: true }).find((c) => c.id === strict.check.id)!
  assert.equal(skipped.status, 'skipped')
  assert.equal(skipped.result, 'pasó su momento')
  assert.equal(skipped.strict, true)
  // Its chats list what it planned; it takes one back.
  const keep = V.planCheck(app, { agentId: agent.id, conversationId: chat.id, inMinutes: 60, reason: 'Por si contesta', what: 'Si Laura contestó por la cena' })
  assert.match(V.turnNotes(app, chat.id, agent.id).join('\n'), new RegExp(`\\(${keep.check.id}\\)`))
  assert.match((await tool('plan_check').run({ cancelar: keep.check.id }, ctx())).content, /^Quitada/)
  assert.equal(V.listChecks(app).length, 0)
  await assert.rejects(tool('plan_check').run({ cancelar: 'chk_nope' }, ctx()), /No encontré/)
  cleanup()
})

// ── M6: one follow-up per thing and moment ───────────────────────────────────────────────────────────────

test('M6 · one follow-up per thing and moment: task_schedule, plan_check and reminder_create refuse a duplicate at ±15 min', async () => {
  const { app, agent, ctx, cleanup } = setup()
  const nine = new Date(Date.now() + 86_400_000)
  nine.setHours(9, 0, 0, 0)
  V.planCheck(app, { agentId: agent.id, conversationId: null, when: new Date(nine.getTime() - 15 * 60_000).toISOString(), reason: 'Si no contesta, que le llame', what: 'Si el casero contestó por la caldera' })
  await assert.rejects(tool('task_schedule').run({ title: 'Llamar al casero por la caldera', instructions: 'Recuérdale llamar.', when: nine.toISOString() }, ctx()), /Ya tienes la revisión/)
  const eleven = new Date(nine.getTime() + 2 * 3_600_000)
  await tool('task_schedule').run({ title: 'Llamar al casero por la caldera', instructions: 'Recuérdale llamar.', when: eleven.toISOString() }, ctx())
  assert.throws(() => V.planCheck(app, { agentId: agent.id, conversationId: null, when: new Date(eleven.getTime() + 5 * 60_000).toISOString(), reason: 'x', what: 'Llamar al casero por la caldera' }), /Ya tienes la tarea/)
  assert.match(V.reminderClash(app, 'reminder_create', { title: 'Llamar al casero (caldera)', due: eleven.toISOString() }, agent.id)!, /No creé el recordatorio/)
  assert.equal(V.reminderClash(app, 'reminder_create', { title: 'Comprar leche', due: eleven.toISOString() }, agent.id), null)
  assert.equal(V.reminderClash(app, 'calendar_create_event', { title: 'Llamar al casero', start: eleven.toISOString() }, agent.id), null)
  cleanup()
})

// ── M7: a digest seen is what it bundled seen ────────────────────────────────────────────────────────────

test('M7 · seeing a digest marks what it bundled as seen: a routine she reads in her digest is not paused as unwatched', () => {
  const { app, agent, cleanup } = setup()
  const task = app.tasks.create({ agentId: agent.id, title: 'Precio del alquiler en Idealista', instructions: 'Mira el precio.', schedule: { type: 'daily', time: '09:00' }, createdBy: 'user' })
  const conv = app.conversations.get(task.conversationId!)
  app.db.run('UPDATE tasks SET conversation_id = ?, created_at = ? WHERE id = ?', conv.id, new Date(Date.now() - 20 * 86_400_000).toISOString(), task.id)
  for (let i = 0; i < 3; i++) A.deliverNotice(app, { agentId: agent.id, conversationId: conv.id, title: `El alquiler cambió (${i})`, body: 'x', asunto: `alquiler-${i}`, origin: 'task' })
  const digest = A.sendDigest(app)!
  app.notifications.markSeen([digest.id])
  assert.equal(app.db.get('SELECT COUNT(*) AS n FROM notifications WHERE conversation_id = ? AND seen_at IS NOT NULL', conv.id)!.n, 3)
  assert.deepEqual(Auto.pauseUnwatchedRoutines(app), [])
  assert.equal(app.tasks.get(task.id).enabled, true)
  cleanup()
})

// ── M8: the brief does not repeat an open question ───────────────────────────────────────────────────────

test('M8 · the brief does not repeat as a line or a proposal what she already has as a card with buttons', () => {
  const { app, agent, chat, cleanup } = setup()
  A.createAsk(app, { ...askBase(agent.id, chat.id), question: '¿Le confirmo al casero que el técnico venga el viernes a las 10?', options: twoOptions, asunto: 'tecnico' })
  const brief = new Briefs(app.db).publish({
    agentId: agent.id,
    headline: 'Día tranquilo',
    needs_you: ['El casero pregunta si confirmas al técnico el viernes a las 10', 'Llama a tu madre por su cumpleaños'],
    proposals: [{ question: '¿Le escribo al casero confirmando el viernes?', action: 'Escribir al casero.' }, { question: '¿Te recuerdo salir 20 min antes al dentista?', action: 'Recordatorio.' }],
  })
  assert.deepEqual(brief.needsYou.map((x) => x.text), ['Llama a tu madre por su cumpleaños'])
  assert.deepEqual(brief.proposals.map((x) => x.question), ['¿Te recuerdo salir 20 min antes al dentista?'])
  cleanup()
})

// ── M10: what came of her answer ─────────────────────────────────────────────────────────────────────────

test('M10 · what came of her answer: a failed follow-up is told to her in a free notice and the card says so; a good one says «Hecho»', async () => {
  const { app, agent, chat, cleanup } = setup()
  script.plan = (said) => (said.includes('[Respuesta a tu pregunta') ? { calls: [{ name: 'task_cancel', args: { id: 'tsk_no_existe' } }] } : { text: 'NADA' })
  script.after = () => ({ text: 'No pude cancelar el recordatorio de las 9: no lo encuentro.' })
  const q = A.createAsk(app, { ...askBase(agent.id, chat.id), question: '¿Confirmo al técnico el viernes?', options: twoOptions, foreground: true })
  A.answerAsk(app, q.ask.id, { option: 'o1' })
  await until(() => !!A.getAsk(app.db, q.ask.id).outcome)
  const failed = A.getAsk(app.db, q.ask.id).outcome!
  assert.equal(failed.status, 'failed')
  assert.match(failed.text, /No pude cancelar el recordatorio/)
  const told = app.notifications.list().find((n) => n.kind === 'reply')!
  assert.match(told.title, /^No salió del todo: «No lo reconozco»/)
  assert.equal(told.alert, true)

  script.plan = (said) => (said.includes('[Respuesta a tu pregunta') ? { text: 'Hecho: le escribí al técnico.' } : { text: 'NADA' })
  const ok = A.createAsk(app, { ...askBase(agent.id, chat.id), question: '¿Le escribo al técnico?', options: twoOptions, foreground: true, asunto: 'tecnico-2' })
  A.answerAsk(app, ok.ask.id, { option: 'o2' })
  await until(() => !!A.getAsk(app.db, ok.ask.id).outcome)
  assert.deepEqual({ ...A.getAsk(app.db, ok.ask.id).outcome!, at: '' }, { status: 'done', text: 'Hecho: le escribí al técnico.', at: '' })
  assert.equal(app.notifications.list().filter((n) => n.kind === 'reply').length, 1)
  cleanup()
})

// ── M11: a record of passes ──────────────────────────────────────────────────────────────────────────────

test('M11 · every pass leaves a row without content; Ajustes reads «Miré N veces hoy, te escribí M» and what it cost', async () => {
  const { app, agent, cleanup } = setup()
  await V.backgroundRun(app, { agentId: agent.id, text: '[Vigía · pasada de fondo] prueba' })
  script.plan = (said) => (said.startsWith('[Vigía') ? { calls: [{ name: 'notify_user', args: { title: 'Llegó la factura de la luz', body: '64 € el día 10', nivel: 'resumen' } }] } : { text: 'NADA' })
  script.after = () => ({ text: 'NADA' })
  await V.backgroundRun(app, { agentId: agent.id, text: '[Vigía · pasada de fondo] prueba' })
  const rows = app.db.all('SELECT kind, status, steps, input_tokens, cost_usd, notified FROM background_runs ORDER BY started_at')
  assert.deepEqual(
    rows.map((r: any) => [r.kind, r.status, r.notified]),
    [
      ['vigia', 'quiet', 0],
      ['vigia', 'acted', 1],
    ],
  )
  assert.ok(rows.every((r: any) => r.steps >= 1 && r.input_tokens >= 1000 && r.cost_usd > 0))
  const today = R.rhythmView(app.db).vigia.today
  assert.deepEqual({ runs: today.runs, told: today.told }, { runs: 2, told: 1 })
  assert.equal(app.db.get('SELECT COUNT(*) AS n FROM messages')!.n > 0, true)
  cleanup()
})
