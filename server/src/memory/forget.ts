import type { Db } from '../db.ts'
import { log, now, parseJson, sha256 } from '../util.ts'
import { containedIn, normalize, terms, termsOfNormalized } from './memory.ts'
import { foldText } from '../db.ts'
import { GENERIC_CUES, sensitiveCategory, sensitiveCues } from './sensitive.ts'
import { language } from '../i18n/index.ts'

/*
 * «Olvidar» for real (docs/profundidad/03-memoria-independencia.md A2). What Faro learned is repeated in many places:
 * the context stored with each turn, tool results and the arguments of tool calls, what one agent passed another (the
 * request it received, its result, messages, artifacts, boards, the broker's audit), episodes, summaries and frozen
 * prompts, notebooks, notices, questions, checks, proposals, approvals, the Bitácora, people cards and briefs. One list
 * names every column (SCRUBBED), so a new place that keeps text is added here once and forgetting covers it.
 *
 * Her own messages, and her agents' replies in her own chats, stay: they are her conversations, which she deletes
 * herself. The report says so instead of pretending they are gone.
 */

export interface ForgetReport {
  /** Memories deleted (the one forgotten and the history it replaced). */
  memories: number
  /** Every place that changed. */
  places: number
  /** What was cleaned, by place («episodes», «betweenAgents», «notices»…). */
  removed: Record<string, number>
  /**
   * What stays: her own messages (and her agents' replies) in her chats, routines she created that mention it, titles
   * she gave her chats, the agent's reasoning in a turn still running (cleaned when that turn ends), and steps waiting
   * for her yes that would still do it as they were asked (`actions`: their cards say so; agents/runtime.ts).
   */
  kept: { messages: number; conversations: number; routines: number; titles?: number; reasoning?: number; actions?: number }
  /** Messages of turns still running whose reasoning blocks go when the turn ends (not shown). */
  deferred?: { conversationId: string; seq: number }[]
}

export function emptyReport(): ForgetReport {
  return { memories: 0, places: 0, removed: {}, kept: { messages: 0, conversations: 0, routines: 0, titles: 0, reasoning: 0, actions: 0 } }
}

export function mergeReports(a: ForgetReport, b: ForgetReport): ForgetReport {
  const removed = { ...a.removed }
  for (const [k, v] of Object.entries(b.removed)) removed[k] = (removed[k] ?? 0) + v
  const most = (k: keyof ForgetReport['kept']) => Math.max(a.kept[k] ?? 0, b.kept[k] ?? 0)
  const deferred = [...(a.deferred ?? []), ...(b.deferred ?? [])]
  return {
    memories: a.memories + b.memories,
    places: a.places + b.places,
    removed,
    kept: { messages: most('messages'), conversations: most('conversations'), routines: most('routines'), titles: most('titles'), reasoning: most('reasoning'), actions: most('actions') },
    ...(deferred.length ? { deferred } : {}),
  }
}

/**
 * Whether a line says this memory: its id, the memory word for word, or nearly all its key words in a line not much
 * longer than it. For a delicate memory (`sensitive`), also a line that rewords it: the same delicate cue (the
 * medicine, the diagnosis), or half its words on a delicate line.
 */
export function sayer(content: string, memoryId: string, sensitive = false): (line: string) => boolean {
  const mine = terms(content)
  const wanted = normalize(content)
  const cues = sensitive ? sensitiveCues(content) : []
  return (line: string) => {
    if (line.includes(memoryId)) return true
    const n = normalize(line)
    if (!n) return false
    if (wanted.length >= 8 && n.includes(wanted)) return true
    const t = termsOfNormalized(n)
    if (mine.length >= 2 && containedIn(mine, t) >= 0.8 && t.length <= mine.length * 3 + 2) return true
    if (!sensitive) return false
    if (cues.length) return sensitiveCues(line).some((c) => cues.includes(c))
    const share = containedIn(mine, t)
    return mine.length >= 2 && share >= 0.5 && Math.round(share * mine.length) >= 2 && !!sensitiveCategory(line)
  }
}

type Says = (line: string) => boolean

/** `text` with the lines that say it replaced (or dropped, with `replacement` null); undefined when none did. */
export function cleanLines(text: string, says: Says, replacement: string | null): string | undefined {
  let hit = false
  const out: string[] = []
  for (const line of text.split('\n')) {
    if (says(line)) {
      hit = true
      if (replacement !== null) out.push(line.match(/^\s*[-*]/) ? `- ${replacement}` : replacement)
    } else out.push(line)
  }
  return hit ? out.join('\n') : undefined
}

/** Sentences of a text (a model's reasoning is often one long paragraph). */
const sentencesOf = (text: string) => text.split(/(?<=[.!?…])\s+|\n+/)

/** `text` without the sentences that say it (one «(recuerdo olvidado)» where they were); undefined when none did. */
export function cleanSentences(text: string, says: Says): string | undefined {
  const out: string[] = []
  let hit = false
  for (const s of sentencesOf(text)) {
    if (!says(s)) out.push(s)
    else if (!hit) {
      hit = true
      out.push(FORGOTTEN)
    }
  }
  return hit ? out.join(' ').trim() : undefined
}

/**
 * JSON with every string cleaned line by line; a string that is itself JSON (a tool call's arguments) is cleaned
 * inside and serialized again. Undefined when nothing changed.
 */
/** cleanJson on a few top-level keys of an object; everything else is left exactly as it was. */
/** A task progress (shared/task-progress.ts) as of now. */
function restamped(json: string): string {
  const progress = parseJson<Record<string, unknown> | null>(json, null)
  return progress && typeof progress === 'object' ? JSON.stringify({ ...progress, updatedAt: now() }) : json
}

function cleanJsonKeys(raw: string, keys: string[], says: Says, replacement: string): string | undefined {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  let hit = false
  for (const k of keys) {
    if (obj[k] === undefined || obj[k] === null) continue
    const next = cleanJson(JSON.stringify(obj[k]), says, replacement)
    if (next === undefined) continue
    obj[k] = JSON.parse(next)
    hit = true
  }
  return hit ? JSON.stringify(obj) : undefined
}

export function cleanJson(raw: string, says: Says, replacement: string): string | undefined {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return cleanLines(raw, says, replacement)
  }
  let hit = false
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const t = v.trim()
      if ((t.startsWith('{') || t.startsWith('[')) && t.length > 1) {
        const inner = cleanJson(v, says, replacement)
        if (inner !== undefined) {
          hit = true
          return inner
        }
        return v
      }
      const next = cleanLines(v, says, replacement)
      if (next === undefined) return v
      hit = true
      return next
    }
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]))
    return v
  }
  const next = walk(value)
  return hit ? JSON.stringify(next) : undefined
}

