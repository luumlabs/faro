import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decide } from '../../desktop/src/notifications-core.ts'
import {
  approvalWords,
  askAsNotified,
  askChoice,
  askOnScreen,
  catchUp,
  inbox,
  iosAskActions,
  keptInBitacora,
  lockText,
  lockWords,
  macContext,
  noticeLine,
  numericId,
  offers,
  onScreen,
  placeOf,
  plain,
  readNotice,
  readTap,
  readTarget,
  saysApproval,
  saysNotice,
  tapOf,
  targetOf,
  type Moment,
  type Notice,
  type Safe,
  type Screen,
} from '../src/api/notices/rules.ts'

/*
 * Avisos (src/api/notices/rules.ts): quién dice un aviso (la línea de la ventana, la Mac, la pantalla de bloqueo del
 * iPhone), con qué palabras, a cuál de los dos lugares lleva tocarlo y cuándo cuenta como visto.
 */

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

// `lockSafe` lives in api/asks.ts, which cannot be loaded outside the app (it reaches the store). Its body is plain
// JavaScript: the very function the app uses is taken from the source, so what is tested is what ships.
const lockSafe: Safe = (() => {
  const m = /export function lockSafe\(text: string \| null \| undefined, max = 140\): string \{\n([\s\S]*?)\n\}\n/.exec(read('../src/api/asks.ts'))
  assert.ok(m, 'lockSafe is where it was in api/asks.ts')
  return new Function('text', 'max = 140', m[1]!) as Safe
})()

const notice = (over: Record<string, unknown> = {}): Notice =>
  readNotice({ id: 'ntf_1', agentId: 'faro', title: 'Renfe', body: 'Tu tren sale a las 9', preview: 'Tu tren sale a las 9', urgency: 'normal', conversationId: 'cnv_1', read: false, seen: false, alert: true, kind: 'notice', createdAt: '2026-11-10T08:00:00.000Z', ...over })!

const at = (place: Screen['place'], chat: Screen['chat'] = null, covered = false): Screen => ({ place, covered, chat })
const chat1 = { agentId: 'faro', conversationId: 'cnv_1' }
/** In front, and showing none of it: another agent's conversation. */
const elsewhere = at('faro', { agentId: 'lia', conversationId: 'cnv_9' })
const moment = (over: Partial<Moment> = {}): Moment => ({ front: true, host: 'desktop', shown: false, screen: elsewhere, ...over })

// ── Who says it ──────────────────────────────────────────────────────────────────────────────────────────────

test('in front, a notice is the quiet line; behind, the Mac says it itself and the iPhone puts it on its lock screen', () => {
  assert.equal(saysNotice(notice(), moment()), 'line')
  assert.equal(saysNotice(notice(), moment({ front: false })), 'mac')
  assert.equal(saysNotice(notice(), moment({ front: false, host: 'mobile' })), 'lock')
  assert.equal(saysNotice(notice(), moment({ front: true, host: 'mobile' })), 'line')
  // A browser tab while developing has no system notification: coming back says it.
  assert.equal(saysNotice(notice(), moment({ front: false, host: 'web' })), 'none')
})

test('what did not ring, was read, or this device already said is not said (again)', () => {
  assert.equal(saysNotice(notice({ alert: false }), moment()), 'none')
  assert.equal(saysNotice(notice({ read: true }), moment()), 'none')
  assert.equal(saysNotice(notice(), moment({ shown: true })), 'none')
  assert.equal(saysApproval({ conversationId: null }, moment({ shown: true })), 'none')
})

test('a new device paired is said wherever she is: no place shows it by itself', () => {
  const paired = notice({ agentId: null, conversationId: null, kind: 'connector', title: 'Nuevo dispositivo: iPhone', body: 'Si no fuiste tú, revócalo en Ajustes.' })
  for (const screen of [at('bitacora'), at('faro', chat1), elsewhere, at('bitacora', null, true)]) assert.equal(saysNotice(paired, moment({ screen })), 'line')
  assert.deepEqual(targetOf(paired), { kind: 'settings' })
  assert.equal(placeOf(targetOf(paired)), 'ajustes')
})

