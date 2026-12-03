import { redditCommentIdentity } from '../../../../shared/reddit-comment.ts'
import { articleDates, type ArticleDates } from '../../../../shared/article-dates.ts'
import type { Message } from '../../api/store.ts'
import { arrange, group, readTurn, shownStretches, type ChatMessage, type Reading, type Stretch } from './turn.ts'
import { visualImages } from './visual/read.ts'
import { cleanUrl, turnSources } from './steps.ts'
import { vaultHost } from '../../../../shared/vault-hosts.ts'

/*
 * The conversation as the rows the screen draws (ui/test/thread.test.ts). Pure: views/Faro.tsx and chat/Thread.tsx
 * only paint what this says.
 *
 * What it settles:
 *  - Order: her messages and Faro's turns as the model read them (turn.ts `arrange`, `group`); hers still waiting
 *    for the agent — written while it worked, or that did not reach the Mac — go last, after the turn at work.
 *  - Keys that never change under a row: her bubble keeps the key it was born with when the server's copy takes its
 *    place, and a turn of Faro's is named after the row before it, so the empty turn drawn the moment a run starts
 *    is the same row its first words land in. Nothing is taken down and put up again, so nothing blinks.
 *  - One live turn at most: the last one, and only while the run is under way.
 *  - A run's error is said once: by the line the server saved, or else by the one the run left behind.
 */

/** A reply in flight, as the store keeps it. */
export interface DraftLike {
  messageId?: string
  text: string
  reasoning?: string
  tools: string[]
}

export type Row =
  | { kind: 'hers'; key: string; message: ChatMessage }
  | { kind: 'agent'; key: string; stretches: Stretch[]; live: boolean }
  | { kind: 'error'; key: string; message: ChatMessage; last: boolean }
  | { kind: 'note'; key: string; message: ChatMessage }

export interface ThreadView {
  rows: Row[]
  /** Hers that wait: queued for the agent, on their way while it works, or that did not go. */
  waiting: ChatMessage[]
  /** A saved line already says what went wrong with the last run. */
  savedError: boolean
  /** Nothing said yet and nothing under way. */
  empty: boolean
}

export function threadRows(
  list: ChatMessage[],
  {
    running,
    keyOf = (m) => m.id,
    midTurn = () => false,
  }: {
    running: boolean
    /** The key her bubble was born with (the store's `sent[id].key`), or its id. */
    keyOf?: (m: ChatMessage) => string
    /** Whether a bubble of hers was sent while the agent worked. */
    midTurn?: (m: ChatMessage) => boolean
  },
): ThreadView {
  const arranged = arrange(list)
  // Hers sent while nothing ran is simply the next thing said: it stands in its place at once, not among the waiting.
  const fresh = arranged.waiting.filter((m) => m.pending && !m.failed && !m.queued && !midTurn(m))
  const waiting = arranged.waiting.filter((m) => !fresh.includes(m))
  const turns = group([...arranged.settled, ...fresh])
  // After «Reintentar» the new answer takes the place of what it redoes: the error or the «lo paraste» before it goes.
  const kept = turns.filter((t, i) => !((t.kind === 'error' || t.kind === 'stop') && turns[i + 1]?.kind === 'agent' && turns[i + 1]!.stretches?.[0]?.mark?.source === 'retry'))
  const rows: Row[] = []
  let prev = 'top'
  for (const t of kept) {
    const m = t.messages[0]
    let row: Row
    if (t.kind === 'user') row = { kind: 'hers', key: keyOf(m!), message: m! }
    else if (t.kind === 'error') row = { kind: 'error', key: m!.id, message: m!, last: false }
    else if (t.kind === 'note') row = { kind: 'note', key: m!.id, message: m! }
    else row = { kind: 'agent', key: `a:${prev}`, stretches: t.kind === 'stop' ? [{ messages: t.messages }] : shownStretches(t.stretches ?? []).shown, live: false }
    rows.push(row)
    prev = row.key
  }
  const last = rows[rows.length - 1]
  if (running) {
    if (last?.kind === 'agent') last.live = true
    else rows.push({ kind: 'agent', key: `a:${prev}`, stretches: [{ messages: [] }], live: true })
  } else if (last?.kind === 'error') last.last = true
  const visible = list.filter((m) => !m.hidden)
  const lastMine = visible.map((m) => m.role === 'user').lastIndexOf(true)
  return {
    rows,
    waiting,
    savedError: visible.some((m, i) => i > lastMine && m.source === 'error'),
    empty: !rows.length && !waiting.length && !running,
  }
}

