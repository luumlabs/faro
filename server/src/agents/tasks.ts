import type { App } from '../app.ts'
import type { Usage } from '../providers/types.ts'
import { bus } from '../bus.ts'
import { id, now, parseJson, sha256, UserError } from '../util.ts'
import { bankLevel, mayReceiveBank } from '../services/bank-context.ts'

/** What may wait in an agent's inbox: notes to it, and the replies and errors of its own tasks. */
const INBOX = "(task_id IS NULL OR (type IN ('reply','error') AND task_id IN (SELECT id FROM agent_tasks WHERE requester_agent_id = ?)))"

/** The most of her bank data an agent may receive now (services/bank-context.ts mayReceiveBank: only the main agent). */
const receivable = (app: Pick<App, 'db'>, agentId: string) => (mayReceiveBank(app, agentId, 2) ? 2 : mayReceiveBank(app, agentId, 1) ? 1 : 0)

/*
 * Durable delegated work (docs/jueces/13 §3), shaped like A2A: a thread per pair of agents (its own working
 * conversation, so the cached prefix keeps growing), tasks with states, a typed mailbox and artifacts.
 *
 *   submitted → working ⇄ input-required → completed | failed | canceled | rejected
 *
 * A `failed` task carries an outcome: error, budget, stalled or uncertain (it had started acting when Faro
 * stopped; it is never run again on its own). This file is the data; agents/dispatch.ts runs it.
 */

export type TaskState = 'submitted' | 'working' | 'input-required' | 'completed' | 'failed' | 'canceled' | 'rejected'
export type Outcome = 'error' | 'budget' | 'stalled' | 'uncertain'
export type OnDone = 'resume' | 'inbox' | 'person'
export type MessageType = 'request' | 'reply' | 'inform' | 'progress' | 'input-request' | 'input-reply' | 'handoff' | 'cancel' | 'error'

export const OPEN_STATES: readonly TaskState[] = ['submitted', 'working', 'input-required']
export const FINAL_STATES: readonly TaskState[] = ['completed', 'failed', 'canceled', 'rejected']

/** Messages one task may carry (requests, questions, answers, progress). */
export const MAX_TASK_MESSAGES = 30
/** What reaches a model's context of a result; the rest stays as an artifact. */
export const RESULT_CHARS = 4000

export interface TaskUsage {
  input: number
  cachedInput: number
  output: number
  /** Spent by this task and everything below it. */
  usd: number
  steps: number
  /** Times a result was sent back for not matching response_schema. */
  schemaRetries: number
  /** What this task's OWN model calls cost, by local day (YYYY-MM-DD, the last few days): what the worker's daily budget counts. */
  days?: Record<string, number>
}

const DAYS_KEPT = 7
const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

export interface AgentTask {
  id: string
  threadId: string
  parentId: string | null
  rootId: string
  requesterAgentId: string
  workerAgentId: string
  originConversationId: string | null
  originRunId: string | null
  boardId: string | null
  title: string
  instructions: string
  responseSchema: Record<string, unknown> | null
  state: TaskState
  outcome: Outcome | null
  mode: 'await' | 'notify'
  onDone: OnDone
  priority: number
  depth: number
  /** Agents above the worker, root requester first. */
  chain: string[]
  /** Tool groups the worker may use here: cap(parent) ∩ groups(worker). */
  cap: string[]
  tainted: boolean
  /** Asked from an incognito chat (or below such a task): nothing of its work is kept (no skills learned). */
  incognito: boolean
  /**
   * Her bank data it carries (services/bank-context.ts): what the conversation that asked for it carried, raised by
   * what its worker's conversation carried when it answered. Only an agent with that access receives either.
   */
  bank: number
  /** What asked for it was part of something Faro started by itself (or a task below one that was), not her. */
  unattended: boolean
  effectStarted: boolean
  budgetUsd: number
  usage: TaskUsage
  attempts: number
  dedupeKey: string
  deadlineAt: string | null
  result: string | null
  resultData: unknown
  error: string | null
  deliveredAt: string | null
  createdAt: string
  updatedAt: string
  finishedAt: string | null
}

