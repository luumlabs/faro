import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { runInNewContext } from 'node:vm'
import { acquireBrowserDebugger, checkNativeFocusedTarget, isNativeFocusedTargetCurrent, isNativePointerTargetCurrent, nativeFocusedTarget, pointerFrame, pointerTarget, releaseNativeFocusedTarget } from '../src/browser-debugger.ts'

function fixture(options: { attached?: boolean; scaled?: boolean; duplicate?: boolean; isolated?: boolean } = {}) {
  const debug: any = new EventEmitter(), commands: any[] = []
  let attached = !!options.attached, nativeChild = 71, childDocument = 'child-document-00001', rootDocument = 'root-document-00001', dead = false
  let intercept: ((method: string, params: any, session: string) => void) | undefined
  const main: any = { frameToken: 'root-frame-token', processId: 1, detached: false }, child: any = { frameToken: 'child-frame-token', processId: 2, detached: false }
  main.framesInSubtree = [main, child]
  const wc: any = { mainFrame: main, debugger: debug, isDestroyed: () => dead }
  let detaches = 0
  debug.isAttached = () => attached; debug.attach = () => { attached = true }
  debug.detach = () => { attached = false; detaches++; debug.emit('detach') }
  const context = (session: string) => ({ id: 2, uniqueId: session ? 'unique-child-context' : 'unique-root-context', name: session ? '' : 'Electron Isolated Context', auxData: { frameId: session ? 'child-frame' : 'root-frame', isDefault: options.isolated === false && !!session, type: options.isolated === false && !!session ? 'default' : 'isolated' } })
  debug.sendCommand = async (method: string, params: any = {}, session = '') => {
    commands.push({ method, params, session }); intercept?.(method, params, session)
    if (method === 'Runtime.enable') debug.emit('message', {}, 'Runtime.executionContextCreated', { context: context(session) }, session)
    if (method === 'Target.setAutoAttach') {
      debug.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'child-session', targetInfo: { type: 'iframe', targetId: 'child-frame' } }, session)
      if (options.duplicate) debug.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'ambiguous-session', targetInfo: { type: 'iframe', targetId: 'child-frame' } }, session)
    }
    if (method === 'DOM.getNodeForLocation') return session ? { backendNodeId: nativeChild, frameId: 'child-frame' } : { backendNodeId: 31, frameId: 'root-frame' }
    if (method === 'DOM.describeNode') return { node: session ? { nodeName: 'INPUT' } : { nodeName: 'IFRAME', frameId: 'child-frame' } }
    if (method === 'DOM.getBoxModel') return { model: { content: options.scaled ? [50, 60, 250, 60, 250, 188, 50, 188] : [50, 60, 300, 60, 300, 220, 50, 220] } }
    if (method === 'Page.getLayoutMetrics') return { cssLayoutViewport: { clientWidth: 250, clientHeight: 160 }, cssVisualViewport: { scale: 1 } }
    if (method === 'Runtime.evaluate') return { result: { value: { frameToken: session ? child.frameToken : main.frameToken, documentId: session ? childDocument : rootDocument, width: session ? 250 : 400, height: session ? 160 : 350 } } }
    return {}
  }
  return { wc, main, child, commands, debug, hold: () => acquireBrowserDebugger(wc), get detaches() { return detaches }, mutateNode: () => { nativeChild++ }, reloadChild: () => { childDocument = 'child-document-00002' }, intercept(fn: NonNullable<typeof intercept>) { intercept = fn }, destroy() { dead = true } }
}

test('strict native resolver descends into an OOPIF session and binds its isolated document/node using local geometry', async () => {
  const f = fixture(), release = f.hold()
  try {
    const target = await pointerTarget(f.wc, { x: 85, y: 95 })
    assert.equal(target.frame, f.child); assert.equal(target.backendNodeId, 71); assert.equal(target.contextId, 2)
    assert.equal(target.documentId, 'child-document-00001'); assert.equal(target.sessionId, 'child-session')
    assert.deepEqual(target.framePoint, { x: 35, y: 35 })
    assert.deepEqual(target.sessionPoint, { x: 35, y: 35 })
    const childHit = f.commands.find(c => c.method === 'DOM.getNodeForLocation' && c.session === 'child-session')
    assert.deepEqual({ x: childHit.params.x, y: childHit.params.y }, { x: 35, y: 35 })
    const auto = f.commands.find(c => c.method === 'Target.setAutoAttach')
    assert.equal(auto.params.waitForDebuggerOnStart, false); assert.equal(auto.params.flatten, true)
    assert.deepEqual(auto.params.filter, [{ type: 'iframe', exclude: false }, { exclude: true }])
    const second = await pointerTarget(f.wc, { x: 85, y: 95 })
    assert.equal(second.sessionId, target.sessionId); assert.equal(f.commands.filter(c => c.method === 'Target.setAutoAttach').length, 1)
  } finally { release() }
  assert.equal(f.detaches, 1)
})

