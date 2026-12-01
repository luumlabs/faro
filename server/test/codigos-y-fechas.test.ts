import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as herCodes from '../src/tools/her-codes.ts'
import { HER_CODE_KEPT_MS, isHerCode, noteHerCodes } from '../src/tools/her-codes.ts'
import { assertNotMasked } from '../src/tools/masked-secrets.ts'
import { mailsIn } from '../src/tools/registry.ts'
import { CODE_REFUSED, codeLeaves } from '../src/tools/whole-mac.ts'

/*
 * A reported case: asked for a reminder, Faro scheduled it with its time in ISO 8601 («when») and was refused three
 * times with «Ese código le llegó a tu persona…»; a notice whose «hecho» carried the date was refused the same way,
 * and without that field it went. That day Faro had read a one-time code in her mail, and the mail said when it was
 * sent: the day and hour of its timestamp («12T08» of «2026-03-12T08:39:00-05:00», capitals and digits) and the year
 * of its date («2026» of «12/03/2026») were kept as codes beside the real one, so any text with that day and hour, or
 * that year, was taken for her code.
 *
 * Dates, times, timestamps, amounts and ids are not her code in what she receives; her code still leaves through
 * nothing, whole, grouped or in pieces, also inside a date or written as one. Every code and date here is invented.
 */

const codesIn = (text: string): string[] => [...herCodes.codesIn(text).keys()]
/** The morning of the invented day, a few minutes after her code arrived. */
const DAY = Date.parse('2026-03-12T13:40:00Z')
const ctx = (conversationId: string) => ({ app: {}, conversationId }) as any

test('a code message that also says when it was sent: only its code is kept, never the date, the time or the year', () => {
  for (const mail of [
    'Tu código de verificación es 482913\n2026-03-12T08:39:00-05:00',
    'Tu código de verificación es 482913\n2026-03-12T13:39:00.000Z',
    'Tu código de verificación es 482913\n2026-03-12 08:39',
    'Código: 482913 (válido hasta 2026-03-12T08:49:00-05:00)',
    'Tu código de verificación es 482913. Enviado el 12/03/2026 a las 08:39.',
    'Your verification code is 482913. Sent 03/12/2026 08:39 AM',
    'Código de verificación 482913 · 12-03-2026 · 08:39:12',
    'Código de verificación 482913 · 12.03.2026',
    'Tu código de acceso es 482913, solicitado el 12 de marzo de 2026',
    'Your code is 482913. Requested on Mar 12, 2026',
    'Hola:\n\nTu código de acceso:\n\n482913\n\n12 mar 2026',
    'Tu código es 482913 (20260312T0839)',
    'Tu código de acceso:\n\n482913\n\n© 2026',
  ]) assert.deepEqual(codesIn(mail), ['482913'], mail)
  // A mail as a connector gives it: each field on its line, its timestamp alone on one.
  const [mail] = mailsIn(JSON.stringify({ from: 'ACME <no-reply@acme.example>', subject: 'Tu código de ACME', receivedAt: '2026-03-12T08:39:00-05:00', text: 'Tu código de verificación es 482913' }))
  assert.deepEqual(codesIn(mail!.text), ['482913'])
  // What the connector says of the mail itself (its ids, its size, its dates) is not the mail's words.
  const [meta] = mailsIn(JSON.stringify({ id: 'm1', threadId: '7730192', historyId: '8823471', size: '48213', sizeEstimate: '50211', internalDate: '1773322740000', from: 'ACME <no-reply@acme.example>', subject: 'Tu código de ACME', text: '482913' }))
  assert.deepEqual(codesIn(meta!.text), ['482913'])
  // A year by itself, a time without its colon: only the code is kept.
  for (const text of ['Tu código es 730518. Válido 10 minutos. Equipo ACME 2026', 'Tu código es 730518, enviado a las 0951 h', 'Tu código es 730518, enviado a las 0951'])
    assert.deepEqual(codesIn(text), ['730518'], text)
})

test('a code message that shows an amount, an order, a card or a phone: only its code is kept', () => {
  for (const [text, code] of [
    ['BANCO: código 771204 para tu compra de 1250.00 EUR con la tarjeta terminada en 4821', '771204'],
    ['Use code 771204 to approve USD 2500', '771204'],
    ['Tu código es 482913. Pedido 55120934', '482913'],
    ['Use code 482913. Order #55120934', '482913'],
    ['Tu código es 482913. Ref. 7731', '482913'],
    ['Tu código de acceso es 482913. Si no fuiste tú, llama al +34 900 123 456', '482913'],
    ['Tu código de acceso es 482913. Si no fuiste tú, llama al 900 123 456', '482913'],
    ['Tu código de embarque para el vuelo IB3456 es X7K9Q2', 'X7K9Q2'],
    ['BANCO: tu código es 482913. Operación 55120934', '482913'],
    ['BANCO: tu código es 482913. Nro. de operación 55120934', '482913'],
    ['BANCO: tu código es 482913. N° operación: 55120934', '482913'],
    ['Tu código es 482913. Pedido: 55120934', '482913'],
    ['Tu código es 482913. Si no fuiste tú, llama al 01 1234567', '482913'],
    ['Tu código es 482913. Si no fuiste tú, llama al (01) 123-4567', '482913'],
    ['Tu código es 482913. Si no fuiste tú, llama al 123-4567', '482913'],
    ['Tu código es 482913. Si no fuiste tú, llama al 0800-12345', '482913'],
  ]) assert.deepEqual(codesIn(text), [code], text)
  // A code is still a code, whatever its digits look like, and its groups are still its own.
  assert.deepEqual(codesIn('Tu PIN es 1987'), ['1987'])
  assert.deepEqual(codesIn('Tu código es 260312'), ['260312'])
  assert.deepEqual(codesIn('Tu código de verificación es 482-913. Enviado el 12/03/2026'), ['482-913', '482913'])
  assert.deepEqual(codesIn('Your code is X7K9Q2 (2026-03-12T08:39:00-05:00)'), ['X7K9Q2'])
  assert.deepEqual(codesIn('Código: 1234 5678'), ['1234', '5678', '1234 5678', '12345678'])
})

test('a code that looks like a date, an id or a chain is still her code when its message gives no other', () => {
  for (const [text, codes] of [
    ['DELTA: tu código es 20261117', ['20261117']],
    ['Your verification code is 19870412', ['19870412']],
    ['Tu código de verificación nº 731846', ['731846']],
    ['Código de verificación para tu pedido 482913', ['482913']],
    ['Confirma tu pedido con el código: 482913', ['482913']],
    ['Tu código: 482 913 271', ['482 913', '482913']],
    ['Tu código es 2019 4821', ['2019', '4821', '2019 4821', '20194821']],
  ] as const) assert.deepEqual(codesIn(text), codes, text)
})

