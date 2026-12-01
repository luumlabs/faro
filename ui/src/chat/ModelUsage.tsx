import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { LampArt, type LampState } from '../art/LampArt.tsx'
import { ControlArt } from '../art/ControlArt.tsx'
import { openExternal } from '../api/platform.ts'
import { api, useStore } from '../api/store.ts'
import { ago, clock, currency, dayShortWeek, money, num } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import { isModelUsageSnapshot, type ModelUsageBalance, type ModelUsageSnapshot } from '../../../shared/model-usage.ts'
import '../styles/model-usage.css'

/*
 * What is left for the model she is talking to, in the chat's header (Faro.tsx › .chat-who).
 *   - In the header: the lamp (art/LampArt.tsx) and a few words. No box and no pill: ink on the paper, like the name
 *     of the session beside it. The light in the lamp stands as high as what is left; when nothing says how much
 *     there is (her Mac, a free model, a plan that keeps its quota to itself) it is simply lit.
 *   - Its sheet (a click, Enter or Space): one figure in serif, one sentence that says what the figure is of, the
 *     brush stroke of what is spent when there is a real proportion, and what Faro has spent, in its own voice.
 *     Never a made-up percentage, never a provider's per-minute request window dressed as her balance.
 * Everything it says is worked out in `usageWords` (pure, tested in ui/test/model-usage.test.ts).
 */

function amountOf(b: ModelUsageBalance): string {
  return b.currency === 'USD' ? money(b.remainingUsd) : currency(b.remainingUsd, b.currency, 'narrowSymbol')
}

/** The cap the remaining figure is measured against: the one that would stop the next call first. */
function capOf(s: ModelUsageSnapshot): number | undefined {
  return s.spend.capUsd ?? (s.spend.capPeriod === 'month' ? s.spend.capMonthlyUsd : s.spend.capDailyUsd)
}

/**
 * How much is left, from 0 to 1, when there is a real whole to measure it against (her balance's total, her cap);
 * `null` when nothing says, so no bar and no level is ever made up.
 */
export function measuredRatio(s: ModelUsageSnapshot): number | null {
  if (s.mode !== 'api') return null
  const b = s.balance
  if (b && b.totalUsd && b.totalUsd > 0) return Math.max(0, Math.min(1, b.remainingUsd / b.totalUsd))
  if (!b && s.spend.remainingCapUsd !== undefined) {
    const cap = capOf(s)
    if (cap && cap > 0) return Math.max(0, Math.min(1, s.spend.remainingCapUsd / cap))
  }
  return null
}

/** The lamp for a snapshot: lit, at a level, low, or out. */
export function lampOf(s: ModelUsageSnapshot): { state: LampState; level: number } {
  if (s.tone === 'exhausted') return { state: 'out', level: 0 }
  const ratio = measuredRatio(s)
  if (s.tone === 'low') return { state: 'low', level: ratio ?? 0.14 }
  if (ratio === null) return { state: 'lit', level: 1 }
  return { state: 'level', level: ratio }
}

/** «a las 11:00» today; «el mar, 24 nov a las 9:00» another day. */
function whenBack(iso: string, now: Date): string {
  const at = new Date(iso)
  const same = at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate()
  return same ? t('dinero.usoALas', { when: clock(at) }) : t('dinero.usoElDia', { day: dayShortWeek(at), when: clock(at) })
}

export interface UsageWords {
  /** In the header, beside the lamp. */
  short: string
  /** The sheet's figure, in serif. */
  figure: string
  /** What the figure is of, in one sentence. */
  line: string
  /** What Faro has spent or done, and what it could not read: a sentence each. */
  notes: string[]
}

