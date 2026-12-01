import { createContext, useContext } from 'react'

/*
 * What a chart knows about the place it is drawn in, without anyone passing it down: in the conversation, on a slide
 * of a deck, or seen large over the whole window. A finger on a slide belongs first to the deck (a sideways swipe
 * goes to the next slide), and what is seen large has the whole window to itself: what draws and explores a chart
 * reads this to know which (chat/Deck.tsx and chat/plot/Large.tsx say it; nothing reads it yet). Which message the
 * visual came in is chat/context.ts.
 */

/** Where a chart is: in the conversation's column, on a slide (in the chat or seen large), or itself seen large. */
export type PlotPlace = 'chat' | 'deck' | 'large'

export interface PlotEnv {
  where: PlotPlace
  /** It has just arrived and draws itself in. False until something says what arrived moments ago. */
  fresh: boolean
  /** How much larger than in the conversation it is drawn: 1 until a view drawn larger says otherwise. */
  scale: number
}

/** In the conversation: the default, where nobody says otherwise. */
export const IN_CHAT: PlotEnv = { where: 'chat', fresh: false, scale: 1 }
/** On a slide, in the strip of a deck (chat/Deck.tsx), whether the deck is in the conversation or seen large. */
export const IN_DECK: PlotEnv = { where: 'deck', fresh: false, scale: 1 }
/** Seen large, over the whole window (chat/plot/Large.tsx); a deck inside it puts its slides back `IN_DECK`. */
export const IN_LARGE: PlotEnv = { where: 'large', fresh: false, scale: 1 }

export const PlotContext = createContext<PlotEnv>(IN_CHAT)

export const usePlotEnv = (): PlotEnv => useContext(PlotContext)
