import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { insertNativeChildText, nativeChildKeyEvents, nativeChildMouseEvent, sendNativeChildInput, sendNativeChildKey } from '../src/browser-native-input.ts'
import * as input from '../src/remote-input.ts'
import { FrameBook } from '../src/live-frame.ts'
import { liveViewToken } from '../../shared/live-view.ts'
import { verificationProviderHost, verificationProviderHosts } from '../../shared/verification-providers.ts'
const require = createRequire(import.meta.url), esbuild = require('esbuild')
const source = readFileSync(new URL('../src/agent-browser.ts', import.meta.url), 'utf8')
const js = esbuild.transformSync(source.slice(source.indexOf('export class AgentBrowser')).replace('export class AgentBrowser', 'class AgentBrowser') + '\nglobalThis.AgentBrowser=AgentBrowser', { loader: 'ts', format: 'cjs' }).code

function fixture(oopif = true) {
  const calls: any[] = [], notices: any[] = [], rootEvents: any[] = []
  let releases = 0, selections = 0, current = true, cancelled = 0, cancelFails = false, sendFails = false
  let pause: (() => Promise<void>) | undefined
  let focusCheck: (() => Promise<boolean>) | undefined
  const root: any = { processId: 1 }, child: any = { processId: oopif ? 2 : 1 }
  root.framesInSubtree = [root, child]
  const bounds = { x: 100, y: 200, width: 400, height: 320 }
  const wc: any = { mainFrame: root, isDestroyed: () => false, sendInputEvent: (e: any) => rootEvents.push(e), insertText: async () => {}, debugger: { sendCommand: (method: string, params: any, sessionId: string) => { calls.push({ method, params, sessionId }); return sendFails ? Promise.reject(new Error('fixture_delivery_unknown')) : Promise.resolve({}) } } }
  const win: any = { webContents: wc, isDestroyed: () => false, getContentBounds: () => ({ ...bounds }), getContentSize: () => [bounds.width, bounds.height] }
  const target: any = { frame: child, documentId: 'child-document', contextId: 2, backendNodeId: 31, sessionId: 'child-session', framePoint: { x: 35, y: 35 }, sessionPoint: { x: 35, y: 35 } }
  const focusTarget: any = { frame: child, documentId: 'child-document', contextId: 2, objectId: 'native-focused-node', sessionId: 'child-session' }
  wc.focusedFrame = child
  const context: any = { ...input, liveViewToken, verificationProviderHost, verificationProviderHosts, Map, Set, Date, Promise, Error, JSON, Math, Number, String, URL, Boolean,
    harden() {}, LEGACY_PARTITION: 'fixture', setInterval: () => 0, clearInterval() {}, setTimeout, clearTimeout,
    // Named, never run here: the fixture's page answers where a point of a picture is now.
    pageScript: () => 'page-script', tapPoint: null, wheelTrack: null,
    sleep: async () => {}, sendNativeChildInput, insertNativeChildText, nativeChildKeyEvents, sendNativeChildKey,
    acquireBrowserDebugger: () => { let released = false; return () => { if (!released) { released = true; releases++ } } },
    pointerTarget: async () => { selections++; if (pause) await pause(); return { ...target, framePoint: { ...target.framePoint }, sessionPoint: { ...target.sessionPoint } } },
    isNativePointerTargetCurrent: () => current,
    nativeFocusedTarget: async () => ({ ...focusTarget }),
    isNativeFocusedTargetCurrent: (_wc: any, selected: any, requireFocus = true) => current && selected.documentId === focusTarget.documentId && (!requireFocus || wc.focusedFrame === selected.frame),
    checkNativeFocusedTarget: async () => focusCheck ? focusCheck() : true,
    releaseNativeFocusedTarget() {},
    RemotePointer: { prepare: async (_wc: any, _point: any, selected: any, terminal: any) => {
      assert.equal(selected.frame, child)
      return { clickCommands: async (events: any[], send: any) => { const pending = events.map(send); await Promise.all(pending); return true },
        pressed: async () => {}, released: async () => {}, finish: async () => {},
        cancel: async () => { cancelled++; if (cancelFails) throw new Error('fixture_cancel_unacknowledged'); if (current) await terminal.send({ type: 'mouseUp', button: 'left', x: -1e6, y: -1e6, clickCount: 0 }) },
      }
    } },
  }
  runInNewContext(js, context)
  const browser: any = new context.AgentBrowser('http://fixture.invalid', 'fixture')
  browser.where = () => ({ documentId: 'top-document' }); browser.soon = () => {}; browser.notify = (notice: any) => notices.push(notice)
  const s: any = { win, partition: 'fixture', control: 'person', controlId: 'human-acquisition', input: new input.Bucket(), drag: { on: false }, liveView: { id: 'view-fixture', documentId: 'top-document', controlId: 'human-acquisition', w: 400, h: 320 }, editAt: 0 }
  browser.sessions.set('fixture', s)
  const scope = { viewId: 'view-fixture', controlId: 'human-acquisition' }
  const send = async (events: any[]) => { browser.input('fixture', events, scope); await s.inputs }
  return { browser, s, wc, target, focusTarget, bounds, calls, notices, rootEvents, send, get releases() { return releases }, get selections() { return selections }, get cancelled() { return cancelled },
    focusCheck(fn: () => Promise<boolean>) { focusCheck = fn }, pause(fn?: () => Promise<void>) { pause = fn }, invalidate() { current = false }, failCancel(on: boolean) { cancelFails = on }, failSend(on: boolean) { sendFails = on } }
}
const at = { x: 85 / 400, y: 95 / 320 }

