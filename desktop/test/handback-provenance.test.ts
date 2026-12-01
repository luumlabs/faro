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
import { AgentOpened } from '../src/agent-profile.ts'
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
  tx: (x: string) => x, collaborationPages: new Map(), agentOpened: new AgentOpened(), ownLocalUrl: () => false, privateProfiles: new Set(), NEEDS_PAGE: new Set(),
  verificationProviderHost, verificationProviderHosts, takeChallengeResponse: () => undefined, STAYS: '', hostOf: (raw: string) => new URL(raw).hostname, setOwnLocal() {}, flushSoon() {}, DIALOGS: '',
}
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

test('takeover reports a fresh lease before the acknowledgement; an unchanged hold keeps it', async () => {
  const { socket, browser, session } = await fresh()
  await socket.receive({ id: 'call1', op: 'takeover', params: { sessionKey: 'fixture' } })
  assert.equal(socket.sent[0].holder, 'person')
  assert.equal(socket.sent[0].controlId, session.controlId)
  assert.equal(socket.sent[1].result.controlId, session.controlId)
  const id = session.controlId
  browser.takeControl('fixture', 'handoff')
  assert.equal(session.controlId, id)
  assert.equal(ends(socket).length, 0)
})

test('passive lifecycle does not manufacture Done or release the hold', async () => {
  const { socket, browser, session } = await fresh(); browser.takeControl('fixture', 'handoff')
  session.win.emit('blur'); browser.watch('fixture', false)
  session.lastUsed = 0; browser.reap()
  assert.equal(session.control, 'person'); assert.equal(session.win.isDestroyed(), false)
  socket.close()
  assert.equal(session.control, 'person'); assert.equal(ends(socket).length, 0)
})

test('a destroyed window is gone, never Done; a close request is not obeyed and ends nothing', async () => {
  const { socket, browser, session } = await fresh(); browser.takeControl('fixture', 'handoff')
  const id = session.controlId
  // Nothing of hers can close a window that is never on her screen; a close that comes anyway changes nothing.
  session.win.close()
  await settledCallbacks()
  assert.equal(session.win.isDestroyed(), false); assert.equal(session.control, 'person'); assert.equal(ends(socket).length, 0)
  session.win.destroy()
  await settledCallbacks()
  assert.equal(ends(socket).length, 1)
  assert.equal(ends(socket)[0].how, 'gone')
  assert.equal(ends(socket)[0].controlId, id)
  assert.equal(ends(socket)[0].source, 'destroyed')
})

test('Done is hers only from the live view in the conversation: no other source can say it', async () => {
  const { socket, browser, session } = await fresh(); browser.takeControl('fixture', 'handoff')
  const id = session.controlId
  // The window's old bar and its close button are gone with the visible window; their names give nothing back.
  for (const source of ['bar', 'window', 'release', 'destroyed', 'unknown']) assert.equal(await browser.handBack('fixture', 'done', id, source), false, source)
  assert.equal(session.control, 'person'); assert.equal(ends(socket).length, 0)
  assert.equal(await browser.handBack('fixture', 'done', id, 'live'), true)
  assert.equal(ends(socket)[0].how, 'done'); assert.equal(ends(socket)[0].source, 'live'); assert.equal(ends(socket)[0].controlId, id)
  // The next lease is not returned by the old one's identity.
  browser.takeControl('fixture', 'handoff')
  assert.notEqual(session.controlId, id)
  assert.equal(await browser.handBack('fixture', 'done', id, 'live'), false)
  assert.equal(session.control, 'person'); assert.equal(ends(socket).length, 1)
})

