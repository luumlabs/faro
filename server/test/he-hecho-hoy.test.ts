import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * «He hecho» is today's log (services/today.ts doneToday), not «the last three things of any day»:
 *   - only what happened today, newest first, as many as the day had (the page folds them);
 *   - what repeats is said once: every sign-in of the day is one line that names the sites, the same task done
 *     several times is one line that says how many, and what the day's reflections learned is one «Aprendí…»;
 *   - a line still leads to the conversation it happened in when all it stands for happened there.
 * And an answer that waited in a chat names that chat in /api/today, so its line can say where.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { setLanguage } = await import('../src/i18n/index.ts')
const { doneToday, todayView, SAID_TOOLS } = await import('../src/services/today.ts')
const { answerThread } = await import('../src/services/notices.ts')

type Item = { id: string; agentId: string | null; kind: string; title: string; detail: Record<string, unknown>; createdAt: string }
const NOON = new Date(2026, 10, 23, 12, 0, 0)
let n = 0
/** An activity row `minAgo` minutes before noon of the day under test (newest first is the caller's job). */
const row = (kind: string, title: string, minAgo: number, detail: Record<string, unknown> = {}): Item => ({ id: `act_${++n}`, agentId: 'agt_1', kind, title, detail, createdAt: new Date(NOON.getTime() - minAgo * 60_000).toISOString() })
const texts = (items: Item[]) => doneToday(items, NOON).map((d) => d.text)

test('only what happened today, newest first, and more than three', () => {
  setLanguage('es')
  const items = [
    row('task', 'Hizo «Preparar la maleta»', 5),
    row('action', 'Crear evento «Salir hacia Barajas»', 20, { tool: 'calendar_create_event' }),
    row('action', 'Crear recordatorio «Llevar el pasaporte»', 30, { tool: 'reminder_create' }),
    row('task', 'Hizo «Revisar las facturas del mes»', 50),
    row('action', 'Enviar mensaje a Lucía', 70, { tool: 'imessage_send' }),
    // Yesterday evening: not today's log.
    row('task', 'Hizo «Ordenar el correo»', 14 * 60),
  ]
  assert.deepEqual(texts(items), ['Hice «Preparar la maleta»', 'Añadí «Salir hacia Barajas» a tu calendario', 'Te puse el recordatorio «Llevar el pasaporte»', 'Hice «Revisar las facturas del mes»', 'Le escribí a Lucía'])
  // A raw step (a click, a command) is still not said, and an empty day says nothing.
  assert.deepEqual(texts([row('action', 'Clic en «Pagar»', 3, { tool: 'browser_click' })]), [])
  assert.deepEqual(texts([]), [])
})

test('every sign-in of the day is one line that names the sites', () => {
  setLanguage('es')
  const one = [row('credentials', 'Usó tu cuenta en alisios.example', 10)]
  assert.deepEqual(texts(one), ['Entré en alisios.example con tu cuenta'])
  const two = [row('credentials', 'Usó tu cuenta en alisios.example', 10), row('task', 'Hizo «Check-in»', 12), row('credentials', 'Usó tu cuenta en luzdelestrecho.example', 40)]
  assert.deepEqual(texts(two), ['Entré con tu cuenta en 2 sitios: alisios.example y luzdelestrecho.example', 'Hice «Check-in»'])
  // The same site twice is one site; more than three are counted, not listed.
  const many = ['a.example', 'b.example', 'a.example', 'c.example', 'd.example', 'e.example'].map((site, i) => row('credentials', `Usó tu cuenta en ${site}`, 10 + i))
  assert.deepEqual(texts(many), ['Entré con tu cuenta en 5 sitios: a.example, b.example, c.example y 2 más'])
  setLanguage('en')
  assert.deepEqual(texts(many), ['I signed in with your account to 5 sites: a.example, b.example, c.example, and 2 more'])
  setLanguage('es')
})