test('manual input routes an OOPIF tap to local native coordinates once, with no root click', async () => {
  const f = fixture(); await f.send([{ t: 'tap', ...at }])
  assert.deepEqual(f.calls.map(c => [c.params.type, c.params.x, c.params.y, c.sessionId]), [['mouseMoved', 35, 35, 'child-session'], ['mousePressed', 35, 35, 'child-session'], ['mouseReleased', 35, 35, 'child-session']])
  assert.equal(f.rootEvents.length, 0); assert.equal(f.s.pointer, undefined); assert.equal(f.s.nativePointer, undefined); assert.equal(f.releases, 1)
})

test('a same-process page preserves root native input without attaching or resolving a CDP target', async () => {
  const f = fixture(false); await f.send([{ t: 'tap', ...at }])
  assert.equal(f.selections, 0); assert.equal(f.calls.length, 0)
  assert.deepEqual(f.rootEvents.map(e => e.type), ['mouseMove', 'mouseDown', 'mouseUp'])
})

test('separate down/move/up messages retain original session and drag state until release', async () => {
  const f = fixture(); await f.send([{ t: 'down', ...at }]); const owner = f.s.pointer
  assert.ok(owner); assert.equal(f.s.drag.on, true); assert.equal(f.releases, 0)
  await f.send([{ t: 'move', x: 105 / 400, y: 115 / 320 }]); assert.equal(f.s.pointer, owner)
  const move = f.calls.at(-1).params; assert.equal(move.x, 55); assert.equal(move.y, 55); assert.equal(move.buttons, 1)
  await f.send([{ t: 'up', x: 105 / 400, y: 115 / 320 }])
  assert.equal(f.calls.at(-1).params.type, 'mouseReleased'); assert.equal(f.s.pointer, undefined); assert.equal(f.s.drag.on, false); assert.equal(f.releases, 1)
})

test('a press named by the picture she saw starts where that content is now, and the rest of its drag moves with it', async () => {
  const f = fixture(); f.s.frames = new FrameBook()
  const frameId = f.s.frames.add({ view: 'view-fixture', n: 3, to: 3 })
  // The page scrolled 40 px since that picture: what she pressed is 40 px lower now.
  f.wc.mainFrame.executeJavaScript = async () => ({ x: at.x, y: at.y + 40 / 320 })
  const send = async (events: any[]) => { f.browser.input('fixture', events, { viewId: 'view-fixture', controlId: 'human-acquisition', frameId }); await f.s.inputs }
  await send([{ t: 'down', ...at }])
  assert.deepEqual({ ...f.s.nativePointer.origin }, { x: 85, y: 135 }, 'the press is where the content is now')
  // Her finger moved 20 px from where she pressed: the page gets a move of 20 px from where the press went.
  await send([{ t: 'move', x: 105 / 400, y: 115 / 320 }])
  const move = f.calls.at(-1).params; assert.equal(move.x, 55); assert.equal(move.y, 55); assert.equal(move.buttons, 1)
  await send([{ t: 'up', x: 105 / 400, y: 115 / 320 }])
  const up = f.calls.at(-1).params; assert.equal(up.type, 'mouseReleased'); assert.equal(up.x, 55); assert.equal(up.y, 55)
  // The next press starts from its own picture: nothing of the last one's shift is left.
  f.wc.mainFrame.executeJavaScript = async () => ({ ...at })
  await send([{ t: 'down', ...at }]); assert.deepEqual({ ...f.s.nativePointer.origin }, { x: 85, y: 95 })
  await send([{ t: 'up', ...at }]); assert.equal(f.calls.at(-1).params.x, 35); assert.equal(f.calls.at(-1).params.y, 35)
})