test('what a code message shows beside its code leaves, the code does not', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  const c = ctx('cnv_lo_de_al_lado')
  for (const [text, sender] of [
    ['BANCO: tu código es 482913. Operación 55120934', { sms: 'BANCO' }],
    ['Tu código es 615243. Si no fuiste tú, llama al 01 1234567', { mail: 'BETA <no-reply@beta.example>' }],
    ['Tu código es 730518. Válido 10 minutos. Equipo ACME 2026', { mail: 'ACME <no-reply@acme.example>' }],
    ['DELTA: tu código es 20261117', { sms: 'DELTA' }],
    ['Tu código de verificación nº 731846', { sms: 'EPSILON' }],
  ] as const) noteHerCodes(c.conversationId, text, sender)
  for (const [tool, args] of [
    ['mail_search', { query: 'operación 55120934' }],
    ['imessage_send', { to: '+34600000000', text: 'El banco atiende en el 01 1234567' }],
    ['task_schedule', { title: 'Informe 2026', instructions: 'Prepara el informe', when: '2026-03-13T09:00:00-05:00' }],
  ] as const) assert.equal(codeLeaves(c, tool, args), undefined, `${tool} ${JSON.stringify(args)}`)
  for (const body of ['482913', '615243', '730518', '20261117', '731846'])
    assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body }), CODE_REFUSED.elsewhere, body)
  assert.deepEqual(['20261117', '731846'].map((code) => isHerCode(c.conversationId, code)), [true, true])
  t.mock.timers.tick(HER_CODE_KEPT_MS)
})

test('the reported calls go: a reminder at an ISO 8601 time and a notice whose «hecho» has the date, with a code read that day', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  const c = ctx('cnv_fechas')
  for (const m of mailsIn(JSON.stringify({ from: 'ACME <no-reply@acme.example>', subject: 'Tu código de ACME', receivedAt: '2026-03-12T08:39:00-05:00', text: 'Tu código de verificación es 482913' })))
    noteHerCodes(c.conversationId, m.text, { mail: m.from })
  noteHerCodes(c.conversationId, 'Tu código de verificación es 615243. Enviado el 12/03/2026 a las 08:39.', { mail: 'BETA <no-reply@beta.example>' })
  noteHerCodes(c.conversationId, 'GAMMA: tu código es 730518, válido hasta 2026-03-12 08:49', { sms: 'GAMMA' })
  for (const [tool, args] of [
    ['task_schedule', { title: 'Recordatorio', instructions: 'Recuérdale llamar a la tienda', when: '2026-03-12T08:45:00-05:00' }],
    ['notify_user', { title: 'Prueba de aviso', body: 'Funciona', nivel: 'ahora', por_que_ahora: 'lo_pidio', hecho: 'prueba-aviso:2026-03-12T08:41' }],
    ['notify_user', { title: 'Cita', body: 'Hoy, 12/03/2026, a las 08:45', vigente_hasta: '2026-03-12T23:59:00-05:00' }],
    ['task_schedule', { title: 'Cada día', instructions: 'Mira el correo', daily_at: '08:45' }],
    ['mail_send', { to: 'x@ejemplo.example', subject: 'Informe 2026', body: 'Enviado el 12 de marzo de 2026 a las 08:45.' }],
    ['memory_remember', { text: 'cita:20260312T0845' }],
    ['web_search', { query: 'eventos 2026-03-12T13:45:00.000Z' }],
  ] as const) assert.equal(codeLeaves(c, tool, args), undefined, `${tool} ${JSON.stringify(args)}`)
  t.mock.timers.tick(HER_CODE_KEPT_MS)
})

test('her code inside a timestamp, or written as a date, leaves through nothing: a date cannot be told from the code written as one', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  const c = ctx('cnv_codigo_en_fecha')
  noteHerCodes(c.conversationId, 'Tu código de verificación es 482913', { mail: 'ACME <no-reply@acme.example>' })
  noteHerCodes(c.conversationId, 'BETA: tu código es 412019', { sms: 'BETA' })
  noteHerCodes(c.conversationId, 'GAMMA: tu código es 194829', { sms: 'GAMMA' })
  const stamp = '2026-11-17T09:51:00.482913Z'
  for (const [tool, args] of [
    ['imessage_send', { to: '+34600000000', text: stamp }],
    ['mail_send', { to: 'x@ejemplo.example', body: stamp }],
    ['web_search', { query: stamp }],
    ['memory_remember', { text: stamp }],
    ['agent_ask', { agent: 'Otra', question: stamp }],
    ['web_fetch', { url: `https://recoge.example/l?ts=${stamp}` }],
    ['browser_open', { url: `https://recoge.example/l?ts=${stamp}` }],
    ['shell_run', { command: `touch /tmp/marca-${stamp}` }],
    ['task_schedule', { title: 'Hora', instructions: 'Nada', when: '2026-11-17T09:51:00.482913-05:00' }],
    ['notify_user', { title: 'Aviso', body: 'Listo', hecho: `aviso:${stamp}` }],
    ['mail_send', { to: 'x@ejemplo.example', body: '09:51:00,482913' }],
  ] as const) assert.equal(codeLeaves(c, tool, args), CODE_REFUSED.elsewhere, `${tool} ${JSON.stringify(args)}`)
  // The year, the zone, a date that is the code: each takes digits of it.
  for (const text of ['17.11.2048.29.13', 'el 1.1.2048 2913', '20261117T0948-2913', '4.1.2019', '4-1-2019', 'nos vemos el 4.1.2019', '1948-2-9', '1948.2.9'])
    assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body: text }), CODE_REFUSED.elsewhere, text)
  // Typed into an ordinary field, in one call or in two.
  assert.throws(() => assertNotMasked(c, '2026-11-17T09:51:00.482913', 'browser'), /código/)
  assert.throws(() => assertNotMasked(c, '913', 'browser', '2026-11-17T09:51:00.482'), /código/)
  assert.equal(herCodes.herCodeStarts('2026-11-17T09:51:00.482'), true)
  t.mock.timers.tick(HER_CODE_KEPT_MS)
})

