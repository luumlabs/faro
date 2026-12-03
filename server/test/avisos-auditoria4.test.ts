import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { Db, MIGRATIONS } = await import('../src/db.ts')
const { listBackups } = await import('../src/services/backups.ts')
const { Tasks } = await import('../src/services/basics.ts')
const { exportData } = await import('../src/gate/privacy.ts')
const { internalCalendar } = await import('../src/services/internal-calendar.ts')
const { calendarAlarms, fireCalendarAlarms } = await import('../src/services/calendar-alarms.ts')
const { upcomingNotices, reminderStandIn, MATERIAL_CHANGE } = await import('../src/services/notices.ts')
const { PushService, approvalLockText } = await import('../src/services/push.ts')
const { dayOf, recordPresence, learnedRhythm, rhythm } = await import('../src/services/rhythm.ts')
const { followZone, resetZone } = await import('../src/services/zone.ts')
const { createAsk, answerAsk, sendDigest, deliverNotice } = await import('../src/services/attention.ts')
const { recordProposal } = await import('../src/services/automations.ts')
const { setLanguage } = await import('../src/i18n/index.ts')
function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-avisos-a4-'))
  const app = new App({ dataDir: dir, realMac: false })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'fake' })
  t.after(async () => { if (app.db.raw.isOpen) await app.stop(); rmSync(dir, { recursive: true, force: true }); setLanguage('es') })
  return { app, agent, dir }
}
const allDay = (day: string, zone = 'America/New_York') => ({ title: 'All-day appointment', start: day, end: new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10), timeZone: zone, allDay: true, calendarId: 'faro', location: '', notes: '', repeat: 'none', reminderMinutes: 0 })

test('C008: all-day alarm wakes in its event zone across DST; late Mac and phone agree', t => {
  const { app } = fixture(t)
  app.db.setSetting('rhythm.quiet', { start: '23:00', end: '09:15' })
  internalCalendar(app).create(allDay('2030-03-10'), randomUUID()) // New York changes to daylight time
  const from = Date.parse('2030-03-10T00:00:00Z'), at = Date.parse('2030-03-10T13:15:00Z')
  const [alarm] = calendarAlarms(app, from, from + 86400000)
  assert.equal(alarm!.at, at)
  assert.equal(Date.parse(upcomingNotices(app, new Date(from)).find(n => n.key === alarm!.key)!.at), at + 60000)
  assert.equal(fireCalendarAlarms(app, Date.parse('2030-03-10T05:01:00Z')), 0, 'no midnight alarm')
  assert.equal(fireCalendarAlarms(app, Date.parse('2030-03-10T22:00:00Z')), 1, 'still useful at 18:00')
  assert.equal(fireCalendarAlarms(app, Date.parse('2030-03-10T22:01:00Z')), 0)
})

test('C008: an unhandled all-day alarm expires at its civil end, not five minutes after midnight', t => {
  const { app } = fixture(t)
  internalCalendar(app).create({ ...allDay('2030-11-03'), reminderMinutes: 30 }, randomUUID())
  const [alarm] = calendarAlarms(app, Date.parse('2030-11-03T00:00:00Z'), Date.parse('2030-11-04T00:00:00Z'))
  assert.equal(alarm!.at, Date.parse('2030-11-03T12:00:00Z'), '07:30 wake minus 30 minutes, EST')
  assert.equal(alarm!.expires, Date.parse('2030-11-04T05:00:00Z'))
  assert.equal(fireCalendarAlarms(app, alarm!.expires), 0)
})

test('C086: note/location edits do not repeat a received alarm; moving its alarm does', t => {
  const { app } = fixture(t)
  const cal = internalCalendar(app)
  const start = new Date(Date.now() + 3600000)
  const draft = { ...allDay('2030-01-01', 'UTC'), allDay: false, start: start.toISOString(), end: new Date(+start + 3600000).toISOString(), reminderMinutes: 30 }
  const event = cal.create(draft, randomUUID())
  const before = calendarAlarms(app, +start - 3600000, +start)[0]!
  assert.equal(fireCalendarAlarms(app, before.at + 1000), 1)
  const edited = cal.update({ ...event, ...draft, notes: 'changed notes', location: 'Another room' })
  const after = calendarAlarms(app, +start - 3600000, +start)[0]!
  assert.equal(after.key, before.key)
  assert.equal(fireCalendarAlarms(app, before.at + 60000), 0)
  cal.update({ ...edited, ...draft, reminderMinutes: 20 })
  const moved = calendarAlarms(app, +start - 3600000, +start)[0]!
  assert.notEqual(moved.key, before.key)
  assert.equal(fireCalendarAlarms(app, moved.at + 1000), 1)
})

