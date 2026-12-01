/*
 * One vocabulary of gestures for every chart of the app (docs/visual/critica.md §3.2): what a mouse, a pen and a
 * finger mean, decided once, with the thresholds named once. Pure: events in, at most one reading out; no DOM, no
 * timers (the caller sends a `tick` when a finger has been held still long enough to arm).
 *
 *              fine pointer (Mac, iPad trackpad)   finger (iPhone, iPad)                          keyboard
 *   read       hover                               drag sideways; in a deck strip, hold then drag  (state.ts)
 *   pick       click                               tap (< 260 ms, < 6 px)
 *   stretch    drag with the button down           two fingers (never inside a deck strip)
 *   zoom/all   double click on the stretch / empty double tap on the stretch / empty
 */

export const GESTURE = { slop: 6, tapMs: 260, doubleMs: 320, armMs: 320, pressMs: 450, hapticMs: 40 } as const

/** Where the chart is: it decides what a finger may take from the page around it. */
export type Where = 'page' | 'chat' | 'deck' | 'large'
export type Pointer = 'mouse' | 'touch' | 'pen'

export interface GestureEvent {
  type: 'down' | 'move' | 'up' | 'cancel' | 'leave' | 'tick'
  id: number
  x: number
  y: number
  t: number
  pointer: Pointer
  /** The buttons held (1 = primary); a pen that only hovers has 0. */
  buttons: number
}

export type GestureOut =
  | { kind: 'read'; x: number; y: number }
  | { kind: 'leave' }
  | { kind: 'scroll' }
  | { kind: 'pick'; x: number; y: number }
  | { kind: 'double'; x: number; y: number }
  | { kind: 'range'; x0: number; x1: number; done: boolean }

type Mode =
  /** Nothing in play. */
  | 'idle'
  /** A mouse or a pen passing over. */
  | 'hover'
  /** A mouse button down, not moved yet. */
  | 'press'
  /** A mouse dragging a stretch. */
  | 'drag'
  /** A finger down, not decided yet. */
  | 'down'
  /** A finger reading (sideways, or held still and armed). */
  | 'read'
  /** The page's (or the strip's) to move: nothing more until every finger is up. */
  | 'scroll'
  /** Two fingers marking a stretch. */
  | 'two'
  /** A stretch of two fingers ended: wait for the rest of the hand to go. */
  | 'over'

export interface GestureState {
  mode: Mode
  /** Where and when the gesture began (the first finger, or the mouse button). */
  start?: { id: number; x: number; y: number; t: number }
  /** Fingers (and a pen in contact) down, by pointer id. */
  touches: Readonly<Record<number, { x: number; y: number }>>
  /** The last tap, for a double one: where, and when it ended. */
  tap?: { x: number; y: number; t: number }
}

export const IDLE: GestureState = { mode: 'idle', touches: {} }

const far = (a: { x: number; y: number }, b: { x: number; y: number }, d: number) => Math.hypot(a.x - b.x, a.y - b.y) > d
/** Two taps this close in place make a double one (a finger is not as exact as a cursor). */
const DOUBLE_PX = GESTURE.slop * 4

function tapped(s: GestureState, e: GestureEvent, rest: Partial<GestureState>): { state: GestureState; out: GestureOut } {
  const start = s.start ?? e
  const double = !!s.tap && start.t - s.tap.t <= GESTURE.doubleMs && !far(s.tap, e, DOUBLE_PX)
  return {
    state: { ...s, ...rest, tap: double ? undefined : { x: e.x, y: e.y, t: e.t } },
    out: double ? { kind: 'double', x: e.x, y: e.y } : { kind: 'pick', x: e.x, y: e.y },
  }
}

function without(touches: GestureState['touches'], id: number): GestureState['touches'] {
  const next = { ...touches }
  delete next[id]
  return next
}

function two(touches: GestureState['touches']): GestureOut | null {
  const xs = Object.values(touches).map((p) => p.x)
  if (xs.length < 2) return null
  return { kind: 'range', x0: Math.min(...xs), x1: Math.max(...xs), done: false }
}

