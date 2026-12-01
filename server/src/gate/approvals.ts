import { createPublicKey, verify } from 'node:crypto'
import type { Db } from '../db.ts'
import { bus } from '../bus.ts'
import { id, log, now, parseJson, sha256, UserError } from '../util.ts'
import { asksMoney, categoryWords, ruleExpiry, touchesSecrets, type Action, type Policy, type Rule, type RuleConditions, type Tier } from './policy.ts'
import { language, say, type Key } from '../i18n/index.ts'

export type Decision = 'approve' | 'always' | 'deny'

/**
 * What «Siempre» (or «Hoy») on this card would really do, computed by the gate itself: the card offers it only
 * when it means something and is safe, and says exactly how far it reaches.
 */
export interface AlwaysScope {
  offered: boolean
  /** Why it is not offered, in the person's words. */
  why?: string
  /** Who could do what without asking, and how broadly («cualquier botón de ese sitio, no solo este»). */
  scope?: string
  /** When Faro would still ask anyway. */
  caveat?: string
}

export interface Approval {
  id: string
  agentId: string
  conversationId: string | null
  tool: string
  category: string
  tier: Tier
  title: string
  details: Record<string, string>
  action: Action
  actionHash: string
  tainted: boolean
  status: 'pending' | 'approved' | 'denied' | 'expired'
  decidedBy: string | null
  decidedAt: string | null
  expiresAt: string
  createdAt: string
  /** The delegated task the acting agent was working on, if any. */
  taskId: string | null
  /** Pending approvals: what «Siempre» / «Hoy» would do (see AlwaysScope). */
  always?: AlwaysScope
  /**
   * A step the agent did not wait for (agents/runtime.ts): asked (pending) · queued (approved, waits its turn) ·
   * running · done · dropped (it did not run). Null for asks a run waited for.
   */
  stepState: 'asked' | 'queued' | 'running' | 'done' | 'dropped' | null
  /** Approved and queued behind an earlier ask on the same site or app, still undecided: its title. */
  waitsFor?: string
  /** What the step will run still carries something she asked to forget after it was asked (agents/runtime.ts). */
  carriesForgotten?: true
}

/** Tools whose approval can never become a standing rule («Siempre»): each grant between agents is the person's. */
// payment_trust: its approval is itself the standing rule she chose in her own words; a second one made from the card
// (another scope, other limits) would be a rule nobody ordered.
const NEVER_ALWAYS = new Set(['agent_grant_request', 'agent_collaborate', 'browser_verification', 'browser_client_certificate', 'payment_trust', 'purchase_authorize'])

/** What a «Siempre» lets an agent do, by tool, in the person's words and language (the kind of action otherwise). */
const ALWAYS_VERB: Record<string, Key> = {
  browser_click: 'approvals.verboPulsarBotones',
  browser_key: 'approvals.verboPulsarTeclas',
  browser_type: 'approvals.verboFormularios',
  browser_actions: 'approvals.verboPasos',
  browser_upload: 'approvals.verboSubir',
  browser_fill_login: 'approvals.verboEntrar',
  payment_authorize: 'approvals.verboPagar',
  mail_send: 'approvals.verboCorreos',
  imessage_send: 'approvals.verboMensajes',
  plugin_create: 'approvals.verboPlugins',
}

const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1)

function moneyText(cents: number, currency?: string) {
  return `${(cents / 100).toLocaleString(language().locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency ?? ''}`.trim()
}

export interface Decider {
  /** Who decided: 'desktop', a device id, or 'system'. */
  by: string
  /** True when the decision was confirmed with biometrics (Touch ID in the desktop app, or a Face ID signature). */
  strong: boolean
}

function toApproval(r: any): Approval {
  return {
    id: r.id,
    agentId: r.agent_id,
    conversationId: r.conversation_id,
    tool: r.tool,
    category: r.category,
    tier: r.tier,
    title: r.title,
    details: parseJson(r.details, {}),
    action: parseJson(r.action, {} as Action),
    actionHash: r.action_hash,
    tainted: !!r.tainted,
    status: r.status,
    decidedBy: r.decided_by,
    decidedAt: r.decided_at,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
    taskId: r.task_id ?? null,
    stepState: r.step_state ?? null,
  }
}

/** The exact bytes a phone signs with its Secure Enclave key to approve. */
/** Allow rules in these categories act with real consequences and no question: creating one needs Face ID / Touch ID. */
export const STRONG_RULE_CATEGORIES = new Set(['*', 'payments', 'credentials', 'browser', 'browser_submit', 'mac_sensitive', 'shell', 'messages', 'plugins', 'mcp'])