test('C024: only explicit reminders have stand-ins in either language; conditional and legacy tasks still run', t => {
  const { app, agent } = fixture(t)
  const from = new Date(), at = new Date(+from + 3600000).toISOString()
  const texts = ['Mira el precio y avísame solo si baja de 100', 'Revisa el correo; notifica solo si es importante', 'Comprueba la copia; notifica solo si falla', 'Resume noticias; dime lo importante', 'Check the price and notify me only if it drops', 'Remind me to call mom']
  const legacy = texts.map(title => app.tasks.create({ agentId: agent.id, title, instructions: `${title}\n${MATERIAL_CHANGE}`, schedule: { type: 'once', at } }))
  for (const task of legacy) assert.equal(reminderStandIn(app, task.id), undefined)
  const explicit = app.tasks.create({ agentId: agent.id, title: 'Call mom', instructions: 'Remind me to call mom', schedule: { type: 'once', at }, reminder: true })
  assert.deepEqual(upcomingNotices(app, from).filter(n => n.kind === 'reminder').map(n => n.key), [reminderStandIn(app, explicit.id)])
  assert.equal(app.tasks.due(new Date(Date.parse(at) + 1)).length, texts.length + 1)
  assert.equal(exportData(app.db).tasks.find(x => x.id === explicit.id)!.reminder, true)
  app.tasks.update(explicit.id, { title: 'New name' })
  assert.equal(app.tasks.get(explicit.id).reminder, true)
})

