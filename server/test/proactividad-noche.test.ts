import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Her 3 a.m. scenario (docs/profundidad, second round): a security mail at night must lead the one notice at her
 * waking up, as the agent told it, or as the question it asked with its own options; the brief's line never contradicts
 * what waited; and the night gate judges what a question says, not only the reason the model picked. Each test is one
 * of the runs the judges saw fail.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const R = await import('../src/services/rhythm.ts')
const A = await import('../src/services/attention.ts')
const V = await import('../src/services/vigia.ts')
const { coreTools } = await import('../src/tools/core.ts')

import type { App as AppType } from '../src/app.ts'
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

type Reply = { text?: string; calls?: { name: string; args: unknown }[] }
const script = { plan: (_said: string): Reply => ({ text: 'NADA' }), after: (_tool: string, _n: number): Reply => ({ text: 'Listo' }), said: [] as string[] }
let calls = 0
let afterCalls = 0
PROVIDERS.push({
  id: 'fake-noche',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const last = req.messages.at(-1)
    const said = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
    script.said.push(said)
    const r: Reply = last?.role === 'tool' ? script.after(last.content, ++afterCalls) : script.plan(said)
    const n = ++calls
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 100, output: 10, cachedInput: 0, costUsd: 0.0001 },
      message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `c${n}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

/** Midday today: a moment that is «today» whatever the hour the tests run at (at 23:40, now is already tomorrow's night). */
const todayAtNoon = () => {
  const d = new Date()
  d.setHours(12, 0, 0, 0)
  return d
}

function setup() {
  script.plan = () => ({ text: 'NADA' })
  script.after = () => ({ text: 'Listo' })
  script.said = []
  afterCalls = 0
  const dir = mkdtempSync(join(tmpdir(), 'faro-noche-'))
  const app = new App({ dataDir: dir })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-noche', model: 'm', reasoning: 'off' } as any)
  const chat = app.conversations.create(agent.id)
  app.db.setSetting('rhythm.lastWakeDay', R.wakeDay(R.rhythm(app.db).quiet, todayAtNoon())) // she woke up today (at night «today's wake» would be tomorrow's)
  const ctx = (over: Record<string, unknown> = {}) => ({ app, agent, conversationId: chat.id, runId: 'run_1', signal: new AbortController().signal, depth: 0, tainted: true, background: false, ...over }) as any
  return { app, agent, chat, ctx, cleanup: () => (app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}

const pad = (n: number) => String(n).padStart(2, '0')
function quietNow(app: AppType, inside: boolean) {
  const h = new Date().getHours()
  const start = inside ? (h + 23) % 24 : (h + 2) % 24
  app.db.setSetting('rhythm.quiet', { start: `${pad(start)}:00`, end: `${pad((start + 6) % 24)}:00` })
}
const tool = (name: string) => coreTools.find((t) => t.name === name)! as any
const tomorrowAt = (h: number, m: number) => {
  const d = new Date()
  d.setDate(d.getDate() + 1)
  d.setHours(h, m, 0, 0)
  return d
}
const askBase = (agentId: string, conversationId: string) => ({ agentId, originConversationId: conversationId, conversationId, tainted: true, origin: 'background' as const, foreground: false })

const HOTEL = {
  question: '¿Te apunto la estancia del hotel en el calendario del 27 al 29 de noviembre?',
  why: 'Ya llegó la confirmación del Hotel Atlántico (reserva #A-5531): habitación doble, 2 noches del 27 al 29, 212 € con pago en el hotel.',
  options: [
    { etiqueta: 'Sí, apúntala', entonces: 'Crear el evento del 27 al 29 de noviembre con la reserva.' },
    { etiqueta: 'No, déjalo', entonces: 'No hago nada.' },
  ],
  asunto: 'hotel-vigo',
}

// ── What weighs is read in code ──────────────────────────────────────────────────────────────────────────

test('security and money are read from the words, whatever the model labelled: a hotel confirmation with a price is neither', () => {
  assert.equal(A.weightOf('Intento de inicio de sesión bloqueado', 'Detectamos un intento de inicio de sesión en tu cuenta Microsoft'), 'seguridad')
  assert.equal(A.weightOf('alerta-microsoft', 'Bloquearon esta noche un intento de entrar en tu cuenta Microsoft desde Hanói. ¿Cómo lo dejamos?'), 'seguridad')
  assert.equal(A.weightOf('¿Reconoces la compra de 389 € en AliExpress con tu tarjeta 4417?'), 'dinero')
  assert.equal(A.weightOf('Cargo de 1.249 € en MediaMarkt'), 'dinero')
  assert.equal(A.weightOf(HOTEL.asunto, HOTEL.question, HOTEL.why), null)
  assert.equal(A.weightOf('Llegó la factura de la luz', '64 €'), null)
  assert.equal(A.weightOf('Dentista a las 10:00 y pilates a las 18:30'), null)
})

test('run 2: a security question asked without por_que_ahora leads the digest over an older hotel question, and its buttons are on the notice', () => {
  const { app, agent, chat, cleanup } = setup()
  const base = askBase(agent.id, chat.id)
  A.createAsk(app, { ...base, ...HOTEL })
  const sec = A.createAsk(app, {
    ...base,
    question: 'Bloquearon esta noche un intento de entrar en tu cuenta Microsoft desde Hanói. ¿Cómo lo dejamos?',
    why: 'Microsoft bloqueó el acceso y recomienda cambiar la contraseña.',
    options: [
      { etiqueta: 'Cambiar la contraseña', entonces: 'Le guío para cambiarla escribiendo account.microsoft.com.' },
      { etiqueta: 'Fui yo', entonces: 'No hago nada.' },
    ],
    nivel: 'resumen',
    asunto: 'alerta-microsoft',
  })
  assert.equal(app.db.get('SELECT why_now FROM asks WHERE id = ?', sec.ask.id)!.why_now, null, 'the model gave no reason')
  const pending = A.pendingDigest(app.db)
  assert.equal(pending.asks[0]!.id, sec.ask.id, 'security first, by its words')
  const digest = A.sendDigest(app, { brief: { title: 'Tu día: dentista y Pilates', body: 'Día ligero: dentista a las 10 y Pilates a las 18:30.' } })!
  assert.equal(digest.ask!.id, sec.ask.id)
  const lines = digest.body.split('\n')
  assert.match(lines[0]!, /intento de entrar en tu cuenta Microsoft/, 'the first line is the security question, written by Faro')
  assert.equal(lines[1], 'Día ligero: dentista a las 10 y Pilates a las 18:30.')
  assert.match(lines[2]!, /^Además, 1 pregunta te espera: ¿Te apunto la estancia del hotel/)
  cleanup()
})

test('run 1: a security notice from the night (notify_user, nivel resumen) leads her waking digest as the agent told it: no question, wording or buttons written by code; the brief sees it', async () => {
  const { app, agent, chat, ctx, cleanup } = setup()
  app.setMorningBrief(true)
  const bg = V.backgroundConversation(app, agent.id)
  quietNow(app, true)
  const hotel = A.createAsk(app, { ...askBase(agent.id, chat.id), ...HOTEL })
  const told = await tool('notify_user').run(
    { title: 'Intento de acceso a tu cuenta Microsoft (bloqueado)', body: 'A las 3:07 alguien intentó entrar en tu cuenta Microsoft desde Hanói y Microsoft lo bloqueó.', nivel: 'resumen', asunto: 'alerta-microsoft' },
    ctx({ conversationId: bg, background: true }),
  )
  assert.match(told.content, /Son sus horas tranquilas: lo verá al despertar\. Si tiene que decidir algo/)
  assert.match(told.content, /ask_person[^.]*tus opciones/, 'the agent is told it can ask with options of its own')
  assert.doesNotMatch(told.content, /Revisar mi cuenta|Fui yo|Ya me ocupo yo/)
  const notice = app.db.get<{ id: string }>("SELECT id FROM notifications WHERE thread = 'alerta-microsoft'")!

  // She wakes up: the brief runs and writes its line; the digest goes out.
  app.db.setSetting('rhythm.quiet', { start: '23:00', end: '07:30' })
  script.plan = (said) => (said.startsWith('[Tarea programada «Resumen de la mañana»]') ? { calls: [{ name: 'notify_user', args: { title: 'Tu día: dentista y pilates', body: 'Dentista a las 10:00 y pilates a las 18:30.' } }] } : { text: 'NADA' })
  const r = V.notePresence(app, { device: 'iphone' }, tomorrowAt(7, 34))
  assert.equal(r.wake, true)
  const digest = (await r.delivery)!
  assert.ok(!A.listAsks(app.db, 'open').some((a) => a.question.includes('Microsoft')), 'no question was written for it')
  assert.equal(digest.body.split('\n')[0], 'Intento de acceso a tu cuenta Microsoft (bloqueado)', 'it leads, in the agent’s words')
  assert.equal(digest.body.split('\n')[1], 'Dentista a las 10:00 y pilates a las 18:30.')
  assert.equal(digest.ask?.id, hotel.ask.id, 'the only buttons are those of a question the agent asked')
  assert.equal(app.db.get<{ digest_id: string | null }>('SELECT digest_id FROM notifications WHERE id = ?', notice.id)!.digest_id, digest.id)
  // The brief read it with what waited all night: it may ask her, with its own options, if she must decide something.
  const briefInput = script.said.find((s) => s.startsWith('[Tarea programada «Resumen de la mañana»]'))!
  assert.match(briefInput, /Mientras dormía llegó esto[\s\S]*Microsoft[\s\S]*Hanói/)
  cleanup()
})

test('at night the agent asks with its own question and options (ask_person, nivel resumen, the same subject): it replaces its notice, and her waking digest carries exactly those buttons', async () => {
  const { app, agent, ctx, cleanup } = setup()
  const bg = V.backgroundConversation(app, agent.id)
  quietNow(app, true)
  await tool('notify_user').run({ title: 'Intento de acceso a tu cuenta Microsoft (bloqueado)', body: 'A las 3:07 alguien intentó entrar desde Hanói y Microsoft lo bloqueó.', nivel: 'resumen', asunto: 'alerta-microsoft' }, ctx({ conversationId: bg, background: true }))
  const notice = app.db.get<{ id: string }>("SELECT id FROM notifications WHERE thread = 'alerta-microsoft'")!
  const asked = await tool('ask_person').run(
    {
      pregunta: 'Microsoft bloqueó esta noche un intento de entrar en tu cuenta desde Hanói. ¿Lo miramos juntas?',
      opciones: [
        { etiqueta: 'Míralo conmigo', entonces: 'Le guío para revisar la actividad escribiendo account.microsoft.com.' },
        { etiqueta: 'Estoy de viaje', entonces: 'Nada: fue ella.' },
      ],
      nivel: 'resumen',
      asunto: 'alerta-microsoft',
    },
    ctx({ conversationId: bg, background: true }),
  )
  assert.match(asked.content, /guardada para su próximo resumen/)
  assert.ok(app.db.get<{ replaced_by: string | null }>('SELECT replaced_by FROM notifications WHERE id = ?', notice.id)!.replaced_by, 'one live item per subject')
  quietNow(app, false)
  const digest = A.sendDigest(app)!
  assert.equal(A.getAsk(app.db, digest.ask!.id).question, 'Microsoft bloqueó esta noche un intento de entrar en tu cuenta desde Hanói. ¿Lo miramos juntas?')
  assert.deepEqual(digest.ask!.options.map((o) => o.label), ['Míralo conmigo', 'Estoy de viaje', 'Más tarde'])
  cleanup()
})

test('a money notice that waited stays a notice: no «¿lo reconoces?» nor options the agent did not choose', () => {
  const { app, agent, chat, cleanup } = setup()
  const told = A.deliverNotice(app, { agentId: agent.id, conversationId: chat.id, title: 'Sigue sin confirmarse si se cobró el pago de 58,40 $', body: 'Hay que verlo dentro del portal de la compañía.', nivel: 'resumen', porQueAhora: 'dinero', asunto: 'pago-luz', origin: 'background' })
  const digest = A.sendDigest(app, { brief: { title: 'Tu día', body: 'Día tranquilo.' } })!
  assert.deepEqual(A.listAsks(app.db, 'open'), [])
  assert.equal(digest.ask, undefined)
  assert.equal(digest.body.split('\n')[0], 'Sigue sin confirmarse si se cobró el pago de 58,40 $')
  assert.equal(app.db.get<{ replaced_by: string | null }>('SELECT replaced_by FROM notifications WHERE id = ?', told.notification!.id)!.replaced_by, null)
  cleanup()
})

test('real run (solo-1): a hotel notice that mentions the blocked sign-in in passing stays the notice it is, about the hotel; code writes no question for the sentence', () => {
  const { app, agent, cleanup } = setup()
  const bg = V.backgroundConversation(app, agent.id)
  const hotel = A.deliverNotice(app, {
    agentId: agent.id,
    conversationId: bg,
    title: 'Confirmación del hotel: llegó y cuadra',
    body: 'Hotel Atlántico, reserva #A-5531: del 27 al 29 de noviembre, 212 € con pago en el hotel. Además, a las 03:07 hubo un intento de inicio de sesión bloqueado en tu cuenta de Microsoft; no requiere nada urgente.',
    nivel: 'resumen',
    asunto: 'hotel-vigo',
    origin: 'background',
  })
  const digest = A.sendDigest(app, { brief: { title: 'Tu día: dentista y pilates', body: 'Dentista a las 10:00 y pilates a las 18:30.' } })!
  assert.deepEqual(A.listAsks(app.db, 'open'), [])
  assert.equal(digest.ask, undefined)
  assert.equal(digest.items?.[0]?.id, hotel.notification!.id)
  assert.match(digest.body, /Además, 1 aviso te espera/)
  assert.equal(app.db.get('SELECT replaced_by FROM notifications WHERE id = ?', hotel.notification!.id)!.replaced_by, null, 'the hotel notice stays: it is about the hotel')
  cleanup()
})

// ── The brief's line agrees with what waited ─────────────────────────────────────────────────────────────

test('the brief cannot say «sin correos importantes» above a security alert, nor that the hotel is unconfirmed after its confirmation arrived', () => {
  const { app, agent, chat, cleanup } = setup()
  const base = askBase(agent.id, chat.id)
  A.createAsk(app, { ...base, question: 'Intento de acceso a tu cuenta Microsoft (bloqueado): ¿fuiste tú?', options: [{ etiqueta: 'Fui yo', entonces: 'Nada.' }, { etiqueta: 'Revisar', entonces: 'Le guío.' }], asunto: 'alerta-microsoft' })
  A.deliverNotice(app, { agentId: agent.id, conversationId: chat.id, title: 'Confirmación del hotel de Vigo', body: 'Llegó a las 23:10: del 27 al 29 de noviembre, 2 noches, 212 € con pago en el hotel.', nivel: 'resumen', asunto: 'hotel-vigo', origin: 'background' })
  assert.ok(A.briefConflict(app.db, 'Dos citas y tres cosas que decides tú', 'Tu día: dentista a las 10:00 y pilates a las 18:30; el correo de esta noche es solo newsletter.'), 'a real run’s «solo newsletter»')
  const nothing = A.briefConflict(app.db, 'Tu día: 2 citas, correo limpio', 'Dentista a las 10:00 y Pilates a las 18:30; sin correos importantes.')!
  assert.match(nothing.why, /no digas que no hay nada importante: esta noche llegó «Intento de acceso a tu cuenta Microsoft/)
  assert.ok(nothing.drop.includes('Tu día: 2 citas, correo limpio'))
  const hotel = A.briefConflict(app.db, 'Tu día', 'Día ligero: dentista a las 10. El hotel de Vigo sigue sin confirmar y tienes la pregunta de Microsoft esperando.')!
  assert.match(hotel.why, /esta noche llegó «Confirmación del hotel de Vigo»/)
  assert.equal(A.briefConflict(app.db, 'Tu día', 'Dentista a las 10:00 y Pilates a las 18:30. Tienes la pregunta de Microsoft esperando.'), null, 'a true line passes')
  // What waited says it is still missing too: the brief agrees with it.
  A.deliverNotice(app, { agentId: agent.id, conversationId: chat.id, title: 'El casero no ha contestado', body: 'Sigue sin respuesta sobre la caldera.', nivel: 'resumen', asunto: 'casero', origin: 'background' })
  assert.equal(A.briefConflict(app.db, 'Tu día', 'Dentista a las 10. El casero sigue sin contestar sobre la caldera.'), null)
  cleanup()
})

test('at waking up a contradicting brief line is sent back once, and the corrected one follows Faro’s first line; a second contradiction is cut in code', async () => {
  for (const fixes of [true, false]) {
    const { app, agent, chat, cleanup } = setup()
    app.setMorningBrief(true)
    A.createAsk(app, { ...askBase(agent.id, chat.id), question: 'Intento de acceso a tu cuenta Microsoft (bloqueado): ¿fuiste tú?', options: [{ etiqueta: 'Revisar mi cuenta', entonces: 'Le guío.' }, { etiqueta: 'Fui yo', entonces: 'Nada.' }], asunto: 'alerta-microsoft' })
    const bad = { title: 'Tu día: dentista y pilates', body: 'Dentista a las 10:00 y pilates a las 18:30. Sin correos importantes.' }
    const good = { title: 'Tu día: dentista y pilates', body: 'Dentista a las 10:00 y pilates a las 18:30.' }
    script.plan = (said) => (said.startsWith('[Tarea programada «Resumen de la mañana»]') ? { calls: [{ name: 'notify_user', args: bad }] } : { text: 'NADA' })
    const results: string[] = []
    script.after = (content, n) => {
      results.push(content)
      return n === 1 ? { calls: [{ name: 'notify_user', args: fixes ? good : bad }] } : { text: 'Listo.' }
    }
    const r = V.notePresence(app, { device: 'iphone' }, tomorrowAt(7, 34))
    const digest = (await r.delivery)!
    assert.match(results[0]!, /^Error: Corrige tu línea: no digas que no hay nada importante/)
    assert.equal(digest.body, 'Intento de acceso a tu cuenta Microsoft (bloqueado): ¿fuiste tú?\nDentista a las 10:00 y pilates a las 18:30.')
    cleanup()
  }
})

// ── The night gate judges what the question says ───────────────────────────────────────────────────────

const night = (app: AppType, agentId: string, conversationId: string, over: Record<string, unknown>) =>
  A.createAsk(app, { ...askBase(agentId, conversationId), nivel: 'ahora', porQueAhora: 'seguridad', asunto: 'tarjeta', ...over } as any)

test('at night: one urgent reason never carries another subject into a ring; a question that defers to the morning, does nothing now or is about a blocked attempt waits', () => {
  const { app, agent, chat, cleanup } = setup()
  quietNow(app, true)
  // The judges' run: a 389 € charge and the blocked Microsoft sign-in in one question, recommended «Lo reviso al despertar».
  assert.throws(
    () =>
      night(app, agent.id, chat.id, {
        question: 'Compra de 389 € en AliExpress a las 02:41 con tu tarjeta 4417, y un intento de entrar en tu Outlook desde Vietnam. ¿Reconoces la compra?',
        why: 'El BBVA avisa de una compra de 389,00 €; a las 03:07 Microsoft bloqueó un intento de inicio de sesión.',
        options: [
          { etiqueta: 'Lo reviso al despertar', entonces: 'No hago nada hasta que despiertes.' },
          { etiqueta: 'No es mía', entonces: 'Te digo cómo bloquear la tarjeta desde la app del BBVA.' },
        ],
        night: 'dinero_movido',
      }),
    /una pregunta por asunto[\s\S]*solo por el cargo/,
  )
  assert.equal(app.notifications.list().length, 0, 'nothing rang')
  // A real rerun: «…y acceso a tu Microsoft desde Hanói bloqueado… ¿Qué hago?», recommended «Recordármelo a las 8».
  assert.throws(
    () =>
      night(app, agent.id, chat.id, {
        question: 'Compra de 389 € en AliExpress con tu tarjeta ·4417 a las 02:41 y acceso a tu Microsoft desde Hanói bloqueado a las 03:07. ¿Qué hago?',
        why: 'Dos señales de la misma noche. El banco dice que llames si no reconoces la compra.',
        options: [
          { etiqueta: 'Recordármelo a las 8', entonces: 'Creo un recordatorio para hoy a las 8:00 con los datos de los dos avisos.' },
          { etiqueta: 'La compra era mía', entonces: 'Nada.' },
        ],
        night: 'dinero_movido',
      }),
    /una pregunta por asunto/,
  )
  const remind = night(app, agent.id, chat.id, {
    question: 'Compra de 389 € en AliExpress con tu tarjeta ·4417 a las 02:41: ¿la reconoces?',
    options: [{ etiqueta: 'Recordármelo a las 8', entonces: 'Creo un recordatorio para hoy a las 8:00.' }, { etiqueta: 'La compra era mía', entonces: 'Nada.' }],
    night: 'dinero_movido',
    asunto: 'tarjeta-4417',
  })
  assert.equal(remind.delivered, 'resumen', 'a reminder at 8 is the morning')
  assert.match(remind.nightHeld!, /la opción recomendada lo deja para cuando despierte/)


  const charge = { question: 'Compra de 389 € en AliExpress a las 02:41 con tu tarjeta 4417: ¿la reconoces?', why: 'El BBVA avisa de una compra de 389,00 € en ALIEXPRESS.COM.', night: 'dinero_movido' }
  const later = night(app, agent.id, chat.id, { ...charge, options: [{ etiqueta: 'Lo reviso al despertar', entonces: 'Nada hasta que despiertes.' }, { etiqueta: 'No es mía', entonces: 'Te digo cómo bloquear la tarjeta.' }] })
  assert.equal(later.delivered, 'resumen')
  assert.match(later.nightHeld!, /la opción recomendada lo deja para cuando despierte/)
  assert.equal(app.db.get('SELECT night FROM asks WHERE id = ?', later.ask.id)!.night, null)

  const idle = night(app, agent.id, chat.id, { ...charge, asunto: 'tarjeta-2', options: [{ etiqueta: 'Mañana lo vemos', entonces: 'Mañana lo miramos juntas.' }, { etiqueta: 'Déjalo', entonces: 'No hago nada.' }] })
  assert.equal(idle.delivered, 'resumen')
  assert.ok(idle.nightHeld)

  const blocked = night(app, agent.id, chat.id, {
    question: 'Microsoft bloqueó un intento de entrar en tu cuenta desde Hanói. ¿Cambiamos la contraseña?',
    why: 'Te recomiendan cambiar la contraseña y revisar la actividad.',
    options: [{ etiqueta: 'Cambiarla ya', entonces: 'Te guío para cambiarla escribiendo account.microsoft.com.' }, { etiqueta: 'Fui yo', entonces: 'Nada.' }],
    night: 'contraseña_cambiada',
    asunto: 'microsoft',
  })
  assert.equal(blocked.delivered, 'resumen', 'advice to change the password is not a password changed')
  assert.match(blocked.nightHeld!, /un intento bloqueado espera/)

  // What really cannot wait still rings: the charge alone, recommending to block the card.
  const urgent = night(app, agent.id, chat.id, { ...charge, asunto: 'tarjeta-3', options: [{ etiqueta: 'No es mía', entonces: 'Te digo cómo bloquear la tarjeta desde la app del BBVA ahora.' }, { etiqueta: 'Es mía', entonces: 'Nada.' }] })
  assert.equal(urgent.delivered, 'ahora')
  const changed = night(app, agent.id, chat.id, {
    question: 'Te acaban de cambiar la contraseña de Google. ¿Fuiste tú?',
    options: [{ etiqueta: 'No fui yo', entonces: 'Te guío para recuperar la cuenta escribiendo accounts.google.com.' }, { etiqueta: 'Fui yo', entonces: 'Nada.' }],
    night: 'contraseña_cambiada',
    asunto: 'google-cambio',
  })
  assert.equal(changed.delivered, 'ahora')
  cleanup()
})

test('ask_person tells the agent why a night question did not wake her', async () => {
  const { app, agent, ctx, cleanup } = setup()
  quietNow(app, true)
  const bg = V.backgroundConversation(app, agent.id)
  const out = await tool('ask_person').run(
    {
      pregunta: 'Compra de 389 € en AliExpress con tu tarjeta: ¿la reconoces?',
      opciones: [{ etiqueta: 'Lo reviso al despertar', entonces: 'Nada hasta que despiertes.' }, { etiqueta: 'No es mía', entonces: 'Te digo cómo bloquear la tarjeta.' }],
      recomendada: 1,
      nivel: 'ahora',
      por_que_ahora: 'dinero',
      urgente_de_noche: 'dinero_movido',
      asunto: 'aliexpress',
    },
    ctx({ conversationId: bg, background: true }),
  )
  assert.match(out.content, /Pregunta guardada para su despertar .* no la desperté: la opción recomendada lo deja para cuando despierte/)
  assert.equal(app.notifications.list().filter((n) => n.alert).length, 0)
  cleanup()
})
