const stop = new Set('the and what with from does can how for que por para con como una las los del documentacion documentation'.split(' '))
// Keep offsets in the original page. These equivalents affect passage scoring only.
const equivalents: Record<string, string> = { busqueda: 'search', binario: 'binary', binaria: 'binary', cambio: 'change', historial: 'history', ventana: 'window', ventanas: 'windows' }
const words = (s: string) => (s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(word => equivalents[word] ?? word)

const queryTerms = (query: string) => [...new Set(words(query.slice(0, 900)))].filter(w => w.length >= 3 && !stop.has(w)).slice(0, 14)

/** Which of the search concepts appear in a visible passage, using the same normalization as passage ranking. */
export function matchedPassageTerms(query: string, text: string): Set<string> {
  const have = new Set(words(text))
  return new Set(queryTerms(query).filter(word => have.has(word)))
}

/** Keep the printed excerpt contiguous. Score short stretches of prose and center the reading around the best one. */
export function searchPassage(text: string, query: string, limit: number, chapterTitle?: string): string {
  if (text.length <= limit) return text
  let terms = queryTerms(query)
  if (!terms.length) return text.slice(0, limit - 1) + '…'

  // Preserve original offsets. Removing links per window would allow the tail of a long URL to count as prose.
  const masked = text.replace(/\[([^\]\r\n]{1,512})\]\([^()\r\n]{1,1800}\)|https?:\/\/[^\s)]+/gi, (match, label?: string) => {
    const visible = label && !/^https?:\/\//i.test(label) ? ' ' + label : ''
    return visible.padEnd(match.length, ' ')
  })
  // Once the chapter is known, use its distinguishing question terms to locate the answer inside it.
  if (chapterTitle) {
    const titleWords = new Set(words(chapterTitle))
    const bodyWords = new Set(words(masked))
    const detail = terms.filter(word => !titleWords.has(word) && bodyWords.has(word))
    if (detail.length) terms = detail
  }
  let high = 0
  let center = 0
  for (const sentence of masked.matchAll(/[^\n.!?]+[.!?]*/g)) {
    for (let n = 0; n < sentence[0].length; n += 380) {
      const part = sentence[0].slice(n, n + 480)
      const tokens = words(part)
      const unique = new Set(tokens)
      const found = terms.filter(w => unique.has(w)).length
      if (!found) continue
      // An explanatory sentence breaks a tie with a short heading or list of links.
      const score = found * 10 + (unique.size >= 7 ? 3 : 0) + (/[.!?]\s*$/.test(part) ? 1 : 0)
      if (score > high) {
        high = score
        center = sentence.index + n + Math.floor(part.length / 2)
      }
    }
  }
  const width = Math.max(1, limit - 4)
  let start = Math.min(text.length - width, Math.max(0, center - Math.floor(width / 2)))
  let end = Math.min(text.length, start + width)
  if (start > 0 && !/\s/.test(text[start - 1]!)) {
    const after = text.slice(start, Math.min(end, start + 80)).search(/\s/u)
    if (after >= 0) start += after + 1
  }
  if (end < text.length && !/\s/.test(text[end]!)) {
    const tail = Math.max(start, end - 80)
    const before = text.slice(tail, end).match(/\s\S*$/u)
    if (before?.index !== undefined) end = tail + before.index
  }
  return (start ? '… ' : '') + text.slice(start, end).trim() + (end < text.length ? ' …' : '')
}
