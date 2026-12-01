import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pageLib, typedCheck } from '../src/agent-page.ts'
import { Field, oneElementPage } from './support/pagina-de-un-campo.ts'

/*
 * browser_type says it typed only what the field holds: the page may format it (spaces, a phone's separators, a
 * currency sign, a date field's own order), never read it as another amount or another day. When it did, the agent
 * hears what the field holds instead. Invented data.
 */

const lib = pageLib() as any
const holding = (value: string, type = 'text') => {
  const el = Object.assign(new Field(), { type })
  el.value = value
  return { ...lib, findRef: () => el }
}

test('an amount the page kept as another one is not typed: «1.250» shown as 1,25 or 12,50; the same amount formatted is', () => {
  assert.equal(typedCheck(holding('1,25'), { ref: 'e1', text: '1.250', before: '' }).ok, false)
  assert.equal(typedCheck(holding('12,50'), { ref: 'e1', text: '1250', before: '' }).ok, false)
  assert.equal(typedCheck(holding('12500'), { ref: 'e1', text: '1250', before: '' }).ok, false)
  // What it does hold, as a reading shows it.
  assert.equal(typedCheck(holding('1,25'), { ref: 'e1', text: '1.250', before: '' }).holds, '1,25')
  for (const shown of ['1.250', '1,250', '1 250', '1.250,00', '$1,250.00', '1250 €']) {
    assert.equal(lib.typedMatches(shown, '1250'), true, shown)
  }
  assert.equal(lib.typedMatches('1250,50', '1.250,50'), true)
  // Kept just as it was typed, it is what was typed, whatever amount the page takes it for.
  for (const typed of ['1.250', '10.000', '1,250', '-1.250']) assert.equal(lib.typedMatches(typed, typed), true, typed)
  // Typed as one that could be two amounts, and shown as another way of writing it: not confirmed, and told.
  assert.equal(lib.typedMatches('1250', '1.250'), false)
})

test('a long number is the same digits, whatever signs group them: one that lost its last digits, or one, is not what was typed', () => {
  // An account number and a reference read by a page as a number, past what one keeps exactly.
  assert.equal(lib.typedMatches('21000418450200051000', '21000418450200051332'), false)
  assert.equal(lib.typedMatches('12345678901234567000', '12345678901234567890'), false)
  assert.equal(lib.typedMatches('2100041845020005133', '21000418450200051332'), false)
  assert.equal(lib.typedMatches('21000418450200051332', '0021000418450200051332'), false)
  assert.equal(typedCheck(holding('21000418450200051000'), { ref: 'e1', text: '21000418450200051332', before: '' }).holds, '21000418450200051000')
  // Grouped another way, the same digits.
  for (const shown of ['2100 0418 4502 0005 1332', '2100-0418-4502-0005-1332', "21'000'418'450'200'051'332", '21.000.418.450.200.051.332', '21000418450200051332']) {
    assert.equal(lib.typedMatches(shown, '21000418450200051332'), true, shown)
    assert.equal(lib.typedMatches('21000418450200051332', shown), true, shown)
  }
  // An amount grouped with an apostrophe is the amount; one that could be two amounts stays unconfirmed in another form.
  assert.equal(lib.typedMatches("1'250", '1250'), true)
  assert.equal(lib.typedMatches("1'250", '1.250'), false)
  assert.equal(lib.typedMatches("1'250,00", '1250'), true)
})

test('a long amount is its digits and where its decimal point is: the signs that group it may change, the point may not go or move', () => {
  // An exact amount of eighteen decimals, the field keeping the digits only; cents dropped into the whole; the point one place on.
  assert.equal(lib.typedMatches('1234567890123456789', '1.234567890123456789'), false)
  assert.equal(lib.typedMatches('1234567890123456789', '1,234567890123456789'), false)
  assert.equal(lib.typedMatches('123456789012345678', '1234567890123456,78'), false)
  assert.equal(lib.typedMatches('12345678901234567,8', '1234567890123456,78'), false)
  assert.equal(typedCheck(holding('1234567890123456789'), { ref: 'e1', text: '1.234567890123456789', before: '' }).ok, false)
  // The same amount: grouped another way, the other decimal sign, trailing zeros of its decimals.
  for (const shown of ['1.234.567.890.123.456,78', '1,234,567,890,123,456.78', "1'234'567'890'123'456.78", '1234567890123456.78', '1234567890123456,780']) assert.equal(lib.typedMatches(shown, '1234567890123456,78'), true, shown)
  assert.equal(lib.typedMatches('1234567890123456', '1234567890123456.00'), true)
})

