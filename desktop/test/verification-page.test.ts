import { test } from 'node:test'
import { browserStorageFixture } from './support/browser-storage-fixture.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { transformSync } from 'esbuild'
import { AgentOpened } from '../src/agent-profile.ts'
import * as liveFrame from '../src/live-frame.ts'
import { FIND_BLOCK, readingChanges } from '../src/agent-page.ts'
import { challengeMark, knownChallengeMark, verificationProviderHost, verificationProviderHosts } from '../../shared/verification-providers.ts'
import { vaultHost } from '../../shared/vault-hosts.ts'

/*
 * A human-verification page is hers alone (docs/navegador-verificacion.md §1 and §2), inside the real AgentBrowser
 * class with Electron stand-ins:
 *  - a document whose own response says `cf-mitigated: challenge` is marked when it commits, in any language, and the
 *    mark goes with the next committed page;
 *  - nothing of Faro's runs in it or in a provider's frame: no replaced dialogs, no outline (`data-faro-ref`), no
 *    observer, no cursor, no focus probe; it is described from the outside only;
 *  - the agent's page operations are refused there;
 *  - what the server's wait and verdict need is observed without touching the page (`challenge_state`), and a passed
 *    verification can return the window by itself only for the lease it holds (`verified`).
 */

const source = readFileSync(new URL('../src/agent-browser.ts', import.meta.url), 'utf8')
const classSource = source.slice(source.indexOf('export class AgentBrowser')).replace('export class AgentBrowser', 'class AgentBrowser') + '\nglobalThis.AgentBrowser = AgentBrowser'
const js = transformSync(classSource, { loader: 'ts', format: 'cjs' }).code
// The note between a main-frame response and the commit of its navigation, exactly as the module keeps it.
const notes = transformSync(source.slice(source.indexOf('const challengeResponses ='), source.indexOf('/** The client hints this Chromium sends by itself')), { loader: 'ts', format: 'cjs' }).code

type Frame = { url: string; parent: Frame | null; top: Frame; processId: number; frameToken: string; scripts: string[]; framesInSubtree?: Frame[]; executeJavaScript(code: string): Promise<any>; isDestroyed(): boolean }
function frame(url: string, parent: Frame | null = null, answer: (code: string) => any = () => undefined): Frame {
  const f: any = { url, parent, processId: parent ? 2 : 1, frameToken: `token:${url}`, scripts: [], isDestroyed: () => false }
  f.top = parent ? parent.top : f
  f.executeJavaScript = (code: string) => { f.scripts.push(code); return Promise.resolve(answer(code)) }
  return f
}

