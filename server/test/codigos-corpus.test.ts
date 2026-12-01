import { test } from 'node:test'
import assert from 'node:assert/strict'
import { codeFor, codeIsFrom, codesIn as codesFound, herCodeIn, herCodeStarts, isHerCode, isMoneyCode, noteHerCodes, saysMoney } from '../src/tools/her-codes.ts'
import { cpuNow } from './support/wait.ts'

/*
 * Fixed corpora for the one-time codes Faro reads in her channels (server/src/tools/her-codes.ts), kept from the audit
 * of 23 Nov. Anyone can send her an SMS or a mail, and the server reads it on its one thread: reading stays linear. A
 * second code in a window or an inbox dump is hers too, and what stands beside a code (a date, an amount, an id, a
 * phone, a postcode) is not. Every code, sender and number here is invented.
 */

const codesIn = (text: string) => [...codesFound(text).keys()]
const join = (s: string) => s.replace(/[ .-]/g, '').toUpperCase()
const keeps = (text: string, code: string) => codesIn(text).some((k) => join(k) === join(code))
const ms = (f: () => unknown) => { const t0 = cpuNow(); f(); return cpuNow() - t0 }

/** A reading of about 100,000 characters made of one shape, as anyone can send one in an SMS or a mail. */
const N = 100_000
const fill = (unit: string) => unit.repeat(Math.ceil(N / unit.length)).slice(0, N)
const HOSTILE: Record<string, string> = {
  'a run of digits after a code': 'Tu código es 482913. ' + fill('7'),
  'a run of digits after a code word': 'código ' + fill('1'),
  'a run of digits ending in a letter': fill('1') + 'é',
  'digits and dots': 'Tu código es 482913 ' + fill('1.') + 'x',
  'digits and commas': 'Importe ' + fill('1,') + 'é',
  'spaces after an id word': 'Tu código es 482913. pedido' + fill(' ') + 'é',
  'spaces after a phone word': 'Tu código es 482913. llama al' + fill(' ') + 'x',
  'spaces after an opt-out': 'Tu código es 482913. envía NO al' + fill(' ') + 'x',
  'spaces after a box': 'Tu código es 482913. suite' + fill(' ') + 'x',
  'spaces before a currency': 'Tu código es 482913. en' + fill(' ') + 'EUR x',
  'spaces after a city': 'Tu código es 482913. Madrid,' + fill(' ') + 'x',
  'tabs and no-break spaces': 'Tu código es 482913 ' + fill('\t\u00a0') + 'x',
  'bullets': 'Tu código es 482913 ' + fill('•') + 'x',
  'hyphens': 'Tu código es 482913 ' + fill('-') + 'x',
  'one word': 'Tu código es 482913 ' + fill('a'),
  'one word in capitals': 'Tu código es 482913 ' + fill('X'),
  'capitals and digits': 'Tu código es 482913 ' + fill('AB12 '),
  'code words': fill('código '),
  'codes on one line': fill('código 4821 '),
  'a code word and numbers': 'Código ' + fill('1234 '),
  'years': 'Tu código es 482913 ' + fill('2026 '),
  'codes and years in turn': 'Tu código es 482913 ' + fill('1234 2026 '),
  'ids': 'Tu código de verificación es 482913 ' + fill('pedido 1234 '),
  'amounts': 'Tu código es 482913 ' + fill('25 € '),
  'amounts of four figures': 'Tu código es 482913 ' + fill('1250 € '),
  'amounts with decimals': 'Tu código es 482913 ' + fill('1.250,00 EUR '),
  'phones': 'Tu código es 482913 ' + fill('llama al +34 600 111 222 '),
  'asides': fill('Tu código, válido 10 minutos, es 2048, '),
  'a statement on one line': fill('12/03/2026 COMPRA ACME 49,99 € Ref 55120934 código 4829 '),
  'short lines of digits': fill('1\n'),
  'short lines of a letter': fill('x\n'),
  'short lines that introduce a code': fill('Tu código:\n'),
  'short lines of a code': fill('482913\n'),
  'short lines of a sender': fill('ACME\n'),
  'short lines of a time': fill('10:41\n'),
  'an inbox, a line each': fill('ACME · Tu código de verificación es 482913 · 08:39\n'),
  'a statement, a line each': fill('12/03/2026 COMPRA ACME 49,99 € Ref 55120934 código 4829\n'),
  'two codes a message, a line each': fill('Tu código de verificación es 731846\nTu código, válido 10 minutos, es 2048\n'),
  'a code, then ids a line each': 'Tu código es 482913\n' + fill('pedido 1234\n'),
  'short lines of a year': fill('2026\n'),
  // 100,000 short lines, however long they make the reading.
  '100,000 lines of a digit': '1\n'.repeat(N),
  '100,000 lines of a time': '10:41\n'.repeat(N),
  '100,000 lines that introduce a code': 'Tu código:\n'.repeat(N),
}