type Mode =
  /** Lines that say it are replaced (or dropped). */
  | 'lines'
  /** JSON: every string inside, line by line. */
  | 'json'
  /** A one-line label (a title): replaced whole by a neutral one. */
  | 'title'
  /** Append-only rows (the broker's audit): a row that quoted it goes. */
  | 'delete-row'
  /** A frozen prompt: emptied, rebuilt on the next turn. */
  | 'snapshot'

interface Column {
  table: string
  key: string
  column: string
  mode: Mode
  /** Which rows: SQL on the table's own columns. */
  where?: string
  /** For `lines` and `json`: what replaces a line; null drops it. For `title`: the neutral label. */
  replacement?: string | null
  /** For `json`: only these top-level keys are cleaned; the rest is structure other code checks (a permission's digest). */
  keys?: string[]
  /** The report's name for this place. */
  place: string
}

const FORGOTTEN = '(recuerdo olvidado)'
export const TASK_PROGRESS_SCRUB_KEYS = ['goal', 'done', 'pending', 'lastVerified', 'currentStep']

/** Scrubs serialized `TaskProgress` JSON in memory using the exact same word/topic rules as `SCRUBBED`. */
export function scrubTaskProgress(
  progressJson: string,
  target: { id: string; content: string; sensitive: boolean },
  saysOverride?: (line: string) => boolean,
): string | undefined {
  const says = saysOverride ?? sayer(target.content, target.id, target.sensitive)
  const maybe = saysOverride ? () => true : anchorsOf(target.content, target.id, target.sensitive)
  if (!progressJson || !maybe(progressJson)) return undefined
  return cleanJsonKeys(progressJson, TASK_PROGRESS_SCRUB_KEYS, says, FORGOTTEN)
}

/** Every column that may repeat what Faro learned, and how forgetting cleans it. */
export const SCRUBBED: Column[] = [
  { table: 'standing_instructions', key: 'id', column: 'text', mode: 'delete-row', place: 'standingInstructions' },
  { table: 'standing_instructions', key: 'id', column: 'quote', mode: 'delete-row', place: 'standingInstructions' },
  // Conversations: what each turn carried, what tools returned and what the model passed them.
  { table: 'messages', key: 'seq', column: 'context', mode: 'lines', where: "context != ''", replacement: FORGOTTEN, place: 'context' },
  { table: 'messages', key: 'seq', column: 'content', mode: 'lines', where: "role = 'tool'", replacement: FORGOTTEN, place: 'toolResults' },
  { table: 'messages', key: 'seq', column: 'tool_calls', mode: 'json', where: 'tool_calls IS NOT NULL', replacement: FORGOTTEN, place: 'toolCalls' },
  // What one agent told another arrives as a message in the other's thread; an agent's own words in a delegation or a
  // routine are its work, replayed to it next time (her chats are hers: they stay, and the report says so).
  { table: 'messages', key: 'seq', column: 'content', mode: 'lines', where: "role = 'user' AND source LIKE 'agent:%'", replacement: FORGOTTEN, place: 'betweenAgents' },
  { table: 'messages', key: 'seq', column: 'content', mode: 'lines', where: "role = 'assistant' AND conversation_id IN (SELECT id FROM conversations WHERE kind != 'chat')", replacement: FORGOTTEN, place: 'betweenAgents' },
  { table: 'conversations', key: 'id', column: 'summary', mode: 'lines', where: "summary != ''", replacement: null, place: 'summaries' },
  { table: 'conversations', key: 'id', column: 'task_progress', mode: 'json', keys: TASK_PROGRESS_SCRUB_KEYS, where: 'task_progress IS NOT NULL', replacement: FORGOTTEN, place: 'summaries' },
  { table: 'conversations', key: 'id', column: 'memory_snapshot', mode: 'snapshot', where: "memory_snapshot != ''", place: 'frozenPrompts' },
  { table: 'run_queue', key: 'id', column: 'input', mode: 'json', replacement: FORGOTTEN, place: 'queue' },
  // Each agent's notebook.
  { table: 'agents', key: 'id', column: 'notes', mode: 'lines', where: "notes != ''", replacement: null, place: 'notebooks' },
  // Between agents: messages, tasks (request, title, result), artifacts, boards and the broker's audit.
  { table: 'agent_messages', key: 'seq', column: 'body', mode: 'lines', replacement: FORGOTTEN, place: 'betweenAgents' },
  { table: 'agent_messages', key: 'seq', column: 'data', mode: 'json', where: 'data IS NOT NULL', replacement: FORGOTTEN, place: 'betweenAgents' },
  { table: 'agent_tasks', key: 'id', column: 'instructions', mode: 'lines', replacement: FORGOTTEN, place: 'betweenAgents' },
  { table: 'agent_tasks', key: 'id', column: 'title', mode: 'title', replacement: 'Encargo', place: 'betweenAgents' },
  { table: 'agent_tasks', key: 'id', column: 'result', mode: 'lines', where: 'result IS NOT NULL', replacement: FORGOTTEN, place: 'betweenAgents' },
  { table: 'agent_tasks', key: 'id', column: 'result_data', mode: 'json', where: 'result_data IS NOT NULL', replacement: FORGOTTEN, place: 'betweenAgents' },
  { table: 'agent_artifacts', key: 'id', column: 'content', mode: 'lines', where: 'content IS NOT NULL', replacement: FORGOTTEN, place: 'betweenAgents' },
  { table: 'board_posts', key: 'seq', column: 'body', mode: 'lines', replacement: FORGOTTEN, place: 'betweenAgents' },
  { table: 'boards', key: 'id', column: 'title', mode: 'title', replacement: 'Tablero', place: 'betweenAgents' },
  { table: 'boards', key: 'id', column: 'goal', mode: 'lines', where: "goal != ''", replacement: FORGOTTEN, place: 'betweenAgents' },
  // What one agent asked another and what came back (the permission she approved is left whole: its digest is checked).
  { table: 'collaboration_requests', key: 'id', column: 'payload', mode: 'json', keys: ['question', 'result', 'reason'], replacement: FORGOTTEN, place: 'betweenAgents' },
  { table: 'agent_audit', key: 'seq', column: 'preview', mode: 'delete-row', where: 'preview IS NOT NULL', place: 'audit' },
  // What she was told or asked: notices, questions, checks, proposals, approvals, briefs and the Bitácora.
  { table: 'notifications', key: 'id', column: 'title', mode: 'title', replacement: 'Aviso', place: 'notices' },
  { table: 'notifications', key: 'id', column: 'body', mode: 'lines', replacement: FORGOTTEN, place: 'notices' },
  { table: 'notifications', key: 'id', column: 'preview', mode: 'lines', where: 'preview IS NOT NULL', replacement: FORGOTTEN, place: 'notices' },
  { table: 'notifications', key: 'id', column: 'why', mode: 'lines', where: 'why IS NOT NULL', replacement: null, place: 'notices' },
  { table: 'notifications', key: 'id', column: 'data', mode: 'json', where: 'data IS NOT NULL', replacement: FORGOTTEN, place: 'notices' },
  { table: 'asks', key: 'id', column: 'question', mode: 'title', replacement: 'Una pregunta sobre algo que pediste olvidar', place: 'questions' },
  { table: 'asks', key: 'id', column: 'why', mode: 'lines', replacement: null, place: 'questions' },
  { table: 'asks', key: 'id', column: 'options', mode: 'json', replacement: FORGOTTEN, place: 'questions' },
  { table: 'asks', key: 'id', column: 'answer', mode: 'lines', where: 'answer IS NOT NULL', replacement: FORGOTTEN, place: 'questions' },
  { table: 'checks', key: 'id', column: 'what', mode: 'lines', replacement: FORGOTTEN, place: 'checks' },
  { table: 'checks', key: 'id', column: 'reason', mode: 'lines', replacement: FORGOTTEN, place: 'checks' },
  { table: 'checks', key: 'id', column: 'result', mode: 'lines', where: 'result IS NOT NULL', replacement: FORGOTTEN, place: 'checks' },
  { table: 'checks', key: 'id', column: 'done_when', mode: 'lines', where: 'done_when IS NOT NULL', replacement: FORGOTTEN, place: 'checks' },
  { table: 'proactive_decisions', key: 'seq', column: 'evidence', mode: 'lines', replacement: null, place: 'proposals' },
  { table: 'proactive_decisions', key: 'seq', column: 'title', mode: 'title', replacement: 'Seguimiento', place: 'proposals' },
  { table: 'proactive_decisions', key: 'seq', column: 'question', mode: 'lines', replacement: FORGOTTEN, place: 'proposals' },
  { table: 'proactive_decisions', key: 'seq', column: 'reason', mode: 'lines', replacement: FORGOTTEN, place: 'proposals' },
  { table: 'automation_proposals', key: 'id', column: 'title', mode: 'title', replacement: 'Propuesta', place: 'proposals' },
  // A proposed agent: what Faro noticed, its words, and the agent its card showed. Its hashes stay (as tombstones keep
  // theirs), so the same theme is never proposed again.
  { table: 'agent_suggestions', key: 'id', column: 'theme', mode: 'title', replacement: 'Tema olvidado', place: 'proposals' },
  { table: 'agent_suggestions', key: 'id', column: 'signature', mode: 'title', replacement: '', place: 'proposals' },
  { table: 'agent_suggestions', key: 'id', column: 'spec', mode: 'json', where: 'spec IS NOT NULL', replacement: FORGOTTEN, place: 'proposals' },
  // A routine she asked for stays hers (the report counts it); what an agent or a reflection set up is cleaned.
  { table: 'tasks', key: 'id', column: 'mandate', mode: 'lines', where: 'mandate IS NOT NULL', replacement: null, place: 'routines' },
  { table: 'tasks', key: 'id', column: 'question', mode: 'lines', where: 'question IS NOT NULL', replacement: FORGOTTEN, place: 'routines' },
  { table: 'tasks', key: 'id', column: 'last_result', mode: 'lines', where: 'last_result IS NOT NULL', replacement: FORGOTTEN, place: 'routines' },
  { table: 'tasks', key: 'id', column: 'instructions', mode: 'lines', where: "created_by != 'user'", replacement: FORGOTTEN, place: 'routines' },
  { table: 'tasks', key: 'id', column: 'title', mode: 'title', where: "created_by != 'user'", replacement: 'Tarea', place: 'routines' },
  { table: 'approvals', key: 'id', column: 'title', mode: 'title', replacement: 'Una acción sobre algo que pediste olvidar', place: 'approvals' },
  { table: 'approvals', key: 'id', column: 'details', mode: 'json', replacement: FORGOTTEN, place: 'approvals' },
  { table: 'approvals', key: 'id', column: 'action', mode: 'json', replacement: FORGOTTEN, place: 'approvals' },
  { table: 'approvals', key: 'id', column: 'step', mode: 'json', where: 'step IS NOT NULL', replacement: FORGOTTEN, place: 'approvals' },
  { table: 'briefs', key: 'id', column: 'headline', mode: 'title', replacement: 'Tu día', place: 'briefs' },
  { table: 'briefs', key: 'id', column: 'data', mode: 'json', replacement: FORGOTTEN, place: 'briefs' },
  { table: 'activity', key: 'seq', column: 'title', mode: 'title', replacement: 'Algo que pediste olvidar', place: 'activity' },
  { table: 'activity', key: 'seq', column: 'detail', mode: 'json', replacement: FORGOTTEN, place: 'activity' },
  // People cards.
  { table: 'entities', key: 'id', column: 'card', mode: 'lines', where: "card != ''", replacement: null, place: 'cards' },
]