export interface AgentMessage {
  seq: number
  id: string
  taskId: string | null
  fromAgentId: string | null
  toAgentId: string | null
  type: MessageType
  body: string
  data: unknown
  artifacts: string[]
  tainted: boolean
  /** Written in (or for a task from) an incognito chat. */
  incognito: boolean
  /** Her bank data it carries: what its task, or the conversation it was written in, carried. */
  bank: number
  deliveredAt: string | null
  createdAt: string
}

export interface Artifact {
  id: string
  taskId: string | null
  agentId: string
  name: string
  mime: string
  size: number
  tainted: boolean
  /** Her bank data it carries, as its task (or its author's conversation) did. */
  bank: number
  createdAt: string
}

export interface Thread {
  id: string
  requesterAgentId: string
  workerAgentId: string
  conversationId: string | null
  paused: boolean
  createdAt: string
  updatedAt: string
}

const EMPTY_USAGE: TaskUsage = { input: 0, cachedInput: 0, output: 0, usd: 0, steps: 0, schemaRetries: 0 }

function toTask(r: any): AgentTask {
  return {
    id: r.id,
    threadId: r.thread_id,
    parentId: r.parent_id,
    rootId: r.root_id,
    requesterAgentId: r.requester_agent_id,
    workerAgentId: r.worker_agent_id,
    originConversationId: r.origin_conversation_id,
    originRunId: r.origin_run_id,
    boardId: r.board_id,
    title: r.title,
    instructions: r.instructions,
    responseSchema: parseJson(r.response_schema, null),
    state: r.state,
    outcome: r.outcome,
    mode: r.mode,
    onDone: r.on_done,
    priority: r.priority,
    depth: r.depth,
    chain: parseJson(r.chain, []),
    cap: parseJson(r.cap, []),
    tainted: !!r.tainted,
    incognito: !!r.incognito,
    bank: Number(r.bank ?? 0) || 0,
    unattended: !!r.unattended,
    effectStarted: !!r.effect_started,
    budgetUsd: r.budget_usd,
    usage: { ...EMPTY_USAGE, ...parseJson<Partial<TaskUsage>>(r.usage, {}) },
    attempts: r.attempts,
    dedupeKey: r.dedupe_key,
    deadlineAt: r.deadline_at,
    result: r.result,
    resultData: parseJson(r.result_data, null),
    error: r.error,
    deliveredAt: r.delivered_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    finishedAt: r.finished_at,
  }
}

function toMessage(r: any): AgentMessage {
  return {
    seq: r.seq,
    id: r.id,
    taskId: r.task_id,
    fromAgentId: r.from_agent_id,
    toAgentId: r.to_agent_id,
    type: r.type,
    body: r.body,
    data: parseJson(r.data, null),
    artifacts: parseJson(r.artifacts, []),
    tainted: !!r.tainted,
    incognito: !!r.incognito,
    bank: Number(r.bank ?? 0) || 0,
    deliveredAt: r.delivered_at,
    createdAt: r.created_at,
  }
}

function toArtifact(r: any): Artifact {
  return { id: r.id, taskId: r.task_id, agentId: r.agent_id, name: r.name, mime: r.mime, size: (r.content ?? '').length, tainted: !!r.tainted, bank: Number(r.bank ?? 0) || 0, createdAt: r.created_at }
}

function toThread(r: any): Thread {
  return { id: r.id, requesterAgentId: r.requester_agent_id, workerAgentId: r.worker_agent_id, conversationId: r.conversation_id, paused: !!r.paused, createdAt: r.created_at, updatedAt: r.updated_at }
}

/** USD for one model call, from the provider's own figure or the model's list price. */
export async function usageCost(app: App, provider: string, model: string, usage: Usage): Promise<number> {
  if (typeof usage.costUsd === 'number') return usage.costUsd
  const p = (await app.providers.modelInfo(provider, model).catch(() => undefined))?.pricing ?? { input: 1, cachedInput: 0.1, output: 4 }
  const fresh = Math.max(0, usage.input - usage.cachedInput)
  return (fresh * (p.input ?? 1) + usage.cachedInput * (p.cachedInput ?? p.input ?? 1) + usage.output * (p.output ?? 4)) / 1_000_000
}

export class AgentTasks {
  private app: App

  constructor(app: App) {
    this.app = app
  }

  private get db() {
    return this.app.db
  }

