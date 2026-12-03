import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clickProbe, clickSeen, clickWatch, findText, fitOutline, framePoint, holdsValue, keyChar, looksEmpty, outline, outlineDiff, pageLib, pageScript, parseKeyCombo, pictureMoved, pointProbe, readingChanges, saysText, scrollPage, scrollStill, setValue, tapPoint, textChanges, typePrep, viewState, wheelTrack, withoutValues, writeSecret, type OutlineLine, type Pictured, type ReadingSeen } from '../src/agent-page.ts'

/*
 * What the agents' browser runs in a page (src/agent-page.ts), the parts that need no Chromium. The page scripts
 * themselves run for real in desktop/test/browser (npm run test:browser -w desktop).
 */

test('keys: letters, named keys, combinations and the signs sites use as shortcuts («/» was refused before)', () => {
  assert.deepEqual(parseKeyCombo('/'), { key: '/', modifiers: [] })
  assert.deepEqual(parseKeyCombo('?'), { key: '?', modifiers: [] })
  assert.deepEqual(parseKeyCombo('Shift+/'), { key: '/', modifiers: ['shift'] })
  assert.deepEqual(parseKeyCombo('Control+Shift+A'), { key: 'A', modifiers: ['control', 'shift'] })
  assert.deepEqual(parseKeyCombo('cmd+enter'), { key: 'Enter', modifiers: ['meta'] })
  assert.deepEqual(parseKeyCombo('escape'), { key: 'Escape', modifiers: [] })
  assert.deepEqual(parseKeyCombo('Return'), { key: 'Enter', modifiers: [] })
  assert.deepEqual(parseKeyCombo('pgdn'), { key: 'PageDown', modifiers: [] })
  assert.deepEqual(parseKeyCombo('+'), { key: 'Plus', modifiers: [] })
  assert.deepEqual(parseKeyCombo('Control++'), { key: 'Plus', modifiers: ['control'] })
  assert.deepEqual(parseKeyCombo('space'), { key: 'Space', modifiers: [] })
  assert.throws(() => parseKeyCombo('Hyper+A'), /Modificador desconocido/)
  assert.throws(() => parseKeyCombo('<script>'), /Tecla inválida: «<script>»[\s\S]*un signo como \//)
  assert.throws(() => parseKeyCombo(''), /Tecla inválida/)
  assert.equal(keyChar('/', false), '/')
  assert.equal(keyChar('a', true), 'A')
  assert.equal(keyChar('Plus', false), '+')
  assert.equal(keyChar('Space', false), ' ')
  assert.equal(keyChar('Enter', false), '')
})

test('secret fields: passwords, codes and cards are; a search box with a generated id is not (as Google Maps draws it)', () => {
  const { sensitiveText } = pageLib()
  // autocomplete, name, id, placeholder
  const yes: [string, string, string, string][] = [
    ['current-password', '', '', ''],
    ['one-time-code', '', 'code', ''],
    ['cc-number', 'cardnumber', '', ''],
    ['', 'cvc', '', ''],
    ['', '', 'cardNumber', ''],
    ['', 'encryptedCardNumber', '', ''],
    ['', 'credit-card-number', '', ''],
    ['', '', '', 'Contraseña'],
    ['', '', '', 'Código de verificación'],
    ['', '', '', 'Número de tarjeta'],
    ['', 'clave', '', ''],
    ['', '', 'otpInput', ''],
    ['', 'pin', '', ''],
    ['', '', 'userPIN', ''],
    ['', '', '', 'Security code'],
    ['', 'iban', '', ''],
  ]
  for (const f of yes) assert.equal(sensitiveText(...f), true, JSON.stringify(f))
  const no: [string, string, string, string][] = [
    ['off', 'q', 'kOtpQe', 'Busca en Maps'],
    ['off', 'q', 'ucc-2', ''],
    ['username webauthn', 'identifier', 'identifierId', ''],
    ['', 'footprint', 'footprint', 'Huella'],
    ['', 'passengerName', 'passenger', 'Nombre del pasajero'],
    ['', 'keyword', '', 'Palabra clave'],
    ['', 'className', 'classname', ''],
    ['', 'shipping', 'shipping', 'Dirección de envío'],
    ['', 'q', 'searchboxinput', 'Buscar'],
    ['', 'cardholder', '', 'Titular'],
    ['email', 'email', 'email', 'tu@correo.com'],
  ]
  for (const f of no) assert.equal(sensitiveText(...f), false, JSON.stringify(f))
})

// A reported case: Faro read the SMS and said it could not type the code, that only the Cofre could fill it.
test('one-time-code fields are told from passwords and cards: by autocomplete, by name, and «security code» only where no card is near', () => {
  const { codeText, sensitiveText } = pageLib()
  // autocomplete, name, id, placeholder, label, a card's field near, takes four to eight digits
  type Field = [string, string, string, string, string, boolean, boolean]
  const yes: Field[] = [
    ['one-time-code', '', '', '', '', false, false],
    ['one-time-code', 'cvv', '', '', '', true, false],
    ['', 'otp', '', '', '', true, false],
    ['', '', 'otpInput', '', '', false, false],
    ['', 'totpPin', '', '', '', false, false],
    ['', '', '', 'Código de verificación', '', false, false],
    ['', '', '', 'Verification code', '', false, false],
    ['', '', '', 'Security code', '', false, false],
    ['', 'pin', '', '', 'Introduce el código', false, false],
    ['off', 'idvPin', 'idvPin', '', 'Enter the code', false, false],
    ['', 'pin', '', '', '', false, true],
  ]
  for (const f of yes) assert.equal(codeText(...f), true, JSON.stringify(f))
  const no: Field[] = [
    ['current-password', '', '', '', '', false, false],
    ['cc-csc', '', '', 'Security code', '', false, true],
    ['', '', '', 'Security code', '', true, true],
    ['', '', '', 'Código de seguridad', '', true, false],
    ['', 'cvc', '', '', 'Security code', false, true],
    ['', 'password', '', '', '', false, true],
    ['', 'pin', '', '', '', false, false],
    ['', 'pin', '', '', '', true, true],
    ['', 'passcode', '', '', '', false, false],
    ['', 'clave', '', '', 'Clave de internet', false, false],
    ['', '', '', 'Sort code', '', false, false],
    ['', 'cardNumber', '', '', '', false, false],
  ]
  for (const f of no) assert.equal(codeText(...f), false, JSON.stringify(f))
  // Which fields are secret did not change: a code's field was one already.
  assert.equal(sensitiveText('', 'pin', '', ''), true)
  assert.equal(sensitiveText('', 'code', '', ''), false)
})

test('Google Maps\' search box as it is today (taken for a secret field three times in use) is not a secret', () => {
  const { sensitiveText } = pageLib()
  // id="ucc-1" name="q" role="combobox" autocomplete="off", labelled by label[for]: autocomplete, name, id, placeholder.
  assert.equal(sensitiveText('off', 'q', 'ucc-1', ''), false)
  assert.equal(sensitiveText('off', 'q', 'ucc-12', 'Busca en Google Maps'), false)
  assert.equal(sensitiveText('off', 'q', 'searchboxinput', 'Busca en Google Maps'), false)
})

test('icon-only buttons: a hint from the test id, the icon name or the class; hashed classes say nothing', () => {
  const { hintWords } = pageLib()
  assert.equal(hintWords('icon-close'), 'close')
  assert.equal(hintWords('btn btn-sm icon icon-trash'), 'trash')
  assert.equal(hintWords('cartButton'), 'cart')
  assert.equal(hintWords('fa fa-heart'), 'heart')
  assert.equal(hintWords('material-symbols-outlined'), '')
  assert.equal(hintWords('css-1x2y3z sc-AxjAm _a1b2c3'), '')
  assert.equal(hintWords('search-submit'), 'search submit')
  assert.equal(hintWords(''), '')
})

test('text that appeared since the last reading is a change; the same text in another order is not', () => {
  assert.deepEqual(textChanges('Carrito\nTotal 10 €', 'Carrito\nTotal 10 €'), { added: [], removed: 0 })
  assert.deepEqual(textChanges('Carrito\nTotal 10 €', 'Carrito\nAñadido al carrito\nTotal 20 €'), { added: ['Añadido al carrito', 'Total 20 €'], removed: 1 })
  assert.deepEqual(textChanges('a\nb', 'b\na'), { added: [], removed: 0 })
  const many = textChanges('', Array.from({ length: 50 }, (_, i) => `línea ${i}`).join('\n'), 5)
  assert.equal(many.added.length, 5)
  assert.ok(textChanges('', 'x'.repeat(300)).added[0]!.endsWith('…'))
})

const line = (ref: string, dist: number, dir: OutlineLine['dir'] = '', size = 40): OutlineLine => ({ ref, depth: 0, line: `[${ref}] link "${'x'.repeat(size)}"`, dist, dir })

test('a long page: what is on screen first, then the nearest; page order kept; what was left out is counted by side', () => {
  const lines = [...Array.from({ length: 50 }, (_, i) => line(`e${i + 1}`, (50 - i) * 100, 'up')), ...Array.from({ length: 20 }, (_, i) => line(`e${51 + i}`, 0)), ...Array.from({ length: 200 }, (_, i) => line(`e${71 + i}`, (i + 1) * 100, 'down'))]
  const all = fitOutline(lines, 1_000_000)
  assert.equal(all.shown.length, 270)
  assert.deepEqual([all.up, all.down], [0, 0])
  const fit = fitOutline(lines, 3000)
  const refs = fit.shown.map((l) => l.ref)
  for (let i = 51; i <= 70; i++) assert.ok(refs.includes(`e${i}`), `e${i} on screen`)
  assert.deepEqual(refs, [...refs].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))), 'page order')
  assert.ok(fit.up > 0 && fit.down > 0)
  assert.equal(fit.shown.length + fit.up + fit.down, 270)
  // Nearest first: the line just below the view is in before one far below.
  assert.ok(refs.includes('e71') && !refs.includes('e270'))
  assert.ok(fit.shown.reduce((s, l) => s + l.line.length + 1, 0) <= 3000)
})

