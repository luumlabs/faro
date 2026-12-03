import test from 'node:test'
import assert from 'node:assert/strict'
import { act, createElement, createRef, type ElementType } from 'react'
import { FakeElement, FakeEvent, installDom, type EventInit } from './support/dom.ts'
import { withFields, typeInto } from './support/fields.ts'
import { load } from './support/render.ts'

for (const mobile of [false, true]) test(`the ${mobile ? 'iOS/iPadOS' : 'Mac'} composer edits dictation before an explicit send, cancels capture and rejects late transcripts`, async () => {
  const dom = installDom()
  withFields(dom)
  Object.assign(FakeElement.prototype, { setSelectionRange() {} })
  Object.assign(dom.window, { setTimeout, clearTimeout })
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, requestAnimationFrame: (fn: () => void) => setTimeout(fn, 0) })
  const saved = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v), removeItem: (k: string) => saved.delete(k) } })
  Object.assign(globalThis, { location: new URL('http://localhost/') })
  const { createRoot } = await import('react-dom/client')
  const host = dom.document.createElement('div')
  dom.document.body.appendChild(host)
  const root = createRoot(host as unknown as Element)
  const ref = createRef<{ fill(text: string): void }>()
  const sent: { text: string; spoken: boolean }[] = []
  const voice = { opened: 0, cancelled: 0, uploads: 0, awaitingPermission: false, transcript: () => Promise.resolve('mapas de papel') }
  Object.assign(globalThis, { __testFaroVoice: voice })
  const { Composer } = await load<{ Composer: ElementType }>('src/chat/Composer.tsx', {
    'api/platform.ts': `export const mobileLayout = ${mobile}, platform = '${mobile ? 'mobile' : 'web'}', haptic = async () => {}, openExternal = async () => {}`,
    'api/store.ts': "export const getState = () => ({ codes: {}, conn: 'online' }), useStore = fn => fn(getState()), api = () => ({})",
    'api/voice.ts': `
      const voice = globalThis.__testFaroVoice
      export class Recorder {
        get awaitingPermission() { return voice.awaitingPermission }
        async start() { voice.opened++ }
        stop() { return {audio:'AAEC',seconds:2} }
        cancel() { voice.cancelled++ }
      }
      export const stopSpeaking = () => {}
      export const transcribe = async () => { voice.uploads++; return voice.transcript() }
    `,
  })
  const show = (conversationId: string) => act(async () => root.render(createElement(Composer, {
    ref, conversationId, incognito: false, agentName: 'Faro', running: false, locked: false,
    onSend: async ({ text }: { text: string }, spoken: boolean) => { sent.push({ text, spoken }); return true }, onStop() {},
  })))
  const mic = () => host.querySelector('button[aria-pressed]')!
  const input = () => host.querySelector('textarea') as FakeElement & { value?: string; defaultValue?: string }
  const written = () => input().value ?? input().defaultValue ?? ''
  const fire = (el: FakeElement, type: string, init: EventInit = {}) => act(async () => { el.dispatchEvent(new FakeEvent(type, { bubbles: true, ...init })) })
  const press = (type: string, at: number) => fire(mic(), type, { pointerId: 1, timeStamp: at })
  const click = (detail: number) => fire(mic(), 'click', { detail })
  const tap = async (at: number) => { await press('pointerdown', at); await press('pointerup', at + 35); await click(1) }
  try {
    await show('chat-a')
    await act(async () => ref.current!.fill('Quiero'))
    await tap(100)
    await tap(230)
    assert.equal(voice.opened, 1)
    assert.equal(voice.uploads, 1)
    assert.equal(written(), 'Quiero mapas de papel')
    assert.deepEqual(sent, [])
    await act(async () => typeInto(input(), 'Quiero mapas de papel azul'))
    if (mobile) {
      await fire(input(), 'keydown', { key: 'Enter' })
      assert.deepEqual(sent, [], 'the mobile return key keeps editing the draft')
      await fire(host.querySelector('form')!, 'submit')
    } else await fire(input(), 'keydown', { key: 'Enter' })
    assert.deepEqual(sent, [{ text: 'Quiero mapas de papel azul', spoken: true }])

    await press('pointerdown', 1000); await press('pointercancel', 1710); await click(1)
    assert.equal(voice.uploads, 1)
    assert.equal(voice.opened, 1 + 1)
    voice.awaitingPermission = true
    await tap(2000)
    assert.equal(voice.uploads, 1)
    voice.awaitingPermission = false
    await press('pointerdown', 3000); await press('pointerup', 3700); await click(1)
    assert.equal(voice.uploads, 2)
    assert.equal(written(), 'mapas de papel')
    Object.assign(input(), { selectionStart: 0, selectionEnd: 'mapas de papel'.length, value: 'mapas de papel' })
    await fire(input(), 'beforeinput')
    await act(async () => typeInto(input(), 'mapas de cobre'))
    await fire(input(), 'keydown', { key: 'Enter', metaKey: mobile })
    assert.deepEqual(sent.at(-1), { text: 'mapas de cobre', spoken: false })

    let release!: (s: string) => void
    voice.transcript = () => new Promise<string>(r => { release = r })
    await click(0); await click(0)
    await show('chat-b'); await show('chat-a')
    await act(async () => release('respuesta ya cancelada'))
    assert.equal(written(), '')
    assert.equal(sent.length, 2)
    voice.transcript = () => Promise.resolve('…')
    await click(0); await click(0)
    assert.equal(written(), '')
    assert.equal(sent.length, 2)
    voice.transcript = () => Promise.resolve('Mi contraseña es secreto123')
    await act(async () => ref.current!.fill('Borrador anterior'))
    await click(0); await click(0)
    assert.equal(written(), 'Borrador anterior')
    assert.equal(sent.length, 2)

    await click(0)
    const cancel = host.querySelector('form')!.querySelector('button')!
    cancel.focus()
    await fire(cancel, 'click', { detail: 0 })
    assert.equal(dom.document.activeElement, mic())
    await click(0)
    await act(async () => dom.window.dispatchEvent(new FakeEvent('keydown', { key: 'Escape' })))
    assert.equal(dom.document.activeElement, mic())
    assert.equal(written(), 'Borrador anterior')

    // Leaving the surface cancels the take without moving focus from another control.
    await click(0)
    const outside = dom.document.createElement('button')
    dom.document.body.appendChild(outside)
    outside.focus()
    await act(async () => dom.window.dispatchEvent(new FakeEvent('pagehide')))
    assert.equal(dom.document.activeElement, outside)
    assert.equal(sent.length, 2)
  } finally {
    await act(async () => root.unmount())
    dom.remove()
    delete (globalThis as any).__testFaroVoice
  }
})
