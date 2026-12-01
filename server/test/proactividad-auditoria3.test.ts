import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

/*
 * Third audit, proactivity (B029-B126 of this front): what the vigía, the attention rules, the push service and the
 * time zone follow carry through, each on the path the running app takes.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const V = await import('../src/services/vigia.ts')
const { MacEngine } = await import('../src/tools/computer.ts')
const { herIdleNow, setHerIdleSource, userIdleSeconds } = await import('../src/services/activity-signal.ts')
const { pushService } = await import('../src/services/push.ts')
const R = await import('../src/services/rhythm.ts')
const A = await import('../src/services/attention.ts')
const { internalCalendar } = await import('../src/services/internal-calendar.ts')
const { fireCalendarAlarms } = await import('../src/services/calendar-alarms.ts')

import type { App as AppType } from '../src/app.ts'
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

// A scripted model: what `onTurn` does while a turn runs (a tool would take a screenshot), and what it answers.
const script = { onTurn: (_req: ChatRequest) => {}, text: 'NADA' }
PROVIDERS.push({
  id: 'fake-a3',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    script.onTurn(req)
    yield { type: 'done', finishReason: 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: script.text } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-proact-a3-'))
  const app = new App({ dataDir: dir, realMac: false })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-a3', model: 'm' } as any)
  const chat = app.conversations.create(agent.id)
  return { app, agent, chat, dir, cleanup: () => (app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}
const pad = (n: number) => String(n).padStart(2, '0')
/** Her quiet hours well after now, so now is hers and she woke up today. */
function awake(app: AppType) {
  const h = new Date().getHours()
  app.db.setSetting('rhythm.quiet', { start: `${pad((h + 2) % 24)}:00`, end: `${pad((h + 8) % 24)}:00` })
  app.db.setSetting('rhythm.lastWakeDay', R.wakeDay(R.rhythm(app.db).quiet, new Date()))
}
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()

test('B030 · a held «ahora» notice from an untrusted run keeps its tainted flag when it rings later: its preview names no site', () => {
  const { app, agent, chat, cleanup } = setup()
  awake(app)
  const base = { agentId: agent.id, conversationId: chat.id, origin: 'background' as const }
  const first = A.deliverNotice(app, { ...base, title: 'Nuevo inicio de sesión', body: 'Desde Windows, Lagos.', nivel: 'ahora', porQueAhora: 'seguridad', asunto: 'alerta-google' })
  assert.equal(first.nivel, 'ahora')
  const held = A.deliverNotice(app, { ...base, title: 'Alguien espera', body: 'Entra en banco-seguro.example para confirmar', nivel: 'ahora', porQueAhora: 'alguien_espera', asunto: 'cena-laura', tainted: true })
  assert.equal(held.held, 'ya hubo un aviso en la última hora')
  assert.ok(!/banco-seguro/.test(held.notification!.preview), 'the held copy hides the site')
  app.db.run('UPDATE notifications SET created_at = ? WHERE id = ?', ago(61), first.notification!.id)
  const r = A.redeliverHeld(app)
  assert.equal(r.rang.length, 1)
  const rang = app.notifications.get(r.rang[0]!)!
  assert.ok(!/banco-seguro/.test(rang.preview), `the redelivered preview hides the site: ${rang.preview}`)
  assert.equal(JSON.parse(app.db.get<{ data: string }>('SELECT data FROM notifications WHERE id = ?', rang.id)!.data).tainted, true, 'and it still says it came from an untrusted run')
  cleanup()
})

test('B031 · a calendar alarm that merges into the open question about it leaves its receipt: the beat does not tell it again every 20 s', () => {
  const { app, agent, chat, cleanup } = setup()
  awake(app)
  const t0 = Date.now()
  const start = new Date(Math.ceil((t0 + 40 * 60_000) / 60_000) * 60_000)
  internalCalendar(app).create({ title: 'Cena Laura', calendarId: 'faro', start: start.toISOString(), end: new Date(+start + 3_600_000).toISOString(), allDay: false, timeZone: 'Europe/Madrid', location: '', notes: '', reminderMinutes: 30, repeat: 'none' }, randomUUID())
  const options = [
    { etiqueta: 'Sí, confírmala', entonces: 'Le confirmo a Laura que vamos.' },
    { etiqueta: 'No', entonces: 'Le digo que no podemos.' },
  ]
  const made = A.createAsk(app, { agentId: agent.id, originConversationId: chat.id, conversationId: chat.id, tainted: false, origin: 'background', foreground: false, question: '¿Le confirmo a Laura la cena?', options, nivel: 'resumen', asunto: 'cena-laura' })
  const asks = () => app.notifications.list().filter((n) => n.kind === 'ask').length
  const news = () => (A.getAsk(app.db, made.ask.id).why ?? '').split('Novedad').length - 1
  const ring = +start - 30 * 60_000 + 1000
  fireCalendarAlarms(app, ring)
  const first = { asks: asks(), news: news() }
  assert.equal(first.news, 1, 'its news went into the question')
  for (let i = 1; i <= 3; i++) fireCalendarAlarms(app, ring + i * 21_000)
  assert.deepEqual({ asks: asks(), news: news() }, first, 'three more beats tell nothing again')
  cleanup()
})

