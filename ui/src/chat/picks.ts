import { useSyncExternalStore } from 'react'
import type { PickedCard } from '../components/chat/refs.ts'

/*
 * The cards she has picked in the conversation on screen (docs/visual/diseno-articulos.md §1.3): from one visual or
 * from several, at most eight. Kept in memory only, never stored: changing conversation lets them go
 * (views/Faro.tsx). The cards read it to draw their ring, the tray (chat/Tray.tsx) to say how many and what to do.
 */

/** A picked card: how the Mac names it (its visual's message and its number) and what its chip and thumbnail show. */
export interface Pick extends PickedCard {
  image?: string
}

export const PICK_MAX = 8

export interface PickState {
  list: readonly Pick[]
  /** How many times one more than the limit was asked for: each one shows the sentence that says the limit. */
  refused: number
}

export type PickAction = { t: 'toggle'; pick: Pick } | { t: 'range'; picks: readonly Pick[] } | { t: 'none' }

export const EMPTY_PICKS: PickState = { list: [], refused: 0 }

const same = (a: Pick, message: string, ref: number) => a.message === message && a.ref === ref

/** Whether a card is among the picked. */
export const pickedIn = (list: readonly Pick[], message: string, ref: number): boolean => list.some((p) => same(p, message, ref))

/** Picking a card, letting it go, picking a stretch of a row, or letting all go. Pure (tested). */
export function reducePicks(s: PickState, a: PickAction): PickState {
  switch (a.t) {
    case 'toggle': {
      if (pickedIn(s.list, a.pick.message, a.pick.ref)) return { ...s, list: s.list.filter((p) => !same(p, a.pick.message, a.pick.ref)) }
      if (s.list.length >= PICK_MAX) return { ...s, refused: s.refused + 1 }
      return { ...s, list: [...s.list, a.pick] }
    }
    case 'range': {
      const more = a.picks.filter((p, i) => !pickedIn(s.list, p.message, p.ref) && a.picks.findIndex((q) => same(q, p.message, p.ref)) === i)
      const room = PICK_MAX - s.list.length
      return { list: [...s.list, ...more.slice(0, Math.max(0, room))], refused: more.length > room ? s.refused + 1 : s.refused }
    }
    case 'none':
      return s.list.length ? { ...s, list: [] } : s
  }
}

let state: PickState = EMPTY_PICKS
const listeners = new Set<() => void>()
function dispatch(a: PickAction) {
  const next = reducePicks(state, a)
  if (next === state) return
  state = next
  for (const l of listeners) l()
}
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

/** What is picked now, for a component that draws it. */
export const usePicks = (): PickState => useSyncExternalStore(subscribe, () => state)
/** What is picked now, outside React. */
export const picksNow = (): PickState => state

/** Picks a card (1), or lets it go (−1); 0 when eight are picked already and it is not one of them. */
export function togglePick(p: Pick): 1 | -1 | 0 {
  const was = state.list.length
  dispatch({ t: 'toggle', pick: p })
  return state.list.length > was ? 1 : state.list.length < was ? -1 : 0
}
export const pickRange = (picks: readonly Pick[]) => dispatch({ t: 'range', picks })
export const clearPicks = () => dispatch({ t: 'none' })
