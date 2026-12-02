import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type Dispatch, type PointerEvent } from 'react'
import { addDays, monthOf, type DayKey, type MonthKey } from '../../../shared/finance-sums.ts'
import { seedOf } from '../art/marks-data.ts'
import { HAND, paintShape } from '../art/paint-data.ts'
import { cellHits, type Hits, type Spot } from '../components/explore/hits.ts'
import { firstTime, stillNow } from '../components/explore/motion.ts'
import type { Exploring, Readout } from '../components/explore/state.ts'
import { Explore } from '../explore/Explore.tsx'
import { reading, type Reading } from '../explore/reading.ts'
import { useWidth } from '../explore/useWidth.ts'
import { currentLocale, day as dayLong, weekday, weekdayNarrow, type CurrencyDisplay } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import { blotPath, blotRadius, calendarModel, takenBy, topOfDay, weekStart, type CalendarDay, type CalendarModel } from './charts-days.ts'
import type { Facts } from './facts.ts'
import { insideOther, type Lens, type LensAction, type Span } from './lens.ts'
import { useLensLink } from './lens-link.ts'
import { focusName, monthName } from './lens-words.ts'
import { SaidLine, type Said } from './Months.tsx'
import { compactMoney, money } from './money.ts'
import '../styles/finanzas-tiempo.css'
import '../styles/finanzas-meses.css'

/*
 * Los días (diseño de Finanzas §2.6; crítica §4.8): el calendario del mes de la lente, encima de Movimientos, como su
 * índice. Una tabla de siete columnas, con el lunes o el domingo primero como lo diga su región; en cada día, una
 * mancha de tinta aguada, pintada a mano, tan grande por área como lo que salió (la misma mancha cada vez: el temblor
 * sale de la fecha). Lo que aún no ha llegado se ve tenue y no se elige; lo de antes de lo guardado, sin mancha.
 *
 * Donde cada día lleva lo que salió (la Mac, el iPad), la fecha y el dinero no se confunden: el número del día va
 * pequeño y tenue en la esquina de su celda, como en un calendario de papel, y lo que salió va debajo de su mancha, en
 * tinta y escrito como dinero («131 €», «1,2 mil €»), siempre entero: si no cabe en su celda, la letra baja y la moneda
 * se escribe con su signo corto. En el teléfono, solo la mancha junto al número (la cifra la dice la lectura).
 *
 * Leer: el puntero, o el dedo arrastrado por las celdas, enciende la mancha con la luz del faro y la lectura de encima
 * dice ese día. Tocar un día lo pone en la lente (otra vez, lo suelta); con Mayúsculas, el clic marca un tramo desde
 * el día elegido. Las flechas recorren los días y las semanas, Inicio y Fin la semana. Cada día es además un botón con
 * su lectura entera como nombre, para VoiceOver.
 *
 * Encima del calendario están las líneas de «En qué se fue», que siguen el tiempo de la lente: tocar un día las
 * cambia (las de un mes son más que las de un día). El calendario se queda bajo el dedo y es la página la que se
 * mueve (crítica §4.6: nada salta bajo el dedo).
 */

type DaySaid = Said

/** El alto de la fila de los nombres de los días. */
const HEAD = 24

/**
 * Lo que salió un día, como va debajo de su mancha: dinero corto y sin céntimos («131 €», «1,2 mil €» · «€131»,
 * «€1.2K»); menos de uno, con sus céntimos, para que no diga «0 €». Con `narrowSymbol`, la moneda con su signo corto.
 */
export function dayFigure(out: number, currency: string, display: CurrencyDisplay = 'symbol'): string {
  return out < 1 ? money(out, currency, display) : compactMoney(Math.round(out), currency, display)
}

/*
 * Lo que ocupa cada letra en la letra del sistema (SF Pro, a 500 y con números tabulares), en centésimas de em, de la
 * «a» a la «z» y de la «A» a la «Z»: medido a 9 px, donde más ocupa, así que la cuenta no se queda corta a 10, 11 o 12.
 */