let wcId = 0
class Contents extends EventEmitter {
  id = ++wcId; destroyed = false; title = 'Fixture'; inputs: any[] = []
  mainFrame: Frame = frame('https://example.test/')
  constructor() { super(); this.mainFrame.framesInSubtree = [this.mainFrame] }
  setWindowOpenHandler() {}
  setAudioMuted() {}
  loads: string[] = []
  loadURL(url: string) { this.loads.push(url); this.emit('dom-ready'); return Promise.resolve() }
  getTitle() { return this.title }
  getZoomFactor() { return 1 }
  getURL() { return this.mainFrame.url }
  isDestroyed() { return this.destroyed }
  isLoading() { return false }
  isWaitingForResponse() { return false }
  sendInputEvent(e: any) { this.inputs.push(e) }
  capturePage() { return Promise.resolve({ isEmpty: () => false, getSize: () => ({ width: 1280, height: 900 }), resize() { return this }, toJPEG: () => Buffer.from('fixture'), toBitmap: () => Buffer.from([0, 0, 0, 255, 255, 255, 255, 255]) }) }
  executeJavaScript() { return Promise.resolve() }
  close() { this.destroyed = true; this.emit('destroyed') }
  /** Chromium's DOM as the debugger answers it (nothing runs in the page): a document tree and the boxes of its nodes. */
  dom: { tree: any; boxes: Map<number, { width: number; height: number }>; fail?: boolean; asked: string[] } = { tree: documentOf([]), boxes: new Map(), asked: [] }
  debugger = {
    isAttached: () => true, attach() {}, detach() {}, on() {}, removeListener() {},
    sendCommand: async (method: string, params: any) => {
      this.dom.asked.push(method)
      if (this.dom.fail) throw new Error('debugger detached')
      if (method === 'DOM.getDocument') return { root: this.dom.tree }
      if (method === 'DOM.getBoxModel') {
        const box = this.dom.boxes.get(params.backendNodeId)
        if (!box) throw new Error('no box')
        return { model: box }
      }
      throw new Error(`unexpected ${method}`)
    },
  }
}
/** A document of Chromium's DOM with `body` inside it (nodes are { nodeName, attributes?, children?, contentDocument? }). */
function documentOf(body: any[]): any { return { backendNodeId: 1, nodeName: '#document', children: [{ nodeName: 'HTML', children: [{ nodeName: 'BODY', children: body }] }] } }
let backend = 100
const field = (type: string) => ({ backendNodeId: ++backend, nodeName: 'INPUT', attributes: ['type', type, 'name', 'x'] })
class Window extends EventEmitter {
  webContents = new Contents(); visible = false; destroyed = false
  contentView = { addChildView() {}, removeChildView() {} }
  isDestroyed() { return this.destroyed }
  isVisible() { return this.visible }
  isFocused() { return false }
  getContentSize() { return [1280, 900] }
  getContentBounds() { return { x: 0, y: 0, width: 1280, height: 900 } }
  setContentSize() { this.emit('resize') }
  setTitle() {}
  show() { this.visible = true }
  showInactive() { this.visible = true }
  hide() { this.visible = false }
  focus() {}
  destroy() { this.destroyed = true; this.webContents.close(); this.emit('closed') }
}
class Socket extends EventEmitter {
  static OPEN = 1
  readyState = 1; sent: any[] = []
  send(data: string) { this.sent.push(JSON.parse(data)) }
  close() { this.readyState = 3; this.emit('close') }
}

const cookies: { name: string; expirationDate?: number }[] = []
/** The notes of what incognito chats left in a profile (incognito-traces.ts has its own tests): here only what the browser asks of them. */
const storageFixture = browserStorageFixture(partition => context.harden(partition))
const traced = { forgot: [] as string[][] }
const forget = storageFixture.tracing.forget.bind(storageFixture.tracing)
storageFixture.tracing.forget = (keep, current) => { traced.forgot.push([...keep]); return forget(keep, current) }
const context: any = {
  ...storageFixture.globals,
  BrowserWindow: Window, WebSocket: Socket, Bucket: class {}, randomUUID, Buffer,
  Map, Set, Date, Promise, JSON, String, Number, Math, URL, Error, Boolean, encodeURIComponent,
  setInterval: () => 0, clearInterval() {}, setTimeout, clearTimeout,
  harden: () => ({ ...storageFixture.session, cookies: { ...storageFixture.session.cookies, get: async (filter: any) => cookies.filter((c) => !filter.name || c.name === filter.name) } }),
  LEGACY_PARTITION: 'synthetic', ...liveFrame,
  MAX_WINDOWS: 6, IDLE_MS: 1800000, ROOMY_IDLE_MS: 7200000, OUTLINE_BUDGET: 10_000,
  tx: (key: string, vars?: Record<string, string>) => (vars?.host ? `${key}:${vars.host}` : key),
  collaborationPages: new Map(), agentOpened: new AgentOpened(), ownLocalUrl: () => false, privateProfiles: new Set(), NEEDS_PAGE: new Set(),
  hostOf: (raw: string) => { try { return new URL(raw).hostname } catch { return '' } }, flushSoon() {},
  sleep: (ms = 0) => new Promise((r) => setTimeout(r, Math.min(ms, 1))), netBusy: () => false,
  verificationProviderHost, verificationProviderHosts, vaultHost,
  // The page scripts are named, never run: a test only needs to know which one was sent where.
  DIALOGS: 'SCRIPT:dialogs', STAYS: 'SCRIPT:stays', DIALOGS_SAID: 'SCRIPT:dialogs-said', EDIT_RECTS: 'SCRIPT:edit-rects',
  focusProbe: () => 'SCRIPT:focus', pageScript: (fn: any) => `SCRIPT:${fn}`, outline: 'outline', quietProbe: 'quiet', connectionProbe: 'connection', clickProbe: 'click', textShown: 'text-shown', findText: 'find',
  paintBrowserCursor: function paintBrowserCursor() {}, acquireBrowserDebugger: () => () => undefined,
  fitOutline: (lines: any[]) => ({ shown: lines, up: 0, down: 0 }), looksEmpty: () => false, readingChanges, FIND_BLOCK,
}
runInNewContext(`${notes}\nglobalThis.challengeResponses = challengeResponses; globalThis.takeChallengeResponse = takeChallengeResponse`, context)
runInNewContext(js, context)

