import { useLayoutEffect, useRef, useState, type RefObject } from 'react'

/*
 * The width a drawing has to draw in, in whole pixels: measured before the first paint, and again whenever its box
 * changes (the column, the window, a sheet seen large). The charts of the chat draw to this width, and Finanzas' will:
 * never to the window's, since `100vw` counts the Mac's scroll bar and the page would scroll sideways.
 */

/** The box to measure, and its width (0 until it has been measured). */
export function useWidth(): [RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => setWidth(Math.max(0, Math.floor(el.getBoundingClientRect().width)))
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [ref, width]
}
