import { createContext, useContext } from 'react'

/*
 * Which message a visual came in. The conversation (chat/Thread.tsx) sets it once around every visual, so what is
 * drawn inside never needs it passed down: the reader and her references name a card by this message, and only what
 * arrived moments ago draws itself in. `Visual` takes no new property for it.
 */

export interface VisualMessage {
  /** The tool message that showed the visual. */
  id: string
  /** When it arrived (ISO 8601). */
  createdAt: string
}

/** Outside a conversation (Finanzas, a page of samples) there is none. */
export const VisualContext = createContext<VisualMessage | undefined>(undefined)

export const useVisualMessage = (): VisualMessage | undefined => useContext(VisualContext)
