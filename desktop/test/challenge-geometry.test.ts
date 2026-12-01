import { createRequire } from 'node:module'
import { browserStorageFixture } from './support/browser-storage-fixture.ts'
import { test } from 'node:test'
import { AgentOpened } from '../src/agent-profile.ts'
const require = createRequire(import.meta.url)
const fs = require('node:fs')
const vm = require('node:vm')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { randomUUID } = require('node:crypto')
const input = require('../src/remote-input.ts')
const esbuild = require('esbuild')

/*
 * The geometry fix (audit 2026-11-08 §B.3(3)), inside the real AgentBrowser class with Electron stand-ins:
 *  - while a challenge lease is alive the real window is NOT resized, the captured view is not invalidated and a
 *    gesture in progress is not cancelled; the phone's display generation is acknowledged so its letterboxed stream
 *    keeps flowing;
 *  - a tap captured for another view or display generation is discarded, never re-mapped;
 *  - a tap whose frame tree changed before dispatch is discarded by the pre-dispatch confirmation;
 *  - when she gives the control back, the frozen geometry is released and the Mac's own window size returns.
 */

const source = fs.readFileSync(new URL('../src/agent-browser.ts', import.meta.url), 'utf8')
const classSource = source.slice(source.indexOf('export class AgentBrowser')).replace('export class AgentBrowser', 'class AgentBrowser') + '\nglobalThis.AgentBrowser = AgentBrowser'
const js = esbuild.transformSync(classSource, { loader: 'ts', format: 'cjs' }).code

let wcId = 0
class Contents extends EventEmitter {
  constructor() {
    super(); this.id = ++wcId; this.title = 'Example Domain'; this.destroyed = false; this.events = []; this.scripts = []
    this.mainFrame = { url: 'https://example.com/', processId: 1, executeJavaScript: async () => [] }
    this.mainFrame.framesInSubtree = [this.mainFrame]
  }
  sendInputEvent(e: any) { this.events.push(e) }
  capturePage() { return Promise.resolve(img(...this.win.getContentSize() as [number, number])) }
  setWindowOpenHandler() {}
  setAudioMuted() {}
  loadURL(url: any) { this.url = url; return Promise.resolve() }
  getTitle() { return this.title }
  getURL() { return this.url || 'https://example.com/' }
  isDestroyed() { return this.destroyed }
  isWaitingForResponse() { return false }
  isLoading() { return false }
  executeJavaScript() { return Promise.resolve() }
  insertText() { return Promise.resolve() }
  close() { this.destroyed = true; this.emit('destroyed') }
}
class Window extends EventEmitter {
  constructor() { super(); this.webContents = new Contents(); this.webContents.win = this; this.visible = true; this.destroyed = false; this.size = [1280, 900]; this.contentView = { addChildView() {}, removeChildView() {} } }
  isDestroyed() { return this.destroyed }
  isVisible() { return this.visible }
  isFocused() { return false }
  getContentSize() { return this.size }
  getContentBounds() { const [width, height] = this.size; return { x: 0, y: 0, width, height } }
  setContentSize(w: any, h: any) { this.size = [w, h]; this.emit('resize') }
  setTitle() {}
  show() { this.visible = true }
  hide() { this.visible = false }
  focus() {}
  close() {}
  destroy() { this.destroyed = true; this.webContents.close(); this.emit('closed') }
}
class Socket extends EventEmitter {
  static OPEN = 1
  constructor() { super(); this.readyState = 1; this.sent = [] }
  send(data: any) { this.sent.push(JSON.parse(data)) }
  receive(message: any) { for (const listener of this.listeners('message')) listener(JSON.stringify(message)) }
  close() { this.readyState = 3; this.emit('close') }
}
const storageFixture = browserStorageFixture()
const context = {
  ...storageFixture.globals,
  liveViewToken: require('../../shared/live-view.ts').liveViewToken, BrowserWindow: Window, WebSocket: Socket,
  ...input, randomUUID, Buffer, Map, Set, Date, Promise, JSON, String, Number, Math, URL, Error, Boolean, encodeURIComponent,
  setInterval: () => 0, clearInterval: () => {}, setTimeout, clearTimeout,
  harden: () => storageFixture.session, LEGACY_PARTITION: 'synthetic', ...require('../src/live-frame.ts'), MAX_WINDOWS: 6, IDLE_MS: 1800000, ROOMY_IDLE_MS: 7200000,
  tx: (x: any) => x, collaborationPages: new Map(), agentOpened: new AgentOpened(), ownLocalUrl: () => false, privateProfiles: new Set(), NEEDS_PAGE: new Set(),
  ...require('../../shared/verification-providers.ts'), takeChallengeResponse: () => undefined, STAYS: '',
  hostOf: (raw: any) => { try { return new URL(raw).hostname } catch { return '' } }, flushSoon: () => {}, DIALOGS: '',
  sleep: (ms = 0) => new Promise((r) => setTimeout(r, ms)),
  // Page scripts are named here, never run: these pages answer none of them.
  pageScript: () => 'page-script', viewState: null,
}
vm.runInNewContext(js, context)