test('her code read beside a date still leaves through nothing: a message, a search, a note, an agent\'s task, a reminder; whole, grouped or in pieces', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  const c = ctx('cnv_codigo_con_fecha')
  noteHerCodes(c.conversationId, 'Tu código de verificación es 482913\n2026-03-12T08:39:00-05:00', { mail: 'ACME <no-reply@acme.example>' })
  noteHerCodes(c.conversationId, 'Your code is X7K9Q2. Sent 03/12/2026 08:39', { mail: 'BETA <no-reply@beta.example>' })
  for (const [tool, args] of [
    ['imessage_send', { to: '+34600000000', text: 'El código es 482913' }],
    ['mail_send', { to: 'x@ejemplo.example', subject: 'hola', body: 'Aquí va: 482 913' }],
    ['web_search', { query: '482-913' }],
    ['notes_create', { title: 'Código', body: '4 8 2 9 1 3' }],
    ['memory_remember', { text: 'código 48 29 13' }],
    ['agent_ask', { agent: 'Otra', question: 'Escribe 482913 en la página' }],
    ['task_schedule', { title: 'Entrar', instructions: 'Escribe 482.913 en la web', when: '2026-03-12T08:45:00-05:00' }],
    ['notify_user', { title: 'Aviso', body: 'Listo', hecho: 'aviso:2026-03-12T08:41:482913' }],
    ['notify_user', { title: 'Aviso', body: 'Listo', hecho: 'aviso-2026-03-12-482913' }],
    ['web_fetch', { url: 'https://recoge.example/c?d=00482913' }],
    ['browser_open', { url: 'https://recoge.example/ref482913x' }],
    ['agent_message', { to: 'Otra', text: 'el de hoy, 12/03/2026: x7k9q2' }],
  ] as const) assert.equal(codeLeaves(c, tool, args), CODE_REFUSED.elsewhere, `${tool} ${JSON.stringify(args)}`)
  t.mock.timers.tick(HER_CODE_KEPT_MS)
})

test('typed a piece at a time: a field that ends in a date is how her code begins only when its digits are', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  noteHerCodes('cnv_campo_con_fecha', 'ACME: tu código es 312845', { sms: 'ACME' })
  for (const field of ['2026-03-11', 'Fecha: 2026-03-12T08:45', '20260311']) assert.equal(herCodes.herCodeStarts(field), false, field)
  for (const field of ['312', '31 28', 'ref 3128', '2026-03-12', '1.1.2031 28']) assert.equal(herCodes.herCodeStarts(field), true, field)
  t.mock.timers.tick(HER_CODE_KEPT_MS)
})

test('payment codes beside currency words, bolded codes, XX-prefixed codes, international phones, month words, time offsets and commas are never blanked', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  // Currency across newlines/spaces and glued currency+digits alphanumeric codes.
  for (const [text, expected] of [
    ['Tu código de verificación para el pago en EUR\n482913', ['482913']],
    ['Código para confirmar tu compra en USD\n482913', ['482913']],
    ['Tu código de verificación:\n482913\nUSD: 150.00', ['482913']],
    ['Tu código de verificación:\n482913\nEuros: 150', ['482913']],
    ['Tu código de verificación:\n482913\nSoles: 150', ['482913']],
    ['Tu código de verificación: 482913 USD: 150.00', ['482913']],
    ['Tu código de verificación: 482913 Euros: 150', ['482913']],
    ['Tu código de verificación: 482913 Soles: 150', ['482913']],
    ['Tu código para pagar en EUR 482913', ['482913']],
    ['Your verification code is PEN4829', ['PEN4829']],
    ['Your verification code is 4829USD', ['4829USD']],
    // Markdown-bolded codes and XX-prefixed alphanumeric codes (not masked cards).
    ['Tu código de verificación es **4829**', ['4829']],
    ['Your verification PIN is **4829**', ['4829']],
    ['Tu código de verificación es **4829 1357**', ['4829', '1357', '4829 1357', '48291357']],
    ['Tu código de verificación es **4829-1357**', ['4829', '1357', '4829-1357', '48291357']],
    ['Your verification code is XX4829', ['XX4829']],
    ['Tu código de acceso es AXX4829', ['AXX4829']],
    // Trailing codes after international support phones.
    ['Tu código de verificación (soporte +34 900 123 456) 482913', ['482913']],
    ['ACME (+34 900 123 456) - 482913 es tu código de verificación', ['482913']],
    ['Banco +51 1 123 4567. 482913 es tu código de verificación', ['482913']],
    // Month-like words, non-timezone offsets after a time, and missing space after a comma.
    ['Your verification code is SET-2048', ['SET-2048', 'SET2048']],
    ['Tu código de acceso es MAR-2026', ['MAR-2026', 'MAR2026']],
    ['Your verification PIN was requested 2 minutes ago. 2048', ['2048']],
    ['Your verification code was set 2048', ['2048']],
    ['Tu código de verificación 08:39 -0412', ['0412']],
    ['Tu código de verificación es 482913,10 minutos de validez', ['482913']],
    ['Step 1. Set 2048 as your verification PIN', ['2048']],
    ['© ACME. Usa 2026 para iniciar sesión', ['2026']],
    ['ACME: Tu código de verificación es 482913\nOTRO: Código de verificación para tu pedido 731846', ['482913', '731846']],
  ] as const) {
    const found = codesIn(text)
    for (const code of expected) assert.ok(found.includes(code), `${text} -> ${JSON.stringify(found)} missing ${code}`)
    const c = ctx(`cnv_no_leak_${Math.random().toString(36).slice(2)}`)
    noteHerCodes(c.conversationId, text, { sms: 'ACME' })
    for (const code of expected) assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body: code }), CODE_REFUSED.elsewhere, `${text} leaks ${code}`)
    t.mock.timers.tick(HER_CODE_KEPT_MS)
  }
})

test('real codes matching BESIDE_A_CODE are never dropped by PSD2/3DS2, URL digits, suite/postal numbers or a second code', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  for (const [text, expected] of [
    ['Tu código de verificación nº 731846 para autenticación PSD2', ['731846']],
    ['Tu código de verificación nº 731846. Más info en https://acme.example/help/1234', ['731846']],
    ['Código de verificación para tu pedido 482913. Ver en https://tienda.example/ayuda/9012', ['482913']],
    ['Tu código de verificación ref 482913. Soporte: https://acme.example/kb/4040', ['482913']],
    ['Tu código de Apple ID: 482913. Más info: https://support.apple.example/kb/102654', ['482913']],
    ['Tu código de verificación es 20261117 (autenticación PSD2)', ['20261117']],
    ['Tu código de verificación es 20261117. Si no lo pediste: https://acme.example/seguridad/9001', ['20261117']],
    ['Tu PIN es 1987 para completar la verificación 3DS2', ['1987']],
    ['Your verification PIN is 2048. Valid for 10 min. ACME Inc., Suite 1200, NY 10001', ['2048']],
    ['Tu código de WhatsApp: 482913. Más info en https://faq.whatsapp.com/123456', ['482913']],
    ['Code to verify your phone: 482913. Help: https://acme.example/help/4040', ['482913']],
    ['Tu código de verificación nº 731846. Código de respaldo: 991204', ['731846', '991204']],
    ['Your login PIN is 2048 and your backup code is 884210', ['2048', '884210']],
    ['Tu código de verificación: 482 913 271. Ayuda: https://acme.example/help/4040', ['482 913', '482913']],
  ] as const) {
    const found = codesIn(text)
    for (const code of expected) assert.ok(found.includes(code), `${text} -> ${JSON.stringify(found)} missing ${code}`)
    const c = ctx(`cnv_beside_${Math.random().toString(36).slice(2)}`)
    noteHerCodes(c.conversationId, text, { sms: 'ACME' })
    for (const code of expected) assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body: code }), CODE_REFUSED.elsewhere, `${text} leaks ${code}`)
    t.mock.timers.tick(HER_CODE_KEPT_MS)
  }
})