const LOWER = [59, 65, 59, 65, 60, 40, 64, 63, 28, 28, 59, 29, 91, 62, 62, 65, 65, 43, 55, 40, 62, 58, 82, 57, 58, 57]
const UPPER = [72, 69, 75, 76, 63, 60, 77, 78, 31, 58, 70, 60, 91, 77, 80, 67, 80, 69, 67, 67, 77, 71, 100, 72, 70, 69]
const MARKS: Record<string, number> = { ' ': 30, '\u00a0': 30, '\u202f': 16, ',': 34, '.': 34, "'": 34, '’': 34, '-': 50, '€': 68 }

/** Lo que ocupa una cifra a `size` px. Los números y los signos de moneda, como un número; lo que no está, como una «W». */
export function figureWidth(text: string, size: number): number {
  let em = 0
  for (const ch of text) {
    const c = ch.charCodeAt(0)
    const k = c >= 97 && c <= 122 ? LOWER[c - 97] : c >= 65 && c <= 90 ? UPPER[c - 65] : MARKS[ch]
    em += (k ?? (/[\d+−$£¥₹₫₱₽₺₴₦¢฿₡₲₵₭₮₸₼]/.test(ch) ? 67 : 100)) / 100
  }
  return em * size
}

/**
 * Cómo van las cifras de un mes, todas con la misma letra y la misma moneda: la letra más grande con la que la más
 * ancha cabe entera en su celda, con 2 px de papel a cada lado. Primero baja la letra, de la de la celda (de 11 a
 * 12 px) a 10; si ni así cabe, la moneda va con su signo corto («1,2 mil $» por «1,2 mil US$», «¥» por «JPY»); si
 * tampoco (una moneda sin signo, como «100 mil CHF»), a 9 px. Así ninguna cifra de dinero se corta desde celdas de
 * 64 px; solo una unidad que no es moneda, con un nombre largo, puede no caber ni a 9.
 */
export function dayFigures(outs: number[], currency: string, cw: number): { size: number; display: CurrencyDisplay } {
  const top = Math.min(12, Math.max(11, cw * 0.15))
  const sizes = [...new Set([top, 11, 10])].filter((z) => z <= top)
  const tries = [...(['symbol', 'narrowSymbol'] as const).flatMap((display) => sizes.map((size) => ({ size, display }))), { size: 9, display: 'narrowSymbol' as const }]
  return tries.find((f) => outs.every((out) => figureWidth(dayFigure(out, currency, f.display), f.size) <= cw - 4)) ?? tries.at(-1)!
}

/*
 * Con cifra, la fecha llega en su celda hasta 20 px por la derecha y 16 por abajo: 7 px de margen y dos cifras de
 * 11 px (los días no tienen tres), 5 px arriba y su línea de 11. El pie de la mancha mayor del mes (sin su temblor)
 * va a 34 px, 2 encima del renglón de la cifra (celdas de 56); y entre la mancha y la esquina de la fecha quedan
 * siempre 4 px: 1,5 de su temblor y su filo, y 2,5 de papel, así que de tinta a tinta hay 5 o más y el halo de papel
 * de la fecha no muerde la mancha.
 */
const DATE_R = 20
const DATE_B = 16
const FOOT = 34
const CLEAR = 4

/**
 * Con cifra, dónde va la mancha de un día (su centro) y cuánto mide la mayor del mes, en una celda de `cw` px de ancho:
 * en el centro de la celda, encima de su cifra, y de 15 px como mucho, con su centro a 19 (la Mac, el iPad, celdas
 * desde unos 78 px). Donde la celda es más estrecha (el iPad en Split View), la fecha de la esquina le quita sitio: la
 * mancha baja hasta su pie, nunca más (la cifra le queda igual de lejos), y mide lo justo para dejar libres los 4 px
 * hasta la esquina de la fecha.
 */
export function figureBlot(cw: number): { x: number; y: number; most: number } {
  const x = cw / 2
  const dx = x - DATE_R
  const down = FOOT - DATE_B
  // Con el centro en (x, FOOT − r), lo más cerca de la fecha es su esquina: √(dx² + (down − r)²) ≥ r + CLEAR.
  const most = Math.min(15, (dx * dx + down * down - CLEAR * CLEAR) / (2 * (down + CLEAR)))
  return { x, y: FOOT - most, most }
}