test('outline diff by ref: new, changed, gone', () => {
  const prev = new Map([
    ['e1', '[e1] button "A"'],
    ['e2', '[e2] textbox "B"'],
    ['e3', '[e3] link "C"'],
  ])
  const d = outlineDiff(prev, [
    { ref: 'e1', line: '[e1] button "A"' },
    { ref: 'e2', line: '[e2] textbox "B" value="x"' },
    { ref: 'e4', line: '[e4] button "D"' },
  ])
  assert.deepEqual(d, { added: ['[e4] button "D"'], changed: ['[e2] textbox "B" value="x"'], removed: ['[e3] link "C"'] })
})

test('a reading that did not fit whole is compared too while the page stays scrolled where it was; «gone» is only what left the page', () => {
  const shown = (...refs: string[]) => refs.map((r) => ({ ref: r, line: `[${r}] link "Artículo ${r}"` }))
  const seen = (refs: string[], o: Partial<ReadingSeen> = {}): ReadingSeen => ({ doc: 'd1', lines: new Map(shown(...refs).map((l) => [l.ref, l.line])), partial: true, scrollY: 400, text: 'Uno\nDos', ...o })
  const now = (refs: string[], o: Record<string, unknown> = {}) => ({ doc: 'd1', shown: shown(...refs), all: [...shown(...refs), { ref: 'e90' }, { ref: 'e91' }], partial: true, scrollY: 400, text: 'Uno\nDos', ...o })
  const refs = Array.from({ length: 20 }, (_, i) => `e${i + 1}`)
  // Nothing changed: not sent again (else the same outline comes back at every step on a site).
  assert.equal(readingChanges(seen(refs), now(refs))!.unchanged, true)
  // One line changed, one appeared: those two, not the whole reading.
  const edited = now([...refs, 'e21'])
  edited.shown[2] = { ref: 'e3', line: '[e3] link "Artículo e3" (actual)' }
  const d = readingChanges(seen(refs), edited)!
  assert.deepEqual([d.unchanged, d.few, d.added, d.changed, d.removed], [false, true, ['[e21] link "Artículo e21"'], ['[e3] link "Artículo e3" (actual)'], []])
  // A line that no longer fits in what is shown but is still on the page is not «gone»; one that left the page is.
  const pushed = readingChanges(seen([...refs, 'e90', 'e77']), now(refs))!
  assert.deepEqual(pushed.removed, ['[e77] link "Artículo e77"'])
  // Only the text changed: said as a change, never as «unchanged».
  const said = readingChanges(seen(refs), now(refs, { text: 'Uno\nDos\nPago confirmado' }))!
  assert.deepEqual([said.unchanged, said.few, said.text.added], [false, true, ['Pago confirmado']])
  // Scrolled since, another document, or no reading before: nothing to compare with, the whole one is given.
  assert.equal(readingChanges(seen(refs), now(refs, { scrollY: 900 })), undefined)
  assert.equal(readingChanges(seen(refs, { partial: false }), now(refs, { scrollY: 900 })), undefined, 'one of the two did not fit')
  assert.equal(readingChanges(seen(refs), now(refs, { doc: 'd2' })), undefined)
  assert.equal(readingChanges(undefined, now(refs)), undefined)
  // Two readings that both fit whole are compared wherever the page is scrolled, as before.
  assert.equal(readingChanges(seen(refs, { partial: false }), now(refs, { partial: false, scrollY: 900, all: shown(...refs) }))!.unchanged, true)
  // Most of it changed: the whole reading says it better than a list of changes.
  assert.equal(readingChanges(seen(refs), now(refs.map((r) => `x${r}`)))!.few, false)
})

