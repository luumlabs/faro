import type { WebContents } from 'electron'
import type { RemoteKey } from './remote-input'

export type NativeInput = Parameters<WebContents['sendInputEvent']>[0]

/** Translate Electron's native mouse events, already expressed in this CDP frame's CSS coordinates. */
export function nativeChildMouseEvent(event: NativeInput): Record<string, unknown> {
  if (!('x' in event) || !Number.isFinite(event.x) || !Number.isFinite(event.y)) throw new Error('native_frame_input_invalid')
  const types: Record<string, string> = { mouseMove: 'mouseMoved', mouseDown: 'mousePressed', mouseUp: 'mouseReleased', mouseWheel: 'mouseWheel' }
  const type = types[event.type]
  if (!type) throw new Error('native_frame_input_unsupported')
  const keys: Record<string, number> = { alt: 1, control: 2, ctrl: 2, meta: 4, command: 4, cmd: 4, shift: 8 }
  const names = (event.modifiers ?? []).map(value => value.toLowerCase())
  const modifiers = names.reduce((mask, value) => mask | (keys[value] ?? 0), 0)
  const buttons = names.includes('leftbuttondown') || event.type === 'mouseDown' && event.button === 'left' ? 1
    : names.includes('rightbuttondown') || event.type === 'mouseDown' && event.button === 'right' ? 2 : 0
  const wheel = event.type === 'mouseWheel' && 'deltaX' in event && 'deltaY' in event ? { deltaX: -(event.deltaX ?? 0), deltaY: -(event.deltaY ?? 0) } : undefined
  if (wheel && (!Number.isFinite(wheel.deltaX) || !Number.isFinite(wheel.deltaY))) throw new Error('native_frame_input_invalid')
  return { type, x: event.x, y: event.y, modifiers, buttons,
    ...('button' in event && event.button ? { button: event.button } : {}),
    ...('clickCount' in event && event.clickCount !== undefined ? { clickCount: event.clickCount } : {}),
    // Electron wheel deltas follow the finger; CDP's deltas follow the scroll offset.
    ...wheel,
  }
}

/** Dispatch synchronously; only the acknowledgement is asynchronous. A timeout never resends input. */
export function sendNativeChildInput(wc: WebContents, sessionId: string, event: NativeInput, assertCurrent: () => void, timeoutMs = 1500): Promise<unknown> {
  const params = nativeChildMouseEvent(event)
  return sendCommand(wc, sessionId, 'Input.dispatchMouseEvent', params, assertCurrent, timeoutMs)
}

export interface NativeChildKeyEvent { type: 'keyDown' | 'keyUp'; key: string; code: string; windowsVirtualKeyCode: number; modifiers: number; text?: string; unmodifiedText?: string }

/** Modifiers are event flags, never separate persistent modifier presses. Printable keys stay in their Down. */
export function nativeChildKeyEvents(key: RemoteKey, shift = false, meta = false): NativeChildKeyEvent[] {
  const codes: Record<RemoteKey, number> = { Backspace: 8, Tab: 9, Enter: 13, Escape: 27, Space: 32, PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46 }
  const windowsVirtualKeyCode = codes[key]
  if (!windowsVirtualKeyCode) throw new Error('native_frame_key_invalid')
  const common = { key: key === 'Space' ? ' ' : key, code: key, windowsVirtualKeyCode, modifiers: (shift ? 8 : 0) | (meta ? 4 : 0) }
  const text = !meta && (key === 'Enter' ? '\r' : key === 'Space' ? ' ' : undefined)
  return [{ type: 'keyDown', ...common, ...(text ? { text, unmodifiedText: text } : {}) }, { type: 'keyUp', ...common }]
}

export function sendNativeChildKey(wc: WebContents, sessionId: string, event: NativeChildKeyEvent, assertCurrent: () => void): Promise<unknown> {
  return sendCommand(wc, sessionId, 'Input.dispatchKeyEvent', { ...event }, assertCurrent)
}

export function insertNativeChildText(wc: WebContents, sessionId: string, text: string, assertCurrent: () => void): Promise<unknown> {
  if (!text || text.length > 4000) throw new Error('native_frame_text_invalid')
  return sendCommand(wc, sessionId, 'Input.insertText', { text }, assertCurrent)
}

function sendCommand(wc: WebContents, sessionId: string, method: string, params: Record<string, unknown>, assertCurrent: () => void, timeoutMs = 1500): Promise<unknown> {
  if (!sessionId) throw new Error('native_frame_session_missing')
  assertCurrent()
  const acknowledgement = wc.debugger.sendCommand(method, params, sessionId)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('native_frame_input_ack_timeout')), timeoutMs)
    timer.unref?.()
    acknowledgement.then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
  })
}