test('live return RPC without identity or with an old identity fails; current lease succeeds', async () => {
  const { socket, browser, session } = await fresh(); browser.takeControl('fixture', 'handoff')
  const id = session.controlId
  for (const controlId of [undefined, 'fixture-control-old']) {
    await socket.receive({ id: 'bad', op: 'handback', params: { sessionKey: 'fixture', controlId } })
    assert.equal(socket.sent.at(-1).result.ok, false)
    assert.equal(session.control, 'person')
  }
  assert.equal(await browser.handBack('fixture'), false, 'a default internal call is not evidence of a human action')
  assert.equal(ends(socket).length, 0)
  await socket.receive({ id: 'good', op: 'handback', params: { sessionKey: 'fixture', controlId: id } })
  assert.equal(socket.sent.at(-1).result.ok, true)
  assert.equal(ends(socket)[0].source, 'live'); assert.equal(ends(socket)[0].controlId, id)
  await socket.receive({ id: 'repeat', op: 'handback', params: { sessionKey: 'fixture', controlId: id } })
  assert.equal(socket.sent.at(-1).result.ok, false); assert.equal(ends(socket).length, 1)
})

test('release is not Done, and a stale release cannot stop a new generation', async () => {
  const { socket, browser, session } = await fresh(); browser.takeControl('fixture', 'handoff')
  const id = session.controlId
  await socket.receive({ id: 'release', op: 'release', params: { sessionKey: 'fixture', controlId: id } })
  assert.equal(ends(socket)[0].how, 'released')
  browser.takeControl('fixture', 'handoff')
  await socket.receive({ id: 'old-release', op: 'release', params: { sessionKey: 'fixture', controlId: id } })
  assert.equal(session.control, 'person'); assert.equal(ends(socket).length, 1)
})

test('private pass cleanup emits one terminal outcome after cleanup, with the original generation', async () => {
  for (const how of ['done', 'released']) {
    const { socket, browser, session } = await fresh(); browser.takeControl('fixture', 'handoff')
    const id = session.controlId
    let finish!: () => void
    browser.passes.set('synthetic', { active: true, conversationId: 'fixture', stop: () => new Promise<void>(r => { finish = r }), endWebSessions: async () => {} })
    const work = browser.handBack('fixture', how, id, how === 'done' ? 'live' : 'release')
    await settledCallbacks()
    assert.equal(session.win.isDestroyed(), true)
    assert.equal(ends(socket).length, 0, 'destroy during cleanup is not a competing gone event')
    finish(); await work
    assert.equal(ends(socket).length, 1); assert.equal(ends(socket)[0].how, how)
    assert.equal(ends(socket)[0].controlId, id)
  }
})

test('closing a private pass administratively defaults to released, not human Done', async () => {
  const { socket, browser, session } = await fresh(); browser.takeControl('fixture', 'handoff')
  browser.passes.set('synthetic', { active: true, conversationId: 'fixture', stop: async () => {}, endWebSessions: async () => {} })
  await browser.closePass('synthetic')
  assert.equal(ends(socket)[0].how, 'released'); assert.equal(ends(socket)[0].source, 'release')
})