/**
 * A cheap first look at a whole text: could any line of it be said by `sayer`? Never rules out a line that sayer would
 * accept. sayer needs the id; or the memory word for word; or most of its key words (80 %, and for a delicate memory
 * with no cue of its own, half of them); or a delicate cue. A line has the words that matter only if the text has them,
 * so the text must have that many of the key words (their first four letters: sayer also matches a shorter word that
 * starts one, and a longer word that starts with it). Common words alone («cada», «mañana») no longer pass every row.
 */
export function anchorsOf(content: string, memoryId: string, sensitive: boolean): (text: string) => boolean {
  const words = terms(content)
  const cues = sensitive ? sensitiveCues(content) : []
  // With fewer than two key words sayer has no word share to count: any word or cue is the first look (as before).
  const enough = (share: number) => {
    let k = 1
    while (k / words.length < share - 1e-9) k++
    return k
  }
  const need = words.length < 2 ? 1 : sensitive && !cues.length ? Math.max(2, Math.min(enough(0.8), enough(0.5))) : enough(0.8)
  const starts = words.map((w) => w.slice(0, 4))
  const seek = [...words, ...cues]
  return (text: string) => {
    if (text.includes(memoryId)) return true
    // Without accents nor case, which is much cheaper than normalizing the whole text. Every word and cue is letters
    // and digits, so what normalize() would find, this finds too.
    const f = foldText(text)
    if (cues.some((c) => f.includes(c))) return true
    if (words.length < 2) return seek.some((w) => f.includes(w))
    let n = 0
    for (const w of starts) if (f.includes(w) && ++n >= need) return true
    return false
  }
}

