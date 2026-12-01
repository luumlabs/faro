import type { App } from '../app.ts'
import type { Db } from '../db.ts'
import type { ProactiveMandate, Task } from './basics.ts'
import { bus } from '../bus.ts'
import { containedIn, normalize, quotedFrom, terms } from '../memory/memory.ts'
import { id, now, sha256, UserError } from '../util.ts'
import { say } from '../i18n/index.ts'

/*
 * Proactivity: the work nobody asked for. The design follows DeepSeek's research prototype dsh-superagent
 * (github.com/deepseek-ai/dsh-superagent-prototype, MIT; ideas only, no code was copied: docs/jueces/16):
 *
 *  - Work nobody asked for needs a rule the person keeps (DEFAULT_RULES until she edits them). Reflection names
 *    the rule a follow-up matches; without one, nothing is proposed.
 *  - Modes off / observe / auto. DeepSeek's observe only records what it would have done; Faro's observe asks the
 *    person (a question in Hoy), because she is both the operator who calibrates and the one being helped. What
 *    Faro would have proposed but did not (a second one the same day, no literal quote…) is still recorded.
 *  - Every proactive task carries a mandate: the mode and rules it was judged under and the person's literal
 *    words. Before an automatic one runs, and whenever the mode or the rules change, the mandate is checked again:
 *    out of auto mode it goes back to being a question; with proactivity off or its rule disabled it is withdrawn.
 *    Her «Sí» makes it hers, and then nothing revokes it.
 *  - Pending follow-ups stay subscribed to the conversation they came from: when she later says the interview was
 *    cancelled or moved, reflection drops or moves them, again only on her literal words.
 *  - Every judgment is a decision with its reason (proactive_decisions), and it leaves with her data export: why
 *    Faro proposed something or kept quiet.
 *  - A proposal nobody answered expires once its moment has passed: a stale question costs attention for nothing.
 */

export type ProactivityMode = 'off' | 'observe' | 'auto'
export interface ProactiveRule {
  id: string
  name: string
  enabled: boolean
  /** What kind of proactive work this rule allows, in the person's words (prompt text, never code). */
  instruction: string
}

export const DEFAULT_RULES: readonly ProactiveRule[] = [
  {
    id: 'seguimiento',
    name: 'Preguntar cómo le fue',
    enabled: true,
    instruction: 'Algo importante que te contó que va a pasar en una fecha (una cita, un examen, una entrevista, un viaje): preguntarle después cómo le fue.',
  },
  {
    id: 'plazo',
    name: 'Recordarle un plazo',
    enabled: true,
    instruction: 'Algo que dijo que tiene que hacer antes de una fecha que ella mencionó: recordárselo con algo de margen.',
  },
]

export const MAX_RULES = 12
/** A proposal nobody answered disappears this long after its moment. */
export const PROPOSAL_GRACE_MS = 12 * 3_600_000
/** Decisions older than this are pruned. */
const DECISION_DAYS = 90

export type DecisionOutcome = 'proposed' | 'scheduled' | 'ignored' | 'accepted' | 'declined' | 'expired' | 'demoted' | 'revoked' | 'dropped' | 'rescheduled'

export interface ProactiveDecision {
  id: string
  agentId: string | null
  conversationId: string | null
  taskId: string | null
  outcome: DecisionOutcome
  /** Why, in a few words a person reads. */
  reason: string
  mode: ProactivityMode
  policy: string
  rules: string[]
  title: string
  question: string
  evidence: string
  dueAt: string | null
  createdAt: string
}

/** What these functions use of the app (tests pass a small fake). */
export type ProactiveApp = Pick<App, 'db' | 'tasks' | 'activity'>

// ── Mode and rules ────────────────────────────────────────────────────────────────────────────────────────

export function proactivityMode(db: Db): ProactivityMode {
  const mode = db.setting<string>('proactivity', 'observe')
  return mode === 'off' || mode === 'auto' ? mode : 'observe'
}

const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')

function slug(name: string, n: number): string {
  const s = normalize(name).replace(/ /g, '-').slice(0, 40).replace(/-+$/, '')
  return s || `regla-${n + 1}`
}

/** Checks rules the person (or the app) sends; throws a UserError she can read. */
export function validateRules(input: unknown): ProactiveRule[] {
  if (!Array.isArray(input)) throw new UserError('Las reglas deben ser una lista')
  if (input.length > MAX_RULES) throw new UserError(`Como mucho ${MAX_RULES} reglas`)
  const seen = new Set<string>()
  return input.map((raw: any, n) => {
    const name = clean(raw?.name, 60)
    const instruction = clean(raw?.instruction, 600)
    if (!name) throw new UserError('Cada regla necesita un nombre')
    if (!instruction) throw new UserError(`Explica qué permite «${name}»`)
    const ruleId = typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim() : slug(name, n)
    if (!/^[a-z0-9_-]{1,40}$/.test(ruleId)) throw new UserError(`El id «${ruleId}» no vale: minúsculas, números y guiones`)
    if (seen.has(ruleId)) throw new UserError(`Hay dos reglas con el id «${ruleId}»`)
    seen.add(ruleId)
    return { id: ruleId, name, enabled: raw?.enabled !== false, instruction }
  })
}