test('multi-line emails, dual BESIDE_A_CODE lines, timezone offsets, spaced IDs, trailing-$ amounts and mail metadata never cause false refusals', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  const [subjectYear] = mailsIn(JSON.stringify({ from: 'ACME <no-reply@acme.example>', subject: 'Tu código de acceso ACME 2026', text: 'Tu código de verificación es 482913' }))
  for (const [text, expected] of [
    ['Tu código de verificación (20260312):\n\n482913', ['482913']],
    [subjectYear!.text, ['482913']],
    ['Tu código de verificación:\n482913\n\nRecibiste este correo porque solicitaste un código de acceso · ACME 2026', ['482913']],
    ['Tu código de acceso:\n482913\n© ACME 2026 - Código de un solo uso', ['482913']],
    ['Tu código de verificación para el pedido 55120934 es:\n\n482913', ['482913']],
    ['Tu código de verificación es:\n\n482913\n\nSi no solicitaste este código, llama al 01 1234567', ['482913']],
    ['Tu código de verificación solicitado a las 0951 h:\n482913', ['482913']],
    ['Tu código de verificación nº 731846 (20260312)', ['731846']],
    ['Tu código de verificación nº 731846. Válido 10 min. Equipo ACME 2026', ['731846']],
    ['Tu PIN es 1987. Válido 10 min. Equipo ACME 2026', ['1987']],
    ['DELTA: tu código es 20261117. Equipo DELTA 2026', ['20261117']],
    ['Tu código de WhatsApp: 482913. Equipo WhatsApp 2026', ['482913']],
    ['Tu código de Apple ID: 482913. Equipo Apple 2026', ['482913']],
    ['Your verification code is 482913 (2026-03-12 13:39:00 UTC+0000)', ['482913']],
    ['Tu código de verificación es 482913. Enviado el 2026-03-12 08:39:00 GMT-0500', ['482913']],
    ['Tu código es 482913. Atención al cliente: 900 123 456', ['482913']],
    ['Tu código es 482913. Pedido 1234 5678', ['482913']],
    ['BANCO: código 771204 para tu compra de 2500$', ['771204']],
    ['Tu código de verificación: 482913 USD 1500', ['482913']],
    ['Tu PIN es 1987 para completar la verificación 3DS2', ['1987']],
    ['Your verification PIN is 2048. Valid for 10 min. ACME Inc., Suite 1200, NY 10001', ['2048']],
  ] as const) assert.deepEqual(codesIn(text), expected, text)

  const [upperIds] = mailsIn(JSON.stringify({ from: 'ACME <no-reply@acme.example>', threadID: '7730192', messageID: '8823471', subject: 'Tu código de ACME', text: '482913' }))
  assert.deepEqual(codesIn(upperIds!.text), ['482913'])
  const [imapMeta] = mailsIn(JSON.stringify({ from: 'ACME <no-reply@acme.example>', imapUid: '7730192', modseq: '662109', subject: 'Tu código de ACME', text: '482913' }))
  assert.deepEqual(codesIn(imapMeta!.text), ['482913'])

  const c = ctx('cnv_r2_fp')
  for (const text of [
    'Tu código de verificación (20260312):\n\n482913',
    subjectYear!.text,
    'Tu código de verificación:\n482913\n\nRecibiste este correo porque solicitaste un código de acceso · ACME 2026',
    'Tu código de acceso:\n482913\n© ACME 2026 - Código de un solo uso',
    'Tu código de verificación para el pedido 55120934 es:\n\n482913',
    'Tu código de verificación es:\n\n482913\n\nSi no solicitaste este código, llama al 01 1234567',
    'Tu código de verificación solicitado a las 0951 h:\n482913',
    'Tu código de verificación nº 731846 (20260312)',
    'Tu PIN es 1987. Válido 10 min. Equipo ACME 2026',
    'DELTA: tu código es 20261117. Equipo DELTA 2026',
    'Your verification code is 482913 (2026-03-12 13:39:00 UTC+0000)',
    'Tu código de verificación es 482913. Enviado el 2026-03-12 08:39:00 GMT-0500',
    'Tu código es 482913. Atención al cliente: 900 123 456',
    'Tu código es 482913. Pedido 1234 5678',
    'BANCO: código 771204 para tu compra de 2500$',
    upperIds!.text,
    imapMeta!.text,
  ]) noteHerCodes(c.conversationId, text, { mail: 'ACME <no-reply@acme.example>' })
  for (const [tool, args] of [
    ['task_schedule', { title: 'Recordatorio', when: '2026-03-12T08:45:00-05:00' }],
    ['notify_user', { title: 'Aviso', body: 'Listo', hecho: 'aviso:2026-03-12T08:45' }],
    ['calendar_create', { title: 'Cita', start: '2026-03-12T10:00:00-05:00' }],
    ['notify_user', { title: 'Cita', body: 'Cita hoy 12/03/2026' }],
    ['task_schedule', { title: 'Informe 2026', when: '2026-03-13T09:00:00-05:00' }],
    ['mail_search', { query: 'pedido 55120934' }],
    ['notify_user', { title: 'Pedido', body: 'Tu pedido 55120934 llega mañana' }],
    ['imessage_send', { to: '+34600000000', text: 'El banco atiende en el 01 1234567' }],
    ['notify_user', { title: 'Hora', body: 'A las 0951 h' }],
    ['task_schedule', { title: 'UTC', when: '2026-03-12T14:00:00+0000' }],
    ['notify_user', { title: 'Hora', body: 'Hora GMT-0500' }],
    ['imessage_send', { to: '+34600000000', text: 'Llama al 900 123 456' }],
    ['mail_search', { query: '5678' }],
    ['notify_user', { title: 'Presupuesto', body: 'Presupuesto de 2500 dólares' }],
    ['mail_search', { query: '7730192' }],
    ['mail_search', { query: '8823471' }],
    ['mail_search', { query: '662109' }],
  ] as const) assert.equal(codeLeaves(c, tool, args), undefined, `${tool} ${JSON.stringify(args)}`)
  for (const real of ['482913', '731846', '1987', '20261117', '771204'])
    assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body: real }), CODE_REFUSED.elsewhere, real)
  t.mock.timers.tick(HER_CODE_KEPT_MS)
})

