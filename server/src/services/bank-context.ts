import type { App } from '../app.ts'
import type { Db } from '../db.ts'
import type { Agent } from '../agents/agents.ts'
import { say } from '../i18n/index.ts'
import { log, parseJson, sha256 } from '../util.ts'
import { profileWithout } from '../memory/memory.ts'
import { aboutText, memoryText } from '../memory/view.ts'
import { herWord } from '../../../shared/her-words.ts'

/*
 * Her bank data follows what read it, not the agent that once did. A conversation that took in her balances (1) or
 * her movements (2) — from a finance tool, the Finanzas review, a task's result, another agent's message, a board
 * post or a memory that carried them — keeps that mark for good (what it read stays in its model's context), and so
 * does everything written from it: a memory, a standing instruction, a line of an agent's notebook, a skill, a task, a
 * message, a post, an artifact, a routine, a check. What carries the mark reaches only an agent she gave that much in
 * Finanzas (Banking.mayReceive).
 *
 * Whether something carries it is decided by where it was written, never by its words. A list of words read most of
 * her figures as clean («Le entran 1.850 cada día 1», «No toques los 4.300 del viaje»), and those went to agents
 * without access, to the profile every agent reads and to the remote embedder.
 *
 * What enters a conversation on its own (recall, the inbox, the boards, another chat it goes on with, her decisions,
 * the rules, the notebook and the skills in the prompt) enters only when it carries no more than that conversation
 * already does; the rest is named, not told (heldBackLine). Read on purpose (memory_search, board_read,
 * conversation_recall, skill_view), it marks the conversation that reads it. So a new chat of Faro stays clean
 * whatever its long chat read, and can hand work to an agent without that access; a chat whose work needs her money
 * reads it, and from then on keeps it from whoever may not see it.
 *
 * It replaces banking.exposure, a mark per agent: once Faro had read her movements it could never again hand anything
 * to an agent without bank access, whatever the work was about. migrateBankExposure turned it into these marks, and
 * migrateBankProvenance puts back the marks the word list had let go.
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

/** How much of her bank data she gave an agent in Finanzas (banking.grants): 0 nothing, 1 balances, 2 movements. */
export function bankAccess(db: Pick<Db, 'setting'>, agentId: string): BankLevel {
  const access = db.setting<Record<string, string>>('banking.grants', {})[agentId]
  return access === 'transactions' ? 2 : access === 'balances' ? 1 : 0
}

/** Whether an agent may receive what carries `level` of her bank data (Banking.mayReceive; anyone, without Finanzas). */
export function mayReceiveBank(app: Pick<App, 'banking'>, agentId: string, level: unknown): boolean {
  const n = bankLevel(level)
  return !n || !app.banking || app.banking.mayReceive(agentId, n)
}

/**
 * The most of her bank data every one of these agents may receive: what work done for them (a requester and the chain
 * above it) may take in and still go back up.
 */
export function bankCeiling(app: Pick<App, 'banking'>, agentIds: Iterable<string>): BankLevel {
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
 * whoever asked. The main agent and the Finanzas one get what they may see in Finanzas, so for them it says so.
 */
export function bankRefusal(app: Pick<App, 'banking' | 'db'>, level: number, to: Pick<Agent, 'id' | 'name' | 'role'>, result = false): string | undefined {
  if (mayReceiveBank(app, to.id, level)) return undefined
  if (result) return say('banking.resultadoConDatosDelBanco', { name: to.name })
  const settable = to.role === 'main' || app.db.setting<string | null>('banking.agent', null) === to.id
  return say(settable ? 'banking.llevaDatosDelBancoAcceso' : 'banking.llevaDatosDelBanco', { name: to.name })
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
  return `Fuera de este turno, porque ${BANK_NOT_HERE}: ${parts.join('; ')}. Lo que leas a propósito pasa a llevarlo este chat, y desde entonces no puede pasarle trabajo a un agente sin ese acceso en Finanzas.`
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
 * does one she no longer lets it receive.
 */
export function notebookFor(app: Pick<App, 'db' | 'banking'>, agentId: string, notes: string, bank: number): string {
  const marks = notebookMarks(app.db, agentId)
  return notes
    .split('\n')
    .filter((line) => {
      const n = marks.get(line.trim()) ?? 0
      return n <= bank && mayReceiveBank(app, agentId, n)
    })
    .join('\n')
}

// ── Migrations ──

/** What each finance tool hands its run (only native Finanzas: tools/finance.ts). */
const FINANCE_READS: Record<string, BankLevel> = {
  finance_accounts: 1,
  finance_transactions: 2,
  finance_review_candidates: 2,
  finance_categorize: 2,
  finance_confirm_categories: 2,
  finance_ask: 2,
  finance_consult: 2,
  finance_merchant_search: 2,
}
const FENCED_FROM = /<mensaje_de_agente de="([^"]+)"/g
const COLLABORATION_TOOLS = ['agent_collaborate', 'agent_collaboration_status', 'finance_consult']

/**
 * Once, at startup: the old mark per agent becomes marks on what holds her bank data. Only the conversations of an
 * agent that had the mark can hold any. One is marked when a finance tool answered there, when another marked agent's
 * words reached it (a result, an answer, a note, a handoff: fenced with its name) or answered it from its memory, or
 * when it recalled a memory that is marked; a memory is marked as the conversation it was learned in (one whose
 * conversation is unknown or gone, as its learner was). Tasks, messages, artifacts and posts between agents take the
 * mark of where they were written, a check of where it was planned and a routine of where it runs. Everything else is
 * clean: a conversation that read nothing of the bank no longer keeps its agent from handing work to anyone.
 */
export function migrateBankExposure(app: Pick<App, 'db'> & Partial<Pick<App, 'memory'>>) {
  const db = app.db
  const old = db.setting<Record<string, unknown> | null>('banking.exposure', null)
  if (old === null) return
  db.tx(() => {
    const exposed = new Map(Object.entries(old ?? {}).map(([id, n]) => [id, bankLevel(n)] as const).filter(([, n]) => n > 0))
    const byName = new Map(db.all<{ id: string; name: string }>('SELECT id, name FROM agents').map((a) => [a.name, a.id] as const))
    const marked = new Map<string, BankLevel>()
    const raise = (conversationId: string, n: BankLevel) => {
      if (n > (marked.get(conversationId) ?? 0)) marked.set(conversationId, n)
    }
    const theirs = db.all<{ id: string; agent_id: string; summary: string }>('SELECT id, agent_id, summary FROM conversations WHERE agent_id IN (SELECT value FROM json_each(?))', JSON.stringify([...exposed.keys()]))
    const from = (text: string | null | undefined) => [...String(text ?? '').matchAll(FENCED_FROM)].map((m) => exposed.get(byName.get(m[1]!) ?? '') ?? 0)
    for (const c of theirs) {
      for (const r of db.all<{ tool_name: string }>("SELECT DISTINCT tool_name FROM messages WHERE conversation_id = ? AND role = 'tool' AND tool_name LIKE 'finance%'", c.id)) raise(c.id, FINANCE_READS[r.tool_name] ?? 0)
      for (const n of from(c.summary)) raise(c.id, n)
      for (const m of db.all<{ content: string; context: string }>("SELECT content, context FROM messages WHERE conversation_id = ? AND (content LIKE '%<mensaje_de_agente de=%' OR context LIKE '%<mensaje_de_agente de=%')", c.id)) {
        for (const n of [...from(m.content), ...from(m.context)]) raise(c.id, n)
      }
      for (const m of db.all<{ content: string }>(`SELECT content FROM messages WHERE conversation_id = ? AND role = 'tool' AND tool_name IN (${COLLABORATION_TOOLS.map(() => '?').join(',')})`, c.id, ...COLLABORATION_TOOLS)) {
        const recipient = parseJson<{ recipient?: { id?: unknown }; collaboration?: { recipient?: { id?: unknown } } } | null>(m.content, null)
        const id = recipient?.recipient?.id ?? recipient?.collaboration?.recipient?.id
        if (typeof id === 'string') raise(c.id, exposed.get(id) ?? 0)
      }
    }
    const review = db.setting<string | null>('banking.review.conversation', null)
    if (review && db.get('SELECT 1 FROM conversations WHERE id = ?', review)) raise(review, 2)
    // Memories as where they were learned; a marked memory recalled in a conversation marks it too (twice is enough: a
    // memory learned there from a recalled one is then marked as well).
    const memories = db.all<{ id: string; source: string | null; learner: string | null }>('SELECT id, source, COALESCE(learned_by, agent_id) AS learner FROM memories')
    const live = new Set(theirs.map((c) => c.id))
    const memoryMarks = new Map<string, BankLevel>()
    const markMemories = () => {
      for (const m of memories) {
        const source = sourceConversation(m.source)
        const n = source && live.has(source) ? (marked.get(source) ?? 0) : m.learner ? (exposed.get(m.learner) ?? 0) : 0
        if (n > (memoryMarks.get(m.id) ?? 0)) memoryMarks.set(m.id, n)
      }
    }
    markMemories()
    for (let round = 0; round < 2; round++) {
      let changed = false
      for (const c of theirs) {
        for (const r of db.all<{ recalled: string }>("SELECT recalled FROM messages WHERE conversation_id = ? AND recalled IS NOT NULL AND recalled != '[]'", c.id)) {
          for (const memoryId of parseJson<unknown[]>(r.recalled, [])) {
            const n = typeof memoryId === 'string' ? (memoryMarks.get(memoryId) ?? 0) : 0
            if (n > (marked.get(c.id) ?? 0)) {
              raise(c.id, n)
              changed = true
            }
          }
        }
      }
      if (!changed) break
      markMemories()
    }
    for (const [id, n] of marked) db.run('UPDATE conversations SET bank = ? WHERE id = ? AND bank < ?', n, id, n)
    const newlyMarked = markMemoriesAt(db, memoryMarks)
    markWrittenThere(db)
    // A note, an artifact or a post with no task: as its author was.
    for (const [agentId, n] of exposed) {
      db.run('UPDATE agent_messages SET bank = MAX(bank, ?) WHERE task_id IS NULL AND from_agent_id = ?', n, agentId)
      db.run('UPDATE agent_artifacts SET bank = MAX(bank, ?) WHERE task_id IS NULL AND agent_id = ?', n, agentId)
      db.run('UPDATE board_posts SET bank = MAX(bank, ?) WHERE agent_id = ?', n, agentId)
    }
    // A standing instruction as the conversation it was said in; one whose conversation is gone, as the most any agent read.
    const maxExposed = exposed.size ? Math.max(...exposed.values()) : 0
    for (const s of db.all<{ id: string; conversation_id: string | null; bank: number }>('SELECT id, conversation_id, bank FROM standing_instructions')) {
      const n = s.conversation_id && live.has(s.conversation_id) ? (marked.get(s.conversation_id) ?? 0) : s.conversation_id && db.get('SELECT 1 FROM conversations WHERE id = ?', s.conversation_id) ? bankCarried(db, s.conversation_id) : maxExposed
      if (n > s.bank) db.run('UPDATE standing_instructions SET bank = ? WHERE id = ?', n, s.id)
    }
    leaveWhatEveryoneReads(db, newlyMarked, newlyMarked.length > 0 || exposed.size > 0)
    db.run("DELETE FROM settings WHERE key = 'banking.exposure'")
    log.info(`banking: the old marks per agent became ${marked.size} marked conversation(s) of ${theirs.length} and ${[...memoryMarks.values()].filter(Boolean).length} marked memories`)
  })
}

/**
 * Which version of migrateBankProvenance this install has run (setting banking.provenance); the first round's was 1, the
 * second's 2, the third's first try 3: a database that ran any of them runs this one once (it only adds marks).
 */
const PROVENANCE = 4
/** What migrateBankProvenance changed, so that a wrong mark can be put back by hand (a setting: ids and marks only). */
export const PROVENANCE_RECORD = 'banking.provenance.record'
/** Changes kept one by one in the record; past these, the few (WHOLE) whole and each other kind evenly spread, and all are counted. */
const RECORD_MAX = 10_000
/** Reads it could not follow kept one by one in the record; past these, evenly spread, and all are counted. */
const UNKNOWN_MAX = 2_000
/** The changes of a skill that write its words from a conversation (pinning or archiving one writes none). */
const SKILL_WRITES = new Set(['create', 'patch', 'write_file', 'remove_file', 'restore', 'undo'])