test('every reading of her codes is linear: 100,000 characters of one shape (digits, separators, a word, code words, amounts, one line or 100,000) take well under a second each', () => {
  // Something to look for, so the readings of what leaves (herCodeIn, herCodeStarts) do their whole work.
  noteHerCodes('cnv_corpus_seed', 'Tu código es 482913. Tu PIN es 2048. Tu código es X7K9Q2', { sms: 'ACME' })
  let n = 0
  const readings: [string, (text: string) => unknown][] = [
    ['codesIn', (text) => codesIn(text)],
    ['noteHerCodes (an SMS)', (text) => noteHerCodes(`cnv_corpus_${n++}`, text, { sms: 'ACME' })],
    ['noteHerCodes (a mail)', (text) => noteHerCodes(`cnv_corpus_${n++}`, text, { mail: 'ACME <no-reply@acme.example>' })],
    ['noteHerCodes (a window)', (text) => noteHerCodes(`cnv_corpus_${n++}`, text, { sms: undefined })],
    ['codeFor', (text) => codeFor(text, { mail: 'ACME <no-reply@acme.example>' }, { site: 'acme.example' })],
    ['saysMoney', (text) => saysMoney(text)],
    ['herCodeIn', (text) => herCodeIn(text)],
    ['herCodeStarts', (text) => herCodeStarts(text)],
    ['isMoneyCode', (text) => isMoneyCode('cnv_corpus_seed', text)],
  ]
  const slow: string[] = []
  for (const [shape, text] of Object.entries(HOSTILE)) {
    assert.ok(text.length >= N, shape)
    // A second for each 100,000 characters: the slowest takes about a fifth of that, and a reading that grows with the
    // square of its length takes seconds at this size.
    const bound = (1000 * text.length) / N
    for (const [what, read] of readings) {
      const took = ms(() => read(text))
      if (took >= bound) slow.push(`${what} on ${shape} (${text.length} characters): ${took.toFixed(0)} ms`)
    }
  }
  assert.deepEqual(slow, [])
  // A real SMS and a real mail, and the shapes the audit found: milliseconds.
  const sms = ('BANCO: tu código de pago es 482913. Movimientos: ' + '3 € '.repeat(400)).trim()
  const mail = 'Tu código de verificación es 482913\n' + '12/03/2026 COMPRA ACME 49,99 € Ref 55120934 código 4829\n'.repeat(400)
  assert.ok(ms(() => codesIn(sms)) < 1000 && ms(() => codesIn(mail)) < 1000)
})

test('a payment code stays a payment code however far before it its one-line SMS states the amount: 400, 2,000 and 20,000 characters', () => {
  const aside = 'Si no has sido tú, ignora este mensaje y avisa a tu oficina de siempre; nunca lo reenvíes a nadie. '
  for (const distance of [400, 2_000, 20_000]) {
    const between = aside.repeat(Math.ceil(distance / aside.length)).slice(0, distance)
    for (const [i, sms] of [
      'BANCO: Compra de 1.250,00 EUR en ACME. ' + between + 'Tu código es 482913',
      'BANK: Purchase of USD 54.90 at ACME. ' + between + 'Your code is 482913',
      'BANCO: Vas a transferir dinero a Marta. ' + between + 'Tu clave es 482913',
    ].entries()) {
      const conversation = `cnv_corpus_money_${distance}_${i}`
      noteHerCodes(conversation, sms, { sms: 'BANCO' })
      assert.ok(isHerCode(conversation, '482913'), `${distance}: kept`)
      assert.ok(isMoneyCode(conversation, '482913'), `${distance}: ${sms.slice(0, 40)}… is a payment's code`)
      assert.equal(codeIsFrom(conversation, '482913', { site: 'banco.example' }), undefined, `${distance}: nobody may ask for it`)
      assert.equal(codeFor(sms, { sms: 'BANCO' }, { site: 'banco.example' }), undefined, `${distance}: the finder hands it to no site`)
    }
    // A mail is one message: the amount in its first line and the code thousands of characters below.
    const mail = 'Vas a transferir 500,00 EUR a Marta.\n' + `${between}\n`.repeat(2) + 'Tu código de verificación es 771204'
    noteHerCodes(`cnv_corpus_money_mail_${distance}`, mail, { mail: 'Banco <avisos@banco.example>' })
    assert.ok(isMoneyCode(`cnv_corpus_money_mail_${distance}`, '771204'), `${distance}: the mail's code`)
  }
  // A line of its own in a reading of many messages is another message: money there marks only its own code.
  noteHerCodes('cnv_corpus_money_lines', 'Compra aprobada por 20 EUR\nBANCO: tu código de verificación es 771204', { sms: 'BANCO' })
  assert.equal(isMoneyCode('cnv_corpus_money_lines', '771204'), false)
})

