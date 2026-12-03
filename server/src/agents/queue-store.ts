import type { Db } from '../db.ts'
import { id, log, now, parseJson } from '../util.ts'
import type { Input } from './runtime.ts'

/*
 * What waits in a conversation's queue, on disk (table run_queue; docs/jueces/20): a quit, an update relaunch or a
 * crash never drops her messages, a result coming back or a step she approved without a trace. agents/runtime.ts
 * writes here as items are queued, start and end, and replays it at the next start (Runtime.recover):
 *
 * - queued: it never started, so it runs then (a message of hers older than STALE_PERSON_MS is kept and answered
 *   with a note instead: running it a day late could surprise her).
 * - running: the turn was cut. It is never re-run from scratch: the person sees «Se interrumpió», the cut call says
 *   whether something outside Faro was under way (`acting`), and a routine that had acted (`acted`) is reported as
 *   uncertain instead of running again. One whose earlier round acted before the step ceiling (`actedBefore`, even
 *   still queued) goes on where it was if this round had not acted yet, as her own work does.
 *
 * Delegated tasks are not kept here: their own table already survives restarts (agents/dispatch.ts recover()).
 * Approved steps are kept on their approval row (`step`, `step_state`), since that is where her yes lives.
 */

/** A message of hers that waited longer than this when Faro stopped is not run on its own at the next start. */
export const STALE_PERSON_MS = 12 * 3_600_000

export type KeptKind = 'person' | 'resume' | 'approved' | 'scheduled'
const KEPT = new Set<string>(['person', 'resume', 'approved', 'scheduled'])

export interface QueueOpts {
  /** Whether a restored delegation-thread answer is forwarded to its requester. */
  passOn?: boolean
  depth: number
  /** The original authenticated instruction; hidden continuation text never becomes authority. */
  humanMessageId?: string
  /** Stable across step-limit continuations, persistence and recovery; never retry an uncertain charge. */
  paymentIntentId?: string
  /** The turn read a correction that invalidates its original instruction even after recovery. */
  instructionRevoked?: boolean
  background?: boolean
  tainted?: boolean
  cap?: string[]
  /** It works on something written in an incognito chat (a routine scheduled there). */
  incognito?: boolean
  /** A long task's continuation after the step ceiling: which round it is (runtime.ts, MAX_ROUNDS). */
  round?: number
  /** An earlier round acted outside Faro (this row's `acted` only counts its own): cut, a routine goes on, never from scratch. */
  actedBefore?: boolean
  /** Part of something Faro started by itself: what (runtime.ts RunOptions.alone). Kept across a restart. */
  alone?: import('../services/vigia.ts').UnattendedKind
}

export interface QueueRow {
  id: string
  conversationId: string
  kind: KeptKind
  input: Input
  opts: QueueOpts
  routineId: string | null
  approvals: string[]
  state: 'queued' | 'running'
  /** The step that was running outside Faro when the turn was cut (its title), if any. */
  acting: string | null
  /** Some step of this item acted outside Faro (tier ≥ 1). */
  acted: boolean
  startedAt: string | null
  createdAt: string
}

/** What an approved step needs to run again after a restart (the action itself is on the approval row). */
export interface StepRecord {
  incognito?: boolean
  tool: string
  humanMessageId?: string
  paymentIntentId?: string
  args: unknown
  key: string
  depth: number
  background: boolean
  /** The turn that asked was part of something Faro started by itself (ToolContext.alone). */
  alone?: boolean
  tainted: boolean
  /** The turn that asked had outside content since her words (ToolContext.readOutside): the step runs knowing it. */
  readOutside?: boolean
  cap: string[] | null
  /** The page it was asked on (browser steps): an approved step whose window moved on goes back there first. */
  url?: string
}

export interface StepRow {
  approvalId: string
  conversationId: string | null
  agentId: string
  title: string
  status: string
  decidedBy: string | null
  decidedAt: string | null
  stepState: 'asked' | 'queued' | 'running'
  step: StepRecord
  action: string
  expiresAt: string
  createdAt: string
}