test('a screenshot is of one page as it was scrolled: another document or address, or the same one scrolled or resized, is not it', () => {
  const view = { n: 4, x: 0, y: 300, w: 1280, h: 868 }
  const shot: Pictured = { doc: 's:3', url: 'https://tienda.example/app#/pedidos', view, frames: { a: '0,0', b: '0,120' } }
  assert.equal(pictureMoved(shot, { ...shot, view: { ...view, n: 9 }, frames: { ...shot.frames } }), undefined, 'a list that scrolled inside it is judged at the point pressed, not here')
  assert.equal(pictureMoved(shot, { ...shot, doc: 's:4' }), 'page')
  assert.equal(pictureMoved(shot, { ...shot, url: 'https://tienda.example/app#/cuenta' }), 'page', 'an app that changed its own address')
  for (const moved of [{ y: 336 }, { x: 13 }, { w: 390 }, { h: 700 }]) assert.equal(pictureMoved(shot, { ...shot, view: { ...view, ...moved } }), 'scroll', JSON.stringify(moved))
  assert.equal(pictureMoved(shot, { ...shot, frames: { a: '0,0', b: '0,480' } }), 'scroll', 'a frame scrolled inside')
  assert.equal(pictureMoved(shot, { ...shot, frames: { a: '0,0', c: '0,0' } }), undefined, 'a frame that came or went (an ad) is not a scroll')
})