export interface ScrubHooks {
  scrubMore?: (says: (line: string) => boolean, memoryId: string, content: string, o: { sensitive: boolean }) => number
  /**
   * The steps that wait for her yes, kept as they were asked: each one whose arguments `carry` it is marked on its card
   * (agents/runtime.ts carryForgotten). Returns how many.
   */
  pending?: (carries: (raw: string) => boolean) => number
  /** Whether a conversation is in a turn right now (runtime.isRunning): its turn's reasoning blocks wait for its end. */
  running?: (conversationId: string) => boolean
  /** A question it withdrew: the app is told once the forget is written (memory.ts). */
  withdrew?: (askId: string) => void
  /** A row a screen may be showing changed (its table and key, SHOWN): the screens are told once the forget is written (memory.ts). */
  shown?: (table: string, key: string | number) => void
  /** A topic instead of a memory (forgetTopic): its own test of a line, its anchors, and the stretches it was told in. */
  topic?: { says: Says; maybe: (text: string) => boolean; episodes: { conversations: string[]; rewords: Says } }
}

/**
 * What the screens show of what is cleaned here: a chat's messages and steps (their words, their calls), a chat's
 * progress, her notices and the Bitácora. A change there is told to them (ScrubHooks.shown); the rest (what a turn
 * carried in its <contexto>, what agents passed each other) no screen holds.
 */
const SHOWN = new Set(['messages.content', 'messages.tool_calls', 'conversations.task_progress', 'notifications.title', 'notifications.body', 'notifications.preview', 'notifications.why', 'notifications.data', 'activity.title', 'activity.detail'])

/**
 * Cleans every place in SCRUBBED, the agent's reasoning (scrubReasoning), automatic chat titles, the episodes, the
 * profile and (through `scrubMore`) the skills, inside the caller's transaction. Returns what changed and what stays.
 */
export function scrubMemory(db: Db, target: { id: string; content: string; sensitive: boolean }, hooks: ScrubHooks = {}): ForgetReport {
  // In-flight reflection/compaction may already have read this fact, even when it has no episode yet.
  db.setSetting('memory.continuity.revision', db.setting('memory.continuity.revision', 0) + 1)
  const report = emptyReport()
  report.memories = 1
  const says = hooks.topic?.says ?? sayer(target.content, target.id, target.sensitive)
  const maybe = hooks.topic?.maybe ?? anchorsOf(target.content, target.id, target.sensitive)
  const count = (place: string, n = 1) => {
    report.removed[place] = (report.removed[place] ?? 0) + n
    report.places += n
  }
  // What was set up about it does not run afterwards with its words cut out: a follow-up an agent or a reflection
  // scheduled is switched off, a planned check skipped, an open question withdrawn. Routines she created stay hers.
  const said = (...texts: (string | null | undefined)[]) => texts.some((t) => !!t && maybe(t) && t.split('\n').some(says))
  for (const t of db.all<{ id: string; title: string; instructions: string; mandate: string | null }>("SELECT id, title, instructions, mandate FROM tasks WHERE created_by != 'user' AND enabled = 1"))
    if (said(t.title, t.instructions, t.mandate)) (db.run('UPDATE tasks SET enabled = 0, next_run_at = NULL WHERE id = ?', t.id), count('routines'))
  for (const c of db.all<{ id: string; what: string; reason: string; done_when: string | null }>("SELECT id, what, reason, done_when FROM checks WHERE status = 'pending'"))
    if (said(c.what, c.reason, c.done_when)) (db.run("UPDATE checks SET status = 'skipped' WHERE id = ?", c.id), count('checks'))
  for (const a of db.all<{ id: string; question: string; why: string }>("SELECT id, question, why FROM asks WHERE status = 'open'"))
    if (said(a.question, a.why)) (db.run("UPDATE asks SET status = 'withdrawn', updated_at = ? WHERE id = ?", now(), a.id), count('questions'), hooks.withdrew?.(a.id))
  // An agent proposed for what was forgotten is not proposed any more: its card goes, and its topic with it.
  for (const g of db.all<{ id: string; ask_id: string | null; theme: string; signature: string; spec: string | null }>("SELECT id, ask_id, theme, signature, spec FROM agent_suggestions WHERE status = 'proposed'")) {
    const spec = parseJson<{ name?: string; tagline?: string; purpose?: string; skills?: string[] }>(g.spec, {})
    if (!said(g.theme, g.signature, spec.name, spec.tagline, spec.purpose, ...(Array.isArray(spec.skills) ? spec.skills : []))) continue
    db.run("UPDATE agent_suggestions SET status = 'forgotten', category = NULL, theme = '', signature = '', spec = NULL, token = NULL, evidence = '{}', answered_at = ? WHERE id = ? AND status = 'proposed'", now(), g.id)
    if (g.ask_id && Number(db.run("UPDATE asks SET status = 'withdrawn', updated_at = ? WHERE id = ? AND status = 'open'", now(), g.ask_id).changes)) hooks.withdrew?.(g.ask_id)
    count('proposals')
  }
  for (const c of SCRUBBED) {
    let rows: Record<string, any>[]
    try {
      rows = db.all(`SELECT ${c.key} AS k, ${c.column} AS v FROM ${c.table}${c.where ? ` WHERE ${c.where}` : ''}`)
    } catch (e: any) {
      // A column this database does not have yet: nothing of it to clean.
      log.info(`forget: skipped ${c.table}.${c.column}: ${e.message}`)
      continue
    }
    for (const r of rows) {
      const text = typeof r.v === 'string' ? r.v : ''
      if (!text || !maybe(text)) continue
      if (c.mode === 'delete-row') {
        if (says(text) || text.includes(target.content.slice(0, 30))) (db.run(`DELETE FROM ${c.table} WHERE ${c.key} = ?`, r.k), count(c.place))
        continue
      }
      if (c.mode === 'snapshot') {
        const snap = parseJson<{ text?: string; live?: string; ids?: string[]; skills?: string }>(text, {})
        const frozen = `${snap.text ?? ''}\n${snap.live ?? ''}\n${snap.skills ?? ''}`
        if (snap.ids?.includes(target.id) || frozen.split('\n').some(says)) (db.run(`UPDATE ${c.table} SET ${c.column} = '' WHERE ${c.key} = ?`, r.k), count(c.place))
        continue
      }
      let next = c.mode === 'title' ? (says(text) ? (c.replacement ?? '') : undefined) : c.mode === 'json' ? (c.keys ? cleanJsonKeys(text, c.keys, says, c.replacement ?? FORGOTTEN) : cleanJson(text, says, c.replacement ?? FORGOTTEN)) : cleanLines(text, says, c.replacement ?? null)
      if (next === undefined || next === text) continue
      // A screen takes a chat's stored progress only when it says it is newer than the one it shows (ui/src/api/store.ts
      // setTaskProgress): the cleaned one says so, or the forgotten words would stay on it.
      if (c.table === 'conversations' && c.column === 'task_progress') next = restamped(next)
      db.run(`UPDATE ${c.table} SET ${c.column} = ? WHERE ${c.key} = ?`, next, r.k)
      count(c.place)
      if (SHOWN.has(`${c.table}.${c.column}`)) hooks.shown?.(c.table, r.k)
    }
  }
  // The agent's reasoning, which conversations.history() replays to the model on every later turn.
  const reasoning = scrubReasoning(db, says, maybe, hooks.running, hooks.shown)
  if (reasoning.changed) count('reasoning', reasoning.changed)
  if (reasoning.deferred.length) report.deferred = reasoning.deferred
  // Titles Faro wrote from her first words; one she gave a chat herself stays (and is counted).
  const titles = scrubTitles(db, says, maybe, hooks.shown)
  if (titles.changed) count('titles', titles.changed)
  // Episodes: lines that say it leave the summary and the open loops, a title that says it becomes neutral, and an
  // episode with nothing left goes.
  const episodes = scrubEpisodes(db, target, says, hooks.topic?.episodes)
  if (episodes) count('episodes', episodes)
  // The profile, every section (forgetting is hers to ask, even of what she wrote there).
  const profile = db.get<{ content: string }>('SELECT content FROM profile WHERE id = 1')
  if (profile && maybe(profile.content)) {
    const next = cleanLines(profile.content, says, null)
    if (next !== undefined) (db.run('UPDATE profile SET content = ?, version = version + 1, updated_at = ? WHERE id = 1', next, now()), count('profile'))
  }
  if (hooks.scrubMore) {
    const n = hooks.scrubMore(says, target.id, target.content, { sensitive: target.sensitive })
    if (n) count('skills', n)
  }
  // A step waiting for her yes keeps what it will do (its card is cleaned above, not what runs): she is told on the card.
  const actions = hooks.pending?.((raw) => maybe(raw) && cleanJson(raw, says, FORGOTTEN) !== undefined) ?? 0
  report.kept = { ...keptAfter(db, says, maybe), titles: titles.kept, reasoning: reasoning.deferred.length, actions }
  return report
}

