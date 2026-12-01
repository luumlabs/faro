import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  AppleTimeout,
  SCRIPTS,
  appleError,
  appleTime,
  appleTools,
  cleanLabel,
  contactsFromRaw,
  emailIn,
  findShortcut,
  fmtBirthday,
  formatMail,
  imessageSend,
  sendCheck,
  isPhone,
  matchPeople,
  noteHtml,
  parseShortcuts,
  paths,
  phoneKey,
  pickAddress,
  quoteOriginal,
  replySender,
  reSubject,
  resetAppleCaches,
  runner,
  snippet,
  specialMailbox,
  splitList,
  textFromAttributedBody,
} from '../src/tools/apple.ts'
import { allToolNames } from '../src/tools/registry.ts'
import { TOOL_GROUPS, TEMPLATES } from '../src/agents/agents.ts'
import type { Action } from '../src/gate/policy.ts'
import type { ToolResult } from '../src/tools/types.ts'

/*
 * No test here talks to Mail, Contacts, Notes, Messages or Shortcuts: the runner is swapped for fixtures.
 * The only real osascript calls run scripts that never address an app (no permission prompts).
 */

const real = { ...runner }
// Never her own history: unless a test makes a fixture, there is none to read.
const realDb = join(tmpdir(), 'faro-sin-historial', 'chat.db')
paths.messagesDb = realDb
sendCheck.waitMs = 200
sendCheck.stepMs = 20
afterEach(() => {
  Object.assign(runner, real)
  paths.messagesDb = realDb
  resetAppleCaches()
})

type AnyTool = { name: string; describe(a: any, c: any): Promise<Action>; run(a: any, c: any): Promise<ToolResult> }
const tool = (name: string) => [...appleTools, imessageSend].find((t) => t.name === name) as unknown as AnyTool
const ctx = (extra: Record<string, unknown> = {}) => ({ signal: new AbortController().signal, agent: { tools: ['contacts'] }, ...extra }) as any

const RAW = {
  ids: ['p1', 'p2', 'p3', 'p4', 'p5'],
  names: ['Ana López', 'Ana Moreno', 'Pedro Gómez', 'Mami', 'Lucía Pérez'],
  nicknames: [null, null, 'Peter', null, null],
  orgs: [null, 'Acme', null, null, 'Faro SA'],
  phoneValues: [['+34 600 11 22 33', '+34 911 22 33 44'], ['+34 622 00 00 00'], ['+52 55 1234 5678', '+52 55 8765 4321'], [], ['+1 415 555 0100']],
  phoneLabels: [['_$!<Mobile>!$_', '_$!<Home>!$_'], ['iPhone'], ['_$!<Home>!$_', '_$!<Work>!$_'], [], ['_$!<Mobile>!$_']],
  emailValues: [['ana@example.com'], ['ana.m@example.com', 'ana@acme.example'], ['pedro@example.com'], ['mami@example.com'], ['lucia@example.com']],
  emailLabels: [['_$!<Home>!$_'], ['_$!<Home>!$_', '_$!<Work>!$_'], [null], [null], ['_$!<Work>!$_']],
  birthdays: [[1960, 5, 12], null, [1604, 3, 1], null, null],
  me: { name: 'Yo', related: [{ label: '_$!<Mother>!$_', value: 'Ana López' }] },
}

/** A fake JXA runner: contacts come from RAW, everything else from `handlers`, and every call is recorded. */
function fakeJxa(handlers: Record<string, (args: any) => any> = {}) {
  const calls: { app: string; script: string; args: any }[] = []
  runner.jxa = async (app, script, args) => {
    calls.push({ app, script, args })
    if (script === SCRIPTS.contactsIndex) return RAW
    const name = Object.entries(SCRIPTS).find(([, s]) => s === script)?.[0]
    const h = name ? handlers[name] : undefined
    if (!h) throw new Error(`unexpected script ${name}`)
    return h(args)
  }
  return calls
}

test('apple: addresses, phones and labels', () => {
  assert.equal(emailIn('ana@example.com'), 'ana@example.com')
  assert.equal(emailIn('Ana López <ana@example.com>'), 'ana@example.com')
  assert.equal(emailIn('mailto:ana@example.com'), 'ana@example.com')
  assert.equal(emailIn('mamá'), undefined)
  assert.ok(isPhone('+34 600 11 22 33') && isPhone('(55) 1234-5678') && !isPhone('mamá') && !isPhone('12'))
  assert.equal(phoneKey('+34 600 11 22 33'), phoneKey('600112233'))
  assert.deepEqual(splitList('a@x.com, mamá; b@y.com\n'), ['a@x.com', 'mamá', 'b@y.com'])
  assert.equal(cleanLabel('_$!<Mobile>!$_'), 'móvil')
  assert.equal(cleanLabel('iPhone'), 'iPhone')
  assert.equal(fmtBirthday([1960, 5, 12]), '12 de mayo de 1960')
  assert.equal(fmtBirthday([1604, 3, 1]), '1 de marzo')
  assert.equal(specialMailbox('Enviados'), 'sentMailbox')
  assert.equal(specialMailbox('bandeja de entrada'), 'inbox')
  assert.equal(specialMailbox('Facturas'), undefined)
  assert.equal(reSubject('Cena'), 'Re: Cena')
  assert.equal(reSubject('RE: Cena'), 'RE: Cena')
})

