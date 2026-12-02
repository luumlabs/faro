import { authenticationSafeWindow } from '../memory/authentication.ts'
import { HINT_AGE_MS, provisionalHint } from '../memory/branch-evidence.ts'
import type { App } from '../app.ts'
import type { Agent } from '../agents/agents.ts'
import type { ChatMessage } from '../providers/types.ts'
import { systemPrompt } from '../agents/prompt.ts'
import { cacheTtlMs, memorySection, readSnapshot, skillsSection } from '../memory/snapshot.ts'
import { bankCarried } from '../services/bank-context.ts'
import { lastPresence } from '../services/rhythm.ts'
import { specs, toolsFor } from '../tools/registry.ts'
import { bus } from '../bus.ts'
import { localDay } from '../services/budget.ts'
import { id, log, sleep } from '../util.ts'
import { compactAgentSkills, curatorLists, needsConsolidation, phaseOne } from './curator.ts'
import { topicOf } from './guard.ts'
import { maxInputTokens, runSkillLoop, type LoopResult } from './loop.ts'
import type { EvidenceSource } from './manage.ts'
import { observe, type Observation } from './observe.ts'
import { CURATOR_PROMPT, curatorLists as curatorListText, curatorSystem, ONLY_SKILL_TOOLS, REVIEW_PROMPT, REVIEW_TOOLS, TAINTED_PREAMBLE, TAUGHT_LINE } from './prompts.ts'
import {
  bounded,
  callsSince,
  dailyBudgetUsd,
  marksOf,
  maxSeq,
  personWords,
  quiescenceRemainingMs,
  recordReviewCompleted,
  redactedTranscript,
  reviewBlocked,
  reviewCooldownRemaining,
  reviewCursor,
  reviewIdleBlock,
  skillsSpentToday,
} from './review.ts'
import { herWord, isWorkTool, signalsSince, teaches } from './signals.ts'
import { SkillVectors } from './similar.ts'
import { SkillStore } from './store.ts'
import { parseSkill } from './format.ts'
import { SKILL_MANAGE_ACTION, SKILL_TOOLS } from './tools.ts'
import { languageLine } from '../i18n/index.ts'

/*
 * Habilidades: each agent's own procedures, created, improved, merged and archived on its own, after Hermes Agent's
 * skills (https://github.com/NousResearch/hermes-agent, MIT, © 2025 Nous Research).
 *
 *  - In a turn the agent reads its index and loads, fixes and saves skills with three tools (skills/tools.ts).
 *  - A conversation owes a review after 10 model calls, or 8 calls to tools that do work (3 different ones), without
 *    touching a skill; or at once when she asks to learn («acuérdate», «a partir de ahora») or corrects a result («No,
 *    siempre en euros»), or the agent noted a preference while working, or the reflection found one for this agent's
 *    work. Once its queue ends and a minute passes, a copy of the agent (same system prompt, tools, history and
 *    reasoning: the cached prefix) reviews it and writes to the library directly. It waits while the agent works
 *    elsewhere, 30 minutes at most. Cut short (she writes again, a provider fails, Faro closes or sleeps), it stays
 *    owed and runs again: at the end of her next queue, or from the sweep at startup and every 5 minutes.
 *  - Once a week, with her away for 2 h, the curator archives what the agent learned on its own and nobody used, and
 *    merges overlapping skills into umbrellas.
 *
 * Nothing here asks her anything or tells her anything: no approval, no notice, no activity row. If she asks what an
 * agent learned, it answers; that is answering, not notifying.
 */

export interface ReviewReport {
  ran: boolean
  completed: boolean
  reason?: string
  created: string[]
  patched: string[]
  refused: number
  iterations: number
  /** Why each write was refused. */
  codes?: string[]
  /** Guarded mode: observations Faro verified from what was read. */
  observed?: number
  remembered?: number
  taught?: boolean
}

export interface CuratorReport {
  agents: { agentId: string; stale: number; archived: number; reactivated: number; merged: [string, string][]; skipped?: string; pending?: boolean }[]
}

const MINUTE = 60_000
/**
 * A scheduled review that waited this long runs even while the agent works elsewhere: Hermes `defer_max_age_s`
 * (agent/review_idle_queue.py: «aged-out items dispatch regardless of idleness»).
 */
const MAX_WAIT_MS = 30 * MINUTE
/** The sweep (startup and the 5-minute upkeep) looks this far back, and schedules at most this many per pass. */
const SWEEP_DAYS = 7
const SWEEP_MAX = 3
/** After a provider or budget failure. */
const RETRY_MS = 30 * MINUTE
const REVIEW_ITERATIONS = 16
const REVIEW_TIMEOUT_MS = 300_000
const CURATOR_ITERATIONS = 60
const CURATOR_TIMEOUT_MS = 600_000
/** Calls to tools that do work (or this many different tools) since the mark owe a review. */
const WORK_CALLS = 8
const WORK_TOOLS = 3
/** Days of diagnostics kept (counts and codes only). */
const DIAGNOSTIC_DAYS = 14