function mouse(s: GestureState, e: GestureEvent): { state: GestureState; out: GestureOut | null } {
  switch (e.type) {
    case 'down':
      if (!(e.buttons & 1)) return { state: s, out: null }
      return { state: { ...s, mode: 'press', start: { id: e.id, x: e.x, y: e.y, t: e.t } }, out: { kind: 'read', x: e.x, y: e.y } }
    case 'move':
      if (s.mode === 'press' && s.start) {
        if (!far(s.start, e, GESTURE.slop)) return { state: s, out: { kind: 'read', x: e.x, y: e.y } }
        return { state: { ...s, mode: 'drag', tap: undefined }, out: { kind: 'range', x0: s.start.x, x1: e.x, done: false } }
      }
      if (s.mode === 'drag' && s.start) return { state: s, out: { kind: 'range', x0: s.start.x, x1: e.x, done: false } }
      // A button held from outside the chart is someone else's drag.
      if (e.buttons) return { state: s, out: null }
      return { state: { ...s, mode: 'hover' }, out: { kind: 'read', x: e.x, y: e.y } }
    case 'up':
      if (s.mode === 'press') return tapped(s, e, { mode: 'hover', start: undefined })
      if (s.mode === 'drag' && s.start) return { state: { ...s, mode: 'hover', start: undefined }, out: { kind: 'range', x0: s.start.x, x1: e.x, done: true } }
      return { state: s, out: null }
    case 'leave':
      // While a button is down the pointer is captured: leaving is not letting go.
      if (s.mode === 'press' || s.mode === 'drag') return { state: s, out: null }
      return { state: { ...IDLE, tap: s.tap }, out: s.mode === 'hover' ? { kind: 'leave' } : null }
    case 'cancel':
      return { state: { ...IDLE }, out: { kind: 'leave' } }
    case 'tick':
      return { state: s, out: null }
  }
}

