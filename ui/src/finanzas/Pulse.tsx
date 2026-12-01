import { useCallback, useEffect, useId, useMemo, useRef, useState, type Dispatch, type ReactNode } from 'react'
import type { DayKey } from '../../../shared/finance-sums.ts'
import { seedOf } from '../art/marks-data.ts'
import { HAND, paintShape } from '../art/paint-data.ts'
import { textWidth } from '../components/chat/visual/geometry.ts'
import { pointHits, type Anchor, type Hits } from '../components/explore/hits.ts'
import { firstTime, stillNow } from '../components/explore/motion.ts'
import type { Exploring, Readout } from '../components/explore/state.ts'
import { Explore } from '../explore/Explore.tsx'
import { t } from '../i18n/index.ts'
import { pulseDay, pulseDrawing, type Frame, type PulseModel } from './charts-time.ts'
import { spanDays, type LensAction, type Span } from './lens.ts'
import { useLensLink } from './lens-link.ts'
import { dayName, monthShortName } from './lens-words.ts'
import { roundMoney } from './money.ts'
import type { Look } from './Tide.tsx'
import '../styles/finanzas-tiempo.css'

/*
 * El pulso (diseño de Finanzas §2.3): lo gastado este mes, acumulado día a día hasta hoy, en tinta, frente al mes
 * anterior entero en mar entintado; donde este mes va por encima, el hueco entre las dos se pinta en rosa («lo que
 * baja»). Sin leyenda: cada línea lleva su nombre al final. La frase del mes, encima, se reescribe mientras ella lo
 * recorre: «El día 12 llevabas 610 €; el mes pasado, 702 € a esas alturas.»
 *
 * Un día de este mes (hasta hoy), o un tramo, pasa a la lente de la página. No acerca: un mes ya cabe entero.
 */

const AXIS = 18
/** Arriba, sitio para el nombre del mes anterior sobre el final de su línea. */
const PLOT = { l: 2, t: 22, r: 8, b: AXIS }
const r1 = (v: number) => Math.round(v * 10) / 10
/** Los días que llevan su número bajo el eje. */
const MARKED = [1, 8, 15, 22, 29]

