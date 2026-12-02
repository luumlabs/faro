import { hashedTerms, normalize, terms } from '../memory/memory.ts'

/*
 * What a skill is on the page: a SKILL.md with a frontmatter (`name`, `description`) and a Markdown body, compatible
 * with agentskills.io. Validation is translated from Hermes Agent's `_validate_frontmatter`
 * (tools/skill_manager_tool.py L146-170, MIT, © 2025 Nous Research); the lint mirrors tools/skill_linter.py. Faro's
 * limits are smaller than Hermes': a skill is read whole into a model's context, and a routine has a 16 000-token
 * budget.
 */

export const NAME_MAX = 64
/** A new or changed description (Hermes `_description_budget_error`). */
export const DESCRIPTION_NEW_MAX = 60
export const DESCRIPTION_MAX = 1024
/** Soft byte/character budget for a skill: larger skills stay warning/compaction candidates. */
export const SKILL_SOFT_CAP = 8_000
export const SKILL_MAX = 24_000
export const FILE_MAX = 24_000
export const FILES_MAX = 10
export const BATCH_MAX = 20
/** Live skills per agent (the curator's umbrellas are exempt). */
export const LIVE_MAX = 50
/** Ledger entries kept per skill. */
export const LEDGER_MAX = 30
/** The newest compactions of a skill that outlive that limit: what one dropped stays readable (skill_view history). */
export const COMPACTIONS_KEPT = 3
/** The index in the system prompt. */
export const INDEX_MAX = 7_000
/** Characters of a description in the index (Hermes' 60, cut at a word). */
export const INDEX_DESCRIPTION = 60

export const NAME_RE = /^[a-z0-9][a-z0-9._-]*$/
/** Supporting files: only references/ and templates/, one level, no `..`. */
export const PATH_RE = /^(references|templates)\/[a-z0-9][a-z0-9._-]{0,63}$/

/** The template's own headings: nearly every skill has them, so they never count towards two skills being alike. */
export const TEMPLATE_HEADINGS = ['Cuándo usarla', 'Pasos', 'Errores a evitar', 'Cómo comprobarlo']
/** The fixed start of a description («Cuando pida…»): not what a skill is about. */
export const LEAD_WORDS = ['cuando', 'pida', 'pide', 'pidas', 'quiera', 'quiere', 'necesite', 'persona']

export class SkillFormatError extends Error {
  /** header: the frontmatter (name, description, ---) · body · size. */
  readonly part: 'header' | 'body' | 'size'
  constructor(message: string, part: 'header' | 'body' | 'size' = 'header') {
    super(message)
    this.part = part
  }
}

export interface ParsedSkill {
  name: string
  description: string
  /** The Markdown after the frontmatter, untrimmed. */
  body: string
  /** The first «# » of the body, or the name in words. */
  title: string
  /** The frontmatter lines as written (other keys are kept, never interpreted). */
  frontmatterRaw: string
}

/** «pedir-compra-semanal» → «Pedir compra semanal». */
export function deslug(name: string): string {
  const words = name.replace(/[-._]+/g, ' ').trim()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : name
}

const unquote = (v: string) => {
  const t = v.trim()
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) return t.slice(1, -1)
  return t
}

/** Top-level `key: value` lines; indented lines belong to the key above; `>` folds them with spaces, `|` keeps them. */
function readFrontmatter(raw: string): Map<string, string> {
  const out = new Map<string, string>()
  let key: string | undefined
  let style: '' | '>' | '|' = ''
  let parts: string[] = []
  const close = () => {
    if (key === undefined) return
    if (style) out.set(key, (style === '>' ? parts.map((p) => p.trim()).filter(Boolean).join(' ') : parts.map((p) => p.trim()).join('\n')).trim())
    key = undefined
    parts = []
  }
  for (const line of raw.split('\n')) {
    if (/^\s/.test(line) || !line.trim()) {
      if (key !== undefined && style) parts.push(line)
      continue
    }
    close()
    const m = line.match(/^([A-Za-z0-9_.-]+)\s*:\s?(.*)$/)
    if (!m) continue
    key = m[1]!
    const value = m[2]!.trim()
    if (/^[>|][+-]?$/.test(value)) {
      style = value.startsWith('>') ? '>' : '|'
      parts = []
    } else {
      style = ''
      out.set(key, unquote(value))
    }
  }
  close()
  return out
}