for (const failure of ['stop', 'clear']) for (const activeTool of [true, false]) test(`private ${failure} cleanup failure ends exactly its acquisition without Done (${activeTool ? 'waiting tool' : 'idle hook'})`, async () => {
  const { socket, browser, session } = await fresh()
  const bridge = new BrowserBridge(), transport = new EventEmitter() as any, requests: unknown[] = [], resumed: unknown[] = []
  transport.readyState = 1; transport.close = () => {}; transport.send = (raw: string) => requests.push(JSON.parse(raw))
  bridge.attach(transport)
  const originalSend = socket.send.bind(socket)
  socket.send = (raw: string) => { originalSend(raw); transport.emit('message', raw) }
  // «Pregúntame antes»: there the agent hands her the browser for a step; in automatic it keeps the work (whole-mac.ts).
  const settings = new Map<string, unknown>([['autonomy', 'ask']])
  const app: any = {
    bridge, db: { setting: (key: string, fallback: unknown) => settings.get(key) ?? fallback, setSetting: (key: string, value: unknown) => settings.set(key, value), all: () => [] },
    notifications: { send() {}, markRead() {} }, conversations: { get: () => ({ incognito: false }) },
    runtime: { isRunning: () => false, resume: (...args: unknown[]) => resumed.push(args) },
  }
  wireHandoffs(app)
  browser.takeControl('fixture', 'handoff')
  const id = session.controlId, error = new Error(`synthetic ${failure} failure`)
  let failing = true
  browser.passes.set('synthetic', { active: true, conversationId: 'fixture', stop: async () => { if (failing && failure === 'stop') throw error }, endWebSessions: async () => { if (failing && failure === 'clear') throw error } })
  browser.passPages.set('synthetic', new Map([['fixture', { url: 'https://example.test/', partition: 'synthetic' }]]))
  context.privateProfiles.add('synthetic')
  const partitionFor = context.partitionFor
  context.partitionFor = () => 'synthetic'
  try {
    const handoff = browserTools.find(t => t.name === 'browser_handoff')! as Tool<{ reason: string }>
    const run = activeTool ? handoff.run({ reason: 'Synthetic handoff' }, { app, conversationId: 'fixture', agent: { id: 'agt_fixture', name: 'Fixture' }, action: { domain: 'example.test', details: {} }, signal: new AbortController().signal } as any) : undefined
    await assert.rejects(browser.handBack('fixture', 'done', id, 'live'), e => e === error)
    assert.equal(session.win.isDestroyed(), true); assert.equal(browser.sessions.has('fixture'), false)
    assert.equal(bridge.isHeld('fixture'), false)
    assert.equal(ends(socket).length, 1); assert.equal(ends(socket)[0].controlId, id)
    assert.equal(ends(socket)[0].how, 'gone'); assert.equal(ends(socket)[0].source, 'destroyed')
    if (run) {
      const result = await run
      assert.equal(result.endTurn, true)
      assert.doesNotMatch(result.content, /te devolvió el control|pulsó «Listo, sigue»/)
    } else assert.equal(await bridge.waitForHandback('fixture', 20, undefined, id), 'gone')
    assert.equal(resumed.length, 0); assert.equal(settings.has('browser.handoffSites'), false)
    assert.equal(requests.length, 0, 'failed cleanup cannot trigger a post-Done snapshot')
    assert.equal(context.privateProfiles.has('synthetic'), true)
    assert.equal(browser.passPages.has('synthetic'), true)
    assert.equal(browser.closed.has('fixture'), false, 'pages are not restored before cleanup succeeds')
    await assert.rejects(browser.handle('snapshot', { sessionKey: 'fixture', agentId: 'agt_fixture' }), /agentBrowser.passBusy/)
    // A repeated cleanup failure must preserve the error and lock without issuing a second terminal event.
    await assert.rejects(browser.closePass('synthetic'), e => e === error)
    assert.equal(context.privateProfiles.has('synthetic'), true); assert.equal(ends(socket).length, 1)
    failing = false
    await browser.closePass('synthetic')
    assert.equal(context.privateProfiles.has('synthetic'), false)
    assert.equal(browser.passPages.has('synthetic'), false)
    assert.equal(browser.closed.has('fixture'), true)
    assert.equal(ends(socket).length, 1, 'successful retry cannot manufacture Done for the ended acquisition')
    assert.equal(resumed.length, 0)
  } finally {
    context.partitionFor = partitionFor
    context.privateProfiles.delete('synthetic')
  }
})

test('offline Done replay retains its generation and source; taking again suppresses that replay', async () => {
  const { socket, browser, session } = await fresh(); browser.takeControl('fixture', 'handoff')
  const id = session.controlId; socket.close()
  await browser.handBack('fixture', 'done', id, 'live')
  const next = new Socket(); browser.ws = next; browser.resync()
  assert.equal(next.sent.at(-1).completed[0].controlId, id); assert.equal(next.sent.at(-1).completed[0].source, 'live')
  browser.takeControl('fixture', 'handoff'); next.close()
  await browser.handBack('fixture', 'done', session.controlId, 'live')
  browser.takeControl('fixture', 'handoff')
  const newer = new Socket(); browser.ws = newer; browser.resync()
  assert.equal(ends(newer).length, 0)
  assert.equal(newer.sent.at(-1).completed.length, 0)
  assert.equal(newer.sent.at(-1).sessions[0].controlId, session.controlId)
})


