import type { App } from '../app.ts'
import type { Db } from '../db.ts'
import type { Agent } from '../agents/agents.ts'
import { say } from '../i18n/index.ts'
import { parseJson, sha256 } from '../util.ts'

/*
 * Her bank data follows what read it, not the agent that once did. A conversation that took in her balances (1) or
 * her movements (2) — from one of her personal-finance connectors (tools/registry.ts mcpTools, services/mcp-money.ts
 * bankConnector), a task's result, another agent's message, a board post or a memory that carried them — keeps that
 * mark for good (what it read stays in its model's context), and so does everything written from it: a memory, a
 * standing instruction, a line of an agent's notebook, a skill, a task, a message, a post, an artifact, a routine, a
 * check. What carries the mark reaches only the main agent (mayReceiveBank).
 *
 * Whether something carries it is decided by where it was written, never by its words. A list of words read most of
 * her figures as clean («Le entran 1.850 cada día 1», «No toques los 4.300 del viaje»), and those went to agents
 * without access, to the profile every agent reads and to the remote embedder.
 *
 * What enters a conversation on its own (recall, the inbox, the boards, another chat it goes on with, her decisions,
 * the rules, the notebook and the skills in the prompt) enters only when it carries no more than that conversation
 * already does; the rest is named, not told (heldBackLine). Read on purpose (memory_search, board_read,
 * conversation_recall, skill_view), it marks the conversation that reads it. So a new chat of Faro stays clean
 * whatever its long chat read, and can hand work to another agent; a chat whose work needs her money reads it, and
 * from then on keeps it from whoever may not see it.
 */

/** 0 nothing, 1 balances, 2 movements. */
export type BankLevel = 0 | 1 | 2
export const bankLevel = (n: unknown): BankLevel => Math.max(0, Math.min(2, Math.trunc(Number(n) || 0))) as BankLevel

/** What of her bank data a conversation carries. */
export function bankCarried(db: Pick<Db, 'get'>, conversationId: string | null | undefined): BankLevel {
  if (!conversationId) return 0
  try {
    return bankLevel(db.get<{ bank: number }>('SELECT bank FROM conversations WHERE id = ?', conversationId)?.bank)
  } catch {
    return 0
  }
}

/** The conversation something was written from, as a memory keeps it in its source («reflection:cnv_…», «cnv_…»). */
export function sourceConversation(source: string | null | undefined): string | undefined {
  return source?.match(/cnv_[a-z0-9]+/)?.[0]
}

/** From now on the conversation carries at least `level` (it never carries less). */
export function carryBank(db: Pick<Db, 'run'>, conversationId: string | null | undefined, level: unknown) {
  const n = bankLevel(level)
  if (conversationId && n) db.run('UPDATE conversations SET bank = ? WHERE id = ? AND bank < ?', n, conversationId, n)
}

/**
 * How much of her bank data an agent may receive: all of it for her main agent (the one she talks to, which reads her
 * finance connectors), nothing for any other. A fixed rule since Finanzas left Faro (1 Dec 2026): there is no setting
 * to give another agent access. An agent that is not there (archived, or an id nobody has) receives nothing.
 */
export function bankAccess(db: Pick<Db, 'get'>, agentId: string): BankLevel {
  try {
    return db.get<{ role: string }>('SELECT role FROM agents WHERE id = ? AND archived = 0', agentId)?.role === 'main' ? 2 : 0
  } catch {
    return 0
  }
}

/** Whether an agent may receive what carries `level` of her bank data: anything without it; with it, only the main agent. */
export function mayReceiveBank(app: Pick<App, 'db'>, agentId: string, level: unknown): boolean {
  const n = bankLevel(level)
  return !n || bankAccess(app.db, agentId) >= n
}

/**
 * The most of her bank data every one of these agents may receive: what work done for them (a requester and the chain
 * above it) may take in and still go back up.
 */
export function bankCeiling(app: Pick<App, 'db'>, agentIds: Iterable<string>): BankLevel {
  let n: BankLevel = 2
  for (const id of agentIds) n = Math.min(n, mayReceiveBank(app, id, 2) ? 2 : mayReceiveBank(app, id, 1) ? 1 : 0) as BankLevel
  return n
}

/**
 * What stands in for words that carry her bank data where they may not go: for an agent without that access, or in a
 * conversation that has none of it and did not ask for them (what enters on its own), so that one can still hand its
 * work to anyone.
 */
export const BANK_NOT_YOURS = 'lleva datos del banco y no tienes acceso a ellos'
export const BANK_NOT_HERE = 'lleva datos del banco, que este chat no tiene'

/**
 * Why `to` may not receive what carries `level`; undefined when it may. `result`: it is what a worker hands back to
 * whoever asked.
 */
export function bankRefusal(app: Pick<App, 'db'>, level: number, to: Pick<Agent, 'id' | 'name'>, result = false): string | undefined {
  if (mayReceiveBank(app, to.id, level)) return undefined
  return say(result ? 'dispatch.resultadoConDatosDelBanco' : 'dispatch.llevaDatosDelBanco', { name: to.name })
}

// ── What stays out of a turn ──

/** What a turn left out because it carries more of her bank data than its conversation. */
export interface HeldBack {
  memories?: number
  episodes?: number
  /** Earlier chats it would go on with (their ids: conversation_recall reads them). */
  chats?: string[]
  decisions?: number
  /** Notes waiting in its inbox, and the agents that left them. */
  inbox?: { count: number; from: string[] }
  /** Boards with posts it did not take (their ids: board_read reads them). */
  boards?: string[]
}