/**
 * La fecha de un día con cifra: tenue en su esquina y, mientras su día se lee, en tinta, como la del día elegido. La
 * luz que cae en su mancha llega hasta ella y, tenue, no se leería. Se pinta sola cuando cambia el día que se lee.
 */
function DayDate({ day, n, lit }: { day: DayKey; n: number; lit: Reading<DayKey | undefined> }) {
  const read = () => lit.get() === day
  const on = useSyncExternalStore(lit.subscribe, read, read)
  return (
    <span className="fz-day-n" data-lit={on ? '' : undefined}>
      {n}
    </span>
  )
}

const capital = (s: string) => (s ? s.charAt(0).toLocaleUpperCase(currentLocale()) + s.slice(1) : s)
const dateOf = (day: DayKey) => new Date(`${day}T12:00:00`)

/** El mes que enseña el calendario: el de la lente (el elegido, o el último del tramo), o el de hoy. */
export function calendarMonth(span: Span | null, today: DayKey): MonthKey {
  if (!span) return monthOf(today)
  const to = span.kind === 'month' ? span.to : monthOf(span.to)
  return to > monthOf(today) ? monthOf(today) : to
}

/** La caja que se desplaza con ella dentro: la más cercana que se desplaza de verdad, o la página. */
function scrollerOf(el: Element): Element | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const y = getComputedStyle(p).overflowY
    if ((y === 'auto' || y === 'scroll') && p.scrollHeight > p.clientHeight) return p
  }
  return document.scrollingElement
}

/**
 * Lo que el calendario cambia en la lente lo deja donde estaba en la pantalla: `hold` apunta su altura antes de cambiar
 * la lente y, ya pintada la lente nueva (antes de que se vea), la página se desplaza lo que el calendario se movió.
 * Lo que cambia la lente desde otro sitio no mueve nada.
 */
function useStayPut(lens: Lens) {
  const ref = useRef<HTMLDivElement>(null)
  const was = useRef<{ top: number; at: number } | null>(null)
  const hold = useCallback(() => {
    const el = ref.current
    if (el) was.current = { top: el.getBoundingClientRect().top, at: performance.now() }
  }, [])
  useLayoutEffect(() => {
    const before = was.current
    was.current = null
    const el = ref.current
    // Un segundo como mucho: lo apuntado para un cambio que no llegó no mueve lo que cambie después.
    if (!before || !el || performance.now() - before.at > 1000) return
    const moved = el.getBoundingClientRect().top - before.top
    const scroller = Math.abs(moved) >= 0.5 ? scrollerOf(el) : null
    if (scroller) scroller.scrollTop += moved
  }, [lens])
  return { ref, hold }
}

/** «4,30 €» y «en 5 movimientos» por separado: la cifra va grande y el resto, al lado. */
function splitDay(amount: string, n: number): { value: string; detail: string } {
  const [before, after] = t('dinero.diaGasto', { amount: '\u0001', n }).split('\u0001')
  return before?.trim() || after === undefined ? { value: '', detail: t('dinero.diaGasto', { amount, n }) } : { value: amount, detail: after.trim() }
}

/** Lo que dice un día: su gasto, que no ha llegado, que no se guarda, o que no salió nada. */
function sayDay(d: CalendarDay, o: { currency: string; focus: string | null; facts: Facts; wide: boolean }): DaySaid {
  const when = `${weekday(dateOf(d.day))} ${d.n}`
  const kicker = o.focus ? `${o.focus} · ${when}` : when
  const name = capital(dayLong(dateOf(d.day)))
  const plain = (detail: string): DaySaid => ({ kicker, value: '', detail, spoken: `${name}: ${detail}` })
  if (d.state === 'future') return plain(t('dinero.diaPorLlegar'))
  if (d.state === 'uncovered') return plain(t('dinero.diaSinDatos'))
  if (!(d.out > 0)) return plain(t('dinero.diaSinGasto'))
  const amount = money(d.out, o.currency)
  const { value, detail } = splitDay(amount, d.count)
  const parts = o.wide && !o.focus ? topOfDay(o.facts.days.get(d.day)).map((p) => ({ id: p.id, amount: money(p.amount, o.currency) })) : undefined
  return { kicker, value, detail, parts, spoken: `${name}: ${t('dinero.diaGasto', { amount, n: d.count })}` }
}