/** Everything the indicator says for a snapshot, in her language. */
export function usageWords(s: ModelUsageSnapshot, now: Date = new Date()): UsageWords {
  const provider = s.providerLabel && s.providerLabel !== '—' ? s.providerLabel : s.providerId
  const calls = s.spend.callsToday
  const notes: string[] = []
  const unknown = s.spend.unknownCalls ?? 0

  if (s.mode === 'free') {
    if (calls > 0) notes.push(t('dinero.usoNotaLlamadas', { n: calls }))
    return s.providerId === 'local'
      ? { short: t('dinero.usoCortoLocal'), figure: t('dinero.usoCifraLocal'), line: t('dinero.usoLineaLocal'), notes }
      : { short: t('dinero.usoCortoGratis'), figure: t('dinero.usoCifraGratis'), line: t('dinero.usoLineaGratis'), notes }
  }

  if (s.mode === 'subscription') {
    const today = s.subscription?.callsToday ?? calls
    const week = s.subscription?.calls7d ?? 0
    if (today > 0 || week > 0) notes.push(week > today ? t('dinero.usoNotaLlamadas7', { n: today, week: num(week, 0) }) : t('dinero.usoNotaLlamadas', { n: today }))
    if (s.subscription?.limitReached || s.tone === 'exhausted') {
      const back = s.subscription?.resetAt && Date.parse(s.subscription.resetAt) > now.getTime() ? s.subscription.resetAt : undefined
      return {
        short: back && new Date(back).toDateString() === now.toDateString() ? t('dinero.usoCortoSinCuotaHasta', { when: clock(back) }) : t('dinero.usoCortoSinCuota'),
        figure: t('dinero.usoCifraSinCuota'),
        line: back ? t('dinero.usoLineaSinCuotaHasta', { provider, when: whenBack(back, now) }) : t('dinero.usoLineaSinCuota', { provider }),
        notes,
      }
    }
    return { short: t('dinero.usoCortoPlan'), figure: t('dinero.usoCifraPlan'), line: t('dinero.usoLineaPlan', { provider }), notes }
  }

  // Paid by use: what Faro has spent by its own count, said after what is left.
  const month = money(s.spend.monthUsd)
  const spent = calls > 0 && (s.spend.todayUsd > 0 || unknown < calls) ? t('dinero.usoNotaGasto', { n: calls, today: money(s.spend.todayUsd), month }) : s.spend.monthUsd > 0 ? t('dinero.usoNotaGastoMes', { month }) : undefined
  const unpriced = unknown > 0 ? t('dinero.usoNotaSinPrecio', { n: unknown }) : undefined
  const said = (...lines: (string | undefined)[]) => lines.filter((l): l is string => !!l)
  const cap = capOf(s)
  const monthly = s.spend.capPeriod === 'month'
  const b = s.balance

  if (b && b.source === 'budget') {
    const capWords = money(cap ?? b.totalUsd ?? 0)
    if (s.tone === 'exhausted') return { short: t('dinero.usoCortoTope'), figure: t('dinero.usoCifraTope'), line: t(monthly ? 'dinero.usoLineaTopeMesAgotado' : 'dinero.usoLineaTopeDiaAgotado', { cap: capWords }), notes: said(spent, unpriced) }
    const amount = amountOf(b)
    return { short: t('dinero.usoCortoQuedan', { amount }), figure: t('dinero.usoCifraQuedan', { amount }), line: t(monthly ? 'dinero.usoLineaTopeMes' : 'dinero.usoLineaTopeDia', { cap: capWords }), notes: said(spent, unpriced) }
  }
  if (b) {
    // Her own cap, when the figure is the provider's balance and a cap of hers is also in force.
    const capped = cap !== undefined && s.spend.remainingCapUsd !== undefined ? t(monthly ? 'dinero.usoNotaTopeMes' : 'dinero.usoNotaTopeDia', { rem: money(s.spend.remainingCapUsd), cap: money(cap) }) : undefined
    const old = s.stale ? t('dinero.usoNotaVieja', { when: ago(b.updatedAt) }) : undefined
    const notes = said(spent, unpriced, capped, old)
    if (s.tone === 'exhausted' && !(cap !== undefined && (s.spend.remainingCapUsd ?? 1) <= 0.0001 && b.remainingUsd > 0.0001)) {
      return { short: t('dinero.usoCortoSinSaldo'), figure: t('dinero.usoCifraSinSaldo'), line: t('dinero.usoLineaSinSaldo', { provider }), notes }
    }
    if (s.tone === 'exhausted') return { short: t('dinero.usoCortoTope'), figure: t('dinero.usoCifraTope'), line: t(monthly ? 'dinero.usoLineaTopeMesAgotado' : 'dinero.usoLineaTopeDiaAgotado', { cap: money(cap!) }), notes: said(spent, unpriced, old) }
    const amount = amountOf(b)
    const whole = b.totalUsd && b.totalUsd > 0 ? (b.currency === 'USD' ? money(b.totalUsd) : currency(b.totalUsd, b.currency, 'narrowSymbol')) : undefined
    const line = whole ? t('dinero.usoLineaDe', { total: whole, provider }) : s.tone === 'low' ? t('dinero.usoLineaPoco', { provider }) : t('dinero.usoLineaEn', { provider })
    return { short: t('dinero.usoCortoQuedan', { amount }), figure: t('dinero.usoCifraQuedan', { amount }), line, notes }
  }
  if (s.tone === 'exhausted') {
    // The provider said «no credit» on a call, and nothing says how much there was.
    return { short: t('dinero.usoCortoSinSaldo'), figure: t('dinero.usoCifraSinSaldo'), line: t('dinero.usoLineaSinSaldo', { provider }), notes: said(spent, unpriced) }
  }
  // Nothing says what is left: only what Faro has spent, or that it cannot know.
  if (s.spend.todayUsd <= 0 && unknown > 0) {
    return { short: t('dinero.usoCortoLlamadas', { n: calls }), figure: t('dinero.usoCifraSinPrecio'), line: t('dinero.usoLineaSinPrecio', { provider }), notes: said(t('dinero.usoNotaLlamadas', { n: calls })) }
  }
  const today = money(s.spend.todayUsd)
  const count = calls > 0 ? t('dinero.usoNotaSoloLlamadas', { n: calls, month }) : s.spend.monthUsd > 0 ? t('dinero.usoNotaGastoMes', { month }) : undefined
  return { short: s.spend.todayUsd > 0 ? t('dinero.usoCortoHoy', { amount: today }) : t('dinero.usoCortoNada'), figure: t('dinero.usoCifraHoy', { amount: today }), line: t('dinero.usoLineaSoloGasto', { provider }), notes: said(count, unpriced) }
}