test('C024: migration leaves legacy execution intact and reopening the database keeps explicit intent', t => {
  // Materialize the exact older schema. Rolling columns out of the current database would leave
  // indexes, constraints and later tables that no historical installation could have had.
  const dir = mkdtempSync(join(tmpdir(), 'faro-legacy-reminder-'))
  const restoreDir = mkdtempSync(join(tmpdir(), 'faro-reminder-backup-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(restoreDir, { recursive: true, force: true }) })
  const at = MIGRATIONS.findIndex(m => m.includes('ALTER TABLE tasks ADD COLUMN reminder'))
  assert.ok(at > 0)
  const raw = new DatabaseSync(join(dir, 'faro.db'))
  const due = '2030-07-15T09:00:00.000Z'
  try {
    raw.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    raw.prepare('INSERT INTO schema_version VALUES (?)').run(at)
    for (const migration of MIGRATIONS.slice(0, at)) raw.exec(migration)
    raw.prepare("INSERT INTO agents(id,name,role,glyph,color,provider,model,created_at,updated_at) VALUES('a','Faro','main','x','blue','fake','fake',?,?)").run(due, due)
    raw.prepare("INSERT INTO tasks(id,agent_id,title,instructions,schedule,next_run_at,enabled,created_at,updated_at) VALUES('old','a','Old reminder','Synthetic reminder',?,?,1,?,?)")
      .run(JSON.stringify({ type: 'daily', time: '09:00' }), due, due, due)
  } finally { raw.close() }
  const restored = new Db(dir)
  try {
    const tasks = new Tasks(restored), old = tasks.get('old')
    assert.deepEqual([old.reminder, old.enabled, old.nextRunAt, old.assignmentState], [false, true, due, null])
    assert.deepEqual(restored.all('PRAGMA foreign_key_check'), [])
    tasks.update(old.id, { reminder: true })
    assert.equal(tasks.get(old.id).reminder, true)
  } finally { restored.close() }
  const reopened = new Db(dir)
  try { assert.equal(new Tasks(reopened).get('old').reminder, true) } finally { reopened.close() }

  const copy = listBackups(dir).find(b => b.name.endsWith(`-antes-v${at + 1}.db`))
  assert.ok(copy)
  copyFileSync(copy.file, join(restoreDir, 'faro.db'))
  const backedUp = new Db(restoreDir)
  try {
    const old = new Tasks(backedUp).get('old')
    assert.deepEqual([old.reminder, old.enabled, old.nextRunAt], [false, true, due])
    assert.deepEqual(backedUp.all('PRAGMA foreign_key_check'), [])
  } finally { backedUp.close() }
})

test('C106=C111: a delayed active report cannot overwrite a newer lock or acquire a new timestamp', async t => {
  const { app } = fixture(t)
  let resolve!: (idle: number | null) => void, clock = Date.now()
  const push = new PushService(app, { clock: () => clock, herIdle: () => new Promise(r => { resolve = r }) })
  t.after(() => push.stop())
  const pending = push.setMac(true)
  push.setMac(false)
  resolve(null); await pending
  assert.equal(push.macInUse(), false)
  const old = push.setMac(true)
  clock += 151000; resolve(0); await old
  assert.equal(push.macInUse(), false, 'the helper did not make an old report fresh')
})

test('C048: travel discards old-zone learning immediately and manual hours survive', t => {
  const { app } = fixture(t)
  const saved = process.env.TZ
  t.after(() => { if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved; resetZone() })
  process.env.TZ = 'Europe/Madrid'; resetZone()
  const now = new Date()
  for (let i = 8; i >= 1; i--) {
    const evening = new Date(now); evening.setDate(evening.getDate() - i); evening.setHours(22, 30, 0, 0)
    const morning = new Date(evening); morning.setDate(morning.getDate() + 1); morning.setHours(7, 0, 0, 0)
    recordPresence(app.db, 'fake', evening); recordPresence(app.db, 'fake', morning)
  }
  assert.ok(learnedRhythm(app.db, now))
  followZone(app.db, app.tasks, () => '/zoneinfo/Europe/Madrid')
  followZone(app.db, app.tasks, () => '/zoneinfo/America/New_York')
  assert.equal(learnedRhythm(app.db), null)
  app.db.setSetting('rhythm.quiet', { start: '22:10', end: '08:10' })
  assert.equal(rhythm(app.db).wakeTypical, '08:10')
})

test('C065/C071: English digest counts, approval text and stand-ins are fully localized; a security notice leads without buttons written by code', t => {
  const { app, agent } = fixture(t); setLanguage('en')
  const chat = app.conversations.create(agent.id)
  deliverNotice(app, { agentId: agent.id, conversationId: chat.id, title: 'Security alert: unusual activity', body: 'A new sign in attempt.', nivel: 'resumen', porQueAhora: 'seguridad', origin: 'background' })
  deliverNotice(app, { agentId: agent.id, conversationId: chat.id, title: 'A document is ready', body: 'Ready for review.', nivel: 'resumen', origin: 'background' })
  const digest = sendDigest(app, { brief: { title: 'Your day', body: 'A quiet day.' } })!
  assert.equal(digest.ask, undefined)
  assert.equal(digest.body.split('\n')[0], 'Security alert: unusual activity')
  assert.match(digest.body, /Also, 1 notification is waiting for you/)
  for (const category of ['payments', 'credentials', 'shell', 'browser', 'apps', 'tasks']) {
    const text = approvalLockText({ category: category as any, tier: 3, action: { domain: 'example.test', amountCents: 1234, currency: 'USD' } as any }, 'Faro')
    assert.equal(text.title, 'Faro needs your permission'); assert.match(text.body, /with Face ID/)
    assert.doesNotMatch(text.body, /Usar|Pagar|Ejecutar|Programar/)
  }
  app.setMorningBrief(true, '08:00')
  const from = new Date(); from.setHours(6, 0, 0, 0)
  app.tasks.create({ agentId: agent.id, title: 'Call mom', instructions: 'Reminder', reminder: true, tainted: true, schedule: { type: 'once', at: new Date(+from + 7200000).toISOString() } })
  const upcoming = upcomingNotices(app, from)
  assert.ok(upcoming.some(n => n.title === 'A reminder from Faro' && /Tap to open it/.test(n.body)))
  assert.ok(upcoming.some(n => n.title === 'Your day is ready'))
  setLanguage('es')
  assert.match(approvalLockText({ category: 'shell', tier: 1, action: {} as any }, 'Faro').body, /Ejecutar/)
})

for (const legacy of [false, true]) test(`C065: ${legacy ? 'legacy labels' : 'routine buttons'} keep their action after the interface language changes`, t => {
  const { app, agent } = fixture(t)
  setLanguage('en')
  const chat = app.conversations.create(agent.id)
  const proposalId = 'aut_test', routine = { proposalId, title: 'Check files', instructions: 'Check files', time: '09:00', signature: 'fake' }
  // The buttons as Faro's own proposals wrote them before (labels in the language of the day); what each schedules
  // is its id, never its words.
  const options = [{ etiqueta: 'Every day', entonces: 'Schedule it every day.', rutina: 'cada_dia' }, { etiqueta: 'Weekdays', entonces: 'Schedule it on weekdays.', rutina: 'entre_semana' }, { etiqueta: 'No', entonces: 'Schedule nothing.', rutina: 'no' }]
  const ask = createAsk(app, { agentId: agent.id, conversationId: chat.id, originConversationId: chat.id, tainted: false, question: 'Make this a routine?', why: 'You do it often', options, routine, recommended: 2, nivel: 'resumen', origin: 'chat', foreground: true }).ask
  recordProposal(app.db, { id: proposalId, signature: 'fake', title: routine.title, agentId: agent.id, askId: ask.id })
  assert.equal(ask.options[0]!.label, 'Weekdays')
  if (legacy) {
    ask.options = ask.options.map((o, i) => ({ ...o, id: `o${i + 1}` }))
    app.db.update('asks', ask.id, { options: JSON.stringify(ask.options) })
  }
  const resume = app.runtime.resume
  app.runtime.resume = () => true
  t.after(() => { app.runtime.resume = resume })
  setLanguage('es')
  answerAsk(app, ask.id, { option: ask.options[0]!.id }, new Date(), { kind: 'desktop', strong: false })
  const scheduled = app.tasks.list().find(t => t.title === routine.title)
  assert.ok(scheduled, 'the chosen routine was scheduled')
  assert.deepEqual(scheduled.schedule, { type: 'daily', time: '09:00', days: [1, 2, 3, 4, 5] })
})

test('C024: task_schedule persists the explicit flag, defaults to false, and changes no task execution', async t => {
  const { app, agent } = fixture(t)
  const { coreTools } = await import('../src/tools/core.ts')
  const tool = coreTools.find(t => t.name === 'task_schedule')!
  const chat = app.conversations.create(agent.id)
  const ctx = { app, agent, conversationId: chat.id, runId: 'synthetic', signal: new AbortController().signal, depth: 0, background: false, tainted: false }
  for (const a of [
    { title: 'Only if important', instructions: 'Check mail; notify me only if important', daily_at: '03:00' },
    { title: 'Call mom', instructions: 'Remind me to call mom', daily_at: '09:00', recordatorio: true },
  ]) await tool.run(a as any, ctx as any)
  const tasks = app.tasks.list()
  assert.equal(tasks.find(t => t.title === 'Only if important')!.reminder, false)
  assert.equal(tasks.find(t => t.title === 'Call mom')!.reminder, true)
  assert.ok(tasks.every(t => t.enabled && t.nextRunAt))
})

test('C084: a watch storage failure logs only its ID, never its private title, in both scheduling paths', async t => {
  const { app, agent } = fixture(t)
  const { log } = await import('../src/util.ts')
  const { agendaTick } = await import('../src/services/agenda.ts')
  const privateTitle = 'PRIVATE_SYNTHETIC_MEDICAL_APPOINTMENT'
  const task = app.tasks.create({ agentId: agent.id, title: privateTitle, instructions: 'Synthetic instructions', schedule: { type: 'watch', command: 'never executed', minutes: 10 } })
  const logs: string[] = []
  const savedLog = log.warn, looked = app.tasks.looked, add = app.conversations.add, enqueue = (app.runtime as any).enqueue
  log.warn = (...args: any[]) => { logs.push(args.map(String).join(' ')) }
  t.after(() => { log.warn = savedLog; app.tasks.looked = looked; app.conversations.add = add; (app.runtime as any).enqueue = enqueue })
  app.tasks.looked = () => { throw new Error('Synthetic storage failure') }
  app.db.update('tasks', task.id, { next_run_at: new Date(Date.now() - 1000).toISOString() })
  agendaTick(app) // realMac:false refuses the look before any process can run, then the fake storage write fails
  await new Promise(r => setImmediate(r))
  app.conversations.add = () => { throw new Error('Synthetic storage failure') }
  ;(app.runtime as any).enqueue = (_id: string, item: any) => { item.started(); item.skip(false) }
  await app.runtime.runTask(task, { lines: ['synthetic news'], retry: 0, taken() {}, failed() {} })
  assert.equal(logs.filter(s => s.includes('Synthetic storage failure')).length, 2)
  assert.ok(logs.every(s => s.includes(task.id)))
  assert.ok(logs.every(s => !s.includes(privateTitle)))
})

test('C086: upgrading an unchanged calendar record keeps its previously delivered receipt', t => {
  const { app } = fixture(t)
  const start = new Date(Date.now() + 3600000)
  internalCalendar(app).create({ ...allDay('2030-01-01', 'UTC'), allDay: false, start: start.toISOString(), end: new Date(+start + 3600000).toISOString(), reminderMinutes: 30 }, randomUUID())
  const [alarm] = calendarAlarms(app, +start - 3600000, +start)
  app.notifications.send({ agentId: null, title: alarm!.title, body: alarm!.body, idempotencyKey: alarm!.legacyKey })
  assert.equal(fireCalendarAlarms(app, alarm!.at + 1000), 0)
})

test('C065: an English digest without a brief localizes plurals, conjunctions and overflow', t => {
  const { app, agent } = fixture(t); setLanguage('en')
  const chat = app.conversations.create(agent.id)
  for (const question of ['What time should the walk start?', 'Which color would you like for the room?']) createAsk(app, { agentId: agent.id, conversationId: chat.id, originConversationId: chat.id, tainted: false, question, why: 'A choice', options: [{ label: 'First', then: 'One' }, { label: 'Second', then: 'Two' }], nivel: 'resumen', origin: 'background', foreground: false })
  for (const title of ['A document is ready', 'Tomorrow has a meeting']) deliverNotice(app, { agentId: agent.id, conversationId: chat.id, title, body: 'For later', nivel: 'resumen', origin: 'background' })
  const digest = sendDigest(app, { routines: [{ kind: 'routine', id: 'fake-one', title: 'First routine' }, { kind: 'routine', id: 'fake-two', title: 'Second routine' }] })!
  assert.match(digest.body, /2 questions, 2 notifications and 2 paused routines are waiting for you/)
  assert.match(digest.body, /· and 3 more/)
  assert.doesNotMatch(digest.body, /pregunta|aviso|rutina|espera|más/)
})

test('C065: the digest item for a paused routine is English too', async t => {
  const { app, agent } = fixture(t); setLanguage('en')
  const { pauseUnwatchedRoutines } = await import('../src/services/automations.ts')
  const chat = app.conversations.create(agent.id)
  const task = app.tasks.create({ agentId: agent.id, title: 'Synthetic routine', instructions: 'Synthetic work', schedule: { type: 'daily', time: '09:00' }, conversationId: chat.id })
  app.db.update('tasks', task.id, { created_at: new Date(Date.now() - 21 * 86400000).toISOString() })
  for (let i = 0; i < 3; i++) app.notifications.send({ agentId: agent.id, conversationId: task.conversationId, title: `Synthetic notice ${i}`, body: 'A report' })
  const [item] = pauseUnwatchedRoutines(app)
  assert.equal(item!.title, 'I paused “Synthetic routine”: its notifications went unseen for 2 weeks')
})

test('C008: a late scan and the phone use the same current learned waking time', t => {
  const { app } = fixture(t)
  const now = new Date()
  for (let i = 21; i >= 2; i--) {
    const sleep = new Date(now); sleep.setDate(sleep.getDate() - i); sleep.setHours(22, 30, 0, 0)
    const wake = new Date(sleep); wake.setDate(wake.getDate() + 1); wake.setHours(i > 11 ? 7 : 9, 0, 0, 0)
    recordPresence(app.db, 'synthetic', sleep); recordPresence(app.db, 'synthetic', wake)
  }
  const tomorrow = new Date(now); tomorrow.setDate(tomorrow.getDate() + 1)
  internalCalendar(app).create(allDay(dayOf(tomorrow), Intl.DateTimeFormat().resolvedOptions().timeZone), randomUUID())
  const late = calendarAlarms(app, +now - 48 * 3600000, +now + 48 * 3600000)[0]!
  const phone = upcomingNotices(app, now).find(n => n.key === late.key)
  assert.ok(phone, 'the late scan does not recalculate a different historical wake time')
  assert.equal(Date.parse(phone.at), late.at + 60000)
})
