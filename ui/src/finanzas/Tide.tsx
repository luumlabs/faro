import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, type Dispatch, type ReactNode } from 'react'
import { addDays, daysBetween, monthOf, type DayKey } from '../../../shared/finance-sums.ts'
import { seedOf } from '../art/marks-data.ts'
import { HAND, paintShape } from '../art/paint-data.ts'
import { textWidth } from '../components/chat/visual/geometry.ts'
import { pointHits, type Anchor, type Hits } from '../components/explore/hits.ts'
import { firstTime, stillNow } from '../components/explore/motion.ts'
import type { Exploring, Readout } from '../components/explore/state.ts'
import { Explore } from '../explore/Explore.tsx'
import { currentLocale, dayMonth } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import { tideChange, tideDomain, tideDrawing, type Frame, type TideModel } from './charts-time.ts'
import { spanDays, type LensAction, type Span } from './lens.ts'
import { useLensLink } from './lens-link.ts'
import { dayName, monthShortName } from './lens-words.ts'
import { isIsoCurrency, unitName } from './model.ts'
import { money, roundMoney } from './money.ts'
import '../styles/finanzas-tiempo.css'

/*
 * La marea (diseño de Finanzas §2.2): su neto, día a día, como el horizonte de la cabecera, a todo el ancho de la
 * ventana. Tinta exacta de 1,5 px sobre una aguada de mar pintada a mano (sin filtro, el temblor en el trazado), que
 * sale del mar de la cabecera. No hay globo ni cruz: la luz del faro (explore/Explore.tsx) cae sobre el día que ella
 * lee y la cifra grande de la cabecera dice ese día; la frase del mes, lo que hizo un tramo.
 *
 * Leer, elegir un día, un tramo (arrastrar en la Mac, dos dedos en el iPhone, Mayús y flechas), acercar (⌘ y rueda,
 * pellizco, doble clic en el tramo, «+ − 0») y ver todo: todo lo da la capa de la luz. Lo elegido pasa a la lente de
 * la página (lens-link.ts), y lo que la lente mira en otro sitio se dibuja aquí con su marca.
 */

/** Lo que dice la cabecera mientras ella lee: la etiqueta y la cifra grandes, y la frase del mes. */
export interface Look {
  kicker: string
  value: string
  sentence?: string
}

/** El alto de los datos (96 en la Mac y el iPad, 72 en el teléfono) y el de las fechas de debajo. */
const AXIS = 20
/** Los márgenes del área de datos: arriba, sitio para la cifra del máximo; a la derecha, para el punto final. */
const PLOT = { l: 2, t: 12, r: 8, b: AXIS }
/** El haz del faro (Lighthouse.tsx): el cono de delante abre 34 de cada 150; el de atrás, 22. */
const FRONT = 34 / 150
const BACK = 22 / 150

const r1 = (v: number) => Math.round(v * 10) / 10
/** Lo que tarda la aguada en irse a cada lado de un hueco sin leer. */
const SHORE = 8
/** «−420,15 €» · «+420,15 €»: un cambio lleva su signo, con el menos tipográfico. */
export function signed(amount: number, code: string): string {
  const text = money(Math.abs(amount), code)
  return amount > 0 ? `+${text}` : amount < 0 ? `−${text}` : text
}

const compacts = new Map<string, Intl.NumberFormat>()
/** «12 mil €» · «€12K»: la cifra corta de un extremo (una unidad del proveedor, como número y su nombre). */
export function compact(amount: number, code: string): string {
  const iso = isIsoCurrency(code)
  const key = iso ? code.toUpperCase() : ''
  let f = compacts.get(key)
  if (!f) compacts.set(key, (f = new Intl.NumberFormat(currentLocale(), iso ? { style: 'currency', currency: key, notation: 'compact', maximumFractionDigits: 1 } : { notation: 'compact', maximumFractionDigits: 1 })))
  const text = f.format(amount)
  return iso ? text : `${text} ${unitName(code)}`
}

