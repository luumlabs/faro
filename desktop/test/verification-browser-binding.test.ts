import { test } from 'node:test'
import { browserStorageFixture } from './support/browser-storage-fixture.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { transformSync } from 'esbuild'
import { BrowserBridge } from '../../server/src/services/bridge.ts'
import { wireHandoffs } from '../../server/src/services/handoff.ts'
import { browserTools } from '../../server/src/tools/browser.ts'
import type { Tool } from '../../server/src/tools/types.ts'
import { assertExpectedDomain } from '../src/agent-profile.ts'
import * as liveFrame from '../src/live-frame.ts'
import { verificationProviderHost, verificationProviderHosts } from '../../shared/verification-providers.ts'

// Execute the production class with fake Electron windows/transports. No GUI, network or user profile.
const source = readFileSync(new URL('../src/agent-browser.ts', import.meta.url), 'utf8')
const classSource = source.slice(source.indexOf('export class AgentBrowser')).replace('export class AgentBrowser', 'class AgentBrowser') + '\nglobalThis.AgentBrowser = AgentBrowser'
const js = transformSync(classSource, { loader: 'ts', format: 'cjs' }).code
let wcId = 0
class Contents extends EventEmitter {
  id = ++wcId; destroyed = false; url = 'https://example.test/'
  setWindowOpenHandler() {}
  setAudioMuted() {}
  loadURL(url: string) { this.url = url; return Promise.resolve() }
  getTitle() { return 'Fixture' }
  getZoomFactor() { return 1 }
  getURL() { return this.url }
  isLoading() { return false }
  isDestroyed() { return this.destroyed }
  executeJavaScript() { return Promise.resolve() }
  close() { this.destroyed = true; this.emit('destroyed') }
}
class Window extends EventEmitter {
  webContents = new Contents(); visible = false; destroyed = false; focused = false
  contentView = { addChildView() {}, removeChildView() {} }
  isDestroyed() { return this.destroyed }
  isVisible() { return this.visible }
  isFocused() { return this.focused }
  getContentSize() { return [1280, 900] }
  getContentBounds() { return { x: 0, y: 0, width: 1280, height: 900 } }
  setContentSize() { this.emit('resize') }
  setTitle() {}
  show() { this.visible = true; this.emit('show') }
  showInactive() { this.show() }
  hide() { this.visible = false; this.emit('hide') }
  focus() { this.focused = true; this.emit('focus') }
  close() { const e = { prevented: false, preventDefault() { this.prevented = true } }; this.emit('close', e); if (!e.prevented) this.destroy() }
  destroy() { this.destroyed = true; this.webContents.close(); this.emit('closed') }
}
class Socket extends EventEmitter {
  static OPEN = 1
  readyState = 1; sent: any[] = []
  send(data: string) { this.sent.push(JSON.parse(data)) }
  async receive(message: unknown) { for (const listener of this.listeners('message')) await listener(JSON.stringify(message)) }
  close() { this.readyState = 3; this.emit('close') }
}
const storageFixture = browserStorageFixture()
const context: any = {
  ...storageFixture.globals,
  BrowserWindow: Window, WebSocket: Socket, Bucket: class {}, randomUUID,
  Map, Set, Date, Promise, JSON, String, Number, Math, URL, Error, Boolean, encodeURIComponent,
  setInterval: () => 0, clearInterval() {}, setTimeout: () => 0, clearTimeout() {},
  harden: () => storageFixture.session, LEGACY_PARTITION: 'synthetic', ...liveFrame, MAX_WINDOWS: 6, IDLE_MS: 1800000, ROOMY_IDLE_MS: 7200000,
  tx: (x: string) => x, collaborationPages: new Map(), privateProfiles: new Set(), NEEDS_PAGE: new Set(),
  verificationProviderHost, verificationProviderHosts, takeChallengeResponse: () => undefined, STAYS: '', hostOf: (raw: string) => new URL(raw).hostname, flushSoon() {}, DIALOGS: '',
}
runInNewContext(source.match(/^const REF_RE = .*$/m)![0] + '\nglobalThis.REF_RE = REF_RE', context)
runInNewContext(js, context)
async function fresh() {
  const socket = new Socket()
  const browser = new context.AgentBrowser('http://fixture.invalid', 'fixture', () => true, async () => socket)
  await browser.connect()
  const session = browser.session('fixture', 'synthetic')
  return { socket, browser, session }
}
const ends = (s: Socket) => s.sent.filter(x => x.type === 'control' && x.holder === 'agent')
const settledCallbacks = () => new Promise<void>(resolve => setImmediate(resolve))


test('closed window plus noReopen read never calls reopen', async () => {
  const { browser, session } = await fresh(); let opens = 0
  context.NEEDS_PAGE.add('snapshot'); context.NEEDS_PAGE.add('location')
  browser.reopen = async () => { opens++ }
  browser.closed.set('fixture', { url: 'https://example.test/', partition: 'synthetic' }); session.win.destroy(); browser.sessions.delete('fixture')
  for (const op of ['snapshot', 'location']) await assert.rejects(browser.dispatch(op, { sessionKey: 'fixture', noReopen: true }))
  assert.equal(opens, 0)
})
test('navigation between fallback page reading and takeover refuses before changing holder', async () => {
  const { browser, session } = await fresh(), expected = browser.where(session.win.webContents).documentId
  session.documentVersion = (session.documentVersion ?? 0) + 1
  await assert.rejects(browser.dispatch('takeover', { sessionKey: 'fixture', expectedDocumentId: expected }))
  assert.equal(session.control, 'agent')
})