test('the same thing done several times is one line that says how many, at the time of the last', () => {
  setLanguage('es')
  const items = [row('task', 'Hizo «Revisar las finanzas»', 5), row('task', 'Hizo «Buscar vuelos»', 15), row('task', 'Hizo «Revisar las finanzas»', 65), row('task', 'Hizo «Revisar las finanzas»', 125)]
  const done = doneToday(items, NOON)
  assert.deepEqual(done.map((d) => d.text), ['Hice «Revisar las finanzas» · 3 veces', 'Hice «Buscar vuelos»'])
  assert.equal(done[0]!.at, items[0]!.createdAt)
  setLanguage('en')
  assert.equal(doneToday(items, NOON)[0]!.text, 'I did “Revisar las finanzas” · 3 times')
  setLanguage('es')
})

test('what reaches outside is never a count: two payments, two messages, two events are two lines each', () => {
  setLanguage('es')
  const pay = (min: number) => row('payment', 'Pago', min, { status: 'submitted', amountCents: 5490, currency: 'EUR', merchant: 'Almacenes del Sur', domain: 'almacenesdelsur.example' })
  const items = [
    pay(5),
    pay(9),
    row('action', 'Enviar mensaje a Lucía', 12, { tool: 'imessage_send' }),
    row('action', 'Enviar mensaje a Lucía', 14, { tool: 'imessage_send' }),
    row('action', 'Crear evento «Dentista»', 20, { tool: 'calendar_create_event' }),
    row('action', 'Crear evento «Dentista»', 21, { tool: 'calendar_create_event' }),
    row('action', 'Enviar mensaje a Ana', 30, { tool: 'imessage_send', uncertain: true }),
    row('action', 'Enviar mensaje a Ana', 31, { tool: 'imessage_send', uncertain: true }),
  ]
  const done = texts(items).map((t) => t.replace(/\u00a0/g, ' '))
  assert.deepEqual(done, [
    'Pagué 54,90 € en almacenesdelsur.example',
    'Pagué 54,90 € en almacenesdelsur.example',
    'Le escribí a Lucía',
    'Le escribí a Lucía',
    'Añadí «Dentista» a tu calendario',
    'Añadí «Dentista» a tu calendario',
    'Intenté escribirle a Ana, sin confirmar',
    'Intenté escribirle a Ana, sin confirmar',
  ])
})

test("what the day's reflections learned is one line, wherever they fall among the rest", () => {
  setLanguage('es')
  const items = [row('memory', 'Reflexión', 5, { learned: 3 }), row('task', 'Hizo «Check-in»', 30), row('memory', 'Reflexión', 60, { learned: 2 }), row('memory', 'Reflexión', 90, { learned: 0, profile: true })]
  const done = doneToday(items, NOON)
  assert.deepEqual(done.map((d) => d.text), ['Aprendí 5 cosas sobre ti', 'Hice «Check-in»'])
  assert.deepEqual(done[0]!.parts, [items[0]!.id, items[2]!.id, items[3]!.id])
})

test('a merged line leads to a conversation only when all it stands for happened there', () => {
  setLanguage('es')
  const same = [row('task', 'Hizo «Revisar»', 5, { conversationId: 'cnv_a' }), row('task', 'Hizo «Revisar»', 50, { conversationId: 'cnv_a' })]
  assert.equal(doneToday(same, NOON)[0]!.conversationId, 'cnv_a')
  const mixed = [row('task', 'Hizo «Revisar»', 5, { conversationId: 'cnv_a' }), row('task', 'Hizo «Revisar»', 50, { conversationId: 'cnv_b' })]
  assert.equal(doneToday(mixed, NOON)[0]!.conversationId, undefined)
  const logins = [row('credentials', 'Usó tu cuenta en a.example', 5, { conversationId: 'cnv_a' }), row('credentials', 'Usó tu cuenta en b.example', 9, { conversationId: 'cnv_b' })]
  assert.equal(doneToday(logins, NOON)[0]!.conversationId, undefined)
})

test('a very long day is cut to what a page can hold, newest first', () => {
  setLanguage('es')
  const items = Array.from({ length: 80 }, (_, i) => row('task', `Hizo «Tarea ${i}»`, i))
  const done = doneToday(items, NOON)
  assert.equal(done.length, 40)
  assert.equal(done[0]!.text, 'Hice «Tarea 0»')
})

