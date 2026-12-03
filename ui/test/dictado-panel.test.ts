import test from 'node:test'
import assert from 'node:assert/strict'
import { act, createElement, type ElementType } from 'react'
import { FakeElement, FakeEvent, installDom } from './support/dom.ts'
import { withFields } from './support/fields.ts'
import { load } from './support/render.ts'

test('explicit cancellation restores the Quick field and Escape rejects a pending transcript without hiding the panel', async () => {
  const dom = installDom()
  withFields(dom)
  Object.assign(dom.document, { hasFocus: () => false })
  Object.assign(FakeElement.prototype, { setSelectionRange() {} })
  let hidden = 0
  Object.assign(dom.window, { faroDesktop: { quickHide: () => { hidden++ } } })
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, location: new URL('http://localhost/') })
  Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null, setItem: () => {} }, configurable: true })
  let resolve!: (text: string) => void
  const transcript = new Promise<string>(r => { resolve = r })
  Object.assign(globalThis, { __quickDictation: transcript })
  const host = dom.document.createElement('div')
  dom.document.body.appendChild(host)
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(host as unknown as Element)
  try {
    const { Quick } = await load<{ Quick: ElementType }>('src/views/Quick.tsx', {
      'api/platform.ts': `
        export const resolveConnection = async () => null, platform = 'desktop'
        export const FaroSecure = {}, openExternal = () => {}, biometricError = () => {}
        export const autonomySigningMessage = () => {}, ruleDeleteSigningMessage = () => {}
      `,
      'api/asks.ts': 'export const loadAsks = () => {}, pendingNow = () => false',
      'api/store.ts': `
        export const getState = () => ({ agents: [{ id: 'test', name: 'Faro', role: 'main' }], ready: true, conn: 'online' })
        export const useStore = pick => pick(getState())
        export const hasClient = () => false
        const unused = () => { throw Error('Unexpected connection during local dictation') }
        export const api = () => ({ get: async () => ({ id: 'test-chat' }) })
        export { unused as attachClient, unused as dropLocal, unused as loadMessages,
          unused as needsLoad, unused as sendRoutedMessage, unused as steerQueuedMessage, unused as setState }
      `,
      'api/voice.ts': `
        export class Recorder {
          awaitingPermission = false
          async start() {}
          stop() { return { audio: 'AA==', seconds: 1 } }
          cancel() {}
        }
        export const transcribe = () => globalThis.__quickDictation
      `,
    })
    await act(async () => root.render(createElement(Quick)))
    const field = host.querySelector('input')!
    const mic = host.querySelector('button[aria-pressed]')!
    const click = (el: FakeElement) => act(async () => { el.dispatchEvent(new FakeEvent('click', { bubbles: true, detail: 0 })) })
    const escape = () => act(async () => { dom.window.dispatchEvent(new FakeEvent('keydown', { key: 'Escape' })) })
    await click(mic)
    const cancel = host.querySelector('button[aria-label="Cancelar"]') ?? host.querySelector('button[aria-label="Cancel"]')
    assert.ok(cancel)
    cancel.focus()
    await click(cancel)
    assert.equal(dom.document.activeElement, field)
    await click(mic)
    await click(mic)
    await escape()
    assert.equal(hidden, 0)
    assert.equal(dom.document.activeElement, field)
    await act(async () => resolve('frase de prueba'))
    assert.ok(!(field as FakeElement & { value?: string }).value)
    await escape()
    assert.equal(hidden, 1)
  } finally {
    await act(async () => root.unmount())
    dom.remove()
    delete (globalThis as Record<string, unknown>).__quickDictation
  }
})