test('nothing is added when what it points to is already on screen; it only counts as seen', () => {
  // The conversation the chat has open.
  assert.equal(saysNotice(notice(), moment({ screen: at('faro', chat1) })), 'seen')
  // One of the same agent's other conversations is not on screen: a reply there is said.
  assert.equal(saysNotice(notice({ conversationId: 'cnv_2' }), moment({ screen: at('faro', chat1) })), 'line')
  // Another agent's.
  assert.equal(saysNotice(notice({ agentId: 'lia' }), moment({ screen: at('faro', chat1) })), 'line')
  // About the agent as a whole (no conversation): its chat is on screen.
  assert.equal(saysNotice(notice({ conversationId: null }), moment({ screen: at('faro', chat1) })), 'seen')
  // The chat's conversation is not known: nothing is assumed to be on screen.
  assert.equal(saysNotice(notice(), moment({ screen: at('faro') })), 'line')
  // The brief and the digest are the Bitácora's.
  assert.equal(saysNotice(notice({ kind: 'digest', agentId: null, conversationId: null }), moment({ screen: at('bitacora') })), 'seen')
  assert.equal(saysNotice(notice({ kind: 'digest', agentId: null, conversationId: null }), moment({ screen: at('faro', chat1) })), 'line')
  // Ajustes open over the place: what is under it is not in front of her.
  assert.equal(saysNotice(notice(), moment({ screen: at('faro', chat1, true) })), 'line')
  assert.equal(onScreen({ kind: 'today' }, at('bitacora', null, true)), false)
})

test("a question's card: the Bitácora shows every open one, the chat its own", () => {
  const ask = notice({ kind: 'ask', ask: { id: 'ask_1', options: [{ id: 'o1', label: 'Sí' }, { id: 'later', label: 'Más tarde' }] } })
  assert.equal(askOnScreen(ask, at('bitacora')), true)
  assert.equal(saysNotice(ask, moment({ screen: at('bitacora') })), 'seen')
  assert.equal(saysNotice(ask, moment({ screen: at('faro', chat1) })), 'seen')
  assert.equal(saysNotice(ask, moment({ screen: at('faro', { agentId: 'faro', conversationId: 'cnv_9' }) })), 'line')
  assert.equal(saysNotice(ask, moment({ screen: elsewhere })), 'line')
  assert.equal(noticeLine(ask).urgent, true)
  assert.equal(noticeLine(ask).tap.askId, 'ask_1')
})

test('a permission: its card in the Bitácora or in its chat is enough; elsewhere a line leads to it', () => {
  assert.equal(saysApproval({ conversationId: 'cnv_1' }, moment({ screen: at('bitacora') })), 'seen')
  assert.equal(saysApproval({ conversationId: 'cnv_1' }, moment({ screen: at('faro', chat1) })), 'seen')
  assert.equal(saysApproval({ conversationId: 'cnv_2' }, moment({ screen: at('faro', chat1) })), 'line')
  assert.equal(saysApproval({ conversationId: null }, moment({ screen: elsewhere })), 'line')
  assert.equal(saysApproval({ conversationId: null }, moment({ front: false })), 'mac')
  assert.equal(saysApproval({ conversationId: null }, moment({ front: false, host: 'mobile' })), 'lock')
})

test('on the Mac the page and the main process never both speak, and never both keep quiet about a notice', () => {
  // The main process decides with what the page tells it (desktop/src/notifications-core.ts decide). In use, the
  // window is focused and the page says it; otherwise the main process does, except about the very conversation
  // the window shows while it is visible.
  const screens = [at('bitacora'), at('faro'), at('faro', chat1), at('faro', { agentId: 'faro', conversationId: 'cnv_2' }), elsewhere, at('faro', chat1, true)]
  const notices = [notice(), notice({ conversationId: null }), notice({ agentId: null, conversationId: null, kind: 'connector' }), notice({ kind: 'reply', conversationId: 'cnv_2' })]
  for (const screen of screens)
    for (const n of notices)
      for (const [focused, visible] of [[true, true], [false, true], [false, false]] as const) {
        const page = saysNotice(n, moment({ front: focused, screen }))
        const main = decide(n, { focused, visible, pageReady: true, context: { ...macContext(screen, { visible, focused }), at: Date.now() } })
        const where = `${screen.place}${screen.chat ? `:${screen.chat.conversationId}` : ''} focused=${focused} visible=${visible} ${n.kind}:${n.conversationId}`
        if (focused) {
          assert.equal(main, 'page', where)
          assert.ok(page === 'line' || page === 'seen', where)
        } else {
          assert.equal(page, 'mac', where)
          // Quiet only about what the window really shows.
          if (main === 'none') assert.ok(visible && screen.chat && !screen.covered && n.agentId === screen.chat.agentId && (!n.conversationId || n.conversationId === screen.chat.conversationId), where)
          else assert.equal(main, 'system', where)
        }
      }
})