test('/api/today sends today’s log, and names the chat of an answer that waited there', async () => {
  setLanguage('es')
  const dir = mkdtempSync(join(tmpdir(), 'faro-hecho-hoy-'))
  const app = new App({ dataDir: dir })
  try {
    const agent = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'm', reasoning: 'off' })
    const chat = app.conversations.create(agent.id, 'chat', 'Viaje a Tenerife')
    const secret = app.conversations.create(agent.id, 'chat', 'Lo que nadie ve', true)
    for (let i = 0; i < 6; i++) app.activity.add(agent.id, 'task', `Hizo «Tarea ${i}»`, { conversationId: chat.id })
    const old = app.activity.add(agent.id, 'task', 'Hizo «Lo de ayer»', { conversationId: chat.id })
    app.db.run('UPDATE activity SET created_at = ? WHERE id = ?', new Date(Date.now() - 36 * 3_600_000).toISOString(), old.id)
    app.notifications.send({ agentId: agent.id, kind: 'reply', title: 'Faro terminó', body: 'Ya hice el check-in.', conversationId: chat.id, thread: answerThread(chat.id) })
    app.notifications.send({ agentId: agent.id, kind: 'reply', title: 'Faro terminó', body: 'Tu respuesta está lista.', conversationId: secret.id, thread: answerThread(secret.id) })
    app.notifications.send({ agentId: agent.id, title: 'Tu vuelo sale mañana', body: 'A las 9:40.', conversationId: chat.id })

    const today = await todayView(app)
    // Faro does not read her calendar here (she never said yes): the page must not call an unread day «free».
    assert.equal(today.calendarPermission, 'off')
    assert.equal(today.done.length, 6, 'all of today, not the last three')
    assert.ok(!today.done.some((d: any) => /Lo de ayer/.test(d.text)))
    assert.deepEqual(SAID_TOOLS.includes('calendar_create_event'), true)
    const byBody = (body: string) => today.notifications.find((x: any) => x.body === body) as any
    assert.equal(byBody('Ya hice el check-in.').chat, 'Viaje a Tenerife')
    // Nothing of an incognito chat leaves it, its name included; a notice that is not an answer names no chat.
    assert.equal(byBody('Tu respuesta está lista.').chat, undefined)
    assert.equal(byBody('A las 9:40.').chat, undefined)
  } finally {
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the inbox is asked of the table: a busy day of answers never pushes a notice out, and what she saw before today is gone', async () => {
  setLanguage('es')
  const dir = mkdtempSync(join(tmpdir(), 'faro-bandeja-'))
  const app = new App({ dataDir: dir })
  try {
    const agent = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'm', reasoning: 'off' })
    const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString()
    const put = (title: string, hoursAgo: number, o: { kind?: string; read?: boolean; seenHoursAgo?: number } = {}) => {
      const n = app.notifications.send({ agentId: agent.id, title, body: 'x', kind: o.kind as any })
      app.db.run('UPDATE notifications SET created_at = ?, read = ?, seen_at = ? WHERE id = ?', at(hoursAgo), o.read ? 1 : 0, o.seenHoursAgo === undefined ? null : at(o.seenHoursAgo), n.id)
      return n.id
    }
    const early = put('La luz viene más cara', 9)
    // Seventy read rows after it: before, the page looked only at the newest sixty rows of any kind.
    for (let i = 0; i < 70; i++) put(`Respuesta ${i}`, 8 - i / 100, { kind: 'reply', read: true })
    const seenNow = put('Lo vio hace un minuto', 1, { seenHoursAgo: 0.01 })
    put('Lo vio anteayer', 40, { seenHoursAgo: 39 })
    put('De hace una semana', 7 * 24)
    put('El resumen', 2, { kind: 'brief' })
    put('Mientras dormías', 2, { kind: 'digest' })
    const today = await todayView(app)
    assert.deepEqual(today.notifications.map((n: any) => n.id), [seenNow, early])
  } finally {
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