/** What a phone signs to remove «Preguntar» or «Nunca» rules (removing them lets agents do more). */
export function ruleDeleteMessage(nonce: string, ruleIds: string[]) {
  return `faro-rule-delete:v1:${nonce}:${[...ruleIds].sort().join(',')}`
}

export function approvalMessage(a: Pick<Approval, 'id' | 'actionHash'>, decision: Decision, rule?: unknown) {
  // "always" also signs the limits the person chose, so they cannot be swapped in transit.
  return `faro-approval:v2:${a.id}:${decision}:${a.actionHash}:${decision === 'always' ? JSON.stringify(rule ?? null) : '-'}`
}

export interface AskInput {
  agentId: string
  conversationId: string | null
  action: Action
  tainted: boolean
  timeoutMs?: number
  signal?: AbortSignal
  taskId?: string | null
  chain?: string
  reason?: string
}

export interface RuleInput {
  agentId?: string | null
  category?: string
  tool?: string
  effect: string
  conditions?: unknown
  expiresAt?: string | null
  /** A rule this one takes the place of (moving a row of the Escalera): created first, then that one goes. */
  replaces?: string | null
}

/** Exactly what a phone signs to create a rule: every field that changes what the rule allows, plus a one-time nonce. */
/** What a phone signs with Face ID to turn automatic mode on (one-time nonce, like rules). */
export function autonomyMessage(nonce: string, mode: string) {
  return `faro-autonomy:v1:${nonce}:${mode}`
}

export function ruleMessage(nonce: string, r: RuleInput) {
  const canonical = JSON.stringify({ agentId: r.agentId ?? null, category: r.category ?? '*', tool: r.tool ?? '*', effect: r.effect, conditions: r.conditions ?? {}, expiresAt: r.expiresAt ?? null, ...(r.replaces ? { replaces: r.replaces } : {}) })
  return `faro-rule:v2:${nonce}:${canonical}`
}

export function verifyDeviceSignature(publicKeySpkiB64: string, message: string, signatureB64: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeySpkiB64, 'base64'), format: 'der', type: 'spki' })
    const sig = Buffer.from(signatureB64, 'base64')
    if (verify('sha256', Buffer.from(message), key, sig)) return true
    // CryptoKit raw (r||s) signatures are 64 bytes; accept them too.
    return sig.length === 64 && verify('sha256', Buffer.from(message), { key, dsaEncoding: 'ieee-p1363' }, sig)
  } catch {
    return false
  }
}

export class Approvals {
  private waiters = new Map<string, (a: Approval) => void>()
  /** Outcomes a full disk refused to write: the waiting run already heard them; retryWrites() stores them. */
  private unwritten = new Map<string, { status: Approval['status']; by: string }>()

  private db: Db
  private policy: Policy

  /** What was pending when the previous process ended and could not outlive it: expired at boot; its conversations are told (noteLeftovers). */
  readonly leftovers: Approval[]

  constructor(db: Db, policy: Policy) {
    this.db = db
    this.policy = policy
    // An ask in a conversation that the agent did not wait for keeps its step on disk: it outlives an update or a crash
    // (the runtime hangs it again at start, recover()), so her yes still runs it. Anything else pending was waited for
    // by a run that is gone (a delegated task's ask), and expires.
    const ts = Date.now()
    const kept = (r: any) => !!r.step && r.step_state === 'asked' && !!r.conversation_id && !r.task_id && Date.parse(r.expires_at) > ts
    const pending = this.db.all("SELECT * FROM approvals WHERE status = 'pending'")
    this.leftovers = pending.filter((r) => !kept(r)).map(toApproval)
    for (const r of pending) if (!kept(r)) this.db.run("UPDATE approvals SET status = 'expired', decided_by = 'restart', decided_at = ? WHERE id = ? AND status = 'pending'", now(), r.id)
  }

  list(status?: string, limit = 100): Approval[] {
    return (status
      ? this.db.all('SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC LIMIT ?', status, limit)
      : this.db.all('SELECT * FROM approvals ORDER BY created_at DESC LIMIT ?', limit)
    )
      .map(toApproval)
      .map((a) => (a.status === 'pending' ? { ...a, always: this.alwaysScope(a) } : a))
  }

