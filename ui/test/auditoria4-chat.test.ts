import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import { splitProse, fenceStep } from '../src/components/chat/prose.ts'
import { calm } from '../src/components/markdown.ts'
import { cleanUrl, closeMarkdown } from '../src/components/chat/steps.ts'
import * as merging from '../src/api/messages-merge.ts'
import { mergeLoaded } from '../src/api/messages-merge.ts'
import { MediaCache } from '../src/api/media-cache.ts'
import { topModal } from '../src/components/inert.ts'
import { pageForKey } from '../src/components/chat/carousel.ts'
import * as work from '../src/components/chat/work.ts'
import { readStretch } from '../src/components/chat/thread.ts'

// Execute the real TSX module and its real handlers, replacing rendering and effects only. No browser, native
// bridge or user data is involved. Memo slots survive consecutive renders, as they do in React.
function component(file: string, dependencies: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  let slot = 0
  const slots: any[] = []
  const effects: (() => unknown)[] = []
  const jsx = (type: unknown, props: any) => ({ type, props })
  const react = {
    memo: (f: unknown) => f, Children: { toArray: (x: unknown) => x },
    useState: (value: unknown) => [value, () => {}], useContext: () => undefined, useId: () => 'work',
    useRef: (current: unknown) => slots[slot++] ??= { value: undefined, current },
    useMemo: (f: () => unknown, deps: unknown[]) => {
      const at = slot++
      if (!slots[at] || !deps.every((x, i) => Object.is(x, slots[at]!.deps?.[i]))) slots[at] = { value: f(), deps }
      return slots[at]!.value
    },
    useEffect: (f: () => unknown) => void effects.push(f), useLayoutEffect: () => {}, useImperativeHandle: () => {},
  }
  const module = { exports: {} as any }
  const code = transformSync(readFileSync(new URL('../src/' + file, import.meta.url), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  runInNewContext(code, { module, exports: module.exports, require: (name: string) => name === 'react' ? react : name === 'react/jsx-runtime' ? { jsx, jsxs: jsx } : dependencies[name] ?? {}, ...globals })
  return { exports: module.exports, effects, render: (f: () => any) => { slot = 0; return f() } }
}

test('C061: CRLF fences open, close and split exactly as LF fences', () => {
  assert.deepEqual(fenceStep(null, '```js\r'), { mark: '`', len: 3 })
  assert.equal(fenceStep({ mark: '`', len: 3 }, '```\r'), null)
  const text = '```js\r\nconst a = 1\r\n\r\nconst b = 2\r\n```\r\n\r\nEnd\n'
  assert.equal(splitProse(text, 5)[0], text.slice(0, text.indexOf('End')))
  assert.equal(closeMarkdown('Mira:\r\n```js\r\nconst a = 1'), 'Mira:\r\n```js\r\nconst a = 1\n```')
})

test('C117: escaping a long answer preserves nested code and escapes marks after its real closing fence', () => {
  const code = '````md\r\n```js\r\na*b\r\n```\r\n````\r\n'
  assert.equal(calm(code + '_'.repeat(2101)), code + '\\_'.repeat(2101))
})

test('C062/C100: compound credentials go, ordinary qualified key/code values keep their destination', () => {
  for (const name of ['authorization', 'passcode', 'secretkey', 'clientsecret', 'sessiontoken', 'refreshtoken', 'idtoken', 'authkey', 'passphrase', 'oauth_verifier', 'Key-Pair-Id', 'x-credential', 'hmac', 'digest']) {
    assert.equal(cleanUrl('https://example.com/?' + name + '=private&q=lamp'), 'https://example.com/?q=lamp', name)
  }
  for (const name of ['country_code', 'zip_code', 'language_code', 'promo_code', 'sort_key', 'cache_key', 'searchKey', 'keyword', 'postcode', 'design']) {
    assert.equal(cleanUrl('https://example.com/?' + name + '=value'), 'https://example.com/?' + name + '=value', name)
  }
})

test('C069: a full newest page keeps older held rows, while deletions inside the answered window still go', () => {
  const held = Array.from({ length: 700 }, (_, i) => ({ id: 'm' + (i + 1), seq: i + 1, role: 'assistant', content: '' }))
  const loaded = held.slice(400)
  assert.equal(mergeLoaded(loaded, held, held).length, 700)
  const missing = [...loaded.slice(0, 20), ...loaded.slice(21), { id: 'm701', seq: 701, role: 'assistant', content: '' }]
  const result = mergeLoaded(missing, held, held)
  assert.equal(result[0]!.id, 'm1')
  assert.equal(result.some((m) => m.id === 'm421'), false)
  assert.equal(mergeLoaded(held.slice(401), held, held).length, 299, 'a short answer remains authoritative')
})

test('C139: old failed holds cannot release a new entry held by two views', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let fails = true
  const revoked: string[] = []
  const cache = new MediaCache(async () => { if (fails) throw new Error('offline'); return new Blob(['image']) }, { graceMs: 30, create: () => 'blob:picture', revoke: (u) => revoked.push(u) })
  const oldA = cache.hold('image'), oldB = cache.hold('image')
  await Promise.allSettled([oldA, oldB])
  fails = false
  cache.release('image', oldA)
  const newA = cache.hold('image')
  cache.release('image', oldB)
  const newB = cache.hold('image')
  await Promise.all([newA, newB])
  cache.release('image', newA)
  t.mock.timers.tick(31)
  await Promise.resolve()
  assert.deepEqual(revoked, [], 'the second view still holds its picture')
  cache.release('image', newB)
  t.mock.timers.tick(31)
  await Promise.resolve()
  assert.deepEqual(revoked, ['blob:picture'])
})

test('C097: real deck keyboard handler leaves a nested scroll region alone', async () => {
  const deckMath = await import('../src/components/chat/visual/deck.ts')
  // A wide table that scrolls across and down by itself, inside a slide; a drawn arrow of the deck's bar.
  const deck = {} as any
  const region = { tagName: 'DIV', scrollWidth: 900, clientWidth: 300, scrollHeight: 900, clientHeight: 300, parentElement: deck, style: { overflowX: 'auto', overflowY: 'auto' } }
  const bar = { tagName: 'DIV', scrollWidth: 300, clientWidth: 300, scrollHeight: 40, clientHeight: 40, parentElement: deck, style: {} }
  const button = { tagName: 'BUTTON', scrollWidth: 36, clientWidth: 36, scrollHeight: 36, clientHeight: 36, parentElement: bar, style: {} }
  const field = { tagName: 'TEXTAREA', scrollWidth: 36, clientWidth: 36, scrollHeight: 36, clientHeight: 36, parentElement: deck, style: {} }
  const c = component('chat/Deck.tsx', {
    './plot/Large.tsx': { openFromButton: (open: () => void) => open },
    '../components/chat/carousel.ts': { DOTS_MAX: 10, pageAt: () => 0, pageForKey },
    '../components/chat/visual/deck.ts': deckMath,
    '../components/explore/motion.ts': { fresh: () => false, stillNow: () => true },
    '../i18n/index.ts': { t: (k: string) => k },
  }, { getComputedStyle: (el: { style: object }) => el.style })
  const tree = c.exports.Deck({ label: 'test', children: ['first', 'second'] })
  const strip = tree.props.children[0]
  const drawn = c.render(() => strip.type(strip.props))
  const press = (key: string, target: unknown, used = false) => {
    let prevented = used
    drawn.props.onKeyDown({ key, target, currentTarget: deck, defaultPrevented: used, preventDefault: () => { prevented = true } })
    return prevented
  }
  for (const key of ['ArrowRight', 'Home', 'End', 'PageDown', 'PageUp']) assert.equal(press(key, region), false, key)
  assert.equal(press('ArrowRight', field), false, 'a field keeps its keys')
  assert.equal(press('ArrowRight', deck), true, 'the deck itself still handles navigation')
  // From a drawn arrow of its bar, too (it never moved before: diseno-visuales.md §1.11); never a key already used.
  assert.equal(press('ArrowRight', button), true)
  let moved = false
  drawn.props.onKeyDown({ key: 'ArrowRight', target: deck, currentTarget: deck, defaultPrevented: true, preventDefault: () => { moved = true } })
  assert.equal(moved, false, 'a chart on the slide used that arrow')
})

test('C098: only the foremost modal owns global keys', () => {
  const deck = {} as Element, viewer = {} as Element
  const old = globalThis.document
  try {
    ;(globalThis as any).document = { querySelectorAll: () => [deck, viewer] }
    assert.equal(topModal(deck), false)
    assert.equal(topModal(viewer), true)
    ;(globalThis as any).document = { querySelectorAll: () => [deck] }
    assert.equal(topModal(deck), true)
  } finally { (globalThis as any).document = old }
})

test('C043: streaming hundreds of answer frames does not reparse the saved steps', () => {
  let rows = 0, summaries = 0, events = 0
  const c = component('chat/WorkLine.tsx', {
    '../api/store.ts': { useStore: (f: any) => f({ approvals: [], runStarts: {} }) },
    '../components/chat/work.ts': { ...work, stepRows: (o: any) => { rows++; return work.stepRows(o) }, workSummary: (...a: any[]) => { summaries++; return (work.workSummary as any)(...a) }, lineEvents: (...a: any[]) => { events++; return (work.lineEvents as any)(...a) } },
    '../components/chat/steps.ts': { pendingHandoff: () => undefined },
    '../components/chat/live.ts': { takenSurface: () => undefined, turnLive: () => undefined },
    '../api/live-preview.ts': { turnSurface: () => undefined },
    '../components/chat/action-art.ts': { actionKind: () => undefined },
    '../components/chat/turn.ts': { showsCount: () => false, showsClock: () => false },
    './hooks.ts': { useNow: () => 0, useSteady: (x: unknown) => x, useLiveShown: () => undefined },
    '../i18n/index.ts': { t: (k: string) => k },
  })
  const messages = Array.from({ length: 300 }, (_, i) => ({ id: 'm' + i, seq: i, role: 'assistant', content: '', toolCalls: [{ id: 'call' + i, name: 'memory_search', arguments: '{"query":"test"}' }], source: 'agent', createdAt: '', reasoning: '', hidden: false, conversationId: 'c' })) as any
  const stretch = { messages } as any
  const names = new Map()
  for (let i = 0; i < 100; i++) {
    const view = readStretch(stretch, 'c', { live: true, draft: { text: 'answer '.repeat(i + 1), tools: [] } })
    c.render(() => c.exports.WorkLine({ conversationId: 'c', view, live: true, names }))
  }
  assert.deepEqual({ rows, summaries, events }, { rows: 1, summaries: 1, events: 1 })
})


test('C099: successful retries, reconciled bubbles and deleted conversations release attachment payloads', async () => {
  let event: (e: any) => void = () => {}
  const noop = () => {}
  const c = component('api/store.ts', {
    './motion': { rafCoalesce: (f: any) => Object.assign(f, { cancel: noop, flush: noop }) },
    './messages-merge': merging,
    './drafts.ts': { releaseUnsent: noop, forgetConversationDrafts: noop },
    './notifications': { handleNoticeEvent: noop },
    './asks': { onAskEvent: noop },
    './platform': { haptic: noop },
    '../../../shared/vault-chat.ts': { isVaultSecretText: () => false },
  }, { crypto: { randomUUID: () => 'request' } })
  const store = c.exports
  store.attachClient({ close: noop, onStatus: noop, on: (f: any) => { event = f }, connect: noop, post: async () => ({ messageId: 'stored' }) })
  const payload = { text: 'photo', images: [{ mime: 'image/png', data: 'large-base64' }] }
  const local = { id: 'local:a', role: 'user', content: 'photo', failed: true, seq: 1, conversationId: 'c' }
  store.setState({ messages: { c: [local] } })
  store.rememberUnsent(local.id, payload)
  assert.equal(await store.sendMessage('c', payload, local.id), true)
  assert.equal(store.unsentPayload(local.id), undefined)
  store.setState({ messages: { c: [local] } })
  store.rememberUnsent(local.id, payload)
  store.setState({ messages: { c: [{ id: 'stored', role: 'user', content: 'photo' }] } })
  assert.equal(store.unsentPayload(local.id), undefined, 'reconciliation removes the local bubble')
  store.setState({ messages: { c: [local] } })
  store.rememberUnsent(local.id, payload)
  event({ type: 'conversation.updated', deleted: 'c' })
  assert.equal(store.unsentPayload(local.id), undefined)
  store.detachClient()
})

test('switching paired bases cancels pending chat delivery, retries and late receipts', async t => {
  for (const phase of ['before send', 'retry', 'legacy fallback', 'receipt', 'conversation', 'private message', 'code']) {
    await t.test(phase, async () => {
      const noop = () => {}
      const store = component('api/store.ts', {
        './motion': { rafCoalesce: (f: any) => Object.assign(f, { cancel: noop, flush: noop }) },
        './messages-merge': merging,
        './drafts.ts': { releaseUnsent: noop },
        '../i18n/index.ts': { t: (key: string) => key },
        '../../../shared/vault-chat.ts': { isVaultSecretText: () => phase === 'private message', isOneTimeCodeText: () => true },
      }, { crypto: { randomUUID: () => 'local-fixture' } }).exports
      let resume!: () => void, reached!: () => void
      const gate = new Promise<void>(resolve => { resume = resolve })
      const waiting = new Promise<void>(resolve => { reached = resolve })
      const pause = async () => { reached(); await gate }
      const idle = { close: noop, onStatus: noop, on: noop, connect: noop }
      let original = 0, replacement = 0
      const onReady = ['before send', 'conversation', 'private message', 'code'].includes(phase)
      store.attachClient({ ...idle,
        waitForReady: async () => { if (onReady) await pause(); return true },
        post: async () => {
          original++
          if (!onReady) await pause()
          if (phase === 'retry') throw new Error('offline')
          if (phase === 'legacy fallback') throw Object.assign(new Error('unsupported'), { status: 404 })
          return { messageId: 'stored', conversationId: 'old' }
        },
      })
      const payload = { text: 'fixture', images: [] }
      const pending = phase === 'code' ? store.sendCode('old', 'fixture', 'wait')
        : phase === 'conversation' || phase === 'private message' ? store.sendMessage('old', payload)
        : store.sendRoutedMessage('old', payload)
      await waiting
      store.detachClient()
      const record = async () => { replacement++; return { messageId: 'other' } }
      store.attachClient({ ...idle, waitForReady: async () => true, post: record, signed: record })
      resume()
      const result = await pending.catch(() => false)
      assert.equal(replacement, 0, 'pending work stays with its original base')
      assert.equal(original, onReady ? 0 : 1)
      assert.equal(typeof result === 'object' ? result.ok : result, false)
      assert.deepEqual(Object.keys(store.getState().messages), [], 'an old response must not refill the new chat')
      if (phase === 'retry') {
        assert.equal((await store.sendRoutedMessage('new', { text: 'new message', images: [] })).ok, true)
        assert.equal(replacement, 1, 'a new message uses the new pairing')
      }
      store.detachClient()
    })
  }
})
