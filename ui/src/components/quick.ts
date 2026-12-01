import { isOneTimeCodeText, isVaultSecretText } from '../../../shared/vault-chat.ts'
import { t as tx } from '../i18n/index.ts'
import type { ToolName } from './chat/steps.ts'
import { readStretch, threadRows, type DraftLike, type Row } from './chat/thread.ts'
import type { ChatMessage } from './chat/turn.ts'
import { lineEvents, liveLine, stepRows, workSummary, type LineNow } from './chat/work.ts'

/*
 * The ⌥Space panel (views/Quick.tsx) as rules with no screen in them (ui/test/quick.test.ts):
 *
 *  - what never leaves from the panel: words that look like a password, a key, a card or a one-time code;
 *  - what the panel shows of a turn: her question, the one line of what Faro is doing or did, its answer, and
 *    whether it needs her in the app. Nothing here reads a conversation on its own: the rows, the answer and the
 *    line are the chat's (chat/thread.ts, chat/turn.ts, chat/work.ts), so the panel can never claim more than the
 *    conversation does;
 *  - the one quiet line under the bar, how tall the window is asked to be, and when a finished answer is put away.
 */

// ── What does not leave from here ────────────────────────────────────────────────────────────────────────

export type Guard = 'code' | 'secret'

/** Thirteen to nineteen digits, in groups or not, that add up as a card number does (Luhn). */
export function looksLikeCard(text: string): boolean {
  for (const m of text.matchAll(/(?<!\d[ -]?)\d(?:[ -]?\d){12,18}(?![ -]?\d)/g)) {
    const digits = m[0].replace(/\D/g, '')
    if (/^(\d)\1+$/.test(digits)) continue
    let sum = 0
    for (let i = digits.length - 1, double = false; i >= 0; i--, double = !double) {
      const d = digits.charCodeAt(i) - 48
      sum += double ? (d * 2 > 9 ? d * 2 - 9 : d * 2) : d
    }
    if (sum % 10 === 0) return true
  }
  return false
}

/**
 * Why these words are not sent from the panel, nor kept: the composer's own checks (shared/vault-chat.ts: a
 * one-time code, a password, a key, a whole login) and a card number. In the app each has its private place; the
 * panel has none, so it only says where they go.
 */
export function guardOf(text: string): Guard | null {
  if (isOneTimeCodeText(text)) return 'code'
  if (isVaultSecretText(text) || looksLikeCard(text)) return 'secret'
  return null
}

// ── The one quiet line under the bar ─────────────────────────────────────────────────────────────────────

/** Something the panel has to say about what she just did (never an answer). */
export type Say = Guard | 'waking' | 'offline' | 'unsent' | 'lost' | 'locked' | 'noResume' | 'noMic' | 'unheard' | 'noWords' | 'voiceFailed'

export interface QuickNote {
  say: Say | 'paused'
  /** It ends with «Abrir en Faro»: what she wants to do is done there. */
  open: boolean
}

const OPENS = new Set<Say>(['secret', 'locked', 'offline', 'noResume'])

/**
 * Why something of hers did not go, read from the server's status code — never from its words, which can repeat
 * what she wrote or said. No status (the Mac did not answer at all) adds nothing to the line.
 */
export type Why = 'denied' | 'changed' | 'tooMuch' | 'inside'

export function whyOf(error: unknown): Why | undefined {
  const status = error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined
  if (typeof status !== 'number') return undefined
  if (status === 401 || status === 403) return 'denied'
  if (status === 404 || status === 409 || status === 410) return 'changed'
  if (status === 413 || status === 429) return 'tooMuch'
  return status >= 500 && status < 600 ? 'inside' : undefined
}

/**
 * One line at most. What she is typing right now comes first (it will not be sent), then what was just said to
 * her, and only then that Faro is paused.
 */
export function quickNote({ guard, said, paused }: { guard: Guard | null; said: Say | null; paused: boolean }): QuickNote | null {
  const say = guard ?? said
  if (say) return { say, open: OPENS.has(say) }
  return paused ? { say: 'paused', open: false } : null
}

