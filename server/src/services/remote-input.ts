/*
 * The person's own taps and keys on an agent's browser window, from the live view on her iPhone or her Mac
 * (ui/src/chat/Live.tsx), on their way to the desktop (desktop/src/remote-input.ts does the same
 * checks again and turns them into real input). Only shapes listed here pass; coordinates are fractions of the
 * page's viewport (0–1), so a frame of any size maps onto the window as it is now. What she types is never logged,
 * stored or published: it goes from the socket straight to the desktop.
 */

export const KEYS = ['Enter', 'Backspace', 'Delete', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Space'] as const
export type RemoteKey = (typeof KEYS)[number]

export type RemoteInput =
  /** A tap (n = 2: a double tap). */
  | { t: 'tap'; x: number; y: number; n?: 2 }
  /** A long press: the page's context menu (a right click). */
  | { t: 'context'; x: number; y: number }
  /** A press-and-drag (a slider, a «slide to verify»): down, moves, up. */
  | { t: 'down' | 'move' | 'up'; x: number; y: number }
  | { t: 'cancel' }
  /** A finger pan: how far the page should scroll, in the page's own CSS pixels. */
  | { t: 'wheel'; x: number; y: number; dx: number; dy: number }
  | { t: 'text'; text: string }
  | { t: 'key'; key: RemoteKey; shift?: true; meta?: true }
  | { t: 'nav'; action: 'back' | 'forward' | 'reload' }

export const LIMITS = {
  /** Events in one message. */
  events: 32,
  /** Characters in one text event (a pasted password or code fits; a document does not). */
  text: 4000,
  /** A message from the app, raw. */
  bytes: 16 * 1024,
  /** Sustained events per second, and the burst on top (a quick swipe sends many). */
  perSecond: 60,
  burst: 120,
}

const frac = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, Math.round(v * 10000) / 10000)) : undefined)
const delta = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-4000, Math.min(4000, Math.round(v))) : 0)

/** The events that may go to the desktop, in order; anything else is dropped (never an error she sees). */
export function sanitizeInput(raw: unknown): RemoteInput[] {
  if (!Array.isArray(raw)) return []
  const out: RemoteInput[] = []
  for (const e of raw.slice(0, LIMITS.events)) {
    if (!e || typeof e !== 'object') continue
    const t = (e as any).t
    const x = frac((e as any).x)
    const y = frac((e as any).y)
    const at = x !== undefined && y !== undefined
    if (t === 'cancel') out.push({ t: 'cancel' })
    else if (t === 'tap' && at) out.push((e as any).n === 2 || (e as any).n > 2 ? { t, x, y, n: 2 } : { t, x, y })
    else if ((t === 'context' || t === 'down' || t === 'move' || t === 'up') && at) out.push({ t, x, y })
    else if (t === 'wheel' && at) out.push({ t, x, y, dx: delta((e as any).dx), dy: delta((e as any).dy) })
    else if (t === 'text' && typeof (e as any).text === 'string') {
      // Control characters other than tab never reach the page as text (Enter is a key of its own).
      const text = String((e as any).text).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
      if (text && text.length <= LIMITS.text) out.push({ t, text })
    } else if (t === 'key' && (KEYS as readonly string[]).includes((e as any).key)) {
      out.push({ t, key: (e as any).key, ...((e as any).shift === true ? { shift: true as const } : {}), ...((e as any).meta === true ? { meta: true as const } : {}) })
    } else if (t === 'nav' && ['back', 'forward', 'reload'].includes((e as any).action)) out.push({ t, action: (e as any).action })
  }
  return out
}

/** A token bucket: `take(n)` is false once she (or a stuck client) sends faster than a person can. */
export class Bucket {
  private tokens: number
  private at = Date.now()
  private perSecond: number
  private burst: number
  constructor(perSecond = LIMITS.perSecond, burst = LIMITS.burst) {
    this.perSecond = perSecond
    this.burst = burst
    this.tokens = burst
  }
  take(n = 1): boolean {
    const now = Date.now()
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.perSecond)
    this.at = now
    if (this.tokens < n) return false
    this.tokens -= n
    return true
  }
}

/** The phone's live view size, for the window while it drives: a phone-sized page, within sane bounds. */
export function sanitizeViewport(width: unknown, height: unknown): { width: number; height: number } | null {
  const w = Number(width)
  const h = Number(height)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  return { width: Math.round(Math.min(1280, Math.max(320, w))), height: Math.round(Math.min(1600, Math.max(240, h))) }
}
