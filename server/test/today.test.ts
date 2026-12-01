import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { Notifications, Tasks, type ActivityItem } from '../src/services/basics.ts'
import { Agenda, agendaTime, Briefs, doneForYou, followupProblem, isMaintenance, localDate, parseEvents, parseReminders, proposeFollowups, shortTopic, type AgendaRead } from '../src/services/today.ts'
import type { App } from '../src/app.ts'
import { sayIn, setLanguage } from '../src/i18n/index.ts'

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-today-'))
  const db = new Db(dir)
  const ts = new Date().toISOString()
  db.insert('agents', { id: 'agt_main', name: 'Faro', role: 'main', glyph: 'sun', color: '#000', provider: 'x', model: 'y', created_at: ts, updated_at: ts })
  const tasks = new Tasks(db)
  const remembered: { content: string; kind?: string; importance?: number }[] = []
  const app = {
    db,
    tasks,
    notifications: new Notifications(db),
    agents: { main: () => ({ id: 'agt_main' }) },
    memory: { remember: (m: any) => (remembered.push(m), m), list: () => remembered.map((m) => ({ ...m, content: m.content })) },
  } as unknown as App
  return { db, app, tasks, cleanup: () => (db.close(), rmSync(dir, { recursive: true, force: true })) }
}

const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString()

test('brief: normalized, latest of today wins', () => {
  const { db, cleanup } = fresh()
  const briefs = new Briefs(db)
  assert.throws(() => briefs.publish({ agentId: 'agt_main', headline: '  ' }), /titular/)
  briefs.publish({ agentId: 'agt_main', headline: 'Primero' })
  const b = briefs.publish({
    agentId: 'agt_main',
    conversationId: 'cnv_1',
    headline: 'Tres citas y lluvia desde las 17 h',
    agenda: [{ time: '9:30', title: 'Dentista', where: 'Calle Mayor' }, { time: 'Todo el día', title: 'Cumple de Ana' }, { title: '' }],
    needs_you: ['¿Confirmas la comida con Luis?', '', 'a', 'b', 'c'],
    proposals: [{ question: '¿Te recuerdo salir 20 min antes?', action: 'Crear recordatorio' }, { question: 'sin acción' }, { question: '¿Otra?', action: 'x' }, { question: '¿Tercera?', action: 'y' }],
  })
  assert.equal(briefs.today()!.id, b.id)
  assert.deepEqual(b.agenda.map((a) => a.time), ['09:30', 'Todo el día'])
  assert.equal(b.needsYou.length, 3)
  assert.equal(b.proposals.length, 2)
  // Only the first notice of the run that published it is the brief's own.
  assert.equal(briefs.claimNotice('cnv_other'), false)
  assert.equal(briefs.claimNotice('cnv_1'), true)
  assert.equal(briefs.claimNotice('cnv_1'), false)
  cleanup()
})

test('agenda times: one format', () => {
  assert.equal(agendaTime('9:05'), '09:05')
  assert.equal(agendaTime('17h30'), '17:30')
  assert.equal(agendaTime(new Date(2026, 10, 2, 8, 15).toISOString()), '08:15')
  assert.equal(agendaTime('Por la tarde'), 'Por la tarde')
})

test('notifications: 4 alerts a day by default, levels, and the brief never spends the budget', () => {
  const { db, app, cleanup } = fresh()
  const n = app.notifications
  assert.equal(n.budget(), 4)
  // An agent's notice is triaged (it has a level): only what rang that way spends the budget.
  const send = (kind?: 'brief') => n.send({ agentId: null, title: 't', body: 'b', kind, nivel: kind ? undefined : 'ahora' }).alert
  assert.equal(send('brief'), true)
  assert.deepEqual([send(), send(), send(), send(), send()], [true, true, true, true, false])
  assert.equal(send('brief'), true)
  assert.equal(n.send({ agentId: null, title: 't', body: 'b', urgency: 'high' }).alert, true)
  db.setSetting('notifications.level', 'muchos')
  assert.equal(n.budget(), 8)
  db.setSetting('notifications.level', 'raro')
  assert.equal(n.budget(), 4)
  db.setSetting('attention.maxAlertsPerDay', 12)
  assert.equal(n.budget(), 12)
  cleanup()
})

