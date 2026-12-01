import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyControl, browserHandoff, controlFrom, fieldFor, heldWhy, isTap, onTextField, pointOn, SENTINEL, siteOf, typedDiff } from '../src/api/browser-control.ts'

/*
 * «Te toca» in the agent's browser, as the apps read it (src/api/browser-control.ts): from the server's picture only,
 * replaced on every connect, so none of the ways a handoff ends can leave it showing. And the live view's mapping
 * of a tap onto the page and of the phone's keyboard onto keys.
 */

const held = (over: Record<string, unknown> = {}) => ({ sessionKey: 'cnv_1', holder: 'person', reason: 'handoff', waiting: true, why: 'Escanea el código QR', site: 'web.telegram.org', since: 1, ...over })

test('current acquisition identity survives state reload and changes on the next handoff', () => {
  const first = controlFrom([held({ controlId: 'fixture-control-first' })])
  assert.equal(first.cnv_1?.controlId, 'fixture-control-first')
  const next = applyControl(first, held({ controlId: 'fixture-control-next' }))
  assert.equal(next.cnv_1?.controlId, 'fixture-control-next')
  assert.equal(controlFrom([held()]).cnv_1?.controlId, undefined, 'legacy servers cannot invent a current identity')
})

test('stuck: a handback missed while the phone was away is gone once it connects again', () => {
  // What the phone had before it went away…
  let control = controlFrom([held()])
  assert.ok(browserHandoff(control, 'cnv_1'))
  // …the `browser.control` event of the handback never arrived; on connect the server's list replaces it.
  control = controlFrom([])
  assert.equal(browserHandoff(control, 'cnv_1'), undefined)
  assert.equal(heldWhy(control, 'cnv_1'), undefined)
})

test('the handoff\'s short wait ended the turn (or Faro restarted) while she still holds it: still «te toca», «Listo, sigue» continues', () => {
  const control = controlFrom([held({ waiting: false })])
  assert.deepEqual(browserHandoff(control, 'cnv_1'), { where: 'browser', reason: 'Escanea el código QR', site: 'web.telegram.org' })
  assert.equal(heldWhy(control, 'cnv_1'), 'handoff', 'the live view says she holds it, with «Listo, sigue»')
})

test('a window she took herself from the live picture: hers, never «te toca»', () => {
  const control = controlFrom([held({ reason: 'person', waiting: false, why: undefined })])
  assert.equal(browserHandoff(control, 'cnv_1'), undefined)
  assert.equal(heldWhy(control, 'cnv_1'), 'person')
  // The window is never on the Mac's screen, so nobody «touches» it there: a reason this app does not know is hers.
  assert.equal(heldWhy(controlFrom([held({ reason: 'interrupted', waiting: false, why: undefined })]), 'cnv_1'), 'person')
})

test('a site new to Faro is carried to the card, and only as that flag', () => {
  assert.equal(controlFrom([held({ newSite: true })]).cnv_1!.newSite, true)
  assert.equal('newSite' in controlFrom([held({ newSite: 'yes' })]).cnv_1!, false)
})

test('the phone: a tap takes the page; a pan or a long press does not', () => {
  assert.equal(isTap(0, 120), true)
  assert.equal(isTap(8, 300), true)
  assert.equal(isTap(9, 120), false, 'a pan')
  assert.equal(isTap(2, 650), false, 'a long press')
})

test('events: she takes it, the agent waits, she gives it back', () => {
  let control = applyControl({}, held({ reason: 'person', waiting: false, why: undefined }))
  assert.equal(heldWhy(control, 'cnv_1'), 'person')
  control = applyControl(control, held())
  assert.deepEqual(browserHandoff(control, 'cnv_1'), { where: 'browser', reason: 'Escanea el código QR', site: 'web.telegram.org' })
  control = applyControl(control, { sessionKey: 'cnv_1', holder: 'agent', how: 'done' })
  assert.deepEqual(control, {})
  assert.deepEqual(applyControl(control, { nonsense: true }), control)
})

test('a tap lands on the page where she tapped, letterboxing aside', () => {
  // A 390 × 780 page drawn into a 300 × 300 box: 150 wide, centered.
  const box = { left: 0, top: 0, width: 300, height: 300 }
  const page = { width: 390, height: 780 }
  assert.deepEqual(pointOn(box, page, 150, 150), { x: 0.5, y: 0.5 })
  assert.equal(pointOn(box, page, 10, 150), undefined, 'outside the picture')
  // Full width (the phone): exact.
  assert.deepEqual(pointOn({ left: 0, top: 50, width: 390, height: 780 }, page, 39, 50 + 78), { x: 0.1, y: 0.1 })
})

test('a tap on a text field raises the keyboard', () => {
  const edit = [[0.1, 0.4, 0.8, 0.06]]
  assert.equal(onTextField(edit, { x: 0.5, y: 0.42 }), true)
  assert.equal(onTextField(edit, { x: 0.5, y: 0.6 }), false)
  assert.equal(onTextField(undefined, { x: 0.5, y: 0.42 }), false)
})

test('the phone keyboard: typed text, Backspace on an empty field, a replaced selection', () => {
  assert.deepEqual(typedDiff(SENTINEL + 'a'), { text: 'a', back: 0 })
  assert.deepEqual(typedDiff(SENTINEL + '482193'), { text: '482193', back: 0 }, 'an SMS code filled by iOS')
  assert.deepEqual(typedDiff(''), { text: '', back: 1 })
  assert.deepEqual(typedDiff('hola'), { text: 'hola', back: 0 })
  assert.deepEqual(typedDiff(SENTINEL), { text: '', back: 0 })
})

test('the keyboard matches the field: passwords, codes, emails', () => {
  assert.equal(fieldFor('password').type, 'password')
  assert.equal(fieldFor('password').autoComplete, 'current-password')
  assert.equal(fieldFor('otp').autoComplete, 'one-time-code')
  assert.equal(fieldFor('email').inputMode, 'email')
  assert.equal(fieldFor(undefined).type, 'text')
  assert.equal(siteOf('https://www.web.telegram.org/k/'), 'web.telegram.org')
  assert.equal(siteOf('nope'), undefined)
})