test('what the Mac hears about the window: the conversation only when the chat says which', () => {
  assert.deepEqual(macContext(at('faro', chat1), { visible: true, focused: false }), { visible: true, focused: false, view: { kind: 'agent', id: 'faro' }, chats: ['cnv_1'] })
  assert.deepEqual(macContext(at('faro'), { visible: true, focused: true }), { visible: true, focused: true, view: { kind: 'agent' }, chats: [] })
  assert.deepEqual(macContext(at('bitacora'), { visible: false, focused: false }).view, { kind: 'today' })
  assert.deepEqual(macContext(at('faro', chat1, true), { visible: true, focused: true }), { visible: true, focused: true, view: { kind: 'settings' }, chats: [] })
})

// ── Its words ────────────────────────────────────────────────────────────────────────────────────────────────

const LEAKS = [/https?:/i, /www\./i, /@/, /\d{4}/, /\d{3}[ -]\d{3}/]

test('the lock screen gets the preview, or the body without links, addresses or codes; never the body as it came', () => {
  const body = 'Entra en https://banco.example/login?token=abc y escribe a ana@example.test. Tu código es 482913 (o 482 913).'
  assert.deepEqual(lockWords(notice({ title: 'Banco', body, preview: 'Tu banco te escribió' }), lockSafe), { title: 'Banco', body: 'Tu banco te escribió' })
  for (const preview of [undefined, '', '   ']) {
    const words = lockWords(notice({ title: 'Banco', body, preview }), lockSafe)
    for (const leak of LEAKS) assert.doesNotMatch(words.body, leak)
    assert.ok(words.body.length <= 140)
    assert.match(words.body, /Entra en … y escribe a …/)
  }
  // A title cannot push anything else off the notification.
  assert.equal(lockWords(notice({ title: 'x'.repeat(400) }), lockSafe).title.length, 120)
  assert.equal(lockWords(notice({ title: '   ' }), lockSafe).title, 'Faro')
})

test('every text of a notice that reaches a lock screen is made safe: its title and the server\'s preview too', () => {
  // The judge's proof (P2): the server's own cleaning keeps sites; the title is an agent's words.
  const words = lockWords({ title: 'Banco: entra en santander-seguro.example', body: 'x', preview: 'Llama al +34 600 11 22 33 o escribe a soporte@evil.example' }, lockSafe)
  assert.equal(words.title, 'Banco: entra en …')
  assert.doesNotMatch(words.body, /evil|soporte|600|@/)
  for (const text of ['Entra en accounts.google.com.security-check.evil.example/login?x=1 ya', 'Abre HTTPS://EVIL.EXAMPLE', 'mira www.evil.example', 'visita xn--pypal-4ve.com', 'en evil.co.uk.', 'sitio:evil.example']) {
    const safe = lockText(text, lockSafe, 140)
    assert.doesNotMatch(safe, /evil|pypal|google|\.com|\.uk|\.example/i, text)
  }
  // A site split by a character that cannot be seen is still a site.
  assert.doesNotMatch(lockText('entra en evil\u200B.exa\u202Emple', lockSafe, 140), /evil|mple/)
  for (const leak of LEAKS) assert.doesNotMatch(lockText('Código 482913, tel. 600 112 233, ana@example.test, https://x.example/a', lockSafe, 140), leak)
  // Ordinary words are left alone, and an emoji keeps its joiner.
  assert.equal(lockText('Tu tren sale a las 9. Llega a las 11:30 👩\u200D💻', lockSafe, 140), 'Tu tren sale a las 9. Llega a las 11:30 👩\u200D💻')
  assert.equal(lockText('x'.repeat(400), lockSafe, 60).length, 60)
})