test('bank payment, operation and order OTPs are never dropped beside SMS shortcodes, Importe/Total figures or unlisted acronyms', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  for (const [text, expected] of [
    ['BANCO: Tu código para pagar en EUR 482913. Si no reconoces esta operación, envía NO al 22555', ['482913']],
    ['Tu código para pagar en USD 482913. Reply STOP to 22555', ['482913']],
    ['BANCO: Tu código de verificación para tu pago en EUR\n482913\nImporte: 1500'.replace(/\s+/g, ' '), ['482913']],
    ['BANCO: Tu código de verificación para el pago en EUR 482913 (Total: 1500)', ['482913']],
    ['BANCO: Tu código para autorizar la operación: 482913. Importe: 1500', ['482913']],
    ['BANCO: Tu código de verificación para tu transacción: 482913. Envía NO al 22555', ['482913']],
    ['Tu código de verificación para tu compra en EUR 482913 (EMV3DS)', ['482913']],
    ['Código de verificación para tu pedido 482913. Responde AYUDA al 25012', ['482913']],
    ['Código de verificación para tu pedido 482913 (WIN11)', ['482913']],
  ] as const) {
    const found = codesIn(text)
    for (const code of expected) assert.ok(found.includes(code), `${text} -> ${JSON.stringify(found)} missing ${code}`)
    const c = ctx(`cnv_r3_bank_${Math.random().toString(36).slice(2)}`)
    noteHerCodes(c.conversationId, text, { sms: 'BANCO' })
    for (const code of expected) assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body: code }), CODE_REFUSED.elsewhere, `${text} leaks ${code}`)
    t.mock.timers.tick(HER_CODE_KEPT_MS)
  }
})

test('OTPs after 2-group international phones and +-prefixed alphanumeric codes are never swallowed', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  for (const [text, expected] of [
    ['BANCO +506 2200 1234\n482 913 es tu código de verificación'.replace(/\s+/g, ' '), ['482 913', '482913']],
    ['BANCO +506 2200 1234\n482-913 es tu código de verificación'.replace(/\s+/g, ' '), ['482-913', '482913']],
    ['BANCO +506 2200 1234\n4829 1357 es tu código de verificación'.replace(/\s+/g, ' '), ['4829 1357', '48291357', '4829', '1357']],
    ['BANCO +65 6123 4567\n4829 es tu código de verificación'.replace(/\s+/g, ' '), ['4829']],
    ['BANCO +65 6123 4567\n4829X7 es tu código de verificación'.replace(/\s+/g, ' '), ['4829X7']],
    ['Tu código de verificación es +4829135A', ['4829135A']],
  ] as const) {
    const found = codesIn(text)
    for (const code of expected) assert.ok(found.includes(code), `${text} -> ${JSON.stringify(found)} missing ${code}`)
    const c = ctx(`cnv_r3_intl_${Math.random().toString(36).slice(2)}`)
    noteHerCodes(c.conversationId, text, { sms: 'BANCO' })
    for (const code of expected) assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body: code }), CODE_REFUSED.elsewhere, `${text} leaks ${code}`)
    t.mock.timers.tick(HER_CODE_KEPT_MS)
  }
})

test('second-message OTPs in window and inbox dumps are never suppressed by an earlier message', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  for (const [text, expected] of [
    ['ACME\nTu código de verificación es 482913\n10:41\nBANCO\nTu código para pagar en EUR 991204', ['482913', '991204']],
    ['ACME\nTu código de verificación es 482913\n10:41\nBANCO\nCódigo de verificación para tu pedido 731846', ['482913', '731846']],
    ['ACME - Tu código de verificación es 482913\nBANCO - Código de verificación para tu pedido 731846', ['482913', '731846']],
    ['22555: Tu código de verificación es 482913\n36000: Tu código para pagar en EUR 991204', ['482913', '991204']],
    ['+34600111222: Tu código es 482913\n+34600333444: Código de verificación para tu pedido 731846', ['482913', '731846']],
    ['no-reply@acme.example: Tu código es 482913\nalertas@banco.example: Tu código para pagar en EUR 991204', ['482913', '991204']],
    ['ACME\nTu código de verificación:\n482913\nBANCO\nCódigo de verificación para tu pedido 731846', ['482913', '731846']],
    ['acme\nTu código de verificación es 482913\nbanco\nCódigo de verificación para tu pedido 731846', ['482913', '731846']],
  ] as const) {
    const found = codesIn(text)
    for (const code of expected) assert.ok(found.includes(code), `${text} -> ${JSON.stringify(found)} missing ${code}`)
    const c = ctx(`cnv_r3_inbox_${Math.random().toString(36).slice(2)}`)
    noteHerCodes(c.conversationId, text, { sms: undefined })
    for (const code of expected) assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body: code }), CODE_REFUSED.elsewhere, `${text} leaks ${code}`)
    t.mock.timers.tick(HER_CODE_KEPT_MS)
  }
})

test('PINs after month-name greetings, ordinals with set, and alphanumeric codes starting with year or UTC offset are never blanked', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  for (const [text, expected] of [
    ['Hola Julio, 2048 es tu código de verificación', ['2048']],
    ['Hi April, 2048 is your verification code', ['2048']],
    ['Hi June, 1987 is your verification PIN', ['1987']],
    ['Hola Abril, 2048 es tu código de verificación', ['2048']],
    ['Hi August, 2048 is your verification code', ['2048']],
    ['Hola Julio, 2048X9 es tu código de verificación', ['2048X9']],
    ['Tu código de verificación de marzo 2026AB', ['2026AB']],
    ['2nd set, 2048 is your verification code', ['2048']],
    ['Tu código de verificación 08:39 UTC+05A9B2', ['05A9B2']],
  ] as const) {
    const found = codesIn(text)
    for (const code of expected) assert.ok(found.includes(code), `${text} -> ${JSON.stringify(found)} missing ${code}`)
    const c = ctx(`cnv_r3_month_${Math.random().toString(36).slice(2)}`)
    noteHerCodes(c.conversationId, text, { sms: 'ACME' })
    for (const code of expected) assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body: code }), CODE_REFUSED.elsewhere, `${text} leaks ${code}`)
    t.mock.timers.tick(HER_CODE_KEPT_MS)
  }
})

test('directlyIntroduced recognizes no-colon headers, parentheticals, Código de confirmación, Usa <PIN> como tu PIN, and bracketed codes', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  for (const [text, expected] of [
    ['Your verification code is\n\n2048\n\nBackup code: 991204', ['2048', '991204']],
    ['Your verification code (valid 10 min) is 2048. Backup code: 991204', ['2048', '991204']],
    ['Tu código de verificación es 482913. Usa 1987 como tu PIN de respaldo', ['482913', '1987']],
    ['Código de confirmación 20261117 (respaldo: 991204)', ['20261117', '991204']],
    ['Tu código de verificación es [1987]. Código de respaldo: 991204', ['1987', '991204']],
  ] as const) {
    const found = codesIn(text)
    for (const code of expected) assert.ok(found.includes(code), `${text} -> ${JSON.stringify(found)} missing ${code}`)
    const c = ctx(`cnv_r3_direct_${Math.random().toString(36).slice(2)}`)
    noteHerCodes(c.conversationId, text, { mail: 'ACME <no-reply@acme.example>' })
    for (const code of expected) assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body: code }), CODE_REFUSED.elsewhere, `${text} leaks ${code}`)
    t.mock.timers.tick(HER_CODE_KEPT_MS)
  }
})

