import type { SearchHit } from './web-research.ts'

export interface ReadingQuestion {
  topic: string
  accept: (url: string) => boolean
  discovered: Set<string>
  terms: string[]
}

const stop = new Set('and are can does for from how its the what when which with documentation official que como con del las los para por una documentacion oficial'.split(' '))

function words(text: string): string[] {
  return (text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .map(word => word.length > 4 && word.endsWith('s') ? word.slice(0, -1) : word)
}

export function readingTerms(topic: string): string[] {
  return [...new Set(words(topic.slice(0, 1000)))].filter(word => word.length >= 2 && !stop.has(word)).slice(0, 32)
}

function overlap(terms: string[], text: string): number {
  const tokens = words(text)
  const searchable = new Set(tokens)
  // Match a compound API name with the equivalent words in a title or section slug.
  for (let i = 1; i < tokens.length; i++) searchable.add(tokens[i - 1]! + tokens[i]!)
  return terms.reduce((count, term) => count + Number(searchable.has(term)), 0)
}

export function readingScore(hit: SearchHit, question: ReadingQuestion, key: string): number {
  if (!question.accept(hit.url)) return 0
  const url = new URL(hit.url)
  const excerpt = overlap(question.terms, hit.snippet)
  const label = overlap(question.terms, hit.title)
  const path = overlap(question.terms, url.pathname)
  const section = overlap(question.terms, url.hash)
  const score = 7 * section + 4 * path + 3 * label + excerpt
  return score && score + Number(question.discovered.has(key))
}

export function passageMentionsQuestion(text: string, question: ReadingQuestion): boolean {
  return overlap(question.terms, text) > 0
}