// ── One turn, as the panel shows it ──────────────────────────────────────────────────────────────────────

export interface QuickTurnInput {
  conversationId: string
  /** The conversation's messages, as the store holds them. */
  messages: ChatMessage[]
  /** The last message before her question: the turn is what comes after. */
  after: number
  running: boolean
  /** The reply in flight. */
  draft?: DraftLike & { retries?: number }
  /** What the run left behind when it failed (the store's `errors`). */
  error?: string
  /** The tools of the permissions waiting in this conversation. */
  approvals?: string[]
  /** How many questions with buttons Faro asked in this turn and still wait (`asksInTurn`). */
  asks?: number
  /** «Te toca»: Faro handed her the Mac or its browser and waits. */
  handoff?: boolean
  /** Nothing has happened in the reply for a while («Todavía pensando»). */
  long?: boolean
  /** Whether a message of hers was sent while Faro worked (the store's `sent`). */
  midTurn?: (m: ChatMessage) => boolean
  names?: Map<string, ToolName>
}

export interface QuickTurn {
  /** Her question, as the conversation holds it. */
  question: string
  /** Written while Faro was at something else: it has not read it yet, so nothing on screen answers it. */
  queued: boolean
  /** The answer so far: one text per stretch of the turn that said something (it goes on after a permission). */
  answers: string[]
  /** The last of them is still being written. */
  writing: boolean
  /** Faro is at it: a step under way, or no words of the answer yet. */
  working: boolean
  /** What it is doing now, or what it did — only what happened is said as done (chat/work.ts). */
  line?: LineNow
  /** It cannot go on without her; the cards are in the app. */
  needs?: 'permission' | 'question' | 'handoff'
  /** The turn has something the panel does not draw (a chart, a picture, a receipt). */
  more: boolean
  /** What went wrong, in the server's words. */
  failed?: string
}

type AgentRow = Extract<Row, { kind: 'agent' }>

/**
 * The questions with buttons that keep this turn: open in its conversation and asked since she sent hers (`sentAt`,
 * ms). One left open from an earlier day waits in the Bitácora; it is not why this answer stops, and the panel does
 * not say it is. A question whose time cannot be read counts: a need is never hidden on a doubt.
 */
export function asksInTurn(open: { conversationId: string | null; createdAt: string }[], conversationId: string, sentAt: number): number {
  // The server may keep its times to the second: hers is compared at the start of its own.
  const from = Math.floor(sentAt / 1000) * 1000
  return open.filter((a) => a.conversationId === conversationId && !(Date.parse(a.createdAt) < from)).length
}

