import type { Db } from '../db.ts'
import { Notifications } from './basics.ts'
import { costOf, resolvePrice, usd, validPrice, type Price, type PriceOverride } from '../providers/prices.ts'
import type { ModelInfo, Usage } from '../providers/types.ts'
import { id, log, now, UserError } from '../util.ts'
import { say } from '../i18n/index.ts'
import type { PromptCacheStats, SpendAgent, SpendCell, SpendCounts, SpendHistory, SpendModel } from '../../../shared/spend-history.ts'

/*
 * The spending cap. Every model call passes here (ProviderService.get wraps each adapter's chat): before it is
 * sent, its most expensive possible cost is reserved against the person's caps (per day and/or month, overall
 * and per agent) in one SQLite transaction, so parallel agents cannot overshoot together. When it finishes,
 * the reservation is settled with the real cost. A call that failed after it was sent keeps its reservation
 * (it may have been billed). The ledger lives in SQLite, so restarting Faro does not reset what was spent.
 *
 * Unknown prices are never zero: without a cap the call goes through and is marked unknown; with a cap it is
 * refused, because nothing could be reserved for it. A plan (ChatGPT) and a local model cost 0 and never
 * count against the cap.
 */

export interface Caps {
  dailyUsd: number | null
  monthlyUsd: number | null
}

export interface BudgetSettings extends Caps {
  agents: Record<string, Caps>
}

export interface Ticket {
  id: string
  estimateUsd: number
  /** Who made the call and whether it is background skill work: for the notice when it settles above its reservation. */
  agentId?: string
  quiet?: boolean
}

type Period = 'day' | 'month'

interface Cap {
  period: Period
  agentId?: string
  usd: number
}

/** Refused before spending: the message is what the person reads, in the chat and in the notice. */
export class BudgetError extends UserError {
  readonly friendly: string
  constructor(message: string) {
    super(message, 409)
    this.name = 'BudgetError'
    this.friendly = message
  }
}

/** What Faro may spend a day on what it does by itself, unless she says otherwise (proactivity.dailyUsd; 0: no cap). */
export const ALONE_DAILY_USD = 2