/** Lo que ocupa una palabra de 11 px (la cuenta de geometry.ts se queda corta con la letra del sistema). */
const width11 = (text: string) => textWidth(text, 11) * 1.25

interface Tick {
  x: number
  text: string
  /** Lo que se escribe primero gana su sitio: «desde el 18 ago» antes que los meses. */
  first?: boolean
}

/**
 * Las fechas bajo la marea. Entera: «desde el 18 ago» y el nombre de cada mes en su día 1 (enero con su año si hay
 * dos). Acercada a 45 días o menos: los días 1, 8, 15, 22 y 29, el primero con su mes. Ninguna pisa a otra.
 */
function ticks(m: TideModel, domain: { t0: number; t1: number }, xOf: (day: DayKey) => number, W: number): { x: number; text: string }[] {
  const origin = m.points[0]!.day
  const start = addDays(origin, Math.ceil(domain.t0))
  const end = addDays(origin, Math.floor(domain.t1))
  const out: Tick[] = []
  if (domain.t1 - domain.t0 > 45) {
    if (domain.t0 <= 0.01) out.push({ x: xOf(origin), text: t('dinero.desde', { day: dayName(origin) }), first: true })
    const twoYears = start.slice(0, 4) !== end.slice(0, 4)
    for (let month = monthOf(start); `${month}-01` <= end; month = monthOf(addDays(`${month}-28`, 7))) {
      const day = `${month}-01`
      if (day < start) continue
      out.push({ x: xOf(day), text: twoYears && month.endsWith('-01') ? `${monthShortName(month)} ’${month.slice(2, 4)}` : monthShortName(month) })
    }
  } else {
    let named = false
    for (let day = start; day <= end; day = addDays(day, 1)) {
      const n = Number(day.slice(8, 10))
      if (![1, 8, 15, 22, 29].includes(n)) continue
      out.push({ x: xOf(day), text: named && n !== 1 ? String(n) : dayName(day) })
      named = true
    }
  }
  // De izquierda a derecha, cada una donde cabe; si pisa a la de antes, no se escribe.
  const placed: { x: number; text: string }[] = []
  let right = -Infinity
  for (const tick of out.sort((a, b) => Number(!!b.first) - Number(!!a.first) || a.x - b.x)) {
    const w = width11(tick.text)
    const left = tick.first ? Math.max(0, tick.x) : Math.min(W - w, Math.max(0, tick.x - w / 2))
    if (left < right + 10) continue
    placed.push({ x: r1(left), text: tick.text })
    right = left + w
  }
  return placed
}