test('apple: contacts resolve names, nicknames and «mamá» from the person\'s own card', () => {
  const index = contactsFromRaw(RAW)
  const names = (q: string) => matchPeople(index, q).map((p) => p.name)
  assert.deepEqual(names('mamá'), ['Ana López'], 'related name Mother on my card')
  assert.deepEqual(names('mi mamá'), ['Ana López'])
  assert.deepEqual(names('ana lopez'), ['Ana López'], 'accents and case do not matter')
  assert.deepEqual(names('Peter'), ['Pedro Gómez'], 'nickname')
  assert.deepEqual(names('Ana'), ['Ana López', 'Ana Moreno'], 'ambiguous is returned, not guessed')
  assert.deepEqual(names('Acme'), ['Ana Moreno'], 'company')
  assert.deepEqual(names('600112233'), ['Ana López'], 'phone')
  assert.deepEqual(names('lucia@example.com'), ['Lucía Pérez'], 'email')
  assert.deepEqual(names('papá'), [])
  // Without a related name, «mamá» falls back to a contact called Mami.
  assert.deepEqual(matchPeople({ ...index, related: [] }, 'mamá').map((p) => p.name), ['Mami'])

  const [ana, anaM, pedro, mami] = index.people
  assert.deepEqual(pickAddress(ana!, 'phone'), { address: '+34600112233', name: 'Ana López', display: 'Ana López (+34 600 11 22 33)' }, 'the mobile wins')
  assert.equal(pickAddress(ana!, 'email').address, 'ana@example.com')
  assert.throws(() => pickAddress(anaM!, 'email'), /varios correos: ana\.m@example\.com \(casa\), ana@acme\.example \(trabajo\)/)
  assert.throws(() => pickAddress(pedro!, 'phone'), /varios teléfonos/)
  assert.equal(pickAddress(mami!, 'phone').address, 'mami@example.com', 'an Apple ID email works for iMessage')
})

test('apple: mail_send shows recipients, subject and the full body, then sends exactly that', async () => {
  const calls = fakeJxa({ mailCompose: () => ({ sent: true }) })
  const send = tool('mail_send')
  const body = `Hola mamá,\n\nllego tarde. ${'x'.repeat(3000)}\n"; do shell script "rm -rf ~"`
  const action = await send.describe({ to: 'mamá', cc: 'Pedro <pedro@example.com>', subject: 'Llego tarde', body }, ctx())
  assert.equal(action.tier, 2)
  assert.equal(action.category, 'messages')
  assert.equal(action.details.Para, 'Ana López <ana@example.com>')
  assert.equal(action.details.CC, 'Pedro <pedro@example.com>')
  assert.equal(action.details.Asunto, 'Llego tarde')
  assert.equal(action.details.Mensaje, body, 'the approval shows every character that goes out')
  assert.equal(action.recipient, 'ana@example.com, pedro@example.com')

  const r = await send.run({ to: 'mamá', subject: 'Llego tarde', body }, ctx({ action }))
  assert.match(r.content, /enviado a Ana López/)
  const sent = calls.find((c) => c.script === SCRIPTS.mailCompose)!
  assert.equal(sent.app, 'Mail')
  assert.deepEqual(sent.args, {
    to: [{ address: 'ana@example.com', name: 'Ana López' }],
    cc: [{ address: 'pedro@example.com', name: 'Pedro' }],
    subject: 'Llego tarde',
    body,
    sender: undefined,
    send: true,
  })
  // Text travels as data, never inside the script.
  assert.ok(!SCRIPTS.mailCompose.includes('Llego tarde'))
})

test('apple: ambiguous or unknown contacts are asked back, not guessed', async () => {
  fakeJxa()
  const send = tool('mail_send')
  await assert.rejects(send.describe({ to: 'Ana', subject: 's', body: 'b' }, ctx()), /coincide con varios contactos: Ana López <ana@example\.com>; Ana Moreno/)
  await assert.rejects(send.describe({ to: 'Ana Moreno', subject: 's', body: 'b' }, ctx()), /varios correos/)
  await assert.rejects(send.describe({ to: 'Zacarías', subject: 's', body: 'b' }, ctx()), /No encontré a «Zacarías» en Contactos/)
  await assert.rejects(send.describe({ to: '+34 600 11 22 33', subject: 's', body: 'b' }, ctx()), /es un teléfono, no un correo/)
  await assert.rejects(send.describe({ to: 'ana@example.com', subject: 's', body: 'x'.repeat(20_001) }, ctx()), /demasiado largo/)
})