/**
 * Bookkeeping never breaks the queue: if the disk refuses a write, the item still runs in memory (and is simply
 * not recoverable after a crash), and the failure is logged once per kind of write.
 */
export class QueueStore {
  private db: Db
  private warned = new Set<string>()

  constructor(db: Db) {
    this.db = db
  }

  private safely<T>(what: string, work: () => T): T | undefined {
    try {
      return work()
    } catch (e: any) {
      if (!/database is not open/.test(String(e?.message)) && !this.warned.has(what)) {
        this.warned.add(what)
        log.warn(`queue: no pude guardar (${what}):`, e?.message ?? e)
      }
      return undefined
    }
  }

  static kept(kind: string | undefined): kind is KeptKind {
    return !!kind && KEPT.has(kind)
  }

  add(conversationId: string, item: { kind?: string; input: Input; opts: Partial<QueueOpts>; routineId?: string; approved?: { approvalId: string }[] }): string | undefined {
    if (!QueueStore.kept(item.kind)) return undefined
    const rowId = id('rq')
    return this.safely('add', () => {
      this.db.insert('run_queue', {
        id: rowId,
        conversation_id: conversationId,
        kind: item.kind!,
        input: JSON.stringify(item.input),
        opts: JSON.stringify(pickOpts(item.opts)),
        routine_id: item.routineId ?? null,
        approvals: item.approved ? JSON.stringify(item.approved.map((s) => s.approvalId)) : null,
        created_at: now(),
      })
      return rowId
    })
  }

  update(rowId: string | undefined, patch: { input?: Input; opts?: Partial<QueueOpts>; approvals?: string[] }) {
    if (!rowId) return
    this.safely('update', () =>
      this.db.update('run_queue', rowId, {
        input: patch.input ? JSON.stringify(patch.input) : undefined,
        opts: patch.opts ? JSON.stringify(pickOpts(patch.opts)) : undefined,
        approvals: patch.approvals ? JSON.stringify(patch.approvals) : undefined,
      }),
    )
  }

  bindResearch(rowId: string, messageSeq: number, callId: string) {
    // A forget can redact a running input. Add only the reference to the live row.
    this.safely('bind research', () => this.db.run(
      "UPDATE run_queue SET input = json_set(input, '$.pendingResearch', json_object('messageSeq', ?, 'callId', ?)) WHERE id = ?",
      messageSeq, callId, rowId,
    ))
  }

  /** Part of takeIn's transaction. A failed write must roll back the message's read receipt as well. */
  revokeInstruction(rowId: string) {
    const result = this.db.run(`UPDATE run_queue SET opts = json_set(json_remove(opts, '$.humanMessageId', '$.paymentIntentId'), '$.instructionRevoked', json('true')) WHERE id = ?`, rowId)
    if (!result.changes) throw new Error('The queue item is missing')
  }

  /** What the row holds now: a forget rewrites it while the item waits (memory/forget.ts), so it is read again just before it runs. */
  input(rowId: string | undefined): Input | undefined {
    if (!rowId) return undefined
    return this.safely('read input', () => {
      const row = this.db.get<{ input: string }>('SELECT input FROM run_queue WHERE id = ?', rowId)
      return row ? parseJson<Input | undefined>(row.input, undefined) : undefined
    })
  }

  started(rowId: string | undefined) {
    if (rowId) this.safely('start', () => this.db.run("UPDATE run_queue SET state = 'running', started_at = ? WHERE id = ?", now(), rowId))
  }

  /** A step outside Faro starts (its title) or ends (null). */
  acting(rowId: string | undefined, title: string | null) {
    if (!rowId) return
    this.safely('acting', () =>
      title === null ? this.db.run('UPDATE run_queue SET acting = NULL WHERE id = ?', rowId) : this.db.run('UPDATE run_queue SET acting = ?, acted = 1 WHERE id = ?', title.slice(0, 300), rowId),
    )
  }

  remove(rowId: string | undefined) {
    if (rowId) this.safely('remove', () => this.db.run('DELETE FROM run_queue WHERE id = ?', rowId))
  }