/** Lo que dice el mes entero, en reposo: «NOVIEMBRE · 840 € · en 23 días con gasto». */
function sayMonth(cal: CalendarModel, o: { currency: string; focus: string | null; today: DayKey }): DaySaid {
  const when = monthName(cal.month, o.today)
  const kicker = o.focus ? `${o.focus} · ${when}` : when
  if (cal.days.every((d) => d.state === 'uncovered' || d.state === 'future')) {
    const detail = t('dinero.sinDatosTramo')
    return { kicker, value: '', detail, spoken: `${capital(kicker)}: ${detail}` }
  }
  const value = money(cal.total, o.currency)
  const detail = t('dinero.diasConGasto', { n: cal.spentDays })
  return { kicker, value, detail, spoken: `${capital(kicker)}: ${value} ${detail}` }
}

/** `width`: el ancho que tiene, si quien lo pinta ya lo sabe (una prueba); si no, lo mide su caja. */
export function Days({ facts, lens, dispatch, today, width: given }: { facts: Facts; lens: Lens; dispatch: Dispatch<LensAction>; today: DayKey; width?: number }) {
  const [box, measured] = useWidth()
  const width = given ?? measured
  const month = calendarMonth(lens.span, today)
  // «Otros» lleva lo que tenía su línea cuando ella la tocó: un día suelto no dobla nada por sí mismo.
  const folded = useMemo(() => (lens.focus === 'other' ? insideOther(facts, lens) : []), [facts, lens.focus, lens.span, lens.folded])
  const taken = useMemo(() => takenBy(lens.focus, folded), [lens.focus, folded])
  const start = useMemo(() => weekStart(currentLocale()), [])
  const cal = useMemo(() => calendarModel(facts, month, start, today, taken), [facts, month, start, today, taken])
  const look = useMemo(() => reading<DaySaid | undefined>(undefined), [])
  const focus = lens.focus ? focusName(lens.focus) : null
  const rest = useMemo(() => sayMonth(cal, { currency: lens.currency, focus, today }), [cal, lens.currency, focus, today])
  const stay = useStayPut(lens)
  const steady = useCallback(
    (action: LensAction) => {
      stay.hold()
      dispatch(action)
    },
    [dispatch, stay.hold],
  )
  if (!facts.covered) return null
  return (
    <div className="fz-days-wrap" ref={stay.ref}>
      <SaidLine look={look} rest={rest} className={width >= 480 ? 'fz-days-reading wide' : 'fz-days-reading'} />
      <div className="fz-days-box" ref={box}>
        {width > 0 && <Calendar key={`${lens.currency}:${month}`} cal={cal} facts={facts} lens={lens} dispatch={steady} width={width} look={look} />}
      </div>
    </div>
  )
}