export function proactivityRules(db: Db): ProactiveRule[] {
  const saved = db.setting<unknown>('proactivity.rules', null)
  if (Array.isArray(saved)) {
    try {
      return validateRules(saved)
    } catch {
      // A broken saved list falls back to the defaults rather than to no rules at all.
    }
  }
  return DEFAULT_RULES.map((r) => ({ ...r }))
}

export function enabledRules(db: Db): ProactiveRule[] {
  return proactivityRules(db).filter((r) => r.enabled)
}

/** Changes whenever the mode or an enabled rule changes; recorded on every mandate and decision. */
export function proactivityVersion(db: Db): string {
  const rules = enabledRules(db).map((r) => [r.id, r.instruction])
  return sha256(JSON.stringify({ mode: proactivityMode(db), rules })).slice(0, 12)
}

// ── Decisions ─────────────────────────────────────────────────────────────────────────────────────────────

export function recordDecision(
  db: Db,
  d: { outcome: DecisionOutcome; reason: string; agentId?: string | null; conversationId?: string | null; taskId?: string | null; mode?: ProactivityMode; rules?: string[]; title?: string; question?: string; evidence?: string; dueAt?: string | null },
): ProactiveDecision {
  // A decision quotes the conversation it came from and goes with it: only a conversation that still exists.
  const conversationId = d.conversationId && db.get('SELECT 1 FROM conversations WHERE id = ?', d.conversationId) ? d.conversationId : null
  const decision: ProactiveDecision = {
    id: id('pdc'),
    agentId: d.agentId ?? null,
    conversationId,
    taskId: d.taskId ?? null,
    outcome: d.outcome,
    reason: clean(d.reason, 200),
    mode: d.mode ?? proactivityMode(db),
    policy: proactivityVersion(db),
    rules: (d.rules ?? []).filter((r) => typeof r === 'string').slice(0, 5),
    title: clean(d.title, 140),
    question: clean(d.question, 120),
    evidence: clean(d.evidence, 300),
    dueAt: d.dueAt && !Number.isNaN(Date.parse(d.dueAt)) ? new Date(d.dueAt).toISOString() : null,
    createdAt: now(),
  }
  db.insert('proactive_decisions', {
    id: decision.id,
    agent_id: decision.agentId,
    conversation_id: decision.conversationId,
    task_id: decision.taskId,
    outcome: decision.outcome,
    reason: decision.reason,
    mode: decision.mode,
    policy: decision.policy,
    rules: JSON.stringify(decision.rules),
    title: decision.title,
    question: decision.question,
    evidence: decision.evidence,
    due_at: decision.dueAt,
    created_at: decision.createdAt,
  })
  return decision
}

// ── Mandates ──────────────────────────────────────────────────────────────────────────────────────────────

/** Bind a mandate to the meaning of its own rules, not their labels, order or unrelated rules. */
function mandatePolicy(db: Db, ruleIds: string[]): string {
  const rules = enabledRules(db).filter((r) => ruleIds.includes(r.id)).map((r) => [r.id, r.instruction]).sort(([a], [b]) => a!.localeCompare(b!))
  return `rules-v1:${sha256(JSON.stringify(rules))}`
}

export function newMandate(db: Db, input: { mode: 'observe' | 'auto'; rules: string[]; evidence: string; conversationId?: string | null; fromSeq?: number | null; toSeq?: number | null }): ProactiveMandate {
  return {
    mode: input.mode,
    rules: input.rules,
    evidence: clean(input.evidence, 300),
    conversationId: input.conversationId ?? null,
    fromSeq: input.fromSeq ?? null,
    toSeq: input.toSeq ?? null,
    policy: mandatePolicy(db, input.rules),
    at: now(),
  }
}

export type MandateVerdict = { keep: true } | { keep: false; action: 'demote' | 'revoke'; reason: string }

/**
 * Does a proactive task still have the authority it was given? Only Faro's own judgment is checked again: what
 * the person accepted (createdBy 'user') is hers, and a task that already ran has nothing left to authorize.
 */
