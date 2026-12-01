import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { OVERLAID, overlayLive } from '../src/api/state-overlay.ts'

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

test('Ola 3: state-overlay covers computer.control and code.waiting without clobbering live holds', () => {
  assert.ok(OVERLAID.has('computer.control'))
  assert.ok(OVERLAID.has('code.waiting'))
  const out = overlayLive(
    { approvals: [], running: {}, control: {}, macHeld: null, codes: {} },
    [
      { type: 'computer.control', sessionKey: 'c1', holder: 'person' },
      { type: 'code.waiting', conversationId: 'c1', wait: { id: 'w1', kind: 'field', surface: 'browser', place: 'bank.example', looking: false, since: 1 } },
    ],
    (a) => a,
    () => false,
  )
  assert.equal(out.macHeld, 'c1')
  assert.equal(out.codes?.c1?.id, 'w1')
  const cleared = overlayLive(
    out,
    [
      { type: 'computer.control', sessionKey: 'c1', holder: 'agent' },
      { type: 'code.waiting', conversationId: 'c1', wait: null },
    ],
    (a) => a,
    () => false,
  )
  assert.equal(cleared.macHeld, null)
  assert.equal(cleared.codes?.c1, undefined)
})

test('Ola 3: clientEpoch rebinds media, live and private hooks', () => {
  const store = read('api/store.ts')
  assert.match(store, /clientEpoch: number/)
  assert.match(read('chat/hooks.ts'), /\[id, again, clientEpoch\]/)
  assert.match(read('chat/Live.tsx'), /\[sessionKey, clientEpoch\]/)
  assert.match(read('chat/Private.tsx'), /\[conversationId, clientEpoch\]/)
  assert.match(read('finanzas/useBanking.ts'), /\[version, online, epoch, load\]/)
})

test('Ola 3: Faro.tsx guards branch switches, startNew 404 fallback, and scopes wasRunning to conversation id', () => {
  const faro = read('views/Faro.tsx')
  assert.match(faro, /if \(shownId\.current === origin && !focused && attempt\.current === viewAtSend\)/)
  assert.match(faro, /err instanceof ApiError && err\.status === 404/)
  assert.match(faro, /prev\.id === id && prev\.running && !running/)
})

test('Ola 3: voice.ts checks cancellation after ctx.resume() and applies anti-aliasing filter', () => {
  const voice = read('api/voice.ts')
  assert.match(voice, /await this\.ctx\.resume\(\)\.catch\(\(\) => undefined\)\n\s+if \(this\.ended\)/)
  assert.match(voice, /Hamming-windowed sinc/)
})

test('Ola 3: mobile .sheet opaque with close button, .waiting above overlays, and Safe boundaries around modals', () => {
  const chatCss = read('styles/chat.css')
  assert.match(chatCss, /\.sheet-close/)
  assert.match(read('chat/Sessions.tsx'), /className="sheet-close"/)
  assert.match(read('styles/bitacora.css'), /\.waiting \{[\s\S]*?z-index: 90;/)
  assert.match(read('App.tsx'), /<Safe reset=\{settingsJump\} fallback=\{null\}>\s*<Ajustes/)
  assert.match(read('ui/Safe.tsx'), /componentDidCatch/)
})