test('what is kept beside a number a long line repeats stays a few windows, not the line again for each', () => {
  for (const n of [10_000, 60_000]) {
    const text = ('Código ' + '1234 '.repeat(n / 5)).slice(0, n)
    const kept = codesFound(text).get('1234') ?? ''
    assert.ok(kept.length > 0 && kept.length <= 2000, `${n}: ${kept.length} characters kept`)
  }
})

/** Templates of one-time codes, each with codes shaped like a year, a date, a time or a chain. */
const TEMPLATES = [
  'Tu código es {C}', 'Tu código de ACME es {C}', 'Tu código de verificación: {C}', '{C} es tu código de ACME', 'ACME: {C} es tu código',
  'Tu código, válido 10 minutos, es {C}', 'Tu código (válido 10 min) es {C}', 'Código de ACME, no lo compartas: {C}', 'Tu PIN de un solo uso, {C}',
  'Usa el código {C} para entrar en ACME', 'Introduce el código {C} en la app', 'Código {C}. No lo compartas con nadie', 'Tu clave: {C}. Caduca en 5 min',
  'Clave de un solo uso para firmar: {C}', 'Para confirmar el pago introduce el código {C}', 'ACME. Código {C}. Válido 5 min',
  'Your ACME code is {C}', 'Your code, valid for 10 minutes, is {C}', 'Use code {C} to sign in', 'Enter code {C} in the app', '{C} is your ACME code',
  'Code {C}. Do not share it.', 'ACME code: {C}', 'Your one-time PIN: {C}', 'Verification code {C} (expires in 5 min)', 'Use {C} as your verification code',
  // How else a sentence gives its code: an article after its verb, asides of any length and punctuation, who sends it
  // right after the code's word, the English «type».
  'Tu código es el {C}', 'Código ACME {C}', 'Tu código; válido 10 minutos; es {C}', 'Tu código, válido 10 min., es {C}',
  'Tu código, que caduca en 10 minutos, y que no debes compartir, es {C}', 'Tu código de verificación, que solo sirve para entrar desde un dispositivo nuevo, es {C}',
  'Your code, valid for 10 min., is {C}', 'Your code, which expires in 10 minutes and which you should not share with anyone, is {C}', 'Type {C} to confirm',
  // What kind of code it is right after its word, and the code before its word with a colon.
  'Código de recogida {C} para tu pedido 55120934', 'NUBE {C}: tu código',
]
const CODES = ['2048', '1990', '2026', '20261117', '19870412', '0839', '1145', '482913', '4829']
/** Another code message right before, as a window or an inbox shows consecutive bubbles of one thread. */
const BEFORE = ['Tu código de verificación es 731846\n', 'Your verification code is 731846\n', '731846 es tu código de BETA\n', 'BETA: tu código es 731846. No lo compartas.\n']

test('a code is kept read alone and after another message\'s code in a dump, whatever words introduce it, so it leaves through no other tool', () => {
  const lost: string[] = []
  for (const T of TEMPLATES) for (const C of CODES) {
    const text = T.replace('{C}', C)
    if (!keeps(text, C)) lost.push(text)
    for (const B of BEFORE) if (!keeps(B + text, C)) lost.push(B + text)
  }
  assert.deepEqual(lost, [])
  for (const [n, [dump, code]] of ([
    ['Tu código de verificación es 731846\nTu código, válido 10 minutos, es 2048', '2048'],
    ['Your verification code is 731846\nYour code, valid for 10 minutes, is 1990', '1990'],
    ['731846 es tu código de BETA\nCódigo de ACME, no lo compartas: 2026', '2026'],
    ['BETA: tu código es 731846. No lo compartas.\nTu PIN de un solo uso, 20261117', '20261117'],
    ['Tu código de verificación es 731846\nTu código es el 2048', '2048'],
    ['Tu código de verificación es 731846\nCódigo ACME 1990', '1990'],
    ['Tu código de verificación es 731846\nTu código; válido 10 minutos; es 20261117', '20261117'],
    ['Tu código de verificación es 731846\nTu código, que caduca en 10 minutos, y que no debes compartir, es 2048', '2048'],
    // Five digits after a word with a capital that starts its line are no postcode: «Desde Madrid 28001» is one.
    ['Tu código de verificación es 731846\nIntroduce 57310 en la app de NUBE para confirmar tu código', '57310'],
  ] as const).entries()) {
    noteHerCodes(`cnv_corpus_dump_${n}`, dump, { sms: undefined })
    assert.equal(herCodeIn('731846'), '731846', dump)
    assert.equal(herCodeIn(`te paso el código: ${code}`), code, dump)
  }
})