export function revalidate(db: Db, task: Task): MandateVerdict {
  const m = task.mandate
  if (!m || task.createdBy === 'user' || task.lastRunAt) return { keep: true }
  const mode = proactivityMode(db)
  if (mode === 'off') return { keep: false, action: 'revoke', reason: 'apagaste la proactividad' }
  const all = proactivityRules(db)
  const lost = m.rules.filter((r) => !all.some((x) => x.id === r && x.enabled))
  if (!m.rules.length || lost.length) {
    const names = lost.map((r) => all.find((x) => x.id === r)?.name ?? r)
    return { keep: false, action: 'revoke', reason: names.length ? `la regla «${names.join('», «')}» ya no está activa` : 'no tiene ninguna regla' }
  }
  // Older mandates only kept a whole-policy hash. Compare it under their original mode so an auto → observe
  // change still asks first, but never assume that a surviving rule ID means its instruction is unchanged.
  const currentPolicy = m.policy.startsWith('rules-v1:')
    ? mandatePolicy(db, m.rules)
    : sha256(JSON.stringify({ mode: m.mode, rules: enabledRules(db).map((r) => [r.id, r.instruction]) })).slice(0, 12)
  if (m.policy !== currentPolicy) return { keep: false, action: 'revoke', reason: 'cambiaste lo que permiten sus reglas' }
  if (task.enabled && task.createdBy === 'agent' && mode !== 'auto') return { keep: false, action: 'demote', reason: 'ya no está en automático: primero te lo pregunto' }
  return { keep: true }
}

/** Applies revalidate(): returns whether the task may go on as it is. */
export function enforceMandate(app: ProactiveApp, task: Task): boolean {
  const verdict = revalidate(app.db, task)
  if (verdict.keep) return true
  const m = task.mandate!
  if (verdict.action === 'revoke') app.tasks.delete(task.id)
  else {
    app.db.update('tasks', task.id, { enabled: 0, created_by: 'suggested', updated_at: now() })
    bus.publish({ type: 'task.updated' })
  }
  recordDecision(app.db, {
    outcome: verdict.action === 'revoke' ? 'revoked' : 'demoted',
    reason: verdict.reason,
    agentId: task.agentId,
    conversationId: m.conversationId,
    taskId: task.id,
    rules: m.rules,
    title: task.title,
    question: task.question ?? '',
    evidence: m.evidence,
    dueAt: task.nextRunAt,
  })
  app.activity.add(task.agentId, 'task', say(verdict.action === 'revoke' ? 'proactivity.retiroElSeguimiento' : 'proactivity.pasoAPregunta', { title: task.title, reason: verdict.reason }), { taskId: task.id, proactive: verdict.action })
  return false
}

/** Proactive tasks that have not run yet, of one agent or all. */
export function pendingFollowups(app: Pick<App, 'tasks'>, agentId?: string, limit = 10): Task[] {
  return app.tasks
    .list(agentId)
    .filter((t) => t.mandate && !t.lastRunAt && (t.enabled || t.createdBy === 'suggested'))
    .slice(0, limit)
}

/** After the mode or the rules change: every pending proactive task is checked against them. Returns how many changed. */
export function reconcileProactive(app: ProactiveApp): number {
  let changed = 0
  for (const task of pendingFollowups(app, undefined, 500)) if (!enforceMandate(app, task)) changed++
  return changed
}

// ── Expiry ────────────────────────────────────────────────────────────────────────────────────────────────

/** A one-off proposal whose moment passed more than PROPOSAL_GRACE_MS ago, still unanswered. */
export function isStaleProposal(task: Pick<Task, 'createdBy' | 'enabled' | 'schedule' | 'nextRunAt'>, at = Date.now()): boolean {
  return task.createdBy === 'suggested' && !task.enabled && task.schedule.type === 'once' && !!task.nextRunAt && Date.parse(task.nextRunAt) < at - PROPOSAL_GRACE_MS
}

/** Unanswered proposals that went stale leave Hoy (not counted as a «no»); old decisions are pruned. */
export function expireProposals(app: ProactiveApp, at = new Date()): number {
  const cutoff = new Date(at.getTime() - PROPOSAL_GRACE_MS).toISOString()
  let n = 0
  for (const r of app.db.all("SELECT id FROM tasks WHERE created_by = 'suggested' AND enabled = 0 AND next_run_at IS NOT NULL AND next_run_at < ?", cutoff)) {
    let task: Task
    try {
      task = app.tasks.get(r.id)
    } catch {
      continue
    }
    if (!isStaleProposal(task, at.getTime())) continue
    app.tasks.delete(task.id)
    recordDecision(app.db, {
      outcome: 'expired',
      reason: 'pasó su momento sin respuesta',
      agentId: task.agentId,
      conversationId: task.mandate?.conversationId,
      taskId: task.id,
      rules: task.mandate?.rules,
      title: task.title,
      question: task.question ?? '',
      evidence: task.mandate?.evidence,
      dueAt: task.nextRunAt,
    })
    n++
  }
  app.db.run('DELETE FROM proactive_decisions WHERE created_at < ?', new Date(at.getTime() - DECISION_DAYS * 86_400_000).toISOString())
  return n
}