export class SkillService {
  readonly store: SkillStore
  /** Embeddings of what each skill is for: duplicates by meaning. */
  readonly vectors: SkillVectors
  private app: App
  /** Bumped by «Borrar todo»: a loop that started before writes nothing after. */
  private generation = 0
  /** Bumped by «Olvidar»: what a loop already read may hold what she forgot. */
  private forgets = 0
  /** Scheduled reviews, by conversation (`first`: when the first of them was scheduled). */
  private timers = new Map<string, { first: number; timer: NodeJS.Timeout }>()
  /** One review in flight per conversation (Hermes: one AIAgent per session). */
  private inFlight = new Map<string, { agentId: string; controller: AbortController }>()
  /** No review before this (a provider or budget failure). */
  private retryAt = new Map<string, number>()
  /** The curator's consolidation loops, by agent. */
  private curatorRuns = new Map<string, AbortController>()
  private curating = false
  /** Reviews started from a timer: idle() waits for them. */
  private work = new Set<Promise<unknown>>()
  private unsubscribe: () => void

  constructor(app: App) {
    this.app = app
    this.store = new SkillStore(app.db)
    this.vectors = new SkillVectors(app)
    try {
      this.upgrade()
    } catch (e: any) {
      log.warn('skills upgrade:', e?.message ?? e)
    }
    this.unsubscribe = bus.subscribe((e) => {
      // Never throws into whoever published.
      try {
        // She goes first: a message in a conversation under review cuts the review (it stays owed).
        if (e.type === 'run.started' && typeof e.conversationId === 'string') this.yieldTo(e.conversationId)
        if (e.type === 'run.finished' && typeof e.runId === 'string') this.store.finishRun(e.runId)
        if (e.type === 'agent.deleted' && typeof e.id === 'string') this.agentGone(e.id)
      } catch (err: any) {
        log.warn('skills:', err?.message ?? err)
      }
    })
  }

  // ── The trigger ─────────

  /** Runtime.drain's end of a queue: schedules a review if this conversation owes one (true if it did). Never throws. */
  afterQueue(conversationId: string, o: { error?: string } = {}): boolean {
    const app = this.app
    let conversation
    try {
      conversation = app.conversations.get(conversationId)
    } catch {
      return false
    }
    if (reviewBlocked(app, conversation, o.error)) return false
    const interval = this.interval()
    if (!interval) return false
    const marks = marksOf(app.db, conversationId)!
    // A successful foreground write covers her previous request. A recoverable failure leaves it here for review.
    const since = Math.max(marks.nudgeSeq, marks.reviewedUntil)
    const sig = signalsSince(app.db, conversationId, since)
    const hers = conversation.kind !== 'delegation'
    const explicit = hers && (sig.learn || sig.correction || (conversation.kind === 'task' && sig.corrected))
    // In a routine's conversation, her answer is about the routine's work even if this stretch used no tool.
    const asked = hers && (explicit || sig.noted)
    if (asked && !marks.reviewDue) app.db.run('UPDATE conversations SET skill_review_due = 1 WHERE id = ?', conversationId)
    const due = hers && (marks.reviewDue || asked)
    // A routine's conversation is reviewed only for what she said there (reviewBlocked), never for its own work.
    if (conversation.kind === 'task' && !due) return false
    const work = sig.workCalls >= WORK_CALLS || sig.workTools >= WORK_TOOLS
    if (!due && !work && callsSince(app.db, conversationId, marks.nudgeSeq) < interval) return false
    if (reviewIdleBlock(app, conversationId, { bypassQuiescence: true, explicit })) return false
    if (!explicit && reviewCooldownRemaining(app.db, conversationId) > 0) return false
    if (this.inFlight.has(conversationId) || this.reviewBackoff(conversationId)) return false
    this.schedule(conversationId)
    return true
  }

  /**
   * The reflection found a preference or an instruction for this agent's own work in what she said up to `seq`:
   * that conversation owes a review, unless one already read that far. Never throws.
   */
  lessonFound(conversationId: string, seq: number) {
    try {
      const marks = marksOf(this.app.db, conversationId)
      if (!marks || marks.reviewedUntil >= seq || marks.nudgeSeq >= seq) return
      this.app.db.run('UPDATE conversations SET skill_review_due = 1 WHERE id = ?', conversationId)
      if (!this.timers.has(conversationId) && !this.inFlight.has(conversationId) && !this.app.runtime.isRunning(conversationId)) this.afterQueue(conversationId)
    } catch (e: any) {
      log.warn('skills lesson:', e?.message ?? e)
    }
  }

  /** skills.creationNudgeInterval: 0 turns reviews off; anything else not a whole number ≥ 1 is the default. */
  private interval(): number {
    return this.app.db.setting<unknown>('skills.creationNudgeInterval', 10) === 0 ? 0 : bounded(this.app.db, 'skills.creationNudgeInterval', 10)
  }

