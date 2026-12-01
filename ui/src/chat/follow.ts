import { createContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { followsEnd, HER_INPUT_MS, keepsPlace, LOOSE_MS } from '../components/chat/turn.ts'

/*
 * How the conversation follows its last words. Layout work only; the rule of when to let go is turn.ts `followsEnd`
 * (proved in ui/test/seguir-final.test.ts).
 *
 *  - Following. While she has not scrolled up, the end stays in view: whenever the content or the room for it
 *    changes size (a ResizeObserver sees it before the frame is painted), the scroll goes to the end. Never on a
 *    timer, so words arriving sixty times a second move the page at most once per frame.
 *  - Only her input lets go: a wheel, a finger, PageUp/↑/Home, the scroll bar. Content growing or shrinking under
 *    the end is not her.
 *  - The floor. While Faro works and she is at the end, a few lines that fold (words that turned out to be a note
 *    fold into the line) do not make the page shorter under her: a tail after the last row keeps their place, and
 *    the next words fill it. Anything bigger, what she folds herself (the steps she had opened) and a picture that
 *    goes away (its browser, the Mac) are not kept a place for, nor is anything once the work is over: the tail
 *    takes the difference in the same frame, so nothing jumps, and closes slowly (a CSS transition). The page
 *    comes down; it never stays up over a blank. The rule is turn.ts `keepsPlace`.
 */

export interface Follow {
  /** Stop following (she opened something above the end). */
  letGo: () => void
  /** To the end now: at once, or with a smooth scroll («↓»). */
  toEnd: (smooth?: boolean) => void
  /** What is about to fold is not kept a place for, even at work: she folded it herself, or a picture went away. */
  release: () => void
}

export const FollowContext = createContext<Follow | null>(null)

const still = () => typeof document !== 'undefined' && ('still' in document.documentElement.dataset || matchMedia('(prefers-reduced-motion: reduce)').matches)

export function useFollowEnd({
  scroller,
  content,
  tail,
  hold,
  resetKey,
}: {
  scroller: RefObject<HTMLElement | null>
  /** The rows (without the tail). */
  content: RefObject<HTMLElement | null>
  tail: RefObject<HTMLElement | null>
  /** Faro is at work: the page keeps its height under her. */
  hold: boolean
  /** A new conversation (or its first messages): start at the end again. */
  resetKey: string
}): { atEnd: boolean; follow: Follow; onScroll: () => void; herInput: () => void } {
  const stick = useRef(true)
  const lastTop = useRef(0)
  const input = useRef(0)
  const floor = useRef(0)
  /** Until when what folds is let go of even at work (turn.ts LOOSE_MS). */
  const loose = useRef(0)
  const holding = useRef(hold)
  holding.current = hold
  const [atEnd, setAtEnd] = useState(true)

  const closing = useRef(0)
  const settle = useCallback(() => {
    const el = scroller.current
    const rows = content.current
    const end = tail.current
    if (!el || !rows) {
      // No rows on screen (the first page, a conversation still loading): no place to keep either.
      if (end) end.style.height = '0px'
      return
    }
    const natural = rows.offsetHeight
    const setTail = (height: number, slowly: boolean) => {
      if (!end) return
      end.style.transition = slowly ? '' : 'none'
      end.style.height = `${Math.max(0, height)}px`
    }
    if (!stick.current) {
      // She is reading above: nothing to hold, and where the end is does not matter to her.
      cancelAnimationFrame(closing.current)
      floor.current = natural
      setTail(0, false)
      setAtEnd(el.scrollHeight - el.scrollTop - el.clientHeight < 80)
      return
    }
    const now = performance.now()
    const next = keepsPlace({ floor: floor.current, natural, working: holding.current, loose: now < loose.current })
    floor.current = next.floor
    if (next.tail !== undefined) {
      // The tail takes what folded in this frame, so nothing above jumps down…
      cancelAnimationFrame(closing.current)
      setTail(next.tail, false)
      if (next.close) {
        // …and then closes slowly (the stylesheet's transition), left alone until it has.
        loose.current = Math.max(loose.current, now + LOOSE_MS)
        closing.current = requestAnimationFrame(() => setTail(0, true))
      }
    }
    el.scrollTop = el.scrollHeight
    lastTop.current = el.scrollTop
  }, [scroller, content, tail])
  useEffect(() => () => cancelAnimationFrame(closing.current), [])

  // Another conversation: at its end, with no floor left from the one before.
  useLayoutEffect(() => {
    stick.current = true
    floor.current = 0
    setAtEnd(true)
    settle()
  }, [resetKey, settle])

  // The work ended (or began): the floor is let go of, or starts from where the page is.
  useLayoutEffect(() => {
    settle()
  }, [hold, settle])

  useEffect(() => {
    const el = scroller.current
    const rows = content.current
    if (!el || !rows || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(settle)
    ro.observe(rows)
    ro.observe(el)
    return () => ro.disconnect()
  }, [scroller, content, settle, resetKey])

  const onScroll = useCallback(() => {
    const el = scroller.current
    if (!el) return
    // The thread scrolls only vertically; snap back if a selection drag on WebKit/Chromium nudges horizontal scroll.
    if (el.scrollLeft !== 0) el.scrollLeft = 0
    const top = el.scrollTop
    const gap = el.scrollHeight - top - el.clientHeight
    const next = followsEnd({ stuck: stick.current, gap, top, lastTop: lastTop.current, hers: performance.now() - input.current < HER_INPUT_MS })
    lastTop.current = top
    stick.current = next
    setAtEnd(next || gap < 80)
  }, [scroller])

  const herInput = useCallback(() => {
    input.current = performance.now()
  }, [])

  const follow = useMemo<Follow>(
    () => ({
      letGo: () => {
        stick.current = false
      },
      toEnd: (smooth = false) => {
        const el = scroller.current
        if (!el) return
        stick.current = true
        setAtEnd(true)
        if (smooth && !still()) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
        else el.scrollTop = el.scrollHeight
      },
      release: () => {
        loose.current = performance.now() + LOOSE_MS
      },
    }),
    [scroller],
  )
  return { atEnd, follow, onScroll, herInput }
}