for (const change of ['iframe-moved', 'frame-document', 'window-moved']) test(`${change} during drag cancels original owner and sends no ordinary Up`, async () => {
  const f = fixture(); await f.send([{ t: 'down', ...at }]); f.calls.length = 0
  if (change === 'iframe-moved') { f.target.framePoint.x += 10; f.target.sessionPoint.x += 10 }
  if (change === 'frame-document') f.target.documentId = 'replacement-document'
  if (change === 'window-moved') f.bounds.x++
  await f.send([{ t: 'up', ...at }])
  assert.equal(f.cancelled, 1); assert.equal(f.calls.length, 1); assert.equal(f.calls[0].params.x, -1e6)
  assert.equal(f.s.pointer, undefined); assert.equal(f.releases, 1)
})

for (const change of ['view', 'control', 'session']) test(`${change} changing during awaited target selection sends zero native input`, async () => {
  const f = fixture(); let resume!: () => void
  f.pause(() => new Promise<void>(resolve => { resume = resolve }))
  const pending = f.send([{ t: 'tap', ...at }]); await Promise.resolve(); await Promise.resolve()
  if (change === 'view') f.s.liveView = undefined
  if (change === 'control') f.s.controlId = 'successor-control'
  if (change === 'session') f.browser.sessions.set('fixture', { ...f.s })
  resume(); await pending
  assert.equal(f.calls.length, 0); assert.equal(f.rootEvents.length, 0); assert.equal(f.releases, 1)
})

test('cancel timeout keeps original owner and debugger lease until acknowledged recovery', async () => {
  const f = fixture(); await f.send([{ t: 'down', ...at }]); const owner = f.s.pointer
  f.failCancel(true); await f.send([{ t: 'cancel' }])
  assert.equal(f.s.pointer, owner); assert.equal(f.s.pointerError, true); assert.equal(f.releases, 0)
  f.failCancel(false); await f.browser.endPointer(f.s)
  assert.equal(f.s.pointer, undefined); assert.equal(f.s.pointerError, false); assert.equal(f.releases, 1)
})

test('native delivery rejection never retries the gesture and retains ownership if cancellation fails', async () => {
  const f = fixture(); f.failSend(true); f.failCancel(true)
  await f.send([{ t: 'tap', ...at }])
  assert.equal(f.calls.filter(c => c.params.type === 'mousePressed').length, 1)
  assert.equal(f.s.pointerError, true); assert.ok(f.s.nativePointer); assert.equal(f.releases, 0)
  f.failSend(false); f.failCancel(false); await f.browser.endPointer(f.s); assert.equal(f.releases, 1)
})

test('OOPIF wheel uses local session coordinates and the CDP scroll sign without a pointer owner', async () => {
  const f = fixture(); await f.send([{ t: 'wheel', ...at, dx: 12, dy: -120 }])
  assert.equal(f.calls.length, 1); assert.deepEqual(f.calls[0].params, { type: 'mouseWheel', x: 35, y: 35, modifiers: 0, buttons: 0, deltaX: -12, deltaY: 120 })
  assert.equal(f.s.pointer, undefined); assert.equal(f.releases, 1)
})

test('unsupported right-button OOPIF gesture rejects before Down', async () => {
  const f = fixture(); await f.send([{ t: 'context', ...at }])
  assert.equal(f.calls.length, 0); assert.equal(f.notices.at(-1).code, 'input_unavailable'); assert.equal(f.releases, 1)
})

test('a double tap cannot reuse one press owner for a second native pair', async () => {
  const f = fixture(); await f.send([{ t: 'tap', n: 2, ...at }])
  assert.equal(f.calls.length, 0); assert.equal(f.notices.at(-1).code, 'input_unavailable'); assert.equal(f.releases, 1)
})

