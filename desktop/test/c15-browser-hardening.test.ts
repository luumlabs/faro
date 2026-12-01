import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { clickProbe, connectionProbe, pageLib, pageScript, setValue, typedCheck, typePrep } from '../src/agent-page.ts'
import { loadAgentBrowser } from './support/agent-browser-vm.ts'

const require = createRequire(import.meta.url)

test('typedMatches / typedCheck tolerates formatted phones, dates, currency, collapsed spaces and contenteditable, but never empty or rejected text', () => {
  const lib = pageLib() as any
  assert.equal(typeof lib.typedMatches, 'function', 'pageLib exposes typedMatches')
  // Reformatted phones, dates, currency, collapsed whitespace, case transforms
  assert.equal(lib.typedMatches('(555) 123-4567', '5551234567'), true)
  assert.equal(lib.typedMatches('+34 600-123-456', '600123456'), true)
  assert.equal(lib.typedMatches('2026-05-25', '25/05/2026', 'date'), true)
  assert.equal(lib.typedMatches('05/12/2026', '05122026'), true)
  assert.equal(lib.typedMatches('25/05/2026', '2026-05-25'), true)
  // Day and month that could be either (12/05 is 12 May or 5 December) are not confirmed in another order.
  assert.equal(lib.typedMatches('2026-05-12', '12/05/2026', 'date'), false)
  assert.equal(lib.typedMatches('12/05/2026', '2026-05-12'), false)
  assert.equal(lib.typedMatches('$1,250.50', '1250.5'), true)
  assert.equal(lib.typedMatches('€1.250,50', '1250.50'), true)
  assert.equal(lib.typedMatches('12.5', '12.50', 'number'), true)
  assert.equal(lib.typedMatches('hola mundo fin', 'hola   mundo\n\tfin'), true)
  assert.equal(lib.typedMatches('MAD', 'mad'), true)
  assert.equal(lib.typedMatches('\u200bHola\u00a0mundo', 'Hola mundo'), true)

  // MUST NOT falsely accept empty, rejected, unrelated or truncated values
  assert.equal(lib.typedMatches('', 'hola'), false)
  assert.equal(lib.typedMatches('   ', 'hola'), false)
  assert.equal(lib.typedMatches('valor anterior', 'hola'), false)
  assert.equal(lib.typedMatches('12', '123456'), false)
  assert.equal(lib.typedMatches('2026-05-13', '2026-05-12', 'date'), false)
  assert.equal(lib.typedMatches('$1,250.00', '1250.50'), false)

  // typedCheck with append: true MUST fail when field rejected the new text (unchanged === true) even if field already held `text`
  const { typedCheck } = require('../src/agent-page.ts')
  const fakeEl = { tagName: 'INPUT', type: 'text', value: 'hola', getAttribute: () => 'text' }
  const fakeLib = { ...lib, findRef: () => fakeEl }
  assert.deepEqual(typedCheck(fakeLib, { ref: 'e1', text: 'hola', before: 'hola', append: true }), { ok: false, empty: false, unchanged: true })
  fakeEl.value = 'holahola'
  assert.deepEqual(typedCheck(fakeLib, { ref: 'e1', text: 'hola', before: 'hola', append: true }), { ok: true, empty: false, unchanged: false })
})

test('isPasswordField recognizes type="text" with current-password or new-password autocomplete', () => {
  const lib = pageLib() as any
  assert.equal(typeof lib.isPasswordField, 'function', 'pageLib exposes isPasswordField')
  const makeInput = (type: string, autocomplete: string) => ({
    tagName: 'INPUT',
    type,
    name: '',
    id: '',
    getAttribute: (k: string) => (k === 'type' ? type : k === 'autocomplete' ? autocomplete : null),
    hasAttribute: () => false,
  })
  assert.equal(lib.isPasswordField(makeInput('password', '')), true)
  assert.equal(lib.isPasswordField(makeInput('text', 'current-password')), true)
  assert.equal(lib.isPasswordField(makeInput('text', 'new-password')), true)
  assert.equal(lib.isPasswordField(makeInput('text', 'section-login current-password')), true)
  assert.equal(lib.isPasswordField(makeInput('text', 'username')), false)
  assert.equal(lib.isPasswordField(makeInput('hidden', 'current-password')), false)
})

