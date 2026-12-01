/*
 * What Faro learned, as the Bitácora's bubble shows it (ui/Learned.tsx). Pure, so its rules can be tested
 * (ui/test/lo-que-aprendi.test.ts): what the server says is read with care, and the words the chat starts from when
 * she wants to talk about it are hers to finish.
 */

export interface LearnedSaid {
  /** Each thing learned, in the words it is kept in. */
  items: { id: string; text: string }[]
  /** How many more there are than the ones shown. */
  more: number
  /** Her profile, when rewriting it is all that was done. */
  profile?: string
}

/** `/api/today/learned`, read: only sentences with words, a count that is a count. */
export function readLearned(raw: unknown): LearnedSaid {
  const r = (raw ?? {}) as { items?: unknown; more?: unknown; profile?: unknown }
  const items = (Array.isArray(r.items) ? r.items : []).flatMap((x: any) => (typeof x?.id === 'string' && typeof x?.text === 'string' && x.text.trim() ? [{ id: x.id, text: x.text.trim() }] : []))
  const more = typeof r.more === 'number' && Number.isFinite(r.more) && r.more > 0 ? Math.floor(r.more) : 0
  const profile = typeof r.profile === 'string' ? r.profile.trim() : ''
  return { items, more, ...(profile ? { profile } : {}) }
}

/** Whether there is anything to show (and so to talk about). */
export const hasLearned = (said: LearnedSaid) => said.items.length > 0 || !!said.profile

/** How many things are quoted in the field at most: more would bury what she wants to say. */
export const TALK_QUOTES = 6

/**
 * The words the field starts with when she touches «Hablar sobre esto»: what it is about, quoted, and the caret
 * after it for her to say what she wants. Nothing is sent: she finishes the sentence.
 */
export function talkWords(said: LearnedSaid, words: { about: string; profile: string }): string {
  if (said.items.length) return `${words.about}\n${said.items.slice(0, TALK_QUOTES).map((i) => `«${i.text}»`).join('\n')}\n`
  return said.profile ? `${words.profile} ` : ''
}

/** A bubble is closed, open while the pointer rests on its line (it goes when the pointer does), or kept open by a touch. */
export type Bubble = 'closed' | 'resting' | 'kept'

/** What a touch or a click on the line does: it keeps the bubble open, or closes the one it had kept. */
export const touched = (b: Bubble): Bubble => (b === 'kept' ? 'closed' : 'kept')
/** The pointer came to rest on the line: it opens, unless a touch already decided. */
export const rested = (b: Bubble): Bubble => (b === 'closed' ? 'resting' : b)
/** The pointer left the line and its bubble: only one opened by resting goes. */
export const left = (b: Bubble): Bubble => (b === 'resting' ? 'closed' : b)
