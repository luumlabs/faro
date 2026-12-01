import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Db } from '../src/db.ts'
import { Policy } from '../src/gate/policy.ts'
import { ConversationService, publicMessage } from '../src/agents/conversations.ts'
import { BrowserBridge } from '../src/services/bridge.ts'
import { bus } from '../src/bus.ts'
import { paths, runner, resetAppleCaches } from '../src/tools/apple.ts'
import { browserTools } from '../src/tools/browser.ts'
import { MacEngine, computerTools, macctlEnv, setMacEngine } from '../src/tools/computer.ts'
import { codeFor } from '../src/tools/her-codes.ts'
import { FINDER_MAIL, POLL, lookForCode, noCodeYet } from '../src/tools/code-finder.ts'
import { CODES_SETTING, MASK, chatCode, closeCodeWait, codeWaiting, codeWaits, codesAllowed, giveCode, herCode, openCodeWait, takeGivenCode } from '../src/services/codes.ts'
import { CODE_GIVEN_NOTE } from '../src/services/handoff.ts'
import { asksForCode, codeConsent, codeGiven, codeInChat } from '../../shared/code-given.ts'
import { carriesMasked } from '../src/tools/masked-secrets.ts'
import { herWord, isPersonSaid } from '../../shared/her-words.ts'
import type { Tool } from '../src/tools/types.ts'

/*
 * She asked on 16 Nov 2026: «deja que Faro pueda poner códigos de verificación si yo le digo que puede hacerlo: así
 * puede revisar los mensajes en el Mac y demás; o que yo se lo ponga debajo de la burbuja de la tarjeta de auth, o en
 * el chat».
 *
 *  - Permission: her switch (off by default), her own words in her chat (never what Faro read), or her «Automático».
 *  - Faro reads it: the newest code of that site or app in her Mensajes or her mail, straight into the code field; the
 *    model hears only where it came from.
 *  - She gives it: in a box under the card, or in the chat while a code is waited for (her bubble, masked); it goes
 *    to that field only, and is never stored.
 *
 * Everything runs on doubles: a chat.db made for the test, a fake Mail, a fake desktop and a fake helper. Every code,
 * site and name here is invented.
 */

const CODE = '482913'
const SMS = 'Ejemplo: Tu código de verificación es 482913'
type Mode = 'ask' | 'auto'