export function Pulse({
  model,
  currency,
  width,
  wide,
  lensSpan,
  dispatch,
  today,
  onRead,
}: {
  model: PulseModel
  currency: string
  width: number
  wide: boolean
  lensSpan: Span | null
  dispatch: Dispatch<LensAction>
  today: DayKey
  onRead: (look: Look | undefined) => void
}) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const H = (wide ? 88 : 72) + AXIS
  const W = width
  const frame: Frame = useMemo(() => ({ W, H, plot: PLOT }), [W, H])
  const [enter] = useState(() => firstTime('pulso') && !stillNow())
  const drawing = useMemo(() => pulseDrawing(model, frame), [model, frame])
  const { xs, y } = drawing
  const dayOf = (i: number): DayKey => pulseDay(model.month, i)
  const area = { x0: PLOT.l, y0: PLOT.t, x1: W - PLOT.r, y1: H - PLOT.b }
  const step = xs.length > 1 ? xs[1]! - xs[0]! : W

  // La luz va sobre la línea de este mes hasta hoy; más allá, sobre la del mes anterior.
  const hits: Hits = useMemo(() => {
    const anchor = (i: number): Anchor => {
      const v = model.now[i] ?? model.before?.[i] ?? 0
      return { x: xs[i]!, y: y(v), box: { x0: xs[i]! - step / 2, y0: PLOT.t, x1: xs[i]! + step / 2, y1: H - PLOT.b } }
    }
    return pointHits(xs, anchor, { skip: (i) => model.now[i] == null && model.before?.[i] == null })
  }, [model, xs, y, step, H])

  const read = useCallback(
    (s: Exploring): Readout | undefined => {
      if (s.range) {
        // Lo que salió en esos días de este mes: el escalón de la curva entre sus dos bordes.
        const a = Math.min(s.range.from, model.now.length - 1)
        const b = Math.min(s.range.to, model.now.length - 1)
        if (a < 0 || model.now[b] == null || s.range.from > model.now.length - 1) return undefined
        const spent = (model.now[b] ?? 0) - (a > 0 ? (model.now[a - 1] ?? 0) : 0)
        const kicker = t('explorar.tramo', { from: dayName(dayOf(a)), to: dayName(dayOf(b)) })
        const value = roundMoney(spent, currency)
        const sentence = `${kicker} · ${t('dinero.salieron', { amount: value })}`
        return { kicker, value, rows: [], spoken: sentence }
      }
      const spot = s.lit?.spot ?? s.picked[0]
      if (!spot || spot.k !== 'cat') return undefined
      const i = spot.i
      const n = i + 1
      const now = model.now[i]
      const before = model.before?.[i]
      let sentence: string
      if (now != null) sentence = before != null ? t('dinero.pulsoDia', { n, amount: roundMoney(now, currency), before: roundMoney(before, currency) }) : t('dinero.pulsoDiaSolo', { n, amount: roundMoney(now, currency) })
      else if (before != null) sentence = t('dinero.pulsoAntes', { n, before: roundMoney(before, currency) })
      else return undefined
      return { kicker: dayName(dayOf(i)), value: roundMoney(now ?? before ?? 0, currency), rows: [], spoken: sentence }
    },
    [model, currency],
  )

  const toSpan = useCallback(
    (s: Exploring): Span | null => {
      const last = model.now.length - 1
      if (s.range) {
        if (s.range.from > last) return null
        return { kind: 'days', from: dayOf(s.range.from), to: dayOf(Math.min(s.range.to, last)) }
      }
      const p = s.picked[0]
      // Un día que aún no ha llegado no se elige: se lee.
      return p?.k === 'cat' && p.i <= last ? { kind: 'days', from: dayOf(p.i), to: dayOf(p.i) } : null
    },
    [model],
  )
  const link = useLensLink({ lensSpan, dispatch, toSpan })
  const told = useRef(onRead)
  told.current = onRead
  const onChange = useCallback(
    (s: Exploring, r: Readout | undefined) => {
      link.onState(s)
      told.current(r ? { kicker: r.kicker, value: r.value, sentence: r.spoken } : undefined)
    },
    [link.onState],
  )
  useEffect(() => () => told.current(undefined), [])

  const gaps = useMemo(() => drawing.gaps.map((d, i) => paintShape(d, seedOf('pulso') + i, HAND.chart)), [drawing.gaps])

  // Lo que la lente mira en este mes y la luz no tiene: su banda, o el día con su punto.
  const days = lensSpan && !link.holds ? spanDays(lensSpan, today) : null
  let heldDot: ReactNode = null
  let heldBand: ReactNode = null
  if (days && days.from <= days.to && days.to >= `${model.month}-01` && days.from <= today) {
    const a = Math.max(0, days.from < `${model.month}-01` ? 0 : Number(days.from.slice(8, 10)) - 1)
    const b = Math.min(model.now.length - 1, Number(days.to.slice(0, 7) === model.month ? days.to.slice(8, 10) : 31) - 1)
    if (a === b && model.now[a] != null) {
      heldDot = (
        <g className="fz-held">
          <line className="fz-held-hair" x1={xs[a]} x2={xs[a]} y1={y(model.now[a]!)} y2={area.y1} />
          <circle className="fz-held-dot" cx={xs[a]} cy={y(model.now[a]!)} r={3.5} />
        </g>
      )
    } else if (b >= a) {
      heldBand = <rect className="fz-held-band" x={r1(Math.max(area.x0, xs[a]! - step / 2))} y={area.y0} width={r1(Math.min(area.x1, xs[b]! + step / 2) - Math.max(area.x0, xs[a]! - step / 2))} height={area.y1 - area.y0} fill={`url(#${uid}b)`} />
    }
  }

  const today0 = model.now.length - 1
  const nowY = model.now[today0] != null ? y(model.now[today0]!) : null
  const beforeEnd = model.before ? model.before.length - 1 : -1
  const beforeLast = model.before?.[beforeEnd] ?? null
  const beforeLabel = beforeLast !== null ? `${monthShortName(model.previous)} · ${roundMoney(beforeLast, currency)}` : ''
  const nowLabel = model.now[today0] != null ? roundMoney(model.now[today0]!, currency) : ''
  const nowRight = nowY !== null && xs[today0]! + 8 + textWidth(nowLabel, 11) < area.x1 - textWidth(beforeLabel, 11) - 4
  // La cifra de hoy va encima de su punto, salvo que por ahí pase la línea del mes anterior: entonces, debajo.
  const beforeToday = model.before?.[today0]
  const nowBelow = nowY !== null && beforeToday != null && y(beforeToday) < nowY && nowY - y(beforeToday) < 22

  const chart = (
    <>
      <svg className="fz-pulse-wash" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
        <defs>
          <linearGradient id={`${uid}b`} x1="0" x2="1" y1="0" y2="0">
            <stop offset="0" stopColor="var(--wash-light)" stopOpacity="0" />
            <stop offset="0.12" stopColor="var(--wash-light)" stopOpacity="0.35" />
            <stop offset="0.8" stopColor="var(--wash-light)" stopOpacity="0.35" />
            <stop offset="1" stopColor="var(--wash-light)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <g className="fz-rose">
          {gaps.map((g, i) => (
            <g key={i}>
              <path className="fz-rose-body" d={g.body} />
              <path className="fz-rose-pool" d={g.pool} />
            </g>
          ))}
        </g>
        {heldBand}
      </svg>
      <svg className="fz-pulse-ink" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
        <line className="fz-base" x1={area.x0} x2={area.x1} y1={area.y1} y2={area.y1} />
        {drawing.before && <path className="fz-pulse-before" d={drawing.before} pathLength={enter ? 100 : undefined} />}
        {drawing.now && <path className="fz-pulse-now" d={drawing.now} pathLength={enter ? 100 : undefined} />}
        {beforeLast !== null && (
          <text className="fz-t fz-t-soft" x={area.x1} y={y(beforeLast) - 7} textAnchor="end">
            {beforeLabel}
          </text>
        )}
        {nowY !== null && (
          <g className="fz-end">
            <circle cx={xs[today0]} cy={nowY} r={2.5} />
            <text className="fz-t fz-t-ink" x={nowRight ? xs[today0]! + 7 : xs[today0]! - 7} y={nowBelow ? nowY + 14 : nowY - 6} textAnchor={nowRight ? 'start' : 'end'}>
              {nowLabel}
            </text>
          </g>
        )}
        {heldDot}
        <g className="fz-x">
          {MARKED.filter((n) => n <= model.length).map((n) => (
            <text key={n} className="fz-t" x={xs[n - 1]} y={H - 4} textAnchor={n === 1 ? 'start' : 'middle'}>
              {n}
            </text>
          ))}
        </g>
      </svg>
    </>
  )

  return (
    <figure className="fz-pulse" data-enter={enter ? '' : undefined} data-replaced={link.replaced ? '' : undefined} style={{ height: H }} {...link.bind}>
      {W > 0 && (
        <Explore key={link.gen} hits={hits} size={{ W, H }} plot={PLOT} read={read} kind="continuous" where="page" ficha="none" maxPicked={1} onChange={onChange} label={t('dinero.pulso')}>
          {chart}
        </Explore>
      )}
    </figure>
  )
}