  private changed(task: AgentTask) {
    bus.publish({ type: 'agent_task.updated', task })
  }

  // ── Threads: one per pair, with its working conversation ──

  thread(threadId: string): Thread {
    const r = this.db.get('SELECT * FROM agent_threads WHERE id = ?', threadId)
    if (!r) throw new UserError('Hilo no encontrado', 404)
    return toThread(r)
  }

  /**
   * The pair's thread (a warm one is preferred: its cached prefix is reused), created on first use. A thread made for
   * a collaboration (`fresh`) stays that collaboration's: its conversation's browser is bound to it
   * (Collaboration.browserScope), so another task never lands there by itself. Never one of the threads work from an
   * incognito chat runs in (privateThread): what is kept does not go on in there. `maxBank`: the most of her bank data
   * the requester and the chain above it may receive (services/bank-context.ts bankCeiling); a thread whose
   * conversation came to carry more would refuse every result for good, so the work goes on in another one.
   */
  threadFor(requesterId: string, workerId: string, wanted?: string, fresh = false, maxBank = 2): Thread {
    const kept = `(conversation_id IS NULL OR conversation_id NOT IN (SELECT id FROM conversations WHERE incognito = 1 OR bank > ${bankLevel(maxBank)}))`
    if (wanted) {
      const r = this.db.get('SELECT * FROM agent_threads WHERE id = ? AND requester_agent_id = ? AND worker_agent_id = ?', wanted, requesterId, workerId)
      if (!r) throw new UserError('Ese hilo no es entre vosotros dos')
      if (this.db.get(`SELECT 1 FROM agent_threads WHERE id = ? AND ${kept}`, wanted)) return this.ensureConversation(toThread(r))
    }
    const r = fresh
      ? undefined
      : this.db.get(
          `SELECT * FROM agent_threads h WHERE requester_agent_id = ? AND worker_agent_id = ? AND ${kept}
             AND NOT EXISTS (SELECT 1 FROM agent_tasks t JOIN collaboration_requests c ON c.task_id = t.id WHERE t.thread_id = h.id)
           ORDER BY updated_at DESC LIMIT 1`,
          requesterId,
          workerId,
        )
    if (r) return this.ensureConversation(toThread(r))
    const ts = now()
    const threadId = id('thr')
    this.db.insert('agent_threads', { id: threadId, requester_agent_id: requesterId, worker_agent_id: workerId, created_at: ts, updated_at: ts })
    return this.ensureConversation(this.thread(threadId))
  }

  /**
   * A thread for work born in an incognito chat (or below such work): its conversation is incognito too, so nothing of
   * it reaches the Bitácora, a remote service or a copy, it is never shared with work that is kept, and it goes when
   * that chat ends (gate/privacy.ts endIncognito). `wanted`: one of these between the pair, to go on in it.
   */
  privateThread(requesterId: string, workerId: string, wanted?: string): Thread {
    if (wanted) {
      const r = this.db.get('SELECT t.* FROM agent_threads t JOIN conversations c ON c.id = t.conversation_id AND c.incognito = 1 WHERE t.id = ? AND t.requester_agent_id = ? AND t.worker_agent_id = ?', wanted, requesterId, workerId)
      if (r) return toThread(r)
    }
    const ts = now()
    const threadId = id('thr')
    this.db.insert('agent_threads', { id: threadId, requester_agent_id: requesterId, worker_agent_id: workerId, created_at: ts, updated_at: ts })
    return this.ensureConversation(this.thread(threadId), true)
  }

  /**
   * The thread's conversation belongs to the worker (kind 'delegation'); it is made again if it was deleted, incognito
   * when what runs in it comes from an incognito chat.
   */
  ensureConversation(thread: Thread, incognito = false): Thread {
    if (thread.conversationId && this.db.get('SELECT 1 FROM conversations WHERE id = ?', thread.conversationId)) return thread
    const requester = this.db.get<{ name: string }>('SELECT name FROM agents WHERE id = ?', thread.requesterAgentId)?.name ?? 'otro agente'
    const conversation = this.app.conversations.create(thread.workerAgentId, 'delegation', `Encargos de ${requester}`)
    if (incognito) this.db.run('UPDATE conversations SET incognito = 1 WHERE id = ?', conversation.id)
    this.db.run('UPDATE conversations SET thread_id = ? WHERE id = ?', thread.id, conversation.id)
    this.db.run('UPDATE agent_threads SET conversation_id = ?, updated_at = ? WHERE id = ?', conversation.id, now(), thread.id)
    return this.thread(thread.id)
  }

