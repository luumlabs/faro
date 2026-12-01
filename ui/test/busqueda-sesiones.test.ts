import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import * as reads from '../src/api/read-limit.ts'
import { LiveWatches } from '../src/api/live-watch.ts'
import { MediaCache } from '../src/api/media-cache.ts'
import * as sheetSectionsModule from '../src/chat/sheet-sections.ts'

function load(file: string, dependencies: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const module = { exports: {} as any }
  const code = transformSync(readFileSync(new URL('../src/' + file, import.meta.url), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  const jsx = (type: unknown, props: unknown) => ({ type, props })
  runInNewContext(code, { module, exports: module.exports, AbortController, Date, setTimeout, clearTimeout, require: (name: string) => name === 'react/jsx-runtime' ? { jsx, jsxs: jsx } : dependencies[name] ?? {}, ...globals })
  return module.exports
}
function later<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

test('C105: the actual client forwards caller cancellation and releases its listener after a complete read', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const started = later<AbortSignal>()
  let pending = true
  const { FaroClient } = load('api/client.ts', {
    './platform': { endpointUrl: (e: any, path: string) => e.baseUrl + path },
    './live-watch': { LiveWatches }, './media-cache': { MediaCache }, './read-limit': reads,
  }, {
    fetch: async (_url: string, options: RequestInit) => {
      const signal = options.signal!
      started.resolve(signal)
      if (!pending) return Response.json([])
      return new Promise((_resolve, reject) => {
        const stop = () => reject(signal.reason)
        if (signal.aborted) stop()
        else signal.addEventListener('abort', stop, { once: true })
      })
    },
  })
  const client = new FaroClient({ baseUrl: 'https://fixture.invalid', token: 'synthetic' })
  const cancelled = new AbortController()
  const old = client.get('/api/agents/fixture/conversations?q=old', cancelled.signal)
  const rejecting = assert.rejects(old, { name: 'AbortError' })
  const transported = await started.promise
  cancelled.abort()
  assert.equal(transported.aborted, true)
  await rejecting
  pending = false
  const done = new AbortController()
  let attached = 0, removed = 0
  const add = done.signal.addEventListener.bind(done.signal)
  const remove = done.signal.removeEventListener.bind(done.signal)
  done.signal.addEventListener = ((...args: Parameters<typeof add>) => { attached++; add(...args) }) as typeof add
  done.signal.removeEventListener = ((...args: Parameters<typeof remove>) => { removed++; remove(...args) }) as typeof remove
  assert.equal((await client.get('/api/agents/fixture/conversations?q=new', done.signal)).length, 0)
  assert.equal(attached, 1)
  assert.equal(removed, 1, 'completed requests do not keep caller abort listeners')
})

test('C105: the actual Sessions search aborts its predecessor on changed words, clearing and unmount', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const slots: any[] = []
  const effects: (() => void)[] = []
  let at = 0
  const react = {
    useCallback: (f: unknown) => f,
    useRef: (value: unknown) => (slots[at++] ??= { current: value }),
    useState: (initial: unknown) => {
      const n = at++
      slots[n] ??= { value: initial }
      return [slots[n].value, (value: unknown) => { slots[n].value = value }]
    },
    useEffect: (f: () => unknown, deps: unknown[]) => {
      const n = at++
      if (!slots[n] || deps.some((v, i) => !Object.is(v, slots[n].deps[i]))) effects.push(() => { slots[n]?.cleanup?.(); slots[n] = { deps, cleanup: f() } })
    },
  }
  const requests: { q: string; signal?: AbortSignal; answer: ReturnType<typeof later<any>> }[] = []
  const state = { agents: [], versions: { conversation: 0 } }
  const { Sessions } = load('chat/Sessions.tsx', {
    react, 'react-dom': { createPortal: (child: unknown) => child },
    '../api/store.ts': { useStore: (f: any) => f(state), api: () => ({ get: (url: string, signal?: AbortSignal) => {
      const q = new URL(url, 'https://fixture.invalid').searchParams.get('q')
      if (!q) return Promise.resolve(Array.from({ length: 7 }, (_, i) => ({ id: String(i), title: 'Synthetic', updatedAt: new Date().toISOString() })))
      const answer = later<any>()
      requests.push({ q, signal, answer })
      return answer.promise
    } }) },
    '../api/failed.ts': { ownWords: () => 'failed' }, '../i18n/index.ts': { t: (key: string) => key }, '../fmt.ts': { ago: () => '' }, './sheet-sections.ts': sheetSectionsModule,
  }, { window: { setTimeout }, document: { body: {} } })
  const props = { agent: { id: 'agt_fixture' }, current: undefined, onClose() {} }
  const draw = () => {
    at = 0
    const tree = Sessions(props)
    for (const effect of effects.splice(0)) effect()
    return tree
  }
  const find = (node: any, kind: string): any => {
    if (!node || typeof node !== 'object') return undefined
    if (node.type === kind) return node
    for (const child of [node.props?.children].flat(Infinity)) {
      const match = find(child, kind)
      if (match) return match
    }
  }
  const type = (q: string) => { find(draw(), 'input').props.onChange({ target: { value: q } }); draw() }
  const unmount = () => slots.forEach((s) => s?.cleanup?.())
  try {
    draw(); await settle()
    type('old'); t.mock.timers.tick(250)
    assert.ok(requests[0]!.signal)
    assert.equal(requests[0]!.signal!.aborted, false)
    type('new')
    assert.equal(requests[0]!.signal!.aborted, true, 'do not wait for the next debounce before cancelling old work')
    t.mock.timers.tick(250)
    assert.equal(requests[1]!.q, 'new')
    requests[0]!.answer.resolve([{ id: 'stale' }]); await settle()
    type('')
    assert.equal(requests[1]!.signal!.aborted, true)
    type('last'); t.mock.timers.tick(250)
    unmount()
    assert.equal(requests[2]!.signal!.aborted, true)
  } finally { unmount() }
})
