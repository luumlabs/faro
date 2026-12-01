/*
 * An answer in parts, so that writing it does not redraw it (ui/test/prose.test.ts).
 *
 * While Faro writes, its words arrive some sixty times a second. Rendering the whole answer from Markdown each time
 * costs more the longer it gets, and replaces every node she may be reading or selecting. So an answer is cut into
 * parts at places where cutting changes nothing — a blank line between two top-level blocks — and each part is
 * rendered on its own: the parts already written keep their HTML (and their nodes), and only the last one grows.
 *
 * Two properties the screen relies on:
 *  - Stable: text that only grows never changes the parts before the last one. A cut is taken only once the line
 *    after it can be judged (it is complete, or long enough to know it is not a list marker).
 *  - The same for a draft and for the stored message: the cut depends on the text alone, so when the reply in flight
 *    becomes a message with the same words, nothing on screen is rebuilt.
 *
 * Where it does not cut: inside a code fence; before a list item, a quote, a table row, an indented line or a link
 * definition (a blank line there may continue the block above); and never when the text uses reference links
 * (`[x]: https://…`), whose definitions may sit in another part.
 */

/** A part is closed at the first safe cut after this many characters. */
export const PART_MIN = 600

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/
export type Fence = { mark: string; len: number }

/**
 * One line through the code-fence state, as CommonMark reads it: a fence opens with three or more backticks or tildes
 * (a backtick fence's info string has no backtick) and closes only on a line of the same character, at least as long,
 * with nothing after it but spaces. Any other fence-looking line inside an open block is plain content, so a
 * four-backtick block can show a three-backtick one.
 */
export function fenceStep(open: Fence | null, line: string): Fence | null {
  if (line.endsWith('\r')) line = line.slice(0, -1)
  const m = FENCE_OPEN.exec(line)
  if (!m) return open
  const run = m[1]!
  if (open) return run[0] === open.mark && run.length >= open.len && !m[2]!.trim() ? null : open
  if (run[0] === '`' && m[2]!.includes('`')) return null
  return { mark: run[0]!, len: run.length }
}

/** The fence still open at the end of the text (null when none), and the text with every code line blanked out. */
export function scanFences(text: string): { open: Fence | null; masked: string } {
  let open: Fence | null = null
  const masked = text.split('\n').map(line => {
    const before = open
    open = fenceStep(open, line)
    return before || open ? line.replace(/[^\n]/g, ' ') : line
  })
  return { open, masked: masked.join('\n') }
}
/** Lines that may continue the block above them across a blank line, or that cannot be judged alone. */
const CONTINUES = /^(?:[ \t]|[-*+][ \t]|\d{1,9}[.)][ \t]|>|\||\[[^\]]*\]:|<)/
const REFERENCE = /^ {0,3}\[[^\]\n]+\]:\s/m

export function splitProse(text: string, min = PART_MIN): string[] {
  if (text.length <= min || REFERENCE.test(text)) return [text]
  const parts: string[] = []
  let start = 0
  let fence: Fence | null = null
  let at = 0
  let blankBefore = false
  while (at < text.length) {
    const nl = text.indexOf('\n', at)
    const complete = nl >= 0
    const line = text.slice(at, complete ? nl : text.length)
    const blank = !line.trim()
    if (!blank) {
      // A cut goes before this line: after a blank line, outside a fence, with enough written before it, and only
      // when the line can be judged (a line still arriving may yet turn into «1. …»).
      const judged = complete || (line.length >= 12 && line[0] !== '[')
      if (blankBefore && !fence && at - start >= min && judged && !CONTINUES.test(line)) {
        parts.push(text.slice(start, at))
        start = at
      }
      fence = fenceStep(fence, line)
    }
    blankBefore = blank
    if (!complete) break
    at = nl + 1
  }
  parts.push(text.slice(start))
  return parts
}