export function Tide({
  model,
  currency,
  width,
  wide,
  lensSpan,
  dispatch,
  today,
  onRead,
}: {
  model: TideModel
  currency: string
  /** El ancho que tiene (lo mide la cabecera con useWidth: nunca 100vw). */
  width: number
  /** La Mac y el iPad (≥ 721): 96 de alto; el teléfono, 72. */
  wide: boolean
  lensSpan: Span | null
  dispatch: Dispatch<LensAction>
  today: DayKey
  onRead: (look: Look | undefined) => void
}) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const H = (wide ? 96 : 72) + AXIS
  const plot = PLOT
  const W = width
  const frame: Frame = useMemo(() => ({ W, H, plot: PLOT }), [W, H])
  const [enter] = useState(() => firstTime('marea') && !stillNow())

  // Acercar: la ventana la decide la capa de la luz (en índices); el dominio en días va hacia ella en --calm.
  const [win, setWin] = useState<Exploring['window']>()
  const target = useMemo(() => tideDomain(model, win), [model, win])
  const [domain, setDomain] = useState(target)
  const [moving, setMoving] = useState(false)
  const now = useRef({ domain, model })
  now.current.domain = domain
  useEffect(() => {
    const from = now.current.domain
    const other = now.current.model !== model
    now.current.model = model
    if (from.t0 === target.t0 && from.t1 === target.t1) return
    // Datos nuevos u otra moneda: el dominio se pone tal cual (sus días son otros).
    if (other || stillNow()) {
      setDomain(target)
      return
    }
    let raf = 0
    const start = performance.now()
    setMoving(true)
    const step = (at: number) => {
      const k = Math.min(1, (at - start) / 520)
      const e = 1 - (1 - k) ** 3
      setDomain({ t0: from.t0 + (target.t0 - from.t0) * e, t1: from.t1 + (target.t1 - from.t1) * e })
      if (k < 1) raf = requestAnimationFrame(step)
      else setMoving(false)
    }
    raf = requestAnimationFrame(step)
    return () => {
      cancelAnimationFrame(raf)
      setMoving(false)
    }
  }, [target, model])

  const drawing = useMemo(() => tideDrawing(model, frame, domain), [model, frame, domain])
  const origin = model.points[0]!.day
  const xOf = useCallback((day: DayKey) => r1(plot.l + (daysBetween(origin, day) - domain.t0) * drawing.perDay), [origin, domain.t0, drawing.perDay, plot.l])

  // La luz cae en el día leído más cercano; con la marea acercada, solo en los que se ven.
  const hits: Hits = useMemo(() => {
    const { xs, ys, first, last } = drawing
    const anchor = (i: number): Anchor => ({ x: xs[i]!, y: ys[i]!, box: { x0: xs[i]! - 3, y0: plot.t, x1: xs[i]! + 3, y1: H - plot.b } })
    const base = pointHits(xs, anchor, { skip: (i) => i < first || i > last })
    const clamp = (x: number) => Math.min(xs[last]!, Math.max(xs[first]!, x))
    return { ...base, at: (x, y) => base.at(clamp(x), y), span: base.span && { ...base.span, index: (x: number) => base.span!.index(clamp(x)) } }
  }, [drawing, H])

  const read = useCallback(
    (s: Exploring): Readout | undefined => {
      if (s.range) {
        const c = tideChange(model, s.range.from, s.range.to)
        const kicker = t('dinero.netoTramo', { from: dayName(c.from), to: dayName(c.to) })
        const value = signed(c.change, currency)
        const amount = roundMoney(Math.abs(c.change), currency)
        const note = c.change > 0 ? t('dinero.netoSubio', { amount, n: c.days }) : c.change < 0 ? t('dinero.netoBajo', { amount, n: c.days }) : t('dinero.netoIgual')
        return { kicker, value, rows: [], note, spoken: `${kicker}, ${value}. ${note}` }
      }
      const spot = s.lit?.spot ?? s.picked[0]
      if (!spot || spot.k !== 'cat') return undefined
      const p = model.points[spot.i]
      if (!p) return undefined
      const kicker = t('dinero.netoEl', { day: dayName(p.day) })
      const value = money(p.value, currency)
      return { kicker, value, rows: [], spoken: `${kicker}, ${value}` }
    },
    [model, currency],
  )

  const toSpan = useCallback(
    (s: Exploring): Span | null => {
      if (s.range) {
        const c = tideChange(model, s.range.from, s.range.to)
        return { kind: 'days', from: c.from, to: c.to }
      }
      const p = s.picked[0]?.k === 'cat' ? model.points[s.picked[0].i] : undefined
      return p ? { kind: 'days', from: p.day, to: p.day } : null
    },
    [model],
  )
  const link = useLensLink({ lensSpan, dispatch, toSpan })
  const told = useRef(onRead)
  told.current = onRead
  const onChange = useCallback(
    (s: Exploring, r: Readout | undefined) => {
      setWin((w) => (w?.from === s.window?.from && w?.to === s.window?.to ? w : s.window))
      link.onState(s)
      told.current(r ? { kicker: r.kicker, value: r.value, sentence: r.note } : undefined)
    },
    [link.onState],
  )
  useEffect(() => () => told.current(undefined), [])

  // La aguada de mar bajo cada tramo, pintada a mano; mientras acerca, llana (se pinta al llegar).
  const painted = useMemo(
    () => drawing.areas.map((d, i) => (moving ? { body: d, pool: '' } : paintShape(d, seedOf('marea') + i, HAND.tide, { to: 'base', y: drawing.base }))),
    [drawing.areas, drawing.base, moving],
  )

  // Lo que la lente mira y la luz no tiene (un día del pulso, un mes, lo que ella dejó elegido al tocar otra cosa).
  const days = lensSpan && !link.holds ? spanDays(lensSpan, today) : null
  const area = { x0: plot.l, y0: plot.t, x1: W - plot.r, y1: H - plot.b }
  let mark: ReactNode = null
  let band: ReactNode = null
  const heldAt = { x: 0, y: 0 }
  if (days && days.from <= days.to) {
    if (days.from === days.to) {
      const i = model.points.findIndex((p) => p.day === days.from)
      const x = drawing.xs[i]
      if (i >= 0 && x !== undefined && x >= area.x0 - 0.5 && x <= area.x1 + 0.5) {
        const y = drawing.ys[i]!
        heldAt.x = x
        heldAt.y = y
        // Como la deja la luz cuando algo está elegido: el haz al .55, el pelo, el punto y la pincelada bajo la fecha.
        const L = area.y1 - area.y0
        const front = r1(L * FRONT)
        const back = r1(L * BACK)
        band = (
          <g className="fz-held-beam">
            <path d={`M${x} ${y}L${r1(x - front)} ${r1(y - L)}L${r1(x + front)} ${r1(y - L)}Z`} fill={`url(#${uid}g)`} />
            <path d={`M${x} ${y}L${r1(x - back)} ${r1(y + L)}L${r1(x + back)} ${r1(y + L)}Z`} fill={`url(#${uid}g)`} opacity="0.6" />
          </g>
        )
        mark = (
          <g className="fz-held">
            <line className="fz-held-hair" x1={x} x2={x} y1={y} y2={area.y1} />
            <circle className="fz-held-dot" cx={x} cy={y} r={3.5} />
            <rect className="fz-held-brush" x={r1(x - 7)} y={area.y1 + 17.75} width={14} height={2.5} rx={1.25} fill={`url(#${uid}p)`} />
          </g>
        )
      }
    } else {
      const x0 = Math.max(area.x0, xOf(days.from) - drawing.perDay / 2)
      const x1 = Math.min(area.x1, xOf(days.to) + drawing.perDay / 2)
      if (x1 > x0) band = <rect className="fz-held-band" x={r1(x0)} y={area.y0} width={r1(x1 - x0)} height={area.y1 - area.y0} fill={`url(#${uid}b)`} />
    }
  }

  const labels = useMemo(() => ticks(model, domain, xOf, W), [model, domain, xOf, W])
  const { first, last, xs, ys } = drawing
  const visible = (i: number) => i >= first && i <= last && xs[i]! >= area.x0 - 0.5 && xs[i]! <= area.x1 + 0.5
  const end = model.points.length - 1
  // Las cifras de los extremos, donde no pisan las fechas: arriba el máximo y abajo el mínimo, o al otro lado de su
  // punto si ahí no caben. La palabra «neto», sobre el punto final, o debajo si el máximo está ahí al lado.
  type Box = { x0: number; x1: number; y0: number; y1: number }
  const crosses = (a: Box, b: Box) => a.x0 < b.x1 + 3 && a.x1 > b.x0 - 3 && a.y0 < b.y1 + 3 && a.y1 > b.y0 - 3
  const axis = labels.map((l): Box => ({ x0: l.x, x1: l.x + width11(l.text), y0: H - 14, y1: H }))
  const extremes = [
    { i: model.max, up: true },
    { i: model.min, up: false },
  ]
    .filter((e, k) => visible(e.i) && !(k === 1 && model.min === model.max))
    .map(({ i, up }) => {
      const x = xs[i]!
      const y = ys[i]!
      const text = compact(model.points[i]!.value, currency)
      const w = width11(text)
      const left = x > W - w - 14
      const x0 = left ? x - 6 - w : x + 6
      const at = (above: boolean): Box => ({ x0, x1: x0 + w, y0: above ? y - 12 : y + 3, y1: above ? y - 3 : y + 12 })
      const hits = (above: boolean) => axis.some((b) => crosses(at(above), b))
      // El máximo, encima (o debajo si arriba pisa algo). El mínimo, debajo; si ahí pisa las fechas, sin cifra: encima
      // la cruzaría la línea, y la lectura la da igual.
      const above = up ? !hits(true) || hits(false) : false
      return { i, x, y, text: up || !hits(false) ? text : '', left, above, box: at(above) }
    })
  const endX = xs[end]!
  const endY = ys[end]!
  const endW = width11(t('dinero.neto'))
  const endLabel: Box = { x0: endX - 7 - endW, x1: endX - 7, y0: endY - 15, y1: endY - 6 }
  // Encima, si cabe y ni la cifra del máximo ni la propia línea (que sube justo antes del final) pasan por ahí.
  const lineThrough = xs.some((x, i) => i >= first && i <= last && x >= endLabel.x0 - 2 && x <= endLabel.x1 + 2 && ys[i]! >= endLabel.y0 - 2 && ys[i]! <= endLabel.y1 + 2)
  const endAbove = endY >= area.y0 + 14 && !lineThrough && !extremes.some((e) => e.text && crosses(e.box, endLabel))

  const chart = (
    <>
      <svg className="fz-tide-wash" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
        <defs>
          <clipPath id={`${uid}c`}>
            <rect x={area.x0} y={area.y0 - 4} width={area.x1 - area.x0} height={area.y1 - area.y0 + 4} />
          </clipPath>
          <linearGradient id={`${uid}b`} x1="0" x2="1" y1="0" y2="0">
            <stop offset="0" stopColor="var(--wash-light)" stopOpacity="0" />
            <stop offset="0.12" stopColor="var(--wash-light)" stopOpacity="0.35" />
            <stop offset="0.8" stopColor="var(--wash-light)" stopOpacity="0.35" />
            <stop offset="1" stopColor="var(--wash-light)" stopOpacity="0" />
          </linearGradient>
          {mark && (
            <radialGradient id={`${uid}g`} cx={heldAt.x} cy={heldAt.y} r={r1(area.y1 - area.y0)} gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="var(--wash-light)" stopOpacity="0.85" />
              <stop offset="0.55" stopColor="var(--wash-light)" stopOpacity="0.22" />
              <stop offset="1" stopColor="var(--wash-light)" stopOpacity="0" />
            </radialGradient>
          )}
          {/* Donde no se leyó nada, la aguada se va desvaneciendo hasta su orilla: un hueco, no un corte. */}
          {drawing.holes.length > 0 && (
            <mask id={`${uid}m`} maskUnits="userSpaceOnUse" x={0} y={0} width={W} height={H}>
              <rect x={0} y={0} width={W} height={H} fill="white" />
              {drawing.holes.map((h, i) => {
                const w = h.x1 - h.x0 + 2 * SHORE
                return (
                  <Fragment key={i}>
                    <linearGradient id={`${uid}h${i}`} x1="0" x2="1" y1="0" y2="0">
                      <stop offset="0" stopColor="white" />
                      <stop offset={r1((SHORE / w) * 1000) / 1000} stopColor="black" />
                      <stop offset={r1(((w - SHORE) / w) * 1000) / 1000} stopColor="black" />
                      <stop offset="1" stopColor="white" />
                    </linearGradient>
                    <rect x={r1(h.x0 - SHORE)} y={0} width={r1(w)} height={H} fill={`url(#${uid}h${i})`} />
                  </Fragment>
                )
              })}
            </mask>
          )}
        </defs>
        <g clipPath={`url(#${uid}c)`} className="fz-sea" mask={drawing.holes.length > 0 ? `url(#${uid}m)` : undefined}>
          {painted.map((p, i) => (
            <Fragment key={i}>
              <path className="fz-sea-body" d={p.body} />
              {p.pool && <path className="fz-sea-pool" d={p.pool} />}
            </Fragment>
          ))}
        </g>
        {band && <g clipPath={`url(#${uid}c)`}>{band}</g>}
      </svg>
      <svg className="fz-tide-ink" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
        <defs>
          <linearGradient id={`${uid}p`} x1="0" x2="1" y1="0" y2="0">
            <stop offset="0" stopColor="var(--ink)" stopOpacity="0" />
            <stop offset="0.12" stopColor="var(--ink)" stopOpacity="1" />
            <stop offset="0.8" stopColor="var(--ink)" stopOpacity="1" />
            <stop offset="1" stopColor="var(--ink)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <g clipPath={`url(#${uid}c)`}>
          {drawing.zero !== null && <line className="fz-zero" x1={area.x0} x2={area.x1} y1={drawing.zero} y2={drawing.zero} />}
          {drawing.lines.map((d, i) => (
            <path key={i} className="fz-tide-line" d={d} pathLength={enter ? 100 : undefined} />
          ))}
        </g>
        {drawing.zero !== null && (
          <text className="fz-t" x={area.x0 + 2} y={drawing.zero - 4}>
            0
          </text>
        )}
        {extremes.map(({ i, x, y, text, left, above }) => (
          <g key={i} className="fz-extreme">
            <line x1={x - 2} x2={x + 2} y1={y} y2={y} />
            {text && (
              <text className="fz-t" x={left ? x - 6 : x + 6} y={above ? y - 4 : y + 12} textAnchor={left ? 'end' : 'start'}>
                {text}
              </text>
            )}
          </g>
        ))}
        {/* Las dos orillas de cada hueco: hasta aquí se leyó, y desde aquí otra vez. */}
        {drawing.holes.map((h, i) => (
          <g key={`h${i}`} className="fz-shore">
            {h.x0 >= area.x0 - 0.5 && h.x0 <= area.x1 + 0.5 && <circle cx={h.x0} cy={h.y0} r={2} />}
            {h.x1 >= area.x0 - 0.5 && h.x1 <= area.x1 + 0.5 && <circle cx={h.x1} cy={h.y1} r={2} />}
          </g>
        ))}
        {visible(end) && (
          <g className="fz-end">
            <circle cx={xs[end]} cy={ys[end]} r={2.5} />
            <text className="fz-t" x={endX - 7} y={endAbove ? endY - 7 : endY + 14} textAnchor="end">
              {t('dinero.neto')}
            </text>
          </g>
        )}
        {mark}
        <g className="fz-x">
          {labels.map((l, i) => (
            <text key={i} className="fz-t" x={l.x} y={H - 5}>
              {l.text}
            </text>
          ))}
        </g>
      </svg>
    </>
  )

  const p0 = model.points[0]!
  const pe = model.points[end]!
  const hi = model.points[model.max]!
  const lo = model.points[model.min]!
  const summary = t('dinero.mareaResumen', {
    currency: isIsoCurrency(currency) ? currency.toUpperCase() : unitName(currency),
    from: dayMonth(new Date(`${p0.day}T12:00:00`)),
    first: money(p0.value, currency),
    last: money(pe.value, currency),
    max: money(hi.value, currency),
    maxDay: dayMonth(new Date(`${hi.day}T12:00:00`)),
    min: money(lo.value, currency),
    minDay: dayMonth(new Date(`${lo.day}T12:00:00`)),
  })

  return (
    <figure className="fz-tide" data-enter={enter ? '' : undefined} data-replaced={link.replaced ? '' : undefined} style={{ height: H }} {...link.bind}>
      <figcaption className="sr">{summary}</figcaption>
      {W > 0 && (
        <Explore key={`${currency}:${link.gen}`} hits={hits} size={{ W, H }} plot={plot} read={read} kind="continuous" where="page" ficha="none" zoom maxPicked={1} onChange={onChange} label={t('dinero.marea')}>
          {chart}
        </Explore>
      )}
    </figure>
  )
}