export const PROVENANCE_KINDS = ['conversation', 'memory', 'rule', 'instruction', 'notebook', 'skill', 'check', 'routine', 'task', 'message', 'artifact', 'post'] as const
export type ProvenanceKind = (typeof PROVENANCE_KINDS)[number]
const KIND_WORDS: Record<ProvenanceKind, string> = { conversation: 'conversations', memory: 'memories', rule: 'rules of her agents', instruction: 'standing instructions', notebook: 'notebook lines', skill: 'skills', check: 'checks', routine: 'routines', task: 'tasks between agents', message: 'messages between agents', artifact: 'artifacts', post: 'board posts' }
/** What the record keeps whole, however many: few, and each one hers to look at again. The rest share its room evenly. */
const WHOLE: readonly ProvenanceKind[] = ['rule', 'instruction', 'notebook', 'skill']

/** What took a conversation to the mark migrateBankProvenance gives it: the first thing on record it took in that carried that much. */
export const PROVENANCE_CAUSES = ['read', 'memory', 'episode', 'frozen', 'task', 'handoff', 'review', 'note', 'post', 'chat', 'skill', 'artifact', 'status', 'collaboration', 'check', 'question'] as const
export type ProvenanceCause = (typeof PROVENANCE_CAUSES)[number]
const CAUSE_WORDS: Record<ProvenanceCause, string> = { read: 'a finance read', memory: 'a memory', episode: 'an episode', frozen: 'a frozen prompt', task: 'a task', handoff: 'a handoff', review: 'the Finanzas review', note: 'a note', post: 'a board post', chat: 'another chat', skill: 'a skill', artifact: 'an artifact', status: "a task's status", collaboration: 'a collaboration', check: 'a check or a routine', question: "an agent's question to her" }

/**
 * What reached a conversation with no ids on record of what it showed, or with ids of what is no longer on record: the
 * replay cannot say what it carried, so it marks nothing and lists it. `snapshot`: a memory a frozen prompt took in after
 * it was frozen with no correction on record that told it. `line`: lines of what every agent reads that nothing on record
 * wrote word for word (her own sections of the profile, lessons the reflection noted, lines of older profiles), counted
 * only.
 */
export const PROVENANCE_UNKNOWN = ['memory_about', 'episodes', 'shared', 'ask', 'fence', 'board', 'own_work', 'notice', 'skill', 'memory', 'routine', 'check', 'question', 'snapshot', 'line'] as const
export type ProvenanceUnknown = (typeof PROVENANCE_UNKNOWN)[number]
const UNKNOWN_WORDS: Record<ProvenanceUnknown, string> = { memory_about: 'memory_about cards', episodes: 'episode listings', shared: "another agent's shared memories", ask: 'agent_ask answers', fence: 'messages no longer on record', board: 'board lines', own_work: 'lines of its own work', notice: "notices told to a background pass", skill: 'skills no longer on record', memory: 'memories no longer on record', routine: 'routines whose words are not on record', check: 'checks no longer on record', question: 'questions to her no longer on record', snapshot: 'memories a frozen prompt took in untold', line: 'lines of what every agent reads that nothing on record wrote' }
/** What was written where the record cannot tell what it carried, after the first read: left as it is, and listed. */
export const PROVENANCE_UNTOLD = ['memory', 'instruction', 'notebook', 'skill'] as const
export type ProvenanceUntold = (typeof PROVENANCE_UNTOLD)[number]

/** Who had a memory before it became its learner's own: what puts it back. */
export interface ProvenanceOwner {
  agentId: string | null
  audience: string | null
  visibility: string | null
  shareWith: string | null
}
/** What, its id (a notebook line by its agent and the hash of the line, never its words), its mark before and after. */
export type ProvenanceChange = [ProvenanceKind, string, number, number] | [ProvenanceKind, string, number, number, ProvenanceOwner]

/** What migrateBankProvenance changed, or would change when run dry: counts and ids, never words. */
export interface ProvenanceResult {
  /** The first read of her bank data on record (ISO); null when there is none, and then nothing is marked. */
  since: string | null
  /** How many of each it marked. */
  marked: Record<ProvenanceKind, number>
  /** The conversations it marked, by what first took each to its new mark (a frozen prompt, a note, another chat…). */
  raised: Record<ProvenanceCause, number>
  /** Every rule, standing instruction, notebook line and skill it marked, and the rest up to RECORD_MAX (evenly spread). */
  changes: ProvenanceChange[]
  /** Changes past RECORD_MAX, counted only. */
  more: number
  /** Conversations whose mark nothing on record explains: they keep it, and it marks nothing written in them. */
  unexplained: number
  /** Those conversations by id (up to UNKNOWN_MAX, evenly spread). */
  unexplainedAt: string[]
  /** What reached a conversation and could not be followed, by kind: it marked nothing. */
  unknown: Record<ProvenanceUnknown, number>
  /** Those reads one by one: kind, conversation, message (up to UNKNOWN_MAX, evenly spread; `line` is only counted). */
  unknownAt: [ProvenanceUnknown, string, string][]
  /**
   * What was written after the first read where the record cannot tell what it carried (a memory or a standing
   * instruction whose conversation is gone or was incognito, or whose words now were written where that is not on
   * record; a notebook line no agent_note call on record wrote; a skill no change on record wrote from a conversation),
   * by kind: left as it is.
   */
  untold: Record<ProvenanceUntold, number>
  /** Those by id (a notebook line as its agent and the hash of the line), up to UNKNOWN_MAX, evenly spread. */
  untoldAt: [ProvenanceUntold, string][]
  /** Lines of the profile that said a memory it marked. */
  profile: number
  /** Frozen prompts rebuilt. */
  frozen: number
}

/**
 * Once: the marks the word list let go are put back by where things were written. From the first read of her bank data
 * (firstConnection) it follows her bank data from each read of it, in the order things happened, by what the record
 * names, never by shared words or by the names things have today:
 * - A conversation carries it from the moment it took in something that carried it: a finance answer that held an
 *   account or a movement; a memory recalled, listed by memory_search or frozen into its prompt (by its id when the frozen
 *   words hold it, by the correction that told it when it came later, or by a line of the profile, a rule or a line of the
 *   notebook that is word for word what the code writes from it), as that memory was then; an episode; the request of a
 *   task it worked on; what a task's worker wrote that reached it (its result, its question, a failure in its own words:
 *   Faro's own words of a refusal, an error or a cancellation carry nothing); a note, a result or an answer fenced into its
 *   inbox or into the text of its turn; another chat it went on with or read; a board post it read by its number; a task's
 *   status or title, a collaboration, a check or a routine by its id (what a routine's title and instructions say is what
 *   the chat it was set up in carried then; its last result, what its run carried when it ended; a run in a conversation
 *   of its own takes its instructions in); an agent's question to her by its id; the checks and questions a background
 *   pass is given, by the words the code writes them with; a skill by the name it had then (listed, viewed, frozen or
 *   told); an artifact; the chat it was handed over from; a Finanzas review that had movements, from when it began.
 * - What reached it with no ids on record (a memory_about card, an episode listing, another agent's shared memories, an
 *   answer of agent_ask, a board line), or with ids of what is no longer on record, marks nothing and is listed as unknown.
 * - What was written in a conversation carries what that conversation carried when it was written: a memory (where it
 *   was learned, or rewritten in place: a call whose receipt says it was done), a standing instruction, each line of a
 *   notebook (its agent_note calls that noted it; the same line noted where less was read carries only that), a skill (its
 *   changes), a check, a task between agents with its messages and artifacts, a board post and a note to another agent. A
 *   routine carries what it was set up with and what its conversation carries.
 * - What cannot be told is left as it is and hands nothing on: what was written before the first read of her bank data,
 *   where the conversation is gone or was incognito, by her in Memoria, or a memory as it was before it was rewritten in
 *   place (those words are gone); what was written after that read is listed (`untold`). A conversation's mark that
 *   nothing on record explains stays, marks nothing written in it, and is listed. Nothing is unmarked.
 * What it marks leaves what every agent reads: the frozen prompts (cleared first), the lines of the profile that say a
 * memory marked now, and the remote embedder's vectors. Every change is kept (PROVENANCE_RECORD) and counted in one line
 * of the log. If it fails, Faro starts all the same and it is tried again at the next start. `dryRun`: what it would
 * change, without writing anything (to try it on a copy of a database before an update).
 */
export function migrateBankProvenance(app: Pick<App, 'db'>, opts: { dryRun?: boolean } = {}): ProvenanceResult | undefined {
  const db = app.db
  if (opts.dryRun) return provenancePlan(db).result
  if (db.setting<number>('banking.provenance', 0) >= PROVENANCE) return undefined
  try {
    return db.tx(() => {
      const plan = provenancePlan(db)
      plan.apply()
      db.setSetting('banking.provenance', PROVENANCE)
      db.setSetting(PROVENANCE_RECORD, { at: new Date().toISOString(), ...plan.result })
      log.info(provenanceLine(plan.result))
      return plan.result
    })
  } catch (e: any) {
    log.warn(`banking: the bank marks by where things were written could not be put back at this start (${String(e?.message ?? e).slice(0, 200)}); they are tried again at the next one`)
    return undefined
  }
}

function provenanceLine(r: ProvenanceResult): string {
  if (!r.since) return 'banking: no read of her bank data on record, so nothing was marked by where things were written'
  const said = PROVENANCE_KINDS.filter((k) => r.marked[k]).map((k) => `${r.marked[k]} ${KIND_WORDS[k]}`)
  const why = PROVENANCE_CAUSES.filter((k) => r.raised[k]).map((k) => `${r.raised[k]} by ${CAUSE_WORDS[k]}`)
  const not = PROVENANCE_UNKNOWN.filter((k) => r.unknown[k]).map((k) => `${r.unknown[k]} ${UNKNOWN_WORDS[k]}`)
  const untold = PROVENANCE_UNTOLD.filter((k) => r.untold[k]).map((k) => `${r.untold[k]} ${KIND_WORDS[k]}`)
  return `banking: marks by where things were written since the first read of her bank data (${r.since.slice(0, 10)}): ${said.join(', ') || 'nothing'} marked${why.length ? ` (conversations: ${why.join(', ')})` : ''}; ${r.unexplained} conversation(s) keep a mark nothing on record explains${not.length ? `; not followed, nothing on record to follow: ${not.join(', ')}` : ''}${untold.length ? `; written where it cannot be told, left as it was: ${untold.join(', ')}` : ''}; ${r.profile} profile line(s) out; ${r.frozen} frozen prompt(s) rebuilt (record: ${PROVENANCE_RECORD})`
}

/** A date as a number to compare; one that is missing or unreadable is before everything (nothing is told by it). */
const time = (iso: unknown): number => {
  const t = typeof iso === 'string' ? Date.parse(iso) : NaN
  return Number.isFinite(t) ? t : -Infinity
}

const zero = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>

/** `keep` of `list`, evenly spread from its first to its last: all of it when it fits. */
const spread = <T>(list: T[], keep: number): T[] => (list.length <= keep ? list : Array.from({ length: Math.max(0, keep) }, (_, i) => list[Math.floor((i * list.length) / keep)]!))

/**
 * Her first bank connection, as the record can tell it: the first read that brought an account or a movement (a native
 * Finanzas answer that held one, a Finanzas review that had movements). Not the date of a connection, whose first sync
 * may have brought nothing and which a renewal keeps; not a grant, nor an answer with nothing in it (native Finanzas
 * answers, and writes the read in its audit, with no bank connected), nor an answer of the old Actual route.
 */
function firstConnection(db: Db, answers: { created_at: string; held: number }[]): number | undefined {
  let first = Infinity
  const at = (iso: unknown) => {
    const t = time(iso)
    if (Number.isFinite(t) && t < first) first = t
  }
  for (const a of answers) if (a.held) at(a.created_at)
  at(db.get<{ t: string | null }>('SELECT MIN(created_at) AS t FROM banking_reviews WHERE total > 0')?.t)
  return Number.isFinite(first) ? first : undefined
}

/** A conversation as the replay sees it: rise[n], from when it carries at least n; why[n], what took it there. */
interface Chat {
  id: string
  agent: string
  start: number
  stored: BankLevel
  incognito: boolean
  from: string | null
  rise: number[]
  why: (ProvenanceCause | undefined)[]
}
/** Where and when something was written or taken in. */
interface Spot {
  chat: Chat
  t: number
}
/** Something a conversation took in, and what it carried then (asked in the order things happened). */
interface Intake {
  chat: Chat
  t: number
  why: ProvenanceCause
  level: () => number
}