  /**
   * Startup and the 5-minute upkeep (app.ts): a review still owed with nothing scheduled or running (Faro restarted
   * inside the minute, the Mac slept through the timer, a pause, a review cut short) is scheduled again, the same way
   * the end of a queue does. Hermes keeps its queue in memory and loses it on a restart; here what is owed is in
   * faro.db, so it is never lost. The newest conversations first, a few per pass. Never throws.
   */
  sweep(at = Date.now()) {
    const app = this.app
    try {
      if (app.runtime.isPaused() || app.db.setting<unknown>('skills.enabled', true) === false) return
      const interval = this.interval()
      if (!interval) return
      // Candidates: owed by her words, or by the count, or with tool work since the mark (afterQueue decides the rest).
      const rows = app.db.all<{ id: string }>(
        `SELECT c.id FROM conversations c WHERE c.kind IN ('chat', 'delegation', 'task') AND c.incognito = 0 AND (c.skill_review_due = 1 OR c.updated_at >= ?)
           AND ((c.kind != 'delegation' AND c.skill_review_due = 1)
             OR (c.kind != 'task' AND (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.role = 'assistant' AND m.source = 'agent' AND m.seq > c.skill_nudge_seq) >= ?)
             OR (c.kind != 'task' AND (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.role = 'tool' AND m.seq > c.skill_nudge_seq) >= ?))
         ORDER BY c.updated_at DESC LIMIT 50`,
        new Date(at - SWEEP_DAYS * 86_400_000).toISOString(),
        interval,
        WORK_TOOLS,
      )
      let scheduled = 0
      for (const { id: conversationId } of rows) {
        if (scheduled >= SWEEP_MAX) break
        if (this.timers.has(conversationId) || this.inFlight.has(conversationId) || app.runtime.isRunning(conversationId)) continue
        if (this.afterQueue(conversationId)) scheduled++
      }
    } catch (err: any) {
      log.warn('skills sweep:', err?.message ?? err)
    }
  }

  private isExplicitRequest(conversationId: string): boolean {
    try {
      const conversation = this.app.conversations.get(conversationId)
      if (conversation.kind === 'delegation') return false
      const marks = marksOf(this.app.db, conversationId)
      if (!marks) return false
      const since = Math.max(marks.nudgeSeq, marks.reviewedUntil)
      const sig = signalsSince(this.app.db, conversationId, since)
      return sig.learn || sig.correction || (conversation.kind === 'task' && sig.corrected)
    } catch {
      return false
    }
  }

  private schedule(conversationId: string, overrideDelayMs?: number) {
    const app = this.app
    const held = this.timers.get(conversationId)
    clearTimeout(held?.timer)
    const first = held?.first ?? Date.now()
    let provider = ''
    try {
      provider = app.agents.get(app.conversations.get(conversationId).agentId).provider
    } catch {
      this.timers.delete(conversationId)
      return
    }
    // A minute after the queue (she may answer, and the review then sees whether she accepted the result), always
    // inside the provider's cache lifetime.
    const baseDelay = overrideDelayMs ?? Number(app.db.setting('skills.reviewDelayMs', 60_000))
    const delay = Math.min(Math.max(0, Number.isFinite(baseDelay) ? baseDelay : 0), Math.max(0, cacheTtlMs(provider) - 30_000))
    const timer = setTimeout(() => this.fire(conversationId), delay)
    timer.unref?.()
    this.timers.set(conversationId, { first, timer })
  }

  private fire(conversationId: string) {
    const app = this.app
    const held = this.timers.get(conversationId)
    this.timers.delete(conversationId)
    // Paused: it stays owed, and the sweep schedules it again once she resumes. Her conversation running again: the
    // end of that queue schedules a fresh one.
    if (!held || app.runtime.isPaused() || app.runtime.isRunning(conversationId)) return
    let agent: Agent
    try {
      agent = app.agents.get(app.conversations.get(conversationId).agentId)
    } catch {
      return
    }
    // Waited 30 minutes (a long run elsewhere, a sleep that outlived the timer): it runs now, busy or not, like
    // Hermes' aged-out reviews (review_idle_queue.py `_pop_dispatchable`).
    const aged = Date.now() - held.first > MAX_WAIT_MS
    const explicit = this.isExplicitRequest(conversationId)
    const idleBlock = reviewIdleBlock(app, conversationId, { aged, bypassQuiescence: explicit, explicit })
    if (idleBlock === 'active_recent') {
      const waitMs = Math.max(5, quiescenceRemainingMs(app, conversationId))
      this.timers.set(conversationId, held)
      return this.schedule(conversationId, waitMs)
    }
    if (idleBlock) return
    if (!explicit && reviewCooldownRemaining(app.db, conversationId) > 0) return
    const running = app.runtime.running()
    const busy = running.some((c) => {
      try {
        return app.conversations.get(c).agentId === agent.id
      } catch {
        return false
      }
    })
    // While that agent works elsewhere it waits; with a model on this Mac it waits for every run (review_idle_queue.py).
    if (!aged && (busy || (agent.provider === 'local' && running.length > 0))) {
      this.timers.set(conversationId, held)
      return this.schedule(conversationId)
    }
    const run = this.review(conversationId, { auto: true }).catch((e) => log.warn('skills review failed:', e?.message ?? e))
    this.work.add(run)
    void run.finally(() => this.work.delete(run))
  }

  /** Count from the messages available when the write began. A repairable failure still owes her explicit lesson. */
  nudgeReset(conversationId: string | null, through?: number, recoverable = false) {
    if (!conversationId) return
    if (recoverable && this.isExplicitRequest(conversationId)) {
      // A restart or an unrelated successful edit before the queue drains must not lose this request.
      this.app.db.run('UPDATE conversations SET skill_review_due = 1 WHERE id = ? AND skill_reviewed_until < ?', conversationId, through ?? maxSeq(this.app.db, conversationId))
      return
    }
    this.app.db.run('UPDATE conversations SET skill_nudge_seq = MAX(skill_nudge_seq, ?) WHERE id = ?', through ?? maxSeq(this.app.db, conversationId), conversationId)
  }

  // ── The review ─────────

