import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { approvalContent, catchUp, decide, lookingAt, macActive, noticeAnswer, noticeContent, parseShown, permissionFrom, rememberShown, safeTap, tapOf, targetOf, type Notice, type PageContext } from '../src/notifications-core.ts'

/*
 * The Mac's notices outside the window (src/notifications-core.ts): which notice becomes a macOS notification, what
 * it says, where a click goes, and what macOS says about Faro's permission.
 */

const notice = (extra: Partial<Notice> = {}): Notice => ({ id: 'ntf_1', agentId: 'agt_1', title: 'Tu vuelo', body: 'Puerta B12', preview: 'Puerta B12', urgency: 'normal', conversationId: 'cnv_1', alert: true, kind: 'notice', ...extra })
const ctx = (extra: Partial<PageContext> = {}): PageContext => ({ visible: true, focused: false, view: { kind: 'agent', id: 'agt_1' }, chats: ['cnv_1'], at: Date.now(), ...extra })

test('a notice becomes a macOS notification unless the page shows it or she is reading that conversation', () => {
  const hidden = { focused: false, visible: false, pageReady: true }
  assert.equal(decide(notice(), hidden), 'system', 'window closed to the menu bar')
  assert.equal(decide(notice(), { focused: false, visible: true, pageReady: true, context: ctx({ visible: false }) }), 'system', 'on another Space')
  assert.equal(decide(notice(), { focused: true, visible: true, pageReady: true }), 'page', 'in front: its own banner')
  assert.equal(decide(notice(), { focused: true, visible: true, pageReady: false }), 'system', 'in front but its page is reloading')
  assert.equal(decide(notice(), { focused: false, visible: true, pageReady: true, context: ctx() }), 'none', 'that conversation is on screen')
  assert.equal(decide(notice({ conversationId: 'cnv_2' }), { focused: false, visible: true, pageReady: true, context: ctx() }), 'system', 'another conversation of the same agent')
  assert.equal(decide(notice(), { focused: false, visible: true, pageReady: true, context: ctx({ at: Date.now() - 3_600_000 }) }), 'system', 'a page that said nothing for an hour is not trusted')
  assert.equal(decide(notice({ alert: false }), hidden), 'none', 'what did not ring (resumen, quiet hours) never does here')
  assert.equal(decide(notice({ read: true }), hidden), 'none')
  assert.equal(decide(notice({ seen: true }), hidden), 'none', 'seen on the iPhone already')
  assert.equal(decide(notice({ kind: 'test' }), { focused: true, visible: true, pageReady: true }), 'system', '«Probar aviso» shows the real thing')
  assert.equal(lookingAt(ctx({ chats: [] }), notice()), true, 'the agent chat on screen, no conversation reported')
  assert.equal(lookingAt(ctx(), notice({ kind: 'digest' })), false)
})

test('a click goes only to Hoy, a conversation or Ajustes', () => {
  assert.deepEqual(safeTap({ noticeId: 'ntf_1', target: { kind: 'conversation', agentId: 'agt_1', conversationId: 'cnv_1' } }), { noticeId: 'ntf_1', target: { kind: 'conversation', agentId: 'agt_1', conversationId: 'cnv_1' } })
  assert.deepEqual(safeTap({ target: { kind: 'settings', section: '../../etc' } }), { target: { kind: 'today' } })
  assert.deepEqual(safeTap({ noticeId: 'javascript:alert(1)', target: { kind: 'url', href: 'https://x' } }), { target: { kind: 'today' } })
  assert.deepEqual(targetOf({ kind: 'digest', agentId: 'a', conversationId: 'c', thread: null }), { kind: 'today' })
  assert.deepEqual(targetOf({ kind: 'connector', agentId: null, conversationId: null, thread: null }), { kind: 'settings', section: 'connections' })
  assert.deepEqual(targetOf({ kind: 'notice', agentId: 'a', conversationId: 'c', thread: 'browser:x' }), { kind: 'conversation', agentId: 'a', conversationId: 'c', live: true })
})