// ── The agent's reasoning ─────────────────────────────────────────────────────────────────────────────────

/** Reasoning a provider keeps for replay in a message's meta: Anthropic's signed thinking, OpenAI's, OpenRouter's. */
function metaReasoningText(meta: Record<string, any>): string {
  const parts: string[] = []
  for (const b of Array.isArray(meta.anthropic_content) ? meta.anthropic_content : []) if (b?.type === 'thinking' && typeof b.thinking === 'string') parts.push(b.thinking)
  for (const item of Array.isArray(meta.openai_reasoning) ? meta.openai_reasoning : []) for (const x of Array.isArray(item?.summary) ? item.summary : []) if (typeof x?.text === 'string') parts.push(x.text)
  for (const d of Array.isArray(meta.reasoning_details) ? meta.reasoning_details : []) for (const k of ['text', 'summary']) if (typeof d?.[k] === 'string') parts.push(d[k])
  return parts.join('\n')
}

/**
 * A message's meta without its reasoning blocks (signed thinking cannot be edited: it goes whole, with the encrypted
 * and redacted ones of the same message) and, when `clean`, with the strings of its tool calls cleaned. Undefined when
 * nothing changed.
 */
function scrubMeta(meta: Record<string, any>, says: Says, drop: boolean, cleanText: boolean): Record<string, any> | undefined {
  let changed = false
  const next: Record<string, any> = { ...meta }
  if (Array.isArray(meta.anthropic_content)) {
    const blocks: any[] = []
    for (const b of meta.anthropic_content) {
      if (drop && (b?.type === 'thinking' || b?.type === 'redacted_thinking')) {
        changed = true
        continue
      }
      if (b?.type === 'tool_use' && b.input !== undefined) {
        const cleaned = cleanJson(JSON.stringify(b.input), says, FORGOTTEN)
        if (cleaned !== undefined) {
          changed = true
          blocks.push({ ...b, input: JSON.parse(cleaned) })
          continue
        }
      }
      if (cleanText && b?.type === 'text' && typeof b.text === 'string') {
        const cleaned = cleanLines(b.text, says, FORGOTTEN)
        if (cleaned !== undefined) {
          changed = true
          blocks.push({ ...b, text: cleaned })
          continue
        }
      }
      blocks.push(b)
    }
    next.anthropic_content = blocks
  }
  if (drop) {
    for (const k of ['openai_reasoning', 'reasoning_details']) {
      if (k in next) {
        delete next[k]
        changed = true
      }
    }
  }
  return changed ? next : undefined
}

/**
 * The reasoning of every message that says it: its sentences leave `messages.reasoning` (DeepSeek's replay reads that
 * column), and its reasoning blocks leave `messages.meta` (Anthropic's and OpenAI's replay reads those), with the tool
 * calls inside them cleaned too. A message of a turn still running keeps its meta until the turn ends (a provider
 * needs the last thinking of a tool loop as it was): it is returned in `deferred` and counted as kept meanwhile.
 */
function scrubReasoning(db: Db, says: Says, maybe: (text: string) => boolean, running?: (conversationId: string) => boolean, told?: ScrubHooks['shown']): { changed: number; deferred: { conversationId: string; seq: number }[] } {
  let changed = 0
  const deferred: { conversationId: string; seq: number }[] = []
  const lastHers = new Map<string, number>()
  const live = (conversationId: string, seq: number) => {
    if (!running?.(conversationId)) return false
    if (!lastHers.has(conversationId)) lastHers.set(conversationId, Number(db.get("SELECT MAX(seq) AS s FROM messages WHERE conversation_id = ? AND role = 'user' AND hidden = 0", conversationId)?.s ?? 0))
    return seq > lastHers.get(conversationId)!
  }
  const rows = db.all<{ seq: number; conversation_id: string; reasoning: string | null; meta: string | null; kind: string }>(
    "SELECT m.seq, m.conversation_id, m.reasoning, m.meta, c.kind FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.role = 'assistant' AND (m.reasoning != '' OR m.meta IS NOT NULL)",
  )
  for (const r of rows) {
    const reasoning = r.reasoning ?? ''
    const meta = r.meta ? parseJson<Record<string, any> | null>(r.meta, null) : null
    const thinking = meta ? metaReasoningText(meta) : ''
    const saidHere = (t: string) => !!t && maybe(t) && sentencesOf(t).some(says)
    const reasoningSays = saidHere(reasoning)
    const drop = reasoningSays || saidHere(thinking)
    const nextReasoning = reasoningSays ? cleanSentences(reasoning, says) : undefined
    let nextMeta: Record<string, any> | undefined
    if (meta && (drop || (r.meta && maybe(r.meta)))) {
      if (live(r.conversation_id, r.seq)) {
        if (drop || scrubMeta(meta, says, false, r.kind !== 'chat')) deferred.push({ conversationId: r.conversation_id, seq: r.seq })
      } else nextMeta = scrubMeta(meta, says, drop, r.kind !== 'chat')
    }
    if (nextReasoning === undefined && nextMeta === undefined) continue
    if (nextReasoning !== undefined) db.run('UPDATE messages SET reasoning = ? WHERE seq = ?', nextReasoning, r.seq)
    if (nextMeta !== undefined) db.run('UPDATE messages SET meta = ? WHERE seq = ?', JSON.stringify(nextMeta), r.seq)
    // Its reasoning is shown under the answer.
    if (nextReasoning !== undefined) told?.('messages', r.seq)
    changed++
  }
  return { changed, deferred }
}