/** Checks a SKILL.md and splits it; throws SkillFormatError with what to fix, in Spanish. */
export function parseSkill(input: string): ParsedSkill {
  const text = String(input ?? '').replace(/\r\n/g, '\n')
  if (text.length > SKILL_MAX) throw new SkillFormatError(`El SKILL.md mide ${text.length} caracteres; máximo ${SKILL_MAX}. Deja las reglas que siempre aplican y pasa el detalle a references/.`, 'size')
  const lines = text.split('\n')
  if (lines[0]?.trim() !== '---') throw new SkillFormatError('El SKILL.md tiene que empezar con una línea --- y el encabezado (name y description).')
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---')
  if (end < 0) throw new SkillFormatError('Falta la línea --- que cierra el encabezado.')
  const frontmatterRaw = lines.slice(1, end).join('\n')
  const fields = readFrontmatter(frontmatterRaw)
  const name = (fields.get('name') ?? '').trim()
  if (!name) throw new SkillFormatError('Falta name en el encabezado.')
  if (name.length > NAME_MAX || !NAME_RE.test(name)) throw new SkillFormatError(`El nombre «${name.slice(0, 80)}» no vale: minúsculas, números y guiones, máximo ${NAME_MAX}.`)
  const description = (fields.get('description') ?? '').replace(/\s+/g, ' ').trim()
  if (!description) throw new SkillFormatError('Falta description en el encabezado.')
  if (description.length > DESCRIPTION_MAX) throw new SkillFormatError(`La descripción mide ${description.length} caracteres; máximo ${DESCRIPTION_NEW_MAX}: «Cuando <disparador>. <qué hace>.»`)
  const body = lines.slice(end + 1).join('\n')
  if (!body.trim()) throw new SkillFormatError('El cuerpo está vacío: escribe cuándo usarla y los pasos.', 'body')
  const h1 = body.split('\n').find((l) => /^#\s+\S/.test(l))
  return { name, description, body, title: h1 ? h1.replace(/^#\s+/, '').trim().slice(0, 120) : deslug(name), frontmatterRaw }
}

/** A new or changed description: 60 characters at most (Hermes' budget). */
export function descriptionError(description: string): string | undefined {
  if (description.length <= DESCRIPTION_NEW_MAX) return undefined
  // A cut that still reads as a sentence, so one retry is enough (3 of 3 real creates went over the first time).
  const words = description.replace(/\s+/g, ' ').trim().split(' ')
  let cut = ''
  for (const w of words) {
    const next = cut ? `${cut} ${w}` : w
    if (next.replace(/[\s,;:—-]+$/, '').length + 1 > DESCRIPTION_NEW_MAX) break
    cut = next
  }
  const proposal = cut ? `${cut.replace(/[\s,;:.—-]+$/, '')}.` : ''
  return `La descripción mide ${description.length} caracteres; máximo ${DESCRIPTION_NEW_MAX}. Una frase: primero cuándo, luego qué hace, acabada en punto: «Cuando pida la compra. Tienda, lista y entrega.»${proposal.length >= 20 ? ` Recortada quedaría: «${proposal}» (ajústala si pierde el sentido).` : ''}`
}

const DATE_SHAPES = [/\b\d{4}-\d{2}-\d{2}\b/g, /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, /\b(?:el\s+)?(?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)\s+\d{1,2}\b/gi]

const HER_SECTION_RE = /^#{1,2}\s+lo\s+que\s+pidi[oó]\s+ella\b/i
const HEADING_RE = /^#{1,6}\s/

/** UTF-8 byte length of Markdown text. */
export function byteSize(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** A bullet of a list: its indentation (a tab counts four) and its text. */
const BULLET_RE = /^([ \t]*)[-*+][ \t]+(.+)$/

const indentOf = (leading: string) => leading.replace(/\t/g, '    ').length

/** What makes two bullets the same rule: their words, not their spacing or final stop. Short ones are never compared. */
function bulletKey(text: string): string {
  const key = text.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.;:]+$/, '')
  return key.length >= 12 ? key : ''
}

/**
 * Whether the line after a bullet (at `indent`) leaves it complete: nothing, a blank line, a heading or a bullet that
 * is not nested under it. Anything else may be its sub-steps or the rest of its sentence, and then it stays.
 */
function endsHere(next: string | undefined, indent: number): boolean {
  if (next === undefined || !next.trim() || HEADING_RE.test(next.trim())) return true
  const bullet = next.match(BULLET_RE)
  return !!bullet && indentOf(bullet[1]!) <= indent
}

/**
 * The lines that only say again what an earlier bullet of the same list already said (line index → the line it
 * repeats). A repeat has the same words, the same indentation and the same parent bullet, with nothing but bullets
 * between: a label, a blank line, a heading, a numbered step or a code block starts another list, and the same
 * sub-step under two parents (or in two lists told apart by a label) is two steps, not one. A bullet with sub-steps
 * of its own is never a repeat, and «## Lo que pidió ella» is never looked at. One pass, linear in the text.
 */
function repeatedBullets(lines: string[]): Map<number, number> {
  const repeats = new Map<number, number>()
  const seen = new Map<string, number>()
  let parents: { indent: number; at: number }[] = []
  let inFence = false
  let inHerSection = false
  const newList = () => {
    seen.clear()
    parents = []
  }
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    if (/^\s*```/.test(raw)) {
      inFence = !inFence
      newList()
      continue
    }
    if (inFence) continue
    const trimmed = raw.trim()
    if (/^#{1,2}\s/.test(trimmed)) inHerSection = HER_SECTION_RE.test(trimmed)
    const bullet = trimmed && !inHerSection && !HEADING_RE.test(trimmed) ? raw.match(BULLET_RE) : null
    if (!bullet) {
      newList()
      continue
    }
    const indent = indentOf(bullet[1]!)
    while (parents.length && parents[parents.length - 1]!.indent >= indent) parents.pop()
    const key = bulletKey(bullet[2]!)
    if (key) {
      const where = `${parents.length ? parents[parents.length - 1]!.at : -1}|${indent}|${key}`
      const first = seen.get(where)
      if (first === undefined) seen.set(where, i)
      else if (endsHere(lines[i + 1], indent)) repeats.set(i, first)
    }
    parents.push({ indent, at: i })
  }
  return repeats
}

export interface DuplicateRule {
  rule: string
  count: number
}

/**
 * The bullets said more than once in the same list, with how many times: facts for the model, which judges whether
 * the repeat is redundant. The compaction drops fewer: only a line written twice in a row (compactSkillContent).
 */
export function duplicateRules(body: string): DuplicateRule[] {
  const lines = body.split('\n')
  const times = new Map<number, number>()
  for (const first of repeatedBullets(lines).values()) times.set(first, (times.get(first) ?? 1) + 1)
  return [...times].sort((a, b) => a[0] - b[0]).map(([first, count]) => ({ rule: lines[first]!.trim(), count }))
}

export interface SkillMetrics {
  skillBytes: number
  filesBytes: number
  totalBytes: number
  skillChars: number
  softCap: number
  overSoftCap: boolean
  packageOverSoftCap: boolean
  duplicateCount: number
  duplicates: DuplicateRule[]
}

/** Measures UTF-8 size, supporting-file footprint, soft-cap status, and duplicate rules for one skill package. */
export function measureSkill(content: string, files: { path: string; content: string }[] = []): SkillMetrics {
  const skillBytes = byteSize(content)
  const filesBytes = files.reduce((sum, f) => sum + byteSize(f.content), 0)
  const totalBytes = skillBytes + filesBytes
  let body = content
  try {
    body = parseSkill(content).body
  } catch {}
  const duplicates = duplicateRules(body)
  const duplicateCount = duplicates.reduce((sum, d) => sum + d.count - 1, 0)
  return {
    skillBytes,
    filesBytes,
    totalBytes,
    skillChars: content.length,
    softCap: SKILL_SOFT_CAP,
    overSoftCap: skillBytes > SKILL_SOFT_CAP || content.length > SKILL_SOFT_CAP,
    packageOverSoftCap: totalBytes > SKILL_SOFT_CAP,
    duplicateCount,
    duplicates,
  }
}

export interface CompactionResult {
  content: string
  changed: boolean
  removedDuplicates: number
  savedBytes: number
}

/**
 * Deterministically compacts a SKILL.md without inventing prose: keeps the frontmatter, code blocks, numbered
 * steps and «## Lo que pidió ella» as they are, and drops only a bullet that says again the line right above it
 * (repeatedBullets says which repeat, and this keeps the ones next to each other). A step may come back later in a
 * procedure written as bullets, and code cannot tell that from a rule written twice, so it only removes what is
 * certainly the same line twice; the rest is trailing spaces and extra blank lines.
 */
export function compactSkillContent(input: string): CompactionResult {
  const normalized = input.replace(/\r\n/g, '\n')
  const match = normalized.match(/^(---\n[\s\S]*?\n---\n)([\s\S]*)$/)
  const prefix = match ? match[1]! : ''
  const body = match ? match[2]! : normalized
  const lines = body.split('\n')
  const repeats = repeatedBullets(lines)
  const out: string[] = []
  let inFence = false
  let inHerSection = false
  let blankRun = 0
  let removedDuplicates = 0

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    if (/^\s*```/.test(raw)) {
      inFence = !inFence
      blankRun = 0
      out.push(inHerSection ? raw : raw.replace(/[ \t]+$/, ''))
      continue
    }
    if (inFence) {
      out.push(raw)
      continue
    }
    const trimmed = raw.trim()
    if (/^#{1,2}\s/.test(trimmed)) {
      blankRun = 0
      inHerSection = HER_SECTION_RE.test(trimmed)
      out.push(inHerSection ? raw : raw.replace(/[ \t]+$/, ''))
      continue
    }
    if (inHerSection) {
      blankRun = 0
      out.push(raw)
      continue
    }
    const line = raw.replace(/[ \t]+$/, '')
    if (!line) {
      blankRun++
      if (blankRun <= 1) out.push('')
      continue
    }
    blankRun = 0
    const first = repeats.get(i)
    if (first !== undefined && (first === i - 1 || repeats.get(i - 1) === first)) {
      removedDuplicates++
      continue
    }
    out.push(line)
  }

  const next = `${prefix}${out.join('\n').replace(/\n+$/, '')}`
  const after = input.endsWith('\n') ? `${next}\n` : next
  const savedBytes = Math.max(0, byteSize(input) - byteSize(after))
  return { content: after, changed: after !== input, removedDuplicates, savedBytes }
}

/**
 * Advice, never a refusal (tools/skill_linter.py `lint_warnings`): the lines go back to the model as «Avisos: …».
 */
export function lintSkill(
  skill: Pick<ParsedSkill, 'body' | 'description'> & { content?: string; files?: { path: string; content: string }[] },
  files = skill.files?.length ?? 0,
): string[] {
  const out: string[] = []
  const headings = skill.body.split('\n').filter((l) => /^##\s/.test(l)).map((l) => normalize(l.replace(/^##\s+/, '')))
  if (!headings.includes(normalize('Cuándo usarla'))) out.push('falta «## Cuándo usarla»')
  const skillBytes = byteSize(skill.content ?? skill.body)
  const totalBytes = skillBytes + (skill.files?.reduce((n, f) => n + byteSize(f.content), 0) ?? 0)
  if (Math.max(skill.body.length, skillBytes) > SKILL_SOFT_CAP) out.push('largo: deja las reglas de siempre y pasa el detalle a references/')
  else if (skill.files && totalBytes > SKILL_SOFT_CAP) out.push('paquete largo: resume archivos de apoyo para mantener el total ligero')
  if (duplicateRules(skill.body).length > 0) out.push('reglas repetidas: condensa las duplicadas en una sola regla')
  const dates = DATE_SHAPES.reduce((n, re) => n + (skill.body.match(re)?.length ?? 0), 0)
  // «hoy» and «ayer» alone are words a procedure uses («los correos de hoy», «dia=hoy, ayer»): a diary says «el otro
  // día», or «hoy» / «ayer» with a past («ayer compré», «hoy pidió»).
  const days = (skill.body.match(/\bel otro d[ií]a\b/gi)?.length ?? 0) + (skill.body.match(/\b(?:hoy|ayer)\s+(?:\S+\s+){0,2}?(?:\p{L}+(?:é|ó|aste|iste|amos|imos|aron|ieron)|\p{L}{3,}í|fui|fue|fuimos|fueron|hice|hizo|tuve|tuvo|estuve|estuvo|dije|dijo|vi|vio|pude|pudo|puse|puso|quise|quiso|vine|vino)(?![\p{L}])/giu)?.length ?? 0)
  if (dates >= 3 || days >= 2) out.push('parece un diario: escribe reglas')
  if (files > 6) out.push('muchos archivos de apoyo: junta los del mismo tema')
  if (/incre[ií]ble|potente|definitiv|el mejor|la mejor/i.test(skill.description)) out.push('la descripción vende en vez de decir cuándo se usa')
  return out
}

/** What a body says of its own: without its «# Title» and the template's «##» headings (the curator checks merges by it). */
export function ownText(body: string): string {
  const template = new Set(TEMPLATE_HEADINGS.map(normalize))
  return body
    .split('\n')
    .filter((l) => !/^#\s/.test(l) && !(/^##\s/.test(l) && template.has(normalize(l.replace(/^##\s+/, '')))))
    .join('\n')
}

/** A description cut at a word boundary (agent/skill_utils.py L846-870). */
export function truncateWords(text: string, max = INDEX_DESCRIPTION): string {
  const s = text.replace(/\s+/g, ' ').trim()
  if (s.length <= max) return s
  const cut = s.slice(0, max - 1)
  const at = cut.lastIndexOf(' ')
  return `${(at > max / 2 ? cut.slice(0, at) : cut).replace(/[\s,;:.—-]+$/, '')}…`
}

/** What two skills are compared by: the name, the description and the body's own «##» headings. */
export function signatureText(skill: { name: string; description: string; content?: string; body?: string }): string {
  const template = new Set(TEMPLATE_HEADINGS.map(normalize))
  let body = skill.body ?? ''
  if (!body && skill.content) {
    try {
      body = parseSkill(skill.content).body
    } catch {
      body = skill.content
    }
  }
  const headings = body
    .split('\n')
    .filter((l) => /^##\s/.test(l))
    .map((l) => l.replace(/^##\s+/, '').trim())
    .filter((h) => !template.has(normalize(h)))
  return [skill.name.replace(/[-._]+/g, ' '), skill.description, ...headings].join(' ')
}

const LEAD = new Set(LEAD_WORDS)

export function signatureTerms(skill: { name: string; description: string; content?: string; body?: string }): string[] {
  return terms(signatureText(skill)).filter((t) => !LEAD.has(t))
}

/** The signature hashed (memory.ts hashedTerms), for what she deleted: recognisable, never readable. */
export function hashedSignature(skill: { name: string; description: string; content?: string; body?: string }): string[] {
  const lead = new Set(hashedTerms(LEAD_WORDS.join(' ')))
  return hashedTerms(signatureText(skill)).filter((h) => !lead.has(h))
}

export function jaccard(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0
  const sb = new Set(b)
  const inter = a.filter((x) => sb.has(x)).length
  return inter / (a.length + b.length - inter)
}

// ── The index in the system prompt (_render_skills_index) ───────────────────────────────────────────────

export interface IndexEntry {
  name: string
  category: string | null
  description: string
  /** Newest of used / viewed / patched / created: the oldest lose their description first when space is short. */
  activity: string
}

/**
 * The rows between <habilidades> and </habilidades>, sorted by category then name. A skill without a category is
 * its own category (a top-level row); a category with one skill is flattened. Over `max` characters, the skills
 * with the oldest activity lose their description and go in one «[solo nombres]» line: no entry is ever dropped.
 */
export function renderIndex(entries: IndexEntry[], max = INDEX_MAX, frame = 0): { rows: string; namesOnly: boolean } {
  const render = (bare: Set<string>) => {
    const groups = new Map<string, IndexEntry[]>()
    for (const e of entries) {
      if (bare.has(e.name)) continue
      const key = e.category ?? e.name
      groups.set(key, [...(groups.get(key) ?? []), e])
    }
    const lines: string[] = []
    for (const key of [...groups.keys()].sort()) {
      const rows = groups.get(key)!.sort((a, b) => a.name.localeCompare(b.name))
      if (rows.length > 1) lines.push(`  ${key}:`)
      const indent = rows.length > 1 ? '    ' : '  '
      for (const r of rows) lines.push(`${indent}- ${r.name}${r.description ? `: ${truncateWords(r.description)}` : ''}`)
    }
    if (bare.size) lines.push(`  [solo nombres]: ${[...bare].sort().join(', ')}`)
    return lines.join('\n')
  }
  const bare = new Set<string>()
  let rows = render(bare)
  const oldest = [...entries].sort((a, b) => a.activity.localeCompare(b.activity) || a.name.localeCompare(b.name))
  for (const e of oldest) {
    if (rows.length + frame <= max) break
    bare.add(e.name)
    rows = render(bare)
  }
  return { rows, namesOnly: bare.size > 0 }
}

/** Exactly what a model can read in this index, including rows that only show a name. */
export function indexDescriptions(section: string): Map<string, string> {
  const descriptions = new Map<string, string>()
  const start = section.indexOf('<habilidades>')
  const end = section.indexOf('</habilidades>')
  const rows = start >= 0 && end > start ? section.slice(start, end) : ''
  for (const line of rows.split('\n')) {
    const only = line.match(/^\s*\[solo nombres\]:\s*(.*)$/)
    if (only) {
      for (const n of only[1]!.split(',')) if (n.trim()) descriptions.set(n.trim(), '')
      continue
    }
    const row = line.match(/^\s*- ([^:\s]+)(?:: (.*))?$/)
    if (row) descriptions.set(row[1]!, row[2] ?? '')
  }
  return descriptions
}