const answers = (code: string) => code === 'SCRIPT:outline' ? { url: 'https://shop.example.test/login', title: 'Entrar', doc: 'doc-1', text: 'Entrar', lines: [{ ref: 'e1', depth: 0, line: 'button "Entrar"', dist: 0, dir: '' }], n: 1, scroll: { y: 0, height: 900, view: 900 } }
  : code === 'SCRIPT:quiet' ? { still: 1000, ready: 'complete' } : code === 'SCRIPT:dialogs-said' ? [] : undefined

async function fresh(url = 'https://example.test/') {
  const socket = new Socket()
  const browser = new context.AgentBrowser('http://fixture.invalid', 'fixture', () => true, async () => socket)
  await browser.connect()
  const s = browser.session('fixture', 'synthetic'), wc: Contents = s.win.webContents
  wc.mainFrame = frame(url, null, answers); wc.mainFrame.framesInSubtree = [wc.mainFrame]
  const child = (src: string, parent: Frame = wc.mainFrame) => { const f = frame(src, parent, answers); wc.mainFrame.framesInSubtree!.push(f); return f }
  /** A main-frame response and the commit of its navigation, as Chromium orders them. */
  const navigate = (to: string, headers: Record<string, string[]> = {}) => {
    const mark = challengeMark(headers)
    context.challengeResponses.delete(wc.id)
    if (mark) context.challengeResponses.set(wc.id, { url: to, mark })
    wc.mainFrame = frame(to, null, answers); wc.mainFrame.framesInSubtree = [wc.mainFrame]
    wc.emit('did-navigate', {}, to)
    wc.emit('dom-ready')
  }
  const scripts = () => (wc.mainFrame.framesInSubtree ?? []).flatMap((f) => f.scripts)
  return { socket, browser, s, wc, child, navigate, scripts }
}
const settled = () => new Promise<void>((resolve) => setImmediate(resolve))
/** Results come from the class's own realm: compared by value. */
const plain = (x: unknown) => JSON.parse(JSON.stringify(x))

test('the providers and the response mark are recognised by host and header only', () => {
  for (const url of ['https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/x', 'https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html', 'https://www.google.com/recaptcha/api2/anchor?k=x', 'https://www.recaptcha.net/recaptcha/api2/bframe', 'https://client-api.arkoselabs.com/fc/x', 'https://geo.captcha-delivery.com/captcha/']) assert.ok(verificationProviderHost(url), url)
  for (const url of ['https://example.test/', 'https://www.google.com/search?q=recaptcha', 'https://challenges.cloudflare.com.attacker.test/', 'https://notchallenges.cloudflare.com.test/', 'about:blank', '', undefined, 'not a url']) assert.equal(verificationProviderHost(url as any), undefined, String(url))
  assert.deepEqual(verificationProviderHosts(['https://shop.test/', 'https://challenges.cloudflare.com/a', 'https://challenges.cloudflare.com/b', undefined]), ['challenges.cloudflare.com'])
  for (const headers of [{ 'cf-mitigated': ['challenge'] }, { 'CF-Mitigated': ['Challenge'] }, { 'cf-mitigated': 'challenge' }, { 'cf-mitigated': ['other, challenge'] }]) assert.equal(challengeMark(headers as any), 'cloudflare')
  for (const headers of [undefined, {}, { 'cf-mitigated': ['block'] }, { 'cf-mitigated': [] }, { 'x-cf-mitigated': ['challenge'] }, { server: ['cloudflare'] }, { 'cf-mitigated': ['challenged'] }]) assert.equal(challengeMark(headers as any), undefined)
  assert.equal(knownChallengeMark('cloudflare'), 'cloudflare')
  for (const raw of ['Cloudflare', 'other', true, undefined, { mark: 'cloudflare' }]) assert.equal(knownChallengeMark(raw), undefined)
})

