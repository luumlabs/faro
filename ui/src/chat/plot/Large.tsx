import { useEffect, useRef, type MouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { holdInertOutside, topModal } from '../../components/inert.ts'
import { IN_LARGE, PlotContext } from './context.ts'

/** WebKit can activate a button by touch without focusing it. Remember the actual opener in both views. */
export function openFromButton(open: () => void) {
  return (event: MouseEvent<HTMLButtonElement>) => {
    event.currentTarget.focus({ preventScroll: true })
    open()
  }
}

/*
 * Something of the conversation seen large: over the whole window, in a layer of its own, with everything behind it
 * out of reach (inert) while it is open. Esc puts it away, but only when it is the foremost layer (a picture opened
 * from a slide closes first) and only once what it holds has let go: it listens after them, in the bubble phase, and
 * leaves alone an Esc they spent (a chart lets go of its stretch, its picks and its light first, and says so with
 * preventDefault: explore/Explore.tsx). The focus goes to what it holds and, when it closes, back to where it was.
 *
 * It knows nothing of what it holds: `className` lays it out (a deck: `deck-large`, styles/deck.css) and `focus`
 * names what takes the focus when it opens.
 */
export function Large({ label, className, focus, onClose, children }: { label: string; className: string; focus: string; onClose: () => void; children: ReactNode }) {
  const layer = useRef<HTMLDivElement>(null)
  const done = useRef(onClose)
  done.current = onClose
  useEffect(() => {
    const el = layer.current
    const before = document.activeElement as HTMLElement | null
    const release = el ? holdInertOutside(el) : undefined
    el?.querySelector<HTMLElement>(focus)?.focus({ preventScroll: true })
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !topModal(el)) return
      e.preventDefault()
      done.current()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      release?.()
      before?.focus?.({ preventScroll: true })
    }
  }, [])
  return createPortal(
    // «vis»: the same letter and tables a visual has in the conversation.
    <div ref={layer} className={`${className} vis selectable`} role="dialog" aria-modal="true" aria-label={label} data-modal>
      <PlotContext value={IN_LARGE}>{children}</PlotContext>
    </div>,
    document.body,
  )
}
