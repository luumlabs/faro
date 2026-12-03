import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'

// iOS taps can leave focus on the composer. WebKit also hides a closing popover until the next layout.
test('expanding focuses its invoking control and restores it after the inline layout returns', () => {
  const source = readFileSync(new URL('../src/chat/Live.tsx', import.meta.url), 'utf8')
  const code = transformSync(source + '\nexport {useExpandedBrowser}', { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  const frames: Array<() => void> = []
  let open = false, inLayout = true, outsideInert = false, focused = 'outside', closed = false
  let cleanup: () => void
  let key: (e: KeyboardEvent) => void
  const attributes = new Map<string, string>()
  const panel = {
    isConnected: true,
    getAttribute: (k: string) => attributes.get(k),
    setAttribute: (k: string, v: string) => attributes.set(k, v),
    removeAttribute: (k: string) => attributes.delete(k),
    showPopover: () => { open = true },
    hidePopover: () => { open = false; inLayout = false },
    matches: () => open,
  }
  const button = { isConnected: true, closest: () => null, focus: () => { if (inLayout) focused = 'toggle' } }
  const dependencies: Record<string, unknown> = {
    react: {
      memo: (fn: unknown) => fn,
      useState: () => [true, () => { closed = true }],
      useRef: () => ({ current: button }),
      useLayoutEffect: (fn: () => () => void) => { cleanup = fn() },
      useEffect: () => {},
    },
    '../api/front.ts': { unseen: () => false, listenSeen: () => {}, unlistenSeen: () => {} },
    '../components/inert.ts': {
      holdInertOutside: () => { outsideInert = true; return () => { outsideInert = false } },
      topModal: () => true,
    },
  }
  const module = { exports: {} as Record<string, Function> }
  runInNewContext(code, {
    module, exports: module.exports, require: (id: string) => dependencies[id] ?? {},
    window: { addEventListener: (_: string, fn: typeof key) => { key = fn }, removeEventListener: () => {} },
    requestAnimationFrame: (fn: () => void) => frames.push(fn),
  })
  module.exports.useExpandedBrowser!({ current: { closest: () => panel } }, true, 'hold', 'task')
  assert.equal(focused, 'toggle')
  assert.equal(outsideInert, true)
  focused = 'remote-keyboard'
  key!({ key: 'Escape', preventDefault() {}, stopPropagation() {} } as KeyboardEvent)
  assert.equal(closed, true)
  cleanup!()
  assert.equal(open, false)
  assert.equal(outsideInert, false)
  inLayout = true
  frames.forEach((fn) => fn())
  assert.equal(focused, 'toggle')
})