  /** The standing rule «Siempre» (or «Hoy») would create: scoped by the action itself; only money limits are the person's. */
  private ruleFor(approval: Approval, override?: { conditions?: RuleConditions; agentWide?: boolean }): Omit<Rule, 'id' | 'uses' | 'createdAt' | 'expiresAt' | 'note'> {
    const a = approval.action
    const conditions: RuleConditions = {}
    if (a.domain) conditions.domain = a.domain
    if (a.merchant) conditions.merchant = a.merchant
    if (a.app) conditions.app = a.app
    if (a.amountCents !== undefined) {
      conditions.currency = a.currency
      const max = Number(override?.conditions?.maxAmountCents)
      conditions.maxAmountCents = Number.isFinite(max) && max > 0 ? Math.round(max) : a.amountCents
      const b = override?.conditions?.budget
      if (b && Number(b.amountCents) > 0 && ['day', 'week', 'month'].includes(b.period)) conditions.budget = { amountCents: Math.round(Number(b.amountCents)), period: b.period }
    }
    return { agentId: override?.agentWide === false ? null : approval.agentId, category: a.category, tool: a.tool, conditions, effect: 'allow' }
  }

  /**
   * Whether «Siempre» / «Hoy» make sense here and what they would really allow, judged by the gate with the would-be
   * rule. Never offered for grants between agents, for the terminal (it would cover any command), for Faro's own
   * secrets, for money without an amount and a site, or when a rule of hers would ask (or block) anyway.
   */
  alwaysScope(approval: Approval, override?: { conditions?: RuleConditions; agentWide?: boolean }): AlwaysScope {
    const a = approval.action
    if (approval.tool === 'payment_trust') return { offered: false, why: say('approvals.noSiempreConfianzaPago') }
    if (NEVER_ALWAYS.has(approval.tool)) {
      return {
        offered: false,
        why:
          approval.tool === 'browser_verification'
            ? say('approvals.noSiempreVerificacion')
            : approval.tool === 'purchase_authorize'
              ? say('approvals.noSiempreAutorizarCompra')
              : approval.tool === 'browser_client_certificate'
                ? say('approvals.noSiempreCertificado')
                : say('approvals.noSiempreEntreAgentes'),
      }
    }
    if (a.category === 'shell' || touchesSecrets(a)) return { offered: false, why: say('approvals.noSiempreTerminal') }
    if (asksMoney(a) && (a.amountCents === undefined || !(a.domain || a.merchant))) {
      return { offered: false, why: say('approvals.noSiempreDinero') }
    }
    const would = this.ruleFor(approval, override)
    const rule: Rule = { ...would, id: 'rul_would', note: '', uses: 0, expiresAt: null, createdAt: now() }
    const clean = this.policy.evaluate(approval.agentId, a, false, [rule])
    if (clean.effect === 'deny') return { offered: false, why: say('approvals.noSiempreReglaNunca') }
    if (clean.effect !== 'allow') return { offered: false, why: say('approvals.noSiempreReglaPreguntar') }
    const tainted = this.policy.evaluate(approval.agentId, a, true, [rule]).effect !== 'allow'
    const agent = would.agentId ? (this.db.get<{ name: string }>('SELECT name FROM agents WHERE id = ?', would.agentId)?.name ?? say('approvals.esteAgente')) : null
    const who = agent ? say('approvals.soloAgente', { agent }) : say('approvals.tusAgentes')
    const site = a.domain ?? a.merchant
    const where = site ?? a.app
    let scope: string
    if (asksMoney(a)) {
      const c = would.conditions
      const budget = c.budget ? say('approvals.alcancePresupuesto', { amount: moneyText(c.budget.amountCents, c.currency) }) : ''
      scope = say('approvals.alcancePago', { who, where, max: moneyText(c.maxAmountCents!, c.currency), budget })
    } else {
      const own = /^(mcp|plugin)__/.test(a.tool)
      const known = ALWAYS_VERB[a.tool]
      const verb = known ? say(known) : own ? lowerFirst(a.title) : categoryWords(a.category)
      scope = where ? say(site ? 'approvals.alcanceSitio' : 'approvals.alcanceApp', { who, verb, where }) : say('approvals.alcanceTodo', { who, verb })
    }
    return { offered: true, scope, caveat: tainted ? say('approvals.alcanceAunAsi') : undefined }
  }

  get(approvalId: string): Approval {
    const r = this.db.get('SELECT * FROM approvals WHERE id = ?', approvalId)
    if (!r) throw new UserError(say('approvals.aprobacionNoEncontrada'), 404)
    return toApproval(r)
  }

