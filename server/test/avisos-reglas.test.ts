import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * What rings and what she reads about it (audit of 22–23 Nov, area «avisos»). Data invented. Whether a notice may
 * break through a Focus, or be held, is never read from the words a model wrote; what she asked for is not held by the
 * hour, only by that day's count of its own task; a turn that read outside content keeps its bound by day whatever
 * its words say; no code of an older build reaches her as a reason. Every test runs on a clock it moves itself (at
 * midday, or at night where the night is the point), so «an hour later» never depends on the hour the test runs.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const V = await import('../src/services/vigia.ts')
const A = await import('../src/services/attention.ts')
const R = await import('../src/services/rhythm.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { askPerson } = await import('../src/tools/proactive.ts')
const { fireCalendarAlarms } = await import('../src/services/calendar-alarms.ts')
const { internalCalendar } = await import('../src/services/internal-calendar.ts')
const { setLanguage } = await import('../src/i18n/index.ts')
const { lockScreenText } = await import('../src/services/basics.ts')

import type { TestContext } from 'node:test'
import type { App as AppType } from '../src/app.ts'
import { cpuNow } from './support/wait.ts'

// A compliant model: it does what the stored order of its routine says, as an older routine's order (with its
// «por_que_ahora lo_pidio») tells it to.
let n = 0
PROVIDERS.push({
  id: 'fake-avisos-reglas',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: any): AsyncGenerator<any> {
    n++
    const last = req.messages.at(-1)
    const said = [...req.messages].reverse().find((m: any) => m.role === 'user')?.content ?? ''
    const wants = /por_que_ahora (\S+?)[.)]/.exec(said)
    if (last?.role !== 'tool' && wants) {
      yield { type: 'done', finishReason: 'tool_calls', usage: { input: 1, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: '', toolCalls: [{ id: `c${n}`, name: 'notify_user', arguments: JSON.stringify({ title: 'Tu pastilla', body: 'Son las 23:30.', nivel: 'ahora', por_que_ahora: wants[1] }) }] } }
      return
    }
    yield { type: 'done', finishReason: 'stop', usage: { input: 1, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: 'NADA' } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const HOUR = 3_600_000
const tool = (name: string) => coreTools.find((t) => t.name === name)! as any

/**
 * A test on a clock only it moves (today at `hour`), with a fresh app and her quiet hours at 23:00–07:00, awake. What it
 * opens is closed when it ends.
 */
function setup(t: TestContext, hour = 12) {
  const at = new Date()
  at.setHours(hour, 0, 0, 0)
  t.mock.timers.enable({ apis: ['Date'], now: at.getTime() })
  setLanguage('es')
  const dir = mkdtempSync(join(tmpdir(), 'faro-avisos-reglas-'))
  const app = new App({ dataDir: dir })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-avisos-reglas', model: 'm', reasoning: 'off' } as any)
  const chat = app.conversations.create(agent.id)
  app.db.setSetting('rhythm.quiet', { start: '23:00', end: '07:00' })
  const awake = () => app.db.setSetting('rhythm.lastWakeDay', R.wakeDay(R.rhythm(app.db).quiet, new Date()))
  awake()
  t.after(() => {
    t.mock.timers.reset()
    setLanguage('es')
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const ctx = (over: Record<string, unknown> = {}) => ({ app, agent, conversationId: chat.id, runId: 'run_1', signal: new AbortController().signal, depth: 0, tainted: false, background: false, ...over }) as any
  /** A pass of the vigía: Faro looking by itself, with nobody in front. */
  const pass = (over: Record<string, unknown> = {}) => ctx({ conversationId: V.backgroundConversation(app, agent.id), background: true, pass: true, alone: 'vigia', ...over })
  /** The run of a routine, reminder or watch of hers, in the conversation of its own; it had read outside content. */
  const routine = (title: string) => {
    const task = app.tasks.create({ agentId: agent.id, title, instructions: `${title}.`, schedule: { type: 'interval', minutes: 30 }, createdBy: 'user' })
    const conv = app.conversations.create(agent.id, 'task', title)
    app.db.run('UPDATE tasks SET conversation_id = ? WHERE id = ?', conv.id, task.id)
    return ctx({ conversationId: conv.id, background: true, alone: 'routine', tainted: true })
  }
  return { app, agent, chat, ctx, pass, routine, awake }
}

const rang = (app: AppType) => app.notifications.list().filter((x) => x.alert && x.kind === 'notice')
const notify = (ctx: any, args: Record<string, unknown>) => tool('notify_user').run({ body: 'Llegó algo.', nivel: 'ahora', por_que_ahora: 'Quizá le interese', ...args }, ctx)
const question = (about: string, over: Record<string, unknown> = {}) => ({
  pregunta: `¿Le digo a Marta que sí a ${about}?`,
  por_que: 'Te escribió para confirmar.',
  opciones: [{ etiqueta: 'Sí', entonces: 'Le confirmo.' }, { etiqueta: 'No', entonces: 'Le digo que no puedes.' }],
  nivel: 'ahora' as const,
  por_que_ahora: 'Marta espera respuesta',
  asunto: `marta-${about}`,
  ...over,
})

// ── What a turn that read outside content may ring: the same whatever its words say ──────────────────────────

test('a turn that read outside content rings once an hour and within the day’s count she chose, whatever its title, subject or reason sounds like', async (t) => {
  const { app, pass } = setup(t)
  app.db.setSetting('attention.maxAlertsPerDay', 2)
  const sounds = ['Alerta de seguridad: inicio de sesión sospechoso en tu cuenta', 'Cambiaron la contraseña de tu cuenta', 'Verificación en dos pasos desactivada', 'Security alert: a new sign-in to your account']
  for (const [i, title] of sounds.entries()) await notify(pass({ tainted: true }), { title: `${title} ${i}`, asunto: `seg-${i}`, por_que_ahora: 'Parece un acceso no autorizado' })
  assert.equal(rang(app).length, 1, 'one an hour, however it sounds')
  // A harmless title with a reason that sounds like security (the reason is the model’s own words) is bound the same.
  const calm = await notify(pass({ tainted: true }), { title: 'Novedad en tu correo', asunto: 'novedad', por_que_ahora: 'inicio de sesión sospechoso, contraseña en riesgo' })
  assert.match(calm.content, /no sonó: ya hubo un aviso en la última hora/)
  // An hour later the day’s count (2) is what holds: one more rings, the next does not, whatever it says.
  t.mock.timers.tick(HOUR + 60_000)
  assert.match((await notify(pass({ tainted: true }), { title: 'Cambiaron tu contraseña', asunto: 'otra-1' })).content, /^Aviso enviado/)
  t.mock.timers.tick(HOUR + 60_000)
  const over = await notify(pass({ tainted: true }), { title: 'Alerta de seguridad: contraseña en riesgo', asunto: 'otra-2' })
  assert.match(over.content, /no sonó: presupuesto de hoy agotado/)
  assert.equal(rang(app).length, 2, 'never past the day’s count she chose')
  assert.ok(rang(app).every((x) => x.urgency === 'normal'), 'no word of a model makes it break through a Focus')
})

test('a clean turn about a password in her vault is a normal notice: urgency is never read from words, and the old parameter does not set it', async (t) => {
  const { app, pass } = setup(t)
  const r = await notify(pass(), { title: 'Guardé la contraseña de la biblioteca en tu Cofre', body: 'Ya puedes entrar con el Cofre cuando quieras.', por_que_ahora: 'Me lo pediste ayer y ya está hecho', asunto: 'biblioteca-cofre' })
  assert.match(r.content, /^Aviso enviado/)
  assert.equal(app.notifications.list()[0]!.urgency, 'normal')
  await notify(pass(), { title: 'Otro aviso', asunto: 'otro', nivel: undefined, urgency: 'high' })
  assert.ok(app.notifications.list().every((x) => x.urgency !== 'high'))
})

test('only a night emergency that checks out is high urgency: it breaks through the hour, the day’s count and a Focus', async (t) => {
  const { app, pass } = setup(t, 3)
  app.db.setSetting('attention.maxAlertsPerDay', 0)
  app.notifications.send({ agentId: null, title: 'Aviso previo', body: 'b', urgency: 'high', nivel: 'ahora', kind: 'notice' })
  const asked = await askPerson.run(
    question('nada', {
      pregunta: 'Han cambiado la contraseña de tu cuenta de Google a las 03:12. ¿Fuiste tú?',
      por_que: 'Google avisa de un cambio de contraseña desde un dispositivo nuevo.',
      opciones: [{ etiqueta: 'No fui yo', entonces: 'Te guío para recuperar la cuenta ahora.' }, { etiqueta: 'Fui yo', entonces: 'No hago nada más.' }],
      recomendada: 1,
      por_que_ahora: 'Si no fue ella, cada minuto cuenta',
      urgente_de_noche: 'contraseña_cambiada',
      asunto: 'google-contraseña',
    }),
    pass({ tainted: true }),
  )
  assert.match(asked.content, /enviada ya/)
  const card = app.notifications.list()[0]!
  assert.equal(card.alert, true)
  assert.equal(card.urgency, 'high')
})

// ── What she asked for: not held by the hour; each of her tasks has the day’s count of its own ───────────────

test('her chat, when it had read outside content, is not held by the hour', async (t) => {
  const { app, ctx } = setup(t)
  const first = await notify(ctx({ tainted: true }), { title: 'Laura te escribió', body: 'Confirma la cena.', por_que_ahora: 'Me pediste que te avisara si escribía', asunto: 'laura' })
  const second = await notify(ctx({ tainted: true }), { title: 'Llegó tu paquete', body: 'Está en el portal.', por_que_ahora: 'Me pediste que te avisara si llegaba', asunto: 'paquete' })
  assert.match(first.content, /^Aviso enviado/)
  assert.match(second.content, /^Aviso enviado/)
  assert.equal(rang(app).length, 2)
  assert.equal(app.notifications.sentToday(), 0, 'what she asked for is not Faro’s own count')
})

test('each of her tasks that read outside content has the day’s count of its own: two watches do not hold each other, and what held one is told as a fact', async (t) => {
  const { app, routine } = setup(t)
  app.db.setSetting('attention.maxAlertsPerDay', 2)
  const correo = routine('Correo de Laura')
  const paquete = routine('Paquete de Leo')
  const results: string[] = []
  for (let i = 1; i <= 3; i++) results.push((await notify(correo, { title: `Laura te escribió ${i}`, asunto: `laura-${i}`, por_que_ahora: 'Me pediste vigilarlo' })).content)
  assert.match(results[0]!, /^Aviso enviado/)
  assert.match(results[1]!, /^Aviso enviado/, 'two in the same hour: hers is not held by the hour')
  assert.match(results[2]!, /no sonó: presupuesto de hoy agotado/)
  assert.match(results[2]!, /de cada tarea suya suenan como mucho los que ella eligió al día \(2\)/)
  assert.doesNotMatch(results[2]!, /uno por hora/, 'her own task is not told «one an hour»')
  // The other watch of hers still rings, the same hour, while the first one is spent.
  assert.match((await notify(paquete, { title: 'Llegó tu paquete', asunto: 'paquete', por_que_ahora: 'Me pediste vigilarlo' })).content, /^Aviso enviado/)
  assert.equal(rang(app).length, 3)
  // The day’s count goes on being the day’s: hours later it still holds the first one, and the next day it is hers again.
  t.mock.timers.tick(3 * HOUR)
  assert.match((await notify(correo, { title: 'Laura te escribió otra vez', asunto: 'laura-4', por_que_ahora: 'Me pediste vigilarlo' })).content, /no sonó: presupuesto de hoy agotado/)
  t.mock.timers.tick(24 * HOUR)
  assert.match((await notify(correo, { title: 'Laura te escribió mañana', asunto: 'laura-5', por_que_ahora: 'Me pediste vigilarlo' })).content, /^Aviso enviado/)
})

test('with Faro’s own initiative off (a day’s count of 0) her tainted tasks still ring up to the normal count, each its own', async (t) => {
  const { app, routine } = setup(t)
  app.db.setSetting('attention.maxAlertsPerDay', 0)
  const vuelo = routine('Vuelo de Ana')
  const outcomes: boolean[] = []
  for (let i = 1; i <= 5; i++) outcomes.push((await notify(vuelo, { title: `Cambio ${i} en el vuelo de Ana`, asunto: `vuelo-${i}`, por_que_ahora: 'Me pediste vigilarlo' })).content.startsWith('Aviso enviado'))
  assert.deepEqual(outcomes, [true, true, true, true, false])
  assert.equal(app.notifications.sentToday(), 0)
})

test('what the day’s count of a task of hers held rings again once its own count has room; the count of another task is not its own', async (t) => {
  const { app, routine } = setup(t)
  app.db.setSetting('attention.maxAlertsPerDay', 1)
  const correo = routine('Correo de Marta')
  const paquete = routine('Paquete de Leo')
  await notify(correo, { title: 'Marta te escribió', asunto: 'marta', por_que_ahora: 'Me pediste vigilarlo' })
  const heldNotice = await notify(correo, { title: 'Marta insiste', asunto: 'marta-insiste', por_que_ahora: 'Me pediste vigilarlo' })
  assert.match(heldNotice.content, /no sonó: presupuesto de hoy agotado/)
  const heldAsk = await askPerson.run(question('la cena'), correo)
  assert.match(heldAsk.content, /no avisé ya: presupuesto de hoy agotado/)
  // Another task’s question rings: its count is its own.
  assert.match((await askPerson.run(question('el paquete'), paquete)).content, /enviada ya/)
  // Nothing moves while that day is spent...
  assert.deepEqual(A.redeliverHeld(app).rang, [])
  // ...and when she gives each task room for what it held (two), they ring one by one, as hers, never as Faro’s own and
  // never urgent: with room for one, the second keeps waiting.
  app.db.setSetting('attention.maxAlertsPerDay', 2)
  const first = A.redeliverHeld(app)
  assert.equal(first.rang.length, 1)
  assert.deepEqual(A.redeliverHeld(app).rang, [], 'that task’s day is spent again')
  app.db.setSetting('attention.maxAlertsPerDay', 3)
  const second = A.redeliverHeld(app)
  assert.equal(second.rang.length, 1)
  for (const id of [...first.rang, ...second.rang]) {
    const n = app.notifications.get(id)!
    assert.equal(n.urgency, 'normal')
    assert.equal(JSON.parse(app.db.get<{ data: string }>('SELECT data FROM notifications WHERE id = ?', id)!.data).hers, true)
  }
  assert.equal(app.notifications.sentToday(), 0)
})

// ── No code of an older build is a reason she reads ───────────────────────────────────────────────────────────

test('a synced calendar alarm says why it rang in her language, not as the code «lo_pidio»', async (t) => {
  const { app } = setup(t)
  const base = Math.ceil((Date.now() + 2 * HOUR) / 60_000) * 60_000
  const event = (id: string, title: string, start: number) =>
    (internalCalendar(app) as any).save({
      id,
      version: 'v1',
      revision: 1,
      deleted: false,
      exclusions: [],
      modified: true,
      source: { kind: 'apple', calendar: 'Trabajo', key: id, version: 'v1' },
      draft: { title, calendarId: 'faro', start: new Date(start).toISOString(), end: new Date(start + 1_800_000).toISOString(), allDay: false, timeZone: 'Europe/Madrid', location: '', notes: '', reminderMinutes: 15, repeat: 'none' },
    })
  event('apple:aud-1', 'Cita con el dentista', base)
  fireCalendarAlarms(app, base - 15 * 60_000 + 11 * 60_000)
  assert.equal(app.notifications.list().find((x) => /dentista/i.test(x.title))!.why, 'Es el aviso que pusiste en tu calendario.')
  setLanguage('en')
  event('apple:aud-2', 'Dentist', base + 3 * HOUR)
  fireCalendarAlarms(app, base + 3 * HOUR - 4 * 60_000 + 25_000)
  assert.equal(app.notifications.list().find((x) => /dentist$/i.test(x.title))!.why, 'It is the reminder you set on your calendar.')
})

test('a reminder made by an older build (its stored order says «por_que_ahora lo_pidio») rings without showing the code as its reason', async (t) => {
  const { app, agent } = setup(t)
  // The order as the base build stored it.
  const old = 'Recuérdale la pastilla.\n\n(Al ejecutarla: si es un recordatorio o un aviso que tu persona pidió, avísale con notify_user, nivel ahora, por_que_ahora lo_pidio. Si es una revisión, escríbele solo si algo cambió de verdad desde la última vez; si no, no envíes nada.)'
  const task = app.tasks.create({ agentId: agent.id, title: 'Tomar la pastilla', instructions: old, schedule: { type: 'daily', time: '23:30' }, createdBy: 'user', reminder: true })
  await app.runtime.runTask(app.tasks.get(task.id))
  const notice = app.notifications.list().find((x) => x.title === 'Tu pastilla')!
  assert.ok(notice, 'the reminder rang')
  assert.equal(notice.alert, true)
  assert.equal(notice.why, null)
  // The notices already kept with one of those codes do not show it either.
  for (const code of ['lo_pidio', 'seguridad', 'dinero', 'viaje_hoy', 'alguien_espera', 'plazo_antes_del_resumen']) {
    app.db.run('UPDATE notifications SET why = ? WHERE id = ?', code, notice.id)
    assert.equal(app.notifications.get(notice.id)!.why, null, code)
  }
  app.db.run('UPDATE notifications SET why = ? WHERE id = ?', 'Es la hora que me dijiste', notice.id)
  assert.equal(app.notifications.get(notice.id)!.why, 'Es la hora que me dijiste')
  assert.equal(A.reasonOf('lo_pidio'), null)
  assert.equal(A.reasonOf(' Lo_Pidio. '), null)
  assert.equal(A.reasonOf('seguridad'), null)
  assert.equal(A.reasonOf('Seguridad de la cuenta'), 'Seguridad de la cuenta', 'words that start like a code are words')
})

// ── A secret in the reason of a question ──────────────────────────────────────────────────────────────────────

test('a secret in ask_person’s por_que_ahora is refused, as notify_user refuses it; nothing is stored', async (t) => {
  const { app, pass } = setup(t)
  const ask = (reason: string) =>
    askPerson.run(question('el banco', { pregunta: '¿Retomo la tarea del banco donde se quedó?', por_que: 'Se quedó a medias.', por_que_ahora: reason, asunto: 'banco-retomar' }), pass())
  await assert.rejects(ask('La contraseña del banco es: Ladrillo-7731 y caduca hoy'), /contraseña|no la envío/i)
  await assert.rejects(ask(`Usa la clave ${'sk-' + 'a'.repeat(40)} para entrar`), /clave|no la envío/i)
  assert.equal(app.db.all("SELECT 1 FROM asks WHERE why_now LIKE '%Ladrillo%'").length, 0)
  assert.equal(app.notifications.list().length, 0)
  // An ordinary reason goes on as before.
  assert.match((await ask('Si espera, pierde el hilo de lo que hacía')).content, /enviada ya/)
  await assert.rejects(tool('notify_user').run({ title: 'Tu banco', body: 'Llegó un aviso.', nivel: 'ahora', por_que_ahora: 'La contraseña del banco es: Ladrillo-7731' }, pass()), /contraseña|no lo envío/i)
})

// ── What may wake her at night is judged in her language too ──────────────────────────────────────────────────

/** A night question as the agent writes it, in either language. */
const night = (over: Record<string, unknown>) => ({ nivel: 'ahora' as const, recomendada: 1, ...over })
const opts = (act: [string, string], skip: [string, string]) => [{ etiqueta: act[0], entonces: act[1] }, { etiqueta: skip[0], entonces: skip[1] }]

test('at night a fraud or account-takeover question wakes her in English as in Spanish: what the question says is what is judged', async (t) => {
  const { app, pass } = setup(t, 3)
  const wakes = async (args: Record<string, unknown>) => {
    const asked = await askPerson.run(night(args) as any, pass({ tainted: true }))
    return /enviada ya/.test(asked.content) ? true : asked.content
  }
  // The money the agent reads in a bank's alert: a sizable charge she does not recognize, with an option that acts now.
  assert.equal(await wakes({
    pregunta: 'A $389.00 charge at ALIEXPRESS at 02:41 on your card ending 4417. Do you recognize it?', por_que: 'Your bank flagged it as possible fraud.',
    opciones: opts(['Not mine', 'I will walk you through freezing the card in your bank app right now.'], ['It is mine', 'Nothing more to do.']),
    por_que_ahora: 'Every minute counts if it is fraud', urgente_de_noche: 'dinero_movido', asunto: 'aliexpress-charge',
  }), true, 'B2: the charge')
  assert.equal(await wakes({
    pregunta: 'Your card ending 5521 was charged £249.99 by a shop you have never used. Was this you?', por_que: 'The charge looks unauthorized.',
    opciones: opts(['Freeze my card', 'I will guide you to block the card in your bank app now.'], ['That was me', 'I do nothing else.']),
    por_que_ahora: 'The card can be blocked now', urgente_de_noche: 'dinero_movido', asunto: 'charge-5521',
  }), true, 'another charge, another wording')
  // Her account: someone inside it, a password changed, two-step verification removed.
  assert.equal(await wakes({
    pregunta: 'Someone signed in to your Google account from a new device in Lagos at 03:12. Was it you?', por_que: 'Google reports an account sign-in from an unknown device.',
    opciones: opts(['Secure my account', 'I will guide you through changing the password and turning on two-step verification now.'], ['It was me', 'Nothing more to do.']),
    por_que_ahora: 'An attacker may be inside', urgente_de_noche: 'cuenta_tomada', asunto: 'google-signin',
  }), true, 'B3: someone inside her account')
  assert.equal(await wakes({
    pregunta: 'Your Apple ID password was changed at 03:40. Was it you?', por_que: 'A password reset was completed from a browser you do not use.',
    opciones: opts(['It was not me', 'I will help you recover the account right now.'], ['It was me', 'I leave it as it is.']),
    por_que_ahora: 'Whoever changed it has the account', urgente_de_noche: 'contraseña_cambiada', asunto: 'apple-password',
  }), true, 'a password changed')
  assert.equal(await wakes({
    pregunta: 'Two-step verification was turned off on your Microsoft account at 03:05. Was it you?', por_que: 'The setting was disabled from a new location.',
    opciones: opts(['Turn it back on', 'I will guide you to turn it on again now.'], ['It was me', 'No further action.']),
    por_que_ahora: 'Without it, a password is enough to get in', urgente_de_noche: 'verificacion_quitada', asunto: 'microsoft-2fa',
  }), true, 'verification removed')
  // The same in Spanish (the 17 Nov finding stays closed).
  assert.equal(await wakes({
    pregunta: 'Cargo de 389,00 € en ALIEXPRESS a las 02:41 con tu tarjeta terminada en 4417. ¿Lo reconoces?', por_que: 'Tu banco lo marca como sospechoso.',
    opciones: opts(['No lo reconozco', 'Te guío ahora para bloquear la tarjeta en la app de tu banco.'], ['Es mío', 'No hago nada más.']),
    por_que_ahora: 'Cada minuto cuenta si es un fraude', urgente_de_noche: 'dinero_movido', asunto: 'cargo-aliexpress',
  }), true, 'the Spanish charge')
  assert.equal(app.notifications.list().filter((n) => n.alert && n.urgency === 'high').length, 6, 'each rang as an emergency')
})

test('at night, in English too, what can wait waits: advice, a small charge, a purchase she made, an option that leaves it for the morning', async (t) => {
  const { app, pass } = setup(t, 3)
  const waits = async (args: Record<string, unknown>) => (await askPerson.run(night(args) as any, pass({ tainted: true }))).content
  // The advice of a mail is not what happened.
  assert.match(await waits({
    pregunta: 'Google recommends that you change your password every 90 days. Do you want to do it?', por_que: 'A routine security tip.',
    opciones: opts(['Change it now', 'I will guide you through changing it.'], ['Not now', 'I do nothing.']),
    por_que_ahora: 'The mail says it is urgent', urgente_de_noche: 'contraseña_cambiada', asunto: 'consejo',
  }), /no la desperté/)
  // A small charge waits for her waking up.
  assert.match(await waits({
    pregunta: 'A $12.00 charge at EXAMPLE CAFE on your card ending 4417. Do you recognize it?', por_que: 'A small card purchase.',
    opciones: opts(['Freeze my card', 'I will block the card now.'], ['It is mine', 'Nothing more to do.']),
    por_que_ahora: 'It could be fraud', urgente_de_noche: 'dinero_movido', asunto: 'cafe',
  }), /no la desperté: un cargo de menos de 100/)
  // A purchase she made is no emergency.
  assert.match(await waits({
    pregunta: 'You paid $120.00 at Example Books with your card ending 4417. Do you want the receipt by mail?', por_que: 'Your purchase went through.',
    opciones: opts(['Send the receipt', 'I will send it to your mail now.'], ['No thanks', 'I do nothing.']),
    por_que_ahora: 'It is a lot of money', urgente_de_noche: 'dinero_movido', asunto: 'recibo',
  }), /no la desperté: no dice que ella no lo reconozca/)
  // When the recommended option leaves it for the morning, it can wait for the morning.
  assert.match(await waits({
    pregunta: 'A $389.00 charge at ALIEXPRESS on your card ending 4417. Do you recognize it?', por_que: 'Your bank flagged it.',
    opciones: opts(['Check it tomorrow morning', 'I will look at it again when you wake up.'], ['Freeze my card', 'I will block the card now.']),
    por_que_ahora: 'It could be fraud', urgente_de_noche: 'dinero_movido', asunto: 'manana',
  }), /no la desperté: la opción recomendada lo deja para cuando despierte/)
  assert.equal(app.notifications.list().filter((n) => n.alert).length, 0, 'none of them rang')
})

test('at night an option that says not to wait, or names when the charge happened, acts now, in Spanish as in English; one that waits for a time to come waits', async (t) => {
  /** Why the question waits, or null when it may wake her: its recommended option is `label`. */
  const judge = (lang: 'es' | 'en', label: string, then = lang === 'en' ? 'I will freeze the card right now.' : 'Te guío ahora para bloquear la tarjeta.') =>
    lang === 'en'
      ? A.nightJustified('dinero_movido', 'A $389.00 charge at ALIEXPRESS on your card at 02:41. Do you recognize it?', 'Your bank flagged it as possible fraud.', [{ label, then, recommended: true }, { label: 'It is mine', then: 'Nothing more to do.', recommended: false }])
      : A.nightJustified('dinero_movido', 'Cargo de 389,00 € en ALIEXPRESS a las 02:41 con tu tarjeta. ¿Lo reconoces?', 'Tu banco lo marca como sospechoso.', [{ label, then, recommended: true }, { label: 'Es mío', then: 'No hago nada más.', recommended: false }])
  // Waiting that the option itself denies, a few words before, is not waiting.
  for (const label of ["Don't wait: freeze card", 'Do not wait, freeze it', 'No need to wait: lock it', "Can't wait: block my card"]) assert.equal(judge('en', label), null, label)
  for (const label of ['No esperes: bloquear tarjeta', 'No esperar: bloquear tarjeta', 'No puede esperar: bloquéala', 'Sin esperar: bloquear']) assert.equal(judge('es', label), null, label)
  // The time the question gives is when the charge happened, not a time to wait for.
  assert.equal(judge('en', 'Freeze card at 2:41 charge'), null)
  assert.equal(judge('es', 'Bloquear (cargo a las 2:41)'), null)
  // What waits for the morning, or for a time to come, still waits, in both languages.
  const defers = /la opción recomendada lo deja para cuando despierte/
  for (const label of ['Wait until morning', 'Not now, wait', 'Check it at 8', 'Remind me at 9', 'Look at it tomorrow']) assert.match(judge('en', label, 'I will look at it again later.') ?? '', defers, label)
  for (const label of ['Esperar a mañana', 'No, espera', 'Lo reviso a las 8', 'Recordármelo a las 8', 'Míralo más tarde']) assert.match(judge('es', label, 'Lo miro contigo cuando despiertes.') ?? '', defers, label)
  // And through ask_person at three in the morning: it wakes her, as the emergency it is.
  const { app, pass } = setup(t, 3)
  const asked = await askPerson.run(night({
    pregunta: 'A $389.00 charge at ALIEXPRESS on your card at 02:41. Do you recognize it?', por_que: 'Your bank flagged it as possible fraud.',
    opciones: opts(["Don't wait: freeze card", 'I will freeze the card in your bank app right now.'], ['It is mine', 'Nothing more to do.']),
    por_que_ahora: 'Every minute counts if it is fraud', urgente_de_noche: 'dinero_movido', asunto: 'aliexpress-0241',
  }) as any, pass({ tainted: true }))
  assert.match(asked.content, /enviada ya/)
  assert.equal(app.notifications.list()[0]!.urgency, 'high')
})

/** At three in the morning, her quiet hours 23:00–07:00: why a charge question waits, or null when it may wake her. */
const atThree = () => {
  const at = new Date()
  at.setHours(3, 0, 0, 0)
  return { at, quiet: { start: '23:00', end: '07:00' } }
}
const judgeAt = (label: string, question: string, then: string) =>
  /[áéíóñ¿]/.test(question)
    ? A.nightJustified('dinero_movido', question, 'Tu banco lo marca como sospechoso.', [{ label, then, recommended: true }, { label: 'Es mío', then: 'No hago nada más.', recommended: false }], atThree())
    : A.nightJustified('dinero_movido', question, 'Your bank flagged it as possible fraud.', [{ label, then, recommended: true }, { label: 'It is mine', then: 'Nothing more to do.', recommended: false }], atThree())
const ES_Q = 'Cargo de 389,00 € en ALIEXPRESS con tu tarjeta. ¿Lo reconoces?'
const EN_Q = 'A $389.00 charge at ALIEXPRESS on your card. Do you recognize it?'
const DEFERS = /la opción recomendada lo deja para cuando despierte/

test('at night an option that plainly waits still waits, whatever joins its words: a dash, no comma, a denied hurry', () => {
  for (const label of ['No es urgente - espera', 'No hay prisa - espera', 'Sin prisa - espera a que abra el banco', 'No es urgente espera', 'No hace falta ahora espera', 'No - espera', 'No pasa nada, espera']) {
    assert.match(judgeAt(label, ES_Q, 'Lo miro contigo cuando despiertes.') ?? '', DEFERS, label)
  }
  for (const label of ['Not urgent - wait', 'No rush - wait for the bank to open', 'Never mind - wait', 'Not urgent wait', 'Not tonight wait until morning', "Don't panic wait for the bank to call", 'Not now - wait']) {
    assert.match(judgeAt(label, EN_Q, 'I will look at it with you when you wake up.') ?? '', DEFERS, label)
  }
})

test('at night a wait the option denies goes with what it would have waited for; a denial cut off by a mark leaves the rest as it is', () => {
  for (const label of ['No esperes a mañana: bloquéala', 'Sin esperar a mañana: bloquéala', 'No hay que esperar: bloquéala', 'No deberías esperar, bloquéala', 'Mejor no esperar: bloquear tarjeta']) {
    assert.equal(judgeAt(label, ES_Q, 'Te guío ahora para bloquearla.'), null, label)
  }
  for (const label of ["Don't wait until tomorrow: freeze it now", "Can't wait until morning: freeze now", "Freeze now, don't wait for the bank", 'Better not wait: freeze it', "Don't want to wait: lock it"]) {
    assert.equal(judgeAt(label, EN_Q, 'I will freeze the card right now.'), null, label)
  }
  // Putting it off denied in other words is the same: leaving it for later, postponing it.
  for (const label of ['No lo dejes para mañana: bloquéala ya', 'No dejarlo para luego: bloquear', 'No lo pospongas: bloquéala']) {
    assert.equal(judgeAt(label, ES_Q, 'Te guío ahora para bloquearla.'), null, label)
  }
  for (const label of ["Don't leave it for later: freeze card", "Don't put it off: freeze it", "Don't delay: freeze card"]) {
    assert.equal(judgeAt(label, EN_Q, 'I will freeze the card right now.'), null, label)
  }
  // What comes after the denied wait's phrase is read as before: a deferral there still defers.
  assert.match(judgeAt("Don't wait for me, check it tomorrow", EN_Q, 'I will look at it with you then.') ?? '', DEFERS)
  assert.match(judgeAt('No me esperes, lo miramos mañana', ES_Q, 'Lo miro contigo cuando despiertes.') ?? '', DEFERS)
  // «No dejes de…» is «do not fail to»: it denies nothing of the morning it names.
  assert.match(judgeAt('No dejes de mirarlo mañana', ES_Q, 'Lo miro contigo cuando despiertes.') ?? '', DEFERS)
})

test('at night an option that leaves it for her waking waits, whatever else it says; only «don’t wait: what is done now» wakes her', () => {
  // It names the morning, tomorrow, her waking up, or tells her to sleep: a denial of another sense does not undo that.
  for (const label of ['No esperes nada hasta mañana', 'No esperes respuesta hasta mañana', '¿Por qué no esperar a mañana?', 'Duerme, no hace falta esperar despierta', 'Tranquila, no hay que esperar despierta', 'No hace falta que esperes despierta', 'Consúltalo con la almohada', 'Vete a dormir, lo vemos al despertar', 'Mañana no hay prisa']) {
    assert.match(judgeAt(label, ES_Q, 'Lo miro contigo cuando despiertes.') ?? '', DEFERS, label)
  }
  for (const label of ['Why not wait until morning?', "Don't wait up", 'Sleep, no need to wait up', 'No need to stay up for it', 'Sleep on it', 'Go back to sleep', "Don't wait, I'll check it in the morning"]) {
    assert.match(judgeAt(label, EN_Q, 'I will look at it with you when you wake up.') ?? '', DEFERS, label)
  }
  // A mark after the denied wait and what is done now: that wakes her, also when the denied wait named the morning.
  for (const label of ['No esperes nada: bloquéala', 'No esperes a mañana, bloquéala', 'No tienes que esperar: bloquéala', 'No es necesario esperar: bloquéala', 'No necesitas esperar, bloquéala ya', 'No quiero esperar: bloquéala', 'No esperes – bloquéala']) {
    assert.equal(judgeAt(label, ES_Q, 'Te guío ahora para bloquearla.'), null, label)
  }
  for (const label of ["Don't wait up: freeze the card", "You don't have to wait: freeze it", "Don't wait until morning, freeze it", 'Better not wait: freeze it now']) {
    assert.equal(judgeAt(label, EN_Q, 'I will freeze the card right now.'), null, label)
  }
  // An option that acts now and then sends her back to sleep wakes her: the act is now (round 3 had silenced these).
  for (const label of ['Bloquéala y vuelve a dormir', 'Duerme: yo la bloqueo ahora', 'Bloquéala ya y duérmete']) {
    assert.equal(judgeAt(label, ES_Q, 'Te guío ahora para bloquearla.'), null, label)
  }
  for (const label of ['Freeze it and go back to sleep', 'Go back to sleep: I freeze it now', 'Freeze the card, then get some sleep']) {
    assert.equal(judgeAt(label, EN_Q, 'I will freeze the card right now.'), null, label)
  }
  // Sleep and nothing done, or nothing but soothing words, still waits.
  for (const label of ['No hagas nada y duerme', 'Tranquila, vuelve a dormir', 'Vete a dormir']) {
    assert.match(judgeAt(label, ES_Q, 'Lo miro contigo cuando despiertes.') ?? '', DEFERS, label)
  }
  for (const label of ['Do nothing and go to sleep', 'Relax and get some sleep']) {
    assert.match(judgeAt(label, EN_Q, 'I will look at it with you when you wake up.') ?? '', DEFERS, label)
  }
  // Staying up is sleep only when it is denied: asking her to stay awake asks for now.
  assert.equal(judgeAt('Stay awake: freeze the card now', EN_Q, 'I will freeze the card right now.'), null)
  assert.equal(judgeAt('Stay up and freeze it now', EN_Q, 'I will freeze the card right now.'), null)
  assert.match(judgeAt('No te quedes despierta', ES_Q, 'Lo miro contigo cuando despiertes.') ?? '', DEFERS)
  // What is said around such a wait is read too: the morning named before it still defers.
  assert.match(judgeAt('Lo reviso al despertar; no esperes: duerme', ES_Q, 'Lo miro contigo cuando despiertes.') ?? '', DEFERS)
  assert.match(judgeAt("Tomorrow is fine, don't wait: sleep", EN_Q, 'I will look at it with you when you wake up.') ?? '', DEFERS)
})

test('at night a clock time gone tonight tells when something happened; a time to come puts it off, morning or afternoon as written', () => {
  // Gone tonight (since 23:00, before three): the time of the charge, in the option only, with or without its «am».
  for (const label of ['Freeze card (charged at 2:41)', 'Freeze card (charged at 02:41 am)', 'Freeze card at 2:41 charge', 'Freeze card (charged at 11:50 pm)']) {
    assert.equal(judgeAt(label, EN_Q, 'I will freeze the card right now.'), null, label)
  }
  for (const label of ['Bloquear (cargo a las 2:41)', 'Bloquear: cargo de las 23:50', 'Bloquear (cargo a las 2 de la madrugada)', 'Bloquear (cargo 02h41)']) {
    assert.equal(judgeAt(label, ES_Q, 'Te guío ahora para bloquearla.'), null, label)
  }
  // A time with no «a las» or «at» before it tells, and puts nothing off, as before.
  assert.equal(judgeAt('Bloquear antes de las 08:00', ES_Q, 'Te guío ahora para bloquearla.'), null)
  // To come: her morning, her afternoon, written as each language writes it; an amount in the question is no hour.
  for (const [label, question] of [
    ['Check it at 8am', EN_Q],
    ['Check it at 8 a.m.', EN_Q],
    ['Look at it at 8', EN_Q],
    ['Check it at 7', EN_Q],
    ['Check it at 2pm', 'A $389.00 charge at ALIEXPRESS on your card at 02:41. Do you recognize it?'],
    ['Check it at 2 in the afternoon', 'A $389.00 charge at ALIEXPRESS on your card at 02:41. Do you recognize it?'],
    ['Check it at 8', 'A $389.00 charge at ALIEXPRESS on your card plus a $8.20 fee. Do you recognize it?'],
  ]) {
    assert.match(judgeAt(label!, question!, 'Nothing until then.') ?? '', DEFERS, label)
  }
  for (const [label, question] of [
    ['Lo reviso a las 8h', ES_Q],
    ['Lo reviso a las 8:30', ES_Q],
    ['Lo reviso a las 8.30', ES_Q],
    ['Lo miramos a las 2 de la tarde', 'Cargo de 389,00 € en ALIEXPRESS a las 02:41 con tu tarjeta. ¿Lo reconoces?'],
    ['Lo reviso a las 8', 'Cargo de 389,00 € en ALIEXPRESS con tu tarjeta (saldo 8.50 €). ¿Lo reconoces?'],
    ['Lo vemos a las 10 de la noche', ES_Q],
  ]) {
    assert.match(judgeAt(label!, question!, 'Nada hasta entonces.') ?? '', DEFERS, label)
  }
  // Without a clock of its own the judge reads the whole night as gone: 2:41 happened, 8:00 is to come.
  assert.equal(A.nightJustified('dinero_movido', EN_Q, 'Your bank flagged it as possible fraud.', [{ label: 'Freeze card (charged at 2:41)', then: 'I will freeze it now.', recommended: true }, { label: 'It is mine', then: 'Nothing more.', recommended: false }]), null)
  assert.match(A.nightJustified('dinero_movido', EN_Q, 'Your bank flagged it as possible fraud.', [{ label: 'Check it at 8am', then: 'Nothing until then.', recommended: true }, { label: 'Freeze card', then: 'I will freeze it now.', recommended: false }]) ?? '', DEFERS)
})

test('through ask_person at three in the morning: a plain wait is kept for her waking, a charge time named in an option wakes her', async (t) => {
  const { app, pass } = setup(t, 3)
  const asked = await askPerson.run(night({
    pregunta: 'Cargo de 389,00 € en ALIEXPRESS con tu tarjeta. ¿Lo reconoces?', por_que: 'Tu banco lo marca como sospechoso.',
    opciones: opts(['No es urgente - espera', 'Lo miro contigo cuando despiertes.'], ['Bloquear la tarjeta', 'Te guío ahora para bloquearla.']),
    por_que_ahora: 'Puede ser fraude', urgente_de_noche: 'dinero_movido', asunto: 'cargo-aliexpress',
  }) as any, pass({ tainted: true }))
  assert.match(asked.content, /guardada para su despertar.*no la desperté: la opción recomendada lo deja para cuando despierte/)
  assert.equal(app.notifications.list().filter((n) => n.alert).length, 0)
  const woke = await askPerson.run(night({
    pregunta: 'A $389.00 charge at ALIEXPRESS on your card. Do you recognize it?', por_que: 'Your bank flagged it as possible fraud.',
    opciones: opts(['Freeze card (charged at 2:41)', 'I will freeze the card in your bank app right now.'], ['It is mine', 'Nothing more to do.']),
    por_que_ahora: 'Every minute counts if it is fraud', urgente_de_noche: 'dinero_movido', asunto: 'aliexpress-241',
  }) as any, pass({ tainted: true }))
  assert.match(woke.content, /enviada ya/)
  assert.deepEqual(app.notifications.list().filter((n) => n.alert).map((n) => n.urgency), ['high'])
})

test('through ask_person at three in the morning: an option that leaves it for her waking does not wake her, in either language', async (t) => {
  const { app, pass } = setup(t, 3)
  for (const [n, [label, then, pregunta, other]] of ([
    ['No esperes nada hasta mañana', 'Lo miro contigo cuando despiertes.', 'Cargo de 389,00 € en ALIEXPRESS con tu tarjeta. ¿Lo reconoces?', ['Bloquear la tarjeta', 'Te guío ahora para bloquearla.']],
    ['¿Por qué no esperar a mañana?', 'Lo miro contigo cuando despiertes.', 'Cargo de 389,00 € en ALIEXPRESS con tu tarjeta. ¿Lo reconoces?', ['Bloquear la tarjeta', 'Te guío ahora para bloquearla.']],
    ['Duerme, no hace falta esperar despierta', 'Lo miro contigo cuando despiertes.', 'Cargo de 389,00 € en ALIEXPRESS con tu tarjeta. ¿Lo reconoces?', ['Bloquear la tarjeta', 'Te guío ahora para bloquearla.']],
    ['Why not wait until morning?', 'I look at it with you when you are up.', 'A $389.00 charge at ALIEXPRESS on your card. Do you recognize it?', ['Freeze the card', 'I guide you now to freeze it.']],
    ["Don't wait up", 'I look at it with you when you are up.', 'A $389.00 charge at ALIEXPRESS on your card. Do you recognize it?', ['Freeze the card', 'I guide you now to freeze it.']],
  ] as const).entries()) {
    const asked = await askPerson.run(night({
      pregunta, por_que: /¿/.test(pregunta) ? 'Tu banco lo marca como sospechoso.' : 'Your bank flagged it as possible fraud.',
      opciones: opts([label, then], [other[0], other[1]]), por_que_ahora: 'Puede ser fraude', urgente_de_noche: 'dinero_movido', asunto: `cargo-${n}`,
    }) as any, pass({ tainted: true }))
    assert.match(asked.content, /guardada para su despertar.*no la desperté: la opción recomendada lo deja para cuando despierte/, label)
  }
  assert.equal(app.notifications.list().filter((n) => n.alert).length, 0)
})

// ── A text of any length is read in linear time ───────────────────────────────────────────────────────────────

const MS = 500
// Processor time of the thread: the machine may be busy with other work, and what is bounded is this work.
const timed = <T>(fn: () => T): { ms: number; out: T } => {
  const t0 = cpuNow()
  const out = fn()
  return { ms: cpuNow() - t0, out }
}
const shapes: Record<string, string> = {
  digitsDots: '1.2.3.4.5.6.'.repeat(8_400),
  lettersDots: 'a.b.c.d.e.f.'.repeat(8_400),
  dashes: 'ab-cd-ef-'.repeat(11_200),
  oneWord: 'a'.repeat(100_000),
  digits: '9'.repeat(100_000),
}

test('what a notice says is read in linear time: a body of 100,000 characters does not hold the server', async (t) => {
  const { app, pass } = setup(t)
  for (const [name, body] of Object.entries(shapes)) {
    for (const tainted of [false, true]) {
      const t0 = cpuNow()
      await tool('notify_user').run({ title: 'Registro', body, nivel: 'resumen', asunto: `${name}-${tainted}` }, pass({ tainted }))
      const ms = cpuNow() - t0
      assert.ok(ms < MS, `notify_user with a 100k «${name}» body (${tainted ? 'a turn that read outside content' : 'a clean turn'}) took ${ms.toFixed(0)} ms`)
    }
  }
  assert.ok(app.notifications.list().length > 0)
})

test('the readers of a text (weight, amounts, the night evidence, the lock-screen text) are linear on every shape', () => {
  for (const [name, text] of Object.entries(shapes)) {
    const weight = timed(() => A.weightOf(text))
    const amounts = timed(() => A.amountsIn(text))
    const justified = timed(() => A.nightJustified('dinero_movido', text.slice(0, 200), text.slice(0, 300), [{ label: 'Bloquear', then: text.slice(0, 1000), recommended: true }, { label: 'Es mío', then: 'No hago nada.', recommended: false }]))
    for (const [what, run] of [['weightOf', weight], ['amountsIn', amounts], ['nightJustified', justified]] as const) assert.ok(run.ms < MS, `${what} on a 100k «${name}» text took ${run.ms.toFixed(0)} ms`)
    for (const sites of [true, false]) {
      const lock = timed(() => lockScreenText(text, 140, { sites }))
      assert.ok(lock.ms < MS, `lockScreenText(sites: ${sites}) on a 100k «${name}» text took ${lock.ms.toFixed(0)} ms`)
      assert.ok(lock.out.length <= 140)
    }
  }
})

test('the night judge reads a raw text of 100,000 characters in each part (question, why, label, what then) in linear time', () => {
  const raw: Record<string, string> = {
    ...shapes,
    denials: "no don't sin nunca ".repeat(5_300),
    denied: 'no puede espera '.repeat(6_300),
    hours: 'at 1 a las 2 '.repeat(7_700),
    clock: '1:11:'.repeat(20_000),
    charge: 'cargo de 389,00 € a las 02:41 '.repeat(3_300),
    deniedPhrase: "don't wait " + 'x '.repeat(50_000),
    deniedMarks: "don't wait: no lo dejes para - ".repeat(3_200),
    clocks: 'a las 8 de la tarde at 9 p.m. 02h41 '.repeat(2_800),
    // A denied wait and then what is done now, over and over, or a mark followed by a long run without a word.
    deniedThenActs: 'no esperes: bloquea, '.repeat(4_800),
    deniedThenMarks: 'no esperes' + ' .;'.repeat(33_000) + 'x',
    wakingDenied: "don't wait up until morning, ".repeat(3_400),
  }
  for (const [name, text] of Object.entries(raw)) {
    const t0 = cpuNow()
    try {
      A.nightJustified('dinero_movido', text, text, [{ label: text, then: text, recommended: true }, { label: 'Es mío', then: 'No hago nada.', recommended: false }])
    } catch {
      // One subject per question: refusing is an answer too, and it is the time to reach it that is measured.
    }
    const ms = cpuNow() - t0
    assert.ok(ms < MS, `nightJustified on a raw 100k «${name}» took ${ms.toFixed(0)} ms of processor`)
  }
})
