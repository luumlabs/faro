import type { Message } from '../../api/store'
import { t as tx } from '../../i18n/index.ts'
import { herWord, isMaskedCode } from '../../../../shared/her-words.ts'
import { spoken } from '../../../../shared/dictation.ts'

/*
 * One turn of the chat, as rules with no screen in them (docs/auditoria-ui/plan.md, D3): what her messages are and
 * where they sit, which words are the answer and which are notes on the way, where a turn goes on after a
 * permission, when the clock starts, what the composer offers and how dictation lands in the field. Pure: the
 * chat (views/Chat.tsx), the line (WorkLine) and the composer read these, and ui/test/turno.test.ts proves them.
 */

/** A message as the chat holds it: the server's, or hers before the server has it (`local:…`). */
export type ChatMessage = Message & {
  /** Hers, sent from this screen and not yet stored (an optimistic bubble). */
  pending?: boolean
  /** Hers, and it did not reach the Mac: «No se envió · Reintentar». */
  failed?: boolean
  /** Hers, written while the agent worked: stored, waiting for the agent to take it in. */
  queued?: boolean
  /** Hers, taken in later than written: where the agent read it (a seq), and where the chat shows it. */
  readAfter?: number
  /** A permission's mark: how she decided (the server never sends what was asked). */
  decision?: 'approved' | 'declined' | 'expired'
}

/**
 * Tools that only take a note on the way (remember, tell her, schedule…): a reply that calls only these can still
 * be the answer. The same closed list as the server's (server/src/agents/runtime.ts NOTE_TOOLS).
 */
export const NOTE_TOOLS = new Set(['memory_remember', 'memory_update', 'notify_user', 'task_schedule', 'task_cancel', 'plan_check', 'board_post'])
const CLOSING = /^(listo|hecho|ya está|perfecto)[.!]?$/i

/** Hidden entries that open a new stretch of a turn (the server sends them as marks, without words). */
export const MARKS = new Set(['approval', 'ask', 'vault-edit-receipt', 'browser', 'retry'])
export const isMark = (m: Pick<Message, 'role' | 'source' | 'hidden'>) => m.hidden && m.role === 'user' && (MARKS.has(m.source) || m.source.startsWith('agent:'))

/** Assistant entries that are not the agent speaking for itself: a cut, a pause, a note from Faro. */
const SPOKEN = new Set(['agent', 'stopped', 'note', 'paused', 'interrupted'])

export interface Reading {
  /** The answer: what it said after its last real step, one part per reply (a continuation joined to its cut). */
  answer: string
  /** The replies the answer is made of, by id (Copiar, Escuchar and the voice read the same). */
  answerIds: string[]
  /** What it said on the way, before a step: notes for the line and the work sheet, in order, by the reply's id. */
  notes: { id: string; text: string }[]
}

/**
 * The answer of one stretch (CH-A3, the server's answerOf): the replies after its last real step — the last reply
 * that called something other than a note — with a reply cut by length joined to its continuation as it is. A bare
 * closing word («Listo.») is left out when there is more; if that is all, or nothing came after the last step, the
 * answer is the last reply with other words — once the turn is over: while it works there is no answer yet. Every
 * other reply with words is a note.
 */
export function readTurn(messages: Message[], { live = false }: { live?: boolean } = {}): Reading {
  const said = messages.filter((m) => m.role === 'assistant' && SPOKEN.has(m.source))
  let last = -1
  said.forEach((m, i) => {
    if (m.toolCalls?.some((c) => !NOTE_TOOLS.has(c.name))) last = i
  })
  const parts: { ids: string[]; text: string }[] = []
  said.forEach((m, i) => {
    if (i <= last) return
    const prev = said[i - 1]
    // Two replies in a row without a step between are a cut and its continuation (the server asked it to go on).
    const continues = i > last + 1 && prev?.source === 'agent' && !prev.toolCalls?.length && !!prev.content.trim() && m.source === 'agent' && parts.length > 0
    if (continues) {
      const p = parts[parts.length - 1]!
      p.text += m.content
      p.ids.push(m.id)
    } else if (m.content.trim()) parts.push({ ids: [m.id], text: m.content })
  })
  let chosen = parts.filter((p) => !CLOSING.test(p.text.trim()))
  // While it works, what it said before a step is a note on the way: the answer is only what came after (CH-A4).
  if (!chosen.length && !live) {
    const back = [...said].reverse().find((m) => m.content.trim() && !CLOSING.test(m.content.trim()))
    chosen = back ? [{ ids: [back.id], text: back.content }] : parts
  }
  const answerIds = chosen.flatMap((p) => p.ids)
  const inAnswer = new Set(answerIds)
  const notes = said.filter((m) => !inAnswer.has(m.id) && m.content.trim() && !CLOSING.test(m.content.trim())).map((m) => ({ id: m.id, text: m.content.trim() }))
  return { answer: chosen.map((p) => p.text).join('\n\n'), answerIds, notes }
}

