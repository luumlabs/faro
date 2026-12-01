import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import * as quiet from '../src/api/quiet.ts'
import * as i18n from '../src/i18n/index.ts'
import { quickTranscribe } from '../src/components/quick.ts'

function hooks() {
  const slots: any[] = []
  let at = 0
  const effects: (() => void)[] = []
  const changed = (old: any[] | undefined, next: any[]) => !old || next.length !== old.length || next.some((v, i) => !Object.is(v, old[i]))
  const react = {
    useRef: (value: any) => (slots[at++] ??= { current: value }),
    useState: (initial: any) => {
      const n = at++
      slots[n] ??= { value: typeof initial === 'function' ? initial() : initial }
      return [slots[n].value, (value: any) => { slots[n].value = typeof value === 'function' ? value(slots[n].value) : value }]
    },
    useEffect: (f: () => any, deps: any[]) => {
      const n = at++
      if (changed(slots[n]?.deps, deps)) effects.push(() => { slots[n]?.cleanup?.(); slots[n] = { deps, cleanup: f() } })
    },
  }
  return { react, render: (f: () => any) => { at = 0; const result = f(); for (const effect of effects.splice(0)) effect(); return result }, unmount: () => slots.forEach((s) => s?.cleanup?.()) }
}
function load(file: string, dependencies: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const module = { exports: {} as any }
  const code = transformSync(readFileSync(new URL('../src/' + file, import.meta.url), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic', define: { 'import.meta.env.DEV': 'false' } }).code
  const jsx = (type: unknown, props: unknown) => ({ type, props })
  runInNewContext(code, { module, exports: module.exports, Date, setTimeout, clearTimeout, setInterval, clearInterval, require: (name: string) => name === 'react/jsx-runtime' ? { jsx, jsxs: jsx } : dependencies[name] ?? {}, ...globals })
  return module.exports
}
const settle = () => new Promise((r) => setImmediate(r))
function later<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}
function todayFixture() {
  const h = hooks()
  const state = { conn: 'online', versions: { activity: 0 }, approvals: [], running: {}, connectionEpoch: 1 }
  const asked: { path: string; answer: ReturnType<typeof later<any>> }[] = []
  const listeners = new Map<string, () => void>()
  const events = { addEventListener: (name: string, cb: () => void) => { listeners.set(name, cb) }, removeEventListener: (name: string) => { listeners.delete(name) } }
  const useToday = load('api/today.ts', { react: h.react, './quiet.ts': quiet, './store.ts': { useStore: (f: any) => f(state), api: () => ({ get: (path: string) => { const answer = later<any>(); asked.push({ path, answer }); return answer.promise } }) } }, { window: events, document: { ...events, visibilityState: 'visible' } }).useToday
  return { ...h, state, asked, listeners, draw: () => h.render(useToday) }
}

test('C080: a max-wait Today read applies even if another activity event arrives mid-flight', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] })
  const f = todayFixture()
  try {
    f.draw()
    f.asked[0]!.answer.resolve({ agenda: [], running: [], done: [], marker: 'old' })
    f.asked[1]!.answer.resolve({ failing: [] })
    await settle(); f.draw()
    for (let i = 0; i < 10; i++) { f.state.versions.activity++; f.draw(); t.mock.timers.tick(500) }
    const read = f.asked.filter((r) => r.path === '/api/today').at(-1)!
    assert.ok(f.asked.filter((r) => r.path === '/api/today').length >= 2)
    f.state.versions.activity++; f.draw()
    read.answer.resolve({ agenda: [], running: [], done: [], marker: 'new' })
    f.asked.filter((r) => r.path === '/api/health/parts').at(-1)!.answer.resolve({ failing: [{ id: 'new' }] })
    await settle()
    const shown = f.draw()
    assert.equal(shown.today.marker, 'new')
    assert.equal(shown.failing[0].id, 'new')
  } finally { f.unmount() }
})

test('C070: midnight and returning to the front refresh Today without an unrelated server event', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: new Date(2026, 10, 14, 23, 59, 30).getTime() })
  const f = todayFixture()
  try {
    f.draw()
    assert.equal(f.asked.length, 2)
    t.mock.timers.tick(60_000); f.draw()
    assert.equal(f.asked.length, 4, 'a new local date reads today and health immediately')
    f.listeners.get('focus')!(); f.draw()
    assert.equal(f.asked.length, 6, 'coming back catches up even without a date change')
  } finally { f.unmount() }
})

test('C070: the real Bitacora component derives labels from its minute clock', () => {
  let time = new Date(2026, 10, 14, 23, 0).getTime(), seen = 0
  const state = { settings: {}, approvals: [], asks: [], running: {} }
  const render = load('views/Bitacora.tsx', {
    react: { useState: (v: unknown) => [v, () => {}] },
    '../chat/hooks.ts': { useNow: (on: boolean, every: number) => { assert.equal(on, true); assert.equal(every, 60_000); return time } },
    '../api/store.ts': { useStore: (f: any) => f(state) },
    '../api/asks.ts': { pendingNow: () => true },
    '../api/today.ts': { ...load('api/today.ts', {}), useToday: () => ({ today: { agenda: [], running: [], done: [] }, failing: [], online: true }) },
    '../api/notifications.ts': { useTold: () => [] },
    '../components/approval-model.ts': { keyedApproval: () => [] },
    '../fmt.ts': { clock: () => '', dayMonth: () => '', weekday: () => '' },
    '../words.ts': { greeting: () => '', hora: (hour: number) => { seen = hour; return 'dia' } },
    '../i18n/index.ts': { t: (k: string) => k },
  }).Bitacora
  render({ onTalk() {} }); assert.equal(seen, new Date(time).getHours())
  time += 3_600_000
  render({ onTalk() {} }); assert.equal(seen, new Date(time).getHours())
})