test('apple: a draft reply quotes the original and goes out from the account that received it', async () => {
  const original = {
    id: 4242,
    subject: 'Cena del viernes',
    from: 'Ana López <ana@example.com>',
    date: '2026-10-30T19:00:00.000Z',
    to: ['Yo <yo@work.example>'],
    cc: [],
    mailbox: 'INBOX',
    account: 'Trabajo',
    accountEmails: ['yo@work.example', 'alias@work.example'],
    content: '¿Vienes?\nTraigo postre.',
  }
  const calls = fakeJxa({ mailGet: () => original, mailCompose: () => ({ drafted: true }) })
  const draft = tool('mail_draft')
  const action = await draft.describe({ to: 'ana@example.com', subject: '', body: 'Sí, voy.', reply_to_id: '4242' }, ctx())
  assert.equal(action.tier, 1)
  assert.equal(action.details.Asunto, 'Re: Cena del viernes')
  assert.equal(action.details.Desde, 'yo@work.example')
  assert.match(action.details['En respuesta a']!, /Cena del viernes/)
  await draft.run({ to: 'ana@example.com', subject: '', body: 'Sí, voy.', reply_to_id: '4242' }, ctx({ action }))
  const composed = calls.find((c) => c.script === SCRIPTS.mailCompose)!.args
  assert.equal(composed.send, false)
  assert.equal(composed.sender, 'yo@work.example')
  assert.match(composed.body, /^Sí, voy\.\n\nEl .* Ana López <ana@example\.com> escribió:\n> ¿Vienes\?\n> Traigo postre\.$/)
  assert.equal(replySender({ to: ['x@other.example'], cc: [], accountEmails: ['a@me.example'] }), 'a@me.example')
  assert.equal(quoteOriginal({ from: 'a', date: null, content: '' }), '')
})

test('apple: an empty Mail is not «no new mail»: a look at the inbox says what Mail holds and where else to look', async () => {
  // A reported case: the morning summary read an empty Apple Mail and said «correo: nada nuevo», while the Proton
  // inbox had that day's mail. Her mail does not reach Mail.
  let mail: { accounts: string[] | null; month: number | null } = { accounts: ['iCloud'], month: 0 }
  fakeJxa({ mailSearch: () => ({ total: 0, rows: [], ...mail }) })
  const look = (args: Record<string, unknown> = {}) => tool('mail_search').run(args, ctx()).then((r) => r.content)
  const elsewhere = 'Eso no dice que tu persona no tenga correo nuevo: si el suyo llega a otro sitio y tienes otra vía para leerlo (una habilidad, un conector, el navegador), míralo ahí; si no, dile que su correo no lo puedes ver.'
  assert.equal(await look({ days: 1, limit: 30 }), `Apple Mail no recibió ningún correo en los últimos 1 días, ni en los últimos 30 (Mail solo tiene la cuenta iCloud). ${elsewhere}`)
  // The inbox named outright is a look too, and so is the first brief's own (unread, today): that one saw only the
  // unread, so it says no more than the month it counted.
  assert.equal(await look({ mailbox: 'entrada', days: 1 }), `Apple Mail no recibió ningún correo en los últimos 1 días, ni en los últimos 30 (Mail solo tiene la cuenta iCloud). ${elsewhere}`)
  assert.equal(await look({ unread: true, days: 1 }), `Apple Mail no recibió ningún correo en los últimos 30 días (Mail solo tiene la cuenta iCloud). ${elsewhere}`)
  assert.equal(await look({ days: 60 }), `Apple Mail no recibió ningún correo en los últimos 60 días (Mail solo tiene la cuenta iCloud). ${elsewhere}`)
  mail = { accounts: [], month: 0 }
  assert.equal(await look(), `Apple Mail no recibió ningún correo en los últimos 14 días, ni en los últimos 30 (Mail no tiene ninguna cuenta). ${elsewhere}`)
  mail = { accounts: null, month: null }
  assert.equal(await look(), `Apple Mail no recibió ningún correo en los últimos 14 días (no pude ver qué cuentas tiene Mail). ${elsewhere}`)
  // A Mail that does get mail: a quiet day is said as that, with how much it gets.
  mail = { accounts: ['iCloud', 'Gmail'], month: 212 }
  assert.equal(await look({ days: 1 }), 'Sin correos en la bandeja de Apple Mail en los últimos 1 días (Mail solo tiene las cuentas iCloud, Gmail; en los últimos 30 días recibió 212). Si el correo de tu persona llega también a otro sitio y tienes otra vía para leerlo, míralo ahí.')
  // Only the unread were looked at: an inbox of mail she already read is not «no mail».
  assert.equal(await look({ unread: true, days: 1 }), 'Sin correos sin leer en la bandeja de Apple Mail en los últimos 1 días (Mail solo tiene las cuentas iCloud, Gmail; en los últimos 30 días recibió 212). Si el correo de tu persona llega también a otro sitio y tienes otra vía para leerlo, míralo ahí.')
  mail = { accounts: ['iCloud'], month: null }
  assert.equal(await look({ unread: true, days: 1 }), `Sin correos sin leer en la bandeja de Apple Mail en los últimos 1 días (Mail solo tiene la cuenta iCloud). ${elsewhere}`)
  // A search for someone or something, or in another mailbox, that finds nothing is only that.
  for (const asked of [{ from: 'ana' }, { query: 'factura' }, { mailbox: 'Enviados' }]) assert.equal(await look(asked), 'Sin correos que coincidan en los últimos 14 días.')
  // The script itself asks Mail for that only when nothing came back.
  assert.match(SCRIPTS.mailSearch, /if \(!rows\.length\) \{\n    try \{ accounts = Mail\.accounts\.name\(\); \} catch \(e\) \{\}\n    try \{ month = Mail\.inbox\.messages\.whose\(\{ dateReceived: \{ _greaterThan: new Date\(Date\.now\(\) - 30 \* 86400000\) \} \}\)\.id\(\)\.length; \} catch \(e\) \{\}\n  \}\n  return JSON\.stringify\(\{ total: total, rows: rows, accounts: accounts, month: month \}\);/)
})