test('proposals: need a question, evidence and benefit; no maintenance; one a day', () => {
  const good = { rule: 'seguimiento', title: 'Preguntar por la entrevista', question: '¿Te pregunto el jueves cómo te fue en la entrevista?', evidence: 'el jueves tengo una entrevista', benefit: 'Que no se le olvide contarlo', instructions: 'Pregúntale', when: inHours(24) }
  const personTexts = ['Oye, el jueves tengo una entrevista en Lima']
  assert.equal(followupProblem(good), undefined)
  assert.equal(followupProblem({ ...good, evidence: '' }), 'sin evidence')
  assert.equal(followupProblem({ ...good, question: `¿${'muy '.repeat(30)}larga?` }), 'pregunta demasiado larga')
  assert.equal(followupProblem({ ...good, question: 'Preguntarle cómo le fue' }), 'no es una pregunta')
  assert.equal(followupProblem({ ...good, when: inHours(-1) }), 'fecha inválida')
  assert.equal(followupProblem({ ...good, title: 'Ofrecer limpieza de disco en la Mac' }), 'mantenimiento')
  for (const t of ['¿Libero espacio en tu disco mañana?', 'Actualizar las apps de la Mac', '¿Reviso tus plugins?', 'Ofrecer ayuda']) assert.ok(isMaintenance(t), t)
  for (const t of ['¿Te recuerdo la cita con el dentista?', '¿Actualizo tu lista de la compra?', '¿Te pregunto cómo fue la visita al faro?']) assert.ok(!isMaintenance(t), t)

  const { app, tasks, cleanup } = fresh()
  const bad = { ...good, title: 'Ofrecer limpieza de disco' }
  assert.equal(proposeFollowups(app, { agentId: 'agt_main', followups: [bad, good, { ...good, title: 'Otra' }], tainted: false, mode: 'observe', personTexts }), 1)
  const [task] = tasks.list()
  assert.equal(task!.title, 'Preguntar por la entrevista')
  assert.equal(task!.question, good.question)
  assert.equal(task!.createdBy, 'suggested')
  assert.equal(task!.enabled, false)
  assert.match(task!.instructions, /Por qué: el jueves tengo una entrevista/)
  assert.equal(proposeFollowups(app, { agentId: 'agt_main', followups: [good], tainted: false, mode: 'observe', personTexts }), 0)
  assert.equal(tasks.list().length, 1)
  cleanup()
})