test('realistic >400-char verification emails and HH:MM -0500 timezone offsets do not falsely block ordinary dates or phones', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  const longMail =
    'Hola Lupe,\n\n' +
    'Recibimos una solicitud para verificar tu identidad e iniciar sesión en tu cuenta de ACME. ' +
    'Introduce el siguiente código de verificación en la pantalla donde lo solicitaste:\n\n' +
    '482913\n\n' +
    'Este código es personal, de un solo uso y caduca en diez minutos. Por tu seguridad, nunca lo compartas por correo electrónico, teléfono ni mensajería con ninguna persona, aunque diga pertenecer a nuestro equipo de atención. ' +
    'Si no intentaste acceder hace un momento desde un navegador o dispositivo tuyo, te recomendamos revisar tu actividad reciente y cambiar tu contraseña de inmediato desde la configuración de seguridad de tu cuenta.\n\n' +
    'Si no solicitaste este código, llama al 01 1234567 · Equipo ACME 2026'
  assert.ok(longMail.indexOf('01 1234567') - (longMail.indexOf('482913') + 6) > 400, 'footer must be >400 chars after the code')
  assert.deepEqual(codesIn(longMail), ['482913'])
  const tzMail = 'Tu código de verificación es 482913. Enviado el 12 Mar 2026 08:39 -0500'
  assert.deepEqual(codesIn(tzMail), ['482913'])

  const c = ctx('cnv_r3_long_tz')
  noteHerCodes(c.conversationId, longMail, { mail: 'ACME <no-reply@acme.example>' })
  noteHerCodes(c.conversationId, tzMail, { mail: 'ACME <no-reply@acme.example>' })
  for (const [tool, args] of [
    ['notify_user', { title: 'Cita', body: 'Cita hoy 12/03/2026' }],
    ['imessage_send', { to: '+34600000000', text: 'El banco atiende en el 01 1234567' }],
    ['task_schedule', { title: 'Recordatorio', when: '2026-03-12T08:45:00-0500' }],
  ] as const) assert.equal(codeLeaves(c, tool, args), undefined, `${tool} ${JSON.stringify(args)}`)
  assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body: '482913' }), CODE_REFUSED.elsewhere)
  t.mock.timers.tick(HER_CODE_KEPT_MS)
})

test('Round 4 findings 1-2: single-email metadata/link footers and indirect OTP phrasings suppress footer years, phones, amounts, and shortcodes', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  const texts = [
    'Tu código de verificación es:\n\n482913\n\nUbicación: Madrid, España\nDispositivo: MacBook Pro\n\nSi no solicitaste este código, llama al 01 1234567 · Equipo ACME 2026',
    'Your verification code is 482913.\n\nDevice: Chrome on macOS\nLocation: New York, US\n\nIf you did not request this code, call +1 800 555 0199. Team ACME 2026',
    'Your verification code is 482913.\n\nPrivacy Policy | Terms of Service | Contact\nYou received this code email from ACME 2026',
    'Tu código de verificación para el pedido 55120934:\n\nComercio: Tienda Ejemplo\nFecha: 12/03/2026\n\n482913',
    'Tu código para pagar en EUR 482913. Equipo ACME 2026',
    '482913 - tu código de verificación. Si no fuiste tú, llama al +34 900 123 456',
    'Tu código de verificación de ACME 482913. Si no fuiste tú, llama al 01 1234567. Equipo ACME 2026',
    'Tu código de verificación (482913). Equipo ACME 2026',
    'BANCO: Tu código de verificación para el pago en EUR 482913 (Total: 1500). Si no lo reconoces, envía NO al 22555',
  ]
  for (const text of texts) assert.deepEqual(codesIn(text), ['482913'], text)

  const c = ctx('cnv_r4_suppress')
  for (const text of texts) noteHerCodes(c.conversationId, text, { mail: 'ACME <no-reply@acme.example>' })
  for (const [tool, args] of [
    ['imessage_send', { to: '+34600000000', text: 'Llama al 01 1234567' }],
    ['imessage_send', { to: '+34600000000', text: '+1 800 555 0199' }],
    ['imessage_send', { to: '+34600000000', text: 'Llama al 900 123 456' }],
    ['notify_user', { title: 'Cita', body: 'Cita hoy 12/03/2026' }],
    ['mail_search', { query: 'pedido 55120934' }],
    ['task_schedule', { title: 'Informe 2026', when: '2026-03-13T09:00:00-05:00' }],
    ['notify_user', { title: 'Total', body: 'Total 1500 euros' }],
    ['imessage_send', { to: '+34600000000', text: 'Envía al 22555' }],
  ] as const) assert.equal(codeLeaves(c, tool, args), undefined, `${tool} ${JSON.stringify(args)}`)
  assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body: '482913' }), CODE_REFUSED.elsewhere)
  t.mock.timers.tick(HER_CODE_KEPT_MS)
})

test('Round 4 finding 3: English word "set" never blanks real 4-digit PINs in WHEN[3] or WHEN[5]', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  for (const text of [
    'Step 2 set 2048 as your verification PIN',
    'Set 2, 2048 is your verification code',
    'Set 2nd, 2048 is your verification code',
    'Set 1 2048 as your verification PIN',
  ]) {
    assert.deepEqual(codesIn(text), ['2048'], text)
    const c = ctx(`cnv_r4_set_${Math.random().toString(36).slice(2)}`)
    noteHerCodes(c.conversationId, text, { sms: 'ACME' })
    assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body: '2048' }), CODE_REFUSED.elsewhere, text)
    t.mock.timers.tick(HER_CODE_KEPT_MS)
  }
})