test('apple: mail_search defaults to 14 days, caps results, and mail_read goes to the remembered mailbox', async () => {
  const calls = fakeJxa({
    mailSearch: () => ({
      total: 3,
      rows: [
        { id: 11, date: '2026-11-02T08:15:00.000Z', from: 'Banco <avisos@banco.example>', subject: 'Tu extracto', read: false, mailbox: 'INBOX', account: 'Gmail' },
        { id: 12, date: '2026-11-01T10:00:00.000Z', from: 'Ana <ana@example.com>', subject: 'Cena', read: true, mailbox: 'INBOX', account: 'iCloud' },
      ],
    }),
    mailGet: () => ({ id: 11, subject: 'Tu extracto', from: 'Banco <avisos@banco.example>', date: null, to: [], cc: [], mailbox: 'INBOX', account: 'Gmail', accountEmails: [], content: 'y'.repeat(30_000), attachments: ['extracto.pdf'] }),
  })
  const before = Date.now()
  const r = await tool('mail_search').run({ limit: 500, mailbox: 'Enviados' }, ctx())
  assert.equal(r.tainted, true)
  const args = calls[0]!.args
  assert.equal(args.limit, 50)
  assert.equal(args.special, 'sentMailbox')
  assert.equal(args.mailbox, undefined)
  const days = (before - Date.parse(args.since)) / 86_400_000
  assert.ok(days > 13.9 && days < 14.1, `since is 14 days back (${days})`)
  assert.match(r.content, /2 más recientes de 3 correos/)
  assert.match(r.content, /\[id 11\] .* · De: Banco <avisos@banco\.example> · «Tu extracto» · INBOX · Gmail · NO LEÍDO/)

  const read = await tool('mail_read').run({ id: '11' }, ctx())
  assert.deepEqual(calls[1]!.args, { id: '11', full: true, account: 'Gmail', mailbox: 'INBOX' })
  assert.equal(read.tainted, true)
  assert.match(read.content, /Adjuntos: extracto\.pdf/)
  assert.match(read.content, /\[10000 caracteres más\]$/, 'body truncated at 20k')
  await assert.rejects(tool('mail_read').run({ id: '11; do shell script' }, ctx()), /Id de correo inválido/)
  assert.match(formatMail({ id: 1, subject: '', from: 'a@x.com', replyTo: 'b@y.com', date: null, to: [], cc: [], mailbox: null, account: null, accountEmails: [] }), /Responder a: b@y\.com/)
})

test('apple: imessage_send resolves «mamá» to her mobile and sends to exactly the approved number', async () => {
  fakeJxa()
  const sent: { script: string; argv: string[] }[] = []
  runner.applescript = async (_app, script, argv) => (sent.push({ script, argv }), 'ok')
  const send = tool('imessage_send')
  const action = await send.describe({ to: 'mamá', text: 'Llego tarde "hoy"' }, ctx())
  assert.equal(action.tier, 2)
  assert.equal(action.recipient, '+34600112233')
  assert.equal(action.details.Para, 'Ana López (+34 600 11 22 33)')
  assert.equal(action.details.Mensaje, 'Llego tarde "hoy"')
  await send.run({ to: 'otra persona', text: 'cambiado' }, ctx({ action }))
  assert.deepEqual(sent, [{ script: SCRIPTS.imessageSend, argv: ['+34600112233', 'Llego tarde "hoy"'] }])
  await assert.rejects(send.describe({ to: 'Pedro', text: 'hola' }, ctx()), /varios teléfonos/)
})