function img(w: any, h: any) { return { isEmpty: () => false, getSize: () => ({ width: w, height: h }), resize: ({ width }: any) => img(width, Math.round(h * width / w)), toJPEG: () => Buffer.from(`${w}:${h}`), toBitmap: () => Buffer.from([0, 0, 0, 255, 255, 255, 255, 255]) } }
const tick = () => new Promise((r) => setTimeout(r, 5))

async function live() {
  const socket = new Socket()
  const browser = new context.AgentBrowser('http://fixture.invalid', 'fixture', () => true, async () => socket)
  await browser.connect()
  browser.soon = () => {}
  const s = browser.session('fixture', 'synthetic')
  s.control = 'person'
  s.controlId = 'ctrl_fixture_0001'
  s.watched = true
  s.drive = true
  browser.watched.add('fixture')
  // The phone first lays the page out at its own size (the ordinary drive path).
  await browser.viewport('fixture', { width: 393, height: 740 }, { viewportId: 'vp-first', controlId: s.controlId })
  await browser.sendFrame('fixture', s)
  return { socket, browser, s }
}
const docOf = (browser: any, s: any) => browser.where(s.win.webContents).documentId
const begin = (browser: any, s: any) => browser.beginChallenge('fixture', { challengeId: 'chl_fixture_0001', documentId: docOf(browser, s), hosts: ['challenges.cloudflare.com'], expiresAt: Date.now() + 60_000 })
const tap = (browser: any, s: any, scope: any, at = { x: 0.5, y: 0.5 }) => { browser.input('fixture', [{ t: 'tap', ...at }], scope); return s.inputs }
const down = (s: any) => s.win.webContents.events.filter((e: any) => e.type === 'mouseDown').length

test('a challenge freezes the page geometry: no resize, no view invalidation, no cancelled gesture, stream still flowing', async () => {
  const { browser, s, socket } = await live()
  await browser.viewport('fixture', { width: 393, height: 740 }, { viewportId: 'vp-first', controlId: s.controlId })
  await browser.sendFrame('fixture', s)
  const view = s.liveView
  assert.deepEqual(s.win.getContentSize(), [393, 740])
  let cancelled = 0
  s.pointer = { cancel: async () => { cancelled++ } }
  s.drag = { on: true }
  await begin(browser, s)
  socket.sent = []
  const result = await browser.viewport('fixture', { width: 740, height: 393 }, { viewId: view.id, viewportId: 'vp-rotated', controlId: s.controlId })
  // The phone's display generation is acknowledged (its stream keeps flowing)…
  assert.equal(result?.ignored, true)
  assert.equal(result?.reason, 'challenge')
  assert.equal(s.viewportId, 'vp-rotated')
  // …but the real window keeps the frozen geometry, the captured view is not invalidated and the gesture is not killed.
  assert.deepEqual(s.win.getContentSize(), [393, 740])
  assert.equal(s.liveView, view)
  assert.equal(cancelled, 0)
  assert.equal(s.drag.on, true)
  assert.equal(s.challenge.w, 393)
  assert.equal(s.challenge.h, 740)
  // The next frame is captured with the frozen geometry under the new display generation, so the phone can unblock.
  await browser.sendFrame('fixture', s)
  const frame = socket.sent.filter((m: any) => m.type === 'frame').at(-1)
  assert.ok(frame)
  assert.equal(frame.viewportId, 'vp-rotated')
  assert.equal(frame.w, 393)
  assert.equal(frame.h, 740)
  assert.equal(frame.viewId, view.id)
})

test('a tap captured for another display generation or another captured view is discarded, never re-mapped', async () => {
  const { browser, s, socket } = await live()
  await browser.viewport('fixture', { width: 393, height: 740 }, { viewportId: 'vp-one', controlId: s.controlId })
  await browser.sendFrame('fixture', s)
  await begin(browser, s)
  await browser.viewport('fixture', { width: 393, height: 900 }, { viewId: s.liveView.id, viewportId: 'vp-two', controlId: s.controlId })
  await browser.sendFrame('fixture', s)
  const current = { viewId: s.liveView.id, viewportId: 'vp-two', controlId: s.controlId }
  // Stale display generation: the tap was drawn for the previous frame the phone had acked.
  await tap(browser, s, { ...current, viewportId: 'vp-one' })
  assert.equal(down(s), 0)
  // Stale captured view (A → B → A never revives an old generation).
  await tap(browser, s, { ...current, viewId: 'view-before-the-move' })
  assert.equal(down(s), 0)
  // The current generation is applied, mapped by fraction of the frozen page.
  await tap(browser, s, current, { x: 100 / 393, y: 200 / 740 })
  assert.equal(down(s), 1)
  assert.equal(s.win.webContents.events.find((e: any) => e.type === 'mouseDown').x, 100)
  assert.equal(s.win.webContents.events.find((e: any) => e.type === 'mouseDown').y, 200)
  assert.equal(socket.sent.some((m: any) => m.type === 'input-rejected'), false)
})