test("a question's buttons on the lock screen: three options, «Más tarde», her own words; labels made safe", () => {
  const ask = (n: number, replyPolicy?: 'choice_only') => ({ id: 'ask_1', ...(replyPolicy ? { replyPolicy } : {}), options: [...Array.from({ length: n }, (_, i) => ({ id: `o${i + 1}`, label: `Opción ${i + 1}` })), { id: 'later', label: 'Más tarde' }] })
  assert.deepEqual(iosAskActions(ask(2), lockSafe).map((a) => a.id), ['opt:o1', 'opt:o2', 'later', 'text'])
  assert.deepEqual(iosAskActions(ask(4), lockSafe).map((a) => a.id), ['opt:o1', 'opt:o2', 'opt:o3', 'later'])
  // A private question («ya lo desbloqueé», «ya lo escribí»): only its buttons, no «Más tarde», no field — and
  // nobody answers it from a lock screen: each button asks for the phone to be unlocked and opens the app.
  assert.deepEqual(iosAskActions(ask(2, 'choice_only'), lockSafe).map((a) => [a.id, a.requiresAuthentication, a.foreground]), [['opt:o1', true, true], ['opt:o2', true, true]])
  for (const policy of ['manual_unlock', 'private_entry']) for (const a of iosAskActions({ id: `ask_${policy}`, replyPolicy: 'choice_only', options: [{ id: `private-v1-${policy}`, label: 'Listo' }] }, lockSafe)) assert.deepEqual([a.requiresAuthentication, a.foreground], [true, true])
  // Changes to the Cofre are never decided from a notification: one button that opens the app.
  const vault = iosAskActions({ id: 'ask_v', options: [{ id: 'vault-apply', label: 'Aplicar' }, { id: 'vault-decline', label: 'No' }] }, lockSafe)
  assert.deepEqual(vault.map((a) => [a.id, a.foreground]), [['review', true]])
  const [link, cancel] = iosAskActions({ id: 'ask_2', options: [{ id: 'o1', label: 'Abrir https://evil.example/x?code=991234 ahora mismo, por favor' }, { id: 'o2', label: 'Cancelar la suscripción' }] }, lockSafe)
  for (const leak of LEAKS) assert.doesNotMatch(link!.title, leak)
  assert.ok(link!.title.length <= 32)
  assert.equal(cancel!.destructive, true)
  // No button of an ordinary question asks to unlock first: answering it never needs Face ID.
  for (const a of iosAskActions(ask(3), lockSafe)) assert.equal(a.requiresAuthentication, undefined)
})

test('a stored notice cannot offer what the question no longer allows', () => {
  const old = { id: 'ask_1', options: [{ id: 'o1', label: 'Sí' }, { id: 'later', label: 'Más tarde' }] }
  assert.equal(askAsNotified(old, undefined), old)
  const live = { id: 'ask_1', replyPolicy: 'choice_only' as const, options: [{ id: 'private-v1-ready', label: 'Listo', then: '', recommended: true }] }
  assert.deepEqual(askAsNotified(old, live), { id: 'ask_1', replyPolicy: 'choice_only', options: [{ id: 'private-v1-ready', label: 'Listo' }] })
  const vault = { id: 'ask_1', replyPolicy: undefined, options: [{ id: 'vault-apply', label: 'Aplicar', then: '', recommended: true }, { id: 'vault-decline', label: 'No', then: '', recommended: false }] }
  assert.deepEqual(iosAskActions(askAsNotified(old, vault), lockSafe).map((a) => a.id), ['review'])
  assert.deepEqual(askAsNotified({ id: 'ask_1', replyPolicy: 'choice_only', options: old.options }, undefined).options.map((o) => o.id), ['o1'])
})

test("a notification's button as an answer; a tap on the notification itself is not one", () => {
  assert.deepEqual(askChoice('opt:o2'), { option: 'o2' })
  assert.deepEqual(askChoice('later'), { later: true })
  assert.deepEqual(askChoice('text', '  Mejor el jueves  '), { text: 'Mejor el jueves' })
  assert.equal(askChoice('text', '   '), undefined)
  assert.equal(askChoice('tap'), undefined)
  assert.equal(askChoice('opt:'), undefined)
  assert.equal(askChoice('text', 'x'.repeat(5000))!.constructor, Object)
  assert.equal((askChoice('text', 'x'.repeat(5000)) as { text: string }).text.length, 2000)
})