// ── What reflection reads and may change ──────────────────────────────────────────────────────────────────

/** The rules and the pending follow-ups, for the reflection's user message (the system prompt stays cached). */
export function proactivitySection(db: Db, mode: ProactivityMode, pending: Task[]): string {
  const rules = enabledRules(db)
  const parts = [
    mode === 'off' || !rules.length
      ? '## Reglas de proactividad\n(ninguna activa: followups = [])'
      : `## Reglas de proactividad (solo propones si una encaja; su id va en "rule")\n${rules.map((r) => `- ${r.id}: ${r.name}. ${r.instruction}`).join('\n')}`,
  ]
  if (pending.length) {
    const line = (t: Task) => `[${t.id}] ${t.title}${t.question ? ` — «${t.question}»` : ''} — ${t.nextRunAt ?? 'sin fecha'}${t.enabled ? '' : ' (aún sin su sí)'}`
    parts.push(`## Seguimientos pendientes (no los repitas; usa followup_updates si lo que dijo PERSONA los deja sin sentido o les cambia la fecha)\n${pending.map(line).join('\n')}`)
  }
  return parts.join('\n\n')
}

/** Distinctive words (5+ letters) of a pending follow-up that also appear in what she said. */
export function mentionsPending(said: string, pending: Task[]): boolean {
  const words = terms(said)
  if (!words.length) return false
  return pending.some((t) => terms(`${t.title} ${t.question ?? ''}`).some((w) => w.length >= 5 && containedIn([w], words) > 0))
}

/** Is a new follow-up the same as one already pending? */
export function similarPending(f: { title: string; question: string }, pending: Task[]): Task | undefined {
  const b = terms(`${f.title} ${f.question}`)
  return pending.find((t) => {
    const a = terms(`${t.title} ${t.question ?? ''}`)
    return a.length >= 2 && b.length >= 2 && Math.max(containedIn(a, b), containedIn(b, a)) >= 0.7
  })
}

/**
 * Later words drop or move a pending follow-up ("la entrevista se canceló", "al final es el lunes"). Only the
 * follow-ups shown to the model, only with the person's literal words, never one that already ran.
 */
export function applyFollowupUpdates(app: ProactiveApp, input: { agentId: string; updates: unknown; personTexts: string[]; pending: Task[]; conversationId?: string | null }): number {
  const shown = new Map(input.pending.map((t) => [t.id, t]))
  let n = 0
  for (const u of (Array.isArray(input.updates) ? input.updates : []).slice(0, 3)) {
    if (!u || typeof u !== 'object') continue
    const was = typeof u.id === 'string' ? shown.get(u.id) : undefined
    if (!was || (u.op !== 'drop' && u.op !== 'reschedule')) continue
    let task: Task
    try {
      task = app.tasks.get(was.id)
    } catch {
      continue
    }
    if (task.lastRunAt) continue
    const base = { agentId: input.agentId, conversationId: input.conversationId ?? task.mandate?.conversationId, taskId: task.id, rules: task.mandate?.rules, title: task.title, question: task.question ?? '', evidence: clean(u.evidence, 300) }
    if (!quotedFrom(u.evidence, input.personTexts)) {
      recordDecision(app.db, { ...base, outcome: 'ignored', reason: `cambio sin cita literal de tu persona (${u.op === 'drop' ? 'quitar' : 'mover'})`, dueAt: task.nextRunAt })
      continue
    }
    if (u.op === 'drop') {
      app.tasks.delete(task.id)
      recordDecision(app.db, { ...base, outcome: 'dropped', reason: 'lo que dijo después lo deja sin sentido', dueAt: task.nextRunAt })
      app.activity.add(task.agentId, 'task', say('proactivity.quitoElSeguimientoTitleYaNo', { title: task.title }), { taskId: task.id, proactive: 'dropped' })
      n++
      continue
    }
    const when = typeof u.when === 'string' ? Date.parse(u.when) : NaN
    if (!Number.isFinite(when) || when <= Date.now() + 60_000 || when > Date.now() + 366 * 86_400_000) {
      recordDecision(app.db, { ...base, outcome: 'ignored', reason: 'fecha nueva inválida', dueAt: task.nextRunAt })
      continue
    }
    const at = new Date(when).toISOString()
    app.tasks.update(task.id, { schedule: { type: 'once', at } })
    const question = clean(u.question, 120)
    if (question && question.length <= 90 && question.endsWith('?')) app.db.update('tasks', task.id, { question })
    recordDecision(app.db, { ...base, question: question || base.question, outcome: 'rescheduled', reason: 'cambió la fecha', dueAt: at })
    app.activity.add(task.agentId, 'task', say('proactivity.movioElSeguimientoTitle', { title: task.title }), { taskId: task.id, proactive: 'rescheduled', at })
    n++
  }
  return n
}