test('done for you: human sentences, no plumbing, reflections of a day merged', () => {
  const at = (min: number) => new Date(2026, 1, 10, 12, -min).toISOString()
  const item = (kind: string, title: string, detail: Record<string, unknown> = {}, min = 0): ActivityItem => ({ id: `act_${title}`, agentId: null, kind, title, detail, createdAt: at(min) })
  const done = doneForYou([
    item('plugin', 'Creó el plugin «Dados»'),
    item('memory', 'Faro reflexionó: 2 recuerdo(s)', {}, 1),
    item('memory', 'Faro reflexionó: 1 recuerdo(s), perfil actualizado', { learned: 1 }, 2),
    item('action', 'Pulsar w0/0/1 en Calculator', { tool: 'mac_press' }, 3),
    item('delegation', 'Le pidió a Investigador: algo', {}, 4),
    item('task', 'Hizo «Resumen de la mañana»', {}, 5),
    item('action', 'Recordatorio «Comprar pan»', { tool: 'reminder_create' }, 6),
    item('task', 'Hizo «Revisar gastos»', {}, 7),
  ])
  assert.deepEqual(done.map((d) => d.text), ['Aprendí 3 cosas sobre ti', 'Te preparé el resumen de la mañana', 'Te puse el recordatorio «Comprar pan»'])
  assert.deepEqual(done.map((d) => d.kind), ['memory', 'task', 'reminder'])
  const midnight = [0, -1].map((min) => ({ ...item('memory', 'Faro reflexionó: 1 recuerdo(s)'),
    createdAt: new Date(2026, 1, 10, 0, min).toISOString() }))
  assert.deepEqual(doneForYou(midnight).map(row => row.text), ['Aprendí algo nuevo sobre ti', 'Aprendí algo nuevo sobre ti'])

  assert.equal(doneForYou([item('memory', 'Faro reflexionó: 1 recuerdo(s)')])[0]!.text, 'Aprendí algo nuevo sobre ti')
  // A send nobody could confirm (its app hung) is said as tried, in her language; one it cannot say so is left out.
  const unsure = [
    item('action', 'Enviar mensaje a Ana', { tool: 'imessage_send', uncertain: true }),
    item('action', 'Enviar correo a Luis: «Cena»', { tool: 'mail_send', uncertain: true }, 1),
    item('action', 'Usar «crear_tarea» en Linear', { tool: 'mcp__linear__crear_tarea', uncertain: true }, 2),
    item('action', 'Recordatorio «Pan»', { tool: 'reminder_create', uncertain: true }, 3),
  ]
  assert.deepEqual(doneForYou(unsure, 5).map((d) => d.text), ['Intenté escribirle a Ana, sin confirmar', 'Intenté enviarle un correo a Luis, sin confirmar', 'Intenté usar Linear: crear_tarea, sin confirmar'])
  setLanguage('en')
  try {
    assert.deepEqual(doneForYou([item('action', 'Send a message to Ana', { tool: 'imessage_send', uncertain: true })]).map((d) => d.text), ['I tried to message Ana, not confirmed'])
  } finally {
    setLanguage('auto')
  }
})