/** When a deferred turn ends: its messages lose their reasoning blocks (no need to know what they said). */
export function dropMetaReasoning(db: Db, seqs: number[]): number {
  let n = 0
  for (const seq of seqs) {
    const r = db.get<{ meta: string | null }>('SELECT meta FROM messages WHERE seq = ?', seq)
    const meta = r?.meta ? parseJson<Record<string, any> | null>(r.meta, null) : null
    if (!meta) continue
    const next = scrubMeta(meta, () => false, true, false)
    if (next) (db.run('UPDATE messages SET meta = ? WHERE seq = ?', JSON.stringify(next), seq), n++)
  }
  return n
}

// ── Chat titles ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * Titles that say it. One Faro wrote (a chat's first words, a short title it gave, or a task's name) becomes neutral
 * («Conversación del 3 de noviembre») and Faro does not name that chat again (agents/titles.ts: her words there still
 * say it); one she gave a chat herself is hers and is counted as kept. The title a chat had before goes too.
 */
function scrubTitles(db: Db, says: Says, maybe: (text: string) => boolean, told?: ScrubHooks['shown']): { changed: number; kept: number } {
  let changed = 0
  let kept = 0
  for (const c of db.all<{ id: string; title_before: string }>("SELECT id, title_before FROM conversations WHERE title_before != ''")) {
    if (maybe(c.title_before) && says(c.title_before)) db.run("UPDATE conversations SET title_before = '' WHERE id = ?", c.id)
  }
  for (const c of db.all<{ id: string; title: string; kind: string; created_at: string; title_by: string | null }>("SELECT id, title, kind, created_at, title_by FROM conversations WHERE title != ''")) {
    if (!maybe(c.title) || !says(c.title)) continue
    // Faro titles a chat with the start of the message that opened it (runtime.ts): a title that is the start of one
    // of her messages there is Faro's (chats from before title_by was kept say so only this way).
    const shown = c.title.replace(/…$/, '').trim()
    const hers = () => db.all<{ content: string }>("SELECT content FROM messages WHERE conversation_id = ? AND role = 'user' AND hidden = 0 ORDER BY seq LIMIT 50", c.id)
    const automatic = c.title_by === 'person' ? false : c.title_by === 'words' || c.title_by === 'faro' || c.kind !== 'chat' || (!!shown && hers().some((m) => m.content.replace(/\s+/g, ' ').trim().startsWith(shown)))
    if (!automatic) {
      kept++
      continue
    }
    db.run('UPDATE conversations SET title = ?, title_by = NULL WHERE id = ?', neutralTitle(c.created_at), c.id)
    told?.('conversations', c.id)
    changed++
  }
  return { changed, kept }
}

/** «Habló de salud»: the line a reflection writes in place of a delicate thing (memory/reflect.ts). */
const DELICATE_PLACEHOLDER = /^[-*•\s]*habl[oó] de (un tema de |temas de )?(salud|dinero|deudas|creencias|religi[oó]n|pol[ií]tica|sexualidad|asuntos legales|un asunto legal|conflictos familiares|un tema delicado|algo delicado)\b/i

/** Episodes that say a forgotten memory, or came with it from the same stretch: rewritten, or deleted when empty. */
function scrubEpisodes(db: Db, target: { id: string; content: string; sensitive: boolean }, says: Says, topic?: { conversations: string[]; rewords: Says }): number {
  let n = 0
  for (const e of db.all<{ id: string; conversation_id: string; title: string; summary: string; open_loops: string; memory_ids: string | null; ended_at: string }>('SELECT id, conversation_id, title, summary, open_loops, memory_ids, ended_at FROM episodes')) {
    const ids = parseJson<string[]>(e.memory_ids, [])
    // An episode of a stretch where she told it (a topic she asked to forget) was written from her very words: it
    // also loses the lines that reword them («Debe esperar media hora antes de desayunar») and the stand-in a
    // reflection writes for a delicate thing («Habló de salud»).
    const told = !!topic?.conversations.includes(e.conversation_id)
    const tied = ids.includes(target.id) || told
    // An episode from the same stretch also loses the lines that reword it (it was written from the same words).
    const hit = told
      ? (line: string) => says(line) || topic!.rewords(line) || DELICATE_PLACEHOLDER.test(line.trim())
      : tied
        ? (line: string) => says(line) || sayer(target.content, target.id, true)(line)
        : says
    const summary = cleanLines(e.summary, hit, null)
    const loops = parseJson<string[]>(e.open_loops, [])
    const keptLoops = loops.filter((l) => !hit(l))
    const title = hit(e.title)
    if (summary === undefined && keptLoops.length === loops.length && !title && !(tied && ids.includes(target.id))) continue
    const nextSummary = (summary ?? e.summary).split('\n').filter((l) => l.trim() && !/^[-*•\s]*$/.test(l)).join('\n')
    if (!nextSummary.trim() && !keptLoops.length) {
      forgetEpisodeRows(db, [e.id])
      n++
      continue
    }
    const nextIds = ids.filter((x) => x !== target.id)
    const rest = `${nextSummary}\n${keptLoops.join('\n')}`
    const delicate = sensitiveCategory(rest)
    db.run(
      `UPDATE episodes SET title = ?, summary = ?, open_loops = ?, memory_ids = ?, sensitivity = CASE WHEN ? IS NOT NULL OR sensitivity = 'sensitive' AND ? > 0 THEN 'sensitive' ELSE 'normal' END,
       sensitive_category = CASE WHEN ? IS NOT NULL THEN ? WHEN ? > 0 THEN sensitive_category ELSE NULL END WHERE id = ?`,
      title ? neutralTitle(e.ended_at) : e.title,
      nextSummary,
      JSON.stringify(keptLoops),
      JSON.stringify(nextIds),
      delicate ?? null,
      stillDelicate(db, nextIds),
      delicate ?? null,
      delicate ?? null,
      stillDelicate(db, nextIds),
      e.id,
    )
    n++
  }
  return n
}

