import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Notices on the Mac and the iPhone (docs/jueces/10-notificaciones.md): what a lock screen may show, which kinds
 * spend the day's budget, "seen on one device" for the others, the answer the person waited for, a connection
 * that needs a sign-in, and what the iPhone schedules for itself.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { bus } = await import('../src/bus.ts')
const { lockScreenText } = await import('../src/services/basics.ts')
const { LONG_RUN_MS, noticeSummary, reportNoticePermission, upcomingNotices, watchNotices, willNotify } = await import('../src/services/notices.ts')
const { pushService } = await import('../src/services/push.ts')
const { MATERIAL_CHANGE } = await import('../src/tools/core.ts')

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-notices-'))
  const app = new App({ dataDir: dir, realMac: false })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'm', reasoning: 'off' })
  return { app, agent, cleanup: () => (app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}

test('lock screen: no codes, passwords, cards, IBANs, keys or link queries; short', () => {
  assert.equal(lockScreenText('Tu código de verificación es 482913'), 'Tu código de verificación es ••••')
  assert.equal(lockScreenText('Código: 482 913 para entrar'), 'Código: •••• para entrar')
  assert.equal(lockScreenText('El PIN 1234 caduca hoy'), 'El PIN •••• caduca hoy')
  assert.equal(lockScreenText('contraseña: perro azul'), 'contraseña: •••• azul')
  assert.equal(lockScreenText('Pagaste con 4111 1111 1111 1111 ayer'), 'Pagaste con •••• ayer')
  assert.equal(lockScreenText('Transfiere a ES91 2100 0418 4502 0005 1332'), 'Transfiere a ••••')
  assert.equal(lockScreenText('Usa sk-proj-abc123def456ghi789jkl'), 'Usa ••••')
  assert.equal(lockScreenText('Mira https://www.banco.es/login?token=abc123'), 'Mira banco.es')
  // What a person needs stays: times, amounts, years, a phone-sized number is not a six-digit code.
  assert.equal(lockScreenText('Cita a las 17:30, 25,50 € en 2026'), 'Cita a las 17:30, 25,50 € en 2026')
  const long = lockScreenText('palabra '.repeat(40), 90)
  assert.ok(long.length <= 90 && long.endsWith('…'))
})

test('lock screen: a notice from a run that read an email or a page names no site', () => {
  // Her own, clean run: the site of a link stays.
  assert.equal(lockScreenText('Mira https://www.banco.es/login?token=abc123', 140, { sites: true }), 'Mira banco.es')
  // After outside content: no link, no bare site, no address; the rest of the sentence stays.
  assert.equal(lockScreenText('Verifica tu cuenta en https://banco-seguro.example/login ahora', 140, { sites: false }), 'Verifica tu cuenta en … ahora')
  assert.equal(lockScreenText('Entra en banco-seguro.example y confirma', 140, { sites: false }), 'Entra en … y confirma')
  assert.equal(lockScreenText('Escribe a soporte@banco-seguro.example hoy', 140, { sites: false }), 'Escribe a … hoy')
  assert.equal(lockScreenText('Cita a las 17:30, 25,50 € en 2026.', 140, { sites: false }), 'Cita a las 17:30, 25,50 € en 2026.')
  // A bare address, this Mac, and a dot written another way are sites too.
  for (const site of ['185.12.3.4', '185.12.3.4:8080/login', 'localhost:3000', 'banco-seguro。com', 'banco-seguro．com', 'banco-seguro[.]com', 'banco-seguro .com']) {
    assert.equal(lockScreenText(`Entra en ${site} y confirma`, 140, { sites: false }), 'Entra en … y confirma', site)
  }
  // Amounts and versions with dots are not addresses.
  assert.equal(lockScreenText('Son 1.250,40 € y la versión 2.4 está lista.', 140, { sites: false }), 'Son 1.250,40 € y la versión 2.4 está lista.')
  const { app, cleanup } = setup()
  const dirty = app.notifications.send({ agentId: null, title: 'Aviso de banco-seguro.example', body: 'Entra en banco-seguro.example/verificar para no perder tu cuenta.', tainted: true })
  assert.equal(dirty.title, 'Aviso de …')
  assert.doesNotMatch(dirty.preview, /banco-seguro/)
  // In the app she reads it whole.
  assert.match(dirty.body, /banco-seguro\.example\/verificar/)
  const clean = app.notifications.send({ agentId: null, title: 'Tu pedido de tienda.example', body: 'Llega mañana.' })
  assert.equal(clean.title, 'Tu pedido de tienda.example')
  cleanup()
})

test('budget: notify_user spends it; brief, answers, connections and the test never do; urgency is sanitized', () => {
  const { app, cleanup } = setup()
  const n = app.notifications
  // An agent's notice is triaged (it has a level); only what that triage let ring spends the budget.
  const send = (kind?: any, urgency?: any) => n.send({ agentId: null, title: 't', body: 'b', kind, urgency, nivel: kind ? undefined : 'ahora' }).alert
  assert.deepEqual([send(), send(), send(), send(), send()], [true, true, true, true, false])
  // A handoff («Te toca…», no level) and a held one never spend it (docs/profundidad/02-proactividad.md A1, M9).
  assert.equal(n.sentToday(), 4)
  n.send({ agentId: null, title: 'Te toca en accounts.google.com', body: 'b', urgency: 'high' })
  assert.equal(n.sentToday(), 4)
  assert.deepEqual([send('brief'), send('reply'), send('connector'), send('test')], [true, true, true, true])
  assert.equal(send(undefined, 'high'), true)
  assert.equal(send(undefined, 'low'), false)
  assert.equal(n.send({ agentId: null, title: 't', body: 'b', urgency: 'urgentísimo' as any }).urgency, 'normal')
  // Whether it alerted is kept, so a device that comes back knows what to catch up on.
  assert.equal(n.list().find((x) => x.kind === 'reply')?.alert, true)
  cleanup()
})

test('seen on one device: the others drop it; read and seen reach every device as events', () => {
  const { app, cleanup } = setup()
  const events: any[] = []
  const off = bus.subscribe((e) => events.push(e))
  const a = app.notifications.send({ agentId: null, title: 'Uno', body: 'Tu código es 123456', tainted: true })
  const b = app.notifications.send({ agentId: null, title: 'Dos', body: 'b' })
  app.notifications.send({ agentId: null, title: 'Callado', body: 'b', urgency: 'low' })
  assert.equal(a.preview, 'Tu código es ••••')
  assert.deepEqual(app.notifications.unseen().map((x) => x.id), [b.id, a.id])
  assert.deepEqual(app.notifications.markSeen([a.id, a.id, 'ntf_nope']), [a.id])
  assert.deepEqual(app.notifications.markSeen([a.id]), [], 'seen once')
  assert.deepEqual(app.notifications.unseen().map((x) => x.id), [b.id])
  app.notifications.markRead([b.id])
  assert.equal(app.notifications.unseen().length, 0)
  assert.deepEqual(
    events.filter((e) => e.type === 'notification.seen' || e.type === 'notification.read').map((e) => [e.type, e.ids]),
    [
      ['notification.seen', [a.id]],
      ['notification.read', [b.id]],
    ],
  )
  // The badge: pending approvals plus what alerted and nobody has seen.
  app.notifications.send({ agentId: null, title: 'Tres', body: 'b' })
  assert.equal(noticeSummary(app).badge, 1)
  off()
  cleanup()
})

test('an answer the person waited for: one notice after a long run, none when the agent already said something', () => {
  const { app, agent, cleanup } = setup()
  const off = watchNotices(app)
  const c = app.conversations.create(agent.id)
  const asked = (source: string, msAgo: number) => bus.publish({ type: 'message.created', message: { role: 'user', source, conversationId: c.id, createdAt: new Date(Date.now() - msAgo).toISOString() } })
  const done = (error?: string) => bus.publish({ type: 'run.finished', conversationId: c.id, agentId: agent.id, error })
  // She is at the Mac (what happens when she is at none of her devices: test/aviso-al-terminar.test.ts).
  const push = pushService(app)
  push.setMac(true)

  asked('iphone', 5_000)
  done()
  assert.equal(app.notifications.list().length, 0, 'a quick answer is seen on screen')

  asked('mac', LONG_RUN_MS + 5_000)
  done()
  const [reply] = app.notifications.list()
  assert.equal(reply?.kind, 'reply')
  assert.equal(reply?.conversationId, c.id)
  assert.equal(reply?.title, `${agent.name} terminó`)

  asked('heartbeat', LONG_RUN_MS + 5_000)
  done()
  asked('iphone', LONG_RUN_MS + 5_000)
  done('falló')
  assert.equal(app.notifications.list().length, 1, 'tasks and failed runs say nothing here')

  asked('iphone', LONG_RUN_MS + 5_000)
  app.notifications.send({ agentId: agent.id, conversationId: c.id, title: 'Encontré vuelos', body: 'Tres opciones' })
  done()
  assert.equal(app.notifications.list().filter((n) => n.kind === 'reply').length, 1)
  off()
  push.stop()
  cleanup()
})

test('a connection that needs a sign-in: one notice a day, none while it is being set up', () => {
  const { app, cleanup } = setup()
  const off = watchNotices(app)
  const old = new Date(Date.now() - 86_400_000).toISOString()
  app.db.insert('mcp_servers', { id: 'mcp_old', name: 'Notion', transport: 'http', args: '[]', env_keys: '[]', url: 'https://mcp.notion.com/mcp', enabled: 1, created_at: old })
  app.db.insert('mcp_servers', { id: 'mcp_new', name: 'Linear', transport: 'http', args: '[]', env_keys: '[]', url: 'https://mcp.linear.app/mcp', enabled: 1, created_at: new Date().toISOString() })
  bus.publish({ type: 'mcp.auth' as any, serverId: 'mcp_old', url: 'https://x' })
  bus.publish({ type: 'mcp.auth' as any, serverId: 'mcp_old', url: 'https://x' })
  bus.publish({ type: 'mcp.auth' as any, serverId: 'mcp_new', url: 'https://x' })
  const list = app.notifications.list()
  assert.equal(list.length, 1)
  assert.equal(list[0]?.kind, 'connector')
  assert.equal(list[0]?.title, 'Notion necesita que inicies sesión')
  off()
  cleanup()
})

test('a connection signed in again that runs out again is told again; the same episode, once', async () => {
  const { noteSignedIn } = await import('../src/services/mcp.ts')
  const { app, cleanup } = setup()
  const off = watchNotices(app)
  const old = new Date(Date.now() - 86_400_000).toISOString()
  app.db.insert('mcp_servers', { id: 'mcp_old', name: 'Notion', transport: 'http', args: '[]', env_keys: '[]', url: 'https://mcp.notion.com/mcp', enabled: 1, created_at: old })
  const auth = () => bus.publish({ type: 'mcp.auth' as any, serverId: 'mcp_old', url: 'https://x' })
  auth()
  auth()
  assert.equal(app.notifications.list().filter((n) => n.kind === 'connector').length, 1)
  // She signs in again; weeks later the refresh token is revoked.
  noteSignedIn(app.db, 'mcp_old')
  auth()
  auth()
  assert.equal(app.notifications.list().filter((n) => n.kind === 'connector').length, 2)
  off()
  cleanup()
})

test('the iPhone schedules the brief and reminders for itself; untrusted titles stay off the lock screen', () => {
  const { app, agent, cleanup } = setup()
  const from = new Date()
  from.setHours(6, 0, 0, 0)
  app.setMorningBrief(true, '08:00')
  const soon = (h: number) => new Date(from.getTime() + h * 3_600_000).toISOString()
  app.tasks.create({ agentId: agent.id, reminder: true, title: 'Recuérdame llamar a mamá', instructions: 'Recuérdale llamar a su madre', schedule: { type: 'once', at: soon(5) } })
  app.tasks.create({ agentId: agent.id, reminder: true, title: 'Llamar al banco', instructions: 'Recuérdale llamar al banco', schedule: { type: 'once', at: soon(6) }, tainted: true })
  app.tasks.create({ agentId: agent.id, title: 'Limpiar caché', instructions: 'Borra archivos temporales', schedule: { type: 'once', at: soon(7) } })
  app.tasks.create({ agentId: agent.id, title: 'Cada hora', instructions: 'Recuérdale beber agua', schedule: { type: 'interval', minutes: 60 } })

  const list = upcomingNotices(app, from)
  const briefs = list.filter((u) => u.kind === 'brief')
  assert.equal(briefs.length, 7, 'a week of mornings')
  assert.equal(new Date(briefs[0]!.at).getHours(), 8)
  assert.equal(new Date(briefs[0]!.at).getMinutes(), 2)
  assert.equal(briefs[0]!.title, 'Tu día está listo')
  const reminders = list.filter((u) => u.kind === 'reminder')
  assert.deepEqual(
    reminders.map((r) => r.title),
    ['Recuérdame llamar a mamá', 'Un recordatorio de Faro'],
  )
  assert.equal(reminders[0]!.target.kind, 'conversation')
  assert.ok(new Set(list.map((u) => u.key)).size === list.length, 'keys are unique')

  // Once today's brief is out, today's local notice is not needed.
  app.notifications.send({ agentId: agent.id, title: 'Tu día', body: '3 citas', kind: 'brief' })
  assert.equal(upcomingNotices(app, from).filter((u) => u.kind === 'brief').length, 6)
  assert.equal(willNotify({ reminder: true }), true)
  assert.equal(willNotify({}), false)
  cleanup()
})

test('a routine stored the way task_schedule stores it is no reminder for the iPhone unless explicitly marked as one', () => {
  const { app, agent, cleanup } = setup()
  const from = new Date()
  from.setHours(6, 0, 0, 0)
  const check = app.tasks.create({ agentId: agent.id, title: 'Precio del vuelo a Lisboa', instructions: `cada día a las 03:00 mira el precio del vuelo y escríbeme solo si baja\n\n${MATERIAL_CHANGE}`, schedule: { type: 'daily', time: '03:00' } })
  const reminder = app.tasks.create({ reminder: true, agentId: agent.id, title: 'Llamar al banco', instructions: `Recuérdale llamar al banco\n\n${MATERIAL_CHANGE}`, schedule: { type: 'once', at: new Date(from.getTime() + 4 * 3_600_000).toISOString() } })
  assert.equal(willNotify(check), false, 'the note every routine carries is not her asking for a notice')
  assert.equal(willNotify(reminder), true)
  const keys = upcomingNotices(app, from).filter((u) => u.kind === 'reminder').map((u) => u.key)
  assert.equal(keys.length, 1)
  assert.ok(keys[0]!.startsWith(`task:${reminder.id}:`))
  cleanup()
})

test('each device reports whether its system allows notices; an unknown answer is not kept', () => {
  const { app, cleanup } = setup()
  const mac = { kind: 'desktop', strong: false } as const
  const phone = { kind: 'device', deviceId: 'dev_1', name: 'iPhone de Ana', publicKey: null } as const
  assert.equal(reportNoticePermission(app, mac, 'granted')?.platform, 'mac')
  assert.equal(reportNoticePermission(app, phone, 'denied')?.name, 'iPhone de Ana')
  assert.equal(reportNoticePermission(app, phone, 'whatever'), undefined)
  assert.deepEqual(
    Object.entries(app.db.setting<Record<string, { name: string; permission: string }>>('notifications.devices', {})).map(([key, d]) => [key, d.name, d.permission]),
    [
      ['mac', 'Mac', 'granted'],
      ['dev_1', 'iPhone de Ana', 'denied'],
    ],
  )
  cleanup()
})