test('done for you in her language: a row says what was done in the language she reads now, whichever one wrote it', () => {
  const at = (min: number) => new Date(2026, 1, 10, 12, -min).toISOString()
  let k = 0
  const item = (kind: string, title: string, detail: Record<string, unknown> = {}): ActivityItem => ({ id: `act_${++k}`, agentId: null, kind, title, detail, createdAt: at(k) })
  // What the activity log keeps, as Faro wrote it in Spanish and in English (titles are stored once, in the language
  // of that moment: she may have changed it since).
  const written = (lang: 'es' | 'en') => {
    const es = lang === 'es'
    return [
      item('task', es ? 'Hizo «Buscar la maleta de cabina»' : 'Did “Buscar la maleta de cabina”'),
      item('task', es ? 'Hizo «Resumen de la mañana»' : 'Did “Resumen de la mañana”'),
      item('task', es ? 'Programó "Buscar la maleta de cabina"' : 'Scheduled “Buscar la maleta de cabina”'),
      // A payment leaves two rows, as tools/browser.ts writes them: the reservation (no payment yet, it says nothing)
      // and the press of the pay button. A row kept before it carried the amount names it only in its title.
      item('payment', sayIn(lang, 'browserTools.autorizadoTofixedCurrencyEn', { toFixed: '54.90', currency: 'EUR', domain: 'almacenesdelsur.example' }), { ledgerId: 'pay_1' }),
      item('payment', sayIn(lang, 'browserTools.pagoTofixedCurrencyEn', { toFixed: '54.90', currency: 'EUR', merchant: 'Almacenes del Sur' }), { ledgerId: 'pay_1' }),
      // One written now carries what was paid and where: the site she paid, not the name the agent gave the shop.
      item('payment', sayIn(lang, 'browserTools.pagoTofixedCurrencyEn', { toFixed: '12.00', currency: 'USD', merchant: 'Tienda del Puerto' }), { ledgerId: 'pay_2', status: 'submitted', amountCents: 1200, currency: 'USD', merchant: 'Tienda del Puerto', domain: 'tiendadelpuerto.example' }),
      item('credentials', es ? 'Usó la cuenta Banco Sur en banco.example' : 'Used the account Banco Sur on banco.example'),
      item('action', es ? 'Crear el evento «Cena con Ana»' : 'Create the event “Cena con Ana”', { tool: 'calendar_create_event' }),
      item('action', es ? 'Crear el recordatorio «Comprar pan»' : 'Create the reminder “Comprar pan”', { tool: 'reminder_create' }),
      item('action', es ? 'Enviar mensaje a Ana' : 'Send a message to Ana', { tool: 'imessage_send' }),
      item('action', es ? 'Crear una imagen' : 'Create an image', { tool: 'image_generate' }),
      item('action', es ? 'Enviar correo a Luis: «Cena»' : 'Send an email to Luis: “Cena”', { tool: 'mail_send' }),
      item('action', es ? 'Borrador para Luis: «Cena»' : 'Draft for Luis: “Cena”', { tool: 'mail_draft' }),
      item('action', es ? 'Crear nota «Ideas»' : 'Create note “Ideas”', { tool: 'notes_create' }),
      item('action', es ? 'Ejecutar el atajo «Luces»' : 'Run the shortcut “Luces”', { tool: 'shortcuts_run' }),
      item('action', es ? 'Usar «crear_tarea» en Linear' : 'Use “crear_tarea” on Linear', { tool: 'mcp__linear__crear_tarea' }),
    ]
  }
  const english = [
    'I did “Buscar la maleta de cabina”',
    'I prepared your morning summary',
    'I scheduled “Buscar la maleta de cabina”',
    'I paid €54.90 at Almacenes del Sur',
    'I paid $12.00 at tiendadelpuerto.example',
    'I signed in to banco.example with your account',
    'I added “Cena con Ana” to your calendar',
    'I set the reminder “Comprar pan” for you',
    'I messaged Ana',
    'I made you an image',
    'I emailed Luis',
    'I left you a draft for Luis',
    'I created the note “Ideas”',
    'I ran the shortcut “Luces”',
    'I used Linear: crear_tarea',
  ]
  const spanish = [
    'Hice «Buscar la maleta de cabina»',
    'Te preparé el resumen de la mañana',
    'Programé «Buscar la maleta de cabina»',
    'Pagué 54,90\u00a0€ en Almacenes del Sur',
    'Pagué 12,00\u00a0US$ en tiendadelpuerto.example',
    'Entré en banco.example con tu cuenta',
    'Añadí «Cena con Ana» a tu calendario',
    'Te puse el recordatorio «Comprar pan»',
    'Le escribí a Ana',
    'Te hice una imagen',
    'Le envié un correo a Luis',
    'Te dejé un borrador para Luis',
    'Creé la nota «Ideas»',
    'Ejecuté el atajo «Luces»',
    'Usé Linear: crear_tarea',
  ]
  const learned = (n: number, profile = false) => item('memory', 'Faro reflexionó', { learned: n, profile })
  setLanguage('en')
  try {
    for (const lang of ['es', 'en'] as const) assert.deepEqual(doneForYou(written(lang), 20).map((d) => d.text), english, `written in ${lang}, read in English`)
    assert.equal(doneForYou([learned(1)])[0]!.text, 'I learned something new about you')
    assert.equal(doneForYou([learned(3)])[0]!.text, 'I learned 3 things about you')
    assert.equal(doneForYou([learned(0, true)])[0]!.text, 'I updated what I know about you')
    // What has no name falls back to plain words in her language too.
    assert.deepEqual(doneForYou([item('action', 'Evento', { tool: 'calendar_create_event' }), item('action', 'Borrador', { tool: 'mail_draft' }), item('action', 'Nota', { tool: 'notes_create' })]).map((d) => d.text), ['I added an event to your calendar', 'I left you a draft for your email', 'I created a note'])
  } finally {
    setLanguage('auto')
  }
  for (const lang of ['es', 'en'] as const) assert.deepEqual(doneForYou(written(lang), 20).map((d) => d.text), spanish, `written in ${lang}, read in Spanish`)
  assert.equal(doneForYou([learned(3)])[0]!.text, 'Aprendí 3 cosas sobre ti')
  assert.equal(doneForYou([learned(0, true)])[0]!.text, 'Puse al día lo que sé de ti')
  assert.deepEqual(doneForYou([item('action', 'Evento', { tool: 'calendar_create_event' }), item('action', 'Nota', { tool: 'notes_create' })]).map((d) => d.text), ['Añadí un evento a tu calendario', 'Creé una nota'])
})