test('what it says: the lock-screen preview; a question gets its options, «Más tarde» and a reply field', () => {
  assert.deepEqual(noticeContent(notice({ body: 'Tu código es 482913', preview: 'Tu código es ••••' })), { title: 'Tu vuelo', body: 'Tu código es ••••' })
  const ask = noticeContent(notice({ kind: 'ask', title: '¿Cancelo la revista?', body: 'Cobran 9 € el día 5', preview: '', ask: { id: 'ask_1', options: [{ id: 'o1', label: 'Sí, cancélala' }, { id: 'o2', label: 'No' }, { id: 'later', label: 'Más tarde' }] } }))
  assert.deepEqual(ask.actions, ['Sí, cancélala', 'No', 'Más tarde'])
  assert.deepEqual(ask.actionIds, ['o1', 'o2', 'later'])
  assert.equal(ask.reply, 'Escríbeme tu respuesta')
  const a = approvalContent({ id: 'apr_1', agentId: 'agt_1', category: 'payments', tier: 3, action: { merchant: 'tienda.es', amountCents: 4000, currency: 'EUR' } }, 'Faro', 'Touch ID')
  assert.equal(a.title, 'Faro necesita tu permiso')
  assert.match(a.body, /^Pagar 40,00\s€ en tienda\.es · con Touch ID$/)
})

test('private native notices have only current choices and never remap an old button index', () => {
  const ask = { id: 'ask_1', status: 'open', replyPolicy: 'choice_only' as const, options: [{ id: 'private-v1-ready', label: 'Ya la desbloqueé' }, { id: 'private-v1-wait', label: 'Ahora no puedo' }] }
  const content = noticeContent(notice({ kind: 'ask', ask }))
  assert.equal(content.reply, undefined)
  assert.deepEqual(content.actionIds, ask.options.map(o => o.id))
  assert.deepEqual(content.actions, ask.options.map(o => o.label))
  assert.equal(noticeAnswer(ask, { text: 'fictional arbitrary passphrase' }), null)
  assert.equal(noticeAnswer(ask, { index: 0, actionIds: ['o1', 'o2'] }), null)
  assert.equal(noticeAnswer(ask, { index: 0 }), null, 'recovered notice with missing original IDs opens the card')
  assert.equal(noticeAnswer(ask, { index: 0, actionIds: ['private-v1-ready'], text: 'fictional phrase' }), null)
  assert.deepEqual(noticeAnswer(ask, { index: 1, actionIds: content.actionIds }), { option: 'private-v1-wait' })
  assert.deepEqual(noticeAnswer({ ...ask, replyPolicy: 'text_or_choice' }, { text: 'Adelante' }), { text: 'Adelante' })
  assert.equal(noticeAnswer({ ...ask, status: 'answered' }, { index: 1, actionIds: content.actionIds }), null)
})

test('permission: macOS itself when it answers; else the last notice; never a prompt to find out', () => {
  const none = { state: 'unknown' as const }
  assert.deepEqual(permissionFrom({ status: 'authorized', style: 'banner', alert: 'enabled', center: 'enabled' }, none), { supported: true, state: 'granted', silent: false, source: 'macos', style: 'banner' })
  assert.equal(permissionFrom({ status: 'authorized', style: 'none', alert: 'disabled', center: 'disabled' }, none).silent, true, 'allowed, but shown nowhere')
  assert.equal(permissionFrom({ status: 'denied' }, { state: 'granted' }).state, 'denied', 'macOS wins over an old answer')
  assert.equal(permissionFrom({ status: 'notDetermined' }, none).state, 'prompt')
  assert.deepEqual(permissionFrom({ status: 'unknown', reason: 'no-bundle' }, { state: 'denied', error: 'Notifications are not allowed', at: 'x' }), { supported: true, state: 'denied', source: 'last-notice', error: 'Notifications are not allowed', at: 'x' })
  assert.equal(permissionFrom(undefined, none).source, 'none')
})