export function quickTurn({ conversationId, messages, after, running, draft, error = '', approvals = [], asks = 0, handoff = false, long = false, midTurn, names = new Map() }: QuickTurnInput): QuickTurn {
  // Hers sent from here has no place of its own until the Mac stores it (`local:…`): it belongs to this turn.
  const since = messages.filter((m) => m.seq > after || m.id.startsWith('local:'))
  const view = threadRows(since, { running, midTurn })
  const needs = approvals.length ? 'permission' : asks > 0 ? 'question' : handoff ? 'handoff' : undefined
  const waiting = view.waiting[view.waiting.length - 1]
  if (waiting) return { question: waiting.content, queued: true, answers: [], writing: false, working: false, needs, more: false }

  const hersAt = view.rows.findLastIndex((r) => r.kind === 'hers')
  const agentAt = view.rows.findLastIndex((r) => r.kind === 'agent')
  const errorAt = view.rows.findLastIndex((r) => r.kind === 'error')
  const asked = view.rows[hersAt]
  const question = asked?.kind === 'hers' ? asked.message.content : ''
  const wrong = errorAt > hersAt ? view.rows[errorAt] : undefined
  const failed = (wrong?.kind === 'error' ? wrong.message.content : '') || (!running && !view.savedError ? error : '') || undefined
  // A turn of Faro's before her question is not its answer.
  const turn = agentAt > hersAt ? (view.rows[agentAt] as AgentRow) : undefined
  if (!turn) return { question, queued: false, answers: [], writing: false, working: false, needs, more: false, failed }

  const last = turn.stretches.length - 1
  const stretches = turn.stretches.map((s, i) => readStretch(s, conversationId, { live: turn.live && i === last, draft: i === last ? draft : undefined }))
  const now = stretches[last]!
  const rows = stepRows({ conversationId, messages: now.messages, live: turn.live, waiting: turn.live && approvals.length > 0, asked: approvals, names })
  const working = turn.live && (approvals.length > 0 || rows.some((r) => r.state === 'running' || r.state === 'waiting') || !now.reading.answer.trim())

  let line: LineNow | undefined
  // While it waits on her the sentence that says so is the line: «Espera tu permiso» is not said twice.
  if (working) line = needs ? undefined : liveLine(lineEvents(now.messages, rows, now.reading.notes), { retries: draft?.retries, long })
  else if (stretches.some((s) => s.stopped)) line = { key: 'stopped', text: tx('chat.lineStopped'), state: 'stopped' }
  else {
    // Each stretch says what it did by itself (a call left open before a permission was not finished by the next).
    const did = stretches.map((s, i) => workSummary(s.messages, { live: turn.live && i === last }).text).filter(Boolean)
    if (did.length) line = { key: 'sum', text: did.join(' · '), state: 'done' }
  }
  return {
    question,
    queued: false,
    answers: stretches.map((s) => s.reading.answer).filter((a) => a.trim()),
    writing: now.writing,
    working,
    line,
    needs,
    more: stretches.some((s) => s.plain.length > 0 || s.visuals.length > 0 || s.pictures.length > 0),
    failed,
  }
}

// ── The window ───────────────────────────────────────────────────────────────────────────────────────────

/** The bar alone: the line to write in (desktop/src/main.ts QUICK_H; the main process never goes below it). */
export const QUICK_BAR = 88
/** The tallest the main process allows (desktop/src/main.ts QUICK_TALL). */
export const QUICK_TALL = 420
/** Under an answer: the line with «Abrir en Faro» (styles/quick.css `.quick-foot`). */
export const QUICK_FOOT = 44
/** With an answer the window grows by steps, never by the pixel: a few calm moves instead of one per line written. */
export const QUICK_STEP = 44
const QUICK_OPEN = QUICK_BAR + 2 * QUICK_STEP

/**
 * The height asked of the main process (`quickResize`). `note` and `turn` are what the note line and the answer
 * measure on screen (px); `turn: null` means no answer is shown. With an answer the window is never shorter than
 * `floor` — the tallest it has been for this turn — so it grows while Faro writes and never shrinks under her.
 */
export function quickHeight({ note = 0, turn = null, floor = 0 }: { note?: number; turn?: number | null; floor?: number }): number {
  const px = (n: number) => (Number.isFinite(n) && n > 0 ? Math.ceil(n) : 0)
  if (turn === null) return Math.min(QUICK_TALL, QUICK_BAR + px(note))
  const steps = Math.ceil((px(note) + px(turn) + QUICK_FOOT) / QUICK_STEP)
  return Math.min(QUICK_TALL, Math.max(QUICK_OPEN, QUICK_BAR + steps * QUICK_STEP, px(floor)))
}

/** A finished answer older than this is put away when the panel opens again. */
export const QUICK_STALE_MS = 5 * 60_000

/** `quietSince`: when Faro last stopped working on it (ms). `busy`: it works on it, or waits on her — never then. */
export function quickStale(quietSince: number, busy: boolean, now: number): boolean {
  return !busy && now - quietSince > QUICK_STALE_MS
}
/** Resolve the current chat before audio leaves the panel, so incognito and local-model dictation follow its rule. */
export async function quickTranscribe(audio: string, conversationId: string | undefined, agentId: string | undefined, current: (id: string) => Promise<{ id: string }>, transcribe: (audio: string, id: string) => Promise<string>, here: () => boolean = () => true): Promise<string> {
  if (!conversationId && !agentId) throw new Error()
  const id = conversationId ?? (await current(agentId!)).id
  if (!id || !here()) throw new Error()
  return transcribe(audio, id)
}