test('working line: a short topic from what the person asked, whole words, no ellipsis', () => {
  assert.equal(shortTopic('¿Cuál es el precio de la onza de oro hoy?'), 'Precio de la onza de oro')
  assert.equal(shortTopic('busca el precio del oro'), 'Precio del oro')
  assert.equal(shortTopic('Oye, ¿me puedes buscar vuelos baratos a Lima para diciembre?'), 'Vuelos baratos a Lima')
  assert.equal(shortTopic('Recuérdame mañana a las 9 llamar al dentista'), 'Recuérdame mañana a las 9 llamar')
  // A bracket the name opened keeps its closing one; a stray one goes, and a name cut inside a bracket ends before it.
  assert.equal(shortTopic('Casa (tablero)'), 'Casa (tablero)')
  assert.equal(shortTopic('Precio del oro (hoy).'), 'Precio del oro (hoy)')
  assert.equal(shortTopic('Vuelos a Lima)'), 'Vuelos a Lima')
  assert.equal(shortTopic('Reunión del equipo de diseño (producto y marketing)'), 'Reunión del equipo de diseño')
  assert.equal(shortTopic('f…'), undefined)
  assert.equal(shortTopic('https://fortune.com/2026/11/02/gold'), undefined)
  for (const t of ['Dime qué tiempo hará el fin de semana en Madrid y si conviene llevar paraguas', 'Resume este artículo larguísimo sobre economía']) {
    const topic = shortTopic(t)!
    assert.ok(topic.length <= 32 && !topic.includes('…'), topic)
    assert.ok(t.toLowerCase().includes(topic.toLowerCase()), topic)
  }
})

test('agenda: calendar and reminder output, overdue collapsed, cached five minutes', async () => {
  const day = localDate()
  const events = parseEvents(`${day}T10:00:00 | Dentista | Casa | Calle Mayor 3\n${day}T00:00:00 | Cumple de Ana | Casa | missing value\nbasura`)
  assert.equal(events.length, 2)
  assert.equal(events[0]!.where, 'Calle Mayor 3')
  assert.equal(events[1]!.allDay, true)
  assert.equal(events[1]!.where, undefined)
  const reminders = parseReminders(`2020-01-01T09:00:00 | Viejo\n2020-01-02T09:00:00 | Más viejo\n${day}T18:00:00 | Comprar pan`)
  assert.equal(reminders[0]!.overdue, true)
  assert.equal(reminders[0]!.title, '2 recordatorios vencidos')
  assert.equal(reminders[1]!.title, 'Comprar pan')

  let calls = 0
  const value: AgendaRead = { items: events, permission: 'granted' }
  const cached = new Agenda(async () => (calls++, value))
  assert.equal((await cached.read()).value, value)
  await cached.read()
  assert.equal(calls, 1)
  await cached.read({ refresh: true })
  assert.equal(calls, 2)

  // A slow Calendar answers "pending" instead of holding the screen.
  let release!: () => void
  const slow = new Agenda(() => new Promise((r) => (release = () => r(value))))
  const first = await slow.read({ waitMs: 10 })
  assert.equal(first.pending, true)
  release()
  await new Promise((r) => setTimeout(r, 5))
  assert.equal((await slow.read({ waitMs: 10 })).value, value)
})