test('root and child execution context id collisions never substitute a child context into legacy pointerFrame', async () => {
  const f = fixture(), release = f.hold()
  try {
    await pointerTarget(f.wc, { x: 85, y: 95 })
    const frame = await pointerFrame(f.wc, { x: 85, y: 95 })
    assert.equal(frame.frame, f.main); assert.equal(frame.documentId, 'root-document-00001')
    const query = f.commands.filter(c => c.method === 'Runtime.evaluate').at(-1)
    assert.equal(query.session, ''); assert.equal(query.params.uniqueContextId, 'unique-root-context')
  } finally { release() }
})

for (const [name, options] of Object.entries({ scaled: { scaled: true }, ambiguousSession: { duplicate: true }, pageWorld: { isolated: false }, foreignDebugger: { attached: true } })) test(`${name} fails closed without selecting a replacement frame or changing input`, async () => {
  const f = fixture(options)
  await assert.rejects(pointerTarget(f.wc, { x: 85, y: 95 }))
  assert.equal(f.commands.some(c => c.method.startsWith('Input.')), false)
  if (options.attached) { assert.equal(f.detaches, 0); assert.equal(f.commands.some(c => c.method === 'Target.setAutoAttach'), false) }
})

test('a detached OOPIF during its awaited identity response cannot return an old target', async () => {
  const f = fixture()
  f.intercept((method, _params, session) => { if (method === 'Runtime.evaluate' && session) f.debug.emit('message', {}, 'Target.detachedFromTarget', { sessionId: session }, '') })
  await assert.rejects(pointerTarget(f.wc, { x: 85, y: 95 }), /expired/)
})

test('destroyed host during geometry read fails before querying or attaching a successor', async () => {
  const f = fixture()
  f.intercept(method => { if (method === 'DOM.getBoxModel') f.destroy() })
  await assert.rejects(pointerTarget(f.wc, { x: 85, y: 95 }), /expired/)
  assert.equal(f.commands.some(c => c.method === 'Page.getLayoutMetrics'), false)
})

test('node replacement and same-frame reload remain visible in subsequent exact-target comparisons', async () => {
  const f = fixture(), release = f.hold()
  try {
    const before = await pointerTarget(f.wc, { x: 85, y: 95 }); f.mutateNode(); f.reloadChild()
    const after = await pointerTarget(f.wc, { x: 85, y: 95 })
    assert.notEqual(after.backendNodeId, before.backendNodeId); assert.notEqual(after.documentId, before.documentId)
    assert.equal(after.frame, before.frame); assert.equal(after.sessionId, before.sessionId)
  } finally { release() }
})

test('fractional iframe coordinates require all surrounding native pixels to agree on the same node', async () => {
  const f = fixture(), send = f.debug.sendCommand
  f.debug.sendCommand = async (method: string, params: any, session: string) => {
    const result = await send(method, params, session)
    if (method === 'DOM.getNodeForLocation' && session && params.x === 36) result.backendNodeId++
    return result
  }
  await assert.rejects(pointerTarget(f.wc, { x: 85.4, y: 95.4 }), /ambiguous/)
})

test('dispatch liveness is bound to the original resolver object and original child context without commands', async () => {
  const f = fixture(), release = f.hold()
  try {
    const target = await pointerTarget(f.wc, { x: 85, y: 95 }), count = f.commands.length
    assert.equal(isNativePointerTargetCurrent(f.wc, target), true)
    assert.equal(isNativePointerTargetCurrent(f.wc, { ...target }), false)
    target.framePoint.x++
    assert.equal(isNativePointerTargetCurrent(f.wc, target), false)
    target.framePoint.x--
    assert.equal(isNativePointerTargetCurrent(f.wc, target), true)
    target.sessionPoint.x++
    assert.equal(isNativePointerTargetCurrent(f.wc, target), false)
    target.sessionPoint.x--
    assert.equal(isNativePointerTargetCurrent(f.wc, target), true)
    f.debug.emit('message', {}, 'Runtime.executionContextCreated', { context: { id: target.contextId, uniqueId: 'replacement-document-context', name: '', auxData: { type: 'isolated', frameId: 'child-frame' } } }, target.sessionId)
    assert.equal(isNativePointerTargetCurrent(f.wc, target), false)
    assert.equal(f.commands.length, count)
  } finally { release() }
})