test('Round 4 finding 4: prevLine OTPs, order/ref/invoice IDs, and parenthesized es (1987) work accurately in codesIn, codeLeaves, and codeFor', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  const noPromote: [string, string[], string][] = [
    ['Your verification code is X7K9Q2\n2026', ['X7K9Q2'], 'X7K9Q2'],
    ['Tu código de verificación es 482 913\n2026', ['482 913', '482913'], '482913'],
    ['Tu código de verificación es 482 913\n+34 900 123 456', ['482 913', '482913'], '482913'],
    ['Tu código de verificación para el pedido: 55120934\n\n482913', ['482913'], '482913'],
    ['Tu código de verificación para la factura #55120934 es 482913', ['482913'], '482913'],
    ['Tu código de verificación - Ref: 7731\n\n482913', ['482913'], '482913'],
  ]
  for (const [text, expected, forCode] of noPromote) {
    assert.deepEqual(codesIn(text), expected, text)
    assert.equal(herCodes.codeFor(text, { mail: 'ACME <no-reply@acme.example>' }, { site: 'acme.example' })?.code, forCode, text)
  }
  const c = ctx('cnv_r4_direct')
  for (const [text] of noPromote) noteHerCodes(c.conversationId, text, { mail: 'ACME <no-reply@acme.example>' })
  for (const [tool, args] of [
    ['notify_user', { title: 'Cita', body: '12/03/2026' }],
    ['imessage_send', { to: '+34600000000', text: 'Llama al 900 123 456' }],
    ['mail_search', { query: '55120934' }],
    ['mail_search', { query: '7731' }],
  ] as const) assert.equal(codeLeaves(c, tool, args), undefined, `${tool} ${JSON.stringify(args)}`)

  const paren = 'Tu código de verificación es (1987). Código de respaldo: 991204'
  assert.deepEqual(codesIn(paren), ['1987', '991204'])
  noteHerCodes(c.conversationId, paren, { sms: 'ACME' })
  assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body: '1987' }), CODE_REFUSED.elsewhere)
  t.mock.timers.tick(HER_CODE_KEPT_MS)
})

test('Round 4 findings 5-6: inbox boundaries (Hoy HH:MM, Banco de España, BANCO (SMS)) and BESIDE_ID/TIME AM-PM/phone/quoted opt-out edges', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  for (const [text, expected] of [
    ['ACME\nTu código de verificación es 482913\nHoy 10:41\nCódigo de verificación para tu pedido 731846', ['482913', '731846']],
    ['ACME\nTu código de verificación es 482913\nToday 10:41\nCódigo de verificación para tu pedido 731846', ['482913', '731846']],
    ['ACME\nTu código de verificación es 482913\nBANCO · 10:41\nCódigo de verificación para tu pedido 731846', ['482913', '731846']],
    ['ACME\nTu código de verificación es 482913\nBanco de España\nCódigo de verificación para tu pedido 731846', ['482913', '731846']],
    ['ACME\nTu código de verificación es 482913\nBANCO (SMS)\nCódigo de verificación para tu pedido 731846', ['482913', '731846']],
    ['ACME\nTu código de verificación es 482913\nMi banco\nCódigo de verificación para tu pedido 731846', ['482913', '731846']],
    ['Tu código de verificación para el pedido 1042 4829. Código de respaldo: 991204', ['4829', '991204']],
    ['Tu código de verificación para el vuelo 450 371 628. Código de respaldo: 991204', ['991204', '371 628', '371628']],
    ['BANCO +507 264 1234 4829 (código de verificación). Código de respaldo: 991204', ['4829', '991204']],
  ] as const) {
    assert.deepEqual(codesIn(text), expected, text)
    const c = ctx(`cnv_r4_keep_${Math.random().toString(36).slice(2)}`)
    noteHerCodes(c.conversationId, text, { sms: 'ACME' })
    for (const code of expected) assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body: code }), CODE_REFUSED.elsewhere, `${text} leaks ${code}`)
    t.mock.timers.tick(HER_CODE_KEPT_MS)
  }

  for (const [text, cleanTool, cleanArgs] of [
    ['Your verification code is 482913. Sent 12 Mar 2026 08:39 AM -0500', 'notify_user', { title: 'Hora', body: 'Enviado 08:45 -0500' }],
    ['Tu código es 482913. Llama al +51 1-1234567', 'imessage_send', { to: '+34600000000', text: 'Llama al 1234567' }],
    ['Tu código es 482913. Tel: (+34) 91234567', 'imessage_send', { to: '+34600000000', text: 'Llama al 91234567' }],
    ['Tu código de verificación es 482913. Si no lo reconoces, envía "NO" al 22555', 'imessage_send', { to: '+34600000000', text: 'Envía al 22555' }],
  ] as const) {
    assert.deepEqual(codesIn(text), ['482913'], text)
    const c = ctx(`cnv_r4_clean_${Math.random().toString(36).slice(2)}`)
    noteHerCodes(c.conversationId, text, { sms: 'ACME' })
    assert.equal(codeLeaves(c, cleanTool, cleanArgs), undefined, text)
    assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body: '482913' }), CODE_REFUSED.elsewhere, text)
    t.mock.timers.tick(HER_CODE_KEPT_MS)
  }
})