test("a permission outside its card says what, how much and where; never the request's words", () => {
  const pay = { category: 'payments', tier: 3 as const, action: { amountCents: 1250, currency: 'EUR', merchant: 'Renfe' }, title: 'Pagar con la tarjeta 4111 1111 1111 1111', details: { Comando: 'rm -rf /' } }
  const words = approvalWords(pay, 'Faro', 'Touch ID')
  assert.equal(words.title, 'Faro necesita tu permiso')
  assert.match(words.body, /^Pagar 12,50\s€ en Renfe · con Touch ID$/)
  assert.equal(approvalWords({ category: 'shell', tier: 2, action: {} }, 'Lía', 'Face ID').body, 'Ejecutar un comando en tu Mac')
  assert.equal(approvalWords({ category: 'mac', tier: 1, action: { app: 'Notas' } }, 'Faro', '').body, 'Usar Notas en tu Mac')
  assert.equal(approvalWords({ category: 'algo-nuevo', tier: 1, action: {} }, 'Faro', '').body, 'Hacer algo que necesita tu permiso')
  // A site's name is outside text too: one line, clipped, no hidden characters.
  const odd = approvalWords({ category: 'credentials', tier: 2, action: { domain: `banco.example‮\n${'x'.repeat(80)}` } }, 'Faro', '')
  assert.doesNotMatch(odd.body, /[‮\n]/)
  assert.ok(odd.body.length < 70)
})

test("a notice's words in the window are plain: one line, no marks that format or hide, clipped", () => {
  assert.equal(plain('**Hola**\n\n  `mundo` [enlace] > cita', 80), 'Hola mundo enlace cita')
  assert.equal(plain(`pago a ana‮gro.elpmaxe`, 80), 'pago a ana␣gro.elpmaxe')
  // The joiner inside an emoji is part of it; anywhere else it is a character that hides.
  assert.equal(plain('👩\u200D💻 Listo', 80), '👩\u200D💻 Listo')
  assert.equal(plain('pay\u200Dpal', 80), 'pay\u2423pal')
  assert.equal(plain('x'.repeat(200), 80).length, 80)
  assert.match(plain('x'.repeat(200), 80), /…$/)
  const line = noticeLine(notice({ title: 'Renfe', body: 'Renfe' }))
  assert.deepEqual([line.title, line.body, line.urgent], ['Renfe', '', false])
  assert.equal(noticeLine(notice({ urgency: 'high' })).urgent, true)
  assert.equal(noticeLine(notice({ title: '' })).title, 'Faro')
})

// ── Where a tap leads ────────────────────────────────────────────────────────────────────────────────────────

test('every target is one of the two places, or Ajustes', () => {
  assert.equal(placeOf(targetOf(notice())), 'faro')
  assert.deepEqual(targetOf(notice()), { kind: 'conversation', agentId: 'faro', conversationId: 'cnv_1' })
  assert.deepEqual(targetOf(notice({ conversationId: null })), { kind: 'conversation', agentId: 'faro' })
  assert.deepEqual(targetOf(notice({ thread: 'browser:cnv_1' })), { kind: 'conversation', agentId: 'faro', conversationId: 'cnv_1', live: true })
  for (const kind of ['brief', 'digest']) assert.equal(placeOf(targetOf(notice({ kind }))), 'bitacora')
  for (const kind of ['connector', 'test']) assert.equal(placeOf(targetOf(notice({ kind }))), 'ajustes')
  assert.equal(placeOf(targetOf(notice({ agentId: null, conversationId: null }))), 'bitacora')
})