test('two Done requests waiting for native cancellation return exactly one acquisition', async () => {
  const { socket, browser, session } = await fresh(); browser.takeControl('fixture', 'handoff')
  const id = session.controlId
  let release!: (value: boolean) => void
  const pending = new Promise<boolean>(resolve => { release = resolve })
  browser.endPointer = () => pending
  const first = browser.handBack('fixture', 'done', id, 'live')
  const second = browser.handBack('fixture', 'done', id, 'live')
  assert.equal(ends(socket).length, 0); assert.equal(session.control, 'person')
  release(true)
  assert.deepEqual(await Promise.all([first, second]), [true, false])
  assert.equal(ends(socket).length, 1); assert.equal(ends(socket)[0].controlId, id)
})

test('Done pending native cancellation cannot return a replacement session', async () => {
  const { socket, browser, session } = await fresh(); browser.takeControl('fixture', 'handoff')
  const id = session.controlId
  let release!: (value: boolean) => void
  browser.endPointer = () => new Promise<boolean>(resolve => { release = resolve })
  const work = browser.handBack('fixture', 'done', id, 'live')
  browser.sessions.delete('fixture')
  const next = browser.session('fixture', 'synthetic'); browser.takeControl('fixture', 'handoff')
  const nextId = next.controlId; release(true)
  assert.equal(await work, false); assert.equal(next.control, 'person'); assert.equal(next.controlId, nextId)
  assert.equal(ends(socket).length, 0); assert.equal(session.control, 'person', 'the replaced session was not returned either')
})

test('Done pending native cancellation cannot return a new acquisition on the same session', async () => {
  const { socket, browser, session } = await fresh(); browser.takeControl('fixture', 'handoff')
  const id = session.controlId
  let release!: (value: boolean) => void
  browser.endPointer = () => new Promise<boolean>(resolve => { release = resolve })
  const work = browser.handBack('fixture', 'done', id, 'live')
  session.controlId = randomUUID(); const nextId = session.controlId
  release(true)
  assert.equal(await work, false); assert.equal(session.control, 'person'); assert.equal(session.controlId, nextId)
  assert.equal(ends(socket).length, 0)
})

test('failed native cancellation preserves the private hold and never starts destructive cleanup', async () => {
  const { socket, browser, session } = await fresh(); browser.takeControl('fixture', 'handoff')
  const id = session.controlId; let stops = 0
  browser.passes.set('synthetic', { active: true, conversationId: 'fixture', stop: async () => { stops++ }, endWebSessions: async () => {} })
  browser.endPointer = async () => false
  await assert.rejects(browser.handBack('fixture', 'done', id, 'live'), /agentBrowser.documentChanged/)
  assert.equal(stops, 0); assert.equal(session.win.isDestroyed(), false); assert.equal(session.control, 'person')
  assert.equal(ends(socket).length, 0); assert.equal(browser.sessions.get('fixture'), session)
})

test('private Done pending native cancellation cannot destroy a new acquisition', async () => {
  const { socket, browser, session } = await fresh(); browser.takeControl('fixture', 'handoff')
  const id = session.controlId; let stops = 0, release!: (value: boolean) => void
  browser.passes.set('synthetic', { active: true, conversationId: 'fixture', stop: async () => { stops++ }, endWebSessions: async () => {} })
  browser.endPointer = () => new Promise<boolean>(resolve => { release = resolve })
  const work = browser.handBack('fixture', 'done', id, 'live')
  await settledCallbacks(); session.controlId = randomUUID(); const nextId = session.controlId
  release(true)
  await assert.rejects(work, /agentBrowser.documentChanged/)
  assert.equal(stops, 0); assert.equal(session.win.isDestroyed(), false); assert.equal(session.control, 'person')
  assert.equal(session.controlId, nextId); assert.equal(ends(socket).length, 0)
})