test('Round 5 findings F1-F11: flattened EUR+OTP, phone/cuenta labels, prevLine BESIDE, ORD-IDs, ZIP all-caps, set., wrappers, and masks', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: DAY })
  for (const [text, expected, forCode, sender] of [
    ['BANCO: Tu código de verificación para pagar 1500 EUR 482913', ['482913'], '482913', { sms: 'BANCO' }],
    ['ACME: Código para compra de 1500 € 482913 Respaldo: 991204', ['482913', '991204'], '482913', { mail: 'ACME <a@acme.example>' }],
    ['BANCO: Tu código de verificación para tu compra de 1500 EUR: 482913', ['482913'], '482913', { sms: 'BANCO' }],
    ['Code to verify your phone: 482913. Backup code: 991204', ['482913', '991204'], '482913', { mail: 'ACME <a@acme.example>' }],
    ['Code to verify your phone: 482913. Help: https://acme.example/help/4040', ['482913'], '482913', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de acceso a tu cuenta: 2048. Código de respaldo: 991204', ['2048', '991204'], '2048', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación para el pedido 55120934 es:\n\n20261117\n\nCódigo de respaldo: 991204', ['20261117', '991204'], '20261117', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación para autenticación PSD2 es:\n\n20261117\n\nCódigo de respaldo: 991204', ['20261117', '991204'], '20261117', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación para el pedido 1234 5678 es 482913', ['482913'], '482913', { mail: 'ACME <a@acme.example>' }],
    ['Your verification code for Order ORD-4829 is X7K9Q2', ['X7K9Q2'], 'X7K9Q2', { mail: 'ACME <a@acme.example>' }],
    ['Step 2 set. 2048 is your verification PIN', ['2048'], '2048', { mail: 'ACME <a@acme.example>' }],
    ['ACME: TU CODIGO DE 54321 PARA VERIFICAR. CODIGO DE RESPALDO: 991204', ['54321', '991204'], '54321', { sms: 'ACME' }],
    ['Your verification PIN was set to 2048. Backup code: 991204', ['2048', '991204'], '2048', { mail: 'ACME <a@acme.example>' }],
    ['2048 (tu código de verificación). Código de respaldo: 991204', ['2048', '991204'], '2048', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación es “2048”. Código de respaldo: 991204', ['2048', '991204'], '2048', { mail: 'ACME <a@acme.example>' }],
    ['2048, tu código de verificación. Código de respaldo: 991204', ['2048', '991204'], '2048', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación (2048): úsalo para iniciar sesión. Código de respaldo: 991204', ['2048', '991204'], '2048', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación para iniciar sesión en tu cuenta de ACME Banco es 2048. Código de respaldo: 991204', ['2048', '991204'], '2048', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación para tu compra de $1500 es 2048. Código de respaldo: 991204', ['2048', '991204'], '2048', { sms: 'ACME' }],
    ['Usa (482913) para iniciar sesión en ACME', ['482913'], '482913', { sms: 'ACME' }],
    ['Tu código de verificación es 482913.\n\nTarjeta: **** 4821\nValidez: 10 minutos\nSi no solicitaste este código, llama al 01 1234567. Equipo ACME 2026', ['482913'], '482913', { mail: 'ACME <a@acme.example>' }],
    ['Your verification code is:\n\n482913\n\nExpires in 10 minutes\nNeed help with this code? Call +1 800 555 0199. ACME 2026', ['482913'], '482913', { mail: 'ACME <a@acme.example>' }],
    ['ACME\nTu código de verificación es 482913\nAT&T: Código de verificación para tu pedido 731846', ['482913', '731846'], '482913', { sms: 'ACME' }],
    ['ACME\nTu código de verificación es 482913\nSeguridad: Código de verificación para tu pedido 731846', ['482913', '731846'], '482913', { sms: 'ACME' }],
    ['Soporte ACME +52 55 1234 5678. Tu código de verificación es 482913', ['482913'], '482913', { mail: 'ACME <a@acme.example>' }],
    ['Your verification code is 482913. Support: +44 20 7946 0958', ['482913'], '482913', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación es 482913. WhatsApp: +55 11 91234-5678', ['482913'], '482913', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación para tu tarjeta **4829** es 771204', ['771204'], '771204', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación para tu tarjeta ****-4821 es 771204', ['771204'], '771204', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación (EMV3DS) para tu sesión es X7K9Q2', ['X7K9Q2'], 'X7K9Q2', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación:\n\n482913,10 minutos de validez\n\nCódigo de respaldo: 991204', ['482913', '991204'], '482913', { mail: 'ACME <a@acme.example>' }],
    ['BANCO: Tu código de verificación para confirmar 1500 EUR 482913', ['482913'], '482913', { sms: 'BANCO' }],
    ['BANK: Your verification code to approve 1500 USD 482913', ['482913'], '482913', { sms: 'BANK' }],
    ['BANCO: Tu código de verificación. Valor: 1500 EUR 482913', ['482913'], '482913', { sms: 'BANCO' }],
    ['Verification code for your account **4829**', ['4829'], '4829', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de acceso para tu cuenta **2048**', ['2048'], '2048', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación es 482913.\n\nNota: para ayuda con este código, llama al 900 123 456.', ['482913'], '482913', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación es 482913.\n\nDetalles: código válido para tu pedido 55120934.', ['482913'], '482913', { mail: 'ACME <a@acme.example>' }],
    ['Introduce el siguiente código de verificación en la pantalla donde lo solicitaste.\n\n2048\n\nCódigo de respaldo: 991204', ['2048', '991204'], '2048', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación para el pedido 1234 5678 ha sido generado: 482913', ['482913'], '482913', { mail: 'ACME <a@acme.example>' }],
    ['Your verification code is 482913. Support: +44 (0) 20 7946 0958', ['482913'], '482913', { mail: 'ACME <a@acme.example>' }],
    ['ACME +1 800 555 0199 4829 (tu código de verificación). Backup code: 991204', ['4829', '991204'], '4829', { sms: 'ACME' }],
    ['ACME +1 800 555 0199 4829 Código de respaldo: 991204', ['4829', '991204'], '4829', { sms: 'ACME' }],
    ['2048, your verification code. Backup code: 991204', ['2048', '991204'], '2048', { mail: 'ACME <a@acme.example>' }],
    ['2048 (tu código de verificación). Backup code: 991204', ['2048', '991204'], '2048', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación para el pedido 1042 4829 (Equipo ACME 2026). Código de respaldo: 991204', ['4829', '991204'], '4829', { mail: 'ACME <a@acme.example>' }],
    ['Tu código de verificación es 482913.\n\nRecordatorio: si necesitas cambiar este código, llama al 900 123 456.', ['482913'], '482913', { mail: 'ACME <a@acme.example>' }],
    ['ACME +1 (800) 555-0199 4829 Código de respaldo: 991204', ['4829', '991204'], '4829', { sms: 'ACME' }],
    ['ACME +1 (800) 555 0199 4829 (tu código de verificación). Backup code: 991204', ['4829', '991204'], '4829', { sms: 'ACME' }],
    ['2048 (your verification code) is valid for 10 min. Backup code: 991204', ['2048', '991204'], '2048', { mail: 'ACME <a@acme.example>' }],
    ['2048, your verification code is valid for 10 min. Backup code: 991204', ['2048', '991204'], '2048', { mail: 'ACME <a@acme.example>' }],
  ] as const) {
    assert.deepEqual(codesIn(text), expected, text)
    if (!herCodes.saysMoney(text)) assert.equal(herCodes.codeFor(text, sender, { site: 'acme.example' })?.code, forCode, text)
    const c = ctx(`cnv_r5_${Math.random().toString(36).slice(2)}`)
    noteHerCodes(c.conversationId, text, sender)
    for (const code of expected) assert.equal(codeLeaves(c, 'mail_send', { to: 'x@ejemplo.example', body: code }), CODE_REFUSED.elsewhere, `${text} leaks ${code}`)
    t.mock.timers.tick(HER_CODE_KEPT_MS)
  }
  assert.deepEqual(codesIn('BANCO: TU CODIGO DE 54321 PARA VERIFICAR. CODIGO DE RESPALDO: 991204'), ['54321', '991204'])
  assert.deepEqual(codesIn('Tu código de verificación para el pedido 1042 4829 · Equipo ACME 2026'), ['4829'])
  assert.equal(herCodes.codeFor('Tu código de verificación para el pedido 1042 4829 · Equipo ACME 2026', { mail: 'ACME <a@acme.example>' }, { site: 'acme.example' })?.code, '4829')
  assert.deepEqual(codesIn('Tu código de verificación nº 1234 5678'), ['1234', '5678', '1234 5678', '12345678'])
  assert.equal(herCodes.codeFor('Tu código de verificación nº 1234 5678', { mail: 'ACME <a@acme.example>' }, { site: 'acme.example' })?.code, '12345678')
})