test('a target from outside (a notification, the Mac, the schedule) is read, never trusted', () => {
  // The places the old interface had land on the Bitácora or on Ajustes.
  assert.deepEqual(readTarget({ kind: 'calendar' }), { kind: 'today' })
  assert.deepEqual(readTarget({ kind: 'today', approvalId: 'apr_1' }), { kind: 'today' })
  assert.deepEqual(readTarget({ kind: 'settings', section: 'connections' }), { kind: 'settings' })
  assert.deepEqual(readTarget({ kind: 'conversation', agentId: 'faro', conversationId: null }), { kind: 'conversation', agentId: 'faro' })
  assert.deepEqual(readTarget({ kind: 'conversation', agentId: 'faro', conversationId: 'cnv_1', live: true, extra: 1 }), { kind: 'conversation', agentId: 'faro', conversationId: 'cnv_1', live: true })
  // Without an agent there is no conversation to open.
  for (const bad of [undefined, null, 'x', 7, {}, { kind: 'conversation' }, { kind: 'conversation', agentId: 5 }, { kind: 'conversation', agentId: '../../x y' }, { kind: 'https://evil.example' }]) assert.deepEqual(readTarget(bad), { kind: 'today' })
  assert.deepEqual(readTap({ noticeId: 'ntf_1', askId: 'ask_1', approvalId: {}, askOptionIds: ['o1'], replyPolicy: 'choice_only', target: { kind: 'conversation', agentId: 'faro' } }), { noticeId: 'ntf_1', askId: 'ask_1', target: { kind: 'conversation', agentId: 'faro' } })
  assert.deepEqual(readTap(undefined), { target: { kind: 'today' } })
  assert.deepEqual(readTap({ noticeId: 'a b', target: 'x' }), { target: { kind: 'today' } })
})

test('a notice from the server is read into what the interface uses; anything else is dropped', () => {
  assert.equal(readNotice(null), null)
  assert.equal(readNotice({ id: 'ntf_1' }), null)
  assert.equal(readNotice({ title: 'x' }), null)
  const n = readNotice({ id: 'ntf_1', title: 'Hola', kind: 'raro', urgency: 'high', alert: 1, ask: { id: 'ask_1', options: [{ id: 'o1', label: 'Sí' }] } })!
  assert.deepEqual(n, { id: 'ntf_1', agentId: null, title: 'Hola', body: '', urgent: true, conversationId: null, read: false, seen: false, alert: false, kind: 'notice', thread: null, createdAt: '' })
  const ask = readNotice({ id: 'ntf_2', title: '¿Sí?', kind: 'ask', ask: { id: 'ask_1', replyPolicy: 'choice_only', options: [{ id: 'o1', label: 'Sí', then: 'x' }, { id: 5 }, null] } })!
  assert.deepEqual(ask.ask, { id: 'ask_1', replyPolicy: 'choice_only', options: [{ id: 'o1', label: 'Sí' }] })
})

// ── Seen ─────────────────────────────────────────────────────────────────────────────────────────────────────

test('the Bitácora lists what she has not seen, keeps what this page told her today, and never says a card twice', () => {
  const today = {
    notifications: [
      { id: 'ntf_new', title: 'Nuevo', read: false, seen: false, alert: true },
      { id: 'ntf_quiet', title: 'Para el resumen', read: false, seen: false, alert: false },
      { id: 'ntf_elsewhere', title: 'Visto en el iPhone', read: false, seen: true, alert: true },
      { id: 'ntf_told', title: 'Dicho aquí', read: false, seen: true, alert: true },
      { id: 'ntf_read', title: 'Abierto', read: true, seen: true, alert: true },
      { id: 'ntf_ask', title: '¿Sí o no?', kind: 'ask', read: false, seen: false, alert: true, ask: { id: 'ask_card', options: [{ id: 'o1', label: 'Sí' }] } },
      { id: 'ntf_ask2', title: '¿Y esto?', kind: 'ask', read: false, seen: false, alert: true, ask: { id: 'ask_gone', options: [{ id: 'o1', label: 'Sí' }] } },
      { title: 'sin id' },
    ],
  }
  const w = { asks: new Set(['ask_card']), told: (id: string) => id === 'ntf_told' }
  assert.deepEqual(inbox(today, w).map((n) => n.id), ['ntf_new', 'ntf_quiet', 'ntf_told', 'ntf_ask2'])
  // Only what is still unseen is reported as seen once shown.
  assert.deepEqual(inbox(today, w).filter((n) => !n.seen).map((n) => n.id), ['ntf_new', 'ntf_quiet', 'ntf_ask2'])
  for (const empty of [null, undefined, {}, { notifications: 'x' }, 'x']) assert.deepEqual(inbox(empty, w), [])
})