function Calendar({ cal, facts, lens, dispatch, width, look }: { cal: CalendarModel; facts: Facts; lens: Lens; dispatch: Dispatch<LensAction>; width: number; look: Reading<DaySaid | undefined> }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const W = width
  const wide = W >= 480
  const cw = W / 7
  // Con celdas de 64 px o más (la Mac, el iPad), cada día lleva lo que salió debajo de su mancha; en el teléfono, solo
  // la mancha (la cifra la dice la lectura de encima).
  const figures = cw >= 64
  const sums = useMemo(() => (figures ? dayFigures(cal.days.flatMap((d) => (d.out > 0 ? [d.out] : [])), lens.currency, cw) : null), [figures, cal, lens.currency, cw])
  const ch = figures ? 56 : 46
  const H = HEAD + cal.rows * ch + 2
  const plot = { l: 0, t: HEAD, r: 0, b: 0 }
  const [enter] = useState(() => firstTime('fz-dias') && !stillNow())
  const focus = lens.focus ? focusName(lens.focus) : null
  // La fecha va arriba a la izquierda. Con cifra, la mancha (como mucho 15 px) y su cifra van juntas en el centro de
  // la celda, una encima de la otra, y ninguna llega a la fecha (figureBlot). En el teléfono, como siempre: la mancha
  // un poco abajo y a la derecha del número (como mucho 18 px).
  const blot = figures ? figureBlot(cw) : { x: cw / 2 + 4, y: ch / 2 + 5, most: Math.max(6, Math.min(18, (Math.min(cw, ch) - 18) / 2)) }
  // Dónde empieza el renglón de la cifra (16 px, para que no se corte la coma) y dónde va la pincelada de un día
  // elegido: debajo de su cifra, o al pie de la celda en el teléfono.
  const sumY = ch - 20
  const brushY = figures ? ch - 4.75 : ch - 3.25
  // El día que se lee (el puntero, el dedo o las teclas): con cifra, la luz de su mancha llega a su fecha, que se
  // escribe entonces en tinta (DayDate). Solo esa fecha se vuelve a pintar, nunca el mes.
  const [lit] = useState(() => reading<DayKey | undefined>(undefined))
  const at = (c: number, r: number): CalendarDay | undefined => cal.days[r * 7 + c - cal.lead]
  const cellOf = (s: Spot | undefined) => (s?.k === 'cell' ? at(s.c, s.r) : undefined)

  // La luz cae en el día bajo el puntero o el dedo, calculado con la rejilla; lo que no ha llegado no se enciende.
  const hits: Hits = useMemo(() => {
    const base = cellHits(7, cal.rows, { x0: 0, y0: HEAD, x1: W, y1: H - 2 }, (c, r) => {
      const d = at(c, r)
      return !d || d.state === 'future'
    })
    return { ...base, anchor: (s) => ({ ...base.anchor(s), x: base.anchor(s).box.x0 + blot.x, y: base.anchor(s).box.y0 + blot.y }) }
  }, [cal, W, H, blot.x, blot.y])

  const o = { currency: lens.currency, focus, facts, wide }
  const read = useCallback(
    (s: Exploring): Readout | undefined => {
      const d = cellOf(s.lit?.spot ?? s.picked[0])
      if (!d) return undefined
      const said = sayDay(d, o)
      return { kicker: said.kicker, value: said.value, note: said.detail, rows: [], spoken: said.spoken }
    },
    [cal, lens.currency, focus, facts, wide],
  )

  const toSpan = useCallback(
    (s: Exploring): Span | null => {
      const d = cellOf(s.picked[0])
      return d && d.state !== 'future' ? { kind: 'days', from: d.day, to: d.day } : null
    },
    [cal],
  )
  const link = useLensLink({ lensSpan: lens.span, dispatch, toSpan })
  const onChange = useCallback(
    (s: Exploring, r: Readout | undefined) => {
      link.onState(s)
      const d = r ? cellOf(s.lit?.spot ?? s.picked[0]) : undefined
      look.set(d ? sayDay(d, o) : undefined)
      lit.set(cellOf(s.lit?.spot)?.day)
    },
    [link.onState, look, lit, cal, lens.currency, focus, facts, wide],
  )

  // Lo que mira la lente en este mes: un día, o un tramo de días.
  const span = lens.span?.kind === 'days' ? lens.span : null
  const inLens = (d: CalendarDay) => !!span && d.day >= span.from && d.day <= span.to
  const single = span && span.from === span.to ? span.from : null

  const blots = useMemo(
    () =>
      cal.days.map((d, i) => {
        const r = d.state === 'uncovered' || d.state === 'future' ? 0 : blotRadius(d.out, cal.max, blot.most)
        if (!r) return null
        const k = cal.lead + i
        const cx = (k % 7) * cw + blot.x
        const cy = HEAD + Math.floor(k / 7) * ch + blot.y
        return { day: d.day, ...paintShape(blotPath(cx, cy, r), seedOf(`dia:${d.day}`), HAND.blot) }
      }),
    [cal, cw, ch, blot.x, blot.y, blot.most],
  )

  // Un tramo de días de la lente: la banda de luz detrás de las celdas, fila a fila. Un día que la luz no tiene: su
  // luz a media fuerza y su pincelada, como la deja la luz cuando algo está elegido.
  const bands: { x: number; y: number; w: number }[] = []
  if (span && span.from !== span.to) {
    for (let r = 0; r < cal.rows; r++) {
      let first = -1
      let last = -1
      for (let c = 0; c < 7; c++) {
        const d = at(c, r)
        if (d && inLens(d)) {
          if (first < 0) first = c
          last = c
        }
      }
      if (first >= 0) bands.push({ x: first * cw, y: HEAD + r * ch, w: (last - first + 1) * cw })
    }
  }
  const heldAt = single && !link.holds ? cal.days.findIndex((d) => d.day === single) : -1
  const held = heldAt >= 0 ? { x: ((cal.lead + heldAt) % 7) * cw, y: HEAD + Math.floor((cal.lead + heldAt) / 7) * ch } : null

  // Un botón por día, para VoiceOver (el puntero, el dedo y el teclado van por la capa de la luz).
  const pressed = useRef(-Infinity)
  const toggle = (d: CalendarDay) => {
    if (d.state === 'future' || performance.now() - pressed.current < 800) return
    dispatch({ type: 'span', span: { kind: 'days', from: d.day, to: d.day } })
  }

  // Mayúsculas y clic: un tramo desde el día que la lente tiene. El gesto no llega a la capa de la luz.
  const shifted = useRef<number | null>(null)
  const bind = link.bind
  const dayUnder = (e: PointerEvent) => {
    const surface = bind.ref.current?.querySelector('.ex-surface')
    if (!surface) return undefined
    const b = surface.getBoundingClientRect()
    return cellOf(hits.at(((e.clientX - b.left) * W) / (b.width || W), ((e.clientY - b.top) * H) / (b.height || H)))
  }
  const onPointerDownCapture = (e: PointerEvent) => {
    if (e.pointerType === 'mouse' && e.shiftKey && single && dayUnder(e)) {
      e.stopPropagation()
      shifted.current = e.pointerId
      // El clic que llega después es este mismo gesto: el botón del día no lo toma como suyo.
      pressed.current = performance.now()
      return
    }
    bind.onPointerDownCapture(e)
  }
  const onPointerUpCapture = (e: PointerEvent) => {
    if (shifted.current === e.pointerId) {
      e.stopPropagation()
      shifted.current = null
      const d = dayUnder(e)
      if (d && single && d.day !== single && d.state !== 'future') dispatch({ type: 'span', span: { kind: 'days', from: single, to: d.day } })
      return
    }
    bind.onPointerUpCapture(e)
  }

  const heads = useMemo(() => {
    // Una semana cualquiera que empieza en lunes (el 5 de enero de 2026) o en domingo (el 4).
    const first = cal.weekStart === 1 ? '2026-01-05' : '2026-01-04'
    return Array.from({ length: 7 }, (_, i) => dateOf(addDays(first, i)))
  }, [cal.weekStart])

  const chart = (
    <>
      <svg className="fz-days-art" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
        {blots.map((b, i) =>
          b ? (
            <g key={b.day} className="fz-blot" data-picked={single === b.day ? '' : undefined} style={enter ? ({ '--i': i } as CSSProperties) : undefined}>
              <path className="fz-blot-body" d={b.body} fill={`url(#${uid}d)`} />
              <path className="fz-blot-pool" d={b.pool} />
            </g>
          ) : null,
        )}
        {held && (
          <rect className="fz-held-brush" x={held.x + blot.x - Math.min(22, Math.max(7, cw * 0.4))} y={held.y + brushY} width={Math.min(44, Math.max(14, cw * 0.8))} height={2.5} rx={1.25} fill={`url(#${uid}p)`} />
        )}
        <defs>
          {/* Each day's blot, its own light: by day an even wash of ink (its three stops alike); by night, light that
              fades towards its edge (styles/finanzas-meses.css), never a grey stone. */}
          <radialGradient id={`${uid}d`} cx="0.5" cy="0.5" r="0.5">
            <stop offset="0" className="fz-glow-core" />
            <stop offset="0.55" className="fz-glow-mid" />
            <stop offset="1" className="fz-glow-rim" />
          </radialGradient>
          <linearGradient id={`${uid}p`} x1="0" x2="1" y1="0" y2="0">
            <stop offset="0" stopColor="var(--ink)" stopOpacity="0" />
            <stop offset="0.12" stopColor="var(--ink)" stopOpacity="1" />
            <stop offset="0.8" stopColor="var(--ink)" stopOpacity="1" />
            <stop offset="1" stopColor="var(--ink)" stopOpacity="0" />
          </linearGradient>
        </defs>
      </svg>
      {(bands.length > 0 || held) && (
        <svg className="fz-days-light" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
          <defs>
            <linearGradient id={`${uid}b`} x1="0" x2="1" y1="0" y2="0">
              <stop offset="0" stopColor="var(--wash-light)" stopOpacity="0" />
              <stop offset="0.12" stopColor="var(--wash-light)" stopOpacity="0.35" />
              <stop offset="0.8" stopColor="var(--wash-light)" stopOpacity="0.35" />
              <stop offset="1" stopColor="var(--wash-light)" stopOpacity="0" />
            </linearGradient>
            {held && (
              <radialGradient id={`${uid}g`} cx={held.x + blot.x} cy={held.y + blot.y} r={26} gradientUnits="userSpaceOnUse">
                <stop offset="0" stopColor="var(--wash-light)" stopOpacity="0.85" />
                <stop offset="0.55" stopColor="var(--wash-light)" stopOpacity="0.22" />
                <stop offset="1" stopColor="var(--wash-light)" stopOpacity="0" />
              </radialGradient>
            )}
          </defs>
          {bands.map((b, i) => (
            <rect key={i} className="fz-held-band" x={b.x} y={b.y + 2} width={b.w} height={ch - 4} fill={`url(#${uid}b)`} />
          ))}
          {held && <circle className="fz-held-beam" cx={held.x + blot.x} cy={held.y + blot.y} r={26} fill={`url(#${uid}g)`} />}
        </svg>
      )}
      <table className="fz-cal" data-sums={sums ? '' : undefined} style={{ width: W, '--fz-cell': `${ch}px`, '--fz-cell-w': `${cw}px`, '--fz-blot-x': `${blot.x}px`, '--fz-sum-y': `${sumY}px`, '--fz-sum-size': sums ? `${sums.size}px` : undefined } as CSSProperties}>
        <caption className="sr">{t('dinero.losDias', { month: monthName(cal.month, facts.today) })}</caption>
        <thead>
          <tr style={{ height: HEAD }}>
            {heads.map((d, i) => (
              <th key={i} scope="col" abbr={weekday(d)}>
                {weekdayNarrow(d)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: cal.rows }, (_, r) => (
            <tr key={r} style={{ height: ch }}>
              {Array.from({ length: 7 }, (_, c) => {
                const d = at(c, r)
                if (!d) return <td key={c} />
                return (
                  <td key={c}>
                    <button
                      type="button"
                      tabIndex={-1}
                      className="fz-day"
                      data-state={d.state}
                      aria-pressed={inLens(d)}
                      aria-disabled={d.state === 'future' ? true : undefined}
                      aria-label={sayDay(d, o).spoken}
                      onPointerDown={() => (pressed.current = performance.now())}
                      onClick={() => toggle(d)}
                    >
                      {sums ? <DayDate day={d.day} n={d.n} lit={lit} /> : <span className="fz-day-n">{d.n}</span>}
                      {sums && d.out > 0 && <span className="fz-day-sum">{dayFigure(d.out, lens.currency, sums.display)}</span>}
                    </button>
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </>
  )

  return (
    <figure
      className="fz-days"
      data-enter={enter ? '' : undefined}
      data-held={link.holds ? '' : undefined}
      style={{ height: H }}
      {...bind}
      onPointerDownCapture={onPointerDownCapture}
      onPointerUpCapture={onPointerUpCapture}
    >
      <Explore key={link.gen} hits={hits} size={{ W, H }} plot={plot} read={read} kind="free" where="page" ficha="none" maxPicked={1} onChange={onChange} label={t('dinero.losDias', { month: monthName(cal.month, facts.today) })}>
        {chart}
      </Explore>
    </figure>
  )
}
