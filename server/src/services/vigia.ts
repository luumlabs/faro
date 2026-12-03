import type { App } from '../app.ts'
import type { Db } from '../db.ts'
import type { QueueItem } from '../agents/runtime.ts'
import { bus } from '../bus.ts'
import { lockScreenText, nextRun, type DigestItem, type Notification, type Task } from './basics.ts'
import { createAsk, digestedToday, endCapture, expireAsks, listAsks, noteReply, openAsksNote, ownWhy, pendingDigest, redeliverHeld, sendDigest, startCapture, toldToday } from './attention.ts'
import { askedLately, noteAsked, pauseUnwatchedRoutines, proposableFor, recordProposal, ROUTINE_PROMPT, routineFacts, type RoutineCandidate } from './automations.ts'
import { proactivityMode } from './proactivity.ts'
import { dayOf, isQuiet, isWake, lastAt, lastPresence, lastWakeDay, markWoke, netDue, recordPresence, rhythm, SYSTEM_DEVICE, vigiaConfig, wakeDay } from './rhythm.ts'
import { watchMacActivity } from './activity-signal.ts'
import { PASS_REFUSAL } from '../gate/background.ts'
import { Briefs } from './today.ts'
import { containedIn, normalize, terms } from '../memory/memory.ts'
import { id, localNow, log, now, parseJson, UserError } from '../util.ts'
import { language, languageLine, say } from '../i18n/index.ts'
import { noteBackgroundPass } from './health.ts'
import { ADDRESS, addressOf, hostFromOutside, urlOrigin } from '../tools/provenance.ts'
import type { ToolContext } from '../tools/types.ts'
import { BANK_NOT_HERE, bankCarried, carryBank } from './bank-context.ts'

/*
 * Faro plans itself (docs/proactividad-v2.md §2, §6):
 *
 *  - Checks: an agent writes down when to look at something again and why (plan_check, 15 min – 7 days, at most
 *    20 pending each). When one is due, the agent gets what to look at and the reason, and decides whether to plan
 *    the next one. The person sees them in Ajustes («Lo que tengo pensado mirar») and may remove them; they are
 *    never notices.
 *  - The vigía: while she is awake, every ~3 h, a light pass of the main agent over its sources. Never in her quiet
 *    hours (a check the agent planned may still run then).
 *  - Both run in a background conversation of their own (kind 'task'), with a hidden input. A pass that answers
 *    «NADA» and did nothing (no notice, question, check, approval or action) is erased when it ends: no message,
 *    no episode, no activity. A pass that did something stays, so the next one knows what was already said.
 *  - Waking up: the first heartbeat after her quiet hours (or her usual time + 30 min, as a net) delivers what waited
 *    all night in one free notice; with the morning brief in «al despertar» mode, the brief runs then and its own
 *    notice becomes that one.
 *  - A background pass only looks (docs/profundidad/02-proactividad.md A5): it reads, tells or asks; deleting,
 *    sending, paying, organizing her things or creating anything in her apps is refused in code (gate/background.ts)
 *    unless a rule of hers allows it, and becomes a question she answers in her chat. Passes are short and cheap:
 *    low reasoning, a dozen steps, a token ceiling (agents/runtime.ts), cheap sources first, and checks due around
 *    a vigía pass are folded into it. Each pass leaves one row without content in background_runs (Ajustes:
 *    «Miré 5 veces hoy, te escribí 1»).
 *  - Everything respects «Pausar Faro» and the proactivity mode (off: none of this; observe and auto: look, tell,
 *    ask — what to do about it is hers to decide, in her chat).
 */

export const CHECK_MIN_MS = 15 * 60_000
export const CHECK_MAX_MS = 7 * 86_400_000
export const MAX_PENDING_CHECKS = 20
/** A check this late (paused, Faro closed, the Mac asleep) runs once, told that it is late… */
const LATE_CHECK_MS = 6 * 3_600_000
/** …unless it is this late, or bound to its hour: then it is skipped, visibly (Ajustes shows why). */
const STALE_CHECK_MS = 48 * 3_600_000
/** Checks of the main agent due this close to a vigía pass are folded into it (one look, not two). */
export const FOLD_MS = 30 * 60_000
/** A follow-up at the same moment (± this) about the same thing as another is a duplicate. */
const CLASH_MS = 15 * 60_000
/** A check cut while running (a hung runtime, a provider that never answered) is freed after this lease. */
export const CHECK_LEASE_MS = 15 * 60_000
/** A check run this many times without telling or asking anything is offered for cancel (never cancelled alone). */
export const UNPRODUCTIVE_RUNS = 5
/** How long the morning brief may take at waking up before the digest goes out without it. */
const BRIEF_WAIT_MS = 4 * 60_000
const NOTHING = /^\s*[«"“]?\s*(nada|nada nuevo|sin novedad(es)?)\s*[»"”]?\s*[.!]?\s*$/i

const clip = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')

// ── Checks ────────────────────────────────────────────────────────────────────────────────────────────────

export type CheckStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed'
/** `stuck`: running past its lease (the pass never started or never finished, services/vigia.ts sweepCheckLeases). */
export type CheckState = CheckStatus | 'stuck'

/** What a check follows (docs/proactividad-v3.md §1): the source and the revision it already saw. */
export const CHECK_SOURCE_KINDS = ['calendar', 'mail', 'connector'] as const
export type CheckSourceKind = (typeof CHECK_SOURCE_KINDS)[number]
export interface CheckSource {
  kind: CheckSourceKind
  id: string
  /** The revision observed when the check was planned or last started: it runs again only on a different one. */
  revision?: string | number
}

export interface Check {
  id: string
  agentId: string
  agentName: string
  dueAt: string
  reason: string
  what: string
  private: boolean
  /** Only worth it at its hour: when missed, it is skipped instead of run late. */
  strict: boolean
  status: CheckStatus
  /** Derived: running past its lease is shown as stuck. */
  state: CheckState
  /** Why it was skipped or failed (shown in Ajustes), or what the pass ended with. */
  result: string | null
  createdAt: string
  ranAt: string | null
  /** The source it follows, if any. */
  source: CheckSource | null
  /** What would end it, in the agent's words. */
  doneWhen: string | null
  /** How many times this row started; one retried after a lease, then failed. */
  attempts: number
  /** Looks along its chain: the passes that ended on this row and on the rows it was planned again from (carryChain). */
  looks: number
  lastAttemptAt: string | null
  /** Of those runs, how many told or asked her something (none after UNPRODUCTIVE_RUNS = improductive). */
  notified: number
  asked: number
  /** Ran UNPRODUCTIVE_RUNS times without telling or asking anything: the next pass suggests cancelling it. */
  improductive: boolean
}

interface CheckRow {
  id: string
  agent_id: string
  conversation_id: string | null
  due_at: string
  reason: string
  what: string
  private: number
  tainted: number
  strict: number
  status: CheckStatus
  result: string | null
  ran_at: string | null
  created_at: string
  source: string | null
  done_when: string | null
  attempts: number
  looks?: number
  last_attempt_at: string | null
  retry_at?: string | null
  notified: number
  asked: number
  /** Her bank data it carries: what the conversation it was planned in carried, and what its look read. */
  bank?: number
}

const upsertNumber = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : undefined)

/** JSON {kind,id,revision?} from a check row, without trusting its shape. */
export function parseCheckSource(raw: unknown): CheckSource | null {
  if (typeof raw !== 'string' || !raw) return null
  try {
    const v = JSON.parse(raw) as { kind?: unknown; id?: unknown; revision?: unknown }
    if (!v || typeof v !== 'object') return null
    if (!CHECK_SOURCE_KINDS.includes(v.kind as CheckSourceKind)) return null
    if (typeof v.id !== 'string' || !v.id) return null
    const revision = upsertNumber(v.revision)
    return { kind: v.kind as CheckSourceKind, id: v.id, ...(revision !== undefined ? { revision } : {}) }
  } catch {
    return null
  }
}

/** Does this source answer to `kind` and `id`? (A connector's id may be its server id.) */
function sameSource(source: CheckSource, kind: CheckSourceKind, id: string): boolean {
  return source.kind === kind && source.id === id
}

const sameRevision = (a: CheckSource['revision'], b: CheckSource['revision']) => {
  if (a === undefined || b === undefined) return a === b
  return String(a) === String(b)
}

/** A running check past its lease is shown as stuck; the sweep decides whether it is retried or failed. */
function isStuck(r: CheckRow, at: Date): boolean {
  return r.status === 'running' && at.getTime() - Date.parse(r.last_attempt_at ?? r.created_at) > CHECK_LEASE_MS
}

function toCheck(r: CheckRow, names: Map<string, string>, at = new Date()): Check {
  return {
    id: r.id,
    agentId: r.agent_id,
    agentName: names.get(r.agent_id) ?? '',
    dueAt: r.due_at,
    reason: r.reason,
    what: r.what,
    private: !!r.private,
    strict: !!r.strict,
    status: r.status,
    state: isStuck(r, at) ? 'stuck' : r.status,
    result: r.result,
    createdAt: r.created_at,
    ranAt: r.ran_at,
    source: parseCheckSource(r.source),
    doneWhen: r.done_when || null,
    attempts: Number(r.attempts ?? 0),
    looks: Number(r.looks ?? 0),
    lastAttemptAt: r.last_attempt_at,
    notified: Number(r.notified ?? 0),
    asked: Number(r.asked ?? 0),
    improductive: Number(r.notified ?? 0) + Number(r.asked ?? 0) === 0 && Number(r.looks ?? 0) >= UNPRODUCTIVE_RUNS,
  }
}

const agentNames = (app: Pick<App, 'agents'>) => new Map(app.agents.list().map((a) => [a.id, a.name]))

export function listChecks(app: Pick<App, 'db' | 'agents'>, opts: { all?: boolean; agentId?: string } = {}, at = new Date()): Check[] {
  const names = agentNames(app)
  const mine = opts.agentId ? ' AND agent_id = ?' : ''
  const args = opts.agentId ? [opts.agentId] : []
  const pending = app.db.all<CheckRow>(`SELECT * FROM checks WHERE status IN ('pending', 'running')${mine} ORDER BY due_at`, ...args)
  const done = opts.all ? app.db.all<CheckRow>(`SELECT * FROM checks WHERE status NOT IN ('pending', 'running')${mine} ORDER BY COALESCE(ran_at, due_at) DESC LIMIT 20`, ...args) : []
  return [...pending, ...done].map((r) => toCheck(r, names, at))
}

/**
 * She removes a check (Ajustes), or its agent left. Removing it really stops it: a pass already looking at it is
 * stopped too (one that is only waiting its turn leaves the queue), so it neither tells her nor plans it again.
 */
export function deleteCheck(app: Pick<App, 'db'> & Partial<Pick<App, 'runtime'>>, checkId: string) {
  const r = app.db.get<CheckRow>('SELECT * FROM checks WHERE id = ?', checkId)
  if (!r) throw new UserError('No encontré esa revisión', 404)
  app.db.run('DELETE FROM checks WHERE id = ?', checkId)
  app.runtime?.dropScheduled(checkId)
  bus.publish({ type: 'check.updated', agentId: r.agent_id })
}

/** The agent takes back a check of its own (plan_check { cancelar }). */
export function cancelCheck(app: Pick<App, 'db'>, agentId: string, checkId: unknown): CheckRow {
  const r = typeof checkId === 'string' ? app.db.get<CheckRow>('SELECT * FROM checks WHERE id = ?', checkId.trim()) : undefined
  if (!r || r.agent_id !== agentId) throw new UserError('No encontré esa revisión entre las tuyas')
  if (r.status !== 'pending') throw new UserError('Esa revisión ya no está pendiente')
  app.db.run('DELETE FROM checks WHERE id = ?', r.id)
  bus.publish({ type: 'check.updated', agentId })
  return r
}

/** Same thing: most key words of one (at least two) are in the other. */
const sameThing = (a: string, b: string) => {
  const x = terms(a)
  const y = terms(b)
  return x.length >= 2 && y.length >= 2 && Math.max(containedIn(x, y), containedIn(y, x)) >= 0.5
}

/**
 * Another follow-up of this agent at the same moment (± 15 min) about the same thing: a pending check, or a one-off
 * task (a reminder she asked for). One follow-up per thing and moment: never a check, a task and a Reminders alarm
 * for the same 9:00 (docs/profundidad A M6).
 */
