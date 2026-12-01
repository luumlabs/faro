/*
 * Who holds each agent's browser window, as the server says it (server/src/services/bridge.ts is the one source of
 * truth): the list in /api/state replaces what an app had each time it connects, and `browser.control` events keep
 * it current. «Te toca» for the browser is read from here only — a browser_handoff call waiting on her right now —
 * never guessed from old messages, so a handback an app missed cannot leave it showing.
 *
 * Also the live view's small pure helpers (tested in ui/test/browser-control.test.ts): where a tap on a frame lands
 * on the page, and what the phone's keyboard typed.
 */

export type ControlReason = 'handoff' | 'person'

export interface ControlEntry {
  holder: 'person'
  controlId?: string
  /** The agent handed it over, or she took it herself from the live picture. */
  reason: ControlReason
  /** A browser_handoff call waits on her now («Te toca»). */
  waiting: boolean
  /** What the agent needs her to do, in its own sentence. */
  why?: string
  /** The page's site when it was handed over. */
  site?: string
  /** That site is new to Faro and was reached after reading something from outside: the card says so. */
  newSite?: true
  since: number
}

const REASONS = new Set(['handoff', 'person'])

function entry(c: any): ControlEntry | undefined {
  if (!c || typeof c.sessionKey !== 'string' || c.holder !== 'person') return undefined
  return {
    holder: 'person',
    ...(typeof c.controlId === 'string' ? { controlId: c.controlId } : {}),
    reason: REASONS.has(c.reason) ? c.reason : 'person',
    waiting: c.waiting === true,
    ...(typeof c.why === 'string' && c.why.trim() ? { why: c.why.trim() } : {}),
    ...(typeof c.site === 'string' && c.site ? { site: c.site } : {}),
    ...(c.newSite === true ? { newSite: true as const } : {}),
    since: typeof c.since === 'number' ? c.since : Date.now(),
  }
}

/** The server's list (/api/state → browser.control), as the app keeps it: by conversation. */
export function controlFrom(list: unknown): Record<string, ControlEntry> {
  const out: Record<string, ControlEntry> = {}
  if (!Array.isArray(list)) return out
  for (const c of list) {
    const e = entry(c)
    if (e) out[c.sessionKey] = e
  }
  return out
}

/** One `browser.control` event: she holds it now (with why), or it went back to the agent. */
export function applyControl(control: Record<string, ControlEntry>, e: any): Record<string, ControlEntry> {
  if (!e || typeof e.sessionKey !== 'string') return control
  const next = { ...control }
  const held = entry(e)
  if (held) next[e.sessionKey] = held
  else delete next[e.sessionKey]
  return next
}

/**
 * «Te toca» in the agent's browser: while a browser_handoff call waits on her, and after its short wait ended the
 * agent's turn while she still holds the window it handed over (her «Listo, sigue» continues it: services/handoff.ts).
 * Never for a window she took herself.
 */
export function browserHandoff(control: Record<string, ControlEntry>, conversationId: string): { where: 'browser'; reason?: string; site?: string } | undefined {
  const c = control[conversationId]
  if (!c || !(c.waiting || c.reason === 'handoff')) return undefined
  return { where: 'browser', ...(c.why ? { reason: c.why } : {}), ...(c.site ? { site: c.site } : {}) }
}

/** Who drives the window: she does (and why: «te toca» while the agent waits), or nobody said. */
export function heldWhy(control: Record<string, ControlEntry>, conversationId: string): 'handoff' | 'person' | undefined {
  const c = control[conversationId]
  if (!c) return undefined
  return c.waiting ? 'handoff' : c.reason
}

// ── The live view ──

/** A tap, not a pan nor a long press: what takes the page on the phone when she does not hold it yet. */
export function isTap(moved: number, ms: number): boolean {
  return moved <= 8 && ms < 500
}

/**
 * Where a pointer at (clientX, clientY) lands on the page, as fractions of its viewport (0–1), for an image of
 * `natural` size drawn into `box` with object-fit: contain, top-centered. Outside the drawn picture: undefined.
 */
export function pointOn(box: { left: number; top: number; width: number; height: number }, natural: { width: number; height: number }, clientX: number, clientY: number): { x: number; y: number } | undefined {
  if (!natural.width || !natural.height || !box.width || !box.height) return undefined
  const scale = Math.min(box.width / natural.width, box.height / natural.height)
  const w = natural.width * scale
  const h = natural.height * scale
  const left = box.left + (box.width - w) / 2
  const top = box.top
  const x = (clientX - left) / w
  const y = (clientY - top) / h
  if (x < 0 || y < 0 || x > 1 || y > 1) return undefined
  return { x: Math.round(x * 10000) / 10000, y: Math.round(y * 10000) / 10000 }
}

/** Whether a point (fractions) is on one of the page's text fields (`edit`: [left, top, width, height] each). */
export function onTextField(edit: number[][] | undefined, p: { x: number; y: number }): boolean {
  return !!edit?.some(([l, t, w, h]) => p.x >= l! - 0.01 && p.x <= l! + w! + 0.01 && p.y >= t! - 0.005 && p.y <= t! + h! + 0.005)
}

/**
 * The phone's keyboard types into a hidden field that always holds one space (so Backspace has something to
 * delete); after each change, what was typed (or how many characters were deleted) goes to the page and the
 * field holds its space again.
 */
export const SENTINEL = ' '
export function typedDiff(value: string): { text: string; back: number } {
  if (value === SENTINEL) return { text: '', back: 0 }
  if (value.startsWith(SENTINEL)) return { text: value.slice(SENTINEL.length), back: 0 }
  if (value.length < SENTINEL.length || value === '') return { text: '', back: SENTINEL.length - value.length }
  // The space was selected and replaced (select-all, a suggestion): all of it is new.
  return { text: value, back: 0 }
}

/** The page's keyboard kind → the hidden field's attributes, so iOS offers the right keys and autofill. */
export function fieldFor(kind: string | undefined): { type: 'text' | 'password'; inputMode: 'text' | 'email' | 'tel' | 'numeric' | 'url' | 'search'; autoComplete: string } {
  switch (kind) {
    case 'password':
      return { type: 'password', inputMode: 'text', autoComplete: 'current-password' }
    case 'otp':
      return { type: 'text', inputMode: 'numeric', autoComplete: 'one-time-code' }
    case 'email':
      return { type: 'text', inputMode: 'email', autoComplete: 'email' }
    case 'tel':
      return { type: 'text', inputMode: 'tel', autoComplete: 'tel' }
    case 'number':
      return { type: 'text', inputMode: 'numeric', autoComplete: 'off' }
    case 'url':
      return { type: 'text', inputMode: 'url', autoComplete: 'off' }
    case 'search':
      return { type: 'text', inputMode: 'search', autoComplete: 'off' }
    default:
      return { type: 'text', inputMode: 'text', autoComplete: 'off' }
  }
}

/** A site as it is named: «www.telegram.org» → «telegram.org» (without www). */
export function siteOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    const h = new URL(url).hostname.replace(/^www\./, '')
    return h || undefined
  } catch {
    return undefined
  }
}