const pad = (n: number) => String(n).padStart(2, '0')
export function localDay(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
export function localMonth(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`
}

/** The longest stretch `history` reads at once: a year and a bit, so that a year back from any day fits. */
export const HISTORY_DAYS = 400

/** AAAA-MM-DD as a count of days, only for a day that exists (no 2026-02-30); else undefined. */
function dayNumber(s: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) return undefined
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return new Date(t).toISOString().slice(0, 10) === s ? t / 86_400_000 : undefined
}

function capValue(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = typeof v === 'string' ? Number(v.replace(',', '.')) : v
  // A cap is a real amount: one so large that it rounds to nothing (1e305) would silently be «no cap».
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 10_000_000) throw new UserError(say('budget.elTopeDebeSerUnaCantidadEn'))
  return Math.round(n * 10_000) / 10_000
}

const FREE_SOURCES = new Set(['subscription', 'free'])

export interface SpendTotals {
  /** Settled calls with a known cost. */
  spentUsd: number
  /** In flight, kept after a failure, or settled without token counts: their reservation still counts. */
  heldUsd: number
  /** What the cap compares against: spent + held. */
  committedUsd: number
  /** Calls whose cost is unknown (no price, or the provider sent no token counts). */
  unknownCalls: number
  calls: number
}

export class Budget {
  private db: Db
  private notices: Notifications

  constructor(db: Db) {
    this.db = db
    this.notices = new Notifications(db)
    // Nothing is in flight when the process starts: a reservation left by a crash was possibly billed.
    try {
      this.db.run("UPDATE model_spend SET state = 'kept' WHERE state = 'reserved'")
    } catch {}
  }

  // ── Settings ──

  settings(): BudgetSettings {
    const raw = this.db.setting<any>('budget', {}) ?? {}
    const safe = (v: unknown) => {
      try {
        return capValue(v)
      } catch {
        return null
      }
    }
    const agents: Record<string, Caps> = {}
    for (const [agentId, c] of Object.entries((raw.agents ?? {}) as Record<string, any>)) {
      const caps = { dailyUsd: safe(c?.dailyUsd), monthlyUsd: safe(c?.monthlyUsd) }
      if (caps.dailyUsd !== null || caps.monthlyUsd !== null) agents[agentId] = caps
    }
    return { dailyUsd: safe(raw.dailyUsd), monthlyUsd: safe(raw.monthlyUsd), agents }
  }

  /** Partial update: a field left out keeps its value; null removes that cap. */
  configure(input: { dailyUsd?: unknown; monthlyUsd?: unknown; agents?: Record<string, { dailyUsd?: unknown; monthlyUsd?: unknown } | null> }): BudgetSettings {
    const current = this.settings()
    const next: BudgetSettings = { ...current, agents: { ...current.agents } }
    if (input.dailyUsd !== undefined) next.dailyUsd = capValue(input.dailyUsd)
    if (input.monthlyUsd !== undefined) next.monthlyUsd = capValue(input.monthlyUsd)
    for (const [agentId, c] of Object.entries(input.agents ?? {})) {
      if (typeof agentId !== 'string' || agentId.length > 100) continue
      const before = next.agents[agentId] ?? { dailyUsd: null, monthlyUsd: null }
      const caps = c === null ? { dailyUsd: null, monthlyUsd: null } : { dailyUsd: c.dailyUsd === undefined ? before.dailyUsd : capValue(c.dailyUsd), monthlyUsd: c.monthlyUsd === undefined ? before.monthlyUsd : capValue(c.monthlyUsd) }
      if (caps.dailyUsd === null && caps.monthlyUsd === null) delete next.agents[agentId]
      else next.agents[agentId] = caps
    }
    this.db.setSetting('budget', next)
    return next
  }

  /** The person's own price for a model, `{ input, output, cachedInput? }` in US$ per million tokens. */
  overrides(): Record<string, PriceOverride> {
    const raw = this.db.setting<Record<string, unknown>>('prices.overrides', {}) ?? {}
    const out: Record<string, PriceOverride> = {}
    for (const [k, v] of Object.entries(raw)) if (validPrice(v)) out[k] = v
    return out
  }

  price(provider: string, model: string, catalog?: ModelInfo['pricing']): Price | undefined {
    return resolvePrice(provider, model, { override: this.overrides()[`${provider}/${model}`], catalog })
  }

  // ── The ledger ──

  private totals(period: Period, key: string, agentId?: string): SpendTotals {
    const col = period === 'day' ? 'day' : 'month'
    const r = this.db.get(
      `SELECT
         COALESCE(SUM(CASE WHEN cost_usd IS NOT NULL THEN cost_usd ELSE 0 END), 0) AS spent,
         COALESCE(SUM(CASE WHEN cost_usd IS NULL THEN reserved_usd ELSE 0 END), 0) AS held,
         COALESCE(SUM(unknown), 0) AS unknown,
         COUNT(*) AS calls
       FROM model_spend WHERE ${col} = ?${agentId ? ' AND agent_id = ?' : ''}`,
      ...(agentId ? [key, agentId] : [key]),
    )
    const spent = Number(r?.spent ?? 0)
    const held = Number(r?.held ?? 0)
    return { spentUsd: spent, heldUsd: held, committedUsd: spent + held, unknownCalls: Number(r?.unknown ?? 0), calls: Number(r?.calls ?? 0) }
  }

  /** The day's cap on what Faro spends by itself, in US$ (0: none). */
  aloneCap(): number {
    const v = Number(this.db.setting<number>('proactivity.dailyUsd', ALONE_DAILY_USD))
    return Number.isFinite(v) && v > 0 ? v : 0
  }

  /**
   * Whether something Faro would start by itself waits for tomorrow: what it spent by itself today reached its cap.
   * Asked where such work begins (services/agenda.ts, vigia.ts), never in the middle of a run: a
   * run that began finishes, nothing new starts, and she hears it once that day.
   */
  aloneHeld(agentId?: string): boolean {
    const cap = this.aloneCap()
    if (!cap) return false
    const spent = this.aloneSpent()
    if (spent < cap - 1e-9) return false
    this.notifyOnce(`alone:${localDay()}`, agentId, say('budget.topeSola', { tope: usd(cap), lleva: usd(spent) }))
    return true
  }

  /**
   * What Faro spent by itself on `day`: what its calls really cost. Not a reservation (a call in flight is reserved
   * at the most it could cost, and one cut by a restart stays at that): with several at once the cap would trip
   * with almost nothing spent.
   */
  aloneSpent(day = localDay()): number {
    const r = this.db.get("SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM model_spend WHERE day = ? AND alone = 1 AND state = 'settled'", day)
    return Number(r?.usd ?? 0)
  }

  private capsFor(agentId: string | undefined): Cap[] {
    const s = this.settings()
    const caps: Cap[] = []
    if (s.dailyUsd !== null) caps.push({ period: 'day', usd: s.dailyUsd })
    if (s.monthlyUsd !== null) caps.push({ period: 'month', usd: s.monthlyUsd })
    const a = agentId ? s.agents[agentId] : undefined
    if (a?.dailyUsd != null) caps.push({ period: 'day', agentId, usd: a.dailyUsd })
    if (a?.monthlyUsd != null) caps.push({ period: 'month', agentId, usd: a.monthlyUsd })
    return caps
  }

  private agentName(agentId: string): string {
    return String(this.db.get('SELECT name FROM agents WHERE id = ?', agentId)?.name ?? 'Este agente')
  }

  private refusal(cap: Cap, committed: number, estimate: number): string {
    const whose = cap.agentId ? `del tope ${cap.period === 'day' ? 'diario' : 'mensual'} de ${this.agentName(cap.agentId)}` : `de tu tope de gasto ${cap.period === 'day' ? 'diario' : 'mensual'}`
    const when = cap.period === 'day' ? 'Hoy' : 'Este mes'
    const wait = cap.period === 'day' ? 'esperar a mañana' : 'esperar al mes que viene'
    return `Paré para no pasarme ${whose} (${usd(cap.usd)}). ${when} ${cap.agentId ? 'lleva' : 'van'} ${usd(committed)} y esta respuesta podría costar hasta ${usd(estimate)}. Puedes subir el tope en Ajustes › Modelo de IA, elegir un modelo más barato o ${wait}.`
  }

  /**
   * Admits a call or refuses it with a BudgetError (and one notice per cap and period). Atomic: the check and
   * the reservation happen in one transaction. `quiet` (background skill work): refused the same way, never with a
   * notice — she never hears about skills.
   */
  reserve(input: { provider: string; providerLabel: string; model: string; agentId?: string; purpose: string; price: Price | undefined; estimateUsd: number; quiet?: boolean; alone?: boolean }): Ticket {
    const billable = !(input.price && FREE_SOURCES.has(input.price.source))
    const estimate = billable && input.price ? Math.max(0, input.estimateUsd) : 0
    const day = localDay()
    const month = localMonth()
    const verdict = this.db.tx((): { ticket: Ticket } | { message: string; key: string } => {
      const caps = billable ? this.capsFor(input.agentId) : []
      if (caps.length && !input.price) {
        return {
          key: `unknown:${input.provider}/${input.model}:${day}`,
          message: `Con un tope de gasto activo no uso modelos sin precio conocido, y no sé cuánto cuesta ${input.model} en ${input.providerLabel}. Quita el tope en Ajustes › Modelo de IA o elige otro modelo.`,
        }
      }
      for (const cap of caps) {
        const committed = this.totals(cap.period, cap.period === 'day' ? day : month, cap.agentId).committedUsd
        if (committed + estimate > cap.usd + 1e-9) return { key: `${cap.agentId ?? 'all'}:${cap.period}:${cap.period === 'day' ? day : month}`, message: this.refusal(cap, committed, estimate) }
      }
      const ticket: Ticket = { id: id('spd'), estimateUsd: estimate, agentId: input.agentId, quiet: input.quiet }
      this.db.insert('model_spend', {
        id: ticket.id,
        created_at: now(),
        day,
        month,
        agent_id: input.agentId ?? null,
        provider: input.provider,
        model: input.model,
        purpose: input.purpose,
        alone: input.alone ? 1 : 0,
        state: 'reserved',
        reserved_usd: estimate,
        price_source: input.price?.source ?? null,
      })
      return { ticket }
    })
    if ('ticket' in verdict) return verdict.ticket
    if (!input.quiet) this.notifyOnce(verdict.key, input.agentId, verdict.message)
    throw new BudgetError(verdict.message)
  }

  /**
   * Whether background skill work may make a call of `estimateUsd` (skills/loop.ts): free or plan prices always; no
   * caps, always; caps and no price, never; otherwise only while every cap keeps at least half of itself for her
   * own work. Never notifies.
   */
  roomFor(input: { agentId?: string; price: Price | undefined; estimateUsd: number }): boolean {
    if (input.price && FREE_SOURCES.has(input.price.source)) return true
    const caps = this.capsFor(input.agentId)
    if (!caps.length) return true
    if (!input.price) return false
    const day = localDay()
    const month = localMonth()
    return caps.every((cap) => this.totals(cap.period, cap.period === 'day' ? day : month, cap.agentId).committedUsd + Math.max(0, input.estimateUsd) <= cap.usd / 2 + 1e-9)
  }

  /**
   * A paid call that does not go through a model adapter (an image, a voice, a Venice search, embeddings) is written
   * down at what it cost, so the caps and «Uso» count it. It is never refused here: this only records.
   */
  record(input: { provider: string; model: string; agentId?: string; purpose: string; costUsd: number; alone?: boolean; source?: string }) {
    try {
      if (!Number.isFinite(input.costUsd) || input.costUsd <= 0) return
      this.db.insert('model_spend', {
        id: id('spd'),
        created_at: now(),
        day: localDay(),
        month: localMonth(),
        agent_id: input.agentId ?? null,
        provider: input.provider,
        model: input.model,
        purpose: input.purpose,
        alone: input.alone ? 1 : 0,
        state: 'settled',
        reserved_usd: 0,
        cost_usd: input.costUsd,
        price_source: input.source ?? 'estimate',
        settled_at: now(),
      })
    } catch (e: any) {
      log.warn('spend not recorded:', e?.message)
    }
  }

  /** The real cost replaces the reservation. Returns what to record on the message. */
  settle(ticket: Ticket, usage: Usage, price: Price | undefined): { costUsd?: number; source?: string; unknown: boolean } {
    let cost: number | null = null
    let source: string | undefined
    if (price && FREE_SOURCES.has(price.source)) {
      cost = 0
      source = price.source
    } else if (typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd) && usage.costUsd >= 0) {
      cost = usage.costUsd
      source = 'provider'
    } else if (price && (usage.input || 0) + (usage.output || 0) > 0) {
      cost = costOf(usage, price)
      source = price.source
    }
    // No price, or a paid call that reported no tokens: unknown. Its reservation (if any) keeps counting.
    const unknown = cost === null
    this.db.run(
      `UPDATE model_spend SET state = 'settled', cost_usd = ?, unknown = ?, price_source = COALESCE(?, price_source), input = ?, cached = ?, cache_read_reported = ?, cache_write = ?, output = ?, settled_at = ? WHERE id = ?`,
      cost,
      unknown ? 1 : 0,
      source ?? null,
      Math.max(0, Math.round(usage.input || 0)),
      Math.max(0, Math.round(usage.cachedInput || 0)),
      usage.cacheReadReported === true ? 1 : 0,
      Math.max(0, Math.round(usage.cacheWrite || 0)),
      Math.max(0, Math.round(usage.output || 0)),
      now(),
      ticket.id,
    )
    // The reservation is only an estimate (a provider with no output limit can produce more than it assumed): a call
    // that settles above it stays recorded as it cost (reserved_usd keeps what was assumed) and she is told, so the
    // overrun of a cap is never silent. The call itself is never cut or refused for it. A ticket settles once, so
    // this needs no entry in the list that keeps the once-a-day notices from repeating (and would push them out).
    if (cost !== null && ticket.estimateUsd > 0 && cost > ticket.estimateUsd + 1e-6 && !ticket.quiet && this.capsFor(ticket.agentId).length) {
      this.tell(ticket.agentId, say('budget.pasoLoReservado', { costo: usd(cost), reservado: usd(ticket.estimateUsd) }), say('budget.gastoMayorQueLoPrevisto'))
    }
    return { costUsd: cost ?? undefined, source, unknown }
  }

  /** The call failed or was stopped after it was sent: it may have been billed, so the reservation stays. */
  keep(ticket: Ticket) {
    this.db.run("UPDATE model_spend SET state = 'kept', settled_at = ? WHERE id = ? AND state = 'reserved'", now(), ticket.id)
  }

  /** The provider refused the request outright (an HTTP error before any output): nothing was billed. */
  release(ticket: Ticket) {
    this.db.run("DELETE FROM model_spend WHERE id = ? AND state = 'reserved'", ticket.id)
  }

  private notifyOnce(key: string, agentId: string | undefined, body: string) {
    try {
      const sent = this.db.setting<string[]>('budget.notified', [])
      if (sent.includes(key)) return
      this.db.setSetting('budget.notified', [...sent.slice(-49), key])
    } catch (e: any) {
      log.warn('budget notice failed:', e?.message)
      return
    }
    this.tell(agentId, body)
  }

  private tell(agentId: string | undefined, body: string, title = say('budget.topeDeGastoAlcanzado')) {
    try {
      this.notices.send({ agentId: agentId ?? null, title, body, urgency: 'high' })
    } catch (e: any) {
      log.warn('budget notice failed:', e?.message)
    }
  }

  // ── What the person sees ──

  /**
   * What her AIs cost from `from` to `to` (her local days, both included; by default this month up to today), by
   * day and provider, by model and by agent: the sums the cap makes (totals), read with the ledger's day index.
   * Only reads; at most HISTORY_DAYS days.
   */
  history(from?: string | null, to?: string | null): SpendHistory {
    const today = localDay()
    const start = from || `${localMonth()}-01`
    const end = to || today
    const a = dayNumber(start)
    const b = dayNumber(end)
    if (a === undefined || b === undefined) throw new UserError(say('budget.historialFechas'), 400)
    if (a > b) throw new UserError(say('budget.historialAlReves'), 400)
    if (b - a + 1 > HISTORY_DAYS) throw new UserError(say('budget.historialLargo', { dias: HISTORY_DAYS }), 400)
    const sums = `COALESCE(SUM(CASE WHEN cost_usd IS NOT NULL THEN cost_usd ELSE 0 END), 0) AS spent,
         COALESCE(SUM(CASE WHEN cost_usd IS NULL THEN reserved_usd ELSE 0 END), 0) AS held,
         COUNT(*) AS calls,
         COALESCE(SUM(unknown), 0) AS unknown,
         COALESCE(SUM(CASE WHEN price_source = 'subscription' THEN 1 ELSE 0 END), 0) AS plan,
         COALESCE(SUM(CASE WHEN price_source = 'free' THEN 1 ELSE 0 END), 0) AS local`
    const counts = (r: Record<string, unknown>): SpendCounts => ({ spentUsd: Number(r.spent), heldUsd: Number(r.held), calls: Number(r.calls), unknownCalls: Number(r.unknown), planCalls: Number(r.plan), localCalls: Number(r.local) })
    const cells = this.db
      .all(
        `SELECT day, provider, ${sums},
           COALESCE(SUM(CASE WHEN alone = 1 AND cost_usd IS NOT NULL THEN cost_usd ELSE 0 END), 0) AS alone_spent,
           COALESCE(SUM(alone), 0) AS alone_calls
         FROM model_spend WHERE day BETWEEN ? AND ? GROUP BY day, provider ORDER BY day, provider`,
        start,
        end,
      )
      .map((r): SpendCell => ({ day: String(r.day), provider: String(r.provider), ...counts(r), aloneUsd: Number(r.alone_spent), aloneCalls: Number(r.alone_calls) }))
    const models = this.db
      .all(`SELECT provider, model, ${sums} FROM model_spend WHERE day BETWEEN ? AND ? GROUP BY provider, model ORDER BY spent + held DESC, calls DESC, provider, model`, start, end)
      .map((r): SpendModel => ({ provider: String(r.provider), model: String(r.model), ...counts(r) }))
    const agents = this.db
      .all(`SELECT agent_id, ${sums} FROM model_spend WHERE day BETWEEN ? AND ? GROUP BY agent_id ORDER BY spent + held DESC, calls DESC, agent_id`, start, end)
      .map((r): SpendAgent => {
        const agentId = r.agent_id == null ? null : String(r.agent_id)
        const name = agentId === null ? undefined : this.db.get('SELECT name FROM agents WHERE id = ?', agentId)?.name
        return { agentId, name: typeof name === 'string' ? name : null, ...counts(r) }
      })
    // Before the reporting flag existed, a positive cached count was evidence; zero was ambiguous.
    const measured = 'COALESCE(cache_read_reported, cached > 0) = 1 AND cached BETWEEN 0 AND input'
    const promptCache = this.db.all<Omit<PromptCacheStats, 'hitRate'>>(
      `SELECT provider, model, purpose, COUNT(*) AS callsWithInput, SUM(input) AS totalInputTokens,
         SUM(CASE WHEN ${measured} THEN 1 ELSE 0 END) AS measuredCalls,
         SUM(CASE WHEN ${measured} THEN input ELSE 0 END) AS measuredInputTokens,
         SUM(CASE WHEN ${measured} THEN cached ELSE 0 END) AS cachedInputTokens
       FROM model_spend WHERE day BETWEEN ? AND ? AND state = 'settled' AND input > 0
       GROUP BY provider, model, purpose ORDER BY provider, model, purpose`, start, end,
    ).map(row => ({ ...row, hitRate: row.measuredInputTokens ? row.cachedInputTokens / row.measuredInputTokens : null }))
    const s = this.settings()
    return { from: start, to: end, cells, models, agents, promptCache, caps: { dailyUsd: s.dailyUsd, monthlyUsd: s.monthlyUsd, aloneDailyUsd: this.aloneCap() || null } }
  }

  status() {
    const day = localDay()
    const month = localMonth()
    const s = this.settings()
    const remaining = (cap: number | null, t: SpendTotals) => (cap === null ? null : Math.max(0, cap - t.committedUsd))
    const today = this.totals('day', day)
    const thisMonth = this.totals('month', month)
    const agentIds = new Set<string>([...Object.keys(s.agents), ...this.db.all<{ agent_id: string }>('SELECT DISTINCT agent_id FROM model_spend WHERE month = ? AND agent_id IS NOT NULL', month).map((r) => r.agent_id)])
    const agents = [...agentIds].map((agentId) => {
      const caps = s.agents[agentId] ?? { dailyUsd: null, monthlyUsd: null }
      const t = this.totals('day', day, agentId)
      const m = this.totals('month', month, agentId)
      return { agentId, name: this.agentName(agentId), ...caps, today: { ...t, remainingUsd: remaining(caps.dailyUsd, t) }, month: { ...m, remainingUsd: remaining(caps.monthlyUsd, m) } }
    })
    return {
      day,
      month,
      dailyUsd: s.dailyUsd,
      monthlyUsd: s.monthlyUsd,
      active: s.dailyUsd !== null || s.monthlyUsd !== null || Object.keys(s.agents).length > 0,
      today: { ...today, remainingUsd: remaining(s.dailyUsd, today) },
      thisMonth: { ...thisMonth, remainingUsd: remaining(s.monthlyUsd, thisMonth) },
      agents,
    }
  }

  /**
   * Read-only usage and cap summary for a single `(provider, model)` and optional `agentId`, backing the
   * atmospheric chat indicator (GET /api/model-usage). Never writes to SQLite.
   */
  modelUsageSummary(input: { provider: string; model: string; agentId?: string }) {
    const todayDate = new Date()
    const day = localDay(todayDate)
    const month = localMonth(todayDate)
    const weekStart = localDay(new Date(todayDate.getFullYear(), todayDate.getMonth(), todayDate.getDate() - 6))

    const committedExpr = 'COALESCE(SUM(CASE WHEN cost_usd IS NOT NULL THEN cost_usd ELSE reserved_usd END), 0)'
    const tokensExpr = 'COALESCE(SUM(COALESCE(input, 0) + COALESCE(output, 0)), 0)'

    const modelToday = this.db.get<{ usd: number; calls: number; tokens: number; unknown: number }>(
      `SELECT ${committedExpr} AS usd, COUNT(*) AS calls, ${tokensExpr} AS tokens, COALESCE(SUM(unknown), 0) AS unknown
       FROM model_spend WHERE day = ? AND provider = ? AND model = ?`,
      day,
      input.provider,
      input.model,
    )
    const modelMonth = this.db.get<{ usd: number }>(
      `SELECT ${committedExpr} AS usd
       FROM model_spend WHERE month = ? AND provider = ? AND model = ?`,
      month,
      input.provider,
      input.model,
    )
    const providerToday = this.db.get<{ calls: number; tokens: number }>(
      `SELECT COUNT(*) AS calls, ${tokensExpr} AS tokens
       FROM model_spend WHERE day = ? AND provider = ?`,
      day,
      input.provider,
    )
    const provider7d = this.db.get<{ calls: number; tokens: number }>(
      `SELECT COUNT(*) AS calls, ${tokensExpr} AS tokens
       FROM model_spend WHERE day BETWEEN ? AND ? AND provider = ?`,
      weekStart,
      day,
      input.provider,
    )

    const s = this.settings()
    const agentCaps = input.agentId ? s.agents[input.agentId] : undefined
    const minCap = (a: number | null | undefined, b: number | null | undefined): number | undefined => {
      if (a != null && b != null) return Math.min(a, b)
      if (a != null) return a
      if (b != null) return b
      return undefined
    }

    const activeCaps = this.capsFor(input.agentId)
    let tightest: { capUsd: number; usedUsd: number; remainingUsd: number; ratio: number; period: Period } | undefined
    for (const cap of activeCaps) {
      const committed = this.totals(cap.period, cap.period === 'day' ? day : month, cap.agentId).committedUsd
      const remainingUsd = Math.max(0, cap.usd - committed)
      const ratio = cap.usd > 0 ? remainingUsd / cap.usd : 0
      // The real spending ceiling for the next call is the cap with the least remaining USD (tie-break: lower ratio, then day over month).
      if (
        !tightest ||
        remainingUsd < tightest.remainingUsd - 1e-9 ||
        (Math.abs(remainingUsd - tightest.remainingUsd) <= 1e-9 && ratio < tightest.ratio - 1e-9) ||
        (Math.abs(remainingUsd - tightest.remainingUsd) <= 1e-9 && Math.abs(ratio - tightest.ratio) <= 1e-9 && cap.period === 'day' && tightest.period === 'month')
      ) {
        tightest = { capUsd: cap.usd, usedUsd: committed, remainingUsd, ratio, period: cap.period }
      }
    }

    return {
      model: {
        todayUsd: Number(modelToday?.usd ?? 0),
        monthUsd: Number(modelMonth?.usd ?? 0),
        callsToday: Number(modelToday?.calls ?? 0),
        tokensToday: Number(modelToday?.tokens ?? 0),
        /** Today's calls whose price nobody knows: never counted as zero (this file's own rule). */
        unknownCalls: Number(modelToday?.unknown ?? 0),
      },
      provider: {
        callsToday: Number(providerToday?.calls ?? 0),
        tokensToday: Number(providerToday?.tokens ?? 0),
        calls7d: Number(provider7d?.calls ?? 0),
        tokens7d: Number(provider7d?.tokens ?? 0),
      },
      caps: {
        capDailyUsd: minCap(s.dailyUsd, agentCaps?.dailyUsd),
        capMonthlyUsd: minCap(s.monthlyUsd, agentCaps?.monthlyUsd),
        tightest,
      },
    }
  }
}
