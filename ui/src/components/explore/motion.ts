/*
 * What moves on its own, and when (critica.md §3.1: one «just arrived» for the three designs). Only what has just
 * arrived draws itself in; the history is already drawn. Kept in memory for as long as the app is open, never stored.
 */

/** A visual draws itself in only if its message is younger than this when it mounts. */
export const FRESH_MS = 30_000

const seen = new Set<string>()
const entered = new Set<string>()

/**
 * Whether a visual should draw itself in: its message arrived less than 30 s ago and it has not been drawn yet in
 * this session. Asking marks it drawn: opening an old conversation, or coming back to this one, shows it still.
 */
export function fresh(id: string, createdAt: string, now: number = Date.now()): boolean {
  if (seen.has(id)) return false
  seen.add(id)
  const at = Date.parse(createdAt)
  return Number.isFinite(at) && now - at < FRESH_MS
}

/** True the first time a name is asked for in this session (Money's charts enter once, not on every visit). */
export function firstTime(name: string): boolean {
  if (entered.has(name)) return false
  entered.add(name)
  return true
}

/** Still: `?still` (screenshots and tests) or her system asks for less motion. What JavaScript moves jumps to the end. */
export function stillNow(): boolean {
  if (typeof document === 'undefined') return true
  if (document.documentElement.hasAttribute('data-still')) return true
  try {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}