/** Assistant entries that are the agent speaking for itself (turn.ts reads its answer and its notes from these). */
const SPOKEN = new Set(['agent', 'stopped', 'note', 'paused', 'interrupted'])

/** The reply in flight as one more message of the turn: its words are the answer until a step says they were a note. */
export function draftMessage(conversationId: string, draft: DraftLike, after: number): Message {
  return {
    id: draft.messageId ?? 'draft',
    seq: after + 0.5,
    conversationId,
    role: 'assistant',
    content: draft.text,
    reasoning: draft.reasoning ?? '',
    toolCalls: draft.tools.length ? draft.tools.map((name, i) => ({ id: `live${i}`, name, arguments: '' })) : undefined,
    source: 'agent',
    hidden: false,
    createdAt: '',
  }
}

export interface StretchView {
  /** Stable while only the draft's words change. */
  saved: Message[]
  inFlight?: Message
  /** The stretch's messages, with the reply in flight last while it is being written. */
  messages: Message[]
  reading: Reading
  /** The answer is still being written (its last words are the draft's). */
  writing: boolean
  /** Saved lines that are not the agent's own voice (an introduction, a receipt of the Cofre): shown as they are. */
  plain: Message[]
  /** Charts, tables and decks a tool showed. */
  visuals: Message[]
  /** Pictures a tool showed or made, but for the ones a gallery or a slide of the same stretch already shows in its place. */
  pictures: { id: string; mime: string }[]
  /** She stopped it. */
  stopped: boolean
}

export interface Source {
  url: string
  section?: string
  /** The site as she reads it: «kitco.com». */
  site: string
  /** The step's message that read or found it: what opens it in Faro's reader and names it to the Mac (api/reader.ts). */
  from?: string
  /** Its title as that step said it, when it said one: what the slip and the reader show before the Mac answers. */
  title?: string
}

/** Steps that do something somewhere: a turn that took one was not reading to answer, and has no «Fuentes». */
const ACTS = /^(browser_(click|type|actions|fill_login|fill_card|select|key|upload|handoff)|mac_(?!screenshot|apps)|mail_(send|draft)|imessage_send|payment_|purchase_|vault_|calendar_(create|update|delete)|apple_calendar_write|reminder_create|notes_create|shell_run)/
/** A step in a page declared only to move around in it (tools/effects.ts «navegar»): reading, not acting. */
const BROWSING = /^browser_(click|key|actions)$/

function acts(call: { name: string; arguments: string }): boolean {
  if (!ACTS.test(call.name)) return false
  if (!BROWSING.test(call.name)) return true
  try {
    const a = JSON.parse(call.arguments || '{}')
    const effects = Array.isArray(a.steps) ? a.steps.map((s: { efecto?: unknown }) => s?.efecto) : [a.efecto]
    return !effects.every((e: unknown) => e === 'navegar')
  } catch {
    return true
  }
}

/**
 * Where an answer came from, for the line under it: the pages a turn read (their final address, not the one asked
 * for; never one that failed, was refused or was a human-verification page: steps.ts turnSources), up to five.
 * Ordinary pages share a button per site. Verified manual sections keep their headings and exact addresses.
 * Without the address's tokens or credentials, never a password manager's page nor one of this Mac. A
 * turn that acted (bought, sent, filled) read pages to do it, not to answer: none.
 */