  private reviewBackoff(conversationId: string): boolean {
    const retry = this.app.db.setting<{ latest: number; next: number } | null>(`skills.retry:${conversationId}`, null)
    // A new message gives the reviewer new evidence; unchanged work waits even across a restart.
    if (retry) return maxSeq(this.app.db, conversationId) <= retry.latest && retry.next > Date.now()
    return (this.retryAt.get(conversationId) ?? 0) > Date.now()
  }

  async review(conversationId: string, o: { auto?: boolean } = {}): Promise<ReviewReport> {
    const app = this.app
    const report: ReviewReport = { ran: false, completed: false, created: [], patched: [], refused: 0, iterations: 0 }
    if (this.inFlight.has(conversationId)) return { ...report, reason: 'busy' }
    if (app.runtime.isRunning(conversationId)) return { ...report, reason: 'running' }
    if (o.auto) {
      const idleBlock = reviewIdleBlock(app, conversationId, { bypassQuiescence: true, explicit: this.isExplicitRequest(conversationId) })
      if (idleBlock) return { ...report, reason: idleBlock }
    }
    if (this.reviewBackoff(conversationId)) return { ...report, reason: 'backoff' }
    if (skillsSpentToday(app.db) >= dailyBudgetUsd(app.db)) {
      this.retryAt.set(conversationId, Date.now() + RETRY_MS)
      return { ...report, reason: 'budget' }
    }
    let conversation
    try {
      conversation = app.conversations.get(conversationId)
    } catch {
      return { ...report, reason: 'gone' }
    }
    const generation = this.generation
    const forgets = this.forgets
    const personRevision = this.store.revision(conversation.agentId)
    const controller = new AbortController()
    this.inFlight.set(conversationId, { agentId: conversation.agentId, controller })
    try {
      let agent: Agent
      try {
        agent = app.agents.get(conversation.agentId)
      } catch {
        return { ...report, reason: 'agent' }
      }
      // The very list the conversation's turns are sent (agents/runtime.ts): the review reuses their cached prefix.
      const tools = toolsFor(app, agent)
      if (!tools.some((t) => t.name === 'skill_manage')) return { ...report, reason: 'no skills' }
      const info = await app.providers.modelInfo(agent.provider, agent.model)
      if (controller.signal.aborted) return { ...report, reason: 'aborted' }
      const vision = info?.vision ?? false
      // After the last await: everything the request is built from is read now.
      if (app.runtime.isRunning(conversationId)) return { ...report, reason: 'running' }
      conversation = app.conversations.get(conversationId)
      // Checked again now, not only when it was scheduled: a result carried from an incognito chat, her «Nunca» or an
      // ending that is no longer an answer may have come in meanwhile.
      const blocked = reviewBlocked(app, conversation)
      if (blocked) return { ...report, reason: blocked }
      const guarded = conversation.tainted
      const marks = marksOf(app.db, conversationId)!
      const latest = maxSeq(app.db, conversationId)
      // Learning has its own cursor. Chat compaction must not discard an unreviewed correction.
      // Imported incognito content is a hard lower bound even after the chat has compacted it.
      const cursor = Math.max(marks.reviewedUntil, marks.blockedSeq)
      const reviewConversation = { ...conversation, summary: '', summaryUntil: cursor }
      const historicalBlock = reviewBlocked(app, reviewConversation)
      if (historicalBlock) return { ...report, reason: historicalBlock }
      const unread = authenticationSafeWindow(app.db, conversationId, app.conversations.messages(conversationId, { afterSeq: cursor, includeHidden: true }))
      // Her words on a topic not settled yet wait, with what followed them, as they do for the reflection (memory/
      // reflect.ts): once confirmed, they move to the topic's branch (memory/branches.ts rehome) and are reviewed there.
      const waiting = unread.findIndex((m) => m.role === 'user' && provisionalHint(m.meta) && Date.now() - Date.parse(m.createdAt) < HINT_AGE_MS)
      const remaining = waiting < 0 ? unread : unread.slice(0, waiting)
      if (!remaining.length) return { ...report, reason: 'waiting' }
      let end = Math.min(120, remaining.length)
      // Keep a tool call with all its results. Otherwise history() drops the orphaned result in the next chunk.
      while (remaining[end]?.role === 'tool') end++
      const window = remaining.slice(0, end)
      const until = window.at(-1)?.seq ?? cursor
      const fresh = window.filter((m) => m.seq > cursor)
      const herFresh = fresh.filter(herWord).map((m) => m.content)
      // Guarded mode with nothing new of hers and no error resolved since the last review: nothing it could
      // learn safely, so it costs nothing and changes nothing.
      if (guarded && cursor > 0 && !herFresh.length && !resolvedError(fresh)) {
        app.db.run('UPDATE conversations SET skill_nudge_seq = ?, skill_reviewed_until = ?, skill_review_due = ? WHERE id = ?', until, until, until < latest ? 1 : 0, conversationId)
        this.count({ 'review:skipped:nothing_new': 1 })
        return { ...report, completed: until >= latest, reason: until < latest ? 'more_history' : 'nothing new' }
      }
      // She asked to learn or corrected a result: what this review writes is hers.
      const taught = teaches(herFresh)
      const explicit = this.isExplicitRequest(conversationId)
      if (o.auto && !explicit && reviewCooldownRemaining(app.db, conversationId) > 0) return { ...report, reason: 'cooldown' }
      // Guarded mode: what was read reaches the review only as observations Faro verified.
      let observations: Observation[] = []
      if (guarded) {
        const seen = await observe(app, agent, reviewConversation, Math.max(marks.taintedFromSeq ?? 0, cursor + 1), AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]), until)
        observations = seen.observations
        this.count({ 'observe:kept': observations.length, ...Object.fromEntries(Object.entries(seen.dropped).map(([k, v]) => [`observe:dropped:${k}`, v])) })
        if (controller.signal.aborted || app.runtime.isRunning(conversationId)) return { ...report, reason: 'running' }
        conversation = app.conversations.get(conversationId)
      }
      // The same request as the conversation's last turn, plus one message: the provider reuses its cache.
      const snap = readSnapshot(app, conversationId)
      const chatBank = bankCarried(app.db, conversationId)
      const system = systemPrompt(app, agent, tools, snap?.text ?? memorySection(app, agent, { bank: chatBank }).text, snap?.skills ?? skillsSection(app, agent, tools, chatBank), { bank: chatBank })
      const reasoning = app.runtime.lastReasoning(conversationId) ?? app.runtime.reasoningFor(agent, info, conversation.kind === 'delegation')
      // memory_remember is allowed in a review (loop.ts): the allow-list says so when the agent has it.
      const allowed = tools.some((t) => t.name === 'memory_remember') ? REVIEW_TOOLS : ONLY_SKILL_TOOLS
      const ask = REVIEW_PROMPT + reviewCursor(app, conversationId, cursor) + (taught ? TAUGHT_LINE : '') + `\n\n${languageLine()}` + allowed
      const messages: ChatMessage[] = guarded
        ? [{ role: 'user', content: `${TAINTED_PREAMBLE}\n\n${redactedTranscript(app, reviewConversation, agent, marks.taintedFromSeq, observations, until)}\n\n${ask}` }]
        : [...await app.conversations.providerHistory(reviewConversation, vision, until, agent.provider, true), { role: 'user', content: ask }]
      const kind = conversation.kind
      const evidence = evidenceOf(app, conversationId, window, guarded, observations)
      const result = await runSkillLoop(app, {
        agent,
        system,
        tools: specs(tools),
        messages,
        reasoning,
        maxIterations: REVIEW_ITERATIONS,
        maxInputTokens: maxInputTokens(info),
        cacheKey: `agent:${agent.id}`,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(REVIEW_TIMEOUT_MS)]),
        write: {
          actor: 'review',
          agent,
          conversationId,
          runId: id('run'),
          readMarks: new Map(),
          guarded,
          clean: !guarded && kind === 'chat',
          personTexts: guarded ? personWords(app, conversationId) : [],
          taught,
          evidence,
          growth: new Map(),
          createdInRun: new Set(),
          valid: () => this.valid({ generation, forgets, personRevision, agentId: agent.id, conversationId, clean: !guarded }),
        },
      })
      if (result.completed) {
        app.db.run('UPDATE conversations SET skill_nudge_seq = ?, skill_reviewed_until = ?, skill_review_due = ? WHERE id = ?', until, until, until < latest ? 1 : 0, conversationId)
        app.db.setSetting(`skills.retry:${conversationId}`, null)
        if (until >= latest) recordReviewCompleted(app.db, conversationId)
      } else if (['provider', 'budget', 'iterations', 'tokens'].includes(result.failure ?? '')) {
        const key = `skills.retry:${conversationId}`
        const prior = app.db.setting<{ until: number; attempts: number } | null>(key, null)
        const attempts = prior?.until === until ? prior.attempts + 1 : 1
        const next = Date.now() + (attempts >= 3 ? 24 * 60 * MINUTE : RETRY_MS * attempts)
        app.db.setSetting(key, { until, latest, attempts, next })
        app.db.run('UPDATE conversations SET skill_review_due = 1 WHERE id = ?', conversationId)
        this.retryAt.set(conversationId, next)
      }
      // Counts and codes only: what it learned never reaches the log.
      const codes = tally(result.codes)
      this.count({
        review: 1,
        [guarded ? 'review:guarded' : 'review:clean']: 1,
        created: result.created.length,
        improved: result.patched.length,
        remembered: result.remembered,
        ...Object.fromEntries(Object.entries(codes).map(([k, v]) => [`refused:${k}`, v])),
      })
      log.info(
        `skills review ${conversationId}: ${result.created.length} created, ${result.patched.length} improved, ${result.refused} refused${result.refused ? ` (${Object.entries(codes).map(([k, v]) => `${k}×${v}`).join(', ')})` : ''}${guarded ? `, ${observations.length} observed` : ''}${result.remembered ? `, ${result.remembered} remembered` : ''}${result.completed ? '' : ` (not finished: ${result.failure})`}`,
      )
      return {
        ran: true,
        completed: result.completed && until >= latest,
        reason: result.failure ?? (until < latest ? 'more_history' : undefined),
        created: result.created,
        patched: result.patched,
        refused: result.refused,
        iterations: result.iterations,
        codes: result.codes,
        observed: observations.length,
        remembered: result.remembered,
        taught,
      }
    } finally {
      this.inFlight.delete(conversationId)
    }
  }

  /** Whether a background loop may still write: nothing erased, forgotten, paused or dismissed since it began. */
  private valid(o: { generation: number; forgets: number; personRevision: string; agentId: string; conversationId?: string; clean?: boolean }): boolean {
    const app = this.app
    if (o.generation !== this.generation || o.forgets !== this.forgets || o.personRevision !== this.store.revision(o.agentId) || app.runtime.isPaused()) return false
    try {
      app.agents.get(o.agentId)
    } catch {
      return false
    }
    if (!o.conversationId) return true
    if (app.runtime.isRunning(o.conversationId)) return false
    const c = app.db.get<{ incognito: number; tainted: number }>('SELECT incognito, tainted FROM conversations WHERE id = ?', o.conversationId)
    return !!c && !c.incognito && !(o.clean && c.tainted)
  }

  // ── The curator ───────

  /**
   * Whether she turned the weekly tidy-up on (`skills.curator.enabled`). Off unless she did: the pass archives what
   * nobody used, compacts and merges skills, and she may have taught any of them, so it never rewrites her library by
   * itself (audit «runtime» 8). Read where a pass starts.
   */
  private curatorOn(): boolean {
    return this.app.db.setting<unknown>('skills.curator.enabled', false) === true
  }

  /** The 5-minute upkeep (app.ts): once a week with her away for 2 h, and to finish a pass that was cut. */
  async maybeCurate(at = new Date()) {
    const app = this.app
    if (!this.curatorOn() || app.runtime.isPaused() || this.curating) return
    const last = app.db.setting<string>('skills.curator.lastRunAt', '')
    // The first time only leaves the mark (Hermes).
    if (!last) return void app.db.setSetting('skills.curator.lastRunAt', at.toISOString())
    const due = at.getTime() - Date.parse(last) >= bounded(app.db, 'skills.curator.intervalHours', 168) * 3_600_000
    const pending = app.db.setting<string[]>('skills.curator.pending', [])
    if (!due && !pending.length) return
    if (app.runtime.running().length > 0) return
    const seen = lastPresence(app.db, at)
    if (seen && at.getTime() - seen.getTime() < bounded(app.db, 'skills.curator.minIdleHours', 2) * 3_600_000) return
    await this.curate({ now: at, due })
  }

  /**
   * One curator pass. `due`: the weekly pass (phase 1 for every agent, phase 2 where something changed); otherwise
   * only the agents a cut pass left pending. `force` (tests): every agent, as if due. `agentId`: only that one.
   */
  async curate(o: { agentId?: string; now?: Date; force?: boolean; due?: boolean } = {}): Promise<CuratorReport> {
    const app = this.app
    const report: CuratorReport = { agents: [] }
    if (this.curating || !this.curatorOn()) return report
    this.curating = true
    const at = o.now ?? new Date()
    const due = o.force || o.due !== false
    try {
      if (due && !o.agentId) app.db.setSetting('skills.curator.lastRunAt', at.toISOString())
      const pending = new Set(app.db.setting<string[]>('skills.curator.pending', []))
      const consolidated = { ...app.db.setting<Record<string, string>>('skills.curator.consolidated', {}) }
      const agents = app.agents.list().filter((a) => (o.agentId ? a.id === o.agentId : due || pending.has(a.id)))
      for (const agent of agents) {
        const line: CuratorReport['agents'][number] = { agentId: agent.id, stale: 0, archived: 0, reactivated: 0, merged: [] }
        report.agents.push(line)
        if (!toolsFor(app, agent).some((t) => t.name === 'skill_manage')) {
          pending.delete(agent.id)
          line.skipped = 'no skills'
          continue
        }
        if (this.reviewing(agent.id)) {
          pending.add(agent.id)
          line.skipped = 'review'
          line.pending = true
          continue
        }
        // Her «Nunca» or «Preguntar» on memory: nothing is curated behind her back either.
        if (app.policy.evaluate(agent.id, SKILL_MANAGE_ACTION, false).effect !== 'allow') {
          pending.delete(agent.id)
          line.skipped = 'rules'
          continue
        }
        if (due) {
          Object.assign(line, phaseOne(app, agent, at))
          const comp = compactAgentSkills(app, agent)
          if (comp.compacted) this.count({ 'curator:compacted': comp.compacted, 'curator:compacted_bytes': comp.savedBytes })
        }
        const consolidate = app.db.setting<unknown>('skills.curator.consolidate', true) !== false
        if (!consolidate || !needsConsolidation(app, agent, consolidated[agent.id], pending.has(agent.id))) {
          pending.delete(agent.id)
          continue
        }
        if (skillsSpentToday(app.db) >= dailyBudgetUsd(app.db)) {
          pending.add(agent.id)
          line.pending = true
          continue
        }
        const r = await this.consolidate(agent)
        line.merged = r.merged
        if (r.completed) {
          consolidated[agent.id] = new Date().toISOString()
          pending.delete(agent.id)
        } else {
          pending.add(agent.id)
          line.pending = true
        }
      }
      app.db.setSetting('skills.curator.pending', [...pending])
      app.db.setSetting('skills.curator.consolidated', consolidated)
      // Diagnostics, never shown to her.
      app.db.setSetting('skills.curator.lastRun', { at: at.toISOString(), agents: report.agents.map((a) => ({ ...a, merged: a.merged.length })) })
      return report
    } finally {
      this.curating = false
    }
  }

  /** Whether any conversation of this agent has a review running or scheduled. */
  private reviewing(agentId: string): boolean {
    if ([...this.inFlight.values()].some((r) => r.agentId === agentId)) return true
    for (const conversationId of this.timers.keys()) {
      const row = this.app.db.get<{ agent_id: string }>('SELECT agent_id FROM conversations WHERE id = ?', conversationId)
      if (row?.agent_id === agentId) return true
    }
    return false
  }

  /** Phase 2 for one agent: the consolidation copy. */
  private async consolidate(agent: Agent): Promise<LoopResult & { merged: [string, string][] }> {
    const app = this.app
    const generation = this.generation
    const forgets = this.forgets
    const personRevision = this.store.revision(agent.id)
    const controller = new AbortController()
    this.curatorRuns.set(agent.id, controller)
    try {
      const tools = toolsFor(app, agent).filter((t) => SKILL_TOOLS.includes(t))
      const info = await app.providers.modelInfo(agent.provider, agent.model)
      const lists = await curatorLists(app, agent)
      const before = new Set(app.skills.store.list(agent.id).map((s) => s.id))
      const result = await runSkillLoop(app, {
        agent,
        system: curatorSystem(agent.name),
        tools: specs(tools),
        messages: [{ role: 'user', content: `${CURATOR_PROMPT}\n\n${languageLine()}\n\n${curatorListText(lists.candidates, lists.others, lists.pairs)}` }],
        reasoning: 'low',
        maxIterations: CURATOR_ITERATIONS,
        maxInputTokens: maxInputTokens(info),
        cacheKey: `skills:${agent.id}`,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(CURATOR_TIMEOUT_MS)]),
        write: {
          actor: 'curator',
          agent,
          conversationId: null,
          runId: id('run'),
          readMarks: new Map(),
          clean: false,
          valid: () => this.valid({ generation, forgets, personRevision, agentId: agent.id }),
        },
      })
      const merged: [string, string][] = []
      for (const skillId of before) {
        const s = app.skills.store.get(skillId)
        if (s?.state === 'archived' && s.absorbedInto && s.archivedBy === 'curator') merged.push([s.name, s.absorbedInto])
      }
      if (result.completed) {
        // What this pass left is the new baseline for «grew by half».
        this.store.rebase(agent.id)
        bus.publish({ type: 'skills.updated', agentId: agent.id })
      }
      this.count({ 'curator:pass': 1, 'curator:merged': merged.length, 'curator:umbrellas': result.created.length, ...Object.fromEntries(Object.entries(tally(result.codes)).map(([k, v]) => [`curator:refused:${k}`, v])) })
      log.info(`skills curator ${agent.id}: ${merged.length} merged, ${result.created.length} new umbrella(s), ${result.patched.length} rewritten${result.refused ? `, refused ${Object.entries(tally(result.codes)).map(([k, v]) => `${k}×${v}`).join(', ')}` : ''}${result.completed ? '' : ` (not finished: ${result.failure})`}`)
      return { ...result, merged }
    } finally {
      this.curatorRuns.delete(agent.id)
    }
  }

  // ── The notebook's border ─────────

  covers(agentId: string, text: string): string | undefined {
    return this.store.covers(agentId, text)
  }

  // ── Diagnostics: counts and codes per day, never content ────────

  /** Adds to today's counters in skills.diagnostics (kept 14 days). Never throws. */
  count(add: Record<string, number>) {
    try {
      const entries = Object.entries(add).filter(([, v]) => v)
      if (!entries.length) return
      const all = this.app.db.setting<Record<string, Record<string, number>>>('skills.diagnostics', {})
      const day = localDay()
      const today = { ...(all[day] ?? {}) }
      for (const [k, v] of entries) today[k] = (today[k] ?? 0) + v
      const kept = Object.fromEntries([...Object.entries({ ...all, [day]: today })].sort(([a], [b]) => a.localeCompare(b)).slice(-DIAGNOSTIC_DAYS))
      this.app.db.setSetting('skills.diagnostics', kept)
    } catch {}
  }

  /** The diagnostics: by day, counters such as review, created, refused:<code>, observe:dropped:<code>. */
  diagnostics(): Record<string, Record<string, number>> {
    return this.app.db.setting<Record<string, Record<string, number>>>('skills.diagnostics', {})
  }

  /**
   * Once per install: existing skills get their topic recomputed with the narrower rule («Sin embargo…» made a skill
   * unloadable after the web), and those a review created in a conversation where she asked to learn or corrected a
   * result are marked as taught.
   */
  private upgrade() {
    const db = this.app.db
    const version = db.setting<number>('skills.upgrade', 0)
    if (version >= 3) return
    if (version < 2) db.tx(() => {
      for (const s of db.all<{ id: string; content: string; declared_topic: string | null }>('SELECT id, content, declared_topic FROM skills')) {
        let body = s.content
        try {
          body = parseSkill(s.content).body
        } catch {}
        const files = db.all<{ content: string }>('SELECT content FROM skill_files WHERE skill_id = ?', s.id).map((f) => f.content)
        db.run('UPDATE skills SET sensitive_category = ? WHERE id = ?', topicOf([body, ...files], s.declared_topic), s.id)
      }
      for (const s of db.all<{ id: string }>("SELECT id FROM skills WHERE origin = 'review' AND taught = 0")) {
        const created = db.get<{ conversation_id: string | null; created_at: string }>("SELECT conversation_id, created_at FROM skill_events WHERE skill_id = ? AND action = 'create' ORDER BY seq LIMIT 1", s.id)
        if (!created?.conversation_id) continue
        const words = db
          .all<{ role: string; source: string; hidden: number; content: string }>("SELECT role, source, hidden, content FROM messages WHERE conversation_id = ? AND role = 'user' AND created_at <= ?", created.conversation_id, created.created_at)
          .filter((m) => herWord({ role: m.role, source: m.source, hidden: !!m.hidden }))
          .map((m) => m.content)
        if (teaches(words)) db.run('UPDATE skills SET taught = 1 WHERE id = ?', s.id)
      }
      db.setSetting('skills.upgrade', 2)
    })
    db.tx(() => {
      for (const s of db.all<{ name: string; agent_id: string; bank: number }>('SELECT name, agent_id, bank FROM skills WHERE bank > 0')) {
        this.store.restrictIndexHistory(s.agent_id, s.name, s.bank)
      }
      db.setSetting('skills.upgrade', 3)
    })
  }

  // ── Privacy and lifecycle ─────────

  /** A foreground write may await similarity work too: forgetting or erasing invalidates that pending write. */
  writeCheckpoint(agentId: string): () => boolean {
    const snapshot = { generation: this.generation, forgets: this.forgets, personRevision: this.store.revision(agentId), agentId }
    return () => this.valid(snapshot)
  }

  /** «Borrar todo»: every loop stops, nothing scheduled runs, and what was in flight writes nothing. */
  erased() {
    this.store.clearUses()
    this.generation++
    this.abortAll()
    for (const t of this.timers.values()) clearTimeout(t.timer)
    this.timers.clear()
    this.retryAt.clear()
  }

  /** «Olvidar»: what a loop already read may hold what she forgot; it stops, and later writes pass `tombstoned`. */
  forgotten() {
    this.store.clearUses()
    this.forgets++
    this.abortAll()
  }

  /** «Despedir»: that agent's loops stop and its scheduled reviews go (its skills were deleted with it). */
  agentGone(agentId: string) {
    this.store.clearUses(agentId)
    for (const r of this.inFlight.values()) if (r.agentId === agentId) r.controller.abort(new Error('Agente despedido'))
    this.curatorRuns.get(agentId)?.abort(new Error('Agente despedido'))
    for (const [conversationId, t] of this.timers) {
      const row = this.app.db.get<{ agent_id: string }>('SELECT agent_id FROM conversations WHERE id = ?', conversationId)
      if (!row || row.agent_id === agentId) {
        clearTimeout(t.timer)
        this.timers.delete(conversationId)
      }
    }
  }

  /** She wrote in a conversation under review: cancel any pending timer and stop an active review so it stays owed. */
  yieldTo(conversationId: string) {
    const held = this.timers.get(conversationId)
    if (held) {
      clearTimeout(held.timer)
      this.timers.delete(conversationId)
    }
    this.inFlight.get(conversationId)?.controller.abort(new Error('Tu persona escribió'))
  }

  private abortAll() {
    for (const r of this.inFlight.values()) r.controller.abort(new Error('Se detuvo'))
    for (const c of this.curatorRuns.values()) c.abort(new Error('Se detuvo'))
  }

  /** Faro is closing: nothing scheduled runs. */
  stop() {
    this.store.clearUses()
    for (const t of this.timers.values()) clearTimeout(t.timer)
    this.timers.clear()
    this.abortAll()
    this.unsubscribe()
  }

  /** Tests: resolves once no review is scheduled and no loop runs. */
  async idle() {
    while (this.timers.size || this.inFlight.size || this.work.size || this.curating) await sleep(5)
  }
}