function finger(s: GestureState, e: GestureEvent, where: Where): { state: GestureState; out: GestureOut | null } {
  const inPlay = e.id in s.touches
  switch (e.type) {
    case 'down': {
      const touches = { ...s.touches, [e.id]: { x: e.x, y: e.y } }
      if (s.mode === 'idle' || s.mode === 'hover' || !Object.keys(s.touches).length) {
        return { state: { mode: 'down', start: { id: e.id, x: e.x, y: e.y, t: e.t }, touches, tap: s.tap }, out: null }
      }
      // A second finger marks a stretch; inside a deck strip two fingers are the strip's, never a stretch.
      if ((s.mode === 'down' || s.mode === 'read') && where !== 'deck' && Object.keys(s.touches).length === 1) {
        return { state: { ...s, mode: 'two', touches, tap: undefined }, out: two(touches) }
      }
      return { state: { ...s, touches }, out: null }
    }
    case 'move': {
      if (!inPlay) return { state: s, out: null }
      const touches = { ...s.touches, [e.id]: { x: e.x, y: e.y } }
      const next = { ...s, touches }
      if (s.mode === 'two') return { state: next, out: two(touches) }
      if (!s.start || e.id !== s.start.id) return { state: next, out: null }
      if (s.mode === 'read') return { state: next, out: { kind: 'read', x: e.x, y: e.y } }
      if (s.mode !== 'down') return { state: next, out: null }
      // The moment is set against the arming moment, not as a difference: (t + 320) − t can come out 319.999… once
      // the sum crosses a power of two, and a tick sent for the arming moment would then never arm.
      const held = e.t >= s.start.t + GESTURE.armMs
      if (!far(s.start, e, GESTURE.slop)) return held ? { state: { ...next, mode: 'read', tap: undefined }, out: { kind: 'read', x: e.x, y: e.y } } : { state: next, out: null }
      // It moved. Sideways reads; up and down is the page's. In a deck strip, only a held finger reads: a quick
      // swipe there turns the slide.
      const sideways = Math.abs(e.x - s.start.x) >= Math.abs(e.y - s.start.y)
      const reads = where === 'deck' ? held : held || sideways
      return reads ? { state: { ...next, mode: 'read', tap: undefined }, out: { kind: 'read', x: e.x, y: e.y } } : { state: { ...next, mode: 'scroll', tap: undefined }, out: { kind: 'scroll' } }
    }
    case 'tick': {
      // Held still long enough: the light comes on under the finger (and, in a deck, the strip stops being moved).
      if (s.mode !== 'down' || !s.start || e.t < s.start.t + GESTURE.armMs) return { state: s, out: null }
      const at = s.touches[s.start.id] ?? s.start
      return { state: { ...s, mode: 'read', tap: undefined }, out: { kind: 'read', x: at.x, y: at.y } }
    }
    case 'up': {
      if (!inPlay) return { state: s, out: null }
      const touches = without(s.touches, e.id)
      const rest = Object.keys(touches).length
      if (s.mode === 'down' && s.start && e.id === s.start.id) {
        if (e.t - s.start.t < GESTURE.tapMs && !far(s.start, e, GESTURE.slop)) return tapped(s, e, { mode: rest ? 'scroll' : 'idle', start: undefined, touches })
        return { state: { mode: rest ? 'scroll' : 'idle', touches }, out: null }
      }
      if (s.mode === 'read' && s.start && e.id === s.start.id) return { state: { mode: rest ? 'scroll' : 'idle', touches }, out: { kind: 'leave' } }
      if (s.mode === 'two') {
        const out = two(s.touches)
        return { state: { mode: rest ? 'over' : 'idle', touches }, out: out && out.kind === 'range' ? { ...out, done: true } : null }
      }
      return { state: { ...s, mode: rest ? s.mode : 'idle', touches, start: rest ? s.start : undefined }, out: null }
    }
    case 'cancel': {
      // The browser took the gesture (the page scrolls, the strip turns): what was being read goes.
      const touches = without(s.touches, e.id)
      const rest = Object.keys(touches).length
      const mode: Mode = rest ? (s.mode === 'two' ? 'over' : 'scroll') : 'idle'
      if (s.mode === 'two') {
        const out = two(s.touches)
        return { state: { mode, touches }, out: out && out.kind === 'range' ? { ...out, done: true } : null }
      }
      return { state: { mode, touches, tap: s.tap }, out: s.mode === 'read' ? { kind: 'leave' } : null }
    }
    case 'leave':
      // A finger's pointer leaves after it lifts: it says nothing new.
      return { state: s, out: null }
  }
}

/** One step of the gesture: the next state and what, if anything, it means. */
export function gesture(s: GestureState, e: GestureEvent, where: Where): { state: GestureState; out: GestureOut | null } {
  if (e.pointer === 'mouse') return mouse(s, e)
  // A pen passing over (not touching) lights like a cursor; on the glass it is a finger.
  if (e.pointer === 'pen' && !(e.id in s.touches) && e.type !== 'down' && !e.buttons) {
    if (e.type === 'move') return { state: { ...s, mode: 'hover' }, out: { kind: 'read', x: e.x, y: e.y } }
    if (e.type === 'leave' && s.mode === 'hover') return { state: { ...IDLE, tap: s.tap }, out: { kind: 'leave' } }
    return { state: s, out: null }
  }
  return finger(s, e, where)
}

/**
 * The tap the hand feels when the reading passes to another datum: once per new datum, never closer than `minMs`
 * (the bridge to the phone's engine is asynchronous; 25 a second is plenty). A datum skipped too fast is not
 * remembered, so the one the finger stops on is still felt.
 */
export function hapticGate(minMs: number = GESTURE.hapticMs): (index: number, now: number) => boolean {
  let last: number | undefined
  let at = -Infinity
  return (index, now) => {
    if (index === last || now - at < minMs) return false
    last = index
    at = now
    return true
  }
}