test('C020: first Quick dictation resolves its current conversation before transcribing', async () => {
  const calls: string[] = []
  const current = async (agent: string) => { calls.push('current:' + agent); return { id: 'private-chat' } }
  const transcribe = async (_audio: string, id: string) => { assert.equal(id, 'private-chat'); calls.push('transcribe:' + id); return 'words' }
  assert.equal(await quickTranscribe('audio', undefined, 'main', current, transcribe), 'words')
  assert.deepEqual(calls, ['current:main', 'transcribe:private-chat'])
  calls.length = 0
  await quickTranscribe('audio', 'private-chat', 'main', current, transcribe)
  assert.deepEqual(calls, ['transcribe:private-chat'])
  await assert.rejects(() => quickTranscribe('audio', undefined, 'main', async () => { throw new Error('offline') }, transcribe))
  assert.deepEqual(calls, ['transcribe:private-chat'], 'failed context lookup never sends context-free audio')
  await assert.rejects(() => quickTranscribe('audio', undefined, 'main', current, transcribe, () => false))
  assert.deepEqual(calls, ['transcribe:private-chat', 'current:main'], 'leaving during context lookup does not upload the take')
})

test('C051: stable native codes always show the interface language, independent of the native message', () => {
  let language: 'en' | 'es' = 'en'
  const platform = load('api/platform.ts', { '@capacitor/core': { Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }, '../i18n/index.ts': { ...i18n, t: (key: any) => i18n.tIn(language, key) } }, { window: {}, location: { search: '' } })
  const codes = ['AUTH_FAILED', 'BIOMETRY_UNAVAILABLE', 'KEYCHAIN_ERROR', 'CRYPTO_ERROR', 'INVALID_ARGUMENT', 'USER_CANCEL', 'SIGN_FAILED', 'NO_KEY', 'UNKNOWN']
  try {
    for (const selected of ['en', 'es'] as const) {
      language = selected
      for (const code of codes) {
        const a = platform.biometricError({ code, message: 'Face ID no te reconoció. Error del llavero.' })
        const b = platform.biometricError({ code, message: 'Face ID did not recognize you. Keychain error.' })
        assert.equal(a.message, b.message, code)
        assert.equal(a.name, 'FaceIdError')
        assert.notEqual(a.message, 'Face ID no te reconoció. Error del llavero.')
        assert.notEqual(a.message, 'Face ID did not recognize you. Keychain error.')
      }
    }
  } finally { language = 'en' }
})

test('C072: a ready mobile session recovers a lost sign-in, while transient states and leaving do not reboot', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = hooks()
  let requests = 0
  let lost = false
  const page = new EventTarget()
  const document = Object.assign(page, { visibilityState: 'visible' })
  const listeners: { name: string; cb: (s: any) => void; removed: boolean }[] = []
  const useBoot = load('api/boot.ts', {
    react: h.react,
    './platform.ts': { platform: 'mobile', resolveConnection: async () => { requests++; if (lost) throw { tailnet: { state: 'needsLogin' } }; return { baseUrl: 'fake', token: 'test' } }, savedPairing: () => ({}), keychainClosed: () => false, resetTailnetPort: () => {},
      FaroTailscale: { status: async () => ({ state: lost ? 'needsLogin' : 'running' }), addListener: async (name: string, cb: (s: any) => void) => { const l = { name, cb, removed: false }; listeners.push(l); return { remove: () => { l.removed = true } } } } },
    './store.ts': { attachClient: () => {}, detachClient: () => {} },
    './client.ts': { FaroClient: class {} },
  }, { document }).useBoot
  try {
    h.render(useBoot); await settle()
    assert.equal(h.render(useBoot).phase, 'ready')
    const status = listeners.find((l) => l.name === 'status' && !l.removed)!
    assert.ok(status)
    status.cb({ state: 'NeedsLogin' }); t.mock.timers.tick(1000); status.cb({ state: 'running' }); t.mock.timers.tick(2000)
    await settle(); assert.equal(requests, 1)
    lost = true
    status.cb({ state: 'needsLogin' }); t.mock.timers.tick(1000); status.cb({ state: 'needsLogin' }); t.mock.timers.tick(1000)
    await settle()
    assert.equal(h.render(useBoot).phase, 'tailnet')
    assert.equal(requests, 2)
    // The native sign-in finished while the web view was asleep and delivered no event.
    lost = false
    page.dispatchEvent(new Event('visibilitychange'))
    page.dispatchEvent(new Event('visibilitychange'))
    await settle()
    assert.equal(h.render(useBoot).phase, 'ready')
    assert.equal(requests, 3)
    h.render(useBoot).leave()
    const before = requests
    status.cb({ state: 'needsLogin' }); t.mock.timers.tick(3000); await settle()
    assert.equal(requests, before)
  } finally { h.unmount() }
})

test('C138: the viewport allows magnification in the native web view', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
  const viewport = /<meta name="viewport" content="([^"]+)"/.exec(html)![1]!
  assert.doesNotMatch(viewport, /user-scalable=no|maximum-scale=1(?:,|$)/)
  assert.match(viewport, /initial-scale=1/)
})