  // ── Tasks ──

  get(taskId: string): AgentTask {
    const r = this.db.get('SELECT * FROM agent_tasks WHERE id = ?', taskId)
    if (!r) throw new UserError('Encargo no encontrado', 404)
    return toTask(r)
  }

  find(taskId: string): AgentTask | undefined {
    const r = this.db.get('SELECT * FROM agent_tasks WHERE id = ?', taskId)
    return r ? toTask(r) : undefined
  }

  /** The open task with this dedupe key, if any. */
  openByKey(dedupeKey: string): AgentTask | undefined {
    const r = this.db.get("SELECT * FROM agent_tasks WHERE dedupe_key = ? AND state IN ('submitted','working','input-required')", dedupeKey)
    return r ? toTask(r) : undefined
  }

  /** The same request to the same worker while one is open joins it; work from an incognito chat only joins its own kind. */
  static dedupeKey(requesterId: string, workerId: string, title: string, instructions: string, explicit?: string, incognito = false): string {
    const key = explicit?.trim() ? `key:${requesterId}:${explicit.trim().slice(0, 120)}` : `auto:${sha256(`${requesterId}\n${workerId}\n${title.trim()}\n${instructions.trim()}`).slice(0, 32)}`
    return incognito ? `inc:${key}` : key
  }

  create(input: {
    thread: Thread
    parentId: string | null
    rootId?: string
    requesterAgentId: string
    workerAgentId: string
    originConversationId: string | null
    originRunId: string | null
    boardId?: string | null
    title: string
    instructions: string
    responseSchema?: Record<string, unknown> | null
    mode: 'await' | 'notify'
    onDone: OnDone
    priority: number
    depth: number
    chain: string[]
    cap: string[]
    tainted: boolean
    incognito?: boolean
    bank?: number
    unattended?: boolean
    budgetUsd: number
    dedupeKey: string
    deadlineAt?: string | null
  }): AgentTask {
    const ts = now()
    const taskId = id('atk')
    this.db.insert('agent_tasks', {
      id: taskId,
      thread_id: input.thread.id,
      parent_id: input.parentId,
      root_id: input.rootId ?? taskId,
      requester_agent_id: input.requesterAgentId,
      worker_agent_id: input.workerAgentId,
      origin_conversation_id: input.originConversationId,
      origin_run_id: input.originRunId,
      board_id: input.boardId ?? null,
      title: input.title.slice(0, 140),
      instructions: input.instructions,
      response_schema: input.responseSchema ? JSON.stringify(input.responseSchema) : null,
      mode: input.mode,
      on_done: input.onDone,
      priority: input.priority,
      depth: input.depth,
      chain: JSON.stringify(input.chain),
      cap: JSON.stringify(input.cap),
      tainted: input.tainted ? 1 : 0,
      incognito: input.incognito ? 1 : 0,
      bank: bankLevel(input.bank),
      unattended: input.unattended ? 1 : 0,
      budget_usd: input.budgetUsd,
      usage: JSON.stringify(EMPTY_USAGE),
      dedupe_key: input.dedupeKey,
      deadline_at: input.deadlineAt ?? null,
      created_at: ts,
      updated_at: ts,
    })
    this.db.run('UPDATE agent_threads SET updated_at = ? WHERE id = ?', ts, input.thread.id)
    const task = this.get(taskId)
    this.changed(task)
    return task
  }