test('at the Mac: unlocked, awake, used in the last two minutes', () => {
  assert.equal(macActive({ idleSeconds: 5, locked: false, asleep: false }), true)
  assert.equal(macActive({ idleSeconds: 600, locked: false, asleep: false }), false)
  assert.equal(macActive({ idleSeconds: 0, locked: true, asleep: false }), false)
  assert.equal(macActive({ idleSeconds: 0, locked: false, asleep: true }), false)
})

test('coming back: recent ones once, many as one line; clicks after a restart still know where to go', () => {
  const now = Date.parse('2026-11-03T12:00:00Z')
  const at = (h: number) => new Date(now - h * 3_600_000).toISOString()
  const plan = catchUp([notice({ id: 'b', createdAt: at(1) }), notice({ id: 'a', createdAt: at(2) }), notice({ id: 'old', createdAt: at(9) })], now)
  assert.deepEqual('show' in plan && plan.show.map((n) => n.id), ['a', 'b'], 'oldest first; a day-old notice waits in the app')
  const many = catchUp(['1', '2', '3', '4'].map((id) => notice({ id, createdAt: at(1) })), now)
  assert.deepEqual('summary' in many && many.summary, { title: 'Mientras no estabas', body: '4 avisos te esperan en Faro', count: 4 })
  let list = rememberShown([], { id: 'ntf_1', tap: { noticeId: 'ntf_1', target: { kind: 'today' } }, at: 1 })
  list = rememberShown(list, { id: 'ntf_1', tap: { noticeId: 'ntf_1', askId: 'ask_1', target: { kind: 'today' } }, actionIds: ['o1', 'later'], at: 2 })
  assert.equal(list.length, 1)
  assert.deepEqual(parseShown(JSON.stringify(list)), list)
  assert.deepEqual(parseShown('[{"id":"../x","tap":{}}, {"id":"ntf_2","tap":{"target":{"kind":"evil"}},"actionIds":["o1","<script>"]}]'), [{ id: 'ntf_2', tap: { target: { kind: 'today' } }, actionIds: ['o1'], at: 0 }])
  assert.deepEqual(parseShown('not json'), [])
})

// The built add-on (native/notices/build.sh), loaded the way Faro's main process loads it. Outside an app bundle
// (this Node) it must answer without touching UNUserNotificationCenter, which would throw.
const addon = resolve(import.meta.dirname, '../../native/notices/bin/faro_notices.node')
test('the add-on answers without a bundle, and never prompts', { skip: process.platform !== 'darwin' || !existsSync(addon) }, async () => {
  const m = createRequire(import.meta.url)(addon)
  assert.deepEqual(await m.settings(), { status: 'unknown', reason: 'no-bundle' })
})

test('Mac activity requires a valid nonnegative idle observation; missing values cannot claim presence', () => {
  for (const idleSeconds of [null, undefined, NaN, Infinity, -Infinity, -1, '0'] as any[]) {
    assert.equal(macActive({ idleSeconds, locked: false, asleep: false }), false, `invalid observation: ${String(idleSeconds)}`)
  }
  assert.equal(macActive({ idleSeconds: 0, locked: false, asleep: false }), true)
  assert.equal(macActive({ idleSeconds: 119.9, locked: false, asleep: false }), true)
  assert.equal(macActive({ idleSeconds: 120, locked: false, asleep: false }), false)
})

test('el resumen de la mañana saca los botones de su pregunta en el Mac', () => {
  const n = notice({ kind: 'digest', title: 'Tu día', body: 'Día ligero', preview: '', ask: { id: 'ask_1', options: [{ id: 'o1', label: 'Fui yo' }, { id: 'later', label: 'Más tarde' }] } })
  assert.deepEqual(noticeContent(n).actionIds, ['o1', 'later'])
  assert.equal(tapOf(n).askId, 'ask_1')
})