  /** Creates a pending approval and resolves when a person decides it, it expires, or the run is aborted. */
  /**
   * `taskId` and `chain`: the acting agent works on a task for others; the card says so («Compras, por encargo de
   * Faro») in a details row, and canceling the task expires the approval.
   */
  async request(input: AskInput): Promise<Approval> {
    return this.ask(input).decided
  }

  /** Like request(), but hands back the pending approval at once (its id and order) with the decision to come. */
  ask(input: AskInput): { approval: Approval; decided: Promise<Approval> } {
    const approvalId = id('apr')
    const ts = now()
    const expiresAt = new Date(Date.now() + (input.timeoutMs ?? 15 * 60_000)).toISOString()
    const actionJson = JSON.stringify(input.action)
    this.db.insert('approvals', {
      id: approvalId,
      agent_id: input.agentId,
      conversation_id: input.conversationId,
      tool: input.action.tool,
      category: input.action.category,
      tier: input.action.tier,
      title: input.action.title,
      details: JSON.stringify({ ...input.action.details, ...(input.chain ? { 'Por encargo de': input.chain } : {}), ...(input.reason ? { 'Por qué te pregunto': input.reason } : {}) }),
      action: actionJson,
      action_hash: sha256(actionJson),
      tainted: input.tainted ? 1 : 0,
      status: 'pending',
      expires_at: expiresAt,
      created_at: ts,
      task_id: input.taskId ?? null,
    })
    const stored = this.get(approvalId)
    const approval = { ...stored, always: this.alwaysScope(stored) }
    bus.publish({ type: 'approval.created', approval })
    return { approval, decided: this.waitFor(approvalId, expiresAt, input.signal) }
  }

  /** The decision to come for an ask already pending (one kept across a restart, hung again by the runtime). */
  wait(approvalId: string): Promise<Approval> {
    let current: Approval
    try {
      current = this.get(approvalId)
    } catch {
      return Promise.resolve({ id: approvalId, status: 'expired', decidedBy: 'deleted' } as Approval)
    }
    if (current.status !== 'pending') return Promise.resolve(current)
    return this.waitFor(approvalId, current.expiresAt)
  }

  private waitFor(approvalId: string, expiresAt: string, signal?: AbortSignal): Promise<Approval> {
    return new Promise<Approval>((resolve) => {
      const finish = (a: Approval) => {
        clearTimeout(timer)
        this.waiters.delete(approvalId)
        resolve(a)
      }
      // The timer's clock stops while the Mac sleeps: expireDue() (every tick) checks the stored expires_at too.
      const timer = setTimeout(() => finish(this.settle(approvalId, 'expired', 'system')), Math.max(0, Date.parse(expiresAt) - Date.now()))
      // A pending card never keeps the process alive on its own (the server's socket does).
      timer.unref?.()
      signal?.addEventListener('abort', () => this.waiters.has(approvalId) && finish(this.settle(approvalId, 'expired', 'stop')), { once: true })
      this.waiters.set(approvalId, finish)
    })
  }

  private write(approvalId: string, status: Approval['status'], by: string) {
    this.db.run("UPDATE approvals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'", status, by, now(), approvalId)
  }

  private close(approvalId: string, status: Approval['status'], by: string): Approval {
    this.write(approvalId, status, by)
    const approval = this.get(approvalId)
    bus.publish({ type: 'approval.decided', approval })
    return approval
  }

  /**
   * close() for what nobody decides (it expired, the run stopped, its task or chat went): a write the disk refuses
   * never leaves the waiting run hanging. It hears the outcome now; the row is written once the disk allows.
   */
  private settle(approvalId: string, status: Approval['status'], by: string): Approval {
    try {
      return this.close(approvalId, status, by)
    } catch (e: any) {
      log.warn(`approval ${approvalId} (${status}) not written yet:`, e?.message ?? e)
      this.unwritten.set(approvalId, { status, by })
      let current: Approval | undefined
      try {
        current = this.get(approvalId)
      } catch {}
      const approval: Approval = { ...(current ?? ({ id: approvalId } as Approval)), status, decidedBy: by, decidedAt: now() }
      bus.publish({ type: 'approval.decided', approval })
      return approval
    }
  }

  /** Writes the outcomes a full disk refused (app.ts calls it every tick). */
  retryWrites() {
    for (const [approvalId, w] of [...this.unwritten]) {
      try {
        this.write(approvalId, w.status, w.by)
        this.unwritten.delete(approvalId)
      } catch {}
    }
  }