test('a notice aimed at the Bitácora that arrives with the Bitácora in front is told there, not only marked seen', () => {
  // The judge's proof (P1): no agent → it points to the Bitácora; the Bitácora is in front → nothing is said…
  const n = readNotice({ id: 'ntf_x', agentId: null, title: 'Tu Mac se quedó sin espacio', body: 'b', urgency: 'high', read: false, seen: false, alert: true, kind: 'notice' })!
  const front = moment({ screen: at('bitacora') })
  assert.equal(saysNotice(n, front), 'seen')
  // …so the Bitácora itself must keep it: `/api/today` may answer after the server recorded «seen».
  assert.equal(keptInBitacora(n, front.screen), true)
  const listed = (told: boolean) => inbox({ notifications: [{ id: 'ntf_x', agentId: null, title: 'Tu Mac se quedó sin espacio', read: false, seen: true, alert: true, kind: 'notice' }] }, { asks: new Set(), told: () => told }).map((x) => x.id)
  assert.deepEqual(listed(false), [], 'merely seen: listed nowhere')
  assert.deepEqual(listed(true), ['ntf_x'], 'told: the Bitácora keeps it for this visit')
  for (const kind of ['brief', 'digest']) assert.equal(keptInBitacora(notice({ kind }), at('bitacora')), true)
  // Not the Bitácora's to keep: Ajustes covers it, another place is in front, or it belongs to a conversation or to Ajustes.
  assert.equal(keptInBitacora(n, at('bitacora', null, true)), false)
  assert.equal(keptInBitacora(n, at('faro', chat1)), false)
  assert.equal(keptInBitacora(notice(), at('faro', chat1)), false)
  assert.equal(keptInBitacora(notice({ kind: 'connector', agentId: null }), at('bitacora')), false)
  // Coming back to the Bitácora: the same notice is told, never only seen.
  const w = { shown: () => false, screen: at('bitacora'), nameOf: () => 'Faro', proof: 'Touch ID' }
  const back = catchUp([n, notice({ id: 'ntf_ask', kind: 'ask', ask: { id: 'ask_1', options: [{ id: 'o1', label: 'Sí' }] } })], [], w)
  assert.deepEqual([back.told, back.seen, back.line], [['ntf_x'], ['ntf_ask'], null])
  // In the conversation it belongs to, a notice is in that conversation: seen, nothing to keep.
  const reading = catchUp([notice({ id: 'ntf_here' })], [], { ...w, screen: at('faro', chat1) })
  assert.deepEqual([reading.told, reading.seen], [[], ['ntf_here']])
})

test('coming back: one notice is its own line, several lead to the Bitácora, and the Bitácora needs no line', () => {
  const w = (screen: Screen, shown: string[] = []) => ({ shown: (id: string) => shown.includes(id), screen, nameOf: () => 'Faro', proof: 'Touch ID' })
  const a = notice({ id: 'ntf_a', conversationId: 'cnv_2' })
  const b = notice({ id: 'ntf_b', agentId: null, conversationId: null, kind: 'connector', title: 'Nuevo dispositivo' })
  const here = notice({ id: 'ntf_here' })
  const approval = { id: 'apr_1', agentId: 'faro', conversationId: null, category: 'payments', tier: 3 as const, action: { amountCents: 500, currency: 'EUR' } }

  const one = catchUp([a], [], w(elsewhere))
  assert.deepEqual([one.remember, one.seen, one.line?.tap.noticeId], [['ntf_a'], [], 'ntf_a'])

  // What the window already shows counts as seen and adds nothing.
  const reading = catchUp([here], [], w(at('faro', chat1)))
  assert.deepEqual([reading.remember, reading.seen, reading.line], [['ntf_here'], ['ntf_here'], null])

  // Several: one line to the Bitácora. They stay unseen until she reads them there.
  const many = catchUp([a, b], [approval], w(elsewhere))
  assert.deepEqual(many.remember, ['ntf_a', 'ntf_b', 'apr:apr_1'])
  assert.deepEqual(many.seen, [])
  assert.deepEqual(many.line, { title: 'Mientras no estabas', body: '2 avisos y 1 permiso pendiente', urgent: true, tap: { target: { kind: 'today' } } })

  // On the Bitácora they are in the page: no line, and nothing is called seen before it is shown.
  const home = catchUp([a, b], [approval], w(at('bitacora')))
  assert.deepEqual([home.remember.length, home.seen, home.line], [3, [], null])

  // One permission alone: what and how much.
  const asked = catchUp([], [approval], w(at('faro', chat1)))
  assert.equal(asked.line?.title, 'Faro necesita tu permiso')
  assert.match(asked.line!.body, /^Pagar 5,00\s€ · con Touch ID$/)
  assert.deepEqual(asked.line!.tap, { approvalId: 'apr_1', target: { kind: 'today' } })

  // What this device already showed (its lock screen, Notification Center) is not announced again.
  assert.deepEqual(catchUp([a, b], [approval], w(elsewhere, ['ntf_a', 'ntf_b', 'apr:apr_1'])), { remember: [], seen: [], told: [], line: null })
  assert.equal(catchUp([a, b], [], w(elsewhere, ['ntf_a'])).line?.tap.noticeId, 'ntf_b')
})

