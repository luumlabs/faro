import type { FakeWindow } from './dom.ts'

/*
 * What the interface asks of its window besides elements (support/dom.ts has those): the theme and what her system
 * prefers (`matchMedia`), the box a scrolling parent has (`getComputedStyle`), frames and timers of the window itself,
 * and the observer of changes. Nothing moves and nothing is measured: a frame is a timer and nothing matches.
 */

const asks = {
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  getComputedStyle: () => ({ getPropertyValue: () => '', overflowX: 'visible', overflowY: 'visible' }),
  requestAnimationFrame: (f: () => void) => setTimeout(f, 0),
  cancelAnimationFrame: (n: ReturnType<typeof setTimeout>) => clearTimeout(n),
  setTimeout: globalThis.setTimeout.bind(globalThis),
  clearTimeout: globalThis.clearTimeout.bind(globalThis),
}

/** The window of the fake page (and the global scope, where the interface also asks) answers those. */
export function withWindowAsks(page: { window: FakeWindow }): void {
  Object.assign(globalThis, asks)
  Object.assign(page.window, asks)
  Object.assign(globalThis, { MutationObserver: class { observe() {} disconnect() {} } })
}
