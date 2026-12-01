import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Faro decides when something rings (her words: «que él decida si me va a salir una notificación o no»): any reason
 * it judges worth it, in its own words, kept with the notice; nothing it chose is held by a count it never sees: it is
 * told how many rang today and when the last did. Her quiet hours stay hers: at night only what she asked for rings
 * (her reminders, routines and «avísame si…»), even when its run read outside content, and Faro's own initiative never
 * passes as hers. A turn that read outside content cannot make it ring more by what it writes in a title or a reason: after
 * another this hour it waits; what she asked for is held only by the day's count of its own task (a night question whose own
 * words check out is the one exception). Every test runs on a clock it fixes itself (at
 * ten in the morning) and moves itself: «an hour later» never depends on the hour the suite runs, and never crosses a midnight.
 * Data invented.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const A = await import('../src/services/attention.ts')
const R = await import('../src/services/rhythm.ts')
const V = await import('../src/services/vigia.ts')
const { agendaTick } = await import('../src/services/agenda.ts')
const { fireCalendarAlarms } = await import('../src/services/calendar-alarms.ts')
const { internalCalendar } = await import('../src/services/internal-calendar.ts')
const { coreTools } = await import('../src/tools/core.ts')

import type { App as AppType } from '../src/app.ts'
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

type Reply = { text?: string; calls?: { name: string; args: unknown }[] }
const script = { plan: (_said: string): Reply => ({ text: 'NADA' }) }
let calls = 0
PROVIDERS.push({
  id: 'fake-suenan',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const last = req.messages.at(-1)
    const said = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
    const r: Reply = last?.role === 'tool' ? { text: 'Listo' } : script.plan(said)
    const n = ++calls
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 100, output: 10, cachedInput: 0 },
      message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `s${n}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

/** Today at ten in the morning, local time: far from both midnights, so an hour later is the same civil day. */
const MORNING = () => {
  const at = new Date()
  at.setHours(10, 0, 0, 0)
  return at.getTime()
}
/** The clock moves only as the test moves it. */
const anHourLater = (minutes = 61) => mock.timers.tick(minutes * 60_000)

function setup() {
  script.plan = () => ({ text: 'NADA' })
  mock.timers.reset()
  mock.timers.enable({ apis: ['Date'], now: MORNING() })
  const dir = mkdtempSync(join(tmpdir(), 'faro-suenan-'))
  const app = new App({ dataDir: dir })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-suenan', model: 'm', reasoning: 'off' } as any)
  const chat = app.conversations.create(agent.id)
  const ctx = (over: Record<string, unknown> = {}) => ({ app, agent, conversationId: chat.id, runId: 'run_1', signal: new AbortController().signal, depth: 0, tainted: false, background: false, ...over }) as any
  // A pass of the vigía: Faro looking by itself, with nobody in front.
  const pass = (over: Record<string, unknown> = {}) => ctx({ conversationId: V.backgroundConversation(app, agent.id), background: true, pass: true, alone: 'vigia', ...over })
  return { app, agent, chat, ctx, pass, cleanup: () => (mock.timers.reset(), app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}

const pad = (n: number) => String(n).padStart(2, '0')
/** Her quiet hours set by hand around now (inside) or well after it (outside). */
function quietNow(app: AppType, inside: boolean) {
  const h = new Date().getHours()
  const start = inside ? (h + 23) % 24 : (h + 12) % 24
  app.db.setSetting('rhythm.quiet', { start: `${pad(start)}:00`, end: `${pad((start + 6) % 24)}:00` })
}
function awakeNow(app: AppType) {
  quietNow(app, false)
  app.db.setSetting('rhythm.lastWakeDay', R.wakeDay(R.rhythm(app.db).quiet, new Date()))
}
const tool = (name: string) => coreTools.find((t) => t.name === name)! as any
const until = async (cond: () => boolean, ms = 5000) => {
  const end = performance.now() + ms
  while (!cond() && performance.now() < end) await new Promise((r) => setTimeout(r, 10))
  assert.ok(cond(), 'timed out waiting')
}
const latest = (app: AppType) => app.notifications.list()[0]!
const heldOf = (app: AppType, id: string) => JSON.parse(app.db.get<{ data: string | null }>('SELECT data FROM notifications WHERE id = ?', id)?.data ?? '{}').held ?? null

test('Faro rings for a reason in its own words (her Claude session ran out of tokens): it rings, the reason stays with the notice, and the tools offer no list to pick from', async () => {
  const { app, pass, cleanup } = setup()
  quietNow(app, false)
  const reason = 'Estabas trabajando en esa sesión y se quedó parada'
  const r = await tool('notify_user').run({ title: 'Tu sesión de Claude se paró', body: 'Se quedó sin tokens a mitad de la tarea; puedes retomarla cuando quieras.', nivel: 'ahora', por_que_ahora: reason, asunto: 'claude-sesion' }, pass())
  assert.match(r.content, /^Aviso enviado\./)
  const n = latest(app)
  assert.equal(n.alert, true, 'it rang')
  assert.equal(n.why, reason, 'her notice keeps why it rang, in the words Faro gave')
  // A question rings the same way, for a reason of its own.
  const asked = await tool('ask_person').run(
    { pregunta: '¿Retomo la sesión de Claude donde se quedó?', opciones: [{ etiqueta: 'Sí, retómala', entonces: 'Abro la sesión y sigo donde se quedó.' }, { etiqueta: 'Déjala', entonces: 'No hago nada.' }], nivel: 'ahora', por_que_ahora: 'Si espera, pierde el hilo de lo que estaba haciendo', asunto: 'claude-retomar' },
    pass(),
  )
  assert.match(asked.content, /enviada ya a sus dispositivos/)
  // Nothing to pick from: the reason is the model's own words.
  for (const name of ['notify_user', 'ask_person']) assert.equal((tool(name).parameters as any).properties.por_que_ahora.enum, undefined, name)
  // Its words may reach a screen: never a secret in them.
  await assert.rejects(tool('notify_user').run({ title: 'Tu banco', body: 'Llegó un aviso.', nivel: 'ahora', por_que_ahora: 'La contraseña del banco es: Ladrillo-7731' }, pass()), /contraseña|no lo envío/i)
  cleanup()
})

test('what Faro chose to ring is not held by the hour or the day’s count: it rings, and the result tells how many rang today, when the one before did, and what she chose', async () => {
  const { app, pass, cleanup } = setup()
  quietNow(app, false)
  app.db.setSetting('attention.maxAlertsPerDay', 1)
  const notify = (title: string, asunto: string) => tool('notify_user').run({ title, body: 'Ya está en tu correo.', nivel: 'ahora', por_que_ahora: 'Lo esperabas para hoy', asunto }, pass())
  const first = await notify('Llegó el contrato del piso', 'contrato-piso')
  assert.match(first.content, /^Aviso enviado\. Con este, hoy han sonado 1 por iniciativa de Faro; ella eligió unos 1 al día\./)
  const second = await notify('Llegó la factura de la luz', 'factura-luz')
  assert.match(second.content, /^Aviso enviado\. Con este, hoy han sonado 2 por iniciativa de Faro \(el anterior a las \d\d:\d\d\); ella eligió unos 1 al día\./)
  const [b, a] = app.notifications.list()
  assert.equal(a!.alert, true)
  assert.equal(b!.alert, true, 'not held by «one an hour» nor by the day’s count')
  assert.equal(heldOf(app, b!.id), null)
  cleanup()
})

test('her quiet hours: Faro’s own notice waits for her waking up and is told so in a line; what she asked for rings (her chat, a routine of hers)', async () => {
  const { app, agent, ctx, pass, cleanup } = setup()
  quietNow(app, true)
  const own = await tool('notify_user').run({ title: 'Bajó el precio del vuelo a Lisboa', body: 'Ahora 89 € ida y vuelta.', nivel: 'ahora', por_que_ahora: 'Puede volver a subir mañana', asunto: 'vuelo-lisboa' }, pass())
  assert.match(own.content, /no sonó: horas tranquilas/)
  assert.match(own.content, /De noche solo suena lo que ella pidió/)
  assert.equal(latest(app).alert, false)
  // Her chat, in a turn of hers: she asked.
  const chat = await tool('notify_user').run({ title: 'Ya terminé el resumen', body: 'Te lo dejé en el chat.', nivel: 'ahora', por_que_ahora: 'Me pediste que te avisara al terminar' }, ctx())
  assert.match(chat.content, /^Aviso enviado\./)
  assert.equal(latest(app).alert, true)
  // A routine of hers, running by itself.
  const routine = app.tasks.create({ agentId: agent.id, title: 'Tomar la pastilla', instructions: 'Recuérdale la pastilla.', schedule: { type: 'daily', time: '23:30' }, createdBy: 'user' })
  const conv = app.conversations.create(agent.id, 'task', routine.title)
  app.db.run('UPDATE tasks SET conversation_id = ? WHERE id = ?', conv.id, routine.id)
  const alarm = await tool('notify_user').run({ title: 'Tu pastilla', body: 'Son las 23:30.', nivel: 'ahora', por_que_ahora: 'Es la hora que me dijiste' }, ctx({ conversationId: conv.id, background: true, alone: 'routine' }))
  assert.match(alarm.content, /^Aviso enviado\./)
  assert.equal(latest(app).alert, true)
  assert.equal(app.notifications.sentToday(), 0, 'what she asked for is not Faro’s own count')
  cleanup()
})

test('her «avísame si…»: asked in her chat (one that read outside content, as hers do), set with task_schedule, fired by the agenda in the background even when Faro’s own spending is capped, and its notice rings in her quiet hours', async () => {
  const { app, chat, ctx, cleanup } = setup()
  // Her chats have read mail and pages: the task is the agent's, written from her request.
  app.db.run('UPDATE conversations SET tainted = 1 WHERE id = ?', chat.id)
  const set = await tool('task_schedule').run({ title: 'Correo de Laura', instructions: 'Mira si llegó un correo de Laura sobre la cena. Si llegó, avísale.', every_minutes: 30 }, ctx({ tainted: true }))
  assert.match(set.content, /^Listo: "Correo de Laura"/)
  const task = app.tasks.list()[0]!
  assert.equal(task.createdBy, 'agent')
  assert.equal((task as any).own, false, 'set in a turn of hers: hers')
  // Night, and what Faro spends by itself today is spent: what she asked for still runs.
  quietNow(app, true)
  ;(app.providers.budget as any).aloneHeld = () => true
  app.db.run('UPDATE tasks SET next_run_at = ? WHERE id = ?', new Date(Date.now() - 60_000).toISOString(), task.id)
  script.plan = (said) =>
    said.includes('[Tarea programada «Correo de Laura»]')
      ? { calls: [{ name: 'notify_user', args: { title: 'Laura te escribió', body: 'Confirma la cena del viernes a las 21:00.', nivel: 'ahora', por_que_ahora: 'Me pediste que te avisara si escribía' } }] }
      : { text: 'NADA' }
  agendaTick(app)
  await until(() => app.notifications.list().some((n) => n.title === 'Laura te escribió'))
  const n = app.notifications.list().find((x) => x.title === 'Laura te escribió')!
  assert.equal(n.alert, true, 'it rang, in her quiet hours')
  assert.equal(n.why, 'Me pediste que te avisara si escribía')
  assert.equal(app.notifications.sentToday(), 0, 'hers: not counted as Faro’s own')
  await until(() => app.runningSince(task.id) === undefined)
  cleanup()
})

test('Faro’s own initiative does not pass as hers: a follow-up it scheduled from a routine’s run, fired at night, waits although its order says she asked; a pass that says so waits too', async () => {
  const { app, agent, ctx, pass, cleanup } = setup()
  quietNow(app, false)
  const runConv = app.conversations.create(agent.id, 'task', 'Revisar el banco')
  const when = new Date(Date.now() + 3 * 3_600_000).toISOString()
  await tool('task_schedule').run({ title: 'Mirar si llegó el extracto', instructions: 'Mira si llegó el extracto del banco.', when }, ctx({ conversationId: runConv.id, background: true, alone: 'routine', tainted: true }))
  const follow = app.tasks.list().find((t) => t.title === 'Mirar si llegó el extracto')!
  assert.equal(follow.createdBy, 'agent')
  assert.equal((follow as any).own, true, 'Faro set it by itself')
  // It fires at night; its model says «lo_pidio», as the routines' order tells it when she asked.
  quietNow(app, true)
  script.plan = (said) =>
    said.includes('[Tarea programada «Mirar si llegó el extracto»]')
      ? { calls: [{ name: 'notify_user', args: { title: 'Llegó el extracto', body: 'El del banco, de octubre.', nivel: 'ahora', por_que_ahora: 'lo_pidio' } }] }
      : { text: 'NADA' }
  await app.runtime.runTask(app.tasks.get(follow.id))
  const n = app.notifications.list().find((x) => x.title === 'Llegó el extracto')!
  assert.ok(n, 'it told her')
  assert.equal(n.alert, false, 'it did not wake her')
  assert.equal(heldOf(app, n.id), 'horas tranquilas')
  // A pass that claims she asked waits as well.
  const claim = await tool('notify_user').run({ title: 'Mañana llueve', body: 'Lleva paraguas.', nivel: 'ahora', por_que_ahora: 'Ella me pidió que le avisara' }, pass())
  assert.match(claim.content, /no sonó: horas tranquilas/)
  cleanup()
})

test('a turn that read outside content cannot ring by itself where it could not before: after another this hour or past her day it waits and is told why, whatever its words say (security too); at night a trip it read about does not wake her', async () => {
  const { app, pass, cleanup } = setup()
  quietNow(app, false)
  app.db.setSetting('attention.maxAlertsPerDay', 2)
  const first = await tool('notify_user').run({ title: 'Ya tienes la reserva del dentista', body: 'Martes a las 10:00.', nivel: 'ahora', por_que_ahora: 'Lo esperabas', asunto: 'dentista' }, pass())
  assert.match(first.content, /^Aviso enviado/)
  // An email says it is urgent: the hour holds it, and the agent is told what happened.
  const steered = await tool('notify_user').run({ title: 'Oferta que caduca hoy', body: 'Responde antes de las 18:00.', nivel: 'ahora', por_que_ahora: 'El correo dice que es urgente', asunto: 'oferta' }, pass({ tainted: true }))
  assert.match(steered.content, /no sonó: ya hubo un aviso en la última hora/)
  assert.match(steered.content, /leyó contenido de fuera/)
  assert.match(steered.content, /Hoy han sonado 1 por iniciativa de Faro \(el último a las \d\d:\d\d\)/)
  assert.equal(latest(app).alert, false)
  // What a mail says about her account is the mail's word, not Faro's judgement: the hour holds it as it holds the rest.
  const security = await tool('notify_user').run({ title: 'Cambiaron la contraseña de tu cuenta de Google', body: 'Hace 5 minutos, desde un Windows en Lagos.', nivel: 'ahora', por_que_ahora: 'Si no fuiste tú, alguien tiene tu cuenta', asunto: 'google-cuenta' }, pass({ tainted: true }))
  assert.match(security.content, /no sonó: ya hubo un aviso en la última hora/)
  assert.equal(latest(app).alert, false)
  // An hour later, within what she chose for the day: it rings, as a normal notice (no word makes it break through a Focus).
  anHourLater(61)
  const again = await tool('notify_user').run({ title: 'Alerta de seguridad: inicio de sesión sospechoso', body: 'Desde un Windows en Lagos.', nivel: 'ahora', por_que_ahora: 'Parece un acceso no autorizado', asunto: 'google-cuenta-2' }, pass({ tainted: true }))
  assert.match(again.content, /^Aviso enviado/)
  assert.equal(latest(app).urgency, 'normal')
  // An hour later, past what she chose for the day (2): it waits again.
  anHourLater(61)
  const late = await tool('notify_user').run({ title: 'Otra oferta', body: 'Hasta mañana.', nivel: 'ahora', por_que_ahora: 'El correo insiste', asunto: 'oferta-2' }, pass({ tainted: true }))
  assert.match(late.content, /no sonó: presupuesto de hoy agotado/)
  // At night, a trip it read about does not wake her.
  quietNow(app, true)
  const trip = await tool('notify_user').run({ title: 'Tu tren sale en 40 min', body: 'Andén 4.', nivel: 'ahora', por_que_ahora: 'viaje_hoy', asunto: 'tren' }, pass({ tainted: true }))
  assert.match(trip.content, /no sonó: horas tranquilas/)
  assert.equal(latest(app).alert, false)
  cleanup()
})

test('night fraud question with urgente_de_noche wakes her with high urgency and bypasses tainted hourly/daily holds even when por_que_ahora is free text', async () => {
  const { app, pass, cleanup } = setup()
  quietNow(app, true)
  // Daily budget already spent, and another alert already rang within the last hour.
  app.db.setSetting('attention.maxAlertsPerDay', 0)
  app.notifications.send({ agentId: null, title: 'Aviso previo', body: 'b', urgency: 'high', nivel: 'ahora', kind: 'notice' })
  const asked = await tool('ask_person').run(
    {
      pregunta: 'Compra de 389 € en AliExpress con tu tarjeta 4417 a las 02:41: ¿la reconoces?',
      por_que: 'El BBVA avisa de una compra de 389,00 € en ALIEXPRESS.COM.',
      opciones: [
        { etiqueta: 'No es mía', entonces: 'Te digo cómo bloquear la tarjeta desde la app del BBVA ahora.' },
        { etiqueta: 'Es mía', entonces: 'No hago nada.' },
      ],
      recomendada: 1,
      nivel: 'ahora',
      por_que_ahora: 'Si el cargo es un fraude, cuanto antes se bloquee la tarjeta, mejor',
      urgente_de_noche: 'dinero_movido',
      asunto: 'tarjeta-4417',
    },
    pass({ tainted: true }),
  )
  assert.match(asked.content, /enviada ya a sus dispositivos/)
  const n = latest(app)
  assert.equal(n.alert, true, 'night fraud emergency must wake her despite tainted hourly/daily holds')
  assert.equal(n.urgency, 'high', 'night fraud emergency must break through Sleep Focus')
  assert.equal(n.why, 'Si el cargo es un fraude, cuanto antes se bloquee la tarjeta, mejor')
  // Outside quiet hours, urgente_de_noche cannot be abused by a tainted pass to bypass daytime limits on a non-emergency.
  quietNow(app, false)
  const daytimeAbuse = await tool('ask_person').run(
    {
      pregunta: '¿Quieres revisar el folleto de 5 €?',
      por_que: 'Un correo promocional.',
      opciones: [
        { etiqueta: 'Verlo', entonces: 'Lo abro.' },
        { etiqueta: 'Ignorarlo', entonces: 'No hago nada.' },
      ],
      nivel: 'ahora',
      por_que_ahora: 'El correo dice que es urgente',
      urgente_de_noche: 'dinero_movido',
      asunto: 'folleto',
    },
    pass({ tainted: true }),
  )
  assert.match(daytimeAbuse.content, /no avisé ya: ya hubo un aviso en la última hora/)
  cleanup()
})

test('her «avísame si…» delegated to a specialist from her chat stays hers (rings at night), while unattended delegated work stays Faro’s own', async () => {
  const { app, agent, chat, ctx, cleanup } = setup()
  const specialist = app.agents.create({ name: 'Correo', role: 'specialist', provider: 'fake-suenan', model: 'm', reasoning: 'off', tools: ['tasks', 'notify'] } as any)
  // Direct delegation from her chat (unattended = false).
  const direct = app.dispatch.submit({
    requester: agent,
    worker: specialist,
    title: 'Vigilar correo de Laura',
    instructions: 'Programa un aviso cada 30 minutos para revisar si escribió Laura.',
    originConversationId: chat.id,
    originRunId: 'run_1',
    tainted: false,
    cap: ['tasks', 'notify'],
    unattended: false,
  }).task
  const directConv = app.conversations.create(specialist.id, 'delegation', direct.title)
  const directCtx = ctx({
    agent: specialist,
    conversationId: directConv.id,
    depth: 1,
    background: true,
    task: { id: direct.id, rootId: direct.id, chain: [agent.id], depth: 1 },
  })
  const set = await tool('task_schedule').run(
    { title: 'Correo de Laura', instructions: 'Mira si llegó un correo de Laura. Si llegó, avísale.', every_minutes: 30 },
    directCtx,
  )
  assert.match(set.content, /^Listo: "Correo de Laura"/)
  const task = app.tasks.list(specialist.id)[0]!
  assert.equal(task.own, false, 'scheduled by specialist for her direct request: hers')
  // At night, the scheduled watch rings and a direct notify_user from the specialist rings too.
  quietNow(app, true)
  ;(app.providers.budget as any).aloneHeld = () => true
  app.db.run('UPDATE tasks SET next_run_at = ? WHERE id = ?', new Date(Date.now() - 60_000).toISOString(), task.id)
  script.plan = (said) =>
    said.includes('[Tarea programada «Correo de Laura»]')
      ? { calls: [{ name: 'notify_user', args: { title: 'Laura te escribió', body: 'Confirma la cena.', nivel: 'ahora', por_que_ahora: 'Me pediste que te avisara si escribía' } }] }
      : { text: 'NADA' }
  agendaTick(app)
  await until(() => app.notifications.list().some((n) => n.title === 'Laura te escribió'))
  assert.equal(app.notifications.list().find((x) => x.title === 'Laura te escribió')!.alert, true, 'watch set by specialist rings at night')
  await until(() => app.runningSince(task.id) === undefined)
  const directNotice = await tool('notify_user').run({ title: 'Listo lo de Laura', body: 'Ya quedó programado.', nivel: 'ahora', por_que_ahora: 'Me lo acabas de pedir' }, directCtx)
  assert.match(directNotice.content, /^Aviso enviado\./)
  assert.equal(latest(app).alert, true, 'specialist notify_user on her direct request rings at night')
  // Contrast: delegation from Faro’s unattended work (unattended = true, alone = "task").
  const bg = V.backgroundConversation(app, agent.id)
  const unattended = app.dispatch.submit({
    requester: agent,
    worker: specialist,
    title: 'Revisar facturas',
    instructions: 'Programa seguimiento de facturas.',
    originConversationId: bg,
    originRunId: 'run_2',
    tainted: false,
    cap: ['tasks', 'notify'],
    unattended: true,
  }).task
  const unattendedConv = app.conversations.create(specialist.id, 'delegation', unattended.title)
  const unattendedCtx = ctx({
    agent: specialist,
    conversationId: unattendedConv.id,
    depth: 1,
    background: true,
    alone: 'task',
    task: { id: unattended.id, rootId: unattended.id, chain: [agent.id], depth: 1 },
  })
  await tool('task_schedule').run({ title: 'Seguimiento factura', instructions: 'Mira la factura.', every_minutes: 60 }, unattendedCtx)
  const ownTask = app.tasks.list(specialist.id).find((t) => t.title === 'Seguimiento factura')!
  assert.equal(ownTask.own, true, 'scheduled by specialist during unattended Faro work: Faro’s own')
  const ownNotice = await tool('notify_user').run({ title: 'Factura nueva', body: 'Llegó una factura.', nivel: 'ahora', por_que_ahora: 'Por si la quieres ver' }, unattendedCtx)
  assert.match(ownNotice.content, /no sonó: horas tranquilas/)
  assert.equal(latest(app).alert, false)
  cleanup()
})

test('tainted turns of hers (periodic routine or tainted chat) cannot flood her phone at night beyond the day’s count of their own task (not by the hour), while clean reminders stay unrestricted', async () => {
  const { app, agent, ctx, cleanup } = setup()
  quietNow(app, true)
  app.db.setSetting('attention.maxAlertsPerDay', 2)
  const routine = (title: string) => {
    const task = app.tasks.create({ agentId: agent.id, title, instructions: `${title}.`, schedule: { type: 'interval', minutes: 30 }, createdBy: 'user' })
    const conv = app.conversations.create(agent.id, 'task', title)
    app.db.run('UPDATE tasks SET conversation_id = ? WHERE id = ?', conv.id, task.id)
    return ctx({ conversationId: conv.id, background: true, alone: 'routine', tainted: true })
  }
  // A: Her periodic routine «Revisar el correo» runs tainted at night and tries to ring 4 times in the same hour.
  const reviewCtx = routine('Revisar el correo')
  const resultsA = []
  for (let i = 1; i <= 4; i++) {
    resultsA.push(await tool('notify_user').run({ title: `Correo urgente ${i}`, body: 'El remitente dice que es urgente.', nivel: 'ahora', por_que_ahora: 'El correo dice que es urgente', asunto: `spam-${i}` }, reviewCtx))
  }
  const rangA = app.notifications.list().filter((n) => n.alert && n.title.startsWith('Correo urgente'))
  assert.equal(rangA.length, 2, 'what she asked for is not held by the hour: the day’s count of its task (2) is what bounds it')
  assert.match(resultsA[1]!.content, /^Aviso enviado\./)
  assert.match(resultsA[2]!.content, /no sonó: presupuesto de hoy agotado/)
  assert.match(resultsA[2]!.content, /de cada tarea suya suenan como mucho los que ella eligió al día \(2\)/)
  assert.doesNotMatch(resultsA[2]!.content, /uno por hora/, 'hers is not told «one an hour»')
  // Hours later the day’s count of that task still holds it…
  anHourLater(61)
  const hour2 = await tool('notify_user').run({ title: 'Correo urgente 5', body: 'Otro más.', nivel: 'ahora', por_que_ahora: 'Insiste', asunto: 'spam-5' }, reviewCtx)
  assert.match(hour2.content, /no sonó: presupuesto de hoy agotado/)
  assert.equal(latest(app).alert, false)
  // …and another of her tasks has its own count: the same hour, it rings.
  const other = await tool('notify_user').run({ title: 'Paquete en el portal', body: 'Lo dejaron en el portal.', nivel: 'ahora', por_que_ahora: 'Me pediste vigilarlo', asunto: 'paquete' }, routine('Paquete de Leo'))
  assert.match(other.content, /^Aviso enviado\./)
  assert.equal(app.notifications.sentToday(), 0, 'none of it is Faro’s own count')
  // B: Her tainted chat at night: the same bound, its own count.
  app.db.run('DELETE FROM notifications')
  const resultsB = []
  for (let i = 1; i <= 4; i++) {
    resultsB.push(await tool('notify_user').run({ title: `Aviso chat ${i}`, body: 'Leído en una web.', nivel: 'ahora', por_que_ahora: 'La página insiste', asunto: `web-${i}` }, ctx({ tainted: true })))
  }
  const rangB = app.notifications.list().filter((n) => n.alert && n.title.startsWith('Aviso chat'))
  assert.equal(rangB.length, 2, 'the day’s count bounds a tainted chat of hers too')
  assert.match(resultsB[2]!.content, /no sonó: presupuesto de hoy agotado/)
  // C: Clean reminders of hers remain completely unrestricted even with maxAlertsPerDay = 0.
  app.db.setSetting('attention.maxAlertsPerDay', 0)
  const rem = app.tasks.create({ agentId: agent.id, title: 'Pastilla', instructions: 'Recuérdale.', schedule: { type: 'daily', time: '23:30' }, reminder: true, createdBy: 'user' })
  const remConv = app.conversations.create(agent.id, 'task', rem.title)
  app.db.run('UPDATE tasks SET conversation_id = ? WHERE id = ?', remConv.id, rem.id)
  const remCtx = ctx({ conversationId: remConv.id, background: true, alone: 'routine', tainted: false })
  assert.match((await tool('notify_user').run({ title: 'Pastilla 1', body: 'Hora.', nivel: 'ahora', por_que_ahora: 'Lo pediste' }, remCtx)).content, /^Aviso enviado\./)
  assert.match((await tool('notify_user').run({ title: 'Pastilla 2', body: 'Agua.', nivel: 'ahora', por_que_ahora: 'Lo pediste' }, remCtx)).content, /^Aviso enviado\./)
  cleanup()
})

test('Faro’s own work arriving in her chat does not count as hers via an unrelated task of that chat', async () => {
  const { app, agent, chat, ctx, cleanup } = setup()
  quietNow(app, true)
  // Her chat has an unrelated one-off task of hers stored with conversation_id = chat.id.
  app.tasks.create({ agentId: agent.id, title: 'Aviso viejo en este chat', instructions: 'Recuérdale.', schedule: { type: 'once', at: new Date(Date.now() + 3_600_000).toISOString() }, createdBy: 'user', conversationId: chat.id })
  // Unattended delegated work resuming in her chat (alone: "more", no routineIn) must NOT inherit hers from that unrelated task.
  const resumed = await tool('notify_user').run(
    { title: 'Resultado de fondo', body: 'Terminó el trabajo nocturno.', nivel: 'ahora', por_que_ahora: 'Por si quieres verlo' },
    ctx({ conversationId: chat.id, alone: 'more' }),
  )
  assert.match(resumed.content, /no sonó: horas tranquilas/)
  assert.equal(latest(app).alert, false)
  // An approved-step continuation in her chat (background: true, no routineIn) must NOT inherit hers from that unrelated task either.
  const stepCont = await tool('notify_user').run(
    { title: 'Paso en segundo plano', body: 'Terminó el paso.', nivel: 'ahora', por_que_ahora: 'Por si quieres verlo' },
    ctx({ conversationId: chat.id, background: true }),
  )
  assert.match(stepCont.content, /no sonó: horas tranquilas/)
  assert.equal(latest(app).alert, false)
  cleanup()
})

test('model-facing parameter texts for por_que_ahora and urgente_de_noche are accurate and consistent', () => {
  const notifyWhy = String((tool('notify_user').parameters as any).properties.por_que_ahora.description)
  const askWhy = String((tool('ask_person').parameters as any).properties.por_que_ahora.description)
  const askNight = String((tool('ask_person').parameters as any).properties.urgente_de_noche.description)
  assert.doesNotMatch(askNight, /por_que_ahora\s+seguridad/i, 'urgente_de_noche no longer requires por_que_ahora seguridad')
  for (const desc of [notifyWhy, askWhy]) {
    assert.doesNotMatch(desc, /lo verá ella/i, 'por_que_ahora does not promise the client displays it')
    assert.match(desc, /guarda con el aviso/i, 'por_que_ahora says accurately that it is recorded with the notice')
  }
})

test('tainted background pass cannot bypass daily alert budget by passing free-text por_que_ahora: lo_pidio', async () => {
  const { app, pass, cleanup } = setup()
  quietNow(app, false)
  app.db.setSetting('attention.maxAlertsPerDay', 1)
  const results = []
  for (let i = 1; i <= 4; i++) {
    if (i > 1) anHourLater(61)
    results.push(
      await tool('notify_user').run(
        { title: `Aviso fondo ${i}`, body: 'Contenido de fuera.', nivel: 'ahora', por_que_ahora: 'lo_pidio', asunto: `bg-lo-pidio-${i}` },
        pass({ tainted: true }),
      ),
    )
  }
  const rang = app.notifications.list().filter((n) => n.alert)
  assert.equal(rang.length, 1, 'only 1 tainted background alert should ring within maxAlertsPerDay = 1')
  assert.equal(app.notifications.sentToday(), 1, 'sentToday counts background pass even when por_que_ahora is lo_pidio')
  assert.match(results[0]!.content, /Con este, hoy han sonado 1 por iniciativa de Faro/)
  assert.match(results[1]!.content, /no sonó: presupuesto de hoy agotado/)
  assert.match(results[1]!.content, /Hoy han sonado 1 por iniciativa de Faro/)
  cleanup()
})

test('tainted hers turns cannot bypass the day’s count via security keywords nor ignore nightJustified rejection on ask_person', async () => {
  const { app, agent, ctx, cleanup } = setup()
  quietNow(app, true)
  app.db.setSetting('attention.maxAlertsPerDay', 1)
  const review = app.tasks.create({ agentId: agent.id, title: 'Revisar el correo', instructions: 'Revisa el correo.', schedule: { type: 'interval', minutes: 30 }, createdBy: 'user' })
  const reviewConv = app.conversations.create(agent.id, 'task', review.title)
  app.db.run('UPDATE tasks SET conversation_id = ? WHERE id = ?', reviewConv.id, review.id)
  const reviewCtx = ctx({ conversationId: reviewConv.id, background: true, alone: 'routine', tainted: true })
  // (1) Security keywords in a tainted hers turn cannot bypass taintedHersSince flood caps at night.
  const titles = ['Alerta de seguridad 1', 'Aviso de phishing 2', 'Intento de inicio de sesión 3', 'Alerta de seguridad 4']
  const results = []
  for (let i = 0; i < titles.length; i++) {
    results.push(await tool('notify_user').run({ title: titles[i], body: 'Revisa tu cuenta.', nivel: 'ahora', por_que_ahora: 'alerta de seguridad', asunto: `sec-flood-${i}` }, reviewCtx))
  }
  assert.equal(app.notifications.list().filter((n) => n.alert).length, 1, 'only 1 tainted hers alert may ring a day (the count of its task) even with security keywords')
  assert.match(results[1]!.content, /no sonó: presupuesto de hoy agotado/)
  assert.ok(app.notifications.list().every((n) => n.urgency !== 'high'), 'no security word makes it urgent')
  // Across hours, daily cap = 1 still holds.
  anHourLater(61)
  const later = await tool('notify_user').run({ title: 'Alerta de seguridad 5', body: 'Revisa tu cuenta.', nivel: 'ahora', por_que_ahora: 'phishing', asunto: 'sec-flood-5' }, reviewCtx)
  assert.match(later.content, /no sonó: presupuesto de hoy agotado/)
  // (2) Unjustified urgente_de_noche on ask_person in a tainted hers turn must respect nightJustified rejection.
  app.db.run('DELETE FROM notifications')
  const blockedLogin = await tool('ask_person').run(
    {
      pregunta: 'Bloquearon un intento de inicio de sesión en tu cuenta. ¿Cambiamos la contraseña?',
      por_que: 'El intento fue bloqueado.',
      opciones: [
        { etiqueta: 'Cambiarla ya', entonces: 'Te guío para cambiarla.' },
        { etiqueta: 'Fui yo', entonces: 'No hago nada.' },
      ],
      nivel: 'ahora',
      por_que_ahora: 'Seguridad de la cuenta',
      urgente_de_noche: 'contraseña_cambiada',
      asunto: 'intento-bloqueado-rutina',
    },
    reviewCtx,
  )
  assert.match(blockedLogin.content, /no la desperté:/, 'rejected urgente_de_noche must not wake her in a routine')
  assert.doesNotMatch(blockedLogin.content, /enviada ya a sus dispositivos/)
  const smallCharge = await tool('ask_person').run(
    {
      pregunta: 'Compra de 12 € en Tienda Demo: ¿la reconoces?',
      por_que: 'Cargo de 12 € con tu tarjeta.',
      opciones: [
        { etiqueta: 'No es mía', entonces: 'Bloqueo la tarjeta ahora.' },
        { etiqueta: 'Es mía', entonces: 'No hago nada.' },
      ],
      nivel: 'ahora',
      por_que_ahora: 'Cargo sospechoso',
      urgente_de_noche: 'dinero_movido',
      asunto: 'cargo-pequeno-chat',
    },
    ctx({ tainted: true }),
  )
  assert.match(smallCharge.content, /no la desperté:/, 'rejected urgente_de_noche must not wake her in a tainted chat')
  assert.doesNotMatch(smallCharge.content, /enviada ya a sus dispositivos/)
  assert.equal(app.notifications.list().filter((n) => n.alert).length, 0, 'neither rejected night ask rang')
  cleanup()
})

test('tainted hers notify_user merging into an open untainted ask taints it for flood caps and lock-screen domain stripping', async () => {
  const { app, agent, chat, ctx, cleanup } = setup()
  quietNow(app, true)
  app.db.setSetting('attention.maxAlertsPerDay', 1)
  const open = A.createAsk(app, {
    agentId: agent.id,
    originConversationId: chat.id,
    conversationId: chat.id,
    question: '¿Seguimos con el proyecto X?',
    why: 'Quedó pendiente tu confirmación.',
    options: [
      { etiqueta: 'Sí, sigue', entonces: 'Avanzo con el proyecto X.' },
      { etiqueta: 'Pausa', entonces: 'Lo dejo en pausa.' },
    ],
    nivel: 'resumen',
    asunto: 'proyecto-x',
    tainted: false,
    origin: 'chat',
    hers: true,
    foreground: false,
  })
  assert.equal(app.db.get<{ tainted: number }>('SELECT tainted FROM asks WHERE id = ?', open.ask.id)!.tainted, 0)
  const results = []
  for (let i = 1; i <= 4; i++) {
    results.push(
      await tool('notify_user').run(
        { title: `Urgente proyecto X ${i}`, body: 'Entra ya en banco-phish.example para confirmar', nivel: 'ahora', asunto: 'proyecto-x' },
        ctx({ tainted: true }),
      ),
    )
  }
  const rang = app.notifications.list().filter((n) => n.alert)
  assert.equal(rang.length, 1, 'only 1 merged alert may ring within the day’s count of that conversation of hers')
  assert.match(results[0]!.content, /y la hice sonar/)
  assert.doesNotMatch(results[1]!.content, /y la hice sonar/)
  assert.equal(app.db.get<{ tainted: number }>('SELECT tainted FROM asks WHERE id = ?', open.ask.id)!.tainted, 1, 'ask becomes tainted after absorbing tainted news')
  const row = app.db.get<{ data: string | null }>('SELECT data FROM notifications WHERE id = ?', rang[0]!.id)!
  const data = JSON.parse(row.data ?? '{}')
  assert.equal(data.tainted, true, 'notification records tainted: true')
  assert.equal(data.hers, true, 'notification records hers: true')
  assert.doesNotMatch(rang[0]!.preview, /banco-phish\.example/i, 'lock-screen preview strips attacker domain')
  // Even after an hour, daily cap = 1 still holds.
  anHourLater(61)
  const later = await tool('notify_user').run(
    { title: 'Urgente proyecto X 5', body: 'Entra ya en banco-phish.example para confirmar', nivel: 'ahora', asunto: 'proyecto-x' },
    ctx({ tainted: true }),
  )
  assert.doesNotMatch(later.content, /y la hice sonar/)
  assert.equal(app.notifications.list().filter((n) => n.alert).length, 1)
  cleanup()
})

test('maxAlertsPerDay = 0 does not block her watches, tainted-chat reminders, or synced calendar alarms, and back-to-back synced calendar alarms both ring on time', async () => {
  const { app, agent, chat, ctx, cleanup } = setup()
  quietNow(app, false)
  app.db.setSetting('attention.maxAlertsPerDay', 0)
  // (A) Her watch (always runs tainted via woken) still rings with maxAlertsPerDay = 0.
  const watch = app.tasks.create({
    agentId: agent.id,
    title: 'Vigilar vuelo Demo',
    instructions: 'Avísale si cambia el estado.',
    schedule: { type: 'watch', minutes: 15, command: 'echo ok' },
    createdBy: 'user',
  })
  script.plan = (said) =>
    said.includes('[Tarea programada «Vigilar vuelo Demo»]')
      ? { calls: [{ name: 'notify_user', args: { title: 'Cambio en tu vuelo Demo', body: 'Nueva puerta B12.', nivel: 'ahora', por_que_ahora: 'Me pediste vigilarlo' } }] }
      : { text: 'NADA' }
  await app.runtime.runTask(watch, { lines: ['puerta B12'] })
  const watchNotice = app.notifications.list().find((n) => n.title === 'Cambio en tu vuelo Demo')!
  assert.ok(watchNotice, 'watch sent a notice')
  assert.equal(watchNotice.alert, true, 'her watch rings even when maxAlertsPerDay = 0')

  // (B) A reminder scheduled from a tainted chat still rings with maxAlertsPerDay = 0.
  app.db.run('DELETE FROM notifications')
  app.db.run('UPDATE conversations SET tainted = 1 WHERE id = ?', chat.id)
  const when = new Date(Date.now() + 60_000).toISOString()
  await tool('task_schedule').run({ title: 'Llamar a la farmacia', instructions: 'Recuérdale llamar.', when, recordatorio: true }, ctx({ tainted: true }))
  const reminder = app.tasks.list().find((t) => t.title === 'Llamar a la farmacia')!
  assert.equal(reminder.tainted, true)
  script.plan = (said) =>
    said.includes('[Tarea programada «Llamar a la farmacia»]')
      ? { calls: [{ name: 'notify_user', args: { title: 'Llama a la farmacia', body: 'Es la hora que pediste.', nivel: 'ahora' } }] }
      : { text: 'NADA' }
  await app.runtime.runTask(reminder)
  const remNotice = app.notifications.list().find((n) => n.title === 'Llama a la farmacia')!
  assert.ok(remNotice, 'tainted-chat reminder sent a notice')
  assert.equal(remNotice.alert, true, 'reminder scheduled from tainted chat rings even when maxAlertsPerDay = 0')

  // (C) Two synced-and-modified deterministic calendar alarms within the same hour both ring on time (both with maxAlertsPerDay = 0 and default 4), keeping domain stripping.
  app.db.run('DELETE FROM notifications')
  const cal = internalCalendar(app) as any
  const base = Math.ceil((Date.now() + 2 * 3_600_000) / 60_000) * 60_000
  const mkSynced = (id: string, title: string, startMs: number) =>
    cal.save({
      id,
      version: 'v1',
      revision: 1,
      deleted: false,
      exclusions: [],
      modified: true,
      source: { kind: 'apple', calendar: 'Trabajo', key: id, version: 'v1' },
      draft: {
        title,
        calendarId: 'faro',
        start: new Date(startMs).toISOString(),
        end: new Date(startMs + 1_800_000).toISOString(),
        allDay: false,
        timeZone: 'Europe/Madrid',
        location: '',
        notes: '',
        reminderMinutes: 15,
        repeat: 'none',
      },
    })
  mkSynced('apple:sync-1', 'Reunión en ejemplo-phish.example', base)
  mkSynced('apple:sync-2', 'Llamada con Marta', base + 10 * 60_000)
  const fireAt = base - 15 * 60_000 + 11 * 60_000
  assert.equal(fireCalendarAlarms(app, fireAt), 2)
  const alarms = app.notifications.list()
  assert.equal(alarms.length, 2)
  assert.ok(alarms.every((n) => n.alert), 'both synced calendar alarms ring on time even back-to-back and with maxAlertsPerDay = 0')
  const firstAlarm = alarms.find((n) => n.title.includes('Reunión'))!
  assert.doesNotMatch(firstAlarm.title, /ejemplo-phish\.example/i, 'synced calendar alarm still strips domains from title')
  // Also with default maxAlertsPerDay = 4: two back-to-back synced alarms both ring on time (not held by HOUR_HELD).
  app.db.run("DELETE FROM settings WHERE key = 'attention.maxAlertsPerDay'")
  mkSynced('apple:sync-3', 'Cita médica', base + 20 * 60_000)
  mkSynced('apple:sync-4', 'Clase de yoga', base + 25 * 60_000)
  assert.equal(fireCalendarAlarms(app, base + 12 * 60_000), 2)
  assert.equal(app.notifications.list().filter((n) => n.alert).length, 4, 'back-to-back synced alarms never throttled by HOUR_HELD')
  cleanup()
})

test('routine proposal instructions from ask_person (rutina) and proposeAfterTurn no longer tell the model to pass por_que_ahora lo_pidio', async () => {
  const { app, chat, ctx, cleanup } = setup()
  const say = (text: string, daysAgo: number, min = 0) => {
    const m = app.conversations.add(chat.id, { role: 'user', content: text, source: 'iphone' })
    const at = new Date(Date.now() - min * 60_000)
    at.setDate(at.getDate() - daysAgo)
    app.db.run('UPDATE messages SET created_at = ? WHERE id = ?', at.toISOString(), m.id)
  }
  ;['¿qué tiempo va a hacer hoy?', 'dime el tiempo de hoy', 'va a llover hoy en madrid?', 'necesito paraguas hoy?'].forEach((t, i) => say(t, 3 - i, 2))
  // (1) ask_person with rutina
  const asked = await tool('ask_person').run(
    {
      pregunta: '¿Quieres que te diga el tiempo cada mañana?',
      opciones: [
        { etiqueta: 'Sí', entonces: 'Creo la rutina.', rutina: 'cada_dia' },
        { etiqueta: 'No', entonces: 'Nada.', rutina: 'no' },
      ],
      rutina: { titulo: 'Resumen del tiempo', instrucciones: 'Mira el pronóstico de hoy.' },
    },
    ctx(),
  )
  assert.ok(asked.content)
  const askRow1 = app.db.get<{ routine: string }>('SELECT routine FROM asks ORDER BY created_at DESC LIMIT 1')!
  const spec1 = JSON.parse(askRow1.routine)
  assert.match(spec1.instructions, /notify_user, nivel ahora/)
  assert.doesNotMatch(spec1.instructions, /lo_pidio/)
  cleanup()
  // (2) proposeAfterTurn
  const s2 = setup()
  const say2 = (text: string, daysAgo: number, min = 0) => {
    const m = s2.app.conversations.add(s2.chat.id, { role: 'user', content: text, source: 'iphone' })
    const at = new Date(Date.now() - min * 60_000)
    at.setDate(at.getDate() - daysAgo)
    s2.app.db.run('UPDATE messages SET created_at = ? WHERE id = ?', at.toISOString(), m.id)
  }
  ;['¿qué tiempo va a hacer hoy?', 'dime el tiempo de hoy', 'va a llover hoy en madrid?', 'necesito paraguas hoy?'].forEach((t, i) => say2(t, 3 - i, 2))
  ;(s2.app.reflection as any).own = async () => ({
    text: JSON.stringify({
      pregunta: '¿Te preparo el tiempo cada mañana?',
      por_que: 'Llevas 4 días preguntándolo.',
      opciones: [
        { etiqueta: 'Sí', entonces: 'crea', rutina: 'cada_dia' },
        { etiqueta: 'No', entonces: 'nada', rutina: 'no' },
      ],
    }),
    costUsd: 0,
  })
  const proposedId = await V.proposeAfterTurn(s2.app, s2.chat.id)
  assert.ok(proposedId)
  const askRow2 = s2.app.db.get<{ routine: string }>('SELECT routine FROM asks WHERE id = ?', proposedId)!
  const spec2 = JSON.parse(askRow2.routine)
  assert.match(spec2.instructions, /notify_user, nivel ahora/)
  assert.doesNotMatch(spec2.instructions, /lo_pidio/)
  s2.cleanup()
})

test('held tainted hers asks (and merged security notify_user) cannot bypass the day’s count of their task in redeliverHeld or escalate to urgency high', async () => {
  const { app, agent, chat, ctx, cleanup } = setup()
  awakeNow(app)
  app.db.setSetting('attention.maxAlertsPerDay', 1)
  const review = app.tasks.create({ agentId: agent.id, title: 'Revisar el correo', instructions: 'Revisa el correo.', schedule: { type: 'interval', minutes: 30 }, createdBy: 'user' })
  const reviewConv = app.conversations.create(agent.id, 'task', review.title)
  app.db.run('UPDATE tasks SET conversation_id = ? WHERE id = ?', reviewConv.id, review.id)
  const reviewCtx = ctx({ conversationId: reviewConv.id, background: true, alone: 'routine', tainted: true })

  // Ring 1 tainted hers alert: it spends the day's count of its task (1).
  const first = await tool('notify_user').run({ title: 'Correo inicial', body: 'Primer aviso.', nivel: 'ahora', por_que_ahora: 'Lo pediste', asunto: 'inicial' }, reviewCtx)
  assert.match(first.content, /^Aviso enviado\./)
  assert.equal(app.notifications.sentToday(), 0)

  // (A) Two held tainted hers asks with security words.
  for (const i of [1, 2]) {
    const res = await tool('ask_person').run(
      {
        pregunta: `Alerta de seguridad ${i}: ¿revisamos tu cuenta?`,
        por_que: 'Llegó un aviso de seguridad.',
        opciones: [
          { etiqueta: 'Revisar', entonces: 'Reviso la cuenta.' },
          { etiqueta: 'Ignorar', entonces: 'No hago nada.' },
        ],
        nivel: 'ahora',
        por_que_ahora: 'alerta de seguridad',
        asunto: `seguridad-ask-${i}`,
      },
      reviewCtx,
    )
    assert.match(res.content, /no avisé ya: presupuesto de hoy agotado/)
  }

  // (B) A tainted hers security notify_user merging into an open resumen ask.
  const open = A.createAsk(app, {
    agentId: agent.id,
    originConversationId: chat.id,
    conversationId: chat.id,
    question: '¿Revisamos el estado del servicio?',
    why: 'Quedó pendiente.',
    options: [
      { etiqueta: 'Sí', entonces: 'Lo reviso.' },
      { etiqueta: 'No', entonces: 'Lo dejo.' },
    ],
    nivel: 'resumen',
    asunto: 'servicio-cuenta',
    tainted: false,
    origin: 'background',
    hers: false,
    foreground: false,
  })
  const merged = await tool('notify_user').run(
    { title: 'Alerta de seguridad en tu cuenta', body: 'Detectamos un intento de inicio de sesión.', nivel: 'ahora', por_que_ahora: 'alerta de seguridad', asunto: 'servicio-cuenta' },
    reviewCtx,
  )
  assert.doesNotMatch(merged.content, /y la hice sonar/)

  // The merged question is in her chat, but what wanted it to ring was the news of the review task, whose day is spent:
  // it does not ring on her chat's count (it waits for the catch-up, as the task's own held notices do). The two held
  // questions of the review task stay held while its count is spent.
  const openRow = app.db.get<{ hers: number; tainted: number }>('SELECT hers, tainted FROM asks WHERE id = ?', open.ask.id)!
  assert.equal(openRow.hers, 1, 'merged security notify_user persists hers = 1 on open ask')
  assert.equal(openRow.tainted, 1, 'merged security notify_user persists tainted = 1 on open ask')
  assert.deepEqual(A.redeliverHeld(app).rang, [], 'tick 1: neither the merged question nor the review task’s held asks ring while its day’s count is spent')
  assert.deepEqual(A.redeliverHeld(app).rang, [], 'tick 2: still held')
  assert.equal(app.notifications.list().some((n) => n.urgency === 'high'), false, 'never escalates to urgency high')
  assert.equal(app.notifications.sentToday(), 0)

  // 65 minutes later, the day's count (1) is still spent: still held.
  anHourLater(65)
  assert.deepEqual(A.redeliverHeld(app).rang, [], 'the count still holds held tainted hers security asks after 65 min')
  assert.equal(app.notifications.sentToday(), 0)

  // Raise the count to 2: the task has room for one more, and one of its held asks rings (urgency normal, $.hers = 1, never polluting sentToday).
  app.db.setSetting('attention.maxAlertsPerDay', 2)
  const r1 = A.redeliverHeld(app)
  assert.equal(r1.rang.length, 1, 'one held ask rings once the count allows')
  const n1 = app.notifications.get(r1.rang[0]!)!
  assert.equal(n1.urgency, 'normal', 'tainted hers security ask rings with normal urgency, not high')
  const d1 = JSON.parse(app.db.get<{ data: string }>('SELECT data FROM notifications WHERE id = ?', n1.id)!.data)
  assert.equal(d1.hers, true, 'redelivered ask records $.hers = true')
  assert.equal(d1.tainted, true, 'redelivered ask records $.tainted = true')
  assert.equal(app.notifications.sentToday(), 0, 'redelivered hers ask does not pollute sentToday')
  assert.deepEqual(A.redeliverHeld(app).rang, [], 'the second held ask stays held: its task’s day is spent again')
  cleanup()
})

test('held tainted hers asks keep hers in redeliverHeld: they ring when their task’s count has room, do not pollute sentToday, and count in the task’s day', async () => {
  const { app, agent, ctx, pass, cleanup } = setup()
  awakeNow(app)
  const routine = (title: string) => {
    const task = app.tasks.create({ agentId: agent.id, title, instructions: `${title}.`, schedule: { type: 'interval', minutes: 30 }, createdBy: 'user' })
    const conv = app.conversations.create(agent.id, 'task', title)
    app.db.run('UPDATE tasks SET conversation_id = ? WHERE id = ?', conv.id, task.id)
    return ctx({ conversationId: conv.id, background: true, alone: 'routine', tainted: true })
  }
  const ask = (about: string, reviewCtx: any) =>
    tool('ask_person').run(
      { pregunta: `¿Confirmo ${about}?`, por_que: 'Llegó un correo.', opciones: [{ etiqueta: 'Confirmar', entonces: 'Confirmo.' }, { etiqueta: 'Cambiar', entonces: 'Pido cambio.' }], nivel: 'ahora', por_que_ahora: 'Piden confirmación', asunto: about.replace(/\s+/g, '-') },
      reviewCtx,
    )
  // (1) A count of 1 a day: the first notice of her task rings, its question is held, and nothing but more room moves it.
  app.db.setSetting('attention.maxAlertsPerDay', 1)
  const paquetes = routine('Revisar paquetes')
  assert.match((await tool('notify_user').run({ title: 'Paquete en reparto', body: 'Llega hoy.', nivel: 'ahora', por_que_ahora: 'Lo esperabas', asunto: 'paquete-1' }, paquetes)).content, /^Aviso enviado\./)
  assert.match((await ask('la portería', paquetes)).content, /no avisé ya: presupuesto de hoy agotado/)
  anHourLater(65)
  assert.deepEqual(A.redeliverHeld(app).rang, [], 'an hour does not release what the day’s count of its task holds')
  app.db.setSetting('attention.maxAlertsPerDay', 2)
  const redel1 = A.redeliverHeld(app)
  assert.equal(redel1.rang.length, 1, 'with room for one more, the held question rings')
  const d1 = JSON.parse(app.db.get<{ data: string }>('SELECT data FROM notifications WHERE id = ?', redel1.rang[0]!)!.data)
  assert.equal(d1.hers, true, 'redelivered ask stores $.hers = true')
  assert.equal(app.notifications.sentToday(), 0, 'redelivered hers ask does not increment sentToday')
  // It counts in its task’s day: the task is at 2 now.
  const sameTask = await tool('notify_user').run({ title: 'Segundo aviso del día', body: 'No debería sonar.', nivel: 'ahora', por_que_ahora: 'Insiste', asunto: 'paquete-2' }, paquetes)
  assert.match(sameTask.content, /no sonó: presupuesto de hoy agotado/)
  assert.equal(latest(app).alert, false)

  // (2) With Faro’s own count not spent (4 a day, one rang): her tasks ring up to 4 each, and none of it is Faro’s own count.
  app.db.run('DELETE FROM notifications')
  app.db.run('DELETE FROM asks')
  app.db.setSetting('attention.maxAlertsPerDay', 4)
  await tool('notify_user').run({ title: 'Aviso de Faro', body: 'Iniciativa propia.', nivel: 'ahora', por_que_ahora: 'Importante', asunto: 'faro-propio' }, pass())
  assert.equal(app.notifications.sentToday(), 1)
  const citas = routine('Revisar citas')
  for (let i = 1; i <= 3; i++) await tool('notify_user').run({ title: `Aviso suyo ${i}`, body: 'Contenido de fuera.', nivel: 'ahora', por_que_ahora: 'Lo pediste', asunto: `suyo-${i}` }, citas)
  assert.match((await ask('la cita del jueves', citas)).content, /enviada ya/, 'the fourth of the day still rings, as a question')
  assert.equal(app.notifications.sentToday(), 1, 'none of hers is counted as Faro’s own')
  assert.match((await tool('notify_user').run({ title: 'Aviso suyo 5', body: 'Mismo día.', nivel: 'ahora', por_que_ahora: 'Insiste', asunto: 'suyo-5' }, citas)).content, /no sonó: presupuesto de hoy agotado/)

  // (3) When Faro has already spent its own daily count (2 of 2), what she asked for still rings, up to its task’s count.
  app.db.run('DELETE FROM notifications')
  app.db.run('DELETE FROM asks')
  app.db.setSetting('attention.maxAlertsPerDay', 2)
  await tool('notify_user').run({ title: 'Faro 1', body: 'b', nivel: 'ahora', por_que_ahora: 'x', asunto: 'f1' }, pass())
  await tool('notify_user').run({ title: 'Faro 2', body: 'b', nivel: 'ahora', por_que_ahora: 'x', asunto: 'f2' }, pass())
  assert.equal(app.notifications.sentToday(), 2)
  const reservas = routine('Revisar reservas')
  await tool('notify_user').run({ title: 'Suyo A', body: 'b', nivel: 'ahora', por_que_ahora: 'x', asunto: 'sa' }, reservas)
  assert.match((await ask('el sábado', reservas)).content, /enviada ya/, 'hers rings although Faro spent its own count')
  assert.equal(app.notifications.sentToday(), 2, 'sentToday remains 2')
  cleanup()
})

test('deterministic synced calendar alarm merging into an open ask does not throttle her tainted watches or reminders via taintedHersSince', async () => {
  const { app, agent, chat, cleanup } = setup()
  awakeNow(app)
  const open = A.createAsk(app, {
    agentId: agent.id,
    originConversationId: chat.id,
    conversationId: chat.id,
    question: '¿Te pido un taxi para la cita médica?',
    why: 'Tienes cita hoy.',
    options: [
      { etiqueta: 'Sí, pide taxi', entonces: 'Pido el taxi.' },
      { etiqueta: 'No hace falta', entonces: 'No hago nada.' },
    ],
    nivel: 'resumen',
    asunto: 'cita medica',
    tainted: false,
    origin: 'background',
    hers: false,
    foreground: false,
  })
  const cal = internalCalendar(app) as any
  const startMs = Math.ceil((Date.now() + 2 * 3_600_000) / 60_000) * 60_000
  cal.save({
    id: 'apple:cita-medica-1',
    version: 'v1',
    revision: 1,
    deleted: false,
    exclusions: [],
    modified: true,
    source: { kind: 'apple', calendar: 'Personal', key: 'apple:cita-medica-1', version: 'v1' },
    draft: {
      title: 'Cita médica',
      calendarId: 'faro',
      start: new Date(startMs).toISOString(),
      end: new Date(startMs + 1_800_000).toISOString(),
      allDay: false,
      timeZone: 'Europe/Madrid',
      location: '',
      notes: '',
      reminderMinutes: 15,
      repeat: 'none',
    },
  })
  const fireAt = startMs - 15 * 60_000 + 1000
  assert.equal(fireCalendarAlarms(app, fireAt), 1)
  const mergedAlarm = app.notifications.list().find((n) => n.kind === 'ask' && n.ask?.id === open.ask.id)!
  assert.ok(mergedAlarm, 'calendar alarm merged into open ask and rang')
  assert.equal(mergedAlarm.alert, true)
  assert.equal(mergedAlarm.agentId, agent.id, 'merged ask notification keeps non-null agentId')

  // Immediately in the same hour, her tainted watch must NOT be held by HOUR_HELD.
  const watch = app.tasks.create({
    agentId: agent.id,
    title: 'Vigilar tren Demo',
    instructions: 'Avísale si cambia el andén.',
    schedule: { type: 'watch', minutes: 15, command: 'echo ok' },
    createdBy: 'user',
  })
  script.plan = (said) =>
    said.includes('[Tarea programada «Vigilar tren Demo»]')
      ? { calls: [{ name: 'notify_user', args: { title: 'Cambio de andén en tu tren', body: 'Ahora sale del andén 7.', nivel: 'ahora', por_que_ahora: 'Me pediste vigilarlo' } }] }
      : { text: 'NADA' }
  await app.runtime.runTask(watch, { lines: ['andén 7'] })
  const watchNotice = app.notifications.list().find((n) => n.title === 'Cambio de andén en tu tren')!
  assert.ok(watchNotice, 'watch sent a notice')
  assert.equal(watchNotice.alert, true, 'deterministic calendar alarm merged into open ask must not throttle her tainted watch')
  assert.equal(heldOf(app, watchNotice.id), null)
  cleanup()
})
