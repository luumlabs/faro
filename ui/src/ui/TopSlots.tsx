import { createContext, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/*
 * The bar at the top is one row for the whole app: the three places in its middle and, at its sides, what belongs to
 * the place in front (in Faro: which conversation this is, at the left; the lamp of the model, at the right). A place
 * says what goes there with <TopSlot>; the frame (App.tsx) owns where it is drawn, so the Mac's window can still be
 * dragged by the rest of the bar and nothing of a place sits under a drag region.
 */

export interface TopSlots {
  /** At the left, after the window's buttons: what this place is showing. */
  context: HTMLElement | null
  /** At the right, before the gear: this place's own small tools. */
  tools: HTMLElement | null
}

export const TopSlotsContext = createContext<TopSlots>({ context: null, tools: null })

/** Draws its children in the bar while `shown` (a place that is not in front leaves the bar to the one that is). */
export function TopSlot({ where, shown = true, children }: { where: keyof TopSlots; shown?: boolean; children: ReactNode }) {
  const slot = useContext(TopSlotsContext)[where]
  return shown && slot ? createPortal(children, slot) : null
}
