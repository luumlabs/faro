import { inflateSync } from 'node:zlib'
import type { SearchHit } from './web-research.ts'

export interface SymbolRow { title: string; url: string; symbols: string[] }
export const pythonInventory = 'https://docs.python.org/3/objects.inv'
export const mdnInventory = 'https://developer.mozilla.org/en-US/search-index.json'

// Permit documented reference pages only. A malformed inventory entry must never choose a destination host.
export function pythonSymbols(bytes: Buffer): SymbolRow[] {
  const header = /^# Sphinx inventory version 2\n# Project: Python\n# Version: 3\.\d+[^\r\n]{0,30}\n# The remainder of this file is compressed using zlib\.\n/.exec(bytes.subarray(0, 256).toString('latin1'))
  if (!header) throw new SyntaxError('Cabecera de inventario de Python no reconocida.')
  const plain = inflateSync(bytes.subarray(header[0].length), { maxOutputLength: 3_000_000 }).toString('utf8')
  const rows: SymbolRow[] = []
  const record = /^([\w.]{1,180}) py:(?:module|class|method|function|attribute|property|data|exception) -?\d+ ((?:library|reference|builtins)\/[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*\.html)#([\w.$-]+) /
  for (const [line] of plain.matchAll(/[^\n]+/g)) {
    const match = record.exec(line)
    if (!match) continue
    const [, name, path, anchor] = match
    const fragment = anchor!.replace(/\$$/, name!)
    if (fragment !== name && fragment !== 'module-' + name && fragment !== name!.replace(/^_+/, '')) continue
    if (rows.length >= 24_000) throw new SyntaxError('Inventario de Python demasiado extenso.')
    rows.push({ title: name!, url: new URL(path + '#' + fragment, pythonInventory).href, symbols: name!.split('.') })
  }
  return rows
}

export function mdnSymbols(body: string): SymbolRow[] {
  const index: unknown = JSON.parse(body)
  if (!Array.isArray(index) || index.length > 30_000) throw new SyntaxError('Índice de MDN no reconocido.')
  const rows: SymbolRow[] = []
  const reference = /^\/en-US\/docs\/Web\/(?:API|JavaScript\/Reference\/Global_Objects)\/([\w]+(?:\/[\w]+){0,3})$/
  for (const item of index) {
    if (!item || typeof item.title !== 'string' || typeof item.url !== 'string' || item.title.length > 220 || /[<>\u0000-\u001f]/.test(item.title)) continue
    const parts = reference.exec(item.url)?.[1]?.split('/')
    if (!parts) continue
    const titleWords = new Set((item.title.match(/\w+/g) ?? []).map((word: string) => word.toLowerCase()))
    if (!parts.every(word => titleWords.has(word.toLowerCase()))) continue
    rows.push({ title: item.title, url: new URL(item.url, mdnInventory).href, symbols: parts })
  }
  return rows
}

// Ambiguous phrases need a technical context or a qualified identifier before a language name can select an index.
export function symbolHomonym(topic: string): boolean {
  return /\b(?:snakes?|serpientes?|reptiles?|pit[oó]n|zoo|habitat|h[aá]bitat|wildlife|coffee\s+(?:mug|beans?)|mug|camiseta|t-shirt|merchandise)\b/i.test(topic) &&
    !/\b(?:API|code|c[oó]digo|debug|stack trace)\b|\b[A-Za-z_]\w*\.[A-Za-z_]\w*\(/i.test(topic)
}

export function symbolHits(topic: string, subjects: string[], rows: SymbolRow[], name: string, accept: (url: string) => boolean): SearchHit[] {
  const words = topic.match(/[a-zA-Z_]\w*/g) ?? []
  const tokens = new Set(words.map(w => w.toLowerCase()))
  const marked = new Set(words.filter(w => /[a-z][A-Z]|[a-zA-Z][0-9]|[a-zA-Z]_[a-zA-Z]/.test(w)).map(w => w.toLowerCase()))
  const qualified = new Set((topic.match(/[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)+/g) ?? []).map(w => w.toLowerCase().replace(/\.prototype\./g, '.')))
  const hits = new Map<string, { row: SymbolRow; score: number }>()
  for (const row of rows) {
    const parts = row.symbols.map(w => w.toLowerCase())
    const leaf = parts.at(-1)!
    if (!tokens.has(leaf)) continue
    const owner = parts.at(-2)
    if (owner === leaf && !/\b(?:new|construct(?:or|ion)?|instanciar|constructor)\b/i.test(topic)) continue
    if (owner && !tokens.has(owner) && !marked.has(leaf)) continue
    const parents = new Set(parts.slice(0, -1).filter(w => w !== leaf && tokens.has(w)))
    const qualifiedMatch = parts.length > 1 && parts.some((_, i) => i < parts.length - 1 && qualified.has(parts.slice(i).join('.')))
    // A name such as "reason" or "get" cannot select an arbitrary member without its object.
    // An explicit camelCase/snake_case identifier can stand alone, as can a short query for a module.
    if (!parents.size && !qualifiedMatch && !marked.has(leaf) && (parts.length > 1 || subjects.length > 2)) continue
    const score = (qualifiedMatch ? 14 : 0) + parents.size * 5 + (marked.has(leaf) ? 4 : 0) +
      (parents.size === parts.length - 1 ? 3 : 0) - parts.length * 0.15
    const page = row.url.split('#')[0]!
    if (score > (hits.get(page)?.score ?? -Infinity) && accept(row.url)) hits.set(page, { row, score })
  }
  return [...hits.values()].sort((a, b) => b.score - a.score || a.row.title.localeCompare(b.row.title)).slice(0, 3)
    .map(({ row }) => ({title: name + ' · ' + row.title, url: row.url, snippet: row.title, source: 'official-docs:' + name.toLowerCase(), weight: 1.48}))
}
