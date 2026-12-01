/*
 * A row of pages that slides sideways (a deck's slides, the pictures of the viewer): where it is and where a key
 * takes it (ui/test/carousel.test.ts). The sliding itself is the browser's own scrolling, with its own inertia:
 * nothing here moves anything.
 */

/** The page a strip is at: the one whose left edge is nearest to where it has scrolled. */
export function pageAt(scrollLeft: number, pageWidth: number, count: number): number {
  if (!(pageWidth > 0) || count <= 0) return 0
  return Math.max(0, Math.min(count - 1, Math.round(scrollLeft / pageWidth)))
}

/** Where a key takes the strip from `index`: the arrows one page, Home and End the ends; undefined for any other key. */
export function pageForKey(key: string, index: number, count: number): number | undefined {
  const last = Math.max(0, count - 1)
  switch (key) {
    case 'ArrowRight':
    case 'PageDown':
      return Math.min(last, index + 1)
    case 'ArrowLeft':
    case 'PageUp':
      return Math.max(0, index - 1)
    case 'Home':
      return 0
    case 'End':
      return last
    default:
      return undefined
  }
}

/** Pages are told by dots while they are few, and by «3 / 24» beyond that. */
export const DOTS_MAX = 10