test('an app\'s empty shell is told apart from a page with content', () => {
  assert.equal(looksEmpty([], 'Cargando…'), true)
  assert.equal(looksEmpty([], 'x'.repeat(400)), false)
  assert.equal(looksEmpty([line('e1', 0)], ''), false)
})

test('what the Cofre wrote into a page is taken out of whatever the agent is given of it: whole, with a reading\'s quotes, or cut where a reading cuts', () => {
  const MARK = '(del Cofre: no se lee)'
  const veil = (text: string, ...values: string[]) => withoutValues(text, values, MARK)
  const PASSWORD = 'S3creta!x-con-"comillas"-y-más'
  // A field that lost its tag and its type, a copy in the page's text, a title: whatever the page calls it.
  assert.equal(veil(`[e3] textbox "Apunte" value="S3creta!x"\nHas escrito S3creta!x`, 'S3creta!x'), `[e3] textbox "Apunte" value="${MARK}"\nHas escrito ${MARK}`)
  assert.equal(veil('xS3creta!xx', 'S3creta!x'), `x${MARK}x`, 'glued to other characters too')
  // A reading turns the quotes inside what it quotes into apostrophes.
  assert.equal(veil(`[e3] button "Copiar ${PASSWORD.replace(/"/g, "'")}"`, PASSWORD), `[e3] button "Copiar ${MARK}"`)
  // Cut by the reading: the start of it before the closing quote, «…» or the end; its end after «…».
  assert.equal(veil(`[e3] textbox "Apunte" value="${PASSWORD.slice(0, 12)}" (con foco)`, PASSWORD), `[e3] textbox "Apunte" value="${MARK}" (con foco)`)
  assert.equal(veil(`+ texto: «Has escrito ${PASSWORD.slice(0, 9)}…»`, PASSWORD), `+ texto: «Has escrito ${MARK}…»`)
  assert.equal(veil(`[e9] texto: «…${PASSWORD.slice(-8)} y lo demás»`, PASSWORD), `[e9] texto: «…${MARK} y lo demás»`)
  assert.equal(veil(`Has escrito ${PASSWORD.slice(0, 7)}`, PASSWORD), `Has escrito ${MARK}`)
  // The same characters where nothing was cut are the page's own words.
  assert.equal(veil('S3cr no es nada, y S3creta tampoco.', 'S3creta!x'), 'S3cr no es nada, y S3creta tampoco.')
  // A card's code only as itself: never inside a total or a longer number.
  assert.equal(veil('CVC 123 · Total 1123,00 € · Pedido 91234', '123'), `CVC ${MARK} · Total 1123,00 € · Pedido 91234`)
  assert.equal(veil('Total 12,00 €', '12'), 'Total 12,00 €', 'two characters say nothing')
  // The longest first: a number is not left with the code cut out of it.
  assert.equal(veil('4111111111111111 y 111', '111', '4111111111111111'), `${MARK} y ${MARK}`)
  // A card as a page draws it, its digits grouped: the whole stretch, whatever parts the groups (and however she saved it).
  for (const drawn of ['4111 1111 1111 1111', '4111-1111-1111-1111', '4111.1111.1111.1111', '4111\u00a01111\u00a01111\u00a01111', '4111 - 1111 - 1111 - 1111', '4 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1']) {
    assert.equal(veil(`Tarjeta ${drawn} guardada`, '4111111111111111'), `Tarjeta ${MARK} guardada`, drawn)
    assert.equal(veil(`[e4] textbox "Tarjeta" value="${drawn}"`, '4111 1111 1111 1111'), `[e4] textbox "Tarjeta" value="${MARK}"`, drawn)
  }
  // Only a long number: a code of six digits is not looked for across what parts other numbers.
  assert.equal(veil('Del 12 al 34, 56 plazas', '123456'), 'Del 12 al 34, 56 plazas')
  assert.equal(veil('Clave S3creta-x', 'S3cretax'), 'Clave S3creta-x', 'a password is itself, sign for sign')
  // What a search or a wait looks for, case and spacing aside.
  assert.equal(saysText('Pago   CONFIRMADO\nhoy', 'pago confirmado'), true)
  assert.equal(saysText(veil('Has escrito S3creta!x', 'S3creta!x'), 'S3cre'), false)
  assert.equal(saysText('algo', '  '), false)
})

test('page scripts are whole, self-contained JavaScript (serialized from the functions themselves)', () => {
  for (const fn of [outline, clickProbe, typePrep, setValue, writeSecret, scrollPage, scrollStill, pointProbe, findText, viewState, wheelTrack, tapPoint, framePoint, holdsValue, clickWatch, clickSeen] as any[]) {
    const src = pageScript(fn, { ref: 'e1', prefix: '', fullText: false, base: 0, append: false, main: true, horizontal: false, amount: 1, text: 'x', x: 1, y: 1 })
    assert.doesNotThrow(() => new Function(src), fn.name)
    assert.doesNotMatch(src, /\bimport\b|\brequire\(/, fn.name)
  }
  // A ref is always passed as data, never spliced into code.
  const src = pageScript(writeSecret, { ref: 'e12', value: '482913' })
  assert.match(src, /\{"ref":"e12","value":"482913"\}\)$/)
})