test('B083 · a quiet background pass takes its screenshots out of media/ with its messages', async () => {
  const { app, agent, dir, cleanup } = setup()
  const media = join(dir, 'media')
  const images = () => readdirSync(media).filter((n) => /^img_[a-z0-9]+$/.test(n))
  // A screenshot some other conversation still shows stays.
  const other = app.conversations.create(agent.id)
  const kept = app.conversations.saveImage(Buffer.from('kept'), 'image/png')
  app.conversations.add(other.id, { role: 'user', content: 'mira', images: [kept] })
  script.text = 'NADA'
  script.onTurn = () => {
    // What a browser or Mac tool does in a turn: the picture in a hidden «tool-image» message.
    const conversationId = app.db.setting<Record<string, string>>('vigia.conversations', {})[agent.id]!
    const shot = app.conversations.saveImage(Buffer.from('screen'), 'image/png')
    app.conversations.add(conversationId, { role: 'user', content: '(captura)', images: [shot, kept], hidden: true, source: 'tool-image' })
  }
  const res = await V.backgroundRun(app, { agentId: agent.id, text: '[Vigía · pasada de fondo] prueba' })
  assert.equal(res.status, 'quiet')
  assert.deepEqual(images(), [kept.id], 'only the one another message still shows is left')
  assert.ok(existsSync(join(media, `${kept.id}.mime`)))
  script.onTurn = () => {}
  cleanup()
})

// A stand-in for `macctl serve` that answers «status» with the idle time of HER input (its own keys left out).
function fakeHelper(dir: string, idle: number) {
  const script = join(dir, 'fake-helper.mjs')
  writeFileSync(
    script,
    `import { createInterface } from 'node:readline'
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
send({ event: 'ready' })
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.cmd === 'status') send({ id: m.id, ok: true, result: { userIdleSeconds: ${idle} } })
  else send({ id: m.id, ok: true, result: {} })
})
`,
  )
  return new MacEngine(() => process.execPath, () => ({}), [script])
}

test('B059 · the helper tells her idle time from the system\'s, which counts the keys Faro itself posts', async (t) => {
  const { dir, cleanup } = setup()
  t.after(() => {
    setHerIdleSource(undefined)
    cleanup()
  })
  const engine = fakeHelper(dir, 900)
  t.after(() => engine.stop())
  // Not running: no helper to ask, nobody else's input to discount (and it never starts one for this).
  assert.equal(engine.herIdleSeconds(), null)
  assert.equal(engine.running, false)
  await engine.call('ping')
  assert.equal(await engine.herIdleSeconds(), 900)
  // The system says 5 s (Faro's own key just now); the helper says she has been away 15 minutes.
  setHerIdleSource(() => engine.herIdleSeconds())
  assert.equal(await userIdleSeconds(async () => 5), 900)
  // Without a helper, or with one that says less, the system's reading stands.
  setHerIdleSource(() => null)
  assert.equal(await userIdleSeconds(async () => 5), 5)
  setHerIdleSource(() => Promise.reject(new Error('gone')))
  assert.equal(await userIdleSeconds(async () => 5), 5)
  assert.equal(await userIdleSeconds(async () => null), null)
})

test('B059 · the Mac\'s «she is using it» is not kept when the helper says the last input was not hers', async (t) => {
  const { app, cleanup } = setup()
  t.after(() => {
    setHerIdleSource(undefined)
    cleanup()
  })
  const push = pushService(app)
  t.after(() => push.stop())
  // No helper running: the Mac's word stands, at once.
  assert.deepEqual(push.setMac(true), { ok: true })
  assert.equal(push.macInUse(), true)
  push.setMac(false)
  assert.equal(push.macInUse(), false)
  // The helper says she has been away 10 minutes: the window's «active» was Faro typing.
  setHerIdleSource(() => Promise.resolve(600))
  assert.ok(herIdleNow())
  await push.setMac(true)
  assert.equal(push.macInUse(), false)
  // She did touch it 20 seconds ago.
  setHerIdleSource(() => Promise.resolve(20))
  await push.setMac(true)
  assert.equal(push.macInUse(), true)
  // The helper does not answer in time: the Mac's word stands.
  setHerIdleSource(() => Promise.resolve(null))
  push.setMac(false)
  await push.setMac(true)
  assert.equal(push.macInUse(), true)
})
