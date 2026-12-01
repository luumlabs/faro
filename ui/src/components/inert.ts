/*
 * One `inert` for the whole app (contract C10 of docs/auditoria-ui/plan.md). A layer that takes the screen (a
 * sheet, a frame dialog, the iPhone's live view) makes everything outside it inert while it is open: VoiceOver and
 * Tab stay inside it (`aria-modal` alone is not enough in WebKit).
 *
 * Layers open and close in any order, so `inert` is counted per element: an element stays inert while at least
 * one open layer asked for it, and only the last one to close gives it back. An element that was already inert
 * before any layer touched it (the folded «.ws-more» of the work sheet) is never counted nor given back.
 *
 * The counting is pure (InertLedger, tested without a DOM in ui/test/inert.test.ts); `useInertOutside` in
 * components/common.tsx applies it to the page.
 */

/** Only the foremost modal handles global keys; a picture viewer can sit above a large deck. */
export function topModal(layer: Element | null): boolean {
  return !!layer && [...document.querySelectorAll('[data-modal]')].at(-1) === layer
}

export class InertLedger<T> {
  private counts = new Map<T, number>()

  /**
   * A layer opens over `outside`. `alreadyInert(el)` says whether the element is inert right now. Returns the
   * elements to set inert now, and `release` for when the layer closes: it returns the elements no open layer
   * holds any more (give them back). Calling `release` again does nothing.
   */
  acquire(outside: Iterable<T>, alreadyInert: (el: T) => boolean): { set: T[]; release: () => T[] } {
    const held: T[] = []
    const set: T[] = []
    for (const el of outside) {
      if (held.includes(el)) continue
      const n = this.counts.get(el) ?? 0
      // Inert by someone else (not by a layer): leave it alone, now and when this layer closes.
      if (n === 0 && alreadyInert(el)) continue
      this.counts.set(el, n + 1)
      held.push(el)
      if (n === 0) set.push(el)
    }
    let released = false
    const release = () => {
      if (released) return []
      released = true
      const clear: T[] = []
      for (const el of held) {
        const n = this.counts.get(el)
        if (!n) continue
        if (n === 1) {
          this.counts.delete(el)
          clear.push(el)
        } else this.counts.set(el, n - 1)
      }
      return clear
    }
    return { set, release }
  }

  /** How many open layers hold an element (0 when none). */
  count(el: T): number {
    return this.counts.get(el) ?? 0
  }
}

/** Elements a layer never makes inert: live regions (toasts must still be heard) and what is not content. */
const SKIP = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'LINK', 'META'])

/**
 * Everything outside `target`: at each level from `target` up to <body>, the siblings that do not contain it.
 * That covers the rest of #root and every portal on <body>.
 */
export function outsideOf(target: Element): Element[] {
  const out: Element[] = []
  let node: Element | null = target
  while (node && node !== document.body && node.parentElement) {
    const parent: Element = node.parentElement
    for (const sib of Array.from(parent.children)) {
      if (sib === node || SKIP.has(sib.tagName) || sib.hasAttribute('aria-live')) continue
      out.push(sib)
    }
    node = parent
  }
  return out
}

const ledger = new InertLedger<Element>()

/** Makes everything outside `target` inert; returns the function that gives it back. */
export function holdInertOutside(target: Element): () => void {
  const { set, release } = ledger.acquire(outsideOf(target), (el) => el.hasAttribute('inert'))
  for (const el of set) el.setAttribute('inert', '')
  return () => {
    for (const el of release()) el.removeAttribute('inert')
  }
}