test('long-lived page refs remain usable by the desktop target resolver', async () => {
  const { browser, session } = await fresh()
  const target = browser.target(session.win.webContents, 'e100000')
  assert.equal(target.ref, 'e100000')
})

async function uploadDesktop() {
  const f = await fresh(), wc = f.session.win.webContents as any, commands: any[] = []
  wc.mainFrame = {}; let result: any = { type: 'object', objectId: 'input' }
  wc.debugger = new EventEmitter()
  wc.debugger.sendCommand = async (op: string, args: any) => { commands.push({ op, args }); return { result } }
  Object.assign(context, { vaultHost: () => false, pageScript: () => 'synthetic-script', sealedCopy: () => true, statSync: () => ({ size: 1 }), UPLOAD_MAX_BYTES: 100, acquireBrowserDebugger: () => () => {}, assertExpectedDomain })
  f.browser.settle = async () => {}
  return { ...f, wc, commands, pick: (value: any) => { result = value } }
}

test('upload binds direct input to the approved document and site, and never presses an unjudged fallback', async () => {
  const f = await uploadDesktop(), args = { sessionKey: 'fixture', ref: 'e1', files: ['synthetic'], expectedDomain: 'example.test', expectedDocumentId: f.browser.where(f.wc).documentId, allowClick: false }
  await f.browser.dispatch('upload', args)
  assert.equal(f.commands.filter(c => c.op === 'DOM.setFileInputFiles').length, 1)
  f.wc.url = 'https://other.example/'
  await assert.rejects(f.browser.dispatch('upload', args))
  assert.equal(f.commands.filter(c => c.op === 'DOM.setFileInputFiles').length, 1)
  f.wc.url = 'https://example.test/'; f.session.documentVersion++
  await assert.rejects(f.browser.dispatch('upload', args))
  f.session.documentVersion--; f.pick({ type: 'string', value: 'none' })
  let chooser = 0
  f.browser.throughChooser = async () => { chooser++ }
  await assert.rejects(f.browser.dispatch('upload', args))
  assert.equal(chooser, 0)
  await f.browser.dispatch('upload', { ...args, allowClick: true })
  assert.equal(chooser, 1)
})

test('a real chooser keeps its approved binding through the click and before the file write', async () => {
  const f = await uploadDesktop(), expected = { documentId: f.browser.where(f.wc).documentId, domain: 'example.test' }
  const press = async () => { f.wc.debugger.emit('message', {}, 'Page.fileChooserOpened', { backendNodeId: 42, mode: 'selectSingle' }) }
  await f.browser.throughChooser(f.wc, ['synthetic'], press, expected)
  assert.equal(f.commands.filter(c => c.op === 'DOM.setFileInputFiles').length, 1)
  await assert.rejects(f.browser.throughChooser(f.wc, ['synthetic'], async () => { await press(); f.wc.url = 'https://other.example/' }, expected))
  assert.equal(f.commands.filter(c => c.op === 'DOM.setFileInputFiles').length, 1)
})

test('read-only viewport and text receipts keep their document across settling without a second action', async () => {
  for (const operation of ['scroll', 'wait']) for (const reload of [false, true]) {
    const { browser, session } = await fresh()
    const bump = () => { if (reload) session.documentVersion = (session.documentVersion ?? 0) + 1 }
    const before = browser.where(session.win.webContents)
    let measurements = 0
    Object.assign(context, { sleep: async () => { if (operation === 'scroll') bump() }, pageScript: (fn: unknown) => fn, scrollPage: 'scroll-fixture', textShown: 'text-fixture' })
    browser.frames = () => [{}]
    browser.cofre = () => []
    browser.pointCursor = async () => {}
    browser.settle = async () => { if (operation === 'wait') bump() }
    browser.exec = async (_frame: unknown, code: string) => {
      if (code === 'scroll-fixture') { measurements++; return {moved:true} }
      if (code === 'text-fixture') { measurements++; return true }
      return {x:20,y:20}
    }
    const after = await browser.dispatch(operation,{ sessionKey:'fixture', text:'Chapter two', direction:'down' })
    assert.equal(after.url,before.url)
    assert.equal(!!after.documentChanged,reload)
    assert.equal(after.documentId===before.documentId,!reload)
    assert.equal(measurements,1)
  }
})

test('a snapshot identifies its visible document and discards a reading interrupted by a same-URL reload', async () => {
  for (const during of ['stable', 'outline', 'dialogs']) {
    const { browser, session } = await fresh()
    const doc = browser.where(session.win.webContents)
    const bump = () => { session.documentVersion = (session.documentVersion ?? 0) + 1 }
    Object.assign(context, { looksEmpty: () => false, fitOutline: () => ({shown:[]}), OUTLINE_BUDGET: 100, DIALOGS_SAID: 'dialogs' })
    browser.settle = async () => {}
    browser.untouchable = () => false
    browser.frames = () => [{executeJavaScript:async () => { if (during === 'dialogs') bump(); return [] }}]
    let count = 0
    browser.readOutline = async () => {
      count++
      if (during === 'outline') bump()
      return {main:{...doc,text:'Synthetic manual',doc:1,scroll:{height:100,view:100,y:0}},lines:[]}
    }
    const read = browser.dispatch('snapshot',{sessionKey:'fixture',full:true})
    if (during === 'stable') assert.equal((await read).documentId, doc.documentId)
    else await assert.rejects(read,/documentChanged/)
    assert.equal(count,1)
  }
})