test('a same-process iframe inside an OOPIF keeps session input coordinates distinct from local guard coordinates', async () => {
  const f = fixture(), send = f.debug.sendCommand, nested: any = { frameToken: 'nested-token', processId: 2, detached: false }
  f.main.framesInSubtree.push(nested)
  f.debug.sendCommand = async (method: string, params: any, session: string) => {
    const result = await send(method, params, session)
    if (!session) return result
    if (method === 'Runtime.enable') f.debug.emit('message', {}, 'Runtime.executionContextCreated', { context: { id: 3, uniqueId: 'nested-context', name: '', auxData: { frameId: 'nested-frame', isDefault: false, type: 'isolated' } } }, session)
    if (method === 'DOM.getNodeForLocation') return { backendNodeId: 99, frameId: 'nested-frame' }
    if (method === 'Runtime.evaluate' && params.uniqueContextId === 'nested-context') return { result: { value: { frameToken: nested.frameToken, documentId: 'nested-document-0001', width: 200, height: 130 } } }
    if (method === 'DOM.getFrameOwner') return { backendNodeId: 88 }
    if (method === 'DOM.getBoxModel') return { model: { content: [10, 12, 210, 12, 210, 142, 10, 142] } }
    return result
  }
  const release = f.hold()
  try {
    const target = await pointerTarget(f.wc, { x: 95, y: 107 })
    assert.equal(target.frame, nested); assert.equal(target.contextId, 3); assert.equal(target.backendNodeId, 99)
    assert.deepEqual(target.sessionPoint, { x: 45, y: 47 }); assert.deepEqual(target.framePoint, { x: 35, y: 35 })
    assert.equal(isNativePointerTargetCurrent(f.wc, target), true)
  } finally { release() }
})

test('native scrollbar width does not masquerade as a transformed iframe', async () => {
  const f = fixture(), send = f.debug.sendCommand
  f.debug.sendCommand = async (method: string, params: any, session: string) => method === 'Page.getLayoutMetrics'
    ? { cssLayoutViewport: { clientWidth: 235, clientHeight: 145 }, cssVisualViewport: { scale: 1 } }
    : send(method, params, session)
  const release = f.hold()
  try { assert.deepEqual((await pointerTarget(f.wc, { x: 85, y: 95 })).framePoint, { x: 35, y: 35 }) }
  finally { release() }
})

for (const cause of ['child-detached', 'frame-detached', 'host-destroyed', 'debugger-detached', 'context-cleared']) test(`original target becomes non-current after ${cause}; no replacement lookup`, async () => {
  const f = fixture(), release = f.hold()
  try {
    const target = await pointerTarget(f.wc, { x: 85, y: 95 }), count = f.commands.length
    if (cause === 'child-detached') f.debug.emit('message', {}, 'Target.detachedFromTarget', { sessionId: target.sessionId }, '')
    if (cause === 'frame-detached') f.child.detached = true
    if (cause === 'host-destroyed') f.destroy()
    if (cause === 'debugger-detached') f.debug.detach()
    if (cause === 'context-cleared') f.debug.emit('message', {}, 'Runtime.executionContextsCleared', {}, target.sessionId)
    assert.equal(isNativePointerTargetCurrent(f.wc, target), false)
    assert.equal(f.commands.length, count)
  } finally { release() }
})

function focusFixture() {
  const f = fixture(), send = f.debug.sendCommand
  f.wc.focusedFrame = f.child
  let active = true
  f.debug.sendCommand = async (method: string, params: any, session: string) => {
    const result = await send(method, params, session)
    if (method === 'Runtime.evaluate' && params.expression.includes('document.activeElement')) return { result: { objectId: 'opaque-node-handle', subtype: 'node' } }
    if (method === 'Runtime.callFunctionOn') return { result: { value: active } }
    return result
  }
  return { ...f, setActive(value: boolean) { active = value } }
}

test('native focused OOPIF binds only its opaque Node, frame, document and context without reading attributes or coordinates', async () => {
  const f = focusFixture(), release = f.hold()
  try {
    const target = await nativeFocusedTarget(f.wc, f.child)
    assert.equal(target.frame, f.child); assert.equal(target.sessionId, 'child-session'); assert.equal(target.objectId, 'opaque-node-handle')
    assert.equal(target.documentId, 'child-document-00001'); assert.equal(isNativeFocusedTargetCurrent(f.wc, target), true)
    assert.equal(isNativeFocusedTargetCurrent(f.wc, { ...target }), false)
    assert.equal(await checkNativeFocusedTarget(f.wc, target), true)
    assert.equal(f.commands.some(c => c.method.startsWith('DOM.') || c.method.startsWith('Input.')), false)
    assert.equal(f.commands.some(c => /\.value|textContent|innerText/.test(c.params.expression ?? '')), false)
    f.setActive(false); assert.equal(await checkNativeFocusedTarget(f.wc, target), false)
    releaseNativeFocusedTarget(f.wc, target); assert.equal(isNativeFocusedTargetCurrent(f.wc, target), false)
    assert.equal(f.commands.filter(c => c.method === 'Runtime.releaseObject').length, 1)
    releaseNativeFocusedTarget(f.wc, target); assert.equal(f.commands.filter(c => c.method === 'Runtime.releaseObject').length, 1)
  } finally { release() }
})