test('AgentBrowser type: retries controlled input safely when first keys left field empty/unchanged, and fails instead of false success when still rejected', async () => {
  const { context, Socket } = loadAgentBrowser()
  const socket = new Socket()
  const browser = new context.AgentBrowser('http://fixture.invalid', 'fixture', () => true, async () => socket)
  await browser.connect()
  const s = browser.session('fixture', 'synthetic')
  s.control = 'agent'
  s.win.webContents.url = 'https://example.com/form'
  s.win.webContents.mainFrame.url = 'https://example.com/form'
  browser.target = () => ({ frame: s.win.webContents.mainFrame, ref: 'e1' })
  browser.assertDocument = () => {}
  browser.pointCursor = async () => {}
  browser.settle = async () => {}
  browser.here = () => ({ url: 'https://example.com/form', title: 'Form' })

  const sendOp = async (op: string, params: Record<string, unknown>) => {
    const id = randomUUID()
    await socket.receive({ id, op, params: { sessionKey: 'fixture', ...params } })
    return socket.sent.find((m: any) => m.id === id)
  }

  // 1) Controlled input ignores raw sendInputEvent (stays empty), succeeds on 1 safe setValue retry
  let value = ''
  const calls: string[] = []
  browser.exec = async (_frame: any, script: any) => {
    calls.push(String(script.fn))
    if (script.fn === 'clickProbe') return { x: 10, y: 10, hit: true, cover: '', disabled: false, value }
    if (script.fn === 'typePrep') return 'focused'
    if (script.fn === 'multiline') return false
    if (script.fn === 'setValue') { value = script.args.text; return 'ok' }
    if (script.fn === 'typedCheck') return { ok: value === script.args.text, empty: value === '', unchanged: value === (script.args.before ?? '') }
    return null
  }
  const okRes = await sendOp('type', { ref: 'e1', text: 'Hola React', expectedDomain: 'example.com' })
  assert.equal(okRes.error, undefined)
  assert.equal(okRes.result?.unconfirmed, undefined)
  assert.equal(calls.filter((c) => c === 'setValue').length, 1, 'ran exactly one safe controlled retry')

  // 2) Field permanently rejects text (stays empty even after setValue): MUST fail, NEVER report false success
  value = ''
  calls.length = 0
  browser.exec = async (_frame: any, script: any) => {
    calls.push(String(script.fn))
    if (script.fn === 'clickProbe') return { x: 10, y: 10, hit: true, cover: '', disabled: false, value: '' }
    if (script.fn === 'typePrep') return 'focused'
    if (script.fn === 'multiline') return false
    if (script.fn === 'setValue') return 'ok' // framework immediately reverted value to ''
    if (script.fn === 'typedCheck') return { ok: false, empty: true, unchanged: true }
    return null
  }
  const rejectedRes = await sendOp('type', { ref: 'e1', text: 'Rechazado', expectedDomain: 'example.com' })
  assert.ok(rejectedRes.error, 'must fail instead of false success when field stays empty')
  assert.match(rejectedRes.error, /vac[ií]o|rechaz[oó]|no acept[oó]/i)

  // 3) Unfocused field whose setValue is rejected: MUST ALSO fail, never false success
  browser.exec = async (_frame: any, script: any) => {
    if (script.fn === 'clickProbe') return { x: 10, y: 10, hit: true, cover: '', disabled: false, value: '' }
    if (script.fn === 'typePrep') return 'unfocused'
    if (script.fn === 'setValue') return 'ok'
    if (script.fn === 'typedCheck') return { ok: false, empty: true, unchanged: true }
    return null
  }
  const unfocusedRejected = await sendOp('type', { ref: 'e1', text: 'Rechazado', expectedDomain: 'example.com' })
  assert.ok(unfocusedRejected.error, 'unfocused setValue rejection must not report false success')
})