  list(filter: { agentId?: string; scope?: 'mine' | 'assigned'; state?: string; rootId?: string; threadId?: string; originConversationId?: string; open?: boolean; limit?: number } = {}): AgentTask[] {
    const where: string[] = []
    const params: any[] = []
    if (filter.agentId) {
      if (filter.scope === 'mine') where.push('requester_agent_id = ?')
      else if (filter.scope === 'assigned') where.push('worker_agent_id = ?')
      else {
        where.push('(requester_agent_id = ? OR worker_agent_id = ?)')
        params.push(filter.agentId)
      }
      params.push(filter.agentId)
    }
    if (filter.state) {
      where.push('state = ?')
      params.push(filter.state)
    }
    if (filter.open) where.push("state IN ('submitted','working','input-required')")
    if (filter.rootId) {
      where.push('root_id = ?')
      params.push(filter.rootId)
    }
    if (filter.threadId) {
      where.push('thread_id = ?')
      params.push(filter.threadId)
    }
    if (filter.originConversationId) {
      where.push('origin_conversation_id = ?')
      params.push(filter.originConversationId)
    }
    return this.db
      .all(`SELECT * FROM agent_tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`, ...params, Math.min(500, filter.limit ?? 100))
      .map(toTask)
  }

  children(taskId: string): AgentTask[] {
    return this.db.all('SELECT * FROM agent_tasks WHERE parent_id = ? ORDER BY created_at', taskId).map(toTask)
  }

  /** The task and everything below it, parents first. */
  subtree(taskId: string): AgentTask[] {
    const out: AgentTask[] = []
    const walk = (t: AgentTask) => {
      out.push(t)
      for (const c of this.children(t.id)) walk(c)
    }
    walk(this.get(taskId))
    return out
  }

  /** Parent first, up to the root. */
  ancestors(task: AgentTask): AgentTask[] {
    const out: AgentTask[] = []
    let parentId = task.parentId
    while (parentId) {
      const p = this.find(parentId)
      if (!p) break
      out.push(p)
      parentId = p.parentId
    }
    return out
  }

  update(taskId: string, patch: Partial<{ state: TaskState; outcome: Outcome | null; mode: 'await' | 'notify'; result: string | null; resultData: unknown; error: string | null; attempts: number; deliveredAt: string | null; effectStarted: boolean; usage: TaskUsage }>): AgentTask {
    const final = patch.state && FINAL_STATES.includes(patch.state)
    this.db.update('agent_tasks', taskId, {
      state: patch.state,
      outcome: patch.outcome === undefined ? undefined : patch.outcome,
      mode: patch.mode,
      result: patch.result === undefined ? undefined : patch.result,
      result_data: patch.resultData === undefined ? undefined : JSON.stringify(patch.resultData),
      error: patch.error === undefined ? undefined : patch.error,
      attempts: patch.attempts,
      delivered_at: patch.deliveredAt === undefined ? undefined : patch.deliveredAt,
      effect_started: patch.effectStarted === undefined ? undefined : patch.effectStarted ? 1 : 0,
      usage: patch.usage ? JSON.stringify(patch.usage) : undefined,
      finished_at: final ? now() : patch.state ? null : undefined,
      updated_at: now(),
    })
    // Fields that may be set back to null (a retried task).
    if (patch.outcome === null) this.db.run('UPDATE agent_tasks SET outcome = NULL WHERE id = ?', taskId)
    if (patch.error === null) this.db.run('UPDATE agent_tasks SET error = NULL WHERE id = ?', taskId)
    if (patch.result === null) this.db.run('UPDATE agent_tasks SET result = NULL, result_data = NULL WHERE id = ?', taskId)
    if (patch.deliveredAt === null) this.db.run('UPDATE agent_tasks SET delivered_at = NULL WHERE id = ?', taskId)
    const task = this.get(taskId)
    this.changed(task)
    return task
  }

  /** It carries at least `level` of her bank data from now on (what its worker's conversation carried as it answered). */
  carryBank(taskId: string, level: unknown) {
    const n = bankLevel(level)
    if (n) this.db.run('UPDATE agent_tasks SET bank = ? WHERE id = ? AND bank < ?', n, taskId, n)
  }

  /** Progress without a state change: keeps a working task from looking stalled. */
  touch(taskId: string) {
    this.db.run('UPDATE agent_tasks SET updated_at = ? WHERE id = ?', now(), taskId)
  }

  /** The worker acted with effects outside Faro: after a restart it is uncertain, never re-run. */
  markEffect(taskId: string) {
    this.db.run('UPDATE agent_tasks SET effect_started = 1, updated_at = ? WHERE id = ? AND effect_started = 0', now(), taskId)
  }

