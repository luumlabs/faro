import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { acquireBrowserDebugger, pointerFrame } from '../src/browser-debugger.ts'

function fixture(attached = false) {
  const debuggerApi: any = new EventEmitter(), commands: any[] = []
  let attaches = 0, detaches = 0
  debuggerApi.isAttached = () => attached
  debuggerApi.attach = () => { attached = true; attaches++ }
  debuggerApi.detach = () => { attached = false; detaches++; debuggerApi.emit('detach') }
  const main = { frameToken: 'main', detached: false }, child = { frameToken: 'child', detached: false }
  const wc: any = { debugger: debuggerApi, isDestroyed: () => false, mainFrame: { framesInSubtree: [main, child] } }
  debuggerApi.sendCommand = async (method: string, params: any) => {
    commands.push({ method, params })
    if (method === 'Runtime.enable') debuggerApi.emit('message', {}, 'Runtime.executionContextCreated', { context: { id: 1, uniqueId: 'isolated-child', name: 'Electron Isolated Context', auxData: { frameId: 'native-child', isDefault: false } } })
    if (method === 'DOM.getNodeForLocation') return { frameId: 'native-child', backendNodeId: 99 }
    if (method === 'Runtime.evaluate') return { result: { value: { frameToken: 'child', documentId: 'guard-document' } } }
    return {}
  }
  return { wc, child, commands, get attaches() { return attaches }, get detaches() { return detaches } }
}

test('capture and pointer helpers share one debugger lease and never detach an existing debugger', () => {
  for (const existing of [false, true]) {
    const f = fixture(existing), first = acquireBrowserDebugger(f.wc), second = acquireBrowserDebugger(f.wc)
    first(); first(); assert.equal(f.detaches, 0); second()
    assert.equal(f.attaches, existing ? 0 : 1); assert.equal(f.detaches, existing ? 0 : 1)
  }
})

test('native frame hit binds only opaque isolated metadata, without reading page content', async () => {
  const f = fixture(), selected = await pointerFrame(f.wc, { x: 10, y: 20 })
  assert.equal(selected.frame, f.child); assert.equal(selected.documentId, 'guard-document')
  assert.deepEqual(f.commands.map(c => c.method), ['Runtime.enable', 'DOM.getNodeForLocation', 'Runtime.evaluate'])
  assert.equal(f.commands[2].params.uniqueContextId, 'isolated-child')
  assert.equal(f.commands[2].params.expression, "globalThis[Symbol.for('faro.remotePointer.identity')]")
  assert.equal(f.detaches, 1)
})

test('a stalled debugger query expires, releases its lease, and cannot continue late into a page query', async () => {
  const f = fixture(); let resolve: (v: unknown) => void
  f.wc.debugger.sendCommand = (method: string) => { f.commands.push({ method }); return new Promise(r => { resolve = r }) }
  await assert.rejects(pointerFrame(f.wc, { x: 10, y: 20 }), /remote_pointer_hit_timeout/)
  assert.equal(f.detaches, 1); resolve!({}); await new Promise(r => setImmediate(r))
  assert.deepEqual(f.commands.map(c => c.method), ['Runtime.enable'])
})