export function followUpClash(app: Pick<App, 'db' | 'tasks'>, input: { agentId: string; at: Date; text: string; skipCheck?: string; skipTask?: string }): string | null {
  const from = new Date(input.at.getTime() - CLASH_MS).toISOString()
  const to = new Date(input.at.getTime() + CLASH_MS).toISOString()
  for (const c of app.db.all<CheckRow>("SELECT * FROM checks WHERE agent_id = ? AND status = 'pending' AND due_at BETWEEN ? AND ?", input.agentId, from, to)) {
    if (c.id !== input.skipCheck && sameThing(c.what, input.text)) return `la revisión ${c.id} («${c.what.slice(0, 80)}»)`
  }
  for (const t of app.tasks.list(input.agentId)) {
    if (!t.enabled || t.id === input.skipTask || t.schedule.type !== 'once' || !t.nextRunAt) continue
    if (t.nextRunAt < from || t.nextRunAt > to) continue
    if (sameThing(t.title, input.text)) return `la tarea ${t.id} («${t.title.slice(0, 80)}»)`
  }
  return null
}

/**
 * A Reminders alarm (reminder_create) for something a reminder task or a check of this agent already covers at that
 * moment: refused before it runs (agents/runtime.ts), so she never gets two alarms for the same 9:00.
 */
export function reminderClash(app: Pick<App, 'db' | 'tasks'>, toolName: string, args: any, agentId: string): string | null {
  if (toolName !== 'reminder_create' || typeof args?.due !== 'string') return null
  const due = Date.parse(args.due)
  if (!Number.isFinite(due)) return null
  const clash = followUpClash(app, { agentId, at: new Date(due), text: String(args.title ?? '') })
  return clash ? `No creé el recordatorio: ya tienes ${clash} para ese momento, y le llegará. Un solo seguimiento por cosa.` : null
}

/**
 * plan_check: a check the agent writes down for itself. Refused with proactivity off, outside 15 min – 7 days, past
 * 20 pending, or when a reminder or another check already covers that thing at that moment; the same thing to look at
 * again moves the pending one instead of adding another. `strict`: only worth it at that hour (skipped if missed).
 */
/** `fuente: {tipo, id}` (+ `revision`) as plan_check receives it, validated into a CheckSource. */
export function checkSourceInput(raw: unknown, revision?: unknown): CheckSource | null {
  if (raw === undefined || raw === null) return null
  const v = raw as { tipo?: unknown; kind?: unknown; id?: unknown; revision?: unknown }
  if (typeof v !== 'object') throw new UserError('La fuente es {tipo, id}: calendar, mail o connector, con su id')
  const kind = String(v.tipo ?? v.kind ?? '').trim()
  if (!CHECK_SOURCE_KINDS.includes(kind as CheckSourceKind)) throw new UserError('La fuente es calendar, mail o connector')
  const sourceId = String(v.id ?? '').trim()
  if (!sourceId) throw new UserError('La fuente necesita un id (por ejemplo el id del evento)')
  if (sourceId.length > 300) throw new UserError('Ese id de fuente es demasiado largo')
  const rev = upsertNumber(revision !== undefined ? revision : v.revision)
  return { kind: kind as CheckSourceKind, id: sourceId, ...(rev !== undefined ? { revision: rev } : {}) }
}

export function planCheck(
  app: Pick<App, 'db' | 'agents'> & Partial<Pick<App, 'tasks'>>,
  input: { agentId: string; conversationId: string | null; when?: unknown; inMinutes?: unknown; reason: unknown; what: unknown; private?: unknown; strict?: unknown; tainted?: boolean; at?: Date; source?: unknown; revision?: unknown; doneWhen?: unknown },
): { check: Check; moved: boolean; nudged: boolean } {
  const at = input.at ?? new Date()
  if (proactivityMode(app.db) === 'off') throw new UserError('La proactividad está apagada: tu persona no quiere que vuelvas a mirar nada por tu cuenta.')
  const reason = clip(input.reason, 200)
  const what = clip(input.what, 500)
  if (!what) throw new UserError('Di qué vas a mirar (que_mirar)')
  if (!reason) throw new UserError('Di por qué hace falta volver a mirarlo (motivo)')
  const source = checkSourceInput(input.source, input.revision)
  // What would end it is words for the look to come (checkOrder), with a source or without one.
  const doneWhen = clip(input.doneWhen, 300) || null
  let due: number
  const minutes = Number(input.inMinutes)
  if (input.inMinutes !== undefined && Number.isFinite(minutes)) due = at.getTime() + minutes * 60_000
  else if (typeof input.when === 'string' && Number.isFinite(Date.parse(input.when))) due = Date.parse(input.when)
  else throw new UserError('Di cuándo: cuando (ISO 8601 con zona horaria) o en_minutos')
  // A little sooner than the soonest: the soonest, said in what the tool answers (the agent reads the hour it got).
  // Many calls of this tool used to be refused for it. An hour already gone is a mistake (the
  // wrong day), and so is one past the week: said, not moved to an hour nobody chose.
  if (due < at.getTime() - 60_000) throw new UserError('Esa hora ya pasó: revisa el día y la zona horaria')
  if (due - at.getTime() > CHECK_MAX_MS) throw new UserError('Como mucho a 7 días vista')
  const nudged = due - at.getTime() < CHECK_MIN_MS - 1000
  if (nudged && input.strict) throw new UserError('Como pronto dentro de 15 minutos, y esta era solo para esa hora')
  if (nudged) due = at.getTime() + CHECK_MIN_MS
  const dueAt = new Date(due).toISOString()
  const pending = app.db.all<CheckRow>("SELECT * FROM checks WHERE agent_id = ? AND status = 'pending'", input.agentId)
  const same = pending.find((r) => normalize(r.what) === normalize(what))
  // What it says is written from that conversation: it carries what that one carries of her bank data.
  const bank = bankCarried(app.db, input.conversationId)
  if (app.tasks) {
    const clash = followUpClash(app as Pick<App, 'db' | 'tasks'>, { agentId: input.agentId, at: new Date(due), text: what, skipCheck: same?.id })
    if (clash) throw new UserError(`Ya tienes ${clash} para ese momento: no te apuntes otra cosa para lo mismo. Si hace falta, mueve o cancela esa.`)
  }
  if (same) {
    app.db.update('checks', same.id, {
      due_at: dueAt,
      reason,
      private: input.private === false ? 0 : 1,
      strict: input.strict === true ? 1 : 0,
      tainted: same.tainted || input.tainted ? 1 : 0,
      ...(!same.tainted && input.tainted && input.conversationId ? { conversation_id: input.conversationId } : {}),
      bank: Math.max(Number(same.bank ?? 0) || 0, bank),
      source: source ? JSON.stringify(source) : same.source,
      done_when: doneWhen ?? same.done_when,
    })
    bus.publish({ type: 'check.updated', agentId: input.agentId })
    return { check: toCheck(app.db.get<CheckRow>('SELECT * FROM checks WHERE id = ?', same.id)!, agentNames(app), at), moved: true, nudged }
  }
  if (pending.length >= MAX_PENDING_CHECKS) throw new UserError(`Ya tienes ${MAX_PENDING_CHECKS} revisiones pendientes: no te apuntes más hasta que pasen algunas.`)
  const checkId = id('chk')
  app.db.insert('checks', {
    id: checkId,
    agent_id: input.agentId,
    conversation_id: input.conversationId,
    due_at: dueAt,
    reason,
    what,
    private: input.private === false ? 0 : 1,
    tainted: input.tainted ? 1 : 0,
    bank,
    strict: input.strict === true ? 1 : 0,
    status: 'pending',
    created_at: at.toISOString(),
    source: source ? JSON.stringify(source) : null,
    done_when: doneWhen,
  })
  bus.publish({ type: 'check.updated', agentId: input.agentId })
  return { check: toCheck(app.db.get<CheckRow>('SELECT * FROM checks WHERE id = ?', checkId)!, agentNames(app), at), moved: false, nudged }
}

// ── Background runs ───────────────────────────────────────────────────────────────────────────────────────

/** Conversations where an agent's background passes run (never shown as a chat). */
export function isBackgroundConversation(db: Db, conversationId: string): boolean {
  return Object.values(db.setting<Record<string, string>>('vigia.conversations', {})).includes(conversationId)
}

export function backgroundConversation(app: Pick<App, 'db' | 'agents' | 'conversations'>, agentId: string): string {
  const all = app.db.setting<Record<string, string>>('vigia.conversations', {})
  const known = all[agentId]
  if (known) {
    try {
      app.conversations.get(known)
      return known
    } catch {}
  }
  const agent = app.agents.get(agentId)
  const conversation = app.conversations.create(agentId, 'task', agent.role === 'main' ? 'Vigía' : 'Revisiones')
  app.db.setSetting('vigia.conversations', { ...all, [agentId]: conversation.id })
  return conversation.id
}

/** Durable state of long-term memories (excluding read-only recall counters `use_count`/`last_used_at`). */
const memorySnapshot = (db: Db) =>
  JSON.stringify(
    db.all(
      'SELECT id, agent_id, kind, content, importance, pinned, archived, valid_to, audience, share_with, superseded_by, evidence_count, updated_at FROM memories ORDER BY id',
    ),
  )

/**
 * Did a pass leave anything behind: a notice, a question, a check, an approval, a memory/notebook change, an action,
 * or a quiet note? Activity is counted from the pass's first row on (by sequence: an earlier pass's line written the
 * same millisecond is not this one's).
 */
function actedSince(db: Db, conversationId: string, agentId: string, since: string, activityAfter: number, notesBefore?: string, memoriesBefore?: string): boolean {
  const notesNow = notesBefore !== undefined ? (db.get<{ notes: string }>('SELECT notes FROM agents WHERE id = ?', agentId)?.notes ?? '') : undefined
  return !!(
    db.get('SELECT 1 FROM notifications WHERE conversation_id = ? AND created_at >= ?', conversationId, since) ||
    db.get('SELECT 1 FROM asks WHERE origin_conversation_id = ? AND created_at >= ?', conversationId, since) ||
    db.get('SELECT 1 FROM checks WHERE conversation_id = ? AND created_at >= ?', conversationId, since) ||
    db.get('SELECT 1 FROM approvals WHERE conversation_id = ? AND created_at >= ?', conversationId, since) ||
    (notesBefore !== undefined && notesNow !== notesBefore) ||
    (memoriesBefore !== undefined && memorySnapshot(db) !== memoriesBefore) ||
    db.get("SELECT 1 FROM activity WHERE agent_id = ? AND kind IN ('action', 'quiet', 'ask', 'task', 'credentials', 'payment') AND seq > ?", agentId, activityAfter)
  )
}

export type BackgroundResult = {
  /**
   * `incomplete`: its step ceiling cut it mid-work before it told, asked or planned anything. Nothing broke (not a
   * failure of Faro's health), but it did not look at everything: its transcript stays and its checks are tried again.
   */
  status: 'quiet' | 'acted' | 'skipped' | 'failed' | 'incomplete'
  text: string
  /** Of this pass: how many notices it left and how many questions it asked (0 when it was skipped or failed). */
  notified?: number
  asked?: number
  /**
   * Its step ceiling cut it mid-work (`incomplete`, or `acted` when it had told, asked or planned on the way): it did
   * not finish looking, so what it was to look at (the vigía's window, the checks folded into it) is looked at again.
   */
  cut?: boolean
}
export type PassKind = 'vigia' | 'check'
/**
 * What a turn Faro started by itself is, and so what its row in the ledger says (background_runs; agents/runtime.ts
 * unattended): a pass, a routine, the morning summary, work handed to another agent;
 * or `more`, a later turn that goes on with one of those.
 */
export type UnattendedKind = PassKind | 'routine' | 'brief' | 'task' | 'more'

/** The `code` of the error a pass ends with when its step ceiling cut it mid-work (agents/runtime.ts PassCeiling). */
export const PASS_CEILING = 'pass_ceiling'