/** How many of these memories are delicate (an episode stays sensitive while one is). */
function stillDelicate(db: Db, ids: string[]): number {
  if (!ids.length) return 0
  return Number(db.get(`SELECT COUNT(*) AS n FROM memories WHERE sensitivity = 'sensitive' AND id IN (${ids.map(() => '?').join(',')})`, ...ids)?.n ?? 0)
}

/** «Conversación del 3 de noviembre»: a title that says nothing of what was forgotten. */
export function neutralTitle(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? 'Conversación' : `Conversación del ${d.toLocaleDateString(language().locale, { day: 'numeric', month: 'long' })}`
}

/**
 * Deletes episodes and the lines of later contexts that recalled them («Conversación relacionada (…): título…»).
 * Returns how many episodes went.
 */
export function forgetEpisodeRows(db: Db, ids: string[]): number {
  let n = 0
  for (const episodeId of ids) {
    const e = db.get<{ title: string; conversation_id: string; to_seq: number }>('SELECT title, conversation_id, to_seq FROM episodes WHERE id = ?', episodeId)
    if (!e) continue
    db.setSetting('memory.continuity.revision', db.setting('memory.continuity.revision', 0) + 1)
    const key = `memory.continuity.skip:${e.conversation_id}`
    db.setSetting(key, Math.max(db.setting(key, 0), e.to_seq))
    const origin = `%"conversationId":"${e.conversation_id}"%`
    // A recalled transcript may already have become a tool result or a compacted summary in another chat.
    const derived = db.all<{ conversation_id: string }>("SELECT DISTINCT conversation_id FROM messages WHERE ((context LIKE '%Continuidad entre tus chats%' OR context LIKE '%Decisiones humanas verificadas%') AND context LIKE ?) OR (tool_name = 'conversation_recall' AND content LIKE ?)", origin, origin)
    for (const row of derived) db.run("UPDATE conversations SET summary = '', memory_snapshot = '' WHERE id = ?", row.conversation_id)
    db.run("UPDATE messages SET content = '(Conversación de origen olvidada)' WHERE tool_name = 'conversation_recall' AND content LIKE ?", origin)
    for (const row of db.all<{ seq: number; context: string }>("SELECT seq, context FROM messages WHERE context LIKE '%Continuidad entre tus chats%' OR context LIKE '%Decisiones humanas verificadas%'")) {
      const cleaned = cleanLines(row.context, (line) => line.includes(`\"conversationId\":\"${e.conversation_id}\"`), null)
      if (cleaned !== undefined) db.run('UPDATE messages SET context = ? WHERE seq = ?', cleaned, row.seq)
    }
    db.run('DELETE FROM episodes WHERE id = ?', episodeId)
    try {
      db.run('DELETE FROM user_dossier_nodes WHERE evidence_ids_json LIKE ?', `%${episodeId}%`)
    } catch {}
    n++
    const quoted = (line: string) => line.startsWith('Conversación relacionada') && line.includes(e.title)
    for (const r of db.all<{ seq: number; context: string }>("SELECT seq, context FROM messages WHERE context LIKE '%Conversación relacionada%' AND recalled LIKE ?", `%${episodeId}%`)) {
      const next = cleanLines(r.context, quoted, null)
      if (next !== undefined) db.run('UPDATE messages SET context = ? WHERE seq = ?', next, r.seq)
    }
  }
  return n
}

/**
 * What forgetting does not touch, so nobody claims it did: her own messages and her agents' replies in her chats
 * that still say it (she deletes those conversations herself), and routines she set up that mention it.
 */
function keptAfter(db: Db, says: Says, maybe: (text: string) => boolean): Omit<ForgetReport['kept'], 'titles' | 'reasoning'> {
  const conversations = new Set<string>()
  let messages = 0
  for (const r of db.all<{ conversation_id: string; content: string }>(
    "SELECT m.conversation_id, m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.kind = 'chat' AND (m.role = 'assistant' OR (m.role = 'user' AND m.source NOT LIKE 'agent:%'))",
  )) {
    if (!maybe(r.content) || !r.content.split('\n').some(says)) continue
    messages++
    conversations.add(r.conversation_id)
  }
  let routines = 0
  for (const t of db.all<{ title: string; instructions: string }>("SELECT title, instructions FROM tasks WHERE created_by = 'user'")) if (says(t.title) || t.instructions.split('\n').some(says)) routines++
  return { messages, conversations: conversations.size, routines }
}

/**
 * One sentence for the agent and for Memoria: what went, and what stays (never more than what happened). `topic`: she
 * asked to forget something she told, whether or not it had become a memory (forgetTopic).
 */
export function forgetSummary(r: ForgetReport, opts: { topic?: boolean } = {}): string {
  const LABEL: Record<string, string> = {
    context: 'contextos de conversación',
    toolResults: 'resultados de herramientas',
    toolCalls: 'llamadas a herramientas',
    reasoning: 'razonamientos internos del agente',
    titles: 'títulos de conversación',
    betweenAgents: 'mensajes y encargos entre agentes',
    summaries: 'resúmenes',
    frozenPrompts: 'memorias congeladas de conversaciones',
    queue: 'mensajes en cola',
    notebooks: 'cuadernos',
    audit: 'registros de auditoría',
    notices: 'avisos',
    questions: 'preguntas',
    checks: 'revisiones',
    proposals: 'propuestas',
    routines: 'tareas',
    approvals: 'aprobaciones',
    briefs: 'resúmenes del día',
    activity: 'filas de la Bitácora',
    cards: 'fichas de personas',
    episodes: 'conversaciones resumidas',
    profile: 'tu perfil',
    skills: 'habilidades',
  }
  const parts = Object.entries(r.removed)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => (k === 'profile' ? LABEL[k]! : `${n} ${LABEL[k] ?? k}`))
  const where = parts.length ? ` y lo quité de: ${parts.join(', ')}` : ''
  const gone = opts.topic
    ? r.memories
      ? `Borré ${r.memories === 1 ? 'el recuerdo que había' : `los ${r.memories} recuerdos que había`} sobre eso${where}.`
      : parts.length
        ? `No había ningún recuerdo guardado sobre eso, pero lo quité de: ${parts.join(', ')}.`
        : 'No había ningún recuerdo guardado sobre eso ni ningún otro rastro.'
    : `Borré ${r.memories === 1 ? 'el recuerdo' : `${r.memories} recuerdos`}${where}.`
  const stays: string[] = []
  if (r.kept.messages) stays.push(`${r.kept.messages} mensaje(s) en ${r.kept.conversations} conversación(es) contigo (se borran borrando esas conversaciones)`)
  if (r.kept.titles) stays.push(`${r.kept.titles} título(s) que pusiste tú a una conversación`)
  if (r.kept.routines) stays.push(`${r.kept.routines} tarea(s) que creaste tú y lo mencionan (están en Tareas)`)
  if (r.kept.reasoning) stays.push('el razonamiento interno de este mismo turno, que se borra en cuanto termine')
  if (r.kept.actions) stays.push(`${r.kept.actions} acción(es) que esperan tu aprobación y aún lo llevan: si la apruebas, se hace tal como se pidió (su tarjeta lo dice, para que decidas)`)
  return stays.length ? `${gone} Sigue apareciendo en: ${stays.join('; ')}.` : `${gone} No queda en ningún otro sitio.`
}