export function sourcesOf(messages: readonly Message[], max = 5): Source[] {
  if (messages.some((m) => m.toolCalls?.some(acts))) return []
  const out: Source[] = []
  for (const found of turnSources(messages as Message[])) {
    let url: URL
    try {
      url = new URL(found.section ? found.url : cleanUrl(found.url))
    } catch {
      continue
    }
    url.username = ''
    url.password = ''
    if (!/^https?:$/.test(url.protocol) || vaultHost(url.href) || /^(localhost|127\.|10\.|192\.168\.|0\.|\[)|\.local$/.test(url.hostname)) continue
    const site = url.hostname.replace(/^(www|m|amp)\./, '')
    const title = found.title.replace(/\s+/g, ' ').trim().slice(0, 200)
    const duplicate = out.some(x => found.section ? x.url === url.href : x.site === site && !redditCommentIdentity(x.url))
    if (out.length < max && !duplicate) out.push({ url: url.href, site, ...(found.section ? { section: found.section } : {}), ...(found.from ? { from: found.from } : {}), ...(title ? { title } : {}) })
  }
  return out
}

/** What the slip over a source says (GET /api/reader/peek/…), as the Mac sent it: words only. */
export interface Peek extends ArticleDates {
  commentUnavailable?: 'missing' | 'withdrawn'
  movedToSite?: string
  url: string
  site: string
  title?: string
  /** The page's own line about itself: outside words, drawn as text. */
  description?: string
  minutes?: number
  /** It reads in Faro's reader; else it opens outside. */
  readable: boolean
}

const words = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, max) : undefined)

/** The slip's answer, read with care: anything that is not its shape is left out; a wrong whole is undefined. */
export function peekOf(raw: unknown): Peek | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const url = typeof o.url === 'string' && o.url.length <= 2000 && /^https?:\/\//i.test(o.url) ? o.url : undefined
  const site = words(o.site, 120)
  if (!url || !site || typeof o.readable !== 'boolean') return undefined
  const out: Peek = { url, site, readable: o.readable }
  if (!o.readable && (o.commentUnavailable === 'missing' || o.commentUnavailable === 'withdrawn')) return { ...out, commentUnavailable: o.commentUnavailable }
  const movedToSite = words(o.movedToSite, 253)
  if (!o.readable && movedToSite) return { ...out, movedToSite }
  const title = words(o.title, 300)
  if (title) out.title = title
  const description = words(o.description, 400)
  if (description) out.description = description
  Object.assign(out, articleDates(o))
  if (o.readable && typeof o.minutes === 'number' && Number.isInteger(o.minutes) && o.minutes >= 1 && o.minutes <= 120) out.minutes = o.minutes
  return out
}

/**
 * One stretch of a turn, read: what is the answer and what were notes on the way (turn.ts), with the reply in flight
 * counted in. A draft whose message is already saved (its id is among the stretch's) adds nothing: the words are not
 * said twice in the frame where one becomes the other.
 */
export function readStretch(stretch: Stretch, conversationId: string, { live = false, draft }: { live?: boolean; draft?: DraftLike } = {}): StretchView {
  const saved = stretch.messages as Message[]
  const inFlight = live && draft && (draft.text || draft.tools.length) && !saved.some((m) => m.id === draft.messageId) ? draftMessage(conversationId, draft, saved[saved.length - 1]?.seq ?? 0) : undefined
  const messages = inFlight ? [...saved, inFlight] : saved
  const reading = readTurn(messages, { live })
  const placed = new Set(saved.flatMap((m) => (m.visual ? visualImages(m.visual) : [])))
  return {
    saved,
    inFlight,
    messages,
    reading,
    writing: !!inFlight && reading.answerIds.includes(inFlight.id),
    plain: saved.filter((m) => m.role === 'assistant' && !SPOKEN.has(m.source) && m.source !== 'stop' && m.source !== 'error' && !!m.content.trim()),
    visuals: saved.filter((m) => m.visual !== undefined && m.visual !== null),
    pictures: saved.filter((m) => m.role !== 'user').flatMap((m) => m.images ?? []).filter((image) => !placed.has(image.id)),
    stopped: saved.some((m) => m.source === 'stop'),
  }
}
