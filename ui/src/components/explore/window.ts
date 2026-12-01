/*
 * Zooming a chart along one axis (Finanzas §4.6, critica.md §3.3): which stretch of the domain is in view. Pure
 * numbers in the domain's own units (category indices, days); the caller rounds what it draws.
 */

/** A stretch of the domain in view, from ≤ to. */
export interface Window {
  from: number
  to: number
}

const span = (w: Window) => w.to - w.from

/** Slides `w` back inside `bounds` without changing its size (or fits it, when it is larger). */
function inside(w: Window, bounds: Window): Window {
  const size = Math.min(span(w), span(bounds))
  let from = w.from
  if (from < bounds.from) from = bounds.from
  if (from + size > bounds.to) from = bounds.to - size
  return { from, to: from + size }
}

/**
 * Zooms by `factor` (> 1 closer, < 1 further) keeping the point `at` where it is on screen; never narrower than
 * `minSpan`, never wider than `bounds`.
 */
export function zoomAround(w: Window, at: number, factor: number, bounds: Window, minSpan: number): Window {
  const total = span(bounds)
  if (!(factor > 0) || !(total > 0)) return { ...bounds }
  const before = span(w) > 0 ? span(w) : total
  const size = Math.min(total, Math.max(Math.min(minSpan, total), before / factor))
  const k = Math.min(1, Math.max(0, (at - w.from) / before))
  return inside({ from: at - k * size, to: at - k * size + size }, bounds)
}

/** Moves the window by `delta` in domain units, stopping at the bounds. */
export function panBy(w: Window, delta: number, bounds: Window): Window {
  return inside({ from: w.from + delta, to: w.to + delta }, bounds)
}

/** The window that shows `a`…`b` (with `pad` on each side), at least `minSpan` wide, centred on it. */
export function fitRange(a: number, b: number, bounds: Window, minSpan: number, pad = 0): Window {
  const lo = Math.min(a, b) - pad
  const hi = Math.max(a, b) + pad
  const size = Math.min(span(bounds), Math.max(minSpan, hi - lo))
  const mid = (lo + hi) / 2
  return inside({ from: mid - size / 2, to: mid + size / 2 }, bounds)
}

/** Part of the way from `a` to `b` (k from 0 to 1): what an animated zoom shows between two windows. */
export function between(a: Window, b: Window, k: number): Window {
  const t = Math.min(1, Math.max(0, k))
  return { from: a.from + (b.from - a.from) * t, to: a.to + (b.to - a.to) * t }
}