/** A chat.db with the tables macOS uses and these messages, received `ago` ms before now (newest last). */
function chatDb(dir: string, messages: { text: string; ago?: number; fromMe?: boolean; handle?: string }[]): string {
  const path = join(dir, `chat-${Math.random().toString(36).slice(2)}.db`)
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, service TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, chat_identifier TEXT, display_name TEXT, service_name TEXT);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, attributedBody BLOB, handle_id INTEGER DEFAULT 0, date INTEGER,
      is_from_me INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0, cache_has_attachments INTEGER DEFAULT 0);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER DEFAULT 0);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    INSERT INTO chat (chat_identifier, display_name) VALUES ('22000', '');
  `)
  const handles = new Map<string, number>()
  messages.forEach((m, i) => {
    const h = m.handle ?? '22000'
    if (!handles.has(h)) {
      db.prepare('INSERT INTO handle (id, service) VALUES (?, ?)').run(h, 'SMS')
      handles.set(h, handles.size + 1)
      db.prepare('INSERT INTO chat_handle_join VALUES (1, ?)').run(handles.get(h)!)
    }
    const seconds = (Date.now() - (m.ago ?? 0)) / 1000 - 978_307_200
    db.prepare('INSERT INTO message (text, handle_id, date, is_from_me) VALUES (?, ?, ?, ?)').run(m.text, handles.get(h)!, BigInt(Math.round(seconds)) * 1_000_000_000n, m.fromMe ? 1 : 0)
    db.prepare('INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, ?)').run(i + 1)
  })
  db.close()
  return path
}

const realRunner = { ...runner }
const realMessages = paths.messagesDb
const dirs: string[] = []
after(() => {
  Object.assign(runner, realRunner)
  paths.messagesDb = realMessages
  resetAppleCaches()
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})
/** No Mail open, no history: what the finder sees unless a test says otherwise. */
function quietChannels() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'faro-codigos-canales-')))
  dirs.push(dir)
  paths.messagesDb = chatDb(dir, [])
  runner.jxa = async (_app, script) => (script === FINDER_MAIL ? { closed: true } : Promise.reject(new Error('unexpected script')))
  return dir
}

/** A real database, gate and conversation in a temporary folder; `said` are her messages from the Mac. */
function world(mode: Mode, said: string[] = []) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'faro-codigos-llegan-')))
  const db = new Db(dir)
  db.setSetting('autonomy', mode)
  const conversations = new ConversationService(db, dir)
  db.insert('agents', { id: 'agt_1', name: 'Manos', glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
  const c = conversations.create('agt_1')
  const sayHer = (text: string, source = 'mac') => conversations.add(c.id, { role: 'user', content: text, source })
  said.forEach((t) => sayHer(t))
  const activity: string[] = []
  const notices: any[] = []
  const logins: { kind: 'login'; domains: string[] }[] = []
  const app: any = {
    db,
    policy: new Policy(db),
    conversations,
    options: { dataDir: dir },
    activity: { add: (_a: string, _k: string, text: string) => activity.push(text) },
    notifications: { send: (n: any) => notices.push(n), markRead() {} },
    agents: { main: () => ({ id: 'agt_1' }), list: () => [{ id: 'agt_1', name: 'Manos' }] },
    vault: { list: () => logins, loginsFor: () => [], cards: () => [], activeAuthorization: () => undefined },
  }
  const ctx: any = { app, agent: { id: 'agt_1', name: 'Manos', tools: ['mac', 'browser'] }, conversationId: c.id, runId: 'run_1', signal: new AbortController().signal, tainted: false }
  return {
    app,
    ctx,
    activity,
    notices,
    conversations,
    say: sayHer,
    cofre: (...domains: string[]) => void logins.push({ kind: 'login', domains }),
    cleanup: () => {
      closeCodeWait(c.id)
      db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/**
 * The desktop's agents' browser, as a fake socket: a sign-in's second step with a text field (e1), a password (e2),
 * a one-time-code field (e3), a one-line input the page calls «code» (e4) and the box a message is written in (e5).
 * It hands the window over (takeover) and back (handBack) as desktop/src/agent-browser.ts does.
 */
class FakeDesktop extends EventEmitter {
  readyState = 1
  sent: any[] = []
  url = 'https://cuenta.ejemplo.com/verificar'
  shown = 'Verifica que eres tú. Escribe el código que te enviamos.'
  controlId = 'fixture-control-codes'
  send(raw: string) {
    const msg = JSON.parse(raw)
    this.sent.push(msg)
    if (!msg.id) return
    const p = msg.params ?? {}
    const reply = (result: unknown) => queueMicrotask(() => this.emit('message', JSON.stringify({ id: msg.id, result })))
    const fields: Record<string, any> = {
      e1: { type: 'text', label: 'Usuario' },
      e2: { type: 'password', label: 'Contraseña', sensitive: true },
      e3: { type: 'text', label: 'Código', sensitive: true, code: true },
      e4: { type: 'text', label: 'Code', code: true },
      e5: { tag: 'textarea', type: '', label: 'Escribe un mensaje' },
    }
    if (msg.op === 'takeover') {
      queueMicrotask(() => {
        this.emit('message', JSON.stringify({ type: 'control', sessionKey: p.sessionKey, holder: 'person', reason: 'handoff', controlId: this.controlId }))
        this.emit('message', JSON.stringify({ id: msg.id, result: { ok: true, holder: 'person', controlId: this.controlId } }))
      })
      return
    }
    if (msg.op === 'describe') return reply({ ref: p.ref, role: 'textbox', tag: 'input', submit: false, sensitive: false, url: this.url, ...fields[p.ref] })
    if (msg.op === 'location') return reply({ url: this.url, title: 'Verificar', documentId: 'fixture:1' })
    if (msg.op === 'text') return reply({ url: this.url, text: this.shown })
    if (msg.op === 'snapshot') return reply({ url: this.url, title: 'Verificar', text: 'Verifica que eres tú', elements: '[e1] textbox "Usuario"\n[e2] textbox "Contraseña" (sensible: solo tu persona o el cofre)\n[e3] textbox "Código" (sensible: código de un solo uso)' })
    reply({ ok: true, url: this.url, title: 'Verificar' })
  }
  handBack(sessionKey: string) {
    this.emit('message', JSON.stringify({ type: 'control', sessionKey, holder: 'agent', controlId: this.controlId, how: 'done', source: 'live' }))
  }
  close() {}
}

function browserWorld(mode: Mode, said: string[] = []) {
  const w = world(mode, said)
  const desktop = new FakeDesktop()
  const bridge = new BrowserBridge()
  bridge.attach(desktop as any)
  w.app.bridge = bridge
  return { ...w, desktop, ops: (op: string) => desktop.sent.filter((m) => m.op === op) }
}

const web = (name: string) => browserTools.find((t) => t.name === name) as Tool<any>
const mac = (name: string) => computerTools.find((t) => t.name === name) as Tool<any>
/** Until something waits for a code in this conversation (the tool opened its box). */
async function waiting(conversationId: string) {
  for (let i = 0; i < 200 && !codeWaiting(conversationId); i++) await new Promise((r) => setTimeout(r, 10))
  assert.ok(codeWaiting(conversationId), 'a box for the code is open')
}

// ── What she says, and what she types ──

test('a code she gives: alone or after a short label, four to ten letters and digits; anything else is a message', () => {
  for (const [said, code] of [
    ['482913', '482913'],
    [' 482 913 ', '482913'],
    ['482-913', '482913'],
    ['X7K9Q2', 'X7K9Q2'],
    ['código: 482913', '482913'],
    ['Código 482913', '482913'],
    ['el código es 482913', '482913'],
    ['mi código de verificación es 482913.', '482913'],
    ['code 4821', '4821'],
    ['my code is AB12-CD34', 'AB12CD34'],
  ]) assert.equal(codeGiven(said), code, said)
  for (const none of ['hola', 'sigue', '482', 'Llego a las 9', 'nos vemos en 2026 en Lima', 'ABCDEF', '12345678901', 'el código postal es 28013 y vivo allí', '482913\n771204', ''])
    assert.equal(codeGiven(none), undefined, none)
})

test('in the chat, while a code waits, only what can be nothing but a code is one: her short replies and a short password stay her words', () => {
  for (const said of ['ok 15', 'en 10', 'vale 20', 'room 101', 'tengo 2fa', 'OK 15', 'ROOM 101', 'gato1234', 'iPhone15', 'plan B2'])
    assert.equal(codeInChat(said), undefined, said)
  for (const [said, code] of [
    ['482913', '482913'],
    ['482 913', '482913'],
    ['482-913.', '482913'],
    ['X7K9Q2', 'X7K9Q2'],
    ['AB12-CD34', 'AB12CD34'],
    ['código: x7k9q2', 'x7k9q2'],
    ['el código es 4821', '4821'],
    ['code ab12cd', 'ab12cd'],
  ]) assert.equal(codeInChat(said), code, said)
  // The chat's own way to a field (any app that did not use the box): only while something waits here.
  const w = world('ask')
  try {
    assert.equal(chatCode(w.ctx.conversationId, '482913'), undefined, 'nothing waits')
    const box = openCodeWait(w.ctx.conversationId, { kind: 'field', surface: 'browser', place: 'cuenta.ejemplo.com', looking: false }, () => {})
    assert.equal(chatCode(w.ctx.conversationId, 'ok 15'), undefined)
    assert.equal(chatCode(w.ctx.conversationId, 'room 101'), undefined)
    assert.equal(chatCode(w.ctx.conversationId, '482 913'), '482913')
    box.close()
  } finally {
    w.cleanup()
  }
})

test('her words letting Faro use her codes, and taking it back (es/en); work on code is not about her codes', () => {
  for (const yes of [
    'Puedes usar el código que me llegue',
    'sí, usa mis códigos',
    'usa el código que me llegó al móvil',
    'Te dejo usar mis códigos de verificación',
    'te autorizo a coger el código de mensajes',
    'puedes sacar el código que llegue a mensajes',
    'coge el código de mis mensajes',
    'You can use the code I get',
    'yes, use my codes',
    'go ahead and use my verification codes',
    'get the code from my messages',
  ])
    assert.equal(codeConsent(yes), 'allow', yes)
  for (const no of [
    'no uses mis códigos',
    'Ya no uses el código que me llegue',
    'no saques el código de mis mensajes',
    "don't use my codes",
    "don't grab the code from messages",
    'Stop using my verification codes',
  ])
    assert.equal(codeConsent(no), 'deny', no)
  for (const none of ['usa el código de este archivo', 'lee el código y dime qué hace', 'pon el código en la función', 'the code you wrote is wrong', 'entra en mi cuenta'])
    assert.equal(codeConsent(none), undefined, none)
  assert.equal(asksForCode('codigo', 'Haz lo que falta'), true)
  assert.equal(asksForCode(undefined, 'Escribe el código que te llegó por SMS'), true)
  assert.equal(asksForCode('captcha', 'Completa la verificación'), false)
})

test('her refusal, a sentence about a code prompt, a question or a text she pasted never lets Faro use her codes', () => {
  for (const no of [
    'No, no puedes usar mis códigos',
    'no puedes usar el código que me llegue',
    'Nunca puedes usar mis códigos',
    'no quiero que Faro use mis códigos',
    "You can't use my codes",
    "Don't ever use my codes",
    'I never want you to read my codes',
    "Don't let Faro use my verification codes",
    'Please do not ever use my verification codes',
    "Don't read or use my codes",
  ]) assert.equal(codeConsent(no), 'deny', no)
  for (const none of [
    'La página me pide poner el código de verificación pero no me llega',
    '¿Cómo puedo leer mis códigos de recuperación de Google?',
    "I don't know how to enter the verification code",
    "I don't know how to enter my verification code",
    'Why does it keep asking me to enter the verification code?',
    'pon el código de verificación en el campo de la app que estoy programando',
    '¿Puedes usar mis códigos?',
    'lee mi código y dime qué hace',
    'read my code and tell me what it does',
    // What she pastes to ask about it: a mail's words are never hers.
    '¿Esto es phishing? "Dear customer, please enter the verification code we sent you to unlock your account."',
    '¿Me ayudas con este correo? Dice: "Use the verification code below to sign in"',
    'Me llegó esto: «Por favor, usa el código de verificación que te enviamos»',
    'Me escribieron esto: «sí, usa mis códigos»',
    'El SMS dice: use my codes',
  ]) assert.equal(codeConsent(none), undefined, none)
  for (const yes of ['No te preocupes, puedes usar mis códigos', 'Entra en GitHub y usa el código que me llegue', 'I want you to use my verification codes', 'No problem, use my codes', 'You have my permission to use the codes I get'])
    assert.equal(codeConsent(yes), 'allow', yes)
})

test('with her refusal or a mere description in the chat, browser_code reads nothing of hers: she gives the code or nobody does', async () => {
  for (const said of ['No, no puedes usar mis códigos', "You can't use my codes", 'La página me pide poner el código de verificación pero no me llega']) {
    const dir = quietChannels()
    const w = browserWorld('ask', [said])
    try {
      assert.equal(codesAllowed(w.app, w.ctx.conversationId), undefined, said)
      w.cofre('cuenta.ejemplo.com')
      paths.messagesDb = chatDb(dir, [{ text: SMS }])
      const run = web('browser_code').run({ ref: 'e3', esperar: 5 }, w.ctx)
      await waiting(w.ctx.conversationId)
      assert.equal(codeWaiting(w.ctx.conversationId)?.looking, false, said)
      const r = await run
      assert.match(r.content, /^Tu persona no escribió el código en 5 s/, said)
      assert.equal(w.ops('fill').length, 0, said)
    } finally {
      w.cleanup()
    }
  }
})

test('may Faro read her codes: her switch (off by default), her own words in this chat (last one wins), or «Automático»; never what it read', () => {
  const ask = world('ask')
  const auto = world('auto')
  try {
    assert.equal(codesAllowed(ask.app, ask.ctx.conversationId), undefined, 'off by default in «Pregúntame antes»')
    assert.equal(codesAllowed(auto.app, auto.ctx.conversationId), 'auto', '«Automático» already let Faro type the ones it read')
    // Words that did not come from her (a note, an agent, a watch) give nothing.
    ask.say('Puedes usar el código que me llegue', 'approval')
    ask.say('Puedes usar el código que me llegue', 'agent:Otro')
    assert.equal(codesAllowed(ask.app, ask.ctx.conversationId), undefined)
    ask.say('Puedes usar el código que me llegue')
    assert.equal(codesAllowed(ask.app, ask.ctx.conversationId), 'words')
    // Only in this conversation.
    const other = ask.conversations.create('agt_1')
    assert.equal(codesAllowed(ask.app, other.id), undefined)
    ask.say('no uses mis códigos', 'iphone')
    assert.equal(codesAllowed(ask.app, ask.ctx.conversationId), undefined, 'taken back')
    ask.app.db.setSetting(CODES_SETTING, true)
    assert.equal(codesAllowed(ask.app, other.id), 'setting')
    assert.equal(codesAllowed(ask.app, ask.ctx.conversationId), undefined, 'her word in this chat wins over the switch')
    auto.say("don't use my codes")
    assert.equal(codesAllowed(auto.app, auto.ctx.conversationId), undefined)
  } finally {
    ask.cleanup()
    auto.cleanup()
  }
})

// ── Which code is whose ──

test('the code of a message for a place: its sender is that site, or the message names it; never money, never another site', () => {
  assert.deepEqual(codeFor(SMS, { sms: '22000' }, { site: 'cuenta.ejemplo.com' }), { code: CODE, how: 'name' })
  assert.deepEqual(codeFor('Tu código de verificación:\n\n615-243\n', { mail: 'Ejemplo <no-reply@ejemplo.com>' }, { site: 'ejemplo.com' }), { code: '615243', how: 'site' })
  assert.deepEqual(codeFor('Código: 1234 5678', { mail: 'no-reply@ejemplo.com' }, { site: 'ejemplo.com' }), { code: '12345678', how: 'site' })
  assert.equal(codeFor(SMS, { sms: '22000' }, { site: 'otro.example' }), undefined)
  assert.equal(codeFor('BANCO: 771204 es el código para confirmar tu compra de 54,90 EUR', { sms: 'BANCO' }, { site: 'banco.example' }), undefined, 'money stays hers')
  assert.equal(codeFor('Felicidades por el 2026', { sms: '22000' }, { site: 'ejemplo.com' }), undefined)
  // An app: by its name or the last part of its id.
  assert.deepEqual(codeFor('ACME: Tu código de verificación es 482913', { sms: 'ACME' }, { app: ['Acme', 'test.acme'] }), { code: CODE, how: 'name' })
  assert.equal(codeFor('ACME: Tu código de verificación es 482913', { sms: 'ACME' }, { app: ['Otra', 'test.otra'] }), undefined)
})

test('the finder reads her Mensajes since a moment before it was asked, and her Mail only if it is open', async () => {
  const dir = quietChannels()
  const w = world('ask')
  try {
    const since = Date.now() - 60_000
    paths.messagesDb = chatDb(dir, [
      { text: 'Ejemplo: Tu código de verificación es 111222', ago: 10 * 60_000 },
      { text: 'Ejemplo: Tu código de verificación es 333444', fromMe: true },
      { text: 'Otro: Tu código de verificación es 555666' },
      { text: SMS },
    ])
    const r = await lookForCode(w.ctx.conversationId, { site: 'cuenta.ejemplo.com' }, since, { mail: true })
    assert.deepEqual(r.found, { code: CODE, how: 'name', source: 'messages' }, 'the newest that is this site\'s, not an old one nor one she sent')
    // Mail closed: it is said, and Mail is not opened.
    paths.messagesDb = chatDb(dir, [])
    assert.deepEqual(await lookForCode(w.ctx.conversationId, { site: 'cuenta.ejemplo.com' }, since, { mail: true }), { closed: ['mail'] })
    runner.jxa = async (_app, script, args: any) => {
      assert.equal(script, FINDER_MAIL)
      assert.ok(Date.parse(args.since) >= since - 1000)
      return { mails: [{ from: 'Ejemplo <no-reply@ejemplo.com>', subject: 'Tu código', content: 'Tu código de verificación:\n\n615243\n', at: Date.now() }] }
    }
    assert.deepEqual((await lookForCode(w.ctx.conversationId, { site: 'ejemplo.com' }, since, { mail: true })).found, { code: '615243', how: 'site', source: 'mail' })
    // No Full Disk Access: said too.
    paths.messagesDb = join(dir, 'no-existe', 'chat.db')
    assert.deepEqual((await lookForCode(w.ctx.conversationId, { site: 'otro.example' }, since, { mail: false })).closed, ['messages'])
    assert.match(noCodeYet('ejemplo.com', 60, true, ['messages', 'mail'], false, 'browser_code'), /Acceso total al disco[\s\S]*Mail no está abierto/)
  } finally {
    w.cleanup()
  }
})

// ── The browser ──

test('browser_code with her leave: the newest code of this site in her Mensajes goes into the code field as a secret; the model hears only where it came from', async () => {
  const dir = quietChannels()
  const w = browserWorld('ask')
  try {
    w.app.db.setSetting(CODES_SETTING, true)
    w.cofre('cuenta.ejemplo.com')
    paths.messagesDb = chatDb(dir, [{ text: SMS }])
    const a = await web('browser_code').describe({ ref: 'e3' }, w.ctx)
    assert.deepEqual([a.tool, a.tier, a.domain], ['browser_code', 1, 'cuenta.ejemplo.com'])
    assert.equal(w.app.policy.evaluate('agt_1', a, false).effect, 'allow', 'nothing to approve: she let Faro do it')
    assert.match(a.details.De, /Mensajes/)
    const r = await web('browser_code').run({ ref: 'e3' }, { ...w.ctx, action: a })
    assert.match(r.content, /^Puse el código de sus Mensajes en su campo/)
    const fill = w.ops('fill')
    assert.deepEqual([fill.length, fill[0].params.ref, fill[0].params.value, fill[0].params.kind, fill[0].params.expectedDomain], [1, 'e3', CODE, 'login', 'cuenta.ejemplo.com'])
    assert.equal(w.ops('type').length, 0, 'never typed as text')
    // Nowhere but the field: not the model, not the card, not the Bitácora.
    for (const said of [r.content, JSON.stringify(a), ...w.activity]) assert.ok(!said.includes(CODE), said)
    assert.equal(w.notices.length, 0, 'Faro found it: nothing to ask her')
    assert.equal(codeWaiting(w.ctx.conversationId), undefined, 'the box closes')
    // The same code is never put twice.
    const again = await web('browser_code').run({ ref: 'e3', esperar: 5 }, w.ctx)
    assert.match(again.content, /No ha llegado ningún código de cuenta\.ejemplo\.com/)
    assert.equal(w.ops('fill').length, 1)
  } finally {
    w.cleanup()
  }
})

test('browser_code without her leave: nothing is read; what she types in the chat goes straight to the field, masked in her bubble and never in the model\'s window', async () => {
  quietChannels()
  const w = browserWorld('ask')
  const events: any[] = []
  const off = bus.subscribe((e) => void (e.type === 'code.waiting' && events.push(e)))
  try {
    const a = await web('browser_code').describe({ ref: 'e4' }, w.ctx)
    assert.match(a.details.De, /Lo escribes tú/)
    const run = web('browser_code').run({ ref: 'e4' }, { ...w.ctx, action: a })
    await waiting(w.ctx.conversationId)
    assert.deepEqual(codeWaits().filter((c) => c.conversationId === w.ctx.conversationId).map(({ kind, surface, place, looking }) => ({ kind, surface, place, looking })), [{ kind: 'field', surface: 'browser', place: 'cuenta.ejemplo.com', looking: false }])
    // Only she can give it: her devices hear it, with the site and never a code.
    assert.deepEqual(w.notices.map((n) => [n.title, n.urgency, n.conversationId]), [['Te toca: el código de cuenta.ejemplo.com', 'high', w.ctx.conversationId]])
    // Not a code, or nothing waits elsewhere: refused in her words, and nothing is kept.
    assert.throws(() => herCode(w.app, w.ctx.conversationId, 'hola'), (e: any) => e.status === 422)
    assert.throws(() => herCode(w.app, 'cnv_otra', CODE), (e: any) => e.status === 409)
    assert.deepEqual(herCode(w.app, w.ctx.conversationId, 'el código es 482 913').place, 'cuenta.ejemplo.com')
    const r = await run
    assert.match(r.content, /^Puse el código que te dio tu persona en su campo/)
    assert.equal(w.ops('fill')[0].params.value, CODE)
    assert.ok(!r.content.includes(CODE))
    // Her bubble: the mask, with where it went; nothing of it reads as her words, and the model never gets it.
    const bubble = w.conversations.messages(w.ctx.conversationId).at(-1)!
    assert.deepEqual([bubble.role, bubble.source, bubble.content], ['user', 'code', MASK])
    assert.equal((publicMessage(bubble) as any).codePlace, 'cuenta.ejemplo.com')
    assert.deepEqual([herWord(bubble), isPersonSaid(bubble)], [false, false])
    const history = w.conversations.history(w.conversations.get(w.ctx.conversationId), false)
    assert.ok(!history.some((m) => m.content.includes(MASK) || m.content.includes(CODE)))
    assert.ok(!JSON.stringify(w.app.db.all('SELECT * FROM messages')).includes(CODE), 'never stored')
    // Every app heard the box open and close, never a code.
    assert.deepEqual(events.filter((e) => e.conversationId === w.ctx.conversationId).map((e) => !!e.wait), [true, false])
    assert.ok(!JSON.stringify(events).includes(CODE))
  } finally {
    off()
    w.cleanup()
  }
})

test('a code she gives for a page is hers on the server too: the page\'s echo of it, grouped or spaced, never reaches the model, and the agent cannot type it', async () => {
  quietChannels()
  const w = browserWorld('ask')
  try {
    // After a code is in, the page says it back, as many do: grouped, spaced, in small letters.
    const send = w.desktop.send.bind(w.desktop)
    w.desktop.send = (raw: string) => {
      const msg = JSON.parse(raw)
      if (msg.op !== 'snapshot' || !w.ops('fill').length) return send(raw)
      w.desktop.sent.push(msg)
      const text = 'Comprobando el código 482 913… (482-913, 4 8 2 9 1 3, 482.913). Otro: x7k9q2 · X7K9 Q2'
      queueMicrotask(() => w.desktop.emit('message', JSON.stringify({ id: msg.id, result: { url: w.desktop.url, title: 'Verificar 482913', text, elements: '[e3] textbox "Código" (sensible: código de un solo uso)' } })))
    }
    const run = web('browser_code').run({ ref: 'e3', esperar: 10 }, w.ctx)
    await waiting(w.ctx.conversationId)
    herCode(w.app, w.ctx.conversationId, CODE)
    const r = await run
    assert.match(r.content, /^Puse el código que te dio tu persona en su campo/)
    assert.match(r.content, /Comprobando el código/, 'the page is still read')
    for (const form of [CODE, '482 913', '482-913', '4 8 2 9 1 3', '482.913']) assert.ok(!r.content.includes(form), form)
    const later = await web('browser_snapshot').run({}, w.ctx)
    for (const form of [CODE, '482 913', '482-913', '4 8 2 9 1 3']) assert.ok(!later.content.includes(form), form)
    assert.match(later.content, /x7k9q2/, 'nothing else is hidden')
    // An alphanumeric one, said back in small letters or in two groups.
    const second = web('browser_code').run({ ref: 'e3', esperar: 10 }, w.ctx)
    await waiting(w.ctx.conversationId)
    herCode(w.app, w.ctx.conversationId, 'X7K9-Q2')
    const r2 = await second
    for (const form of ['x7k9q2', 'X7K9 Q2', 'X7K9Q2']) assert.ok(!r2.content.includes(form), form)
    // What she gave is hers: the agent cannot type it anywhere, whole or as the page grouped it.
    assert.equal(carriesMasked(w.ctx.conversationId, CODE), true)
    assert.equal(carriesMasked(w.ctx.conversationId, 'X7K9Q2'), true)
  } finally {
    w.cleanup()
  }
})

test('a code she typed for one wait never goes to another that took its place meanwhile', () => {
  const w = world('ask')
  const id = w.ctx.conversationId
  try {
    let a: string | undefined
    let b: string | undefined
    const first = openCodeWait(id, { kind: 'field', surface: 'browser', place: 'cuenta.ejemplo.com', looking: false }, (c) => (a = c))
    // Its time ran out while she typed, and another page now waits for a code.
    first.close()
    openCodeWait(id, { kind: 'field', surface: 'browser', place: 'otro.example', looking: false }, (c) => (b = c))
    assert.throws(() => herCode(w.app, id, CODE, first.id), (e: any) => e.status === 409 && /otro\.example/.test(e.message))
    assert.deepEqual([a, b], [undefined, undefined])
    assert.equal(codeWaiting(id)?.place, 'otro.example', 'the other one still waits')
    assert.equal(w.conversations.messages(id).length, 0, 'no bubble for a code that went nowhere')
    // For the one that waits, by its id (or with none, from an app that does not send it): it goes.
    assert.equal(herCode(w.app, id, CODE, codeWaiting(id)!.id).place, 'otro.example')
    assert.equal(b, CODE)
  } finally {
    w.cleanup()
  }
})

test('browser_code: never a password, a card or the box a message is written in; and when nothing comes it says so and waits no more', async () => {
  quietChannels()
  const w = browserWorld('ask')
  try {
    await assert.rejects(async () => web('browser_code').describe({ ref: 'e2' }, w.ctx), /contraseña o de tarjeta: ahí no va un código/)
    await assert.rejects(async () => web('browser_code').describe({ ref: 'e5' }, w.ctx), /no es de código/)
    await assert.rejects(web('browser_code').run({ ref: 'e1' }, w.ctx), /no es de código/)
    const r = await web('browser_code').run({ ref: 'e3', esperar: 5 }, w.ctx)
    assert.match(r.content, /^Tu persona no escribió el código en 5 s\. Puedes esperar más con browser_code/)
    assert.equal(r.outcome, 'unverified')
    assert.equal(w.ops('fill').length, 0)
    assert.equal(codeWaiting(w.ctx.conversationId), undefined)
  } finally {
    w.cleanup()
  }
})

test('browser_code: a code Faro reads never goes where money is confirmed, nor to a site that is not hers; another site\'s never crosses', async () => {
  const dir = quietChannels()
  const w = browserWorld('ask')
  try {
    w.app.db.setSetting(CODES_SETTING, true)
    // The SMS names this site, but nothing makes the site hers (no Cofre, never opened for her): not put.
    paths.messagesDb = chatDb(dir, [{ text: SMS }])
    const strange = await web('browser_code').run({ ref: 'e3', esperar: 5 }, w.ctx)
    assert.match(strange.content, /no puedo comprobar que cuenta\.ejemplo\.com sea quien se lo envió/)
    assert.equal(w.ops('fill').length, 0)
    // A page that shows money: Faro does not look; she can still give it.
    w.cofre('cuenta.ejemplo.com')
    paths.messagesDb = chatDb(dir, [{ text: 'Ejemplo: Tu código de verificación es 771204' }])
    w.desktop.shown = 'Confirma la transferencia de 500,00 € a Marta con el código que te enviamos'
    const run = web('browser_code').run({ ref: 'e3', esperar: 5 }, w.ctx)
    await waiting(w.ctx.conversationId)
    assert.equal(codeWaiting(w.ctx.conversationId)?.looking, false)
    const money = await run
    assert.match(money.content, /^Aquí se confirma dinero: ese código lo pone tu persona/)
    assert.equal(w.ops('fill').length, 0)
    // What she gave under another site's «Te toca» never comes out here.
    const other = openCodeWait(w.ctx.conversationId, { kind: 'handoff', surface: 'browser', place: 'otro.example', looking: false })
    assert.equal(giveCode(w.ctx.conversationId, '665544')?.place, 'otro.example')
    other.close()
    assert.equal(takeGivenCode(w.ctx.conversationId, 'browser', 'cuenta.ejemplo.com'), undefined)
    assert.equal(takeGivenCode(w.ctx.conversationId, 'mac', 'otro.example'), undefined)
    assert.equal(takeGivenCode(w.ctx.conversationId, 'browser', 'www.otro.example'), '665544', 'the same site, once')
    assert.equal(takeGivenCode(w.ctx.conversationId, 'browser', 'otro.example'), undefined)
  } finally {
    w.desktop.shown = 'Verifica que eres tú.'
    w.cleanup()
  }
})

test('under «Te toca»: a box for the code when the handoff asks for one; what she gives goes into the page\'s code field once she gives the window back', async () => {
  quietChannels()
  const w = browserWorld('ask')
  try {
    const run = web('browser_handoff').run({ reason: 'Escribe el código que te llegó por SMS', motivo: 'codigo' }, w.ctx)
    await waiting(w.ctx.conversationId)
    assert.deepEqual(({ ...codeWaiting(w.ctx.conversationId)!, id: '', since: 0 }), { id: '', since: 0, kind: 'handoff', surface: 'browser', place: 'cuenta.ejemplo.com', web: true, looking: false })
    const w2 = herCode(w.app, w.ctx.conversationId, CODE)
    assert.equal(w2.kind, 'handoff', 'the app gives the window back after it')
    assert.deepEqual(w.conversations.messages(w.ctx.conversationId).map((m) => [m.source, m.content]), [['code', MASK]], 'her bubble, masked')
    w.desktop.handBack(w.ctx.conversationId)
    const r = await run
    assert.match(r.content, /^Tu persona te dio el código y lo puse en su campo \[e3\]/)
    assert.deepEqual(w.ops('fill').map((m) => [m.params.ref, m.params.value]), [['e3', CODE]])
    assert.ok(!r.content.includes(CODE))
    // A handoff for something else has no box.
    const captcha = browserWorld('ask')
    try {
      const other = web('browser_handoff').run({ reason: 'Resuelve el rompecabezas' }, captcha.ctx)
      for (let i = 0; i < 50 && !captcha.ops('takeover').length; i++) await new Promise((res) => setTimeout(res, 10))
      await new Promise((res) => setTimeout(res, 30))
      assert.equal(codeWaiting(captcha.ctx.conversationId), undefined)
      captcha.desktop.handBack(captcha.ctx.conversationId)
      await other
    } finally {
      captcha.cleanup()
    }
  } finally {
    w.cleanup()
  }
})

test('the turn that goes on after «Listo, sigue» is told where her code is, never the code', () => {
  assert.match(CODE_GIVEN_NOTE, /browser_code/)
  assert.ok(!/\d{4}/.test(CODE_GIVEN_NOTE))
})

// ── The Mac ──

const FAKE = resolve(import.meta.dirname, 'fixtures/fake-macctl.mjs')
class ModeEngine extends MacEngine {
  calls: { cmd: string; args: any }[] = []
  constructor() {
    super(() => process.execPath, (mode) => macctlEnv(mode), [FAKE])
  }
  call<T = any>(cmd: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    this.calls.push({ cmd, args })
    return super.call<T>(cmd, args, timeoutMs)
  }
  last(cmd: string) {
    return [...this.calls].reverse().find((c) => c.cmd === cmd)?.args
  }
}
const engines: MacEngine[] = []
after(() => {
  for (const e of engines) e.stop()
  setMacEngine(undefined)
})

test('mac_code: the code of that app goes into its code field (a protected one as her secrets go), masked in everything the model reads after', async () => {
  const dir = quietChannels()
  const e = new ModeEngine()
  engines.push(e)
  setMacEngine(e)
  const w = world('ask', ['sí, usa mis códigos'])
  try {
    paths.messagesDb = chatDb(dir, [{ text: 'ACME: Tu código de verificación es 482913', handle: 'ACME' }])
    await assert.rejects(async () => mac('mac_code').describe({ app: 'Acme', element: 4 }, w.ctx), /de contraseña: ahí no va un código/)
    await assert.rejects(async () => mac('mac_code').describe({ app: 'Acme', element: 26 }, w.ctx), /no es de código/)
    const a = await mac('mac_code').describe({ app: 'Acme', element: 22 }, w.ctx)
    assert.deepEqual([a.tool, a.tier], ['mac_code', 1])
    const r = await mac('mac_code').run({ app: 'Acme', element: 22 }, { ...w.ctx, action: a })
    assert.match(r.content, /^Puse el código de sus Mensajes en su campo/)
    assert.deepEqual([e.last('act').steps[0].value, e.last('act').steps[0].secret], [CODE, true])
    // The app shows what was written wherever it likes: the model never reads it.
    assert.ok(!r.content.includes(CODE), r.content)
    const ui = await mac('mac_ui').run({ app: 'Acme' }, w.ctx)
    assert.ok(!ui.content.includes(CODE))
    // She gives one for an app that waits: it goes there, not as text.
    const run = mac('mac_code').run({ app: 'Acme', element: 25 }, w.ctx)
    await waiting(w.ctx.conversationId)
    assert.equal(codeWaiting(w.ctx.conversationId)?.surface, 'mac')
    herCode(w.app, w.ctx.conversationId, '771 204')
    const mine = await run
    assert.match(mine.content, /^Puse el código que te dio tu persona en su campo/)
    assert.equal(e.last('act').steps[0].value, '771204')
  } finally {
    e.stop()
    w.cleanup()
  }
})

test('a code she gives under a Mac «Te toca» on a page of her browser is that site\'s: never another site\'s page in the same browser, never the browser as an app', async () => {
  quietChannels()
  const e = new ModeEngine()
  engines.push(e)
  setMacEngine(e)
  const w = world('ask')
  const id = w.ctx.conversationId
  try {
    // Faro aims at GitHub's code field in her Chrome (element 23 is on https://github.com), reads it, and hands over.
    await mac('mac_code').describe({ app: 'Google Chrome', element: 23 }, w.ctx)
    await mac('mac_ui').run({ app: 'Google Chrome' }, w.ctx)
    // (The fake helper hands back 40 ms after a reason that says «auto».)
    const handoff = mac('mac_handoff').run({ reason: 'auto: escribe el código de GitHub', motivo: 'codigo' }, w.ctx)
    for (let i = 0; i < 4000 && !codeWaiting(id); i++) await new Promise((r) => setImmediate(r))
    const box = codeWaiting(id)
    assert.deepEqual(box && [box.kind, box.surface, box.place, box.web], ['handoff', 'mac', 'github.com', true], 'the card names the site, not the browser')
    herCode(w.app, id, CODE)
    assert.match((await handoff).content, /^Tu persona te dio el código \(no lo ves\): ponlo con mac_code/)
    // The page in her Chrome is now another site's: her GitHub code does not go there.
    const elsewhere = await mac('mac_code').run({ app: 'Google Chrome', element: 24, esperar: 5 }, w.ctx)
    assert.match(elsewhere.content, /^Tu persona no escribió el código en 5 s/)
    assert.ok(!e.calls.some((c) => c.cmd === 'act' && JSON.stringify(c.args).includes(CODE)), 'never written on evil.example')
    // On GitHub's page it goes.
    const there = await mac('mac_code').run({ app: 'Google Chrome', element: 23 }, w.ctx)
    assert.match(there.content, /^Puse el código que te dio tu persona en su campo/)
    assert.deepEqual([e.last('act').steps[0].value, e.last('act').steps[0].pageOrigin], [CODE, 'https://github.com'])
    // One she gave for the browser as an app (no page known) never goes into a page of it.
    const asApp = openCodeWait(id, { kind: 'handoff', surface: 'mac', place: 'Google Chrome', looking: false })
    assert.equal(giveCode(id, '771204')?.web, false)
    asApp.close()
    assert.equal(takeGivenCode(id, 'mac', 'github.com', true), undefined)
    assert.equal(takeGivenCode(id, 'mac', 'Google Chrome', true), undefined)
    assert.equal(takeGivenCode(id, 'mac', 'Google Chrome'), '771204', 'the app\'s own field, once')
  } finally {
    w.cleanup()
  }
  // With no code field aimed at, the one site the browser's last reading showed (as the browser says it, not the page).
  const shop = world('ask')
  try {
    await mac('mac_ui').run({ app: 'Chrome Shop' }, shop.ctx)
    const handoff = mac('mac_handoff').run({ reason: 'auto: escribe el código que te llegó', motivo: 'codigo' }, shop.ctx)
    for (let i = 0; i < 4000 && !codeWaiting(shop.ctx.conversationId); i++) await new Promise((r) => setImmediate(r))
    const box = codeWaiting(shop.ctx.conversationId)
    assert.deepEqual(box && [box.place, box.web], ['tienda.example', true])
    await handoff
  } finally {
    shop.cleanup()
  }
})