test('the profile notes a main-frame response that says it is a challenge, and only until its navigation commits', () => {
  const harden = source.slice(source.indexOf('function harden('), source.indexOf('const REF_RE'))
  assert.match(harden, /onHeadersReceived\(\{ urls: \['<all_urls>'\] \}, \(details, cb\) => \{\s*if \(details\.resourceType === 'mainFrame' && details\.webContentsId !== undefined\) \{\s*const mark = challengeMark\(details\.responseHeaders\)/)
  assert.match(harden, /challengeResponses\.delete\(details\.webContentsId\)\s*if \(mark\) challengeResponses\.set\(details\.webContentsId, \{ url: details\.url, mark \}\)/)
  // The response is never changed: the header is read, the callback passes everything through.
  assert.match(harden, /cb\(\{\}\)\s*\}\)\s*s\.webRequest\.onCompleted/)
  const { challengeResponses, takeChallengeResponse } = context
  challengeResponses.set(901, { url: 'https://jobs.example.test/view', mark: 'cloudflare' })
  assert.equal(takeChallengeResponse(901, 'https://jobs.example.test/other'), undefined, 'a note for another address is not this document’s')
  assert.equal(challengeResponses.has(901), false, 'and it is spent either way')
  challengeResponses.set(901, { url: 'https://jobs.example.test/view', mark: 'cloudflare' })
  assert.equal(takeChallengeResponse(901, 'https://jobs.example.test/view#top'), 'cloudflare')
  assert.equal(takeChallengeResponse(901, 'https://jobs.example.test/view'), undefined, 'read once')
})

test('a document marked by its own response is a verification page until the next page commits, in any language', async () => {
  const { browser, s, wc, navigate } = await fresh()
  wc.title = 'Un instant…'
  navigate('https://jobs.example.test/view', { 'cf-mitigated': ['challenge'] })
  assert.equal(s.verificationPage, 'cloudflare')
  assert.deepEqual(plain(await browser.dispatch('location', { sessionKey: 'fixture' })), { url: 'https://jobs.example.test/view', title: 'Un instant…', documentId: browser.where(wc).documentId, challenge: 'cloudflare' })
  // The same address answered again without the mark (the challenge is passed): an ordinary page.
  navigate('https://jobs.example.test/view')
  assert.equal(s.verificationPage, undefined)
  assert.equal((await browser.dispatch('location', { sessionKey: 'fixture' })).challenge, undefined)
})

test('nothing of Faro’s runs in a verification page: it is read from the outside only', async () => {
  const { browser, s, wc, navigate, child, scripts } = await fresh()
  navigate('https://jobs.example.test/view', { 'cf-mitigated': ['challenge'] })
  const widget = child('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/fixture')
  wc.emit('did-frame-finish-load')
  s.shot = { w: 1280, h: 900 }; s.cursor = { x: 0.5, y: 0.5, pressed: false, sequence: 1, documentId: 'old' }
  const read = await browser.dispatch('snapshot', { sessionKey: 'fixture', full: true })
  assert.deepEqual(plain(read), { url: 'https://jobs.example.test/view', title: 'Fixture', documentId: browser.where(wc).documentId, challenge: 'cloudflare', text: '', elements: '', frameHosts: ['challenges.cloudflare.com'] })
  assert.equal((await browser.dispatch('snapshot', { sessionKey: 'fixture', screenshot: true })).screenshot.mime, 'image/jpeg', 'a picture is not a script')
  assert.deepEqual(plain(await browser.dispatch('text', { sessionKey: 'fixture' })), { url: 'https://jobs.example.test/view', text: '', password: false })
  assert.equal((await browser.dispatch('wait', { sessionKey: 'fixture', seconds: 1 })).met, true, 'waiting for the page asks it nothing')
  await browser.pointCursor(s, wc.mainFrame, 10, 10, true)
  await browser.probe('fixture', s)
  assert.equal(s.cursor, undefined)
  assert.equal(s.outline, undefined)
  for (const [op, params] of [['describe', { ref: 'e1' }], ['focused', {}], ['click', { ref: 'e1' }], ['clickAt', { x: 10, y: 10 }], ['describeAt', { x: 10, y: 10 }], ['hover', { ref: 'e1' }], ['type', { ref: 'e1', text: 'x' }], ['select', { ref: 'e1', option: 'x' }], ['key', { key: 'Space' }], ['scroll', { direction: 'down' }], ['fill', { ref: 'e1', value: 'x' }], ['upload', { ref: 'e1' }], ['find', { text: 'x' }]] as const) {
    await assert.rejects(browser.dispatch(op, { sessionKey: 'fixture', ...params }), /agentBrowser\.verificationPage/, op)
  }
  await settled()
  assert.deepEqual(scripts(), [], 'no script was sent to the document or to the widget')
  assert.deepEqual(widget.scripts, [])
  assert.deepEqual(wc.inputs, [], 'and no input')
})

// Any site can send `cf-mitigated: challenge`: the mark keeps Faro's scripts out of the page, and it must not also keep
// a password field out of sight of the check that refuses to hand over a lookalike sign-in page (tools/browser.ts).
test('a page marked as a challenge still says whether it shows a password field, read from Chromium\'s DOM and never by a script', async () => {
  const { browser, wc, child, navigate, scripts } = await fresh()
  navigate('https://paypa1-secure.example/login', { 'cf-mitigated': ['challenge'] })
  const ask = async () => plain(await browser.dispatch('text', { sessionKey: 'fixture' }))
  // A real challenge: its own widget (a provider's frame, in another process) and nothing to type a password in.
  child('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/fixture')
  assert.deepEqual(await ask(), { url: 'https://paypa1-secure.example/login', text: '', password: false })
  // A fake sign-in served with the header.
  const pw = field('PassWord')
  wc.dom.tree = documentOf([field('text'), pw])
  wc.dom.boxes.set(pw.backendNodeId, { width: 240, height: 32 })
  assert.deepEqual(await ask(), { url: 'https://paypa1-secure.example/login', text: '', password: true })
  // A field with no box (hidden) is not a page asking for a password; one in a frame of the same process is.
  wc.dom.boxes.clear()
  assert.equal((await ask()).password, false)
  const inner = field('password')
  wc.dom.boxes.set(inner.backendNodeId, { width: 200, height: 30 })
  wc.dom.tree = documentOf([{ nodeName: 'IFRAME', contentDocument: documentOf([inner]) }])
  child('about:blank')
  assert.equal((await ask()).password, true)
  assert.deepEqual(scripts(), [], 'nothing of Faro ran in the page to find out')
  assert.ok(wc.dom.asked.every((m: string) => m.startsWith('DOM.')))
})

test('a page marked as a challenge whose DOM cannot be read, or has a frame that cannot be seen, counts as one that may ask for a password', async () => {
  const { browser, wc, child, navigate } = await fresh()
  navigate('https://paypa1-secure.example/login', { 'cf-mitigated': ['challenge'] })
  const ask = async () => (await browser.dispatch('text', { sessionKey: 'fixture' })).password
  assert.equal(await ask(), false)
  // A frame of the page in another process that is not a verification provider's: its fields cannot be seen from here.
  child('https://login.attacker.example/form')
  assert.equal(await ask(), true)
  wc.mainFrame.framesInSubtree!.pop()
  assert.equal(await ask(), false)
  wc.dom.fail = true
  assert.equal(await ask(), true)
})

test('the windows of an incognito chat are traced from the first one, and the chats that ended close and are cleared, never the ones still there', async () => {
  const { browser, s, wc } = await fresh()
  const other = browser.session('other', 'synthetic')
  assert.equal(context.tracedPages.has(wc.id), false, 'an ordinary chat is not traced')
  await browser.traceIncognito('incognito', 'synthetic')
  const mine = browser.session('incognito', 'synthetic')
  assert.equal(context.tracedPages.get(mine.win.webContents.id), 'incognito', 'every address its window asks for is noted under the chat')
  await browser.traceIncognito('kept', 'synthetic')
  const kept = browser.session('kept', 'synthetic')
  assert.deepEqual(plain(await browser.dispatch('forgetIncognito', { keep: ['kept', 42] })), { ok: true, cleared: 1, storagePreserved: false, privateSynced: ['kept'] })
  assert.deepEqual(traced.forgot, [['kept']], 'the server\'s list of chats still there is what is kept')
  assert.equal(mine.win.isDestroyed(), true)
  assert.equal(browser.sessions.has('incognito'), false)
  assert.equal(browser.traced.has('incognito'), false)
  assert.equal(kept.win.isDestroyed(), false)
  assert.equal(browser.traced.has('kept'), true)
  assert.equal(s.win.isDestroyed() || other.win.isDestroyed(), false, 'ordinary chats keep their windows')
})

test('on an ordinary page a provider’s frame is named from the outside and never entered', async () => {
  const { browser, wc, child, navigate } = await fresh()
  navigate('https://shop.example.test/login')
  const widget = child('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/fixture')
  const inner = child('about:blank', widget)
  const own = child('https://shop.example.test/embed')
  wc.emit('did-frame-finish-load')
  const read = await browser.dispatch('snapshot', { sessionKey: 'fixture', full: true })
  assert.equal(read.challenge, undefined)
  assert.match(read.elements, /button "Entrar"/)
  assert.equal(read.elements.split('\n').filter((l: string) => l.includes('agentBrowser.verificationFrame:challenges.cloudflare.com')).length, 1, 'named once, by host')
  await browser.dispatch('text', { sessionKey: 'fixture' })
  await browser.dispatch('find', { sessionKey: 'fixture', text: 'Entrar' })
  await assert.rejects(browser.exec(widget, 'SCRIPT:any'), /agentBrowser\.verificationPage/)
  await assert.rejects(browser.exec(inner, 'SCRIPT:any'), /agentBrowser\.verificationPage/, 'nor a frame inside it')
  await settled()
  assert.deepEqual(widget.scripts, [])
  assert.deepEqual(inner.scripts, [])
  // The page's own document and frames are read as always.
  assert.ok(wc.mainFrame.scripts.includes('SCRIPT:dialogs') && wc.mainFrame.scripts.includes('SCRIPT:outline'))
  assert.ok(own.scripts.includes('SCRIPT:dialogs') && own.scripts.includes('SCRIPT:outline'))  // A document opened on a provider's own site (Cloudflare's diagnostics page) is a page, not a widget: it is read,
  // and the widget inside it is still not entered.
  navigate('https://debug.challenges.cloudflare.com/')
  const inside = child('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/fixture')
  const diagnostics = await browser.dispatch('snapshot', { sessionKey: 'fixture', full: true })
  assert.match(diagnostics.elements, /button "Entrar"/)
  assert.match(diagnostics.elements, /agentBrowser\.verificationFrame:challenges\.cloudflare\.com/)
  assert.deepEqual(inside.scripts, [])
})

test('what the wait and the verdict need is observed without touching the page', async () => {
  const { browser, s, wc, navigate, child, scripts } = await fresh()
  navigate('https://jobs.example.test/view', { 'cf-mitigated': ['challenge'] })
  child('https://challenges.cloudflare.com/turnstile/fixture')
  cookies.length = 0
  const before = await browser.dispatch('challenge_state', { sessionKey: 'fixture' })
  assert.deepEqual(plain(before), { url: 'https://jobs.example.test/view', title: 'Fixture', documentId: browser.where(wc).documentId, challenge: 'cloudflare', loading: false, holder: 'agent', frameHosts: ['challenges.cloudflare.com'], navigations: 1, cookies: [] })
  browser.takeControl('fixture', 'handoff', { remote: true })
  browser.beginChallenge('fixture', { challengeId: 'chl_fixture_0001', documentId: browser.where(wc).documentId, hosts: ['challenges.cloudflare.com'] })
  assert.equal((await browser.dispatch('challenge_state', { sessionKey: 'fixture' })).navigated, false)
  // She passes it: the site sets its clearance and the same address commits again, unmarked.
  cookies.push({ name: 'cf_clearance', expirationDate: 4_102_444_800 }, { name: 'session', expirationDate: 4_102_444_800 })
  navigate('https://jobs.example.test/view')
  const after = await browser.dispatch('challenge_state', { sessionKey: 'fixture' })
  assert.equal(after.challenge, undefined)
  assert.equal(after.navigated, true)
  assert.equal(after.holder, 'person')
  assert.equal(after.challengeId, 'chl_fixture_0001')
  assert.deepEqual(plain(after.cookies), [{ name: 'cf_clearance', expires: 4_102_444_800 }], 'presence and expiry of the clearance only: no value, no other cookie')
  assert.deepEqual(plain(after.frameHosts), [])
  await settled()
  assert.deepEqual(scripts().filter((x) => x !== 'SCRIPT:dialogs' && x !== 'SCRIPT:stays'), [], 'asked while she holds it, nothing is run for it beyond what every ordinary page gets')
})

test('a passed verification returns the window by itself only for the lease it holds, never as her «Listo, sigue»', async () => {
  const { browser, s, wc, navigate, socket } = await fresh()
  navigate('https://jobs.example.test/view', { 'cf-mitigated': ['challenge'] })
  browser.takeControl('fixture', 'handoff', { remote: true })
  const controlId = s.controlId
  const ends = () => socket.sent.filter((m) => m.type === 'control' && m.holder === 'agent')
  // No lease, another lease, another acquisition, or a page that still says it is a challenge: she keeps it.
  assert.equal((await browser.dispatch('handback', { sessionKey: 'fixture', controlId, verified: 'chl_fixture_0001' })).ok, false)
  browser.beginChallenge('fixture', { challengeId: 'chl_fixture_0001', documentId: browser.where(wc).documentId, hosts: [] })
  for (const params of [{ controlId, verified: 'chl_other_000001' }, { controlId: 'other-control', verified: 'chl_fixture_0001' }, { controlId, verified: true }, { controlId, verified: 'chl_fixture_0001' }]) {
    assert.equal((await browser.dispatch('handback', { sessionKey: 'fixture', ...params })).ok, false)
    assert.equal(s.control, 'person')
  }
  assert.equal(await browser.handBack('fixture', 'verified', controlId, 'live'), false, 'a live view cannot claim a verdict')
  assert.equal(await browser.handBack('fixture', 'done', controlId, 'verdict'), false, 'and a verdict cannot claim her press')
  assert.equal(ends().length, 0)
  navigate('https://jobs.example.test/view')
  const returned = await browser.dispatch('handback', { sessionKey: 'fixture', controlId, verified: 'chl_fixture_0001' })
  assert.equal(returned.ok, true)
  assert.equal(s.control, 'agent')
  assert.equal(s.challenge, undefined)
  assert.deepEqual(ends().map((m) => [m.how, m.source, m.controlId]), [['verified', 'verdict', controlId]])
})

test('her one retry asks the same address again and nothing else: no click, no key, never another document', async () => {
  const { browser, s, wc, navigate, scripts } = await fresh()
  navigate('https://jobs.example.test/view', { 'cf-mitigated': ['challenge'] })
  const documentId = browser.where(wc).documentId
  await assert.rejects(browser.dispatch('reload', { sessionKey: 'fixture', expectedDocumentId: 'another-document' }), /agentBrowser\.documentChanged/)
  assert.deepEqual(wc.loads, [])
  const again = await browser.dispatch('reload', { sessionKey: 'fixture', expectedDocumentId: documentId })
  assert.deepEqual(wc.loads, ['https://jobs.example.test/view'])
  assert.equal(again.url, 'https://jobs.example.test/view')
  assert.deepEqual(wc.inputs, [])
  assert.deepEqual(scripts(), [])
  // While she holds the window it is hers: the agent's reload is refused like any of its operations.
  browser.takeControl('fixture', 'handoff', { remote: true })
  await assert.rejects(browser.dispatch('reload', { sessionKey: 'fixture', expectedDocumentId: browser.where(wc).documentId }))
  assert.equal(s.control, 'person')
  assert.deepEqual(wc.loads, ['https://jobs.example.test/view'])
})