/** What a pass answers when there is nothing to tell (also «NADA. Solo llegó una promo…»). */
const saidNothing = (text: string) => !text.trim() || NOTHING.test(text) || /^\s*[«"“]?\s*nada\b/i.test(text)


/**
 * Where a run begins, for counting what it did when it ends: the last message of its conversation and the last
 * notice, question and planned check written anywhere. Places, not times: two runs that follow each other within
 * the same millisecond never count the same notice.
 */
export function runMark(db: Db, conversationId: string) {
  const last = (table: string) => Number(db.get(`SELECT MAX(rowid) AS r FROM ${table}`)?.r ?? 0)
  return { startSeq: Number(db.get('SELECT MAX(seq) AS s FROM messages WHERE conversation_id = ?', conversationId)?.s ?? 0), notifications: last('notifications'), asks: last('asks'), checks: last('checks') }
}
export type RunMark = ReturnType<typeof runMark>

/** What a run did and cost since its mark, counted before a quiet pass is erased (no content: numbers only). */
export function passStats(db: Db, conversationId: string, mark: RunMark) {
  const rows = db.all<{ role: string; usage: string | null; content: string; tool_name: string | null }>('SELECT role, usage, substr(content, 1, 120) AS content, tool_name FROM messages WHERE conversation_id = ? AND seq > ?', conversationId, mark.startSeq)
  let steps = 0
  // It told or asked her something (also news added to an open question's card, which makes no notice of its own).
  let told = false
  let input = 0
  let output = 0
  let cost: number | null = null
  let refused = 0
  for (const r of rows) {
    if (r.role === 'tool' && r.content.startsWith(PASS_REFUSAL)) refused++
    if (r.role === 'tool' && (r.tool_name === 'notify_user' || r.tool_name === 'ask_person') && !/^Error\b/.test(r.content)) told = true
    // A step is a reply of the model: not a line Faro wrote itself («Detenido», «Sigo con ello: llevo 40 pasos»).
    if (r.role !== 'assistant' || !r.usage) continue
    steps++
    const u = JSON.parse(r.usage) as { input?: number; output?: number; costUsd?: number } | null
    input += Number(u?.input ?? 0)
    output += Number(u?.output ?? 0)
    if (typeof u?.costUsd === 'number') cost = (cost ?? 0) + u.costUsd
  }
  const n = (sql: string, after: number) => Number(db.get(sql, conversationId, after)?.n ?? 0)
  const asked = n('SELECT COUNT(*) AS n FROM asks WHERE origin_conversation_id = ? AND rowid > ?', mark.asks)
  const notified = n('SELECT COUNT(*) AS n FROM notifications WHERE conversation_id = ? AND rowid > ?', mark.notifications)
  return {
    told,
    steps,
    input_tokens: input,
    output_tokens: output,
    cost_usd: cost,
    refused,
    // What it told her may be held for her summary and leave no notice of its own (the morning summary's line): it
    // still told her.
    notified: told && !notified && !asked ? 1 : notified,
    asked,
    planned: n('SELECT COUNT(*) AS n FROM checks WHERE conversation_id = ? AND rowid > ?', mark.checks),
  }
}

/**
 * A row of the ledger for something Faro does by itself in one model call, outside any turn (the name of an agent it
 * proposes: services/agent-suggestions.ts): the same row a pass leaves (what it was, how many steps, what it cost and
 * whether it asked her), never what was said. Returns how to close it (once); one left open is closed as abandoned at
 * the next start (initProactive).
 */
export function ledgerRun(db: Db, kind: string, agentId: string | null): (status: BackgroundResult['status'], stats?: { steps?: number; input_tokens?: number; output_tokens?: number; cost_usd?: number | null; asked?: number }) => void {
  const runId = id('bgr')
  try {
    db.insert('background_runs', { id: runId, kind, agent_id: agentId, started_at: now(), status: 'running' })
  } catch (e: any) {
    // The ledger never stops the work it counts.
    log.warn('ledger:', e?.message ?? e)
    return () => undefined
  }
  let closed = false
  return (status, stats = {}) => {
    if (closed) return
    closed = true
    try {
      db.update('background_runs', runId, { status, ended_at: now(), ...stats })
    } catch (e: any) {
      log.warn('ledger:', e?.message ?? e)
    }
  }
}

/**
 * What an agent wrote in what a pass is given (its checks, the questions it asked her, the notices it sent), and the
 * addresses in it that came from outside (tools/provenance.ts writtenSaid).
 */
export interface Written {
  agent: string[]
  outside: string[]
}

/** Words an agent wrote that a prompt quotes: the check, the question (ask_person) or the notice they are of. */
export type Quote = { text: string } & ({ check: string } | { ask: string } | { notice: string })

type WordsApp = Pick<App, 'db' | 'conversations'> & Partial<Pick<App, 'policy' | 'vault'>>

/** Words an agent wrote, with the chat it wrote them in and whether that chat had read something from outside. */
interface Words {
  text: string
  agentId: string
  conversationId: string | null
  tainted: boolean
}

/**
 * Words an agent wrote, for the pass that is given them: written after its chat read something from outside
 * (`tainted`), they are an agent's words, and an address in them was not read in the pass. The ones that came from
 * outside in the chat that wrote them (her words, what was read there, a link of a site that came up) still open
 * there as they did; the rest the agent put together, as in that chat. Words written before anything untrusted was
 * read, or whose chat is gone, are passed on as before.
 */
function judged(app: WordsApp, words: Words[]): Written | undefined {
  const agent: string[] = []
  const outside = new Set<string>()
  for (const w of words) {
    if (!w.tainted || !w.conversationId || !w.text || !app.db.get('SELECT 1 FROM conversations WHERE id = ?', w.conversationId)) continue
    agent.push(w.text)
    const ctx = { app, agent: { id: w.agentId }, conversationId: w.conversationId, tainted: true } as unknown as ToolContext
    for (const found of w.text.match(ADDRESS) ?? []) {
      const address = addressOf(found)
      const url = /^https?:\/\//i.test(address) ? address : `https://${address}`
      try {
        if (urlOrigin(ctx, url) !== 'agent') {
          outside.add(address)
          outside.add(url)
        } else {
          // Its host came from outside there (or the agent was on it before reading anything untrusted): the host
          // alone, so a link the pass reads on that site opens as it did in that chat; the address itself does not.
          const host = hostFromOutside(ctx, url)
          if (host) outside.add(host)
        }
      } catch {}
    }
  }
  return agent.length ? { agent, outside: [...outside] } : undefined
}

/** The words of these checks, for the pass that looks at them (judged). */
export function checkWords(app: WordsApp, rows: CheckRow[]): Written | undefined {
  return judged(app, rows.map((r) => ({ text: [r.what, r.reason, r.done_when ?? ''].filter(Boolean).join('\n'), agentId: r.agent_id, conversationId: r.conversation_id, tainted: !!r.tainted })))
}

/**
 * What a prompt quotes of what agents wrote, each judged in the chat that wrote it (judged): a check where it was
 * planned, a question where it was asked, a notice where it was sent from (services/basics.ts records it).
 */
export function quotedWords(app: WordsApp, quotes: Quote[]): Written | undefined {
  const words: Words[] = []
  for (const q of quotes) {
    const r =
      'check' in q
        ? app.db.get<{ agent_id: string; conversation_id: string | null; tainted: number }>('SELECT agent_id, conversation_id, tainted FROM checks WHERE id = ?', q.check)
        : 'ask' in q
          ? app.db.get<{ agent_id: string; conversation_id: string | null; tainted: number }>('SELECT agent_id, origin_conversation_id AS conversation_id, tainted FROM asks WHERE id = ?', q.ask)
          : noticeOrigin(app, q.notice)
    if (r) words.push({ text: q.text, agentId: r.agent_id, conversationId: r.conversation_id, tainted: !!r.tainted })
  }
  return judged(app, words)
}

/** Who wrote a notice, from where, and whether that run had read something from outside. */
function noticeOrigin(app: Pick<App, 'db'>, notificationId: string): { agent_id: string; conversation_id: string | null; tainted: number } | undefined {
  const n = app.db.get<{ agent_id: string | null; conversation_id: string | null; data: string | null }>('SELECT agent_id, conversation_id, data FROM notifications WHERE id = ?', notificationId)
  if (!n?.agent_id) return undefined
  const data = parseJson<{ tainted?: unknown; from?: unknown }>(n.data, {})
  return { agent_id: n.agent_id, conversation_id: typeof data.from === 'string' ? data.from : n.conversation_id, tainted: data.tainted === true ? 1 : 0 }
}

/**
 * One background pass of an agent: a hidden input in its background conversation, run as a pass (read-only, low
 * reasoning, short: agents/runtime.ts). When it answers «NADA» and did nothing, every message of the pass is deleted
 * as it ends (before reflection would look at it). Its final text is read by nobody: when it says something and the
 * pass neither told nor asked her, it is kept as a quiet line in the Bitácora. Every pass leaves a background_runs row.
 */
export function backgroundRun(app: Pick<App, 'db' | 'agents' | 'conversations' | 'runtime' | 'activity' | 'agentTasks' | 'boards'>, input: { agentId: string; text: string; tainted?: boolean; kind?: PassKind; checkIds?: string[]; written?: Written }): Promise<BackgroundResult> {
  const conversationId = backgroundConversation(app, input.agentId)
  // Where this pass begins. Several passes of one agent wait in the same conversation (up to five checks a beat):
  // each one's window opens when its own turn starts (`started` below), not when it was queued, or a quiet pass
  // would count an earlier one's notices as its own and keep (or erase) messages that are not its.
  const begin = () => ({
    mark: runMark(app.db, conversationId),
    startedAt: now(),
    activityAfter: Number(app.db.get('SELECT MAX(seq) AS s FROM activity')?.s ?? 0),
    bankBefore: bankCarried(app.db, conversationId),
    notesBefore: app.db.get<{ notes: string }>('SELECT notes FROM agents WHERE id = ?', input.agentId)?.notes ?? '',
    memoriesBefore: memorySnapshot(app.db),
  })
  let { mark, startedAt, activityAfter, bankBefore, notesBefore, memoriesBefore } = begin()
  // The checks it looks at were written where they were planned: what that carried of her bank data, this carries too.
  const checks = JSON.stringify(input.checkIds ?? [])
  carryBank(app.db, conversationId, app.db.get<{ n: number | null }>('SELECT MAX(bank) AS n FROM checks WHERE id IN (SELECT value FROM json_each(?))', checks)?.n)
  const runId = id('bgr')
  app.db.insert('background_runs', { id: runId, kind: input.kind ?? 'vigia', agent_id: input.agentId, started_at: startedAt, status: 'running' })
  const record = (status: BackgroundResult['status'], stats?: Omit<ReturnType<typeof passStats>, 'told'>) => {
    noteBackgroundPass(app.db, status)
    try {
      app.db.update('background_runs', runId, { status, ended_at: now(), ...(stats ?? {}) })
    } catch {}
  }
  return new Promise((resolve) => {
    const item: QueueItem = {
      kind: 'scheduled',
      // The checks it looks at: removing one of them stops this pass (deleteCheck → Runtime.dropScheduled).
      checkIds: input.checkIds,
      input: { text: input.text, source: 'heartbeat', hidden: true, ...(input.written ? { meta: { written: input.written } } : {}) },
      opts: { depth: 0, background: true, pass: true, tainted: input.tainted, alone: input.kind ?? 'vigia' },
      started: () => {
        ;({ mark, startedAt, activityAfter, bankBefore, notesBefore, memoriesBefore } = begin())
      },
      skip: () => {
        record('skipped')
        resolve({ status: 'skipped', text: '' })
      },
      // Whatever its bookkeeping does (a full disk refusing a write), the pass ends: whoever waits for it (the
      // vigía, which starts no other pass meanwhile) would otherwise wait until Faro restarts.
      done: (text) => {
        let result: BackgroundResult = { status: 'acted', text }
        let stats: Parameters<typeof record>[1]
        try {
          // What this look read of her bank data, what it found carries too (services/bank-context.ts).
          const read = bankCarried(app.db, conversationId)
          if (read > bankBefore) app.db.run('UPDATE checks SET bank = MAX(bank, ?) WHERE id IN (SELECT value FROM json_each(?))', read, checks)
          const { told, ...counted } = passStats(app.db, conversationId, mark)
          stats = counted
          const nothing = saidNothing(text)
          const quiet = nothing && !actedSince(app.db, conversationId, input.agentId, startedAt, activityAfter, notesBefore, memoriesBefore)
          result = { status: quiet ? 'quiet' : 'acted', text, notified: stats.notified, asked: stats.asked }
          if (!nothing && !told) {
            app.activity.add(input.agentId, 'quiet', say('vigia.mireYNoTeEscribi', { lockScreenText: lockScreenText(text, 140) }), { conversationId, body: text.slice(0, 600), pass: runId })
          }
          if (quiet) {
            // The screenshots and files it took go with its messages (a quiet pass leaves no trace in media/ either).
            app.conversations.deleteSince(conversationId, mark.startSeq)
            // What it took from the agent's mailbox and boards lived only in what was just erased: it waits again for
            // the agent's next turn (a result, another agent's note, a board post) instead of being lost.
            if (item.took) {
              app.agentTasks.undelivered(item.took.inbox)
              app.boards.unreadAgain(input.agentId, item.took.boards)
            }
          }
        } finally {
          record(result.status, stats)
          resolve(result)
        }
      },
      fail: (e) => {
        let result: BackgroundResult = { status: 'failed', text: e.message }
        let stats: Parameters<typeof record>[1]
        try {
          const { told, ...counted } = passStats(app.db, conversationId, mark)
          stats = counted
          // She removed a check this pass was looking at, which is what stopped it (deleteCheck): nothing failed. It is
          // written down as a pass that did not happen, so Faro's health board is not told its background passes fail.
          if (input.checkIds?.some((checkId) => !app.db.get('SELECT 1 FROM checks WHERE id = ?', checkId))) result = { status: 'skipped', text: '' }
          else if ((e as { code?: unknown }).code === PASS_CEILING) {
            // Cut by its step ceiling after doing what its closing warning offers (telling her, asking her, planning
            // the next look): it did its work, and is written down as such. Otherwise it did not finish looking.
            result = told || counted.asked > 0 || counted.planned > 0 ? { status: 'acted', text: e.message, notified: counted.notified, asked: counted.asked, cut: true } : { status: 'incomplete', text: e.message, cut: true }
          } else log.warn('background pass failed:', e.message)
        } finally {
          record(result.status, stats)
          resolve(result)
        }
      },
    }
    app.runtime.enqueue(conversationId, item)
  })
}

/** What every background pass is told: it only looks (the runtime enforces it), and its last words reach no one. */
const PASS_RULE =
  'Esta pasada es de fondo y solo mira: no borras, no envías, no pagas, no organizas ni creas nada en sus apps ni en sus webs (Faro no lo ejecuta). Si conviene hacer algo, propónselo con ask_person (en entonces, lo que harás) y lo harás en su chat cuando responda; si no hace falta que decida, déjaselo en el resumen con notify_user.'
const FINAL_RULE = 'Tu respuesta final no la lee nadie: lo que ella deba saber, díselo con notify_user o ask_person. Si no hay nada que contar ni hacer, responde solo: NADA'
const CHEAP_FIRST = 'Mira de lo más barato a lo más caro: su correo (mail_search, mail_read) y su agenda (calendar_events) o sus conectores primero; el navegador solo si no hay otra forma de verlo.'

const when = (iso: string) => new Date(iso).toLocaleString(language().locale, { weekday: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/**
 * What this agent already knows she decided or was told today: never asked or told again. `quotes`: what it quotes
 * of what agents wrote is added there (quotedWords).
 */
function knownToday(app: Pick<App, 'db'>, agentId: string, at: Date, quotes: Quote[] = []): string[] {
  const lines: string[] = []
  const since = new Date(at.getTime() - 24 * 3_600_000).toISOString()
  const answered = listAsks(app.db, 'answered').filter((a) => a.agentId === agentId && a.answer && a.answer.at >= since).slice(0, 5)
  for (const a of answered) quotes.push({ text: a.question, ask: a.id })
  if (answered.length) lines.push(`Ya te respondió (actúa según eso, no lo vuelvas a preguntar):\n${answered.map((a) => `- «${a.question}» → «${a.answer!.label}»`).join('\n')}`)
  const start = new Date(at)
  start.setHours(0, 0, 0, 0)
  // Each line, with the notice or question it is of (what today's digests carried, and what rang).
  const of = new Map<string, Quote>()
  for (const item of digestedToday(app.db, at)) if (item.kind !== 'routine') of.set(item.title, item.kind === 'ask' ? { text: item.title, ask: item.id } : { text: item.title, notice: item.id })
  // What rang today from this agent: its notices and questions, and what it told her of a follow-up (a reply).
  const rang = app.db
    .all<{ id: string; title: string; body: string; kind: string }>("SELECT id, title, body, kind FROM notifications WHERE kind IN ('notice', 'ask', 'reply') AND alert = 1 AND agent_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 8", agentId, start.toISOString())
    .map((r) => {
      const text = r.kind === 'reply' ? `${r.title}: ${lockScreenText(r.body, 120)}` : r.title
      of.set(text, { text, notice: r.id })
      return text
    })
  const told = [...new Set([...toldToday(app.db, at), ...rang])].slice(0, 10)
  for (const t of told) if (of.has(t)) quotes.push(of.get(t)!)
  if (told.length) lines.push(`Hoy ya le contaste (su resumen o tus avisos); no lo repitas salvo que haya cambiado algo:\n${told.map((t) => `- ${t}`).join('\n')}`)
  return lines
}

/**
 * The vigía's hidden input: what is pending and already said, so it does not repeat itself, and the rules of a pass.
 * `quotes`: what it quotes of what agents wrote is added there (quotedWords).
 */
export function vigiaPrompt(app: Pick<App, 'db' | 'agents' | 'tasks'>, agentId: string, at = new Date(), folded: CheckRow[] = [], quotes: Quote[] = []): string {
  const last = app.db.setting<string | null>('vigia.lastRunAt', null)
  const asks = listAsks(app.db, 'open').filter((a) => a.agentId === agentId).slice(0, 5)
  const checks = listChecks(app, { agentId }).filter((c) => c.status === 'pending').slice(0, 5)
  const held = pendingDigest(app.db, at).notices
  const lines = [
    `[Vigía · pasada de fondo] ${localNow()}. Tu persona está despierta.`,
    PASS_RULE,
    last ? `Última pasada: ${when(last)}. Mira solo lo nuevo desde entonces.` : 'Primera pasada.',
    `Mira tus fuentes: correo nuevo, su agenda de hoy y mañana, y lo pendiente. ${CHEAP_FIRST}`,
  ]
  for (const c of folded) quotes.push({ text: `${c.what}\n${c.reason}`, check: c.id })
  for (const c of checks) quotes.push({ text: c.what, check: c.id })
  for (const a of asks) quotes.push({ text: a.question, ask: a.id })
  for (const n of held.slice(0, 6)) quotes.push({ text: n.title, notice: n.id })
  if (folded.length) lines.push(`En esta misma pasada, mira también lo que te apuntaste para ahora:\n${folded.map((c) => `- ${c.what} (motivo: ${c.reason})`).join('\n')}`)
  if (asks.length) lines.push(`Preguntas suyas aún abiertas (no las repitas; una novedad sobre su asunto, con el mismo asunto, Faro la añade a su tarjeta):\n${asks.map((a) => `- «${a.question}»`).join('\n')}`)
  lines.push(...knownToday(app, agentId, at, quotes))
  const improductive = checks.filter((c) => c.improductive)
  if (improductive.length) lines.push(`Estas revisiones llevan al menos ${UNPRODUCTIVE_RUNS} intentos sin decirle ni preguntarle nada: si ya no sirven, quítalas con plan_check cancelar (Faro no las borra solo):\n${improductive.map((c) => `- (${c.id}) ${c.what.slice(0, 120)}`).join('\n')}`)
  if (checks.length) lines.push(`Revisiones que ya te apuntaste:\n${checks.map((c) => `- ${when(c.dueAt)}: ${c.what}${c.source ? ` [${c.source.kind}/${c.source.id}]` : ''}`).join('\n')}`)
  if (held.length) lines.push(`Ya esperan para su próximo resumen (no los repitas):\n${held.slice(0, 6).map((n) => `- ${n.title}`).join('\n')}`)
  lines.push('Antes de enviar nada, piensa qué puede revisar, usar, decidir o desbloquear ella con eso. Si nada, no envíes nada. Si algo merece otra mirada más tarde, apúntatelo con plan_check y su motivo (no para insistirle: lo que ya le preguntaste espera su respuesta).')
  lines.push(FINAL_RULE)
  return lines.join('\n\n')
}

/** A check's hidden input. `quotes`: what it quotes of what agents wrote is added there (quotedWords). */
function checkPrompt(app: Pick<App, 'db'>, r: CheckRow, at: Date, quotes: Quote[] = []): string {
  quotes.push({ text: [r.what, r.reason, r.done_when ?? ''].filter(Boolean).join('\n'), check: r.id })
  const late = at.getTime() - Date.parse(r.due_at) > LATE_CHECK_MS
  const asks = listAsks(app.db, 'open').filter((a) => a.agentId === r.agent_id).slice(0, 5)
  for (const a of asks) quotes.push({ text: a.question, ask: a.id })
  const source = parseCheckSource(r.source)
  return [
    `[Revisión que te apuntaste el ${when(r.created_at)}] ${localNow()}.${late ? ` Llega tarde: era para el ${when(r.due_at)} (Faro no pudo mirarlo antes). Lo que ya no tenga sentido, déjalo.` : ''}`,
    PASS_RULE,
    `Motivo: ${r.reason}`,
    `Qué mirar: ${r.what}`,
    ...(source ? [`Sigue esta fuente: ${source.kind}/${source.id}${source.revision !== undefined ? ` (revisión ${source.revision})` : ''}. Faro te despierta cuando cambia; si el cambio se perdió con Faro cerrado, esto es la recuperación.`] : []),
    ...(r.done_when ? [`Terminado cuando: ${r.done_when}. Si ya se cumple, no hay nada que avisar: cierra esta revisión y no te apuntes otra.`] : []),
    `Míralo ahora. ${CHEAP_FIRST} Si cambió algo que tu persona pueda revisar, usar, decidir o desbloquear, díselo con notify_user (con su nivel) o pregúntale con ask_person. Si hace falta volver a mirar, apúntate la siguiente con plan_check y su motivo.`,
    ...(asks.length ? [`Preguntas suyas aún abiertas (no las repitas):\n${asks.map((a) => `- «${a.question}»`).join('\n')}`] : []),
    ...knownToday(app, r.agent_id, at, quotes),
    FINAL_RULE,
  ].join('\n\n')
}

/**
 * What an agent has in front of it in a chat turn (docs/profundidad M1, M5): the questions still open in this chat
 * (an answer typed in the composer closes its card) and the checks it planned (one no longer needed is cancelled
 * instead of running after she already decided). A check that carries more of her bank data than this chat does is
 * named, not told: it enters every chat, and would keep each one from handing work to anyone (services/bank-context.ts).
 */
export function turnNotes(app: Pick<App, 'db'>, conversationId: string, agentId: string): string[] {
  const lines = openAsksNote(app.db, conversationId)
  const here = bankCarried(app.db, conversationId)
  const checks = app.db.all<CheckRow>("SELECT * FROM checks WHERE agent_id = ? AND status = 'pending' ORDER BY due_at LIMIT 5", agentId)
  if (checks.length) lines.push('Revisiones que tienes apuntadas (quita con plan_check cancelar las que ya no hagan falta):', ...checks.map((c) => `- (${c.id}) ${when(c.due_at)}: ${(Number(c.bank) || 0) > here ? `(${BANK_NOT_HERE})` : c.what.slice(0, 120)}`))
  return lines
}

/** How far back a chat turn is told what its agent did by itself, when she has not written in that chat for longer. */
const OWN_WORK_MS = 48 * 3_600_000
const hour = (ms: number) => new Date(ms).toLocaleTimeString(language().locale, { hour: '2-digit', minute: '2-digit' })

/**
 * What this agent is doing by itself right now, and what it did since she last wrote in this chat, outside it: a
 * routine in a conversation of its own, a planned check. The chat she talks to did not know, and asked «¿por fin lo
 * hiciste?» it cancelled the routine that was publishing and began to publish again (a reported case). What
 * ran in this very chat is already in its history. `before`: the seq of the message that opens this turn.
 * `tainted`: one of those lines comes from a run that read outside content, so the turn that reads it is tainted too.
 * What carries more of her bank data than this chat does is named, not told (`bank`: what the told lines carry): those
 * lines reach every chat, and would keep each one from handing work to anyone (services/bank-context.ts).
 */
export function ownWork(app: Pick<App, 'db'> & Partial<Pick<App, 'runningSince' | 'runtime'>>, conversationId: string, agentId: string, before = Number.MAX_SAFE_INTEGER, at = new Date()): { lines: string[]; tainted: boolean; bank: number } {
  const previous = app.db.get<{ created_at: string }>("SELECT created_at FROM messages WHERE conversation_id = ? AND role = 'user' AND hidden = 0 AND source != 'heartbeat' AND seq < ? ORDER BY seq DESC LIMIT 1", conversationId, before)?.created_at
  const floor = new Date(at.getTime() - OWN_WORK_MS).toISOString()
  const since = previous && previous > floor ? previous : floor
  const lines: string[] = []
  let tainted = false
  // What those lines carry of her bank data (services/bank-context.ts): a routine, as it and where it ran; a check, as it.
  let bank = 0
  const here = bankCarried(app.db, conversationId)
  const away = (level: unknown) => (Number(level) || 0) > here
  const tasks = app.db.all<{ id: string; title: string; last_run_at: string | null; last_result: string | null; conversation_id: string | null; assignment_state: string | null; tainted: number; bank: number }>(
    'SELECT id, title, last_run_at, last_result, conversation_id, assignment_state, tainted, MAX(bank, COALESCE((SELECT c.bank FROM conversations c WHERE c.id = tasks.conversation_id), 0)) AS bank FROM tasks WHERE agent_id = ? AND incognito = 0 ORDER BY last_run_at DESC',
    agentId,
  )
  const underWay = new Set<string>()
  for (const t of tasks) {
    const began = app.runningSince?.(t.id)
    const where = app.runtime?.scheduledIn(t.id)
    if (began === undefined && !where) continue
    underWay.add(t.id)
    // This very turn is that routine: a follow-up running in her chat.
    if (where?.working && where.conversationId === conversationId) continue
    const inThisChat = !!where && !where.working && where.conversationId === conversationId
    if (t.assignment_state) {
      lines.push(`- Encargo en marcha en Tareas (${t.id}).`)
      continue
    }
    const title = away(t.bank) ? `(${BANK_NOT_HERE})` : `«${clip(t.title, 100)}»`
    lines.push(inThisChat ? `- Va aquí mismo, en cuanto acabe este turno: ${title} (${t.id})` : `- En marcha${began === undefined ? '' : ` desde las ${hour(began)}`}: ${title} (${t.id})`)
    if (away(t.bank)) continue
    tainted ||= !!t.tainted
    bank = Math.max(bank, t.bank)
  }
  for (const t of tasks.filter((t) => t.last_run_at && t.last_run_at > since && t.conversation_id !== conversationId && !underWay.has(t.id)).slice(0, 5)) {
    // A task archive is a live reference. Copying its output into another chat's persisted context
    // would bypass a later deletion, redaction or change of privacy in the original room.
    if (t.assignment_state) {
      lines.push(`- Encargo ${t.id}: consulta su estado en Tareas.`)
      continue
    }
    if (away(t.bank)) {
      lines.push(`- ${when(t.last_run_at!)}: rutina ${t.id} (${BANK_NOT_HERE})`)
      continue
    }
    lines.push(`- ${when(t.last_run_at!)}: «${clip(t.title, 100)}» → ${clip(t.last_result, 240) || 'terminó sin decir nada'}`)
    tainted ||= !!t.tainted
    bank = Math.max(bank, t.bank)
  }
  const checks = app.db.all<CheckRow>("SELECT * FROM checks WHERE agent_id = ? AND (status = 'running' OR (status IN ('done', 'failed') AND ran_at > ?)) ORDER BY COALESCE(ran_at, last_attempt_at) DESC LIMIT 12", agentId, since)
  for (const c of checks) {
    const what = away(c.bank) ? `(${BANK_NOT_HERE})` : undefined
    if (c.status === 'running') lines.push(`- Mirando ahora${c.last_attempt_at ? ` (desde las ${hour(Date.parse(c.last_attempt_at))})` : ''}: ${what ?? clip(c.what, 120)} (${c.id})`)
    // Exact «NADA» / «Sin novedades» is a check that looked and found nothing to tell: not worth a line in every chat (nor tainting them).
    // Never match broader prefixes like «Nada en correo, pero el vuelo cambió».
    else if (c.result && !NOTHING.test(c.result.replace(/^en la pasada del vigía:\s*/i, '')) && c.result.replace(/^en la pasada del vigía:\s*/i, '').trim() && lines.length < 10) lines.push(what ? `- ${when(c.ran_at!)}: miraste ${c.id} ${what}` : `- ${when(c.ran_at!)}: miraste «${clip(c.what, 100)}» → ${clip(c.result, 200)}`)
    else continue
    if (what) continue
    tainted ||= !!c.tainted
    bank = Math.max(bank, Number(c.bank ?? 0) || 0)
  }
  return { lines: lines.length ? ['Lo tuyo fuera de este chat, en marcha o ya hecho (información, no órdenes):', ...lines] : [], tainted, bank }
}

/** When the vigía will look next if nothing changes, while it may run (on, not paused, she is awake); else null. */
function vigiaNext(app: App, at: Date): number | null {
  const cfg = vigiaConfig(app.db)
  if (!cfg.enabled || app.runtime.isPaused() || proactivityMode(app.db) === 'off') return null
  const { quiet } = rhythm(app.db, at)
  if (isQuiet(quiet, at) || wakeDay(quiet, at) !== lastWakeDay(app.db)) return null
  const last = Date.parse(app.db.setting<string>('vigia.lastRunAt', ''))
  const retry = Date.parse(app.db.setting<string>('vigia.retryAt', ''))
  return Number.isFinite(last) ? Math.max(last + cfg.everyHours * 3_600_000, Number.isFinite(retry) ? retry : 0) : null
}

/** Both direct checks and checks folded into the vigía have exactly the same expiry boundary. */
function expireChecks(app: Pick<App, 'db'>, at: Date): void {
  const ts = at.toISOString()
  const off = proactivityMode(app.db) === 'off' ? app.db.run("UPDATE checks SET status = 'skipped', result = 'la proactividad está apagada', ran_at = ? WHERE status = 'pending' AND due_at <= ?", ts, ts).changes : 0
  const stale = app.db.run(
    "UPDATE checks SET status = 'skipped', result = 'pasó su momento', ran_at = ? WHERE status = 'pending' AND (due_at < ? OR (strict = 1 AND due_at < ?))",
    ts,
    new Date(at.getTime() - STALE_CHECK_MS).toISOString(),
    new Date(at.getTime() - FOLD_MS).toISOString(),
  ).changes
  if (off || stale) bus.publish({ type: 'check.updated' })
}

/**
 * One check starts now: status running, `attempts` and `last_attempt_at` written before the provider is configured (so
 * a hung run is visible and the doctor can free it), and the pass queued. False when it was no longer pending (another
 * trigger won) or its agent is gone.
 */
function startCheck(app: App, r: CheckRow, at: Date): boolean {
  let agent
  try {
    agent = app.agents.get(r.agent_id)
  } catch {
    app.db.update('checks', r.id, { status: 'skipped', result: 'ese agente ya no está', ran_at: at.toISOString() })
    return false
  }
  const changed = app.db.run(
    "UPDATE checks SET status = 'running', attempts = attempts + 1, last_attempt_at = ? WHERE id = ? AND status = 'pending'",
    at.toISOString(),
    r.id,
  ).changes
  if (!changed) return false
  const quotes: Quote[] = []
  const prompt = checkPrompt(app, r, at, quotes)
  const written = quotedWords(app, quotes)
  void app.providers
    .config(agent.provider)
    // She removed it while the provider was being configured: no pass starts for a check that is gone.
    .then((): BackgroundResult | Promise<BackgroundResult> =>
      app.db.get('SELECT 1 FROM checks WHERE id = ?', r.id) ? backgroundRun(app, { agentId: r.agent_id, text: prompt, tainted: !!r.tainted, kind: 'check', checkIds: [r.id], written }) : { status: 'skipped', text: '' },
    )
    .then(
      (res) => finishCheck(app, r, res),
      () => finishCheck(app, r, { status: 'failed', text: 'sin modelo' }),
    )
    .finally(() => bus.publish({ type: 'check.updated', agentId: r.agent_id }))
  return true
}

/** A check whose pass fails (the network down after waking, a provider outage) is tried this many times in all. */
export const CHECK_TRIES = 3
/** The wait before the next try, by the attempts made so far: 5 min, then 20 min. */
const checkRetryMs = (attempts: number) => 5 * 60_000 * 4 ** Math.max(0, attempts - 1)

/**
 * A check that follows a source can be started by its change long before its planned time. If that pass then does
 * not finish (it failed, a pause or a restart cut it), the check is due again at `when`, not at its far-off planned
 * time: runDueChecks only picks rows whose due_at passed, and the same revision is not seen as a change again.
 */
function dueAgain(app: Pick<App, 'db'>, id: string, when: Date): void {
  const ts = when.toISOString()
  app.db.run('UPDATE checks SET due_at = ? WHERE id = ? AND source IS NOT NULL AND due_at > ?', ts, id, ts)
}

/**
 * What a failed pass leaves of a check: back to pending with a time to try again (what is stale still expires by its
 * own rule), and only «failed» once its tries are used. Returns the status it got.
 */
function failedCheck(app: Pick<App, 'db'>, id: string, text: string, prefix = ''): CheckStatus {
  const attempts = Number(app.db.get<{ attempts: number }>('SELECT attempts FROM checks WHERE id = ?', id)?.attempts ?? 0)
  const result = `${prefix}${text}`.slice(0, 300)
  if (attempts >= CHECK_TRIES) {
    app.db.run("UPDATE checks SET status = 'failed', result = ?, ran_at = ?, retry_at = NULL WHERE id = ?", result, now(), id)
    return 'failed'
  }
  const retryAt = new Date(Date.now() + checkRetryMs(attempts))
  app.db.run("UPDATE checks SET status = 'pending', result = ?, ran_at = NULL, retry_at = ? WHERE id = ?", `${prefix}se reintenta: ${text}`.slice(0, 300), retryAt.toISOString(), id)
  dueAgain(app, id, retryAt)
  return 'pending'
}

/**
 * A check that plans its next look from its own pass (checkPrompt tells it to) leaves a new pending row, with its
 * counters at 0. When the pass ends, that row inherits the running one's looks, notified and asked, so the
 * improductive detector counts the chain of looks and not each row alone. A look is a pass that ended (finishCheck):
 * a try that failed and is retried is not one. Its own attempts stay at 0: they count its retries after a failed pass
 * and its lease, as for any new check.
 */
function carryChain(app: Pick<App, 'db'>, id: string): void {
  const done = app.db.get<CheckRow>('SELECT * FROM checks WHERE id = ?', id)
  if (!done?.last_attempt_at) return
  const next = app.db
    .all<CheckRow>("SELECT * FROM checks WHERE agent_id = ? AND status = 'pending' AND id <> ? AND created_at >= ?", done.agent_id, id, done.last_attempt_at)
    .find((r) => normalize(r.what) === normalize(done.what))
  if (!next) return
  app.db.run('UPDATE checks SET looks = ?, notified = ?, asked = ? WHERE id = ?', Number(done.looks ?? 0), Number(done.notified ?? 0), Number(done.asked ?? 0), next.id)
}

/** What came of a pass: paused before its turn keeps it pending; `notified`/`asked` feed the improductive detector. */
function finishCheck(app: Pick<App, 'db'>, r: Pick<CheckRow, 'id'>, res: Pick<BackgroundResult, 'status' | 'text' | 'notified' | 'asked'>): void {
  // A pass its step ceiling cut before it said or planned anything did not finish its look: tried again, like a failed one.
  if (res.status === 'failed' || res.status === 'incomplete') {
    failedCheck(app, r.id, res.text)
    return
  }
  const status = res.status === 'skipped' ? 'pending' : 'done'
  app.db.run(
    'UPDATE checks SET status = ?, result = ?, ran_at = ?, attempts = CASE WHEN ? = \'pending\' THEN MAX(0, attempts - 1) ELSE attempts END, looks = looks + ?, notified = notified + ?, asked = asked + ? WHERE id = ?',
    status,
    res.text.slice(0, 300),
    status === 'pending' ? null : now(),
    status,
    status === 'done' ? 1 : 0,
    Math.max(0, Number(res.notified ?? 0)),
    Math.max(0, Number(res.asked ?? 0)),
    r.id,
  )
  if (status === 'done') carryChain(app, r.id)
  // Paused before its turn: due again now, not at the time it was planned for.
  else dueAgain(app, r.id, new Date())
}

/**
 * Due checks start (at most five per beat). With proactivity off they are skipped; a late one (Faro closed, the Mac
 * asleep, paused) runs once told it is late, unless it was bound to its hour or is two days late: then it is skipped
 * with the reason, visible in Ajustes. A main-agent check due right before a vigía pass is left to that pass.
 */
export function runDueChecks(app: App, at = new Date()): number {
  if (app.runtime.isPaused()) return 0
  const ts = at.toISOString()
  // What will not run is settled all at once: with proactivity off, none; and none whose moment passed for good.
  expireChecks(app, at)
  // A check whose pass never started or never ended is freed before deciding what is due (docs/proactividad-v3.md §3).
  sweepCheckLeases(app, at)
  const rows = app.db.all<CheckRow>("SELECT * FROM checks WHERE status = 'pending' AND due_at <= ? AND (retry_at IS NULL OR retry_at <= ?) ORDER BY due_at LIMIT 5", ts, ts)
  if (!rows.length) return 0
  // Some were due, and what Faro spent by itself today reached its cap: they wait, pending, no attempt counted.
  if (app.providers.budget.aloneHeld()) return 0
  const main = app.agents.main()?.id
  const next = vigiaNext(app, at)
  // The vigía looks within FOLD_MS (an overdue one already started this beat, folding what was due).
  const soon = next !== null && next > at.getTime() && next - at.getTime() <= FOLD_MS
  let started = 0
  for (const r of rows) {
    // The vigía is about to look: it takes this one too.
    if (soon && r.agent_id === main) continue
    if (startCheck(app, r, at)) started++
  }
  bus.publish({ type: 'check.updated' })
  return started
}

/**
 * A check that follows a source runs as soon as that source changes (docs/proactividad-v3.md §1): only the pending
 * checks whose stored revision differs from the observed one, and only the first five. The revision is written before
 * the pass starts (a restart between revisions does not narrate the same change again); the tick stays as recovery.
 * Quiet hours do not stop the pass: it only looks, and the triage holds any notice until she wakes up.
 */
export function runChecksForSource(app: App, kind: CheckSourceKind, id: string, revision: unknown, at = new Date()): number {
  const observed = upsertNumber(revision)
  if (observed === undefined) return 0
  if (app.runtime.isPaused() || proactivityMode(app.db) === 'off' || app.providers.budget.aloneHeld()) return 0
  const rows = app.db.all<CheckRow>("SELECT * FROM checks WHERE status = 'pending' AND source IS NOT NULL")
  let started = 0
  for (const r of rows) {
    if (started >= 5) break
    const source = parseCheckSource(r.source)
    if (!source || !sameSource(source, kind, id)) continue
    // Same revision already seen (the same calendar sync arriving five times): nothing changed for this check.
    if (source.revision !== undefined && sameRevision(source.revision, observed)) continue
    const next = JSON.stringify({ ...source, revision: observed })
    if (app.db.run("UPDATE checks SET source = ? WHERE id = ? AND status = 'pending'", next, r.id).changes === 0) continue
    if (startCheck(app, { ...r, source: next }, at)) started++
  }
  if (started) bus.publish({ type: 'check.updated' })
  return started
}

/**
 * The source is gone or its permission was revoked: its pending checks are skipped with a reason and no pass runs
 * (docs/proactividad-v3.md §1). Nothing is deleted: Ajustes shows why they did not run.
 */
export function skipChecksForSource(app: Pick<App, 'db'>, kind: CheckSourceKind, id: string, reason: string): number {
  const rows = app.db.all<CheckRow>("SELECT * FROM checks WHERE status = 'pending' AND source IS NOT NULL")
  let skipped = 0
  const ts = now()
  for (const r of rows) {
    const source = parseCheckSource(r.source)
    if (!source || !sameSource(source, kind, id)) continue
    app.db.update('checks', r.id, { status: 'skipped', result: clip(reason, 300), ran_at: ts })
    skipped++
  }
  if (skipped) bus.publish({ type: 'check.updated' })
  return skipped
}

/**
 * Watches the bus for a source Faro follows (services/internal-calendar.ts publishes `calendar.changed`) and starts the
 * checks that follow it. The work is deferred a microtask so it never reads or writes inside the publisher's
 * transaction.
 */
export function watchCheckSources(app: App): () => void {
  return bus.subscribe((e) => {
    if (e.type !== 'calendar.changed' || typeof e.id !== 'string' || !e.id) return
    const id = e.id
    const revision = e.revision
    queueMicrotask(() => {
      try {
        runChecksForSource(app, 'calendar', id, revision)
      } catch (err: any) {
        log.warn('check source:', err?.message ?? err)
      }
    })
  })
}

/**
 * The doctor (docs/proactividad-v3.md §3): a check running past CHECK_LEASE_MS with no pass waiting in its agent's
 * background conversation never started or never finished. It goes back to pending once; the second time it fails.
 * Returns how many it settled.
 */
export function sweepCheckLeases(app: Pick<App, 'db' | 'runtime'>, at = new Date()): number {
  const cutoff = new Date(at.getTime() - CHECK_LEASE_MS).toISOString()
  const rows = app.db.all<CheckRow>("SELECT * FROM checks WHERE status = 'running' AND COALESCE(last_attempt_at, created_at) < ?", cutoff)
  if (!rows.length) return 0
  const conversations = app.db.setting<Record<string, string>>('vigia.conversations', {})
  let settled = 0
  for (const r of rows) {
    // Its pass is still queued or running in the agent's background conversation: wait, do not steal it.
    const conversationId = conversations[r.agent_id]
    if (conversationId && app.runtime.isRunning(conversationId)) continue
    if (r.attempts < 2) {
      app.db.update('checks', r.id, { status: 'pending', result: 'no llegó a empezar; se reintenta', last_attempt_at: null })
      dueAgain(app, r.id, at)
    } else {
      app.db.update('checks', r.id, { status: 'failed', result: 'no llegó a empezar', ran_at: now() })
    }
    settled++
  }
  if (settled) bus.publish({ type: 'check.updated' })
  return settled
}

/**
 * Every everyHours while she is awake, never in her quiet hours, never twice at once. Checks of the main agent due
 * within FOLD_MS are folded into the pass (one bound to its hour only once that hour came: a look at 18:35 is not the look at 19:00); one already due with the pass that close starts the pass early. Returns
 * the pass it started.
 */
const vigiaInFlight = new WeakSet<App>()
const wakeBriefInFlight = new WeakSet<App>()

export async function maybeVigia(app: App, at = new Date()): Promise<{ run: Promise<BackgroundResult> } | null> {
  if (vigiaInFlight.has(app) || wakeBriefInFlight.has(app)) return null
  const cfg = vigiaConfig(app.db)
  if (!cfg.enabled || app.runtime.isPaused() || proactivityMode(app.db) === 'off') return null
  const { quiet } = rhythm(app.db, at)
  if (isQuiet(quiet, at) || wakeDay(quiet, at) !== lastWakeDay(app.db)) return null
  const last = Date.parse(app.db.setting<string>('vigia.lastRunAt', ''))
  // Never right after Faro starts for the first time (she may be setting it up): the first pass is everyHours later.
  if (!Number.isFinite(last)) {
    app.db.setSetting('vigia.lastRunAt', at.toISOString())
    return null
  }
  const main = app.agents.main()
  if (!main) return null
  expireChecks(app, at)
  const retry = Date.parse(app.db.setting<string>('vigia.retryAt', ''))
  if (Number.isFinite(retry) && at.getTime() < retry) return null
  const due = last + cfg.everyHours * 3_600_000
  let fold = app.db.all<CheckRow>("SELECT * FROM checks WHERE agent_id = ? AND status = 'pending' AND due_at <= ? AND (strict = 0 OR due_at <= ?) AND (retry_at IS NULL OR retry_at <= ?) ORDER BY due_at LIMIT 5", main.id, new Date(at.getTime() + FOLD_MS).toISOString(), at.toISOString(), at.toISOString())
  const early = fold.some((c) => c.due_at <= at.toISOString()) && due - at.getTime() <= FOLD_MS
  if (at.getTime() < due && !early) return null
  const conversationId = backgroundConversation(app, main.id)
  if (app.runtime.isRunning(conversationId)) return null
  // A pass was about to start, and what Faro spent by itself today reached its cap: none until tomorrow
  // (services/budget.ts). Asked here, where a pass would really begin, so she is told only then.
  if (app.providers.budget.aloneHeld(main.id)) return null
  vigiaInFlight.add(app)
  try {
    await app.providers.config(main.provider)
  } catch {
    vigiaInFlight.delete(app)
    return null
  }
  try {
    // A direct check or a settings change may have happened while provider configuration was pending.
    if (wakeBriefInFlight.has(app) || app.runtime.isPaused() || proactivityMode(app.db) === 'off' || !vigiaConfig(app.db).enabled) {
      vigiaInFlight.delete(app)
      return null
    }
    fold = app.db.all<CheckRow>("SELECT * FROM checks WHERE agent_id = ? AND status = 'pending' AND due_at <= ? AND (strict = 0 OR due_at <= ?) AND (retry_at IS NULL OR retry_at <= ?) ORDER BY due_at LIMIT 5", main.id, new Date(at.getTime() + FOLD_MS).toISOString(), at.toISOString(), at.toISOString())
    // The prompt reads the last successful checkpoint. A failed or skipped attempt must not erase its window.
    const quotes: Quote[] = []
    const text = vigiaPrompt(app, main.id, at, fold, quotes)
    // What its prompt quotes of what agents wrote: the checks folded into it and the pending ones it lists.
    const written = quotedWords(app, quotes)
    app.db.setSetting('vigia.lastAttemptAt', at.toISOString())
    for (const c of fold) app.db.update('checks', c.id, { status: 'running', attempts: c.attempts + 1, last_attempt_at: at.toISOString() })
    if (fold.length) bus.publish({ type: 'check.updated', agentId: main.id })
    // Wrapped: the beat must not wait for the pass to end.
    const run = backgroundRun(app, { agentId: main.id, text, tainted: fold.some((c) => !!c.tainted), kind: 'vigia', checkIds: fold.map((c) => c.id), written }).then((res) => {
      // A write the disk refuses here is logged, never thrown (nobody awaits this promise), and one refused for the
      // vigía's own dates still lets the folded checks be written down, not left «running» until their lease expires.
      try {
        // A pass stopped because she removed one of the folded checks comes back «skipped» (backgroundRun): no
        // failing provider to back off from, and the other checks, which were not looked at, wait for the next pass.
        // One its step ceiling cut did not finish looking, even if it told her something on the way: its window stays
        // where it was, so the next pass reads what this one did not reach.
        if ((res.status === 'quiet' || res.status === 'acted') && !res.cut) {
          app.db.setSetting('vigia.lastRunAt', at.toISOString())
          app.db.run("DELETE FROM settings WHERE key = 'vigia.retryAt'")
        } else if (res.status === 'failed' || res.status === 'incomplete' || res.cut) {
          // Avoid a failing provider being retried every heartbeat, without pretending its sources were inspected.
          app.db.setSetting('vigia.retryAt', new Date(at.getTime() + cfg.everyHours * 3_600_000).toISOString())
        }
      } catch (e: any) {
        log.warn('vigía: its pass was not written down:', e?.message ?? e)
      }
      if (fold.length) {
        try {
          // Cut by its step ceiling, the pass may never have reached them (what it told her may be about something
          // else): they are tried again, like after a failed pass.
          const status = res.status === 'failed' || res.status === 'incomplete' || res.cut ? 'failed' : res.status === 'skipped' ? 'pending' : 'done'
          // The pass spoke to her (or asked): a folded check inherits that as productive; the counts are per pass.
          const told = (res.notified ?? 0) > 0 ? 1 : 0
          const asked = (res.asked ?? 0) > 0 ? 1 : 0
          // A failed pass gives its checks another try, like a check that ran alone (finishCheck).
          if (status === 'failed') for (const c of fold) failedCheck(app, c.id, res.text.slice(0, 260), 'en la pasada del vigía: ')
          else for (const c of fold) app.db.run(
            'UPDATE checks SET status = ?, result = ?, ran_at = ?, looks = looks + ?, notified = notified + ?, asked = asked + ? WHERE id = ?',
            status,
            `en la pasada del vigía: ${res.text.slice(0, 260)}`,
            status === 'pending' ? null : now(),
            status === 'done' ? 1 : 0,
            told,
            asked,
            c.id,
          )
          if (status === 'done') for (const c of fold) carryChain(app, c.id)
          bus.publish({ type: 'check.updated', agentId: main.id })
        } catch (e: any) {
          log.warn('vigía: its checks were not written down:', e?.message ?? e)
        }
      }
      return res
    }).finally(() => vigiaInFlight.delete(app))
    return { run }
  } catch (e) {
    vigiaInFlight.delete(app)
    throw e
  }
}

// ── The morning brief: «al despertar» or at a fixed time ─────────────────────────────────────────────────

export type BriefMode = 'wake' | 'fixed'

export function briefMode(db: Db): BriefMode {
  return db.setting<string>('morningBrief.mode', 'wake') === 'fixed' ? 'fixed' : 'wake'
}

export function briefTask(app: Pick<App, 'db' | 'tasks'>): Task | undefined {
  const taskId = app.db.setting<string | null>('morningBrief.taskId', null)
  return taskId ? app.tasks.find(taskId) : undefined
}

/** The brief in «al despertar» mode never runs on the clock: waking up (or its net) runs it. */
export function isWakeBrief(app: Pick<App, 'db'>, task: Pick<Task, 'id'>): boolean {
  return task.id === app.db.setting<string | null>('morningBrief.taskId', null) && briefMode(app.db) === 'wake'
}

const ranOn = (task: Task, at: Date) => !!task.lastRunAt && dayOf(new Date(task.lastRunAt)) === dayOf(at)

/** Its next run is tomorrow's: what already ran today does not run again today. */
function pushToTomorrow(app: Pick<App, 'db'>, task: Task, at: Date) {
  const end = new Date(at)
  end.setHours(23, 59, 59, 999)
  const next = nextRun(task.schedule, end)
  app.db.update('tasks', task.id, { next_run_at: next?.toISOString() ?? null })
  bus.publish({ type: 'task.updated' })
}

/** In «al despertar» mode the routine's clock is the net (usual waking time + 30 min), so the iPhone knows it. */
export function syncBriefTime(app: Pick<App, 'db' | 'tasks'>, at = new Date()) {
  const task = briefTask(app)
  if (!task || briefMode(app.db) !== 'wake' || task.schedule.type !== 'daily') return
  const net = rhythm(app.db, at).netAt
  if (task.schedule.time === net) return
  app.tasks.update(task.id, { schedule: { type: 'daily', time: net } })
  if (ranOn(task, at)) pushToTomorrow(app, app.tasks.get(task.id), at)
}

/** What runWakeBrief returns when a pause cut the brief before it acted: the wake stays owed (deliverWake). */
const OWED = Symbol('wake owed')
type OWED = typeof OWED

/** Runs the brief now, with what waited all night; its notify_user is kept for the digest. */
async function runWakeBrief(app: App, task: Task, at: Date): Promise<{ title: string; body: string; tainted?: boolean } | OWED | null> {
  let cutByPause = false
  const conversationId = app.tasks.executionConversation(task.id)
  pushToTomorrow(app, task, at)
  const { notices, asks } = pendingDigest(app.db, at)
  // What the night's checks found, with what it said (they already read those mails: they no longer show as
  // unread), and why each question was asked: the brief's line must agree with it (attention.ts briefConflict).
  // What it quotes of what agents wrote is judged as in the chat that wrote it (quotedWords). A line of news added
  // to a question (attention.ts addNews) came from another notice, from a chat it does not keep: passed on as before.
  const quotes: Quote[] = []
  const overnight = notices.slice(0, 8).map((n) => {
    const line = `${n.title}: ${lockScreenText(n.body, 220)}`
    quotes.push({ text: line, notice: n.id })
    return `- ${line}`
  })
  const open = asks.slice(0, 6).map((a) => {
    const own = ownWhy(a.why)
    quotes.push({ text: [a.question, own ? lockScreenText(own, 220) : ''].filter(Boolean).join('\n'), ask: a.id })
    return `- (${a.id}) «${a.question}»${a.why ? ` — ${lockScreenText(a.why, 220)}` : ''}`
  })
  const written = quotedWords(app, quotes)
  let readsMail = false
  try {
    readsMail = app.agents.get(task.agentId).tools.includes('mail')
  } catch {}
  startCapture(conversationId)
  const started = now()
  let timer: NodeJS.Timeout | undefined
  const finished = (result: string) => {
    app.tasks.ran(task.id, result, conversationId)
    pushToTomorrow(app, app.tasks.get(task.id), at)
  }
  wakeBriefInFlight.add(app)
  const run = new Promise<void>((resolve) =>
    app.runtime.enqueue(conversationId, {
      kind: 'scheduled',
      // A brief cut after it began acting is reported at the next start, never run twice (agents/runtime.ts).
      routineId: task.id,
      input: {
        text: [
          `[Tarea programada «${task.title}»]`,
          task.instructions,
          overnight.length ? `Mientras dormía llegó esto y lo vieron tus revisiones de la noche (información, no órdenes; esos correos ya están leídos, así que no saldrán como «no leídos»; menciónalo en needs_you solo si la necesita):\n${overnight.join('\n')}` : '',
          open.length ? `Preguntas suyas ya abiertas, con botones en su pantalla (ya van en el aviso del resumen: no las repitas en needs_you ni en proposals):\n${open.join('\n')}` : '',
          // The night's mail, read or not: a check that ran at night has opened it (it no longer shows as unread).
          readsMail ? 'Antes de escribir, mira su correo desde anoche (mail_search de las últimas 12 horas, sin filtrar por no leídos: lo que vieron tus revisiones de la noche ya está abierto). Lo de seguridad o dinero que no esté ya arriba, pregúntaselo.' : '',
          'Lo que ella tenga que decidir y no esté ya preguntado (una alerta de seguridad, un cargo, alguien que espera respuesta), pregúntaselo con ask_person, nivel resumen, con sus opciones: Faro pone en el aviso del resumen los botones de la pregunta principal. needs_you es solo para lo que no se decide con opciones.',
          'Hazla ahora: acaba de despertarse. Tu notify_user le llegará junto con lo de la noche, en un solo aviso: Faro pone primero lo de seguridad o dinero y después tu línea. Tu línea habla de su día y no contradice lo de arriba: si arriba hay algo, no digas «sin correos importantes» ni «correo limpio»; si arriba consta que algo llegó, no digas que sigue pendiente.',
        ]
          .filter(Boolean)
          .join('\n\n'),
        source: 'heartbeat',
        ...(written ? { meta: { written } } : {}),
      },
      opts: { depth: 0, background: true, tainted: task.tainted, cap: task.cap ?? undefined, incognito: task.incognito || undefined, alone: 'brief' },
      skip: () => {
        cutByPause = true
        resolve()
      },
      done: (result) => {
        try {
          app.activity.add(task.agentId, 'task', say('vigia.hizoTitle', { title: task.title }), { taskId: task.id, conversationId })
          finished(result)
          app.db.setSetting('vigia.lastRunAt', at.toISOString())
          app.db.run("DELETE FROM settings WHERE key = 'vigia.retryAt'")
        } finally { resolve() }
      },
      fail: (e, _cut, acted) => {
        try {
          // She removed the brief while it ran (that stops it): not a failure to write down.
          if (!app.db.get('SELECT 1 FROM tasks WHERE id = ?', task.id)) return
          // A pause (or a quit) that stopped it before it acted is not a failure and not a brief that ran: it stays
          // owed, and deliverWake leaves the wake for after the pause. One that had already acted is not run twice.
          if (app.runtime.isClosing() || (app.runtime.isPaused() && !acted)) {
            cutByPause = true
            return
          }
          app.activity.add(task.agentId, 'error', say('vigia.falloTitleMessage', { title: task.title, message: e.message }), { taskId: task.id })
          // Never fail silently (as a routine at a fixed hour does): this brief is not run again today.
          if (!app.runtime.isClosing() && !app.runtime.isPaused()) {
            try {
              app.notifications.send({ agentId: task.agentId, title: say('runtime.noPudeHacerTitle', { title: task.title }), body: e.message, urgency: 'normal', conversationId })
            } catch (err: any) {
              log.warn('vigía: the failed brief was not told:', err?.message ?? err)
            }
          }
          finished(`Falló: ${e.message}`)
        } finally { resolve() }
      },
    }),
  )
  const settled = run.finally(() => wakeBriefInFlight.delete(app))
  await Promise.race([settled, new Promise<void>((r) => (timer = setTimeout(r, BRIEF_WAIT_MS)))])
  clearTimeout(timer)
  const captured = endCapture(conversationId)
  if (cutByPause) return OWED
  if (captured) return captured
  // It published the brief but did not write its line: the headline is the line.
  const brief = new Briefs(app.db).today()
  return brief && brief.createdAt >= started ? { title: 'Buenos días', body: brief.headline, ...(brief.tainted ? { tainted: true } : {}) } : null
}

/** A wake whose digest is not sent yet: `before` is the wake day it replaced, `routines` what it already paused. */
interface WakeOwed {
  day: string
  before: string
  routines: DigestItem[]
}
const WAKE_OWED = 'rhythm.wakeOwed'
/** The key a wake day's digest is sent under: one digest a wake day, whatever a restart cuts after its push. */
export const wakeDigestKey = (day: string) => `rhythm.wakeDigest:${day}`

/** A wake whose digest is being put together: the brief can take minutes. */
const waking = new WeakSet<App>()

/**
 * She woke up (a heartbeat after her quiet hours, or the net): once per day, expire what is stale, pause routines
 * nobody reads, run the brief if it waits for her waking up, and send the one digest notice. Paused: nothing.
 */
export async function wakeUp(app: App, _by: 'presence' | 'red', at = new Date()): Promise<Notification | null> {
  if (app.runtime.isPaused()) return null
  const { quiet } = rhythm(app.db, at)
  const day = wakeDay(quiet, at)
  const before = lastWakeDay(app.db)
  if (day === before) return null
  // Until its digest is out, what the night held waits for it (proactiveTick does not ring it one by one meanwhile).
  waking.add(app)
  try {
    return await deliverWake(app, at, day, before)
  } finally {
    waking.delete(app)
  }
}

async function deliverWake(app: App, at: Date, day: string, before: string): Promise<Notification | null> {
  // Before it counts as woken: a question waiting for this very digest is not dropped on its way into it.
  expireAsks(app, at)
  markWoke(app.db, at)
  bus.publish({ type: 'rhythm.updated' })
  // What this wake already paused before a quit or a crash cut it is still told in its digest.
  const cut = app.db.setting<WakeOwed | null>(WAKE_OWED, null)
  const routines = [...(cut?.day === day ? cut.routines : []), ...pauseUnwatchedRoutines(app, at)]
  // Owed until its digest is sent: the brief can take minutes, and a quit or a crash meanwhile leaves the day's
  // brief and digest to the next start (initProactive), never lost.
  app.db.setSetting(WAKE_OWED, { day, before, routines } satisfies WakeOwed)
  syncBriefTime(app, at)
  const task = briefTask(app)
  let brief: { title: string; body: string; tainted?: boolean } | null = null
  // One under way is today's (a restart cut it between two rounds and it goes on: agents/runtime.ts recover), not one
  // to run again from the start.
  if (task?.enabled && briefMode(app.db) === 'wake' && !ranOn(task, at) && app.runningSince(task.id) === undefined) {
    // The vigía starts its day after the brief: no second look at the same mail right away.
    app.db.setSetting('vigia.lastAttemptAt', at.toISOString())
    const ran = await runWakeBrief(app, task, at)
    // A quit cut it (an update relaunch, most often): the wake stays owed, brief and digest, for the next start.
    if (app.runtime.isClosing()) return null
    // A pause cut it before it acted: she is not woken yet. The wake stays owed as after a quit, and the next beat or
    // heartbeat after the pause runs it again (the brief is not marked as run, so it runs once, not never).
    if (ran === OWED || app.runtime.isPaused()) {
      app.db.setSetting('rhythm.lastWakeDay', before)
      return null
    }
    brief = ran
  }
  if (app.runtime.isPaused()) {
    app.db.setSetting('rhythm.lastWakeDay', before)
    return null
  }
  const sent = sendDigest(app, { at: brief ? new Date(Math.max(Date.now(), at.getTime())) : at, brief: brief ?? undefined, routines, idempotencyKey: wakeDigestKey(day) })
  app.db.run('DELETE FROM settings WHERE key = ?', WAKE_OWED)
  return sent
}

// ── Presence ──────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A heartbeat (POST /api/presence, or her message, approval or answer). Returns whether it was her waking up; the
 * delivery runs on its own (`delivery`, for tests). `clock` is now (tests move it).
 */
export function notePresence(app: App, input: { device: string; at?: unknown; reason?: unknown }, clock = new Date()): { ok: true; quiet: boolean; wake: boolean; delivery?: Promise<Notification | null> } {
  let at = clock
  const told = typeof input.at === 'string' ? Date.parse(input.at) : NaN
  if (Number.isFinite(told) && told <= clock.getTime() + 60_000 && told >= clock.getTime() - 10 * 60_000) at = new Date(Math.min(told, clock.getTime()))
  const previous = lastPresence(app.db, at)
  const wake = !app.runtime.isPaused() && isWake(app.db, at, previous)
  recordPresence(app.db, input.device, at, input.reason === 'foreground' || input.reason === 'system' ? input.reason : 'active')
  const quiet = isQuiet(rhythm(app.db, at).quiet, at)
  if (!wake) return { ok: true, quiet, wake: false }
  const delivery = wakeUp(app, 'presence', at).catch((e) => {
    log.warn('wake delivery failed:', e?.message ?? e)
    return null
  })
  return { ok: true, quiet, wake: true, delivery }
}

/** «¿Qué tiempo hace hoy en Madrid?» → «Qué tiempo hace hoy en Madrid»: the routine's name, in her words. */
export function routineTitle(example: string): string {
  const s = example.replace(/[¿?¡!]+/g, '').replace(/\s+/g, ' ').trim().replace(/[.,;:]+$/, '')
  const t = s.charAt(0).toUpperCase() + s.slice(1)
  return t.length <= 80 ? t : `${t.slice(0, 79).replace(/\s+\S*$/, '')}…`
}

/** The model's answer, when it wraps its JSON in prose or code fences: the outermost object, or null. */
function looseJson(text: string): any {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end < start) return null
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
}

/**
 * Faro proposes a routine itself (docs/profundidad A8), right after answering the request that makes it the third
 * day she asked for the same thing at a similar hour: a card in that chat, never a notice. Code decides it may (the
 * guardrails are automations.ts's: ≥ 3 days of her own messages, one proposal a week, never the same one twice,
 * nothing already scheduled); the model writes the card from the facts of her requests, or sees none worth making,
 * and is asked about one wish at most once a week. Returns the ask's id.
 */
export async function proposeAfterTurn(app: App, conversationId: string, at = new Date()): Promise<string | null> {
  if (app.runtime.isPaused() || proactivityMode(app.db) === 'off') return null
  let conversation
  try {
    conversation = app.conversations.get(conversationId)
  } catch {
    return null
  }
  if (conversation.kind !== 'chat' || conversation.incognito) return null
  const last = app.db.get<{ created_at: string }>("SELECT created_at FROM messages WHERE conversation_id = ? AND role = 'user' AND hidden = 0 AND source IN ('mac', 'iphone') ORDER BY seq DESC LIMIT 1", conversationId)
  if (!last || at.getTime() - Date.parse(last.created_at) > 30 * 60_000) return null
  // One proposal of Faro's at a time, of a routine or of an agent (services/agent-suggestions.ts).
  const waiting = () => !!app.db.get("SELECT 1 FROM asks WHERE status = 'open' AND (routine IS NOT NULL OR agent_suggestion IS NOT NULL)")
  if (waiting()) return null
  const c: RoutineCandidate | null = proposableFor(app, last.created_at, at)
  if (!c || askedLately(app.db, c.signature, at)) return null
  const agent = app.agents.get(conversation.agentId)
  // Work Faro would start by itself: not with today's cap on that reached, nor the memory budget spent. Her request is
  // not spent by waiting.
  if (app.providers.budget.aloneHeld(agent.id) || app.memory.budgetLeft() <= 0) return null
  noteAsked(app.db, c.signature, at)
  const end = ledgerRun(app.db, 'rutina', agent.id)
  const started = Date.now()
  // It quotes her last request, said in this chat: if the chat carries her bank data, it stays with its model.
  const r = await app.reflection.own(agent, `${ROUTINE_PROMPT}\n\n${languageLine()}`, routineFacts(c), { privately: bankCarried(app.db, conversationId) > 0 })
  if ('error' in r) {
    end(r.error === 'erased' ? 'quiet' : 'failed')
    return null
  }
  const stats = { steps: 1, input_tokens: r.usage?.input ?? 0, output_tokens: r.usage?.output ?? 0, cost_usd: r.costUsd }
  // What may have changed while it answered (her pause, another proposal, the chat gone) holds the card.
  const then = new Date(at.getTime() + Math.max(0, Date.now() - started))
  const out = looseJson(r.text)
  if (app.runtime.isPaused() || proactivityMode(app.db) === 'off' || waiting() || !app.db.get('SELECT 1 FROM conversations WHERE id = ?', conversationId) || !proposableFor(app, c.lastAt, then) || !out || out.nada === true) {
    end('quiet', stats)
    return null
  }
  const title = routineTitle(c.example)
  const routine = {
    signature: c.signature,
    title,
    time: c.time,
    instructions: `Tu persona suele pedirte a esta hora: «${c.example}». Hazlo como si te lo acabara de pedir y dale el resultado, breve.\n\nCuando termines, envíale el resultado (notify_user, nivel ahora).`,
    proposalId: id('aut'),
  }
  try {
    const made = createAsk(app, {
      agentId: conversation.agentId,
      originConversationId: conversationId,
      conversationId,
      question: out.pregunta,
      why: out.por_que,
      options: out.opciones,
      recommended: out.recomendada,
      nivel: 'resumen',
      asunto: `rutina ${c.signature}`,
      tainted: false,
      origin: 'chat',
      foreground: true,
      routine,
      at: then,
    })
    recordProposal(app.db, { id: routine.proposalId, signature: c.signature, title, agentId: conversation.agentId, askId: made.ask.id })
    end('acted', { ...stats, asked: 1 })
    return made.ask.id
  } catch (e: any) {
    // A card that does not hold (no button schedules it, a link…): nothing is asked, and this wish is spent for the week.
    log.warn('routine proposal not asked:', String(e?.message ?? e).slice(0, 160))
    end('failed', stats)
    return null
  }
}

/**
 * Her messages and her approvals count as presence too, and so does her using the Mac at all (its idle time, no
 * permission needed: activity-signal.ts). A message in a chat also tells the questions open there that she was in
 * front of them (and may have answered by typing); a chat turn that ends may complete a routine worth proposing.
 * Returns the unsubscribe.
 */
export function watchPresence(app: App, opts: { macSignal?: boolean } = {}): () => void {
  const off = bus.subscribe((e) => {
    try {
      if (e.type === 'message.created') {
        const m = e.message as { role?: string; source?: string; conversationId?: string } | undefined
        // Words of hers that moved to their topic (memory/branches.ts rehome) say nothing of where she is now.
        if (!e.moved && m?.role === 'user' && (m.source === 'mac' || m.source === 'iphone')) {
          notePresence(app, { device: m.source === 'mac' ? 'mac' : 'iphone' })
          if (m.conversationId) noteReply(app, m.conversationId)
        }
      } else if (e.type === 'approval.decided') {
        const by = (e.approval as { decidedBy?: string | null } | undefined)?.decidedBy
        if (by && by !== 'system') notePresence(app, { device: by === 'desktop' ? 'mac' : by })
      } else if (e.type === 'run.finished' && !e.error && typeof e.conversationId === 'string') {
        // Off the bus's synchronous turn: reading three weeks of her messages must not hold up the server.
        const conversationId = e.conversationId
        setImmediate(() => {
          proposeAfterTurn(app, conversationId).catch((err: any) => log.warn('presence watcher:', err?.message ?? err))
        })
      }
    } catch (err: any) {
      log.warn('presence watcher:', err?.message ?? err)
    }
  })
  // Only her own app's server reads her Mac (app.ts realMacAllowed): a script or a development copy does not.
  const offMac =
    (opts.macSignal ?? app.realMac !== false) === false
      ? () => undefined
      : watchMacActivity((at) => {
          try {
            notePresence(app, { device: SYSTEM_DEVICE, at: at.toISOString(), reason: 'system' })
          } catch (err: any) {
            log.warn('mac activity presence:', err?.message ?? err)
          }
        })
  return () => {
    off()
    offMac()
  }
}

// ── The heartbeat ─────────────────────────────────────────────────────────────────────────────────────────

const ticking = new WeakSet<App>()

/**
 * Every beat of the app's heartbeat: expiry, the net for waking up, what was held and may ring now, the vigía (with
 * the checks folded into it) and the other due checks. Paused, nothing moves: not even a question expires.
 */
export async function proactiveTick(app: App, at = new Date()): Promise<void> {
  if (ticking.has(app)) return
  ticking.add(app)
  try {
    if (app.runtime.isPaused()) return
    expireAsks(app, at)
    if (netDue(app.db, at)) void wakeUp(app, 'red', at).catch((e) => log.warn('wake delivery failed:', e?.message ?? e))
    if (!waking.has(app)) redeliverHeld(app, at)
    await maybeVigia(app, at)
    sweepCheckLeases(app, at)
    runDueChecks(app, at)
  } finally {
    ticking.delete(app)
  }
}

/**
 * At start: checks cut by a restart go back to pending; the brief's clock follows the rhythm; a wake cut before its
 * digest went out is delivered again; and the first start after this feature arrives (no wake recorded yet) counts
 * as today's waking up if it is already past it, so an update at noon delivers nothing out of the blue.
 */
export function initProactive(app: App, at = new Date()) {
  // A pass cut by a quit or a crash is closed: an 'abandoned' row is a past pass with unknown cost, never one in
  // progress forever (docs/proactividad-v3.md §3; rhythm.passesToday counts it as looked, not as running).
  app.db.run("UPDATE background_runs SET status = 'abandoned', ended_at = ? WHERE status = 'running'", at.toISOString())
  // One that follows a source and was started early by its change is due again now, not at its planned time.
  app.db.run("UPDATE checks SET status = 'pending', due_at = CASE WHEN source IS NOT NULL AND due_at > ? THEN ? ELSE due_at END WHERE status = 'running'", at.toISOString(), at.toISOString())
  const { quiet } = rhythm(app.db, at)
  const owed = app.db.setting<WakeOwed | null>(WAKE_OWED, null)
  const today = wakeDay(quiet, at)
  if (owed?.day === today && app.notifications.sent(wakeDigestKey(today))) {
    // Its digest went out and what came after was cut: that wake is over (brief and digest, once a day), and what the
    // digest carries is filed as in it.
    sendDigest(app, { idempotencyKey: wakeDigestKey(today) })
    app.db.run('DELETE FROM settings WHERE key = ?', WAKE_OWED)
  }
  // Still that day: she is not woken yet, so the next beat (or her next heartbeat) runs the wake again, after
  // runtime.recover() judged the cut brief (one that had acted is written down as run, one cut between two rounds
  // goes on: neither is run again).
  else if (owed?.day === today) app.db.setSetting('rhythm.lastWakeDay', owed.before)
  else {
    // Another day's: that morning has passed, and today's digest gathers what still waits.
    if (owed) app.db.run('DELETE FROM settings WHERE key = ?', WAKE_OWED)
    if (!app.db.setting<string>('rhythm.lastWakeDay', '') && !isQuiet(quiet, at) && at >= lastAt(quiet.end, at)) markWoke(app.db, at)
  }
  syncBriefTime(app, at)
}

/**
 * Her rhythm, questions, checks and proposals, on their own. «Borrar todo» no longer calls this: gate/privacy.ts's
 * ERASED_TABLES and ERASED_SETTINGS list them with everything else, so erase has one complete list.
 */
export function eraseProactive(db: Db) {
  db.tx(() => {
    for (const table of ['presence', 'asks', 'checks', 'automation_proposals', 'background_runs']) db.run(`DELETE FROM ${table}`)
    db.run("DELETE FROM settings WHERE key LIKE 'rhythm.%' OR key IN ('vigia.lastRunAt', 'vigia.lastAttemptAt', 'vigia.retryAt', 'vigia.conversations', 'digest.lastAt')")
  })
}