  /**
   * Atomically coalesces multiple queued rows into a single kept running row on disk (removing the
   * absorbed `dropIds` in one transaction so a crash never replays or double-processes the burst).
   */
  coalesce(keepId: string | undefined, dropIds: (string | undefined)[], patch?: { input?: Input; opts?: Partial<QueueOpts> }) {
    const drops = dropIds.filter((x): x is string => !!x && x !== keepId)
    if (!keepId && !drops.length) return
    this.safely('coalesce', () =>
      this.db.tx(() => {
        if (keepId) {
          this.db.run("UPDATE run_queue SET state = 'running', started_at = COALESCE(started_at, ?) WHERE id = ?", now(), keepId)
          if (patch && (patch.input || patch.opts)) {
            this.db.update('run_queue', keepId, {
              input: patch.input ? JSON.stringify(patch.input) : undefined,
              opts: patch.opts ? JSON.stringify(pickOpts(patch.opts)) : undefined,
            })
          }
        }
        for (const dropId of drops) this.db.run('DELETE FROM run_queue WHERE id = ?', dropId)
      }),
    )
  }

  all(): QueueRow[] {
    return (
      this.safely('read', () =>
        this.db.all('SELECT * FROM run_queue ORDER BY created_at, rowid').map((r) => ({
          id: r.id,
          conversationId: r.conversation_id,
          kind: r.kind,
          input: parseJson<Input>(r.input, { text: '', source: 'app' }),
          opts: { depth: 0, ...parseJson<Partial<QueueOpts>>(r.opts, {}) },
          routineId: r.routine_id ?? null,
          approvals: parseJson<string[]>(r.approvals, []),
          state: r.state,
          acting: r.acting ?? null,
          acted: !!r.acted,
          startedAt: r.started_at ?? null,
          createdAt: r.created_at,
        })),
      ) ?? []
    )
  }

  clear() {
    this.safely('clear', () => this.db.run('DELETE FROM run_queue'))
  }

  // ── Approved steps, on their approval row ──

  stepAsked(approvalId: string, step: StepRecord) {
    this.safely('step', () => this.db.run("UPDATE approvals SET step = ?, step_state = 'asked' WHERE id = ?", JSON.stringify(step), approvalId))
  }

  stepState(approvalId: string, state: 'asked' | 'queued' | 'running' | 'done' | 'dropped') {
    this.safely('step', () => this.db.run('UPDATE approvals SET step_state = ? WHERE id = ? AND step IS NOT NULL', state, approvalId))
  }

  /** Steps not yet done when the previous process ended, in the order they were asked. */
  openSteps(): StepRow[] {
    return (
      this.safely('read steps', () =>
        this.db
          .all("SELECT * FROM approvals WHERE step IS NOT NULL AND step_state IN ('asked', 'queued', 'running') ORDER BY created_at, rowid")
          .map(stepRow),
      ) ?? []
    )
  }
}

function stepRow(r: any): StepRow {
  return {
    approvalId: r.id,
    conversationId: r.conversation_id,
    agentId: r.agent_id,
    title: r.title,
    status: r.status,
    decidedBy: r.decided_by,
    decidedAt: r.decided_at ?? null,
    stepState: r.step_state,
    step: parseJson<StepRecord>(r.step, { tool: r.tool, args: {}, key: '', depth: 0, background: false, tainted: false, cap: null }),
    action: r.action,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
  }
}

function pickOpts(o: Partial<QueueOpts>): QueueOpts {
  return { depth: o.depth ?? 0, ...(o.passOn !== undefined ? { passOn: o.passOn } : {}), ...(o.humanMessageId ? { humanMessageId: o.humanMessageId } : {}), ...(o.paymentIntentId ? { paymentIntentId: o.paymentIntentId } : {}), ...(o.instructionRevoked ? { instructionRevoked: true } : {}), ...(o.background ? { background: true } : {}), ...(o.tainted ? { tainted: true } : {}), ...(o.cap ? { cap: o.cap } : {}), ...(o.incognito ? { incognito: true } : {}), ...(o.round ? { round: o.round } : {}), ...(o.actedBefore ? { actedBefore: true } : {}), ...(o.alone ? { alone: o.alone } : {}) }
}