test('a long amount below zero stays below zero: a field that drops its minus or its brackets, or adds one, holds another amount', () => {
  // The field lost the sign, or added one.
  assert.equal(lib.typedMatches('1234567890123456.78', '-1234567890123456.78'), false)
  assert.equal(lib.typedMatches('12345678901234567890', '-12345678901234567890'), false)
  assert.equal(lib.typedMatches('-1234567890123456.78', '1234567890123456.78'), false)
  assert.equal(lib.typedMatches('−1234567890123456.78', '1234567890123456.78'), false)
  // An account's debt in brackets is below zero: without them it is not.
  assert.equal(lib.typedMatches('1234567890123456.78', '(1234567890123456.78)'), false)
  assert.equal(lib.typedMatches('(1234567890123456.78)', '1234567890123456.78'), false)
  assert.equal(typedCheck(holding('1234567890123456.78'), { ref: 'e1', text: '-1234567890123456.78', before: '' }).ok, false)
  // Below zero either way, grouped another way, or a plus that says nothing: the same amount.
  for (const [shown, typed] of [
    ['(1.234.567.890.123.456,78)', '-1234567890123456,78'],
    ['-1 234 567 890 123 456,78', '-1234567890123456.78'],
    ['- 1234567890123456.78', '-1234567890123456.78'],
    ['1234567890123456.78', '+1234567890123456.78'],
  ]) assert.equal(lib.typedMatches(shown, typed), true, `${shown} for ${typed}`)
  // A card or an account written in groups with hyphens has no sign.
  assert.equal(lib.typedMatches('4111 1111 1111 1111', '4111-1111-1111-1111'), true)
})

test('what a field she typed in by hand holds is never said, as a reading never shows it', () => {
  const el = Object.assign(new Field(), { attributes: { 'data-faro-person': '1' } })
  el.value = 'Marta 1,25'
  const r = typedCheck({ ...lib, findRef: () => el }, { ref: 'e1', text: '1.250', before: '', append: true })
  assert.equal(r.ok, false)
  assert.equal('holds' in r, false)
})

test('a day and a month that could be either are not confirmed in another order; told apart, they are', () => {
  assert.equal(typedCheck(holding('2026-03-12', 'date'), { ref: 'e1', text: '03/12/2026', before: '' }).ok, false)
  assert.equal(typedCheck(holding('2026-12-03', 'date'), { ref: 'e1', text: '03/12/2026', before: '' }).ok, false)
  assert.equal(typedCheck(holding('2026-12-25', 'date'), { ref: 'e1', text: '25/12/2026', before: '' }).ok, true)
  assert.equal(typedCheck(holding('2026-12-25', 'date'), { ref: 'e1', text: '12/25/2026', before: '' }).ok, true)
  assert.equal(typedCheck(holding('2026-12-24', 'date'), { ref: 'e1', text: '25/12/2026', before: '' }).ok, false)
  // The same order with other separators is the same day.
  assert.equal(lib.typedMatches('03.12.2026', '03/12/2026'), true)
})

test('a phone shown with its country code, with spaces or hyphens, is what was typed', () => {
  assert.equal(lib.typedMatches('+34 600 123 456', '600123456'), true)
  assert.equal(lib.typedMatches('+34 600-123-456', '600123456'), true)
  assert.equal(lib.typedMatches('600 12 34 56', '600123456'), true)
  assert.equal(lib.typedMatches('+34 600 123 457', '600123456'), false)
})

test('browser_type on a field that reads «1.250» its own way: not reported as typed, and the agent hears what the field holds', async () => {
  const field = new Field()
  // A field that takes the point for decimals and shows the amount with a decimal comma.
  field.format = (v) => (v === '1.250' ? '1,25' : v)
  const page = await oneElementPage('https://tienda.example/pedido', field)
  const said = await page.type('1.250').then(() => 'escrito', (e: Error) => e.message)
  assert.match(said, /no lo muestra como esperaba/)
  assert.match(said, /El campo muestra ahora: «1,25»/)
  assert.equal(field.value, '1,25', 'written once, not again')
})

test('on a password manager the field\'s contents are never said', async () => {
  const field = new Field()
  field.format = (v) => (v === '1.250' ? '1,25' : v)
  const page = await oneElementPage('https://pass.proton.me/u/0', field)
  const said = await page.type('1.250').then(() => 'escrito', (e: Error) => e.message)
  assert.match(said, /no lo muestra como esperaba/)
  assert.doesNotMatch(said, /muestra ahora|1,25/)
})
