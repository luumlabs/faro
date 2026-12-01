/*
 * A patch that survives small copy mistakes. Strategies 1–7 of Hermes Agent's `fuzzy_find_and_replace`
 * (tools/fuzzy_match.py L176-433, MIT, © 2025 Nous Research), re-implemented: the first strategy that finds something
 * wins. The two similarity strategies (block_anchor, context_aware) and the escape-drift correction of new_string are
 * not copied: in short prose a patch by resemblance can touch the wrong paragraph.
 */

type Span = [number, number]

/** Typographic variants → ASCII (fuzzy_match.py UNICODE_MAP), plus «» → ", which models straighten when copying. */
export const UNICODE_MAP: Record<string, string> = {
  '“': '"', '”': '"', '‘': "'", '’': "'",
  '—': '--', '–': '-', '…': '...', ' ': ' ', '−': '-',
  ' ': ' ', ' ': ' ', ' ': ' ', ' ': ' ', ' ': ' ', ' ': ' ', ' ': ' ', ' ': ' ',
  ' ': ' ', ' ': ' ', ' ': ' ', ' ': ' ', ' ': ' ', '　': ' ',
  '«': '"', '»': '"',
}

function unicodeNormalize(text: string): string {
  let out = ''
  for (const ch of text) out += UNICODE_MAP[ch] ?? ch
  return out
}

/** Strategy 1: exact, non-overlapping occurrences (str.replace semantics). */
function exact(content: string, pattern: string): Span[] {
  const out: Span[] = []
  if (!pattern) return out
  let at = content.indexOf(pattern)
  while (at >= 0) {
    out.push([at, at + pattern.length])
    at = content.indexOf(pattern, at + pattern.length)
  }
  return out
}

/** Character span of lines [start, end) of `lines`, without the last newline. */
function lineSpan(lines: string[], start: number, end: number, length: number): Span {
  let from = 0
  for (let i = 0; i < start; i++) from += lines[i]!.length + 1
  let to = from
  for (let i = start; i < end; i++) to += lines[i]!.length + 1
  return [from, Math.min(length, to - 1)]
}

/** Every window of the pattern's line count whose lines, transformed, equal the pattern's. */
function byLines(content: string, pattern: string, transform: (lines: string[]) => string[]): Span[] {
  const lines = content.split('\n')
  const wanted = transform(pattern.split('\n'))
  const n = wanted.length
  const out: Span[] = []
  for (let i = 0; i + n <= lines.length; i++) {
    const window = transform(lines.slice(i, i + n))
    if (window.every((l, k) => l === wanted[k])) out.push(lineSpan(lines, i, i + n, content.length))
  }
  return out
}

const trimmed = (ls: string[]) => ls.map((l) => l.trim())
const unindented = (ls: string[]) => ls.map((l) => l.trimStart())
const boundary = (ls: string[]) => ls.map((l, i) => (i === 0 || i === ls.length - 1 ? l.trim() : l))

/** Strategy 3: runs of spaces and tabs collapsed to one, positions mapped back to the original. */
function whitespace(content: string, pattern: string): Span[] {
  const collapse = (s: string) => s.replace(/[ \t]+/g, ' ')
  // Map: index in the collapsed text → index in the original.
  const map: number[] = []
  let collapsed = ''
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!
    if ((ch === ' ' || ch === '\t') && i > 0 && (content[i - 1] === ' ' || content[i - 1] === '\t')) continue
    map.push(i)
    collapsed += ch === '\t' ? ' ' : ch
  }
  map.push(content.length)
  const found = exact(collapsed, collapse(pattern))
  return found.map(([a, b]) => {
    let end = map[b] ?? content.length
    // A match ending in a space takes the whole run it collapsed.
    if (collapsed[b - 1] === ' ') while (end < content.length && (content[end] === ' ' || content[end] === '\t')) end++
    return [map[a]!, end] as Span
  })
}

/** Strategy 5: literal \n, \t, \r in the pattern taken as the characters. */
function escapes(content: string, pattern: string): Span[] {
  const plain = pattern.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\r/g, '\r')
  return plain === pattern ? [] : exact(content, plain)
}

/** Strategy 7: both sides through UNICODE_MAP, then exact or line-trimmed; positions mapped back character by character. */
function unicode(content: string, pattern: string): Span[] {
  const normContent = unicodeNormalize(content)
  const normPattern = unicodeNormalize(pattern)
  if (normContent === content && normPattern === pattern) return []
  const found = exact(normContent, normPattern)
  const spans = found.length ? found : byLines(normContent, normPattern, trimmed)
  if (!spans.length) return []
  // origToNorm[i]: where original character i starts in the normalized text («—» → «--» takes two).
  const origToNorm: number[] = []
  let at = 0
  for (const ch of content) {
    for (let k = 0; k < ch.length; k++) origToNorm.push(at)
    at += (UNICODE_MAP[ch] ?? ch).length
  }
  origToNorm.push(at)
  const firstOrig = new Map<number, number>()
  origToNorm.forEach((n, i) => {
    if (i < content.length && !firstOrig.has(n)) firstOrig.set(n, i)
  })
  const out: Span[] = []
  for (const [a, b] of spans) {
    const start = firstOrig.get(a)
    if (start === undefined) continue
    let end = start
    while (end < content.length && origToNorm[end]! < b) end++
    out.push([start, end])
  }
  return out
}

/**
 * In order; the first that finds something wins. As in Hermes, 4 (indentation) and 6 (edges) only ever find what 2
 * (trimmed lines) already found: they are kept for fidelity and tested on their own.
 */
export const STRATEGIES: [string, (content: string, pattern: string) => Span[]][] = [
  ['exact', exact],
  ['line_trimmed', (c, p) => byLines(c, p, trimmed)],
  ['whitespace_normalized', whitespace],
  ['indentation_flexible', (c, p) => byLines(c, p, unindented)],
  ['escape_normalized', escapes],
  ['trimmed_boundary', (c, p) => byLines(c, p, boundary)],
  ['unicode_normalized', unicode],
]

export class PatchError extends Error {}

/**
 * Replaces `oldString` with `newString` in `content`. Throws PatchError with what to do (in Spanish) when nothing
 * or more than one place matches, or the call cannot mean anything. `where` names the file in the messages.
 */
export function fuzzyReplace(content: string, oldString: string, newString: string, replaceAll = false, where = 'el SKILL.md'): { content: string; matches: number; strategy: string } {
  if (!oldString || !oldString.trim()) throw new PatchError('old_string está vacío: pon el texto exacto que hay que cambiar (léelo con skill_view si dudas). No repitas esta llamada igual.')
  if (oldString === newString) throw new PatchError('No se aplicó nada: old_string y new_string son iguales. Pon en old_string el texto que hay ahora y en new_string el cambiado.')
  for (const [strategy, find] of STRATEGIES) {
    const spans = find(content, oldString)
    if (!spans.length) continue
    if (spans.length > 1 && !replaceAll) throw new PatchError(`old_string aparece ${spans.length} veces: añade contexto o usa replace_all.`)
    let out = content
    for (const [a, b] of [...spans].sort((x, y) => y[0] - x[0])) out = out.slice(0, a) + newString + out.slice(b)
    return { content: out, matches: spans.length, strategy }
  }
  throw new PatchError(`No encontré old_string en ${where}. Léelo otra vez con skill_view y copia el texto exacto.`)
}
