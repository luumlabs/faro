/**
 * Shared types and liveness constants for non-blocking Browser & Mac handoffs (C2 / UI C6).
 *
 * Handoffs let a person hold a browser tab or Mac control for 2FA, CAPTCHAs, or live control
 * without freezing unrelated conversations or hanging indefinitely when forgotten.
 */

/** Age without activity (ms) after which an active handoff is flagged as `stale` for UI banners. */
export const HANDOFF_STALE_MS = 10 * 60_000

/**
 * Age (ms) of a Mac hold nobody touched after which it is given back, only once the helper says she has been away for
 * `HANDOFF_USER_AWAY_SECONDS`: never while she may be using the Mac, whatever its age.
 */
export const HANDOFF_IDLE_EXPIRE_MS = 15 * 60_000

/**
 * Inactivity age (ms) after which a forgotten browser handoff is released without claiming completion. Her input reaches
 * that hidden window only through the live view, which touches the hold; a Mac hold never ends by its age alone.
 */
export const HANDOFF_EXPIRE_MS = 30 * 60_000

/** Seconds without her keyboard, mouse or trackpad at the Mac (as the helper tells it) after which she counts as away. */
export const HANDOFF_USER_AWAY_SECONDS = 60

/** Control surface holding a human handoff. */
export type HandoffSurface = 'browser' | 'mac'

/** How a held control session is returned to the agent: `'done'` (confirmed) or `'release'` (cancel/yield cleanly). */
export type HandoffReturnMode = 'done' | 'release'

/** Public view of a Mac control hold (overlay `mac_handoff` or live view `take`). */
export type NativeControlView = {
  conversationId: string
  agentId?: string
  controlId?: string
  owner?: string
  reason: 'handoff' | 'person'
  waiting: boolean
  why?: string
  app?: string
  since: number
  lastActivityAt: number
  idleMs: number
  stale: boolean
}

/** Unified active handoff entry exposed on `/api/state`, `/api/handoffs`, and WebSocket events for UI C6 banners. */
export type ActiveHandoff = {
  surface: HandoffSurface
  conversationId: string
  agentId?: string
  controlId?: string
  reason: 'handoff' | 'person'
  waiting: boolean
  why?: string
  app?: string
  site?: string
  newSite?: boolean
  since: number
  lastActivityAt: number
  idleMs: number
  stale: boolean
  canReturn: boolean
  canRelease: boolean
}

/** Milliseconds elapsed since the last recorded activity on a handoff. */
export function handoffIdleMs(lastActivityAt: number, now = Date.now()): number {
  return Math.max(0, now - lastActivityAt)
}

/** Whether a handoff has passed the stale visibility threshold (`HANDOFF_STALE_MS`). */
export function isHandoffStale(lastActivityAt: number, now = Date.now()): boolean {
  return handoffIdleMs(lastActivityAt, now) >= HANDOFF_STALE_MS
}