test('AgentBrowser click & type diagnostics for disabled controls, transient loading overlays and verification overlays', async () => {
  const { context, Socket } = loadAgentBrowser()
  const socket = new Socket()
  const browser = new context.AgentBrowser('http://fixture.invalid', 'fixture', () => true, async () => socket)
  await browser.connect()
  const s = browser.session('fixture', 'synthetic')
  s.control = 'agent'
  s.win.webContents.url = 'https://example.com/checkout'
  s.win.webContents.mainFrame.url = 'https://example.com/checkout'
  browser.target = () => ({ frame: s.win.webContents.mainFrame, ref: 'e5' })
  browser.assertDocument = () => {}
  browser.pointCursor = async () => {}
  browser.requireConnectionControl = async () => {}
  browser.press = async () => {}
  browser.settle = async () => {}
  browser.here = () => ({ url: 'https://example.com/checkout', title: 'Checkout' })

  const sendOp = async (op: string, params: Record<string, unknown>) => {
    const id = randomUUID()
    await socket.receive({ id, op, params: { sessionKey: 'fixture', ...params } })
    return socket.sent.find((m: any) => m.id === id)
  }

  // 1) Disabled input during type -> clear Spanish diagnostic naming disabled element
  browser.exec = async (_frame: any, script: any) => {
    if (script.fn === 'clickProbe') return { x: 10, y: 10, hit: true, cover: '', disabled: true, label: 'textbox «Cupón»' }
    return null
  }
  const typeDisabled = await sendOp('type', { ref: 'e5', text: 'ABC', expectedDomain: 'example.com' })
  assert.match(typeDisabled.error ?? '', /deshabilitad|desactivad/i)

  // 2) Persistent loading spinner overlay on click -> clear Spanish diagnostic naming spinner/loading cover
  let polls = 0
  browser.exec = async (_frame: any, script: any) => {
    if (script.fn === 'clickProbe') {
      polls++
      return { x: 10, y: 10, hit: false, cover: 'div «Cargando…»', coverKind: 'loading', disabled: false }
    }
    return null
  }
  const clickLoading = await sendOp('click', { ref: 'e5', expectedDomain: 'example.com' })
  assert.ok(polls > 1, 'waits briefly for transient loading overlay before failing')
  assert.match(clickLoading.error ?? '', /cargando|spinner|carga/i)
  assert.match(clickLoading.error ?? '', /div «Cargando…»/)

  // 3) Verification/CAPTCHA overlay on click -> NEVER waits/retries, fails immediately with clear diagnostic
  polls = 0
  browser.exec = async (_frame: any, script: any) => {
    if (script.fn === 'clickProbe') {
      polls++
      return { x: 10, y: 10, hit: false, cover: 'iframe «Verificación humana»', coverKind: 'verification', disabled: false }
    }
    return null
  }
  const clickVerif = await sendOp('click', { ref: 'e5', expectedDomain: 'example.com' })
  assert.equal(polls, 2, 'only standard initial+pre-click probe, zero retry waiting out CAPTCHA')
  assert.match(clickVerif.error ?? '', /verificaci[oó]n|CAPTCHA|browser_verification|browser_handoff/i)
})

test('AgentBrowser key defense-in-depth on password fields: allows Enter/Tab/Shift+Tab/Escape, blocks text and Cmd/Ctrl+C/X/V/A', async () => {
  const { context, Socket } = loadAgentBrowser()
  const socket = new Socket()
  const browser = new context.AgentBrowser('http://fixture.invalid', 'fixture', () => true, async () => socket)
  await browser.connect()
  const s = browser.session('fixture', 'synthetic')
  s.control = 'agent'
  s.win.webContents.url = 'https://example.com/login'
  s.win.webContents.mainFrame.url = 'https://example.com/login'
  browser.assertDocument = () => {}
  browser.requireConnectionControl = async () => {}
  browser.settle = async () => {}
  browser.scrollStill = async () => {}
  browser.here = () => ({ url: 'https://example.com/login', title: 'Login' })
  browser.exec = async (_frame: any, script: any) => {
    if (script.fn === 'connectionProbe') return { sensitive: true, code: false }
    return null
  }

  const sendKey = async (key: string) => {
    const id = randomUUID()
    s.win.webContents.events.length = 0
    await socket.receive({ id, op: 'key', params: { sessionKey: 'fixture', key, expectedDomain: 'example.com' } })
    return { res: socket.sent.find((m: any) => m.id === id), events: [...s.win.webContents.events] }
  }

  for (const allowed of ['Enter', 'Tab', 'Shift+Tab', 'Escape']) {
    const { res, events } = await sendKey(allowed)
    assert.equal(res.error, undefined, `allowed key ${allowed} should succeed`)
    assert.ok(events.length > 0, `allowed key ${allowed} dispatched`)
  }
  for (const blocked of ['a', '7', 'Space', 'Meta+c', 'Control+c', 'Meta+x', 'Control+x', 'Meta+v', 'Control+v', 'Meta+a', 'Control+a']) {
    const { res, events } = await sendKey(blocked)
    assert.ok(res.error, `blocked key ${blocked} must be refused on password field`)
    assert.equal(events.length, 0, `blocked key ${blocked} must not dispatch any input event`)
  }
})

test('serialized page scripts still compile standalone', () => {
  for (const fn of [clickProbe, typePrep, typedCheck, setValue, connectionProbe] as any[]) {
    const src = pageScript(fn, { ref: 'e1', append: false, main: true, text: 'x', before: '' })
    assert.doesNotThrow(() => new Function(src), fn.name)
  }
})