test('a tap whose frame tree changed before dispatch is discarded by the pre-dispatch confirmation', async () => {
  const { browser, s, socket } = await live()
  await browser.sendFrame('fixture', s)
  const current = { viewId: s.liveView.id, controlId: s.controlId }
  // A child frame went away between the tap being accepted and native input: never dispatch onto another frame.
  const gone = { isDestroyed: () => true, url: 'https://gone.example/', processId: 1 }
  s.win.webContents.mainFrame.framesInSubtree = [s.win.webContents.mainFrame, gone]
  await tap(browser, s, current)
  assert.equal(down(s), 0)
  assert.equal(socket.sent.filter((m: any) => m.type === 'input-rejected').at(-1)?.code, 'input_unavailable')
  s.win.webContents.mainFrame.framesInSubtree = [s.win.webContents.mainFrame]
  await tap(browser, s, current)
  assert.equal(down(s), 1)
})

test('a challenge hold starts only on her page: another holder or another document is refused', async () => {
  const { browser, s } = await live()
  s.control = 'agent'
  assert.throws(() => begin(browser, s), /browser_control_changed/)
  s.control = 'person'
  assert.throws(() => browser.beginChallenge('fixture', { challengeId: 'chl_fixture_0002', documentId: 'another-document', hosts: [] }), /verification_document_changed/)
  assert.equal(s.challenge, undefined)
  const started = await begin(browser, s)
  assert.equal(started.ok, true)
  assert.equal(started.w, 393)
})

test('where the tap landed inside the challenge widget is reported as evidence, and a miss is not silent', async () => {
  const { browser, s, socket } = await live()
  await begin(browser, s)
  socket.sent = []
  browser.challengeHit('fixture', s, 'https://challenges.cloudflare.com/turnstile/v0/widget')
  assert.equal(s.challenge.lastHit.inside, true)
  assert.equal(s.challenge.lastHit.frameHost, 'challenges.cloudflare.com')
  assert.equal(socket.sent.at(-1).type, 'challenge-hit')
  assert.equal(socket.sent.at(-1).inside, true)
  browser.challengeHit('fixture', s, 'https://jobs.example.test/view')
  assert.equal(s.challenge.lastHit.inside, false)
  assert.equal(socket.sent.at(-1).inside, false)
})

test('if something resizes the window natively, the frozen size is put back and the view stays valid', async () => {
  const { browser, s } = await live()
  const view = s.liveView
  await begin(browser, s)
  s.win.setContentSize(500, 500)
  assert.deepEqual(s.win.getContentSize(), [393, 740])
  assert.equal(s.liveView, view)
})

test('giving the control back releases the frozen geometry and restores the Mac’s own window size', async () => {
  const { browser, s, socket } = await live()
  await begin(browser, s)
  assert.equal(s.restore?.[0], 1280)
  socket.sent = []
  await browser.viewport('fixture', { width: 393, height: 900 }, { viewId: s.liveView.id, viewportId: 'vp-late', controlId: s.controlId })
  assert.deepEqual(s.win.getContentSize(), [393, 740])
  const returned = await browser.handBack('fixture', 'done', s.controlId, 'live')
  assert.equal(returned, true)
  await tick()
  assert.equal(s.challenge, undefined)
  assert.equal(s.control, 'agent')
  assert.deepEqual(s.win.getContentSize(), [1280, 900])
  assert.equal(socket.sent.some((m: any) => m.type === 'control' && m.holder === 'agent' && m.how === 'done'), true)
})

test('closing the lease while she still holds it releases the freeze without moving her page', async () => {
  const { browser, s } = await live()
  await begin(browser, s)
  const ended = await browser.endChallenge('fixture', { challengeId: 'chl_fixture_0001' })
  assert.equal(ended.ok, true)
  assert.equal(s.challenge, undefined)
  assert.deepEqual(s.win.getContentSize(), [393, 740])
  assert.equal(s.control, 'person')
  // A late end for another lease is refused.
  assert.equal((await browser.endChallenge('fixture', { challengeId: 'chl_other_lease' })).ok, false)
})