// ── Forgetting a topic she told, memory or not (docs/profundidad, second round: «Olvida lo del tiroides…») ──────

export interface Topic {
  /** A stand-in id: what a line carries if it quoted this very forget. */
  id: string
  /** The delicate cues it is about («tiroid», «levoti», «medica»). */
  cues: string[]
  /** Her sentences that told it. */
  sentences: string[]
  /** The conversations she told it in, and the replies there (episodes of those stretches reword both). */
  conversations: string[]
  replies: string[]
}

const HER_SOURCES = new Set(['mac', 'iphone', 'desktop', 'web'])

/**
 * What she asks to forget, from her words: the delicate cues of her request («lo del tiroides y la medicación») and
 * every sentence of hers in the last month that shares one, widened once by the specific cues of those sentences (the
 * medicine she named with the illness, never «diagnóstico» alone). A request with no delicate word of its own
 * («olvida lo que te acabo de contar») is about her last delicate message in this chat, within two hours. Undefined
 * when nothing delicate is found: then it is not a delicate topic.
 */
export function forgetTopic(db: Db, conversationId: string, text: string, opts: { exceptSeq?: number; at?: Date } = {}): Topic | undefined {
  const at = opts.at ?? new Date()
  const since = new Date(at.getTime() - 30 * 86_400_000).toISOString()
  const hers = db
    .all<{ seq: number; conversation_id: string; content: string; created_at: string; source: string }>(
      "SELECT m.seq, m.conversation_id, m.content, m.created_at, m.source FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.role = 'user' AND m.hidden = 0 AND c.incognito = 0 AND m.created_at >= ? ORDER BY m.seq DESC LIMIT 3000",
      since,
    )
    .filter((m) => HER_SOURCES.has(m.source) && m.seq !== opts.exceptSeq)
  let cues = sensitiveCues(text)
  if (!cues.length) {
    const recent = new Date(at.getTime() - 2 * 3_600_000).toISOString()
    const last = hers.find((m) => m.conversation_id === conversationId && m.created_at >= recent && sensitiveCues(m.content).length)
    if (!last) return undefined
    cues = sensitiveCues(last.content)
  }
  const pick = (wanted: string[]) => {
    const out: { seq: number; conversation_id: string; sentence: string }[] = []
    for (const m of hers) for (const sentence of sentencesOf(m.content)) if (sensitiveCues(sentence).some((c) => wanted.includes(c))) out.push({ seq: m.seq, conversation_id: m.conversation_id, sentence: sentence.trim() })
    return out
  }
  let found = pick(cues)
  // Widened once by what is specific to it: the medicine named with the illness, not «diagnóstico» or «salud».
  const wider = [...new Set(found.flatMap((f) => sensitiveCues(f.sentence)).filter((c) => !cues.includes(c) && !GENERIC_CUES.has(c)))]
  if (wider.length) {
    cues = [...cues, ...wider]
    found = pick(cues)
  }
  const conversations = [...new Set([conversationId, ...found.map((f) => f.conversation_id)])]
  // The agent's answers right after she told it (the turn that followed): an episode rewords them too.
  const replies: string[] = []
  for (const f of found) {
    const next = db.get<{ s: number }>("SELECT MIN(seq) AS s FROM messages WHERE conversation_id = ? AND seq > ? AND role = 'user' AND hidden = 0", f.conversation_id, f.seq)?.s
    for (const r of db.all<{ content: string }>("SELECT content FROM messages WHERE conversation_id = ? AND seq > ? AND (? IS NULL OR seq < ?) AND role = 'assistant'", f.conversation_id, f.seq, next ?? null, next ?? null)) if (r.content.trim()) replies.push(r.content)
  }
  // Her request itself may tell it too («olvida que tomo sertralina, no lo guardes»): its delicate sentences count.
  const own = sentencesOf(text).filter((x) => sensitiveCues(x).length).map((x) => x.trim())
  return { id: `forget_${sha256(`${conversationId}|${text}|${at.toISOString()}`).slice(0, 12)}`, cues, sentences: [...new Set([...found.map((f) => f.sentence), ...own])], conversations, replies }
}

/**
 * Whether a line says the topic: one of its delicate cues, one of her sentences word for word, or nearly all the key
 * words of one in a line not much longer. `rewords` (for episodes of the stretches she told it in): most of a line's
 * key words come from her sentences or the agent's replies there.
 */
export function topicSayer(topic: Topic): { says: Says; maybe: (text: string) => boolean; rewords: Says } {
  const whole = topic.sentences.map((s) => ({ norm: normalize(s), terms: terms(s) }))
  const told = terms([...topic.sentences, ...topic.replies].join('\n'))
  const says = (line: string) => {
    if (line.includes(topic.id)) return true
    const cues = sensitiveCues(line)
    if (cues.some((c) => topic.cues.includes(c))) return true
    const n = normalize(line)
    if (!n) return false
    const t = terms(line)
    return whole.some((w) => (w.norm.length >= 12 && n.includes(w.norm)) || (w.terms.length >= 3 && containedIn(w.terms, t) >= 0.8 && t.length <= w.terms.length * 3 + 2))
  }
  const maybe = (text: string) => {
    if (text.includes(topic.id)) return true
    const n = normalize(text)
    return topic.cues.some((c) => n.includes(c)) || whole.some((w) => w.terms.some((x) => n.includes(x)))
  }
  const rewords = (line: string) => {
    const t = terms(line)
    return t.length >= 3 && containedIn(t, told) >= 0.6
  }
  return { says, maybe, rewords }
}

/**
 * What the agent reads at the start of the turn where she asked to forget a delicate topic: Faro already did it, in
 * code, everywhere; what to tell her (the summary, never the datum); what not to do (search it, ask other agents to
 * delete it, plan a follow-up about it); and that she can delete the chat itself.
 */
export function forgotNote(summary: string): string[] {
  return [
    'Tu persona acaba de pedir que olvides algo delicado que contó. Faro ya lo hizo en código, en todas partes (también en lo de tus otros agentes):',
    `- ${summary}`,
    'Díselo así, en una o dos frases, sin repetir el dato y sin decir más de lo que pasó. No lo busques en la memoria, no se lo pidas a otros agentes y no te apuntes revisiones ni tareas sobre esto. Si quiere que tampoco quede en sus mensajes, dile que puede borrar esa conversación entera desde la lista de conversaciones.',
  ]
}