test('root native focus resolves before child attachment and keeps the legacy routing decision explicit', async () => {
  const f = focusFixture(), release = f.hold(); f.wc.focusedFrame = f.main
  try {
    const target = await nativeFocusedTarget(f.wc, f.main)
    assert.equal(target.sessionId, undefined); assert.equal(target.frame, f.main)
    assert.equal(f.commands.some(c => c.method === 'Target.setAutoAttach'), false)
    releaseNativeFocusedTarget(f.wc, target)
  } finally { release() }
})

for (const change of ['focus', 'document-context', 'child-session']) test(`${change} while resolving native focus fails before an input destination is returned`, async () => {
  const f = focusFixture(), release = f.hold()
  f.intercept((method, params, session) => {
    if (method !== 'Runtime.evaluate' || !session || !params.expression.includes('document.activeElement')) return
    if (change === 'focus') f.wc.focusedFrame = f.main
    if (change === 'document-context') f.debug.emit('message', {}, 'Runtime.executionContextsCleared', {}, session)
    if (change === 'child-session') f.debug.emit('message', {}, 'Target.detachedFromTarget', { sessionId: session }, '')
  })
  try {
    await assert.rejects(nativeFocusedTarget(f.wc, f.child), /changed/)
    assert.equal(f.commands.some(c => c.method.startsWith('Input.')), false)
  } finally { release() }
})

test('paired key Up liveness can omit only focus; it cannot revive an old isolated document or session', async () => {
  const f = focusFixture(), release = f.hold()
  try {
    const target = await nativeFocusedTarget(f.wc, f.child)
    f.wc.focusedFrame = f.main
    assert.equal(isNativeFocusedTargetCurrent(f.wc, target), false); assert.equal(isNativeFocusedTargetCurrent(f.wc, target, false), true)
    f.debug.emit('message', {}, 'Runtime.executionContextsCleared', {}, target.sessionId)
    assert.equal(isNativeFocusedTargetCurrent(f.wc, target, false), false)
    releaseNativeFocusedTarget(f.wc, target)
    assert.equal(f.commands.some(c => c.method === 'Runtime.releaseObject'), false, 'never release a handle into a successor context')
  } finally { release() }
})

test('last focus predicate allows native keys on buttons, links and checkboxes, but text only on editable fields and neither on BODY', async () => {
  const f = focusFixture(), release = f.hold(), send = f.debug.sendCommand
  const document: any = {}, node: any = { isConnected: true, ownerDocument: document }; document.activeElement = node
  f.debug.sendCommand = async (method: string, params: any, session: string) => {
    if (method !== 'Runtime.callFunctionOn') return send(method, params, session)
    const value = runInNewContext("globalThis[Symbol.for('faro.remotePointer.identity')] = identity; (" + params.functionDeclaration + ').apply(node, args)', { node, document, identity: { documentId: 'child-document-00001' }, args: params.arguments.map((a: any) => a.value) })
    return { result: { value } }
  }
  try {
    const target = await nativeFocusedTarget(f.wc, f.child)
    for (const tagName of ['BUTTON', 'A', 'INPUT']) {
      Object.assign(node, { tagName, type: tagName === 'INPUT' ? 'checkbox' : undefined })
      assert.equal(await checkNativeFocusedTarget(f.wc, target, false), true, tagName)
      assert.equal(await checkNativeFocusedTarget(f.wc, target, true), false, tagName)
    }
    for (const tagName of ['BODY', 'HTML', 'IFRAME']) {
      node.tagName = tagName
      assert.equal(await checkNativeFocusedTarget(f.wc, target, false), false, tagName)
      assert.equal(await checkNativeFocusedTarget(f.wc, target, true), false, tagName)
    }
    Object.assign(node, { tagName: 'INPUT', type: 'text' })
    assert.equal(await checkNativeFocusedTarget(f.wc, target, true), true)
    node.readOnly = true; assert.equal(await checkNativeFocusedTarget(f.wc, target, true), false)
    releaseNativeFocusedTarget(f.wc, target)
  } finally { release() }
})
