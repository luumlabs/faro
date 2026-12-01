/*
 * How few words a message has, counted the way the platform's word breaker breaks each language (a sentence in Chinese
 * is not one word): for the one question that asks it, whether what she wrote can only be a go-ahead
 * (agents/runtime.ts goesOnWith). Where a language writes no spaces (Japanese, Thai) that breaker also splits endings
 * and particles into words of their own, so a polite phrase there counts for more than it sounds.
 */

const WORD_BREAKS = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'word' }) : undefined

/** Even three words of the longest kind are not this long: past it there is nothing to count, and no reason to read through a long paste. */
const FEW_CHARS = 200

/** Whether `text` is between one and `max` words. */
export function fewWords(text: string, max: number): boolean {
  const said = String(text ?? '').trim()
  if (!said || said.length > FEW_CHARS) return false
  if (!WORD_BREAKS) return said.split(/\s+/).length <= max
  let words = 0
  for (const piece of WORD_BREAKS.segment(said)) if (piece.isWordLike && ++words > max) return false
  // A sign on its own («👍», «?») has no word in it and still says something: it counts as one.
  return true
}
