import { ipcRenderer, webFrame } from 'electron'
import { CANCEL_SCREEN_POINT, CANCEL_CHILD_BOUNDARY } from './remote-pointer-protocol'

// Installed as a session frame preload, before page scripts, in the isolated world. It only
// remembers the target of one remote mouse press; no page text, field value or URL is read.
const CHANNEL = 'faro:remote-pointer'
const documentId = (() => {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  // randomUUID is absent on some HTTP origins; getRandomValues is available there too.
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 15) | 64
  bytes[8] = (bytes[8]! & 63) | 128
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
})()

// Only the isolated world exposes this opaque identity to our native hit-test bridge.
Object.defineProperty(globalThis, Symbol.for('faro.remotePointer.identity'), { value: Object.freeze({ frameToken: webFrame.frameToken, documentId }) })

type Press = { target: Node; pointerId: number; pointerType: string; clientX: number; clientY: number; screenX: number; screenY: number }
type Gesture = { token: string; point: { screenX: number; screenY: number }; childTerminal: boolean; press?: Press; armed: boolean; cancelPointerId?: number; completed: boolean; timer?: ReturnType<typeof setTimeout> }
let gesture: Gesture | undefined

function reply(op: 'prepared' | 'pressed' | 'armed' | 'released' | 'finished' | 'stale' | 'normal-released', token: string, pressed?: boolean) {
  ipcRenderer.send(CHANNEL, { op, token, documentId, ...(pressed === undefined ? {} : { pressed }) })
}

function clear() {
  if (gesture?.timer !== undefined) clearTimeout(gesture.timer)
  gesture = undefined
}

window.addEventListener('pointerdown', event => {
  const current = gesture
  if (!current || current.armed || current.completed || current.press || event.screenX !== current.point.screenX || event.screenY !== current.point.screenY || !event.isTrusted || event.button !== 0 || event.pointerType !== 'mouse' || !(event.target instanceof Node)) return
  current.press = { target: event.target, pointerId: event.pointerId, pointerType: event.pointerType, clientX: event.clientX, clientY: event.clientY, screenX: event.screenX, screenY: event.screenY }
  reply('pressed', current.token, true)
}, true)

for (const type of ['pointerup', 'mouseup', 'click', 'auxclick'] as const) {
  window.addEventListener(type, event => {
    const current = gesture
    if (!event.isTrusted || event.button !== 0) return
    // A same-process descendant of an OOPIF receives session coordinates minus its local offset. Only
    // a host-prepared child owner may recognize this unreachable region; coordinates alone never ACK it.
    const reserved = (event.screenX === CANCEL_SCREEN_POINT && event.screenY === CANCEL_SCREEN_POINT) ||
      (!!current?.childTerminal && !current.completed && event.clientX <= CANCEL_CHILD_BOUNDARY && event.clientY <= CANCEL_CHILD_BOUNDARY)
    if (reserved && !current?.armed) {
      // A queued terminal remains inert even if navigation replaced its original document.
      event.stopImmediatePropagation()
      if (type === 'click' || type === 'auxclick') event.preventDefault()
      return
    }
    if (!current) return
    if (type === 'pointerup' && (event as PointerEvent).pointerId !== (current.armed ? current.cancelPointerId : current.press?.pointerId)) return
    if (!current.armed || !reserved) {
      // Even while armed, a physical release belongs to the person and must reach the page.
      // Keep the reserved guard until its own terminal arrives, which may already be queued.
      if (type === 'pointerup') { current.press = undefined; reply('normal-released', current.token, false) }
      return
    }
    // Keep Chromium's mouse-up default handling: it clears native capture and pending clicks.
    // Only propagation of this cancelled terminal is suppressed. Its click cannot activate a site.
    event.stopImmediatePropagation()
    if (type === 'click' || type === 'auxclick') event.preventDefault()
    if (type !== 'mouseup' || current.timer !== undefined) return
    current.timer = setTimeout(() => {
      if (gesture !== current) return
      const press = current.press
      current.press = undefined
      current.armed = false
      current.completed = true
      current.timer = undefined
      try {
        if (press?.target.isConnected) press.target.dispatchEvent(new PointerEvent('pointercancel', {
          bubbles: true, composed: true, pointerId: press.pointerId, pointerType: press.pointerType,
          clientX: press.clientX, clientY: press.clientY, screenX: press.screenX, screenY: press.screenY,
          button: -1, buttons: 0,
        }))
      } finally {
        // The notification above is synthetic (isTrusted stays false). Native cancellation is
        // established by the real mouse-up, never by this notification or a bookkeeping flag.
        reply('released', current.token, false)
      }
    }, 0)
  }, true)
}

ipcRenderer.on(CHANNEL, (_event, message: unknown) => {
  if (!message || typeof message !== 'object') return
  const { op, token, documentId: expectedDocument, point, terminalMode } = message as { op?: unknown; token?: unknown; documentId?: unknown; point?: { screenX?: unknown; screenY?: unknown }; terminalMode?: unknown }
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(token)) return
  if (op !== 'prepare' && op !== 'cancel' && op !== 'finish' && op !== 'relinquish') return
  if (expectedDocument !== undefined && expectedDocument !== documentId) {
    if (op !== 'prepare') reply('stale', token)
    return
  }
  if (op === 'prepare') {
    if (!point || typeof point.screenX !== 'number' || typeof point.screenY !== 'number' || !Number.isFinite(point.screenX) || !Number.isFinite(point.screenY)) return
    // An unended gesture cannot be overwritten by another acquisition or a delayed message.
    if (gesture && gesture.token !== token && !gesture.completed) return
    if (!gesture || gesture.token !== token) gesture = { token, point: { screenX: point.screenX, screenY: point.screenY }, childTerminal: terminalMode === 'child-session', armed: false, completed: false }
    reply('prepared', token)
    return
  }
  if (!gesture || gesture.token !== token) return
  if (op === 'finish') {
    clear()
    reply('finished', token)
    return
  }
  if (op === 'relinquish') {
    if (expectedDocument !== documentId) return
    const press = gesture.press
    gesture.press = undefined; gesture.armed = false; gesture.completed = true
    if (press?.target.isConnected) press.target.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, composed: true, pointerId: press.pointerId, pointerType: press.pointerType, button: -1, buttons: 0 }))
    reply('released', token, false)
    return
  }
  // Cancellation always requires the exact document acknowledged by prepare.
  if (expectedDocument !== documentId) return
  if (gesture.press && !gesture.completed) { gesture.armed = true; gesture.cancelPointerId = gesture.press.pointerId }
  reply('armed', token, !!gesture.press && !gesture.completed)
})

window.addEventListener('pagehide', clear, true)