export interface ModelUsageViewProps {
  snapshot: ModelUsageSnapshot | null
  refreshing?: boolean
  /** A change of it (another agent) closes the sheet. */
  resetKey?: string
  now?: Date
  onRefresh?: () => void
  onOpenSettings?: () => void
}

export function ModelUsageView({ snapshot, refreshing = false, resetKey, now, onRefresh, onOpenSettings }: ModelUsageViewProps) {
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const sheetId = useId()

  useEffect(() => setOpen(false), [resetKey])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      setOpen(false)
      trigger.current?.focus()
    }
    const onOutside = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (target && wrap.current && !wrap.current.contains(target)) setOpen(false)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onOutside)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onOutside)
    }
  }, [open])

  if (!snapshot || !snapshot.providerId) return null

  const words = usageWords(snapshot, now)
  const lamp = lampOf(snapshot)
  const ratio = measuredRatio(snapshot)
  const provider = snapshot.providerLabel && snapshot.providerLabel !== '—' ? snapshot.providerLabel : snapshot.providerId
  const plan = snapshot.subscription?.manageUrl
  const worry = snapshot.tone !== 'calm'

  return (
    <div ref={wrap} className="mu-wrap">
      <button
        ref={trigger}
        type="button"
        className="mu-trigger"
        data-tone={snapshot.tone}
        data-mode={snapshot.mode}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? sheetId : undefined}
        aria-label={`${t('dinero.usoModelo')}: ${snapshot.modelLabel}. ${words.short}`}
        onClick={() => setOpen((was) => !was)}
      >
        <LampArt state={lamp.state} level={lamp.level} className="mu-lamp" />
        <span className="mu-short">{words.short}</span>
      </button>

      {open && (
        <div id={sheetId} className="mu-sheet" role="dialog" aria-label={t('dinero.usoHoja')} data-tone={snapshot.tone} data-mode={snapshot.mode}>
          <div className="mu-hero">
            <LampArt state={lamp.state} level={lamp.level} className="mu-hero-lamp" />
            <div className="mu-hero-words">
              <p className="mu-figure">{words.figure}</p>
              <p className="mu-line">{words.line}</p>
            </div>
          </div>
          {ratio !== null && (
            <div className="mu-bar" data-low={worry || undefined} aria-hidden="true">
              <span className="mu-bar-left" style={{ width: `${Math.max(2, Math.round(ratio * 100))}%` }} />
            </div>
          )}
          {words.notes.length > 0 && (
            <div className="mu-notes">
              {words.notes.map((note, i) => (
                <p key={i}>{note}</p>
              ))}
            </div>
          )}
          <div className="mu-foot">
            <div className="mu-about">
              <p className="mu-model">
                <b>{snapshot.modelLabel}</b>
                {snapshot.providerId !== 'local' && <span> · {provider}</span>}
              </p>
              <button type="button" className="mu-again" data-action="refresh" disabled={refreshing} aria-busy={refreshing || undefined} onClick={() => onRefresh?.()}>
                {refreshing ? t('dinero.usoActualizando') : t('dinero.usoActualizar')}
              </button>
            </div>
            <div className="mu-acts">
              <button
                type="button"
                className="mu-act"
                data-action="settings"
                onClick={() => {
                  setOpen(false)
                  onOpenSettings?.()
                }}
              >
                {t('dinero.usoCambiar')}
              </button>
              {plan && (
                <button
                  type="button"
                  className="mu-act"
                  data-action="plan"
                  onClick={() => {
                    setOpen(false)
                    void openExternal(plan)
                  }}
                >
                  {t('dinero.usoVerPlan', { provider })}
                  <ControlArt name="web" className="mu-act-art" />
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export function ModelUsage({ agentId }: { agentId?: string }) {
  const conn = useStore((s) => s.conn)
  const epoch = useStore((s) => s.connectionEpoch)
  const runVersion = useStore((s) => s.versions.run ?? 0)
  const providersVersion = useStore((s) => s.versions.providers ?? 0)
  const budgetVersion = useStore((s) => s.versions.budget ?? 0)
  const agentKey = useStore((s) => {
    const a = agentId ? s.agents.find((x) => x.id === agentId) : (s.agents.find((x) => x.role === 'main') ?? s.agents[0])
    return a ? `${a.id}:${a.provider}:${a.model}` : ''
  })

  const [snapshot, setSnapshot] = useState<ModelUsageSnapshot | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const seq = useRef(0)
  const prevAgent = useRef(agentId)

  // Another agent: what was shown was the other one's, so it goes at once.
  useEffect(() => {
    if (prevAgent.current !== agentId) {
      prevAgent.current = agentId
      seq.current++
      setSnapshot(null)
      setRefreshing(false)
    }
  }, [agentId])

  const loadUsage = useCallback(
    async (refresh = false) => {
      const mine = ++seq.current
      if (conn !== 'online') {
        setRefreshing(false)
        return
      }
      if (refresh) setRefreshing(true)
      try {
        const params = new URLSearchParams()
        if (agentId) params.set('agentId', agentId)
        if (refresh) params.set('refresh', '1')
        const qs = params.toString()
        const data = await api().get<unknown>(`/api/model-usage${qs ? `?${qs}` : ''}`)
        if (mine === seq.current && isModelUsageSnapshot(data)) setSnapshot(data)
      } catch {
        // Silent: it never interrupts the chat.
      } finally {
        if (mine === seq.current) setRefreshing(false)
      }
    },
    [agentId, conn],
  )

  // Read again when the agent or its model changes, a turn ends, a provider or the caps change, or the Mac comes
  // back. Never on a timer.
  useEffect(() => {
    void loadUsage(false)
    return () => {
      seq.current++
    }
  }, [loadUsage, agentKey, runVersion, providersVersion, budgetVersion, epoch])

  const openModelSettings = useCallback(() => {
    window.dispatchEvent(new CustomEvent('faro:open-settings', { detail: { level: 'modelo' } }))
  }, [])

  return <ModelUsageView snapshot={snapshot} refreshing={refreshing} resetKey={agentId ?? ''} onRefresh={() => void loadUsage(true)} onOpenSettings={openModelSettings} />
}