/**
 * One line for the turn's <contexto>: what stayed out and how to read it, never what it says. The agent decides
 * whether the work needs it; reading it on purpose marks the conversation.
 */
export function heldBackLine(h: HeldBack): string | undefined {
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
  const parts: string[] = []
  if (h.memories) parts.push(`${count(h.memories, 'recuerdo relacionado', 'recuerdos relacionados')} (memory_search)`)
  if (h.episodes) parts.push(`${count(h.episodes, 'conversación pasada relacionada', 'conversaciones pasadas relacionadas')} (memory_search type=episodes)`)
  if (h.chats?.length) parts.push(`lo que dijo en ${h.chats.length === 1 ? 'el chat' : 'los chats'} ${h.chats.join(', ')} (conversation_recall)`)
  if (h.decisions) parts.push(count(h.decisions, 'decisión suya sobre esto', 'decisiones suyas sobre esto'))
  if (h.inbox?.count) parts.push(`${count(h.inbox.count, 'nota', 'notas')} en tu buzón${h.inbox.from.length ? `, de ${h.inbox.from.join(', ')}` : ''} (llegan a un chat que ya los lleve)`)
  if (h.boards?.length) parts.push(`entradas nuevas en ${h.boards.length === 1 ? 'el tablero' : 'los tableros'} ${[...new Set(h.boards)].join(', ')} (board_read)`)
  if (!parts.length) return undefined
  return `Fuera de este turno, porque ${BANK_NOT_HERE}: ${parts.join('; ')}. Lo que leas a propósito pasa a llevarlo este chat, y desde entonces solo puede pasarle trabajo al agente principal.`
}

// ── An agent's notebook, line by line ──

/** Marks are kept by a hash of the line, so its words live only in the notebook (forgetting or erasing a line leaves none behind). */
const noteKey = (line: string) => sha256(line.trim()).slice(0, 24)

/** What of her bank data each line of an agent's notebook carries: what the conversation it was noted in carried. */
export function notebookMarks(db: Pick<Db, 'get'>, agentId: string): Map<string, BankLevel> {
  const row = db.get<{ notes: string; notes_bank: string | null }>('SELECT notes, notes_bank FROM agents WHERE id = ?', agentId)
  return linesMarked(String(row?.notes ?? ''), parseJson<Record<string, unknown>>(row?.notes_bank ?? '{}', {}))
}

/**
 * Each line's mark: its own, or the one kept under a whole note of several lines (as the first round kept it), which
 * each of its lines carries: the notebook is read line by line.
 */
function linesMarked(notes: string, saved: Record<string, unknown>): Map<string, BankLevel> {
  const raw = notes.split('\n')
  const marks = new Map<string, BankLevel>()
  const mark = (line: string, n: BankLevel) => {
    const l = line.trim()
    if (l && n > (marks.get(l) ?? 0)) marks.set(l, n)
  }
  for (const line of raw) mark(line, bankLevel(saved[noteKey(line)]))
  const single = new Set(raw.map(noteKey))
  if (Object.keys(saved).some((k) => !single.has(k) && bankLevel(saved[k])))
    for (let i = 0; i < raw.length; i++)
      for (let j = i + 1; j < Math.min(raw.length, i + 50); j++) {
        const n = bankLevel(saved[noteKey(raw.slice(i, j + 1).join('\n'))])
        if (n) for (let k = i; k <= j; k++) mark(raw[k]!, n)
      }
  return marks
}

/**
 * The notebook becomes `lines`; `written` are the notes just noted, each with what its conversation carried. The
 * notebook is read line by line (notebookFor), so each line of a note of several carries its mark. A line keeps what it
 * carried, and the same line noted again word for word where less was read (or already there) carries only that: those
 * words were written there.
 */
export function saveNotebook(app: Pick<App, 'db' | 'agents'>, agentId: string, lines: string[], written: ReadonlyMap<string, number> = new Map()) {
  const before = notebookMarks(app.db, agentId)
  const there = new Set(String(app.db.get<{ notes: string }>('SELECT notes FROM agents WHERE id = ?', agentId)?.notes ?? '').split('\n').map((l) => l.trim()))
  const each = (note: string) => note.split('\n').map((l) => l.trim()).filter(Boolean)
  const noted = new Map<string, number>()
  for (const [note, level] of written) for (const line of each(note)) noted.set(line, Math.min(noted.get(line) ?? 2, bankLevel(level)))
  const marks: Record<string, BankLevel> = {}
  for (const line of lines.flatMap(each)) {
    const now = noted.get(line)
    const n = now === undefined ? (before.get(line) ?? 0) : there.has(line) ? Math.min(before.get(line) ?? 0, now) : now
    if (n) marks[noteKey(line)] = n as BankLevel
  }
  app.agents.update(agentId, { notes: lines.join('\n') })
  app.db.run('UPDATE agents SET notes_bank = ? WHERE id = ?', JSON.stringify(marks), agentId)
}

/**
 * The notebook as an agent reads it in a conversation that carries `bank`: a line that carries more stays out, and so
 * does one it may not receive (it is no longer the main agent).
 */
export function notebookFor(app: Pick<App, 'db'>, agentId: string, notes: string, bank: number): string {
  const marks = notebookMarks(app.db, agentId)
  return notes
    .split('\n')
    .filter((line) => {
      const n = marks.get(line.trim()) ?? 0
      return n <= bank && mayReceiveBank(app, agentId, n)
    })
    .join('\n')
}