  /**
   * Pending approvals whose time is up by the wall clock. Timers do not run while the Mac sleeps, so after a wake
   * this is what expires them (app.ts calls it every tick), and decide() checks the same before accepting a yes.
   */
  expireDue(at = new Date()) {
    for (const r of this.db.all("SELECT id FROM approvals WHERE status = 'pending' AND expires_at <= ?", at.toISOString())) {
      const closed = this.settle(r.id, 'expired', 'system')
      this.waiters.get(r.id)?.(closed)
    }
  }

  /**
   * `always` creates an allow rule scoped by the action. With `ruleOverride.expiresAt` it is temporary ("Hoy":
   * the end of the person's day); the phone's signature already covers it because it signs the whole rule.
   */
  decide(approvalId: string, decision: Decision, decider: Decider, ruleOverride?: { conditions?: RuleConditions; agentWide?: boolean; expiresAt?: string | null }): Approval {
    const approval = this.get(approvalId)
    if (decision === 'always' && NEVER_ALWAYS.has(approval.tool)) decision = 'approve'
    if (approval.status !== 'pending') throw new UserError(say('approvals.estaAprobacionYaSeResolvio'), 409)
    // Its time is up (its timer may not have fired: the Mac slept): a late yes runs nothing (fail-closed on NaN).
    const expiresAtMs = Date.parse(approval.expiresAt)
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
      const closed = this.settle(approvalId, 'expired', 'system')
      this.waiters.get(approvalId)?.(closed)
      throw new UserError(say('approvals.estaAprobacionYaVencioSi'), 409)
    }
    if (decision !== 'deny' && approval.tier >= 3 && !decider.strong) {
      throw new UserError(say('approvals.estaAccionNecesitaFaceIdO'), 403)
    }
    // Validated before anything is written, so a bad date leaves the approval pending.
    const expiresAt = decision === 'always' ? ruleExpiry(ruleOverride?.expiresAt) : null
    if (decision === 'always') {
      // Refused, not quietly downgraded: the card said what «Siempre» would do, and here it would do nothing or
      // too much (money without an amount and a site, any terminal command, a rule of hers that asks anyway).
      const scope = this.alwaysScope(approval, ruleOverride)
      if (!scope.offered) throw new UserError(say('approvals.siempreNoDisponible', { which: expiresAt ? say('approvals.etiquetaHoy') : say('approvals.etiquetaSiempre'), why: scope.why ?? '' }).replace(/\s{2,}/g, ' ').trim(), 400)
    }
    // The rule and the decision are written together: a full disk never leaves a new rule behind a card that still
    // shows pending (or a decision without the rule she chose).
    this.db.tx(() => {
      // The rule is scoped by the action itself; the person may only tighten or set the money limits.
      if (decision === 'always') this.policy.addRule({ ...this.ruleFor(approval, ruleOverride), note: `${expiresAt ? 'Temporal · creada' : 'Creada'} al aprobar: ${approval.action.title}`, expiresAt })
      this.write(approvalId, decision === 'deny' ? 'denied' : 'approved', decider.by)
    })
    const result = this.get(approvalId)
    bus.publish({ type: 'approval.decided', approval: result })
    this.waiters.get(approvalId)?.(result)
    return result
  }

  /** One pending approval is withdrawn (its step can no longer run): a yes afterwards finds nothing pending. */
  expire(approvalId: string, by: string) {
    if (this.db.get("SELECT 1 FROM approvals WHERE id = ? AND status = 'pending'", approvalId)) {
      const closed = this.settle(approvalId, 'expired', by)
      this.waiters.get(approvalId)?.(closed)
    }
  }

  /** A canceled task's pending approvals expire: nobody is left to act on them. */
  expireForTask(taskId: string) {
    for (const r of this.db.all("SELECT id FROM approvals WHERE task_id = ? AND status = 'pending'", taskId)) {
      const closed = this.settle(r.id, 'expired', 'system')
      this.waiters.get(r.id)?.(closed)
    }
  }

  /**
   * A conversation's pending approvals are withdrawn: the person stopped it (`stop`) or deleted it (`deleted`). A
   * yes that arrives afterwards finds nothing pending, so nothing runs.
   */
  expireForConversation(conversationId: string, by: 'stop' | 'deleted') {
    for (const r of this.db.all("SELECT id FROM approvals WHERE conversation_id = ? AND status = 'pending'", conversationId)) {
      const closed = this.settle(r.id, 'expired', by)
      this.waiters.get(r.id)?.(closed)
    }
  }

  pendingCount(): number {
    return Number(this.db.get("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'")?.n ?? 0)
  }
}