/** A line of what every agent reads as the code compares one (memory.ts replaceProfileFact): no bullet, its spaces made one. */
const lineKey = (line: string) => line.replace(/^\s*[-*•]\s+/, '').replace(/\s+/g, ' ').trim().normalize('NFC')
/** The headings of the memory section of a prompt (memory/snapshot.ts memorySection), and what each opens. */
const PARTS: [string, 'memory' | 'notebook' | 'team'][] = [['# Lo que sabes de tu persona', 'memory'], ['# Recuerdos fijados por tu persona', 'memory'], ['# Tus reglas con tu persona', 'memory'], ['# Tu cuaderno', 'notebook'], ['# Tu equipo', 'team']]
/** The lines of a frozen memory section that say something of her, with the part each is in: the profile, what she pinned and the rules say memories; the notebook its lessons; the team that follows nothing of her. */
function frozenLines(text: string): { line: string; part: 'memory' | 'notebook' }[] {
  const out: { line: string; part: 'memory' | 'notebook' }[] = []
  let part: 'memory' | 'notebook' = 'memory'
  for (const raw of text.split('\n')) {
    const head = PARTS.find(([h]) => raw.startsWith(h))
    if (head) {
      if (head[1] === 'team') break
      part = head[1]
      continue
    }
    const line = raw.trim()
    // Headings, the frame line and the empty-profile placeholder are not facts (snapshot.ts corrections).
    if (!line || (part === 'memory' && (/^[#(]/.test(line) || /^_.*_$/.test(line)))) continue
    out.push({ line, part })
  }
  return out
}
/** What a correction told the model was new («Ahora: …», «Ya no: … → ahora: …»), as snapshot.ts corrections writes it (no bullet). */
const toldLines = (context: string): string[] => {
  const out: string[] = []
  const at = context.indexOf('Cambió lo que sabes de tu persona:')
  if (at < 0) return out
  for (const line of context.slice(at).split('\n').slice(1)) {
    if (!line.startsWith('- ')) break
    const now = line.match(/(?:^- Ahora: |→ ahora: )(.+)$/)?.[1]
    if (now) out.push(now)
  }
  return out
}
/** The lines of a block of a turn's <contexto> that starts with `head`: its `- ` lines up to the first that is not one. */
const blockLines = (context: string, head: string, indent = ''): string[] => {
  const at = context.indexOf(head)
  if (at < 0) return []
  const out: string[] = []
  for (const line of context.slice(at).split('\n').slice(1)) {
    if (!line.startsWith(`${indent}- `)) break
    out.push(line.slice(indent.length + 2))
  }
  return out
}
/** A line of a skills index or of a turn's skills note (skills/format.ts renderIndex, skills/prompts.ts skillsDeltaNote): its name, and its description when it was told. */
const SKILL_LINE = /^\s*- ([^:\s]+): (.+)$/
/** What tells a routine's last result (tools/core.ts taskState, task_cancel): «hecha el …: », «última vez el …: », «ya se había hecho el …: ». */
const RESULT_TOLD = /(?:hecha|última vez|ya se había hecho) el [^\n]*?: (?!sin resultado)/

/** What migrateBankProvenance would change, and how to write it. Reads every table once; no row is put to every other. */
function provenancePlan(db: Db): { result: ProvenanceResult; apply: () => void } {
  const marked = zero(PROVENANCE_KINDS)
  const raised = zero(PROVENANCE_CAUSES)
  const unknown = zero(PROVENANCE_UNKNOWN)
  const untold = zero(PROVENANCE_UNTOLD)
  const result: ProvenanceResult = { since: null, marked, raised, changes: [], more: 0, unexplained: 0, unexplainedAt: [], unknown, unknownAt: [], untold, untoldAt: [], profile: 0, frozen: 0 }
  const names = Object.keys(FINANCE_READS)
  // Native Finanzas answers (JSON) and what each held: a movement (2), an account (1) or nothing, which is no read.
  const answers = db.all<{ conversation_id: string; created_at: string; held: number }>(
    `SELECT conversation_id, created_at, CASE WHEN instr(content, '"transactions":[{') > 0 THEN 2 WHEN instr(content, '"accounts":[{') > 0 THEN 1 ELSE 0 END AS held
     FROM messages WHERE role = 'tool' AND tool_name IN (${names.map(() => '?').join(',')}) AND substr(content, 1, 1) = '{'`,
    ...names,
  )
  const t0 = firstConnection(db, answers)
  if (t0 === undefined) return { result, apply: () => {} }
  result.since = new Date(t0).toISOString()

  // ── Conversations, and what each carried when (the replay below fills it in) ──
  const chats = new Map<string, Chat>()
  for (const c of db.all<{ id: string; agent_id: string; bank: number; incognito: number; created_at: string; handoff_from: string | null }>('SELECT id, agent_id, bank, incognito, created_at, handoff_from FROM conversations'))
    chats.set(c.id, { id: c.id, agent: c.agent_id, start: time(c.created_at), stored: bankLevel(c.bank), incognito: !!c.incognito, from: c.handoff_from, rise: [Infinity, Infinity, Infinity], why: [] })
  /** What a conversation carried at `t`: nothing before the first read of her bank data. */
  const carried = (c: Chat | undefined, t: number): number => (!c || t < t0 ? 0 : t >= c.rise[2]! ? 2 : t >= c.rise[1]! ? 1 : 0)
  const replayed = (c: Chat): number => (c.rise[2]! < Infinity ? 2 : c.rise[1]! < Infinity ? 1 : 0)
  /** What it carries from now on: its mark, or more. */
  const final = (c: Chat): number => Math.max(c.stored, replayed(c))
  /** Where something was written or read, while that can still be told: a conversation that is here and was not incognito. */
  const where = (id: string | null | undefined) => {
    const c = id ? chats.get(id) : undefined
    return c && !c.incognito ? c : undefined
  }
  const push = <K, T>(map: Map<K, T[]>, key: K, v: T) => (map.get(key) ?? map.set(key, []).get(key)!).push(v)

  // ── What each agent wrote or read with its own tools, and where ──
  // What each tool answered, by the call it answers (a call refused, failed or still waiting for her wrote nothing and
  // showed nothing), and where a routine was set up and a check planned: the first receipt of task_schedule or
  // plan_check that says it made it (one that names it again, the same request repeated or a check moved, came later).
  const RECEIPTS = ['agent_note', 'memory_update', 'plan_check', 'task_cancel', 'agent_task_cancel', 'ask_resolve', 'task_schedule', 'reminder_create']
  const receipts = new Map<string, { id: string; content: string; t: number }>()
  const setUp = new Map<string, Spot>()
  const planned = new Map<string, Spot>()
  /** Another routine or check a refusal told by its id and words (vigia.ts followUpClash: «la tarea tsk_… («…»)»). */
  const clashes: (Spot & { id: string; message: string })[] = []
  for (const r of db.all<{ id: string; conversation_id: string; tool_call_id: string | null; tool_name: string; content: string; created_at: string }>(
    `SELECT id, conversation_id, tool_call_id, tool_name, content, created_at FROM messages WHERE role = 'tool' AND tool_name IN (${RECEIPTS.map(() => '?').join(',')})`,
    ...RECEIPTS,
  )) {
    const t = time(r.created_at)
    if (r.tool_call_id) receipts.set(`${r.conversation_id}\n${r.tool_call_id}`, { id: r.id, content: r.content.trim(), t })
    const chat = chats.get(r.conversation_id)
    if (!chat || !['task_schedule', 'plan_check', 'reminder_create'].includes(r.tool_name)) continue
    made(r.tool_name, r.content, chat, t)
    // A refusal names another one (vigia.ts followUpClash: «la tarea tsk_… («…»)»): it is no creation.
    for (const x of r.content.matchAll(/\b(?:la revisión|la tarea) ((?:chk|tsk)_[a-z0-9]+) \(«/g)) clashes.push({ chat, t, id: x[1]!, message: r.id })
  }
  /** A receipt that says a routine or a check was made, where and when (the first one that says so). */
  function made(tool: string, said: string, chat: Chat, t: number) {
    const id = tool === 'task_schedule' && !/^Error\b/.test(said) ? said.match(/\btsk_[a-z0-9]+/)?.[0] : tool === 'plan_check' ? said.match(/^(?:Apuntada|Movida) \((chk_[a-z0-9]+)\)/)?.[1] : undefined
    const into = tool === 'task_schedule' ? setUp : planned
    if (id && !((into.get(id)?.t ?? Infinity) <= t)) into.set(id, { chat, t })
  }
  // A step she approved later runs in a turn of its own, whose hidden note holds what it answered (Runtime.runApproved).
  for (const r of db.all<{ conversation_id: string; created_at: string; content: string }>(
    "SELECT conversation_id, created_at, content FROM messages WHERE role = 'user' AND source = 'approval' AND instr(content, ' y ya lo hice') > 0 AND (instr(content, 'tsk_') > 0 OR instr(content, 'chk_') > 0)",
  )) {
    const chat = chats.get(r.conversation_id)
    if (chat) for (const x of r.content.matchAll(/ y ya lo hice[^\n]*?\. Resultado:\]\n([^\n]*)/g)) made(/^(?:Apuntada|Movida) \(chk_/.test(x[1]!) ? 'plan_check' : 'task_schedule', x[1]!, chat, time(r.created_at))
  }
  const noted = new Map<string, (Spot & { unsure?: boolean })[]>()
  const informs = new Map<string, Spot[]>()
  /** What a requester wrote to a task's worker from a chat (agent_message with task: an answer; agent_task_cancel: its reason). */
  const toWorker = new Map<string, Spot[]>()
  /** Rewrites in place (memory_update): done when its receipt says so; asked to her, when the memory says its words now. */
  const updates = new Map<string, (Spot & { done: boolean; words?: string })[]>()
  /** A worker's own words of failure (agent_task_update failed or rejected), by the conversation it wrote them in. */
  const failures = new Map<string, (Spot & { words: string })[]>()
  const viewed: (Spot & { name: string })[] = []
  const artifactReads: (Spot & { id: string })[] = []
  /** What a tool showed of a routine, a check or a task by the id it was called with (its receipt), and when. */
  const shownById: (Spot & { tool: string; id: string; said: string; message: string })[] = []
  const CALLS = ['agent_note', 'agent_message', 'memory_update', 'skill_view', 'agent_artifact_read', 'agent_task_update', 'plan_check', 'task_cancel', 'agent_task_cancel', 'ask_resolve']
  for (const m of db.all<{ conversation_id: string; created_at: string; tool_calls: string }>(
    `SELECT conversation_id, created_at, tool_calls FROM messages WHERE role = 'assistant' AND tool_calls IS NOT NULL AND (${CALLS.map(() => 'instr(tool_calls, ?) > 0').join(' OR ')})`,
    ...CALLS.map((n) => `"${n}"`),
  )) {
    // What an incognito chat wrote keeps its own mark; what it read, it carries all the same.
    const chat = chats.get(m.conversation_id)
    if (!chat) continue
    const writer = chat.incognito ? undefined : chat
    const t = time(m.created_at)
    const calls = parseJson<unknown>(m.tool_calls, [])
    for (const call of Array.isArray(calls) ? (calls as { id?: unknown; name?: unknown; arguments?: unknown }[]) : []) {
      const a = typeof call?.arguments === 'string' ? parseJson<Record<string, unknown> | null>(call.arguments, null) : (call?.arguments as Record<string, unknown> | null)
      if (!a || typeof a !== 'object') continue
      const receipt = typeof call.id === 'string' ? receipts.get(`${m.conversation_id}\n${call.id}`) : undefined
      const said = receipt?.content ?? ''
      // A note is read line by line (notebookFor): each of its lines is what this call wrote, when it noted it. One that
      // answered it noted nothing (already there, refused, failed) wrote nothing; one asked to her, or with no answer on
      // record, may have: it counts (a line carries the least of its calls) and the line is listed.
      if (call.name === 'agent_note' && writer && typeof a.note === 'string' && a.note.trim()) {
        const unsure = !receipt || /^(?:Le pedí permiso|Ya está pedido|Tu persona ya aprobó)/.test(said)
        if (unsure || said.startsWith('Anotado')) for (const line of `- ${a.note.trim()}`.split('\n').map((l) => l.trim()).filter(Boolean)) push(noted, `${chat.agent}\n${line}`, { chat, t, ...(unsure ? { unsure } : {}) })
      } else if (call.name === 'agent_message' && writer && !a.task && typeof a.text === 'string') push(informs, `${chat.agent}\n${a.text.slice(0, 20_000)}`, { chat, t })
      else if (call.name === 'agent_message' && writer && typeof a.task === 'string' && typeof a.text === 'string') push(toWorker, `${chat.agent}\n${a.task.trim()}\n${a.text.slice(0, 20_000)}`, { chat, t })
      // In place only («Corregido.»): a rewrite with history («Actualizado (…)») wrote another memory, which carries its own.
      else if (call.name === 'memory_update' && writer && typeof a.id === 'string' && typeof a.content === 'string' && a.content.trim() && a.supersede === false && (said === 'Corregido.' || said.startsWith('Le pedí permiso')))
        push(updates, a.id, { chat, t, done: said === 'Corregido.', ...(said === 'Corregido.' ? {} : { words: a.content.trim() }) })
      else if (call.name === 'agent_task_update' && writer && (a.state === 'failed' || a.state === 'rejected') && typeof a.message === 'string' && a.message.trim()) push(failures, chat.id, { chat, t, words: a.message.trim() })
      else if (call.name === 'skill_view' && typeof a.name === 'string') viewed.push({ chat, t, name: a.name })
      else if (call.name === 'agent_artifact_read' && typeof a.id === 'string') artifactReads.push({ chat, t, id: a.id })
      else if (receipt && call.name === 'plan_check' && typeof a.cancelar === 'string' && said.startsWith('Quitada:')) shownById.push({ chat, t: receipt.t, tool: 'plan_check', id: a.cancelar.trim(), said, message: receipt.id })
      else if (receipt && call.name === 'task_cancel' && typeof a.id === 'string') shownById.push({ chat, t: receipt.t, tool: 'task_cancel', id: a.id.trim(), said, message: receipt.id })
      else if (receipt && call.name === 'agent_task_cancel' && typeof a.task === 'string' && said.startsWith('Cancelado «')) {
        shownById.push({ chat, t: receipt.t, tool: 'agent_task_cancel', id: a.task.trim(), said, message: receipt.id })
        if (writer) push(toWorker, `${chat.agent}\n${a.task.trim()}\n${String(a.reason ?? '').slice(0, 20_000) || 'Cancelado'}`, { chat, t })
      }
      // Its question (withdrawn) or the option she chose (closed), both its words.
      else if (receipt && call.name === 'ask_resolve' && typeof a.id === 'string' && /^(?:Retirada|Cerrada con su respuesta): «/.test(said)) shownById.push({ chat, t: receipt.t, tool: 'ask_resolve', id: a.id.trim(), said, message: receipt.id })
    }
  }

  // ── Memories, and what each carried as it was at a moment ──
  interface Mem { id: string; created: number; chat?: Chat; stored: BankLevel; hers: boolean; shared: boolean; rule: boolean; agentId: string | null; audience: string | null; learnedBy: string | null; visibility: string | null; shareWith: string | null; content: string; subject: string | null; rewrites: Spot[]; lost: boolean }
  const mems = new Map<string, Mem>()
  const entityNames = new Map(db.all<{ id: string; name: string }>('SELECT id, name FROM entities').map((e) => [e.id, e.name] as const))
  for (const r of db.all<{ id: string; source: string | null; origin: string; kind: string; bank: number; created_at: string; agent_id: string | null; audience: string | null; learned_by: string | null; visibility: string | null; share_with: string | null; content: string; subject_id: string | null }>(
    'SELECT id, source, origin, kind, bank, created_at, agent_id, audience, learned_by, visibility, share_with, content, subject_id FROM memories',
  )) {
    // Rewritten in place (supersede=false, a typo fixed): its words are from then on what that conversation wrote. One
    // she was asked for counts once its words are the memory's words now (her yes ran it in a turn of its own).
    const calls = updates.get(r.id)
    const rewrites = calls ? calls.filter((u) => u.done || u.words === r.content.trim()).sort((a, b) => a.t - b.t) : []
    const source = sourceConversation(r.source)
    // Its words now were written where its last rewrite on record was not (a chat that is gone): from that rewrite on,
    // nothing can be told of it.
    const lost = rewrites.length > 0 && rewrites.at(-1)!.chat.id !== source
    mems.set(r.id, { id: r.id, created: time(r.created_at), chat: where(source), stored: bankLevel(r.bank), hers: r.origin === 'user_ui', shared: r.agent_id === null && r.audience === null, rule: r.kind === 'instruction', agentId: r.agent_id, audience: r.audience, learnedBy: r.learned_by, visibility: r.visibility, shareWith: r.share_with, content: r.content, subject: r.subject_id ? (entityNames.get(r.subject_id) ?? null) : null, rewrites, lost })
  }
  /**
   * What a memory carried as it was at `t`: what its conversation carried when it wrote those words. Its words before a
   * rewrite in place are gone (and so is where they were written): until then, nothing can be told of it.
   */
  const memoryAt = (m: Mem | undefined, t: number): number => {
    if (!m || m.hers || t < m.created) return 0
    if (!m.rewrites.length) return carried(m.chat, m.created)
    if (m.lost && t >= m.rewrites.at(-1)!.t) return 0
    let n = 0
    for (const r of m.rewrites) if (r.t <= t) n = Math.max(n, carried(r.chat, r.t))
    return n
  }
  /** Since when a memory says what it says now: its last rewrite in place on record, or its start. */
  const wordsSince = (m: Mem) => (m.rewrites.length ? m.rewrites.at(-1)!.t : m.created)
  const episodes = new Map<string, { chat?: Chat; at: number }>()
  for (const e of db.all<{ id: string; conversation_id: string; ended_at: string | null; created_at: string }>('SELECT id, conversation_id, ended_at, created_at FROM episodes'))
    episodes.set(e.id, { chat: where(e.conversation_id), at: Math.min(time(e.created_at), Number.isFinite(time(e.ended_at)) ? time(e.ended_at) : Infinity) })
  const episodeLevel = (id: string) => {
    const e = episodes.get(id)
    return e ? carried(e.chat, e.at) : 0
  }

  // ── Work between agents, posts, skills, checks: each with what it carried where it was written ──
  type Task = { id: string; origin: string | null; thread: string | null; parent: string | null; requester: string; worker: string; state: string; error: string | null; on_done: string; bank: number; created_at: string; finished_at: string | null; delivered_at: string | null }
  const tasks = db.all<Task>(
    'SELECT t.id, t.origin_conversation_id AS origin, h.conversation_id AS thread, t.parent_id AS parent, t.requester_agent_id AS requester, t.worker_agent_id AS worker, t.state, t.error, t.on_done, t.bank, t.created_at, t.finished_at, t.delivered_at FROM agent_tasks t LEFT JOIN agent_threads h ON h.id = t.thread_id',
  )
  const byTask = new Map(tasks.map((t) => [t.id, t]))
  /** What a task's request carried: what the conversation it was asked from carried then. */
  const asked = (task: Task) => carried(where(task.origin), time(task.created_at))
  type Note = { id: string; task_id: string | null; from_agent_id: string | null; type: string; body: string; data: string | null; bank: number; incognito: number; created_at: string }
  const notes = db.all<Note>('SELECT id, task_id, from_agent_id, type, body, data, bank, incognito, created_at FROM agent_messages ORDER BY seq')
  const byNoteTask = new Map<string, Note[]>()
  for (const m of notes) if (m.task_id) push(byNoteTask, m.task_id, m)
  /** What a task's result carried: what its worker's thread carried when it wrote it (its last reply; its end, with none). */
  const resultLevel = (task: Task): number => {
    const reply = (byNoteTask.get(task.id) ?? []).filter((m) => m.type === 'reply' && m.from_agent_id === task.worker).at(-1)
    return carried(where(task.thread), time(reply?.created_at ?? task.finished_at))
  }
  /**
   * What a failure carried: the worker's own words (agent_task_update failed or rejected while it worked on that task:
   * its error is those words, or those words and what Faro adds after them) what its thread carried when it wrote them;
   * Faro's own words of failure (a refusal, an error, its budget) nothing.
   */
  const failureLevel = (task: Task, words: string, t: number): number => {
    const said = words.trim()
    let call: Spot | undefined
    for (const c of failures.get(task.thread ?? '') ?? [])
      if (c.t >= time(task.created_at) && c.t <= t && (said === c.words || said.startsWith(`${c.words} `)) && (!call || c.t > call.t)) call = c
    return call ? carried(call.chat, call.t) : 0
  }
  /** What the end of a task told whoever asked: its result, or a failure in the worker's own words; a cancellation, nothing. */
  const outcomeLevel = (task: Task, t: number): number =>
    task.state === 'completed' ? resultLevel(task) : task.state === 'failed' || task.state === 'rejected' ? failureLevel(task, task.error ?? '', t) : 0
  /** What a message between agents carried: what its author wrote, as the conversation it wrote it from carried it then. */
  const noteLevel = (m: Note): number => {
    const t = time(m.created_at)
    if (m.incognito || !m.from_agent_id) return 0
    if (m.task_id) {
      const task = byTask.get(m.task_id)
      if (!task) return 0
      // Faro's own words about the task (a refusal, an error), or what such a message holds: the end it tells.
      if (m.type === 'error') return m.from_agent_id !== task.worker ? 0 : m.body.includes(`(encargo ${task.id}`) ? outcomeLevel(task, t) : failureLevel(task, m.body, t)
      if (m.from_agent_id === task.requester) {
        // Its request, or what it wrote to the worker since: from the chat its call was made in, else where it asked.
        let call: Spot | undefined
        for (const c of toWorker.get(`${m.from_agent_id}\n${task.id}\n${m.body.slice(0, 20_000)}`) ?? []) if (c.t <= t && (!call || c.t > call.t)) call = c
        return call ? carried(call.chat, call.t) : carried(where(task.origin), t)
      }
      if (m.from_agent_id === task.worker) return carried(where(task.thread), t)
      // The end of a subtask told to its parent's thread, by its worker, naming it.
      for (const id of m.body.match(/\batk_[a-z0-9]+/g) ?? []) {
        const child = byTask.get(id)
        if (child?.parent === task.id && child.worker === m.from_agent_id) return outcomeLevel(child, t)
      }
      return 0
    }
    if (m.type === 'handoff') {
      const to = parseJson<{ handoffConversationId?: unknown } | null>(m.data, null)?.handoffConversationId
      return carried(where(typeof to === 'string' ? chats.get(to)?.from : undefined), t)
    }
    // Its agent_message call: that agent's last one with those words before it.
    let call: Spot | undefined
    for (const c of informs.get(`${m.from_agent_id}\n${m.body.slice(0, 20_000)}`) ?? []) if (c.t <= t && (!call || c.t > call.t)) call = c
    return call ? carried(call.chat, call.t) : 0
  }
  const posts = db.all<{ id: string; seq: number; agent_id: string | null; bank: number; incognito: number }>('SELECT id, seq, agent_id, bank, incognito FROM board_posts')
  // A post: the board_post call whose receipt names it.
  const postedIn = new Map<string, Spot>()
  for (const r of db.all<{ conversation_id: string; created_at: string; content: string }>("SELECT conversation_id, created_at, content FROM messages WHERE role = 'tool' AND tool_name = 'board_post'")) {
    const post = r.content.match(/\bpst_[a-z0-9]+/)?.[0]
    const chat = where(r.conversation_id)
    if (post && chat) postedIn.set(post, { chat, t: time(r.created_at) })
  }
  const postLevel = (p: (typeof posts)[number]) => {
    const w = p.incognito ? undefined : postedIn.get(p.id)
    return w ? carried(w.chat, w.t) : 0
  }
  const artifacts = db.all<{ id: string; task_id: string | null; agent_id: string; bank: number; created_at: string }>('SELECT id, task_id, agent_id, bank, created_at FROM agent_artifacts')
  const artifactLevel = (a: (typeof artifacts)[number] | undefined) => {
    const task = a?.task_id ? byTask.get(a.task_id) : undefined
    const chat = !task ? undefined : a!.agent_id === task.worker ? where(task.thread) : a!.agent_id === task.requester ? where(task.origin) : undefined
    return a ? carried(chat, time(a.created_at)) : 0
  }
  const checks = db.all<{ id: string; agent_id: string; conversation_id: string | null; what: string; bank: number; created_at: string }>('SELECT id, agent_id, conversation_id, what, bank, created_at FROM checks')
  const checkRows = new Map(checks.map((c) => [c.id, c] as const))
  /**
   * What a check says (what to look at): what the conversation it was planned in carried then; one called off (its row
   * is gone), as its plan_check receipt tells; undefined when neither is on record.
   */
  const checkAt = (id: string): (() => number) | undefined => {
    const row = checkRows.get(id)
    if (row) return () => carried(where(row.conversation_id), time(row.created_at))
    const p = planned.get(id)
    return p ? () => carried(where(p.chat.id), p.t) : undefined
  }
  const asks = new Map(db.all<{ id: string; agent_id: string; conversation_id: string | null; origin_conversation_id: string | null; question: string; created_at: string }>('SELECT id, agent_id, conversation_id, origin_conversation_id, question, created_at FROM asks').map((a) => [a.id, a] as const))
  /** What an agent's question to her says (its words, its options): what the conversation it was asked from carried then. */
  const askAt = (id: string): (() => number) | undefined => {
    const a = asks.get(id)
    return a ? () => carried(where(a.origin_conversation_id ?? a.conversation_id), time(a.created_at)) : undefined
  }
  const routines = db.all<{ id: string; conversation_id: string | null; bank: number; created_at: string; incognito: number; last_run_at: string | null; mandate: string | null }>(
    'SELECT id, conversation_id, bank, created_at, incognito, last_run_at, mandate FROM tasks',
  )
  const routineRows = new Map(routines.map((r) => [r.id, r] as const))
  const brief = db.setting<string | null>('morningBrief.taskId', null)
  /**
   * What a routine's title and instructions say: what the chat it was set up in carried then (the receipt that made it
   * names it, also once it is gone); one Faro proposed from a conversation (its mandate), what that one carried then;
   * the morning summary, or one set up in an incognito chat, nothing; undefined when where its words were written is not
   * on record.
   */
  const routineWords = (id: string): (() => number) | undefined => {
    const s = setUp.get(id)
    if (s) return () => carried(where(s.chat.id), s.t)
    const row = routineRows.get(id)
    if (!row) return undefined
    if (row.incognito || id === brief) return () => 0
    const from = parseJson<{ conversationId?: unknown } | null>(row.mandate, null)?.conversationId
    return typeof from === 'string' && chats.has(from) ? () => carried(where(from), time(row.created_at)) : undefined
  }
  // Each run of a routine that ended, with the conversation it ran in (Runtime.runTask writes «Hizo …» in the activity log).
  const runs = new Map<string, Spot[]>()
  for (const r of db.all<{ task: unknown; conversation: unknown; created_at: string }>(
    `SELECT json_extract(detail, '$.taskId') AS task, json_extract(detail, '$.conversationId') AS conversation, created_at FROM activity
     WHERE kind = 'task' AND json_valid(detail) AND json_extract(detail, '$.taskId') IS NOT NULL AND json_extract(detail, '$.conversationId') IS NOT NULL`,
  )) {
    const chat = typeof r.conversation === 'string' ? chats.get(r.conversation) : undefined
    if (chat && typeof r.task === 'string') push(runs, r.task, { chat, t: time(r.created_at) })
  }
  /** The last run of a routine that ended by `t`: it wrote the result a list told then. */
  const lastRun = (id: string, t: number): Spot | undefined => {
    let last: Spot | undefined
    for (const r of runs.get(id) ?? []) if (r.t <= t && (!last || r.t > last.t)) last = r
    if (last) return last
    const row = routineRows.get(id)
    const chat = row?.conversation_id ? chats.get(row.conversation_id) : undefined
    const ran = time(row?.last_run_at)
    return chat && Number.isFinite(ran) && ran <= t ? { chat, t: ran } : undefined
  }
  const skills = db.all<{ id: string; agent_id: string; name: string; state: string; absorbed_into: string | null; bank: number; created_at: string; archived_at: string | null }>('SELECT id, agent_id, name, state, absorbed_into, bank, created_at, archived_at FROM skills')
  const skillWrites = new Map<string, Spot[]>()
  for (const e of db.all<{ skill_id: string; action: string; conversation_id: string; created_at: string }>('SELECT skill_id, action, conversation_id, created_at FROM skill_events WHERE conversation_id IS NOT NULL')) {
    const chat = SKILL_WRITES.has(e.action) ? where(e.conversation_id) : undefined
    if (chat) push(skillWrites, e.skill_id, { chat, t: time(e.created_at) })
  }
  // A skill by the name it had at a moment: a name never changes, and an archived one's can be taken again. It exists from
  // its start or its first change on record, whichever is earlier.
  const named = new Map<string, { id: string; from: number; to: number }[]>()
  const firstChange = new Map(db.all<{ skill_id: string; t: string }>('SELECT skill_id, MIN(created_at) AS t FROM skill_events GROUP BY skill_id').map((r) => [r.skill_id, time(r.t)] as const))
  for (const s of skills) {
    const from = Math.min(time(s.created_at), firstChange.get(s.id) ?? Infinity)
    push(named, `${s.agent_id}\n${s.name}`, { id: s.id, from, to: s.state !== 'archived' ? Infinity : s.archived_at ? time(s.archived_at) : -Infinity })
  }
  const skillNamed = (agent: string, name: string, t: number): string | undefined => {
    let found: { id: string; from: number } | undefined
    for (const s of named.get(`${agent}\n${name}`) ?? []) if (s.from <= t && t < s.to && (!found || s.from > found.from)) found = s
    return found?.id
  }
  /** The skills of that name archived by `t`: skills_list lists each of them when asked for the archived ones. */
  const archivedNamed = (agent: string, name: string, t: number): string[] => (named.get(`${agent}\n${name}`) ?? []).filter((s) => s.from <= t && s.to <= t).map((s) => s.id)
  // What a skill absorbed (the curator's merges), the one that took it in carries.
  const sources = new Map<string, string[]>(skills.map((s) => [s.id, [s.id]]))
  for (const s of skills) {
    const umbrella = s.absorbed_into && s.archived_at ? skillNamed(s.agent_id, s.absorbed_into, time(s.archived_at)) : undefined
    if (umbrella && umbrella !== s.id) sources.get(umbrella)!.push(s.id)
  }
  /** What a skill's words carried at `t`: what the conversations of its changes until then carried. */
  const skillAt = (skillId: string | undefined, t: number) => {
    let n = 0
    for (const id of skillId ? (sources.get(skillId) ?? []) : []) for (const w of skillWrites.get(id) ?? []) if (w.t <= t) n = Math.max(n, carried(w.chat, w.t))
    return n
  }
  /** A notebook line as it was at `t`: the least its agent_note calls until then carried; undefined when none was made by then. */
  const noteAt = (calls: Spot[] | undefined, t: number): number | undefined => {
    let n: number | undefined
    for (const c of calls ?? []) if (c.t <= t) n = Math.min(n ?? 2, carried(c.chat, c.t))
    return n
  }

  // ── What each conversation took in, and when ──
  const intakes: Intake[] = []
  const take = (chat: Chat | undefined, t: number, why: ProvenanceCause, level: () => number) => {
    if (chat && t >= t0) intakes.push({ chat, t, why, level })
  }
  const unknownAt: [ProvenanceUnknown, string, string][] = []
  /** What reached a conversation with no ids on record of what it showed: it marks nothing, and the record lists it. */
  const unfollowed = (kind: ProvenanceUnknown, chat: Chat | undefined, t: number, message: string) => {
    if (!chat || t < t0) return
    unknown[kind]++
    unknownAt.push([kind, chat.id, message])
  }
  for (const r of answers) if (r.held) take(chats.get(r.conversation_id), time(r.created_at), 'read', () => r.held)
  /** Memories and episodes read by their ids; one no longer on record (forgotten, its chat deleted) is listed. */
  const read = (conversationId: string, at: string, message: string, ids: string[]) => {
    const t = time(at)
    for (const id of ids) {
      if (mems.has(id)) take(chats.get(conversationId), t, 'memory', () => memoryAt(mems.get(id), t))
      else if (episodes.has(id)) take(chats.get(conversationId), t, 'episode', () => episodeLevel(id))
      else unfollowed('memory', chats.get(conversationId), t, message)
    }
  }
  for (const r of db.all<{ id: string; conversation_id: string; created_at: string; recalled: string }>("SELECT id, conversation_id, created_at, recalled FROM messages WHERE recalled IS NOT NULL AND recalled != '[]'"))
    read(r.conversation_id, r.created_at, r.id, parseJson<unknown[]>(r.recalled, []).filter((x): x is string => typeof x === 'string'))
  /**
   * A routine told to a chat by its id (task_list, task_cancel, a line of its own work): its title (what the chat it was
   * set up in carried then) and, when told, its last result (what its run carried when it ended). What of it is not on
   * record is listed.
   */
  const routineRead = (chat: Chat, t: number, message: string, id: string, result: boolean) => {
    const words = routineWords(id)
    const run = result ? lastRun(id, t) : undefined
    if (!words || (result && !run)) unfollowed('routine', chat, t, message)
    take(chat, t, 'check', () => Math.max(words?.() ?? 0, run ? carried(where(run.chat.id), run.t) : 0))
  }
  // A routine's run in a conversation of its own takes its instructions in as it begins (they are its first turn's
  // text: Runtime.runTask); one that runs in the chat it was set up in brings that chat nothing it did not have.
  const ranIn = new Set<string>()
  const runIn = (id: string, chat: Chat) => {
    const s = setUp.get(id)
    if (chat === s?.chat || ranIn.has(`${id}\n${chat.id}`)) return
    ranIn.add(`${id}\n${chat.id}`)
    const words = routineWords(id)
    const t = Math.max(chat.start, s?.t ?? -Infinity)
    if (words) take(chat, t, 'check', words)
    else unfollowed('routine', chat, t, '')
  }
  for (const [id, list] of runs) for (const r of list) runIn(id, r.chat)
  for (const r of routines) {
    const chat = r.last_run_at && r.conversation_id ? chats.get(r.conversation_id) : undefined
    if (chat) runIn(r.id, chat)
  }
  // What a tool showed by the id it was called with: a check called off (its words), a routine canceled (its title, and
  // its result when it had already run), a question closed (its words), a task canceled (its title, written where it was
  // asked). And what a refusal named of another routine or check it clashed with (its title, its words).
  for (const s of shownById) {
    if (s.tool === 'plan_check') {
      const level = checkAt(s.id)
      if (level) take(s.chat, s.t, 'check', level)
      else unfollowed('check', s.chat, s.t, s.message)
    } else if (s.tool === 'task_cancel') {
      if (!s.said.includes(`(${BANK_NOT_YOURS})`) && /«|^Parada a medias:|^Cancelada:/.test(s.said)) routineRead(s.chat, s.t, s.message, s.id, RESULT_TOLD.test(s.said))
    } else if (s.tool === 'ask_resolve') {
      const level = askAt(s.id)
      if (level) take(s.chat, s.t, 'question', level)
      else unfollowed('question', s.chat, s.t, s.message)
    } else {
      const task = byTask.get(s.id)
      if (task) take(s.chat, s.t, 'task', () => asked(task))
    }
  }
  for (const c of clashes) {
    const check = c.id.startsWith('chk_') ? checkAt(c.id) : undefined
    if (check) take(c.chat, c.t, 'check', check)
    else if (c.id.startsWith('chk_')) unfollowed('check', c.chat, c.t, c.message)
    else routineRead(c.chat, c.t, c.message, c.id, false)
  }
  // A background pass is given its agent's checks and its open questions to her in its hidden input (vigia.ts
  // checkPrompt, vigiaPrompt): each by the words the code writes it with («Qué mirar: …», «- … (motivo: …)», «- <cuándo>:
  // …» among the ones already planned, «- «…»»), or by its id; the same words written twice are as the least of them.
  const checksByWords = new Map<string, typeof checks>()
  for (const c of checks) push(checksByWords, `${c.agent_id}\n${c.what.trim()}`, c)
  const asksByWords = new Map<string, string[]>()
  for (const a of asks.values()) push(asksByWords, `${a.agent_id}\n${a.question.trim()}`, a.id)
  const least = (levels: (() => number)[]) => () => Math.min(...levels.map((l) => l()))
  for (const r of db.all<{ id: string; conversation_id: string; created_at: string; content: string }>(
    "SELECT id, conversation_id, created_at, content FROM messages WHERE role = 'user' AND source = 'heartbeat' AND (instr(content, 'Qué mirar: ') > 0 OR instr(content, '(motivo: ') > 0 OR instr(content, 'Preguntas suyas aún abiertas') > 0 OR instr(content, 'Ya te respondió') > 0 OR instr(content, 'Revisiones que ya te apuntaste') > 0 OR instr(content, '- (chk_') > 0 OR instr(content, 'Hoy ya le contaste') > 0 OR instr(content, 'Ya esperan para su próximo resumen') > 0)",
  )) {
    const chat = chats.get(r.conversation_id)
    const t = time(r.created_at)
    if (!chat) continue
    // The notices it was told of (what rang today, what waits for her summary) by their titles only: not followed.
    if (/^(?:Hoy ya le contaste|Ya esperan para su próximo resumen)/m.test(r.content)) unfollowed('notice', chat, t, r.id)
    let questions = false
    let pending = false
    for (const line of r.content.split('\n')) {
      if (line.startsWith('Preguntas suyas aún abiertas') || line.startsWith('Ya te respondió')) questions = true
      else if (line.startsWith('Revisiones que ya te apuntaste')) pending = true
      else if (!line.startsWith('- ')) questions = pending = false
      const what = line.match(/^Qué mirar: (.+)$/)?.[1] ?? line.match(/^- (.+) \(motivo: [^\n]*\)$/)?.[1] ?? (pending ? line.match(/^- [^\n]*?: (.+?)(?: \[[a-z]+\/[^\]\n]*\])?$/)?.[1] : undefined)
      const byId = line.match(/^- \((chk_[a-z0-9]+)\) /)?.[1]
      // Its question («- «…»»), or one she already answered («- «…» → «…»»).
      const asked = questions ? line.match(/^- «(.+?)»(?: → «[^\n]*»)?$/)?.[1] : undefined
      const levels = byId
        ? [checkAt(byId)].filter((l) => !!l)
        : what
          ? (checksByWords.get(`${chat.agent}\n${what.trim()}`) ?? []).filter((c) => time(c.created_at) <= t).map((c) => checkAt(c.id)!)
          : asked
            ? (asksByWords.get(`${chat.agent}\n${asked.trim()}`) ?? []).filter((id) => time(asks.get(id)!.created_at) <= t).map((id) => askAt(id)!)
            : undefined
      if (!levels) continue
      if (levels.length) take(chat, t, asked ? 'question' : 'check', least(levels))
      else unfollowed(asked ? 'question' : 'check', chat, t, r.id)
    }
  }
  // A task's request reaches its worker's thread when it is handed over.
  const handed = new Map(db.all<{ task_id: string; t: string }>("SELECT task_id, MIN(COALESCE(delivered_at, created_at)) AS t FROM agent_messages WHERE type = 'request' AND task_id IS NOT NULL GROUP BY task_id").map((r) => [r.task_id, time(r.t)] as const))
  for (const task of tasks) take(chats.get(task.thread ?? ''), Math.max(time(task.created_at), handed.get(task.id) ?? -Infinity), 'task', () => asked(task))
  for (const c of chats.values()) if (c.from) take(c, c.start, 'handoff', () => carried(where(c.from), c.start))
  // A Finanzas review that had movements: its conversation carries them from when it began.
  for (const r of db.all<{ conversation_id: string; created_at: string }>('SELECT conversation_id, created_at FROM banking_reviews WHERE total > 0'))
    take(chats.get(r.conversation_id), time(r.created_at), 'review', () => 2)
  for (const v of viewed) {
    const id = skillNamed(v.chat.agent, v.name, v.t)
    if (id) take(v.chat, v.t, 'skill', () => skillAt(id, v.t))
  }
  const artifactById = new Map(artifacts.map((a) => [a.id, a]))
  for (const r of artifactReads) take(r.chat, r.t, 'artifact', () => artifactLevel(artifactById.get(r.id)))

  // What every agent reads (the memory section frozen into prompts, the corrections told since) is put to what wrote each
  // line by the exact words the code writes it with: a pinned memory or a rule as its words, a fact of the profile as the
  // profile says it (organizedProfile), one about someone whatever they are called now, a lesson as its agent noted it.
  // Shared key words say nothing of where a line came from; a line nothing on record wrote marks nothing.
  const byLine = new Map<string, Mem[]>()
  for (const m of mems.values()) {
    const keys = new Set([lineKey(m.content), lineKey(memoryText(m.content, m.subject ? { name: m.subject } : undefined))])
    if (m.subject) {
      const about = lineKey(aboutText(m.content))
      keys.add(lineKey(about.replace(/^Su\b/, 'Tu').replace(/^Sus\b/, 'Tus')))
      keys.add(`\u0000${about}`)
    }
    for (const k of keys) push(byLine, k, m)
  }
  /**
   * What could have written a line for an agent: the memories with those words (whoever has them now: a marked one became
   * its learner's own after other agents had read it), the lessons of its notebook.
   */
  interface Source {
    mems: Mem[]
    notes: Spot[][]
  }
  const unsourced = new Set<string>()
  // The same lines come back in many prompts (the profile, a window of rules, the notebook): each is looked up once.
  const sourced = new Map<string, Source>()
  const sourceOf = (line: string, agent: string, part: 'memory' | 'notebook' | 'either'): Source => {
    const seen = `${agent}\n${part}\n${line}`
    return sourced.get(seen) ?? sourced.set(seen, lineSource(line, agent, part)).get(seen)!
  }
  const lineSource = (line: string, agent: string, part: 'memory' | 'notebook' | 'either'): Source => {
    const key = lineKey(line)
    const mems: Mem[] = []
    if (part !== 'notebook') {
      const about = key.indexOf(': ')
      for (const m of [...(byLine.get(key) ?? []), ...(about > 0 ? (byLine.get(`\u0000${key.slice(about + 2)}`) ?? []) : [])]) if (!mems.includes(m)) mems.push(m)
    }
    // A line of the notebook is the line as noted; a correction says it without its bullet (snapshot.ts corrections).
    const forms = part === 'notebook' ? [line.trim()] : part === 'either' ? [...new Set([line.trim(), `- ${key}`, `* ${key}`, key])] : []
    const notes = forms.map((l) => noted.get(`${agent}\n${l}`) ?? []).filter((c) => c.length)
    if (!mems.length && !notes.length) unsourced.add(key)
    return { mems, notes }
  }
  /** What a line carried at `t`: the least of what could have written it by then; undefined when nothing on record had. */
  const lineLevel = (s: Source, t: number): number | undefined => {
    let n: number | undefined
    for (const m of s.mems) if (wordsSince(m) <= t) n = Math.min(n ?? 2, memoryAt(m, t))
    for (const calls of s.notes) {
      const k = noteAt(calls, t)
      if (k !== undefined) n = Math.min(n ?? 2, k)
    }
    return n
  }
  const told = (sources: Source[], t: number) => {
    let n = 0
    for (const s of sources) n = Math.max(n, lineLevel(s, t) ?? 0)
    return n
  }
  const frozenTexts = new Map<string, { lines: { line: string; part: 'memory' | 'notebook' }[]; held?: Set<string>; byAgent: Map<string, Source[]> }>()
  const snapshots = db.all<{ id: string; at: string | null; ids: string | null; text: string | null; skills: string | null }>(
    `SELECT id, json_extract(memory_snapshot, '$.at') AS at, json_extract(memory_snapshot, '$.ids') AS ids, json_extract(memory_snapshot, '$.text') AS text, json_extract(memory_snapshot, '$.skills') AS skills
     FROM conversations WHERE memory_snapshot != '' AND json_valid(memory_snapshot)`,
  )
  /** A pinned memory or a rule as the memory section writes it (`- ${content}`), line by line, as frozenLines keeps them. */
  const pinnedLines = (m: Mem) => `- ${m.content}`.split('\n').map((l) => l.trim()).filter(Boolean)
  /**
   * The memories a frozen prompt's ids name that its frozen words do not hold: pinned or made a rule after it was frozen
   * (freezeMemory adds them to its ids at the turn whose correction tells them), or rewritten since. Each reached the
   * prompt when a correction told its words, not before: followed below, by the turns of that chat.
   */
  const toldLater: { chat: Chat; m: Mem; after: number }[] = []
  for (const s of snapshots) {
    const chat = chats.get(s.id)
    if (!chat || typeof s.text !== 'string') continue
    let text = frozenTexts.get(s.text)
    if (!text) frozenTexts.set(s.text, (text = { lines: frozenLines(s.text), byAgent: new Map() }))
    const when = time(s.at)
    const ids = parseJson<unknown[]>(s.ids, []).flatMap((x) => (typeof x === 'string' && mems.has(x) ? [mems.get(x)!] : []))
    const held = (text.held ??= new Set(text.lines.filter((l) => l.part === 'memory').map((l) => l.line)))
    // What its frozen words hold was there when it was frozen; a memory written after with words it already held brought
    // nothing new.
    const now: Mem[] = []
    for (const m of ids)
      if (!pinnedLines(m).every((l) => held.has(l))) toldLater.push({ chat, m, after: Math.max(when, m.created) })
      else if (m.created <= when) now.push(m)
    if (when < t0) continue
    const { lines } = text
    const sources = text.byAgent.get(chat.agent) ?? text.byAgent.set(chat.agent, lines.map((l) => sourceOf(l.line, chat.agent, l.part))).get(chat.agent)!
    // Its skills index: a skill listed with its description (one that carried more than the chat was named only).
    const index = (s.skills ?? '').match(/<habilidades>([\s\S]*?)<\/habilidades>/)?.[1] ?? ''
    const listed: string[] = []
    for (const line of index.split('\n')) {
      const x = line.match(SKILL_LINE)
      if (!x || x[2]!.trim() === `(${BANK_NOT_HERE})`) continue
      const id = skillNamed(chat.agent, x[1]!, when)
      if (id) listed.push(id)
      else unfollowed('skill', chat, when, '')
    }
    take(chat, when, 'frozen', () => Math.max(told(sources, when), ...now.map((m) => memoryAt(m, when)), ...listed.map((id) => skillAt(id, when))))
  }
  /** The turns of each chat whose correction told words (snapshot.ts corrections, as it writes them), with those words. */
  const toldAt = new Map<string, { t: number; words: Set<string> }[]>()

  // What reached a turn on its own, as its <contexto> keeps it, and what a tool read for it.
  const install = db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'install_id'")?.value
  const fenced = new Map(install ? notes.map((m) => [sha256(`${install}:${m.id}`).slice(0, 12), m] as const) : [])
  const postBySeq = new Map(posts.map((p) => [p.seq, p] as const))
  const collaborations = new Map(
    db.all<{ id: string; payload: string }>('SELECT id, payload FROM collaboration_requests').map((r) => [r.id, parseJson<{ evidence?: { id?: unknown }[] } | null>(r.payload, null)?.evidence?.flatMap((e) => (typeof e?.id === 'string' ? [e.id] : [])) ?? []] as const),
  )
  const lit = (s: string) => `'${s.replace(/'/g, "''")}'`
  const has = (column: string, words: string[]) => words.map((w) => `instr(${column}, ${lit(w)}) > 0`).join(' OR ')
  const CONTEXT = ['valla="', '"conversationId":"', 'Novedades en tus tableros', 'Cambió lo que sabes de tu persona', 'Nuevas (cárgalas con skill_view', 'Revisiones que tienes apuntadas', 'Lo tuyo fuera de este chat', '(encargo atk_', 'Preguntas tuyas aún abiertas', '"askId":"']
  const TOLD = ['valla="', '(encargo atk_']
  const READS = ['conversation_recall', 'board_read', 'memory_search', 'memory_about', 'agent_ask', 'agent_task_status', 'task_list', 'skills_list', 'skill_manage', ...COLLABORATION_TOOLS].map(lit).join(', ')
  /** The tasks whose words a conversation's record shows it took in (a fenced message of theirs, the end resultText tells). */
  const toldIn = new Set<string>()
  const seenHere = `role = 'user' AND (${has('context', CONTEXT)})`
  // A turn's own text holds what reached it too: a result resumed in the chat that asked, and in a task's thread what
  // Dispatch.start fences into its turn (the request, a subtask's result, the requester's answer: Runtime.keep). Her own
  // words are hers, whatever they quote (shared/her-words.ts).
  const readHere = `(role = 'tool' AND (tool_name IN (${READS}) OR ${has('content', TOLD)})) OR (role = 'user' AND (${has('content', TOLD)}))`
  for (const r of db.all<{ id: string; conversation_id: string; created_at: string; role: string; hidden: number; source: string; tool_name: string | null; context: string | null; content: string | null }>(
    `SELECT id, conversation_id, created_at, role, hidden, source, tool_name, CASE WHEN ${seenHere} THEN context END AS context, CASE WHEN ${readHere} THEN content END AS content FROM messages WHERE (${seenHere}) OR ${readHere}`,
  )) {
    const chat = chats.get(r.conversation_id)
    const t = time(r.created_at)
    if (!chat || t < t0) continue
    if (r.content !== null && r.role === 'user' && herWord({ role: 'user', hidden: !!r.hidden, source: r.source })) r.content = null
    const tool = r.tool_name ?? ''
    const text = `${r.context ?? ''}\n${r.content ?? ''}`
    // A note or a result between agents, by the fence that names its message. One handed over without its words (it
    // carried more than its reader may receive) brought nothing in; one whose message is not on record cannot be told.
    for (const x of text.matchAll(/<mensaje_de_agente de="[^"]*"[^>]*? valla="([^"]+)">\n([\s\S]*?)\n<\/mensaje_de_agente valla="\1">/g)) {
      if (x[2]!.trim() === `(${BANK_NOT_YOURS})`) continue
      const m = fenced.get(x[1]!)
      if (m) {
        take(chat, t, m.task_id ? 'task' : 'note', () => noteLevel(m))
        if (m.task_id) toldIn.add(`${chat.id}\n${m.task_id}`)
      } else if (!['agent_ask', 'board_read', 'agent_artifact_read'].includes(tool)) unfollowed('fence', chat, t, r.id)
    }
    // The end of a task told in a chat (resultText): its result, or a failure in the worker's own words.
    for (const x of text.matchAll(/(?:terminó|no pudo terminar|no aceptó) «[^»\n]*» \(encargo (atk_[a-z0-9]+)/g)) {
      const task = byTask.get(x[1]!)
      if (!task) continue
      take(chat, t, 'task', () => outcomeLevel(task, t))
      toldIn.add(`${chat.id}\n${task.id}`)
    }
    const chatsIn = r.context ? [...r.context.matchAll(/"conversationId":"(cnv_[a-z0-9]+)"/g)] : tool === 'conversation_recall' && r.content ? [...r.content.matchAll(/"conversationId":"(cnv_[a-z0-9]+)"/g)] : []
    for (const id of new Set(chatsIn.map((x) => x[1]!))) if (id !== chat.id) take(chat, t, 'chat', () => carried(where(id), t))
    if (r.context) {
      // A board line names no post (its board's title and its author's name are what they were then): not followed.
      if (blockLines(r.context, 'Novedades en tus tableros').length) unfollowed('board', chat, t, r.id)
      const corrections = toldLines(r.context)
      if (corrections.length) {
        const sources = corrections.map((line) => sourceOf(line, chat.agent, 'either'))
        take(chat, t, 'frozen', () => told(sources, t))
        push(toldAt, chat.id, { t, words: new Set(corrections.map((l) => l.trim())) })
      }
      // A skill told with its description in a turn, by the name it had then.
      for (const line of blockLines(r.context, 'Nuevas (cárgalas con skill_view', '    ')) {
        const x = `- ${line}`.match(SKILL_LINE)
        if (!x || x[2]!.trim() === `(${BANK_NOT_HERE})`) continue
        const id = skillNamed(chat.agent, x[1]!, t)
        if (id) take(chat, t, 'skill', () => skillAt(id, t))
        else unfollowed('skill', chat, t, r.id)
      }
      // Its checks and routines (vigia.ts turnNotes, ownWork), by their ids (a routine's title); one told without its words
      // brought nothing, one told with its result and no id cannot be followed.
      for (const line of [...blockLines(r.context, 'Revisiones que tienes apuntadas'), ...blockLines(r.context, 'Lo tuyo fuera de este chat')]) {
        if (line.includes(`(${BANK_NOT_HERE})`)) continue
        const id = line.match(/\((chk_[a-z0-9]+|tsk_[a-z0-9]+)\)/)?.[1]
        const check = id?.startsWith('chk_') ? checkAt(id) : undefined
        if (check) take(chat, t, 'check', check)
        else if (id?.startsWith('chk_')) unfollowed('check', chat, t, r.id)
        else if (id) routineRead(chat, t, r.id, id, false)
        else if (line.includes(' → ')) unfollowed('own_work', chat, t, r.id)
      }
      // Its questions to her still open (attention.ts openAsksNote) and her decisions on them (memory/decisions.ts), by
      // their ids: the question is the agent's words, written where it asked.
      const questions = [...blockLines(r.context, 'Preguntas tuyas aún abiertas').flatMap((l) => l.match(/^\((ask_[a-z0-9]+)\) «/)?.[1] ?? []), ...[...r.context.matchAll(/"askId":"(ask_[a-z0-9]+)"/g)].map((x) => x[1]!)]
      for (const id of new Set(questions)) {
        const level = askAt(id)
        if (level) take(chat, t, 'question', level)
        else unfollowed('question', chat, t, r.id)
      }
    }
    if (!r.content) continue
    if (tool === 'board_read')
      for (const x of r.content.matchAll(/^#(\d+) /gm)) {
        const p = postBySeq.get(Number(x[1]))
        if (p) take(chat, t, 'post', () => postLevel(p))
      }
    // Its routines by their ids: a title (one told without its words brought nothing) and, when told, a last result.
    else if (tool === 'task_list')
      for (const x of r.content.matchAll(/^\[(tsk_[a-z0-9]+)\] [●○] ([^\n]*)$/gm)) {
        if (!x[2]!.startsWith(`(${BANK_NOT_YOURS})`)) routineRead(chat, t, r.id, x[1]!, RESULT_TOLD.test(x[2]!))
      }
    // Its skills by the names they had then: a description told (one that carried more than the chat was named only),
    // or what another one is for (skill_manage: «se parece a «…» (Cuándo: …)»).
    else if (tool === 'skills_list' || tool === 'skill_manage') {
      const listed = tool === 'skills_list' ? [...r.content.matchAll(/^- ([^:\s]+): ([^\n]*)$/gm)].map((x) => [x[1]!, x[2]!] as const) : [...r.content.matchAll(/«([^»\s]+)» \(Cuándo: /g)].map((x) => [x[1]!, ''] as const)
      for (const [name, said] of listed) {
        if (said.startsWith(`(${BANK_NOT_HERE})`)) continue
        const live = / \[archivada[^\]\n]*\]$/.test(said) ? undefined : skillNamed(chat.agent, name, t)
        const ids = live ? [live] : / \[archivada[^\]\n]*\]$/.test(said) ? archivedNamed(chat.agent, name, t) : []
        if (ids.length) take(chat, t, 'skill', () => Math.max(...ids.map((id) => skillAt(id, t))))
        else unfollowed('skill', chat, t, r.id)
      }
    }
    else if (tool === 'memory_search') {
      const ids = [...r.content.matchAll(/\[(mem_[a-z0-9]+)\]/g)].map((x) => x[1]!)
      if (ids.length) read(r.conversation_id, r.created_at, r.id, ids)
      // Episodes are listed by their date and title, another agent's memories by their words: no ids.
      else if (/^\[[^\]\n]+\] /.test(r.content)) unfollowed('episodes', chat, t, r.id)
      else if (/ comparte contigo[^\n]*:\n- \(/.test(r.content)) unfollowed('shared', chat, t, r.id)
    } else if (tool === 'memory_about' && !r.content.startsWith('No sé nada de')) unfollowed('memory_about', chat, t, r.id)
    else if (tool === 'agent_ask' && r.content.includes('valla="')) unfollowed('ask', chat, t, r.id)
    else if (tool === 'agent_task_status') {
      const content = r.content
      take(chat, t, 'status', () => statusLevel(content, t))
    } else if (COLLABORATION_TOOLS.includes(tool) && !r.content.includes('"result":null'))
      for (const id of new Set([...r.content.matchAll(/"(?:id|requestId)":"(col_[a-z0-9]+)"/g)].map((x) => x[1]!))) {
        const evidence = collaborations.get(id) ?? []
        take(chat, t, 'collaboration', () => Math.max(0, ...evidence.map((m) => memoryAt(mems.get(m), t))))
      }
  }
  // A result delivered to the chat that asked (on_done resume) that its record does not hold in words (an older install's
  // format): it reached that chat when it was delivered. One never delivered, or delivered elsewhere, reached it not.
  for (const task of tasks)
    if (task.on_done === 'resume' && !task.parent && task.origin && task.delivered_at && ['completed', 'failed', 'rejected'].includes(task.state) && !toldIn.has(`${task.origin}\n${task.id}`)) {
      const t = Math.max(time(task.delivered_at), time(task.finished_at))
      take(chats.get(task.origin), t, 'task', () => outcomeLevel(task, t))
    }
  // A memory a frozen prompt took in after it was frozen reached it at the first turn since whose correction told its
  // words; told on no turn on record, it marks nothing and is listed.
  for (const { chat, m, after } of toldLater) {
    // A correction tells a line without its bullet (snapshot.ts corrections: «Ahora: …», «→ ahora: …»).
    const words = pinnedLines(m)[0]?.replace(/^[-*]\s+/, '').trim()
    let at: number | undefined
    for (const turn of toldAt.get(chat.id) ?? []) if (words && turn.t >= after && turn.words.has(words) && (at === undefined || turn.t < at)) at = turn.t
    if (at === undefined) unfollowed('snapshot', chat, after, '')
    else {
      const t = at
      take(chat, t, 'frozen', () => memoryAt(m, t))
    }
  }
  /**
   * What agent_task_status showed (tools/agents.ts): the titles of the tasks it names by their ids (what was asked), and
   * the last messages of the one it was asked about, those whose words it shows.
   */
  function statusLevel(content: string, t: number): number {
    let n = 0
    let task: Task | undefined
    for (const line of content.split('\n')) {
      const head = line.match(/^(«|\(lleva).*? \((atk_[a-z0-9]+)\): /)
      const named = head ? head : (line.match(/^- (atk_[a-z0-9]+) → .*: («)/) ?? line.match(/^\[(atk_[a-z0-9]+)\] («)/))
      if (head) task = byTask.get(head[2]!)
      const id = head ? head[2] : named?.[1]
      const shown = head ? head[1] === '«' : !!named
      const x = id ? byTask.get(id) : undefined
      if (x && shown) n = Math.max(n, asked(x))
      const said = task && !head ? line.match(/^- .+? \(([a-z-]+)\): (.+)$/) : undefined
      if (!task || !said) continue
      const words = said[2]!.replace(/…$/, '')
      for (const m of (byNoteTask.get(task.id) ?? []).filter((m) => time(m.created_at) <= t).slice(-3))
        if (m.type === said[1] && m.body.replace(/\s+/g, ' ').trim().startsWith(words)) n = Math.max(n, noteLevel(m))
    }
    return n
  }

  // ── The replay, in the order things happened: what a conversation takes in at a moment depends only on what came before ──
  intakes.sort((a, b) => a.t - b.t)
  for (const e of intakes) {
    const n = e.level()
    for (let k = 1; k <= n; k++) if (e.t < e.chat.rise[k]!) (e.chat.rise[k] = e.t), (e.chat.why[k] = e.why)
  }
  unknown.line = unsourced.size

  // ── What changes ──
  const writes: Partial<Record<ProvenanceKind, [string, number][]>> = {}
  const byKind: Partial<Record<ProvenanceKind, ProvenanceChange[]>> = {}
  const change = (kind: ProvenanceKind, id: string, before: number, after: number, owner?: ProvenanceOwner) => {
    if (after <= before) return
    marked[kind]++
    ;(writes[kind] ??= []).push([id, after])
    ;(byKind[kind] ??= []).push(owner ? [kind, id, before, after, owner] : [kind, id, before, after])
  }
  const unexplainedAt: string[] = []
  for (const c of chats.values()) {
    change('conversation', c.id, c.stored, final(c))
    const n = replayed(c)
    if (n > c.stored) raised[c.why[n]!]++
    else if (c.stored > n) result.unexplained++, unexplainedAt.push(c.id)
  }
  const untoldAt: [ProvenanceUntold, string][] = []
  /** Written after the first read where the record cannot tell what it carried: left as it is, and listed. */
  const cannotTell = (kind: ProvenanceUntold, id: string) => {
    untold[kind]++
    untoldAt.push([kind, id])
  }
  const newly: Mem[] = []
  for (const m of mems.values()) {
    if (!m.hers && (m.lost || (!m.rewrites.length && !m.chat && m.created >= t0))) cannotTell('memory', m.id)
    const n = memoryAt(m, Infinity)
    if (n <= m.stored) continue
    newly.push(m)
    change(m.rule ? 'rule' : 'memory', m.id, m.stored, n, m.learnedBy && m.agentId !== m.learnedBy ? { agentId: m.agentId, audience: m.audience, visibility: m.visibility, shareWith: m.shareWith } : undefined)
  }
  for (const s of db.all<{ id: string; conversation_id: string | null; bank: number; created_at: string }>('SELECT id, conversation_id, bank, created_at FROM standing_instructions')) {
    if (!where(s.conversation_id) && time(s.created_at) >= t0) cannotTell('instruction', s.id)
    change('instruction', s.id, bankLevel(s.bank), carried(where(s.conversation_id), time(s.created_at)))
  }
  const notebooks: [string, string][] = []
  for (const a of db.all<{ id: string; notes: string; notes_bank: string | null }>("SELECT id, notes, notes_bank FROM agents WHERE notes != ''")) {
    const saved = parseJson<Record<string, unknown>>(a.notes_bank ?? '{}', {})
    // What each line carries now (a note of several lines kept whole marks each of them: linesMarked).
    const now = linesMarked(a.notes, saved)
    const marks: Record<string, BankLevel> = {}
    for (const line of new Set(a.notes.split('\n').map((l) => l.trim()).filter(Boolean))) {
      const key = noteKey(line)
      const before = now.get(line) ?? 0
      // Noted again word for word where less was read, those words were written there too: the least of them.
      const calls = noted.get(`${a.id}\n${line}`)
      const after = Math.max(before, noteAt(calls, Infinity) ?? 0)
      // A line no agent_note on record noted (the reflection writes lessons too), or one a call may have noted, cannot be
      // told for sure: listed.
      if (!calls || calls.some((c) => c.unsure)) cannotTell('notebook', `${a.id}:${key}`)
      if (after > before) (marks[key] = after as BankLevel), change('notebook', `${a.id}:${key}`, before, after)
    }
    if (Object.keys(marks).length) notebooks.push([a.id, JSON.stringify({ ...saved, ...marks })])
  }
  for (const s of skills) {
    // One whose words no change on record wrote from a conversation (the review and the curator write from none).
    if (time(s.created_at) >= t0 && !(sources.get(s.id) ?? []).some((id) => skillWrites.has(id))) cannotTell('skill', s.id)
    change('skill', s.id, bankLevel(s.bank), skillAt(s.id, Infinity))
  }
  for (const c of checks) change('check', c.id, bankLevel(c.bank), checkAt(c.id)!())
  // A routine carries what it was set up with, and what the conversation it runs in carries (its result, its next runs).
  for (const r of routines) {
    const c = where(r.conversation_id)
    change('routine', r.id, bankLevel(r.bank), Math.max(routineWords(r.id)?.() ?? 0, c ? final(c) : 0))
  }
  for (const task of tasks) {
    const thread = where(task.thread)
    // Still open, its result will carry what its worker's thread carries by then: at least what it carries now. Ended,
    // what it told whoever asked (its result, or a failure in the worker's own words); canceled, nothing.
    const end = ['submitted', 'working', 'input-required'].includes(task.state) ? (thread ? final(thread) : 0) : outcomeLevel(task, Infinity)
    change('task', task.id, bankLevel(task.bank), Math.max(asked(task), end))
  }
  for (const m of notes) if (m.from_agent_id && !m.incognito) change('message', m.id, bankLevel(m.bank), noteLevel(m))
  for (const a of artifacts) if (a.task_id) change('artifact', a.id, bankLevel(a.bank), artifactLevel(a))
  for (const p of posts) if (postedIn.has(p.id)) change('post', p.id, bankLevel(p.bank), postLevel(p))
  result.changes = bounded(byKind)
  result.more = PROVENANCE_KINDS.reduce((n, k) => n + marked[k], 0) - result.changes.length
  result.unknownAt = spread(unknownAt, UNKNOWN_MAX)
  result.unexplainedAt = spread(unexplainedAt, UNKNOWN_MAX)
  result.untoldAt = spread(untoldAt, UNKNOWN_MAX)

  // ── What every agent reads: the profile without the lines that say a memory for all her agents marked now (as
  // MemoryService.leaveShared takes them out at runtime: rebuilt from what is still shared at the next consolidation) ──
  const profileNow = db.get<{ content: string; version: number }>('SELECT content, version FROM profile WHERE id = 1')
  const profileText = profileNow?.version && profileNow.content.trim() ? profileNow.content : ''
  const leaving = newly.filter((m) => m.shared)
  const left = profileText && leaving.length ? profileWithout(profileText, leaving) : { content: profileText, removed: 0 }
  result.profile = left.removed
  const any = PROVENANCE_KINDS.some((k) => marked[k])
  if (any) result.frozen = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM conversations WHERE memory_snapshot != ''")!.n
  const apply = () => {
    if (!any) return
    // First what every agent reads: a frozen prompt holding what is marked now would otherwise be read once more.
    db.run("UPDATE conversations SET memory_snapshot = '', snapshot_at = NULL WHERE memory_snapshot != ''")
    const set = (table: string, rows: [string, number][] | undefined, also = '') => {
      if (rows?.length) db.run(`UPDATE ${table} SET bank = j.value ->> 1${also} FROM json_each(?) AS j WHERE ${table}.id = j.value ->> 0 AND ${table}.bank < j.value ->> 1`, JSON.stringify(rows))
    }
    set('conversations', writes.conversation)
    // A memory marked now leaves the remote embedder's vectors, and one an agent learned stays that agent's own (as
    // one learned where her bank data was read does: memory.ts rememberNow).
    const learner = 'learned_by IS NOT NULL AND agent_id IS NOT learned_by'
    const memories = [...(writes.memory ?? []), ...(writes.rule ?? [])]
    for (const n of [1, 2]) {
      const ids = memories.flatMap(([id, after]) => (after === n ? [id] : []))
      if (ids.length)
        db.run(
          `UPDATE memories SET bank = ?, embedding = NULL, embedding_model = NULL, agent_id = CASE WHEN ${learner} THEN learned_by ELSE agent_id END, audience = CASE WHEN ${learner} THEN NULL ELSE audience END,
            visibility = CASE WHEN ${learner} THEN 'private' ELSE visibility END, share_with = CASE WHEN ${learner} THEN '[]' ELSE share_with END
           WHERE id IN (SELECT value FROM json_each(?)) AND bank < ?`,
          n,
          JSON.stringify(ids),
          n,
        )
    }
    set('standing_instructions', writes.instruction)
    for (const [agentId, marks] of notebooks) db.run('UPDATE agents SET notes_bank = ? WHERE id = ?', marks, agentId)
    set('skills', writes.skill)
    set('checks', writes.check)
    set('tasks', writes.routine)
    set('agent_tasks', writes.task)
    set('agent_messages', writes.message)
    set('agent_artifacts', writes.artifact)
    set('board_posts', writes.post)
    writeProfile(db, { ...(left.removed ? { content: left.content } : {}), shared: leaving.length > 0 })
  }
  return { result, apply }
}

/**
 * The record, at most RECORD_MAX changes: every rule, standing instruction, notebook line and skill (few, and each one
 * hers to look at again), and of the rest (memories, conversations, the work between agents…) each kind its share of
 * what is left, evenly spread, a kind that needs less leaving the rest to the others. All of them are counted
 * (`marked`).
 */
function bounded(byKind: Partial<Record<ProvenanceKind, ProvenanceChange[]>>): ProvenanceChange[] {
  const kept = new Map<ProvenanceKind, ProvenanceChange[]>()
  let room = RECORD_MAX
  for (const k of WHOLE) if (byKind[k]?.length) kept.set(k, byKind[k]!), (room -= byKind[k]!.length)
  const rest = PROVENANCE_KINDS.filter((k) => !WHOLE.includes(k) && byKind[k]?.length).sort((a, b) => byKind[a]!.length - byKind[b]!.length)
  rest.forEach((k, i) => {
    const list = spread(byKind[k]!, Math.floor(room / (rest.length - i)))
    kept.set(k, list)
    room -= list.length
  })
  return PROVENANCE_KINDS.flatMap((k) => kept.get(k) ?? [])
}

/**
 * The profile without the lines that say these memories, in one pass (profileWithout); `shared`: one of them was for all
 * her agents, so the profile is rebuilt without it at the next consolidation (memory.profileDirty).
 */
function profileLeaving(db: Db, ids: string[]): { content?: string; removed: number; shared: boolean } {
  if (!ids.length) return { removed: 0, shared: false }
  const shared = !!db.get('SELECT 1 FROM memories WHERE id IN (SELECT value FROM json_each(?)) AND agent_id IS NULL AND audience IS NULL LIMIT 1', JSON.stringify(ids))
  const profile = db.get<{ content: string; version: number }>('SELECT content, version FROM profile WHERE id = 1')
  if (!profile?.version || !profile.content.trim()) return { removed: 0, shared }
  const rows = db.all<{ id: string; content: string; subject: string | null }>('SELECT m.id, m.content, e.name AS subject FROM memories m LEFT JOIN entities e ON e.id = m.subject_id WHERE m.id IN (SELECT value FROM json_each(?))', JSON.stringify(ids))
  const left = profileWithout(profile.content, rows)
  return { ...(left.removed ? { content: left.content } : {}), removed: left.removed, shared }
}

/** Writes what profileLeaving found: the profile without those lines, rebuilt at the next consolidation. */
function writeProfile(db: Db, left: { content?: string; shared: boolean }) {
  if (left.content !== undefined) db.run('UPDATE profile SET content = ?, version = version + 1, updated_at = ? WHERE id = 1', left.content, new Date().toISOString())
  if (left.content !== undefined || left.shared) db.setSetting('memory.profileDirty', true)
}

/**
 * What was planned, asked or worked on in a conversation carries what that conversation carries: a check as where it
 * was planned, a routine as where it runs (its result and its next runs), a task between agents as where it was asked
 * and where it was worked on, and its messages and artifacts as it.
 */
function markWrittenThere(db: Db) {
  db.run('UPDATE checks SET bank = MAX(bank, COALESCE((SELECT bank FROM conversations WHERE id = checks.conversation_id), 0))')
  db.run('UPDATE tasks SET bank = MAX(bank, COALESCE((SELECT bank FROM conversations WHERE id = tasks.conversation_id), 0))')
  db.run(`UPDATE agent_tasks SET bank = MAX(bank,
    COALESCE((SELECT bank FROM conversations WHERE id = agent_tasks.origin_conversation_id), 0),
    COALESCE((SELECT c.bank FROM agent_threads h JOIN conversations c ON c.id = h.conversation_id WHERE h.id = agent_tasks.thread_id), 0))`)
  db.run('UPDATE agent_messages SET bank = MAX(bank, COALESCE((SELECT bank FROM agent_tasks WHERE id = agent_messages.task_id), 0)) WHERE task_id IS NOT NULL')
  db.run('UPDATE agent_artifacts SET bank = MAX(bank, COALESCE((SELECT bank FROM agent_tasks WHERE id = agent_artifacts.task_id), 0)) WHERE task_id IS NOT NULL')
}

/**
 * Memories carry at least these marks; a newly marked one stays its learner's own and leaves the remote embedder's
 * vectors. Returns the ones newly marked.
 */
function markMemoriesAt(db: Db, marks: Map<string, BankLevel>): { id: string; content: string; wasShared: boolean }[] {
  const newly: { id: string; content: string; wasShared: boolean }[] = []
  for (const [id, n] of marks) {
    if (!n) continue
    const row = db.get<{ bank: number; agent_id: string | null; audience: string | null; learned_by: string | null; content: string }>('SELECT bank, agent_id, audience, learned_by, content FROM memories WHERE id = ?', id)
    if (!row || row.bank >= n) continue
    db.run('UPDATE memories SET bank = ?, embedding = NULL, embedding_model = NULL WHERE id = ? AND bank < ?', n, id, n)
    if (row.learned_by && row.agent_id !== row.learned_by) db.run("UPDATE memories SET agent_id = ?, audience = NULL, visibility = 'private', share_with = '[]' WHERE id = ?", row.learned_by, id)
    newly.push({ id, content: row.content, wasShared: row.agent_id === null && row.audience === null })
  }
  return newly
}

/**
 * What every agent reads is rebuilt without what is newly marked: every frozen prompt (cleared first, so nothing is put
 * to each of them), and the profile, in one pass (profileLeaving).
 */
function leaveWhatEveryoneReads(db: Db, newlyMarked: { id: string }[], frozen: boolean) {
  if (frozen) db.run("UPDATE conversations SET memory_snapshot = '', snapshot_at = NULL WHERE memory_snapshot != ''")
  if (!newlyMarked.length) return
  writeProfile(db, profileLeaving(db, newlyMarked.map((m) => m.id)))
  db.setSetting('memory.profileDirty', true)
}