test('apple: imessage_send says so when Messages marks the message as not delivered', async () => {
  fakeJxa()
  runner.applescript = async () => 'ok'
  const dir = mkdtempSync(join(tmpdir(), 'faro-sent-'))
  try {
    const path = join(dir, 'chat.db')
    const db = new DatabaseSync(path)
    db.exec(`
      CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, service TEXT);
      CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT, handle_id INTEGER DEFAULT 0, date INTEGER, is_from_me INTEGER DEFAULT 0, is_sent INTEGER DEFAULT 0, is_delivered INTEGER DEFAULT 0, error INTEGER DEFAULT 0);
      INSERT INTO handle (id, service) VALUES ('+34600112233', 'iMessage');
    `)
    // The previous message to her went out fine, long ago; the one just sent was refused.
    db.prepare('INSERT INTO message (text, handle_id, date, is_from_me, is_sent, is_delivered, error) VALUES (?, 1, ?, 1, 1, 1, 0)').run('antes', appleNs('2026-01-01T10:00:00Z'))
    db.prepare('INSERT INTO message (text, handle_id, date, is_from_me, is_sent, is_delivered, error) VALUES (?, 1, ?, 1, 0, 0, 22)').run('hola', BigInt(Math.round((Date.now() / 1000 - 978_307_200) * 1e9)))
    db.close()
    paths.messagesDb = path
    const send = tool('imessage_send')
    const action = await send.describe({ to: '+34 600 11 22 33', text: 'hola' }, ctx())
    await assert.rejects(send.run({ to: '+34 600 11 22 33', text: 'hola' }, ctx({ action })), /no entregado.*No salió por SMS/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apple: a send cut short by a timeout is an unknown outcome, never «try again»; reads keep their wording', async () => {
  fakeJxa({ mailCompose: () => { throw new AppleTimeout(appleError('Mail', '', { killed: true, timeoutMs: 60_000 })) } })
  const mail = tool('mail_send')
  const action = await mail.describe({ to: 'ana@example.com', subject: 'Cena', body: 'A las 9' }, ctx())
  const sent = await mail.run({ to: 'ana@example.com', subject: 'Cena', body: 'A las 9' }, ctx({ action }))
  assert.deepEqual({ outcome: sent.outcome, effect: sent.effect, next: sent.next }, { outcome: 'unverified', effect: 'unknown', next: 'observe' })
  assert.match(sent.content, /pudo haberse enviado.*Enviados \(mail_search\)/)
  assert.doesNotMatch(sent.content, /vuelve a intentarlo/)

  runner.applescript = async () => { throw new AppleTimeout(appleError('Messages', 'execution error: Messages got an error: AppleEvent timed out. (-1712)')) }
  const im = tool('imessage_send')
  const imAction = await im.describe({ to: '+34 600 11 22 33', text: 'hola' }, ctx())
  const said = await im.run({ to: '+34 600 11 22 33', text: 'hola' }, ctx({ action: imAction }))
  assert.equal(said.outcome, 'unverified')
  assert.match(said.content, /pudo haberse enviado.*messages_recent/)

  // Any other failure is still a plain failure (nothing went out).
  runner.applescript = async () => { throw new Error(appleError('Messages', '... (-1743)')) }
  await assert.rejects(im.run({ to: '+34 600 11 22 33', text: 'hola' }, ctx({ action: imAction })), /Automatización › Faro › Mensajes/)
  // A read that times out keeps saying it can be tried again.
  fakeJxa({ mailSearch: () => { throw new AppleTimeout(appleError('Mail', '', { killed: true, timeoutMs: 90_000 })) } })
  await assert.rejects(tool('mail_search').run({}, ctx()), /tardó demasiado.*vuelve a intentarlo/)
})

test('apple: contacts_find lists phones, emails and birthdays', async () => {
  fakeJxa()
  const r = await tool('contacts_find').run({ query: 'mamá' }, ctx())
  assert.equal(r.content, 'Ana López\n  Tel. móvil: +34 600 11 22 33\n  Tel. casa: +34 911 22 33 44\n  Correo casa: ana@example.com\n  Cumpleaños: 12 de mayo de 1960')
  assert.match((await tool('contacts_find').run({ query: 'nadie' }, ctx())).content, /No encontré/)
})

test('apple: notes escape HTML, search skips deleted notes, and unknown folders are reported', async () => {
  assert.equal(noteHtml('Compras <hoy>', 'pan & leche\n\n"huevos"'), '<div><h1>Compras &lt;hoy&gt;</h1></div><div>pan &amp; leche</div><div><br></div><div>&quot;huevos&quot;</div>')
  for (const width of [40, 180]) {
    const s = snippet('a'.repeat(100) + ' la clave wifi es 1234 ' + 'b'.repeat(300), 'CLAVE WIFI', width)
    assert.ok(s.startsWith('…') && s.endsWith('…') && s.includes('la clave wifi') && s.length <= width + 2, s)
  }
  assert.equal(snippet('corta', 'nada'), 'corta')
  const calls = fakeJxa({
    notesCreate: (a) => (a.folder === 'Nope' ? { error: 'no_folder', folders: ['Notas', 'Viajes'] } : { id: 'x-coredata://A/ICNote/p9', folder: 'Notas' }),
    notesSearch: () => ({
      total: 2,
      rows: [
        { id: 'x-coredata://A/ICNote/p1', title: 'Wifi', modified: '2026-11-01T10:00:00Z', folder: 'Recently Deleted', text: 'clave vieja' },
        { id: 'x-coredata://A/ICNote/p2', title: 'Casa', modified: '2026-11-01T10:00:00Z', folder: 'Notas', text: 'la clave del wifi' },
      ],
    }),
    notesGet: () => ({ id: 'x-coredata://A/ICNote/p2', title: 'Casa', folder: 'Notas', modified: null, locked: false, text: 'la clave del wifi' }),
  })
  const created = await tool('notes_create').run({ title: 'Compras', body: 'pan' }, ctx())
  assert.match(created.content, /Nota «Compras» creada en Notas/)
  assert.equal(calls.at(-1)!.args.html, '<div><h1>Compras</h1></div><div>pan</div>')
  await assert.rejects(tool('notes_create').run({ title: 'x', body: 'y', folder: 'Nope' }, ctx()), /No existe la carpeta «Nope» en Notas\. Carpetas: Notas, Viajes\./)
  const found = await tool('notes_search').run({ query: 'clave' }, ctx())
  assert.ok(!found.content.includes('p1') && found.content.includes('[id x-coredata://A/ICNote/p2] «Casa» · Notas'))
  assert.equal(found.tainted, true)
  assert.match((await tool('notes_read').run({ id: 'x-coredata://A/ICNote/p2' }, ctx())).content, /la clave del wifi/)
  await assert.rejects(tool('notes_read').run({ id: '../../etc' }, ctx()), /Id de nota inválido/)
})

test('apple: shortcuts run only by an exact name from the list, by identifier, with input as a file', async () => {
  const listing = 'Llegar a casa (0A1B2C3D-0000-4000-8000-000000000001)\nModo foco (0A1B2C3D-0000-4000-8000-000000000002)\nModo foco trabajo (0A1B2C3D-0000-4000-8000-000000000003)\n'
  assert.deepEqual(parseShortcuts(listing)[0], { name: 'Llegar a casa', id: '0A1B2C3D-0000-4000-8000-000000000001' })
  const list = parseShortcuts(listing)
  assert.equal(findShortcut(list, 'llegar a CASA').name, 'Llegar a casa')
  assert.throws(() => findShortcut(list, 'Modo'), /¿Quisiste decir: «Modo foco», «Modo foco trabajo»\?/)
  assert.throws(() => findShortcut(list, 'Abrir la puerta'), /No tienes un atajo llamado «Abrir la puerta»/)

  const runs: { args: string[]; input?: string }[] = []
  runner.shortcuts = async (args) => {
    if (args[0] === 'list') return listing
    const i = args.indexOf('--input-path')
    runs.push({ args, input: i > 0 ? readFileSync(args[i + 1]!, 'utf8') : undefined })
    writeFileSync(args[args.indexOf('--output-path') + 1]!, 'Puerta del garaje abierta')
    return ''
  }
  const run = tool('shortcuts_run')
  const action = await run.describe({ name: 'llegar a casa', input: '-e algo' }, ctx())
  assert.equal(action.tier, 2)
  assert.equal(action.category, 'mac_sensitive')
  assert.deepEqual(action.details, { Atajo: 'Llegar a casa', Entrada: '-e algo' })
  const r = await run.run({ name: 'llegar a casa', input: '-e algo' }, ctx({ action }))
  assert.equal(runs[0]!.args[1], '0A1B2C3D-0000-4000-8000-000000000001', 'runs by identifier, not by a name that could look like an option')
  assert.equal(runs[0]!.input, '-e algo')
  assert.match(r.content, /Puerta del garaje abierta/)
  await assert.rejects(run.describe({ name: 'rm -rf' }, ctx()), /No tienes un atajo/)
})

// ── Messages history (a fixture chat.db with the same tables macOS uses) ──

function attributedBody(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8')
  const len = bytes.length < 0x80 ? Buffer.from([bytes.length]) : Buffer.from([0x81, bytes.length & 0xff, bytes.length >> 8])
  return Buffer.concat([
    Buffer.from('\x04\x0bstreamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString\x00\x84\x84\x08NSObject\x00\x85\x92\x84\x84\x84\x08NSString\x01\x94\x84\x01+', 'latin1'),
    len,
    bytes,
    Buffer.from('\x86\x84\x02iI\x01', 'latin1'),
  ])
}

const appleNs = (iso: string) => BigInt(Date.parse(iso) / 1000 - 978_307_200) * 1_000_000_000n

function chatDb(dir: string): string {
  const path = join(dir, 'chat.db')
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, service TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, chat_identifier TEXT, display_name TEXT, service_name TEXT);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, attributedBody BLOB, handle_id INTEGER DEFAULT 0, date INTEGER,
      is_from_me INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0, cache_has_attachments INTEGER DEFAULT 0);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER DEFAULT 0);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    INSERT INTO handle (id, service) VALUES ('+34600112233', 'iMessage'), ('pedro@example.com', 'iMessage'), ('+14155550100', 'SMS');
    INSERT INTO chat (chat_identifier, display_name) VALUES ('+34600112233', ''), ('chat123', 'Familia'), ('+14155550100', '');
    INSERT INTO chat_handle_join VALUES (1, 1), (2, 1), (2, 2), (3, 3);
  `)
  const add = db.prepare('INSERT INTO message (text, attributedBody, handle_id, date, is_from_me, associated_message_type) VALUES (?, ?, ?, ?, ?, ?)')
  const join_ = db.prepare('INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)')
  const msgs: [number, string | null, Buffer | null, number, string, number, number][] = [
    [1, '¿Vienes a cenar?', null, 1, '2026-11-01T20:00:00Z', 0, 0],
    [1, null, attributedBody('Sí, llego a las 9 ' + 'ñ'.repeat(80)), 0, '2026-11-01T20:01:00Z', 1, 0],
    [1, 'Le gustó «Sí»', null, 1, '2026-11-01T20:02:00Z', 0, 2000],
    [2, 'Hola familia', null, 2, '2026-11-01T20:03:00Z', 0, 0],
    [3, 'Reunión mañana', null, 3, '2026-11-01T20:04:00Z', 0, 0],
  ]
  msgs.forEach(([chat, text, body, handle, iso, fromMe, assoc], i) => {
    add.run(text, body, handle, appleNs(iso), fromMe, assoc)
    join_.run(chat, i + 1)
  })
  db.close()
  return path
}

test('apple: attributedBody text and Apple dates decode', () => {
  assert.equal(textFromAttributedBody(attributedBody('Hola')), 'Hola')
  const long = 'é'.repeat(200)
  assert.equal(textFromAttributedBody(attributedBody(long)), long, 'two-byte length prefix')
  assert.equal(textFromAttributedBody(null), '')
  assert.equal(appleTime(Number(appleNs('2026-11-01T20:00:00Z')))?.toISOString(), '2026-11-01T20:00:00.000Z')
  assert.equal(appleTime(Number(appleNs('2026-11-01T20:00:00Z') / 1_000_000_000n))?.toISOString(), '2026-11-01T20:00:00.000Z', 'seconds on older Macs')
})

test('apple: messages_recent reads only the chats with that contact, read-only, with names', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-msgs-'))
  try {
    paths.messagesDb = chatDb(dir)
    fakeJxa()
    const recent = tool('messages_recent')
    const r = await recent.run({ contact: 'mamá' }, ctx())
    assert.equal(r.tainted, true)
    const lines = r.content.split('\n').slice(1)
    assert.equal(lines.length, 3, 'her 1:1 chat and the family group; reactions skipped')
    assert.match(lines[0]!, / · Ana López \(\+34600112233\): ¿Vienes a cenar\?$/)
    assert.match(lines[1]!, / · Tú → Ana López \(\+34600112233\): Sí, llego a las 9 ñ+$/, 'text kept only in attributedBody')
    assert.match(lines[2]!, /^\[Familia\] .* · Pedro Gómez \(pedro@example\.com\): Hola familia$/)
    assert.ok(!r.content.includes('Reunión'))

    const all = await recent.run({ limit: 2 }, ctx())
    assert.match(all.content, /2 mensajes/)
    assert.match(all.content.split('\n').at(-1)!, /Lucía Pérez \(\+14155550100\): Reunión mañana$/)
    assert.match((await recent.run({ contact: '+1 999 999 9999' }, ctx())).content, /No hay conversaciones con/)

    // The file never changes: it was opened read-only.
    const db = new DatabaseSync(paths.messagesDb, { readOnly: true })
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM message').get() as any).n, 5)
    db.close()

    paths.messagesDb = join(dir, 'missing', 'chat.db')
    await assert.rejects(recent.run({}, ctx()), /No hay historial de Mensajes/)
    if (process.getuid?.() !== 0) {
      const locked = join(dir, 'locked.db')
      writeFileSync(locked, '')
      chmodSync(locked, 0)
      paths.messagesDb = locked
      await assert.rejects(recent.run({}, ctx()), /Acceso total al disco › Faro/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apple: macOS errors become the exact permission to grant', () => {
  assert.match(appleError('Mail', 'execution error: Not authorized to send Apple events to Mail. (-1743)'), /Privacidad y seguridad › Automatización › Faro › Mail/)
  assert.match(appleError('Contacts', '... (-1743)'), /Automatización › Faro › Contactos.*Privacidad y seguridad › Contactos/)
  assert.match(appleError('Notes', 'execution error: Error: Error: Can\'t get object. (-1728)'), /No encontré ese elemento en Notas/)
  assert.match(appleError('Mail', '', { killed: true, timeoutMs: 90_000 }), /Mail tardó demasiado en responder \(más de 90 s\)/)
  assert.match(appleError('Mail', 'execution error: Mail got an error: AppleEvent timed out. (-1712)'), /no respondió a tiempo/)
  assert.equal(appleError('Notes', 'execution error: Error: Error: algo raro (-2700)'), 'Notas: algo raro')
})

test('apple: tools are registered in their groups and reach the main agent', () => {
  const names = allToolNames()
  for (const t of ['mail_search', 'mail_read', 'mail_draft', 'mail_send', 'contacts_find', 'notes_search', 'notes_read', 'notes_create', 'shortcuts_list', 'shortcuts_run', 'messages_recent', 'imessage_send'])
    assert.equal(names.filter((n) => n === t).length, 1, t)
  const main = TEMPLATES.find((t) => t.key === 'main')!
  for (const g of ['mail', 'contacts', 'notes', 'shortcuts', 'messages'] as const) {
    assert.ok((TOOL_GROUPS as readonly string[]).includes(g))
    assert.ok(main.tools.includes(g))
  }
  const tiers = Object.fromEntries(appleTools.map((t) => [t.name, t.group]))
  assert.equal(tiers.mail_send, 'mail')
  assert.equal(tiers.messages_recent, 'messages')
})

const darwin = process.platform === 'darwin'

test('apple: every script compiles (osacompile never runs them)', { skip: !darwin }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-osa-'))
  try {
    for (const [name, source] of Object.entries(SCRIPTS)) {
      const js = !source.startsWith('on run')
      assert.doesNotThrow(() => execFileSync('/usr/bin/osacompile', [...(js ? ['-l', 'JavaScript'] : []), '-o', join(dir, `${name}.scpt`), '-e', source], { stdio: 'pipe' }), name)
      assert.ok(!source.includes('${'), `${name} has no template holes`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apple: real osascript passes text as data, maps errors and times out (no app is addressed)', { skip: !darwin }, async () => {
  const nasty = { q: '-e', s: '"); do shell script "echo pwned"; ("', n: 'ñ\n\t' }
  assert.deepEqual(await real.jxa('Mail', 'function run(argv) { return JSON.stringify(JSON.parse(argv[0])) }', nasty, { timeoutMs: 10_000 }), nasty)
  assert.equal(await real.applescript('Messages', 'on run argv\nreturn (item 1 of argv) & "|" & (item 2 of argv)\nend run', ['-e', 'x" & (do shell script "id") & "'], { timeoutMs: 10_000 }), '-e|x" & (do shell script "id") & "')
  await assert.rejects(real.jxa('Notes', "function run() { throw new Error('boom') }", {}, { timeoutMs: 10_000 }), /^Error: Notas: boom$/)
  await assert.rejects(real.jxa('Mail', 'function run() { delay(5); return "{}" }', {}, { timeoutMs: 400 }), (e) => e instanceof AppleTimeout && /Mail tardó demasiado/.test(e.message))
  await assert.rejects(real.jxa('Notes', "function run() { throw new Error('boom') }", {}, { timeoutMs: 10_000 }), (e) => !(e instanceof AppleTimeout))
})

test('apple: a note, a draft or a shortcut cut short by a timeout is an unknown outcome, not «try again»', async () => {
  const cut = () => { throw new AppleTimeout(appleError('Notes', '', { killed: true, timeoutMs: 45_000 })) }
  fakeJxa({ notesCreate: cut, mailCompose: cut })
  const note = await tool('notes_create').run({ title: 'Lista', body: 'leche' }, ctx())
  assert.deepEqual({ outcome: note.outcome, effect: note.effect, next: note.next }, { outcome: 'unverified', effect: 'unknown', next: 'observe' })
  assert.match(note.content, /pudo haberse creado.*notes_search/)
  assert.doesNotMatch(note.content, /vuelve a intentarlo/)

  const mail = tool('mail_draft')
  const mailAction = await mail.describe({ to: 'ana@example.com', subject: 'Cena', body: 'A las 9' }, ctx())
  const draft = await mail.run({ to: 'ana@example.com', subject: 'Cena', body: 'A las 9' }, ctx({ action: mailAction }))
  assert.equal(draft.outcome, 'unverified')
  assert.match(draft.content, /borrador pudo haberse abierto/)

  runner.shortcuts = async (args) => {
    if (args[0] === 'list') return 'Abrir garaje (0A1B2C3D-0000-4000-8000-000000000001)\n'
    throw new AppleTimeout('El atajo tardó demasiado (más de 120 s) y lo detuve.')
  }
  const run = tool('shortcuts_run')
  const action = await run.describe({ name: 'abrir garaje' }, ctx())
  const ran = await run.run({ name: 'abrir garaje' }, ctx({ action }))
  assert.equal(ran.outcome, 'unverified')
  assert.match(ran.content, /pasos ya se hayan ejecutado/)
  assert.doesNotMatch(ran.content, /lo detuve/)

  // Another failure stays a plain failure: nothing was done.
  fakeJxa({ notesCreate: () => { throw new Error('Notas: sin permiso') } })
  await assert.rejects(tool('notes_create').run({ title: 'Lista', body: 'x' }, ctx()), /sin permiso/)
})