/** What a screen reader hears when the run ends: `lead` («Faro respondió.») and the answer's first sentence. */
export function heardDone(lead: string, answer: string): string {
  const first = noteLine(answer, 160)
  return first ? `${lead} ${first}` : lead
}

/** A note as the line says it: one sentence, whole words, about 90 characters. */
export function noteLine(text: string, max = 90): string {
  // Only the first sentence is shown, and a long run of marks makes the link pattern quadratic: it reads a bounded start.
  const flat = text
    .slice(0, Math.max(400, max * 4))
    .replace(/[*_`#>]+/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  const first = flat.match(/^.+?[.!?…](?=\s|$)/)?.[0] ?? flat
  if (first.length <= max) return first
  return `${first.slice(0, max).replace(/\s+\S*$/, '')}…`
}

// ── Turns and their stretches ────────────────────────────────────────────────────────────────────────────────

export interface Stretch {
  /** The mark it begins with (none for the first). */
  mark?: ChatMessage
  messages: ChatMessage[]
}

export interface Turn {
  kind: 'user' | 'agent' | 'error' | 'note' | 'stop'
  messages: ChatMessage[]
  /** An agent turn's stretches, split where it went on after a permission, an answer or a «Rehacer». */
  stretches?: Stretch[]
}

/**
 * Where each message sits on screen: in order, except one of hers that the agent took in later (`readAfter`),
 * which sits where it was read, and hers still waiting (or not yet stored), which wait at the end, after the turn
 * at work. The same order the model reads (server/src/agents/conversations.ts readingOrder).
 */
export function arrange(list: ChatMessage[]): { settled: ChatMessage[]; waiting: ChatMessage[] } {
  const waiting = list.filter((m) => m.role === 'user' && (m.pending || m.failed || m.queued))
  const key = (m: ChatMessage) => (m.role === 'user' && typeof m.readAfter === 'number' ? Math.max(m.seq, m.readAfter) + 0.5 : m.seq)
  const settled = list
    .filter((m) => !waiting.includes(m))
    .map((m, i) => ({ m, i }))
    .sort((a, b) => key(a.m) - key(b.m) || a.i - b.i)
    .map((x) => x.m)
  return { settled, waiting }
}

/**
 * The conversation as rows: her messages, agent turns (each in stretches), errors, notes. A mark opens a new stretch
 * of the agent turn before it; a «stop» line belongs to the turn it stopped.
 */
export function group(messages: ChatMessage[]): Turn[] {
  const turns: Turn[] = []
  const agentTurn = (): Turn => {
    const last = turns[turns.length - 1]
    if (last?.kind === 'agent') return last
    const t: Turn = { kind: 'agent', messages: [], stretches: [{ messages: [] }] }
    turns.push(t)
    return t
  }
  for (const m of messages) {
    if (m.hidden) {
      if (!isMark(m)) continue
      const last = turns[turns.length - 1]
      // A mark right after her message (or at the start) opens the turn; after an agent turn, a new stretch of it.
      if (last?.kind === 'agent') last.stretches!.push({ mark: m, messages: [] })
      else turns.push({ kind: 'agent', messages: [], stretches: [{ mark: m, messages: [] }] })
      continue
    }
    if (m.source === 'error') {
      turns.push({ kind: 'error', messages: [m] })
      continue
    }
    if (m.role === 'user') {
      // A code she gave for a page (masked) is her bubble too, though nothing reads it as her words.
      turns.push({ kind: herWord(m) || isMaskedCode(m) ? 'user' : 'note', messages: [m] })
      continue
    }
    if (m.source === 'stop') {
      // «Lo paraste» lives in the line of the turn it stopped; stopped before any word, it stands for that turn.
      const last = turns[turns.length - 1]
      if (last?.kind === 'agent') {
        last.messages.push(m)
        last.stretches![last.stretches!.length - 1]!.messages.push(m)
      } else turns.push({ kind: 'stop', messages: [m] })
      continue
    }
    const t = agentTurn()
    t.messages.push(m)
    t.stretches![t.stretches!.length - 1]!.messages.push(m)
  }
  return turns
}

/**
 * The stretches on screen: after a «Rehacer», the new answer takes the old one's place; the earlier versions
 * stay in the work sheet («Versión anterior»).
 */
export function shownStretches(stretches: Stretch[]): { shown: Stretch[]; earlier: Stretch[] } {
  let at = -1
  stretches.forEach((s, i) => {
    if (s.mark?.source === 'retry') at = i
  })
  return at < 0 ? { shown: stretches, earlier: [] } : { shown: stretches.slice(at), earlier: stretches.slice(0, at) }
}

/** The grey words over a stretch that went on: why it goes on, and when. */
export function stretchLabel(mark: ChatMessage | undefined, time: string): string | undefined {
  if (!mark) return undefined
  const at = time ? ` · ${time}` : ''
  if (mark.source === 'approval') {
    if (mark.decision === 'declined') return tx('chatTurn.noLoAprobasteAt', { at })
    if (mark.decision === 'expired') return tx('chatTurn.nadieRespondioATiempoAt', { at })
    return tx('chatTurn.despuesDeTuPermisoAt', { at })
  }
  if (mark.source === 'ask' || mark.source === 'vault-edit-receipt') return tx('chatTurn.despuesDeTuRespuestaAt', { at })
  if (mark.source === 'browser') return tx('chatTurn.despuesDeTuTurnoAt', { at })
  if (mark.source.startsWith('agent:')) return tx('chatTurn.respuestaDeSliceAt', { slice: mark.source.slice(6), at })
  return undefined
}

// ── Her messages ─────────────────────────────────────────────────────────────────────────────────────────────

/** The bubble of hers this stored message stands for: the oldest one waiting with the same words. */
export function matchLocal(list: ChatMessage[], stored: Pick<Message, 'role' | 'content' | 'images'>): ChatMessage | undefined {
  if (stored.role !== 'user') return undefined
  const words = stored.content.trim()
  return list.find((m) => m.id.startsWith('local:') && !m.failed && m.content.trim() === words && (m.images?.length ?? 0) === (stored.images?.length ?? 0))
}

/**
 * The grey words under one of her bubbles (S8): «No se envió» if it did not reach the Mac; written while the agent
 * worked, «Lo verá en el siguiente paso» for two seconds, then «En cola» only while it still waits.
 */
export function bubbleNote(m: ChatMessage, opts: { running: boolean; midTurn?: boolean; sentAt?: number; now: number }): 'failed' | 'next' | 'queued' | undefined {
  if (m.failed) return 'failed'
  if (!opts.running) return undefined
  const during = !!opts.midTurn || !!m.queued || typeof m.readAfter === 'number'
  if (!during) return undefined
  const at = opts.sentAt ?? Date.parse(m.createdAt)
  if (opts.now - at < 2000) return 'next'
  return m.queued ? 'queued' : undefined
}

// ── The clock ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Where the live clock counts from (CH-A5): when the run began, or, for a message of hers the run read later,
 * when it was read. Never from an earlier message of hers.
 */
export function clockStart(runStartedAt: number | undefined, readAt?: number): number | undefined {
  if (runStartedAt === undefined) return readAt
  return readAt !== undefined && readAt > runStartedAt ? readAt : runStartedAt
}

/** The step count shows from 3 steps, the clock from 10 s (CH-M2): a short task stays one quiet word. */
export const showsCount = (steps: number) => steps >= 3
export const showsClock = (ms: number) => ms >= 10_000

// ── The composer ─────────────────────────────────────────────────────────────────────────────────────────────

export type VoicePhase = 'idle' | 'opening' | 'recording' | 'transcribing'

export interface ComposerFace {
  /** «Detener» stands next to the other button (Mac) or where «+» was (iPhone). */
  stop: boolean
  /** The round button: the microphone, or «Enviar» once there is something to send. */
  go: 'mic' | 'send'
  /** The field is the voice: one line of ink with «×» and «✓». */
  voiceBar: boolean
  /** «+» stays (on the iPhone it gives its place to «Detener» while the agent works). */
  attach: boolean
}

/**
 * What the composer offers (plan W1 §4, D2): at rest, the microphone or «Enviar»; while the agent works (or waits
 * for her permission), «Detener» beside them; while she dictates, the voice bar, with «Detener» still there if the
 * agent works. The microphone never disappears.
 */
export function composerFace({ running, hasContent, voice, phone }: { running: boolean; hasContent: boolean; voice: VoicePhase; phone: boolean }): ComposerFace {
  return {
    stop: running,
    go: hasContent && voice === 'idle' ? 'send' : 'mic',
    voiceBar: voice !== 'idle',
    attach: voice === 'idle' && !(phone && running),
  }
}

/**
 * What dictation leaves in the field (D2): added after what she had written, with one space, never sent and never
 * replacing it. Nothing heard leaves the field as it was (null).
 */
export function withDictation(prev: string, said: string): string | null {
  const heard = spoken(said).replace(/\s+/g, ' ')
  if (!heard) return null
  return prev.trim() ? `${prev.trimEnd()} ${heard}` : heard
}

/** Move the surviving pieces of dictated text across a field edit. Replacing every piece makes it a typed draft. */
export function editedDictation(before: string, after: string, spans: [number, number][], selection?: [number, number]): [number, number][] {
  if (spans.length === 0) return spans
  let left = 0
  let right = 0
  if (selection && selection[0] < selection[1] && after.startsWith(before.slice(0, selection[0])) && after.endsWith(before.slice(selection[1])) && after.length >= selection[0] + before.length - selection[1]) {
    // A paste over a selection replaces its words even when the inserted text begins or ends identically.
    left = selection[0]
    right = before.length - selection[1]
  } else {
    if (before === after) return spans
    while (left < before.length && left < after.length && before[left] === after[left]) left++
    while (right < before.length - left && right < after.length - left && before[before.length - 1 - right] === after[after.length - 1 - right]) right++
  }
  const shift = after.length - before.length
  const keep: [number, number][] = []
  for (const [a, b] of spans) {
    if (a < left) keep.push([a, Math.min(left, b)])
    if (b > before.length - right) keep.push([Math.max(a, before.length - right) + shift, b + shift])
  }
  return keep.filter(([a, b]) => after.slice(a, b).trim())
}

/**
 * Whether the chat keeps following its last words after a scroll event. Near the end (`gap` under `near`) it always
 * does; further away it lets go only when the scroll went up (`top` below `lastTop`) *and* it was hers: `hers` says
 * her own input (wheel, finger, PageUp/↑/Home, the scroll bar) came in the last 300 ms. Content growing below (the
 * live turn, the answer) leaves `top` where it was and the code's own scroll to the end moves it down, so neither
 * lets go. Nor does the page getting shorter under the end (`clamped`: the browser pulled `top` back because the
 * composer or the live line shrank a few px): after a send that read as her scrolling up, and the answer streamed
 * under the composer.
 */
export function followsEnd({ stuck, gap, top, lastTop, near = 80, hers = true, clamped = false }: { stuck: boolean; gap: number; top: number; lastTop: number; near?: number; hers?: boolean; clamped?: boolean }): boolean {
  if (gap < near) return true
  if (top < lastTop - 1) return hers && !clamped ? false : stuck
  return stuck
}

/** How long after her own input a scroll upwards still counts as hers (followsEnd's `hers`). */
export const HER_INPUT_MS = 300

/** The most the page keeps a place for at the end while Faro works: a few lines (words that folded into a note). */
export const HOLD_MAX = 120
/** How long the page is let settle after something big folded: longer than the fold and the tail closing take. */
export const LOOSE_MS = 1200

/**
 * What the tail after the last row does when the rows change height and she is at the end (chat/follow.ts).
 * `floor` is how tall the rows were; `natural`, how tall they are now.
 *  - At work, a few lines that folded keep their place (`tail` holds it, no movement): the next words fill it.
 *  - Anything else that folded is not kept a place for: what she folded herself or a picture that went away
 *    (`loose`), more than a few lines (a card answered, a list of steps), or anything once the work is over. The
 *    tail takes the difference for this frame, so nothing jumps, and then closes (`close`): the page comes down.
 *  - Nothing folded: `tail` undefined, the tail is left as it is (it may be closing).
 */
export function keepsPlace({ floor, natural, working, loose }: { floor: number; natural: number; working: boolean; loose: boolean }): { floor: number; tail?: number; close: boolean } {
  const folded = floor - natural
  if (working && !loose && folded <= HOLD_MAX) {
    const kept = Math.max(floor, natural)
    return { floor: kept, tail: kept - natural, close: false }
  }
  if (folded > 0) return { floor: natural, tail: folded, close: true }
  return { floor: natural, close: false }
}