  /** One model call's tokens and cost: counted on the task, and its cost on every task above it. */
  charge(task: AgentTask, usage: Usage, usd: number): AgentTask {
    const own = this.get(task.id).usage
    const today = dayKey()
    const days = Object.fromEntries(Object.entries({ ...own.days, [today]: (own.days?.[today] ?? 0) + usd }).sort().slice(-DAYS_KEPT))
    this.update(task.id, {
      usage: { ...own, input: own.input + usage.input, cachedInput: own.cachedInput + usage.cachedInput, output: own.output + usage.output, usd: own.usd + usd, steps: own.steps + 1, days },
    })
    for (const a of this.ancestors(task)) this.update(a.id, { usage: { ...a.usage, usd: a.usage.usd + usd } })
    return this.get(task.id)
  }

  /**
   * What a worker spent on delegated work today (its daily_budget_usd): its own model calls made today, not what the
   * agents below it spent (that is theirs) nor what an older day of a long task cost. Calls made before the per-day
   * ledger existed (no `days`) are not counted.
   */
  spentToday(agentId: string): number {
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    const today = dayKey(start)
    return this.db
      .all('SELECT usage FROM agent_tasks WHERE worker_agent_id = ? AND updated_at >= ?', agentId, start.toISOString())
      .reduce((n, r) => n + Number(parseJson<Partial<TaskUsage>>(r.usage, {}).days?.[today] ?? 0), 0)
  }

  // ── Mailbox ──

  message(input: { taskId?: string | null; from: string | null; to: string | null; type: MessageType; body: string; data?: unknown; artifacts?: string[]; tainted: boolean; incognito?: boolean; bank?: number; delivered?: boolean; terminal?: boolean }): AgentMessage {
    // A task's messages carry where it came from: one asked from an incognito chat keeps nothing downstream either,
    // and one that carries her bank data carries it in each of its messages.
    const incognito = !!input.incognito || (!!input.taskId && !!this.db.get('SELECT 1 FROM agent_tasks WHERE id = ? AND incognito = 1', input.taskId))
    const bank = Math.max(bankLevel(input.bank), input.taskId ? bankLevel(this.db.get<{ bank: number }>('SELECT bank FROM agent_tasks WHERE id = ?', input.taskId)?.bank) : 0)
    if (input.taskId) {
      const n = Number(this.db.get('SELECT COUNT(*) AS n FROM agent_messages WHERE task_id = ?', input.taskId)?.n ?? 0)
      // Reaching the conversation limit must not prevent the dispatcher from recording its final result.
      if (n >= MAX_TASK_MESSAGES && !input.terminal && input.type !== 'cancel' && input.type !== 'error') throw new UserError(`Este encargo ya lleva ${MAX_TASK_MESSAGES} mensajes: termínalo o cancélalo`)
    }
    const messageId = id('amsg')
    this.db.insert('agent_messages', {
      id: messageId,
      task_id: input.taskId ?? null,
      from_agent_id: input.from,
      to_agent_id: input.to,
      type: input.type,
      body: input.body.slice(0, 20_000),
      data: input.data === undefined ? null : JSON.stringify(input.data),
      artifacts: JSON.stringify(input.artifacts ?? []),
      tainted: input.tainted ? 1 : 0,
      incognito: incognito ? 1 : 0,
      bank,
      delivered_at: input.delivered ? now() : null,
      created_at: now(),
    })
    if (input.taskId) this.touch(input.taskId)
    const message = toMessage(this.db.get('SELECT * FROM agent_messages WHERE id = ?', messageId))
    bus.publish({ type: 'agent_message.created', message })
    return message
  }

  messages(taskId: string): AgentMessage[] {
    return this.db.all('SELECT * FROM agent_messages WHERE task_id = ? ORDER BY seq', taskId).map(toMessage)
  }

  /** Messages for the worker of a task that its thread has not seen yet (the request, answers to its questions). */
  pendingFor(taskId: string, workerId: string): AgentMessage[] {
    return this.db.all("SELECT * FROM agent_messages WHERE task_id = ? AND to_agent_id = ? AND delivered_at IS NULL AND type IN ('request','input-reply','inform','error') ORDER BY seq", taskId, workerId).map(toMessage)
  }