test('focused OOPIF text and keys use the exact child session with no root input or old pointer selection', async () => {
  const f = fixture(); f.wc.focusedFrame = f.target.frame
  let inserts = 0; f.wc.insertText = () => { inserts++; return Promise.resolve() }
  // The field in that frame is marked as hers before her text reaches it, not by a focus check a moment later.
  const order: string[] = []
  f.target.frame.executeJavaScript = async (script: string) => { order.push(/data-faro-person/.test(script) ? 'mark' : 'script'); return { editable: true, kind: 'text' } }
  const sendCommand = f.calls.push.bind(f.calls); f.calls.push = (...c: any[]) => { order.push(String(c[0]?.method)); return sendCommand(...c) }
  await f.send([{ t: 'text', text: 'fixture-only' }]); await f.send([{ t: 'key', key: 'Backspace' }])
  assert.deepEqual(order.slice(0, 2), ['mark', 'Input.insertText'])
  assert.equal(inserts, 0); assert.equal(f.rootEvents.length, 0); assert.equal(f.selections, 0)
  assert.deepEqual(f.calls.map(c => c.method), ['Input.insertText', 'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent'])
  assert.ok(f.calls.every(c => c.sessionId === 'child-session')); assert.equal(f.notices.length, 0)
})

for (const change of ['frame', 'element', 'document', 'control']) test(`focused ${change} changing during the last awaited check rejects text without a replacement destination`, async () => {
  const f = fixture()
  f.focusCheck(async () => {
    if (change === 'frame') f.wc.focusedFrame = f.wc.mainFrame
    if (change === 'document') f.focusTarget.documentId = 'replacement-doc'
    if (change === 'control') f.s.controlId = 'replacement-control'
    return change !== 'element'
  })
  await f.send([{ t: 'text', text: 'fixture-only' }])
  assert.equal(f.calls.length, 0); assert.equal(f.rootEvents.length, 0); assert.equal(f.notices.at(-1).code, 'input_unavailable')
})

test('Tab changing native focus by its own Down permits only the paired Up in the original session', async () => {
  const f = fixture(), send = f.wc.debugger.sendCommand
  f.wc.debugger.sendCommand = (method: string, params: any, sessionId: string) => {
    const ack = send(method, params, sessionId)
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown') f.wc.focusedFrame = f.wc.mainFrame
    return ack
  }
  await f.send([{ t: 'key', key: 'Tab', shift: true }])
  assert.equal(f.calls.length, 2); assert.deepEqual(f.calls.map(c => c.params.type), ['keyDown', 'keyUp'])
  assert.ok(f.calls.every(c => c.sessionId === 'child-session' && c.params.modifiers === 8 && !('text' in c.params)))
  assert.equal(f.notices.length, 0)
})

test('control changing during keyDown never dispatches the old paired Up into the new acquisition', async () => {
  const f = fixture(), send = f.wc.debugger.sendCommand
  f.wc.debugger.sendCommand = (method: string, params: any, sessionId: string) => { const ack = send(method, params, sessionId); f.s.controlId = 'new-control'; return ack }
  await f.send([{ t: 'key', key: 'Enter' }])
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].params.type, 'keyDown'); assert.equal(f.notices.at(-1).code, 'input_unavailable')
})

test('native key pairs carry Enter/Space text only in Down and never press a persistent modifier', () => {
  assert.equal(nativeChildKeyEvents('Enter')[0].text, '\r'); assert.equal(nativeChildKeyEvents('Space')[0].text, ' ')
  assert.equal(nativeChildKeyEvents('Enter', false, true)[0].text, undefined)
  assert.equal(nativeChildKeyEvents('Enter')[1].text, undefined)
  assert.deepEqual(nativeChildKeyEvents('Tab', true).map(e => e.type), ['keyDown', 'keyUp'])
})

test('OOPIF keys with no verified active element reject before dispatch rather than targeting BODY or the root', async () => {
  const f = fixture(); f.focusCheck(async () => false)
  await f.send([{ t: 'key', key: 'Backspace' }])
  assert.equal(f.calls.length, 0); assert.equal(f.rootEvents.length, 0); assert.equal(f.notices.at(-1).code, 'input_unavailable')
})

test('child sender dispatches synchronously, scopes to exact session, and never retries a timed-out ACK', async () => {
  const calls: any[] = [], wc: any = { debugger: { sendCommand: (...args: any[]) => { calls.push(args); return new Promise(() => {}) } } }
  let scope = true
  const pending = sendNativeChildInput(wc, 'exact-session', { type: 'mouseDown', x: 3, y: 4, button: 'left', clickCount: 1 }, () => { assert.equal(scope, true) }, 5)
  assert.equal(calls.length, 1); scope = false
  const keepAlive = setTimeout(() => {}, 30)
  await assert.rejects(pending, /ack_timeout/); clearTimeout(keepAlive)
  assert.equal(calls.length, 1); assert.equal(calls[0][2], 'exact-session')
  assert.throws(() => nativeChildMouseEvent({ type: 'keyDown', keyCode: 'Enter' }), /invalid/)
})