// ── This device ──────────────────────────────────────────────────────────────────────────────────────────────

test('the offer to notify appears only where one tap settles it', () => {
  assert.equal(offers('mobile', 'prompt'), true)
  for (const p of ['granted', 'denied', 'unknown', 'unsupported', undefined] as const) assert.equal(offers('mobile', p), false)
  assert.equal(offers('desktop', 'prompt'), true)
  assert.equal(offers('desktop', 'unknown'), true)
  for (const p of ['granted', 'denied', 'unsupported', undefined] as const) assert.equal(offers('desktop', p), false)
  for (const p of ['prompt', 'unknown', 'granted', undefined] as const) assert.equal(offers('web', p), false)
})

test('a notice keeps the same number on iOS, the one the native code computes', () => {
  // mobile/ios/App/Shared/FaroNoticeShared.swift numericId: FNV-1a, 31 bits, never 0.
  // The same fixed values the Swift tests assert (mobile/ios/App/Shared/Tests: testNumericIdMatchesTheWebViewsVectors):
  // a change to either side makes the native and web paths post one notice twice under two identifiers.
  assert.deepEqual([numericId(''), numericId('a'), numericId('ntf_1')], [1_083_068_130, 1_913_001_110, 635_823_443])
  assert.equal(numericId('ntf_1'), numericId('ntf_1'))
  assert.notEqual(numericId('ntf_1'), numericId('ntf_2'))
  for (const key of ['', 'a', 'apr:x', 'sched:brief:2026-11-10']) assert.ok(numericId(key) > 0 && numericId(key) < 2 ** 31)
})

// ── Wiring ───────────────────────────────────────────────────────────────────────────────────────────────────

test('wiring: every server event reaches the notices, seen goes to the server, and the shell starts them once', () => {
  assert.match(read('../src/api/store.ts'), /import \{ (?:\w+, )*handleNoticeEvent \} from '\.\/notifications'[\s\S]*\n  handleNoticeEvent\(e\)\n/)
  const notices = read('../src/api/notifications.ts')
  assert.match(notices, /\.post\('\/api\/notifications\/seen', \{ ids, read \}\)/)
  assert.match(notices, /lockWords\(n, lockSafe\)/)
  assert.match(read('../src/api/notices/iphone.ts'), /iosAskActions\(ask, lockSafe\)/)
  assert.match(read('../src/App.tsx'), /useNotices\(place, settings\)/)
  // The Mac's `notification` command (a clicked system notification) goes through the same tap as a line.
  assert.match(read('../src/api/shell.ts'), /case 'notification':\s*\n\s*openTap\(arg\)/)
  // The count of what waits is always said; the summary's headline may only follow it.
  assert.doesNotMatch(read('../src/views/Bitacora.tsx'), /headline \|\| sum/)
})

test('el resumen de la mañana conserva los botones de su pregunta y su toque lleva a ella', () => {
  const n = readNotice({ id: 'ntf_d', title: 'Tu día', body: 'Día ligero', kind: 'digest', alert: true, ask: { id: 'ask_1', options: [{ id: 'o1', label: 'Fui yo' }, { id: 'later', label: 'Más tarde' }] } })!
  assert.equal(n.ask?.id, 'ask_1')
  assert.equal(tapOf(n).askId, 'ask_1')
  assert.equal(noticeLine(n).urgent, false, 'la línea del resumen no pasa a urgente por llevar botones')
})