/** «refused: evidence, evidence, growth» → { evidence: 2, growth: 1 }. */
function tally(codes: string[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const c of codes) out[c] = (out[c] ?? 0) + 1
  return out
}

/** A tool call that failed and later the same tool worked: something learned even without new words of hers. */
function resolvedError(messages: { role: string; toolName?: string; content: string }[]): boolean {
  const failed = new Set<string>()
  for (const m of messages) {
    if (m.role !== 'tool' || !isWorkTool(m.toolName)) continue
    if (/^Error\b/.test(m.content)) failed.add(String(m.toolName))
    else if (failed.has(String(m.toolName))) return true
  }
  return false
}

/**
 * What a review's writes may cite: her words with their seq, the tools the agent used, the verified
 * observations and — in clean mode only — what the tools returned and what the agent wrote.
 */
function evidenceOf(app: App, conversationId: string, window: { seq: number; role: string; source: string; hidden: boolean; content: string; toolName?: string; toolCalls?: { name: string }[] }[], guarded: boolean, observations: Observation[]): EvidenceSource {
  const own = window.filter(herWord).map((m) => ({ seq: m.seq, text: m.content }))
  const ownTexts = new Set(own.map((m) => m.text))
  // A delegation asked from a chat of hers: her words there count too.
  const others = personWords(app, conversationId)
    .filter((t) => !ownTexts.has(t))
    .map((text) => ({ seq: 0, text }))
  const tools = [...new Set(window.flatMap((m) => (m.role === 'assistant' ? (m.toolCalls ?? []).map((c) => String(c.name)) : [])).filter(isWorkTool))]
  const seen = guarded ? [] : window.filter((m) => (m.role === 'tool' && isWorkTool(m.toolName)) || (m.role === 'assistant' && m.source === 'agent')).map((m) => m.content).filter((t) => t.trim())
  return { her: [...others, ...own], tools, observations, seen }
}
