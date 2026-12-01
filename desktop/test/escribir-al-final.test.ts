import { test } from 'node:test'
import assert from 'node:assert/strict'
import { oneElementPage } from './support/pagina-de-un-campo.ts'
import { snapshotText } from '../../server/src/tools/browser.ts'
import { noteHerCodes } from '../../server/src/tools/her-codes.ts'

/*
 * Where browser_type puts its text, as the server's guard reads it and as the desktop really types it. The guard keeps
 * a value a reading hid, or a code sent to her, from being typed in pieces (server masked-secrets.ts); it can only do
 * that if it puts each piece where the field will. Here the server's real browser tools drive the desktop's real
 * AgentBrowser `type` and `key` (agent-browser.ts) and its real page code (typePrep, typedCheck, setValue,
 * agent-page.ts) on a one-line field that Chromium would edit the same way: a typed character takes the place of the
 * selection, Home, End and the arrows move the caret. Whatever the order of the pieces, the field must never end up
 * holding the hidden value. Invented data.
 */

const PASS = 'https://pass.proton.me/u/0/share/x/item/y'
const SHOP = 'https://tienda.example/ayuda'
const SECRET = 'SoloLetrasLargas'
const CODE = '619204'

async function world(framed = false) {
  const page = await oneElementPage(PASS, undefined, { framed })
  /** The password manager's page is read (the value under its caption is hidden from the model), then the shop opens. */
  const readVault = () => {
    snapshotText({ url: PASS, title: 'Proton Pass', text: `Contraseña\n${SECRET}`, elements: '' } as any, false, page.conversationId)
    page.go(SHOP)
  }
  return { ...page, field: page.element, readVault, onShop: () => page.go(SHOP) }
}

const refused = /una lectura te ocultó|código/

for (const framed of [false, true]) {
  const how = framed ? 'written at once in a frame without the focus (setValue)' : 'typed a key at a time'
  test(`append puts a hidden password's last piece after the first, not where the cursor was: refused, ${how}`, async () => {
    const w = await world(framed)
    w.readVault()
    await w.type('SoloLetras')
    await w.key('ArrowLeft', 10)
    await assert.rejects(w.type('Largas', true), refused)
    assert.ok(!w.field.held.some((v) => v.includes(SECRET)), `the field held it: ${w.field.held.join(' | ')}`)
  })

  test(`append puts the rest of one of her codes after its start, not where the cursor was: refused, ${how}`, async () => {
    const w = await world(framed)
    noteHerCodes(w.conversationId, `ACME: tu código de verificación es ${CODE}`, { sms: 'ACME' })
    w.onShop()
    await w.type('61')
    await w.key('ArrowLeft', 2)
    await assert.rejects(w.type('9204', true), refused)
    assert.ok(!w.field.held.some((v) => v.includes(CODE)), `the field held it: ${w.field.held.join(' | ')}`)
  })

  test(`the pieces in an order that leaves something else in the field are typed: the field shows what the guard read, ${how}`, async () => {
    const w = await world(framed)
    w.readVault()
    await w.type('Largas')
    await w.key('Home')
    await w.type('SoloLetras', true)
    assert.equal(w.field.value, 'LargasSoloLetras')
  })

  // Without append the text replaces what the field held: Home then goes to the start of that text, not to the start
  // of everything typed on the page before it.
  test(`a hidden password's start typed with keys after Home, in a field whose text replaced another: refused, ${how}`, async () => {
    const w = await world(framed)
    w.readVault()
    await w.type('abc')
    await w.type('LetrasLargas')
    await w.key('Home')
    for (const k of 'Sol') await w.key(k)
    await assert.rejects(w.key('o'), refused)
    assert.ok(!w.field.held.some((v) => v.includes(SECRET)), `the field held it: ${w.field.held.join(' | ')}`)
  })

  test(`her code's start typed with keys after Home, in a field whose text replaced another: refused, ${how}`, async () => {
    const w = await world(framed)
    noteHerCodes(w.conversationId, `ACME: tu código de verificación es ${CODE}`, { sms: 'ACME' })
    w.onShop()
    await w.type('7')
    await w.type('9204')
    await w.key('Home')
    await w.key('6')
    await assert.rejects(w.key('1'), refused)
    assert.ok(!w.field.held.some((v) => v.includes(CODE)), `the field held it: ${w.field.held.join(' | ')}`)
  })

  test(`a short code of hers is told in the field by itself, though what the field held before is glued to it: refused, ${how}`, async () => {
    const w = await world(framed)
    noteHerCodes(w.conversationId, 'ACME: tu código es 4821', { sms: 'ACME' })
    w.onShop()
    await w.type('7')
    await w.type('821')
    await w.key('Home')
    await assert.rejects(w.key('4'), refused)
    assert.ok(!w.field.held.includes('4821'), `the field held it: ${w.field.held.join(' | ')}`)
  })
}

test('keys still type where the caret is: the middle of a hidden password typed with keys after the cursor moved is refused', async () => {
  const w = await world()
  w.readVault()
  await w.type('SoloLargas')
  await w.key('ArrowLeft', 6)
  for (const k of 'Letra') await w.key(k)
  await assert.rejects(w.key('s'), refused)
  assert.ok(!w.field.held.some((v) => v.includes(SECRET)), `the field held it: ${w.field.held.join(' | ')}`)
})