  /**
   * What waits for an agent's next turn (`on_done: inbox`, informs): taken once. `maxBank`: what the turn that takes
   * them may take in of her bank data; what carries more waits for another one (inboxWaiting names it). What carries
   * more than the agent may receive now (it is no longer the main agent) waits too, for as long as notes wait: the main
   * agent again, it reads it (services/bank-context.ts).
   */
  takeInbox(agentId: string, limit = 8, maxBank = 2): AgentMessage[] {
    const rows = this.db
      .all(
        `SELECT * FROM agent_messages WHERE to_agent_id = ? AND delivered_at IS NULL AND bank <= ? AND ${INBOX} ORDER BY seq LIMIT ?`,
        agentId,
        Math.min(bankLevel(maxBank), receivable(this.app, agentId)),
        agentId,
        limit,
      )
      .map(toMessage)
      .filter((m) => this.forInbox(m, agentId))
    this.delivered(rows.map((m) => m.id))
    return rows
  }

  /**
   * The notes that wait in an agent's inbox for a turn that may take in more of her bank data than `maxBank` (up to
   * `upTo`): how many, and the agents that left them.
   */
  inboxWaiting(agentId: string, maxBank: number, upTo = 2): { count: number; from: string[] } {
    const rows = this.db
      .all(`SELECT * FROM agent_messages WHERE to_agent_id = ? AND delivered_at IS NULL AND bank > ? AND bank <= ? AND ${INBOX} ORDER BY seq LIMIT 20`, agentId, bankLevel(maxBank), Math.min(bankLevel(upTo), receivable(this.app, agentId)), agentId)
      .map(toMessage)
      .filter((m) => this.forInbox(m, agentId))
    const from = rows.flatMap((m) => (m.fromAgentId ? [this.db.get<{ name: string }>('SELECT name FROM agents WHERE id = ?', m.fromAgentId)?.name ?? ''] : [])).filter(Boolean)
    return { count: rows.length, from: [...new Set(from)] }
  }

  /** A task's reply reaches only its requester's inbox, and only once the task chose `inbox` (or delivery failed). */
  private forInbox(m: AgentMessage, agentId: string): boolean {
    if (!m.taskId) return true
    const task = this.find(m.taskId)
    return !!task && task.requesterAgentId === agentId && (task.onDone === 'inbox' || m.type === 'error')
  }

  delivered(ids: string[]) {
    const ts = now()
    for (const m of ids) this.db.run('UPDATE agent_messages SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL', ts, m)
  }

  /** What a turn took from the mailbox and left no trace of (a quiet background pass, erased): waiting again. */
  undelivered(ids: string[]) {
    for (const m of ids) this.db.run('UPDATE agent_messages SET delivered_at = NULL WHERE id = ?', m)
  }

  // ── Artifacts ──

  addArtifact(input: { taskId: string | null; agentId: string; name: string; mime?: string; content: string; tainted: boolean; bank?: number }): Artifact {
    const artifactId = id('art')
    const bank = Math.max(bankLevel(input.bank), input.taskId ? bankLevel(this.db.get<{ bank: number }>('SELECT bank FROM agent_tasks WHERE id = ?', input.taskId)?.bank) : 0)
    this.db.insert('agent_artifacts', {
      id: artifactId,
      task_id: input.taskId,
      agent_id: input.agentId,
      name: String(input.name || 'resultado').slice(0, 120),
      mime: String(input.mime || 'text/markdown').slice(0, 80),
      content: String(input.content ?? '').slice(0, 2_000_000),
      tainted: input.tainted ? 1 : 0,
      bank,
      created_at: now(),
    })
    return this.artifact(artifactId)
  }

  artifact(artifactId: string): Artifact {
    const r = this.db.get('SELECT * FROM agent_artifacts WHERE id = ?', artifactId)
    if (!r) throw new UserError('Artefacto no encontrado', 404)
    return toArtifact(r)
  }

  artifactContent(artifactId: string): string {
    return String(this.db.get('SELECT content FROM agent_artifacts WHERE id = ?', artifactId)?.content ?? '')
  }

  artifacts(taskId: string): Artifact[] {
    return this.db.all('SELECT * FROM agent_artifacts WHERE task_id = ? ORDER BY created_at', taskId).map(toArtifact)
  }
}