/** What a code message shows beside its code, and the figures of it that are not a code. */
const BESIDE: [string, string[]][] = [
  ['Enviado el 12-mar-2026', ['2026']], ['Enviado el 12/Mar/2026 08:39', ['2026', '0839']], ['Fecha: 2026/03/12', ['2026', '20260312']],
  ['Fecha 12.3.26 08:39h', ['0839']], ['Sent 3/12/26 at 8:39pm', ['0839']], ['Sent on 12 March, 2026', ['2026']], ['Enviado el lunes 12 de marzo, 2026', ['2026']],
  ['Válido hasta las 20h39', ['2039']], ['Válido hasta las 20:39 h', ['2039']], ['Caduca el 12-03 a las 0839', ['0839']],
  ['Importe: 1.250,00 €', ['1250', '125000']], ['Importe 1250 EUR', ['1250']], ['Total: €1,250.00', ['1250', '125000']], ['Cargo de MXN $1,250.00', ['1250', '125000']],
  ['Pago de S/ 1250', ['1250']], ['Pago de 1.250 €', ['1250']], ['Amount: USD 1,250', ['1250']], ['Importe 1250,00', ['125000', '1250']],
  ['Pedido nº 55120934', ['55120934']], ['Order #5512-0934', ['55120934', '5512', '0934']], ['Número de pedido: 55120934', ['55120934']],
  ['ID de transacción: 55120934', ['55120934']], ['Transaction ID 55120934', ['55120934']], ['Referencia 55120934', ['55120934']], ['Localizador: X7K9Q2', ['X7K9Q2']],
  ['Tu número de pedido es 55120934', ['55120934']], ['Your order number is 55120934', ['55120934']], ['Tracking: 1Z999AA1012345', ['1Z999AA1012345']],
  ['Llama al 600 111 222', ['600111222']], ['Call 555-123-4567', ['5551234567', '1234567']], ['Tel. 91 123 45 67', ['911234567']], ['WhatsApp +34 600111222', ['600111222']],
  ['Soporte: 900 123 456', ['900123456']], ['Tarjeta **** 4821', ['4821']], ['Card ending 4821', ['4821']], ['Cuenta ES12 3456 7890 1234 5678 9012', ['3456', '7890', '1234', '5678', '9012']],
  ['Versión 2026.3.12', ['2026']], ['Desde Madrid, 28001', ['28001']], ['ACME Inc. © 2026', ['2026']], ['Sala 2048, planta 3', ['2048']],
  ['Vuelo IB3456 del 12/03', ['IB3456']], ['Reserva ABC123', ['ABC123']],
  // Each said as the audit did not: an order's number after its verb and an article or a colon, a card's end with a
  // colon or without «en», a postcode before its city or after it without a comma, a room.
  ['Tu número de pedido es el 55120934', ['55120934']], ['Your order number is: 55120934', ['55120934']], ['Card ending: 4821', ['4821']],
  ['Tarjeta acabada 4821', ['4821']], ['Tarjeta terminada 4821', ['4821']], ['Envío a C/ Inventada 5, 28013 Madrid', ['28013']], ['Desde Madrid 28001', ['28001']],
  ['Habitación 1203', ['1203']], ['Room 1203', ['1203']],
]

test('what stands beside a code (a date, an amount, an id, a phone, a card\'s end, a postcode, a room) is not kept as one, and the code is', () => {
  const wrong: string[] = []
  for (const otp of ['Tu código de verificación es 482913.', 'Your verification code is 482913.', 'ACME: 482913 es tu código.', 'Tu código es el 2048.']) {
    for (const [said, figures] of BESIDE) for (const text of [`${otp} ${said}`, `${said}. ${otp}`, `${otp}\n${said}`]) {
      const code = /\d{4,6}/.exec(otp)![0]
      const kept = codesIn(text).map(join)
      if (!kept.includes(code)) wrong.push(`lost the code: ${text}`)
      for (const f of figures) if (f !== code && kept.includes(f)) wrong.push(`kept ${f}: ${text}`)
    }
  }
  assert.deepEqual(wrong, [])
})

test('a number before the words that name a code is not the code when those words give another one', () => {
  for (const text of ['ACME 2026: tu código de acceso es 482913', 'ACME 2026, tu código de acceso es 482913', 'ACME 2026 - your verification code is 482913'])
    assert.deepEqual(codesIn(text), ['482913'], text)
  // And it is the code when they give none, or when another sentence of theirs gives the other one.
  for (const [text, code] of [
    ['NUBE 2048: tu código', '2048'], ['2048, tu código de verificación. Código de respaldo: 991204', '2048'],
    ['2048 es tu PIN y tu código es 991204', '2048'], ['2048 is your PIN and your backup code is 991204', '2048'],
  ] as const) assert.ok(codesIn(text).includes(code), text)
})
