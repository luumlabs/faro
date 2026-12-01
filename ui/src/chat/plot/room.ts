import { useEffect, useState } from 'react'

/*
 * How much of the window a chart seen large has to itself: its height, less the title above it and the paper round it
 * (diseno-visuales.md §1.7). Only a chart that sizes itself to the view asks (a gauge: a dial of a fifth of a column's
 * width would leave the lower half of the window blank); anywhere else there is no such room and it is undefined.
 */

/** The paper and the title that stand between the top of the window and a large chart, and the bottom padding, in px. */
const AROUND = 120

const read = () => (typeof window === 'undefined' ? undefined : Math.max(0, window.innerHeight - AROUND))

export function useRoom(on: boolean): number | undefined {
  const [room, setRoom] = useState<number | undefined>(on ? read() : undefined)
  useEffect(() => {
    if (!on) {
      setRoom(undefined)
      return
    }
    const set = () => setRoom(read())
    set()
    window.addEventListener('resize', set)
    return () => window.removeEventListener('resize', set)
  }, [on])
  return on ? room : undefined
}

/**
 * A phone: the width the styles call a phone's (`max-width: 720px`), touched with a finger. A Mac's narrow window keeps
 * the art's letter, read with a pointer at a desk; a phone in her hand reads nothing under 13 px.
 */
const PHONE = '(max-width: 720px) and (pointer: coarse)'

const narrow = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(PHONE).matches

/** Whether the window is a phone's; asked only where it changes something (`on`). */
export function usePhone(on: boolean): boolean {
  const [phone, setPhone] = useState(() => on && narrow())
  useEffect(() => {
    if (!on || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia(PHONE)
    const set = () => setPhone(query.matches)
    set()
    query.addEventListener?.('change', set)
    return () => query.removeEventListener?.('change', set)
  }, [on])
  return on && phone
}
