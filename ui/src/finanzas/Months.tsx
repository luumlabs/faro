import { useCallback, useId, useMemo, useRef, useState, type CSSProperties, type Dispatch } from 'react'
import type { BankCategory } from '../../../shared/banking.ts'
import type { DayKey } from '../../../shared/finance-sums.ts'
import { Mark } from '../art/Marks.tsx'
import { seedOf } from '../art/marks-data.ts'
import { HAND, paintShape } from '../art/paint-data.ts'
import { bandHits, type Anchor, type Hits } from '../components/explore/hits.ts'
import { firstTime, stillNow } from '../components/explore/motion.ts'
import type { Exploring, Readout } from '../components/explore/state.ts'
import { Explore } from '../explore/Explore.tsx'
import { reading, type Reading } from '../explore/reading.ts'
import { useWidth } from '../explore/useWidth.ts'
import { compactNum, currentLocale, monthShort } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import { meanBefore, monthsDrawing, monthsModel, monthsSum, takenBy, takenOf, type Frame, type MonthColumn, type MonthsModel } from './charts-days.ts'
import { tallyOf, type Facts } from './facts.ts'
import { insideOther, spanDays, unkept, type Lens, type LensAction, type Span } from './lens.ts'
import { useLensLink } from './lens-link.ts'
import { focusName, monthName, spanName, thisMonth } from './lens-words.ts'
import { categoryMark } from './marks.ts'
import { splitCents } from './model.ts'
import { money, roundMoney } from './money.ts'
import '../styles/finanzas-tiempo.css'
import '../styles/finanzas-meses.css'

/*
 * Los meses (diseño de Finanzas §2.4; crítica §4.3): una columna por mes, como mucho siete, encima de «En qué se fue».
 * En reposo cada columna es una aguada de tinta pintada a mano con un filo exacto a la altura de lo que salió, y «Sin
 * ordenar» encima en aguada de mar; una raya a la altura de lo que entró (la pleamar): si la columna queda por debajo,
 * ese mes ahorró. Con una categoría elegida en las líneas, su parte baja a la base de cada columna en tinta maciza y
 * lo demás se retira a la arena: la misma categoría, mes a mes, sobre una base común.
 *
 * Tocar un mes lo pone en la lente (tocarlo otra vez lo suelta); arrastrar sobre varios, o dos dedos, o Mayús y
 * flechas, un tramo de meses. Encima, la lectura: lo que mira la lente, o el mes que ella lee. Cada mes es además un
 * botón con su lectura entera como nombre, para VoiceOver.
 */

/** La lectura de encima: la etiqueta, la cifra (vacía si no hay) y su detalle; en un día de la Mac, sus mayores. */
export interface Said {
  kicker: string
  value: string
  detail?: string
  parts?: { id: BankCategory | 'loose'; amount: string }[]
  spoken: string
}

/** Arriba, sitio para las cifras y el ángulo de la pleamar; abajo, para el nombre del mes y su pincelada. */
const PLOT = { l: 0, t: 18, r: 0, b: 30 }

/** «Noviembre» como empieza una frase. */
const capital = (s: string) => (s ? s.charAt(0).toLocaleUpperCase(currentLocale()) + s.slice(1) : s)

/** Cómo se llama un mes en su columna: «noviembre, hasta hoy», «junio, desde el 18», «octubre». */
function monthWords(c: Pick<MonthColumn, 'month' | 'partial' | 'from'>, today: DayKey): string {
  const name = monthName(c.month, today)
  if (c.partial === 'start') return t('dinero.mesDesde', { month: name, day: Number(c.from.slice(8, 10)) })
  if (c.partial === 'today') return t('dinero.mesHastaHoy', { month: name })
  return name
}

/** Lo que dice la lectura de una columna, o de un tramo de columnas. */
function sayColumns(m: MonthsModel, a: number, b: number, o: { currency: string; today: DayKey; focus: string | null }): Said {
  const one = a === b
  const first = m.columns[a]!
  const last = m.columns[b]!
  const when = one ? monthWords(first, o.today) : spanName({ kind: 'month', from: first.month, to: last.month }, o.today)
  const kicker = o.focus ? `${o.focus} · ${when}` : when
  const sum = one ? { out: first.out, in: first.in, chosen: first.chosen } : monthsSum(m, a, b)
  if (o.focus) {
    const value = money(sum.chosen, o.currency)
    const mean = one ? meanBefore(m, a) : null
    const detail = mean !== null ? t('dinero.mediaAntes', { amount: roundMoney(mean, o.currency) }) : undefined
    return { kicker, value, detail, spoken: `${capital(kicker)}: ${value}.${detail ? ` ${detail}` : ''}` }
  }
  const value = money(sum.out, o.currency)
  const came = sum.in > 0 ? t('dinero.entraron', { amount: roundMoney(sum.in, o.currency) }) : undefined
  return { kicker, value, detail: came, spoken: `${capital(when)}: ${t('dinero.salieron', { amount: value })}${came ? `, ${came}` : ''}` }
}

/**
 * El tiempo de la lente en las palabras de la lectura en reposo: «noviembre, hasta hoy», «junio – agosto», «3 nov».
 * Lo dice el total de «En qué se fue» mientras la luz lee otro tiempo encima (Spending.tsx).
 */
export function lensWhen(facts: Facts, lens: Pick<Lens, 'span'>, today: DayKey): string {
  const span = lens.span ?? thisMonth(today)
  if (span.kind === 'month' && span.from === span.to) {
    const month = facts.months.find((m) => m.month === span.from)
    if (month) return monthWords(month, today)
  }
  return spanName(span, today)
}

/** La lectura en reposo: lo que mira la lente (sin tiempo elegido, este mes). */
function sayLens(m: MonthsModel, facts: Facts, lens: Lens, folded: readonly BankCategory[], today: DayKey): Said | null {
  const focus = lens.focus ? focusName(lens.focus) : null
  const o = { currency: lens.currency, today, focus }
  const at = (month: string) => m.columns.findIndex((c) => c.month === month)
  const span = lens.span
  if (!span) return m.columns.length ? sayColumns(m, m.columns.length - 1, m.columns.length - 1, o) : null
  if (span.kind === 'month') {
    const a = at(span.from)
    const b = at(span.to)
    if (a >= 0 && b >= 0) return sayColumns(m, a, b, o)
  }
  // Un día o un tramo de días (de la marea, del pulso, del calendario), o meses que ya no se dibujan: sus cuentas.
  const { from, to } = spanDays(span, today)
  const tally = tallyOf(facts, from, to)
  const when = spanName(span, today)
  const kicker = focus ? `${focus} · ${when}` : when
  // Entero antes de lo guardado: no se sabe, y se dice; nunca «0,00 €».
  if (unkept(facts, span)) {
    const detail = t(from === to ? 'dinero.diaSinDatos' : 'dinero.sinDatosTramo')
    return { kicker, value: '', detail, spoken: `${capital(kicker)}: ${detail}` }
  }
  const taken = takenBy(lens.focus, folded)
  const value = money(taken ? takenOf(tally, taken) : tally.out, lens.currency)
  const detail = !taken && tally.in > 0 ? t('dinero.entraron', { amount: roundMoney(tally.in, lens.currency) }) : undefined
  return { kicker, value, detail, spoken: `${capital(kicker)}: ${value}.${detail ? ` ${detail}` : ''}` }
}

/**
 * La lectura de encima (la de los meses y la de los días): la de lo que ella lee, o la de la lente. Una etiqueta en
 * mayúsculas, la cifra en serif con sus céntimos más pequeños y, al lado, su detalle; en la Mac, debajo, las mayores
 * de un día. Para el lector de pantalla ya hablan el botón, la gráfica y la región viva: esto es para los ojos.
 */
export function SaidLine({ look, rest, className }: { look: Reading<Said | undefined>; rest: Said | null; className?: string }) {
  const shown = look.use() ?? rest
  if (!shown) return null
  const { whole, cents, tail } = splitCents(shown.value)
  return (
    <div className={className ? `fz-reading ${className}` : 'fz-reading'} aria-hidden="true">
      <span className="fz-reading-label">{shown.kicker}</span>
      <span className="fz-reading-line">
        {shown.value && (
          <span className="fz-reading-num">
            {whole}
            {cents && <small>{cents}</small>}
            {tail}
          </span>
        )}
        {shown.detail && <span className={shown.value ? 'fz-reading-more' : 'fz-reading-more alone'}>{shown.detail}</span>}
      </span>
      {shown.parts && shown.parts.length > 0 && (
        <span className="fz-reading-parts">
          {shown.parts.map((p) => (
            <span key={p.id} className="fz-reading-part">
              <Mark mark={categoryMark(p.id)} />
              <span>{p.id === 'loose' ? t('dinero.loose') : t(`dinero.cat_${p.id}`)}</span>
              <span className="fz-num">{p.amount}</span>
            </span>
          ))}
        </span>
      )}
    </div>
  )
}

/**
 * `width`: el ancho que tiene, si quien lo pinta ya lo sabe (una prueba); si no, lo mide su caja. `look`: lo que ella
 * lee con la luz, si quien lo pinta también lo enseña (el total de debajo dice entonces de qué tiempo es).
 */
export function Months({ facts, lens, dispatch, today, width: given, look: shared }: { facts: Facts; lens: Lens; dispatch: Dispatch<LensAction>; today: DayKey; width?: number; look?: Reading<Said | undefined> }) {
  const [box, measured] = useWidth()
  const width = given ?? measured
  // «Otros» lleva lo que tenía su línea cuando ella la tocó: todos los meses hablan de las mismas categorías.
  const folded = useMemo(() => (lens.focus === 'other' ? insideOther(facts, lens) : []), [facts, lens.focus, lens.span, lens.folded])
  const model = useMemo(() => monthsModel(facts, lens.focus, folded), [facts, lens.focus, folded])
  const own = useMemo(() => reading<Said | undefined>(undefined), [])
  const look = shared ?? own
  const rest = useMemo(() => sayLens(model, facts, lens, folded, today), [model, facts, lens, folded, today])
  if (!model.columns.length) return null
  return (
    <div className="fz-months-wrap">
      <SaidLine look={look} rest={rest} />
      {/* Su propia caja: en las pantallas más estrechas gana el margen, como el calendario. */}
      <div className="fz-months-box" ref={box}>
        {width > 0 && <Chart model={model} lens={lens} dispatch={dispatch} today={today} width={width} look={look} />}
      </div>
    </div>
  )
}

function Chart({ model, lens, dispatch, today, width, look }: { model: MonthsModel; lens: Lens; dispatch: Dispatch<LensAction>; today: DayKey; width: number; look: Reading<Said | undefined> }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const W = width
  const H = PLOT.t + (W >= 480 ? 120 : 96) + PLOT.b
  const frame: Frame = useMemo(() => ({ W, H, plot: PLOT }), [W, H])
  const drawing = useMemo(() => monthsDrawing(model, frame), [model, frame])
  const { step, base, shapes } = drawing
  const [enter] = useState(() => firstTime('fz-meses') && !stillNow())
  const columns = model.columns
  const focus = lens.focus ? focusName(lens.focus) : null
  const o = { currency: lens.currency, today, focus }

  // La luz cae en la banda entera de un mes: no hace falta acertar en la columna.
  const hits: Hits = useMemo(() => {
    const anchor = (i: number): Anchor => {
      const s = shapes[i] ?? shapes[0]!
      return { x: s.cx, y: s.yOut, box: { x0: s.cx - step / 2, y0: PLOT.t, x1: s.cx + step / 2, y1: base } }
    }
    return bandHits(columns.length, PLOT.l, step, anchor)
  }, [shapes, step, base, columns.length])

  const read = useCallback(
    (s: Exploring): Readout | undefined => {
      const said = s.range ? sayColumns(model, s.range.from, s.range.to, o) : (() => {
        const spot = s.lit?.spot ?? s.picked[0]
        return spot?.k === 'cat' && columns[spot.i] ? sayColumns(model, spot.i, spot.i, o) : undefined
      })()
      return said && { kicker: said.kicker, value: said.value, note: said.detail, rows: [], spoken: said.spoken }
    },
    [model, lens.currency, today, focus],
  )

  const toSpan = useCallback(
    (s: Exploring): Span | null => {
      if (s.range) return { kind: 'month', from: columns[s.range.from]!.month, to: columns[Math.min(s.range.to, columns.length - 1)]!.month }
      const p = s.picked[0]
      return p?.k === 'cat' && columns[p.i] ? { kind: 'month', from: columns[p.i]!.month, to: columns[p.i]!.month } : null
    },
    [columns],
  )
  const link = useLensLink({ lensSpan: lens.span, dispatch, toSpan })
  const onChange = useCallback(
    (s: Exploring, r: Readout | undefined) => {
      link.onState(s)
      look.set(r ? { kicker: r.kicker, value: r.value, detail: r.note, spoken: r.spoken } : undefined)
    },
    [link.onState, look],
  )

  // Los meses de la lente (uno, o un tramo); sin tiempo elegido, este mes se dice en tinta, sin pincelada.
  const span = lens.span?.kind === 'month' ? lens.span : null
  const inLens = (i: number) => !!span && columns[i]!.month >= span.from && columns[i]!.month <= span.to
  const anyIn = columns.some((_, i) => inLens(i))
  const now = !lens.span ? columns.length - 1 : -1
  // Lo que la lente mira y la luz no tiene: un tramo, con su banda de luz; un mes o un tramo retiran a los demás.
  const held = anyIn && !link.holds
  const inside = columns.map((_, i) => inLens(i))
  const a = inside.indexOf(true)
  const b = inside.lastIndexOf(true)
  const band = held && span && span.from !== span.to && a >= 0 ? { x0: PLOT.l + a * step, x1: PLOT.l + (b + 1) * step } : null

  // Dos años en los meses: enero lleva el suyo.
  const twoYears = columns[0]!.month.slice(0, 4) !== columns[columns.length - 1]!.month.slice(0, 4)
  const label = (month: string) => {
    const short = monthShort(new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 15, 12))
    return twoYears && month.endsWith('-01') ? `${short} ’${month.slice(2, 4)}` : short
  }

  // La aguada de cada columna y la de su «Sin ordenar», pintadas a mano (una vez por datos y ancho).
  const painted = useMemo(
    () =>
      shapes.map((s, i) => ({
        wash: s.wash ? paintShape(s.wash, seedOf(`mes:${columns[i]!.month}`), HAND.chart) : null,
        sea: s.sea ? paintShape(s.sea, seedOf(`mes:${columns[i]!.month}:suelto`), HAND.chart) : null,
      })),
    [shapes, columns],
  )

  // Un botón por mes, para VoiceOver (el ratón, el dedo y el teclado van por la capa de la luz): si nadie apretó un
  // puntero sobre él, lo pulsó el lector, y el mes pasa a la lente aquí mismo.
  const pressed = useRef(-Infinity)
  const toggle = (i: number) => {
    if (performance.now() - pressed.current < 800) return
    dispatch({ type: 'span', span: { kind: 'month', from: columns[i]!.month, to: columns[i]!.month } })
  }

  const chart = (
    <>
      <svg className="fz-months-art" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
        <defs>
          {/* La pincelada de la pleamar: empieza y acaba en nada, como las de lo elegido (0, .12, .80, 1). */}
          <linearGradient id={`${uid}t`} x1="0" x2="1" y1="0" y2="0">
            <stop offset="0" stopColor="var(--ink-soft)" stopOpacity="0.35" />
            <stop offset="0.12" stopColor="var(--ink-soft)" stopOpacity="1" />
            <stop offset="0.8" stopColor="var(--ink-soft)" stopOpacity="1" />
            <stop offset="1" stopColor="var(--ink-soft)" stopOpacity="0.35" />
          </linearGradient>
          {/* The water of each column: by day an even wash (its two stops alike); by night, light at the top of what
              went out that fades towards the foot (styles/finanzas-meses.css), never a grey slab. */}
          <linearGradient id={`${uid}w`} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" className="fz-wash-top" />
            <stop offset="1" className="fz-wash-foot" />
          </linearGradient>
          <linearGradient id={`${uid}s`} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" className="fz-sea-top" />
            <stop offset="1" className="fz-sea-foot" />
          </linearGradient>
        </defs>
        <line className="fz-base" x1={PLOT.l} x2={W - PLOT.r} y1={base} y2={base} />
        {shapes.map((s, i) => {
          const c = columns[i]!
          const p = painted[i]!
          return (
            <g key={c.month} className="fz-mcol" data-start={c.partial === 'start' ? '' : undefined} data-off={held && !inside[i] ? '' : undefined} style={enter ? ({ '--i': i } as CSSProperties) : undefined}>
              {p.wash && (
                <g className="fz-mwash">
                  <path className="fz-mwash-body" d={p.wash.body} fill={`url(#${uid}w)`} />
                  <path className="fz-mwash-pool" d={p.wash.pool} />
                </g>
              )}
              {p.sea && (
                <g className="fz-msea">
                  <path className="fz-msea-body" d={p.sea.body} fill={`url(#${uid}s)`} />
                  <path className="fz-msea-pool" d={p.sea.pool} />
                </g>
              )}
              {s.ink && <path key={`${lens.focus}`} className="fz-mink" d={s.ink} style={{ '--rise': `${-s.rise}px` } as CSSProperties} />}
              {s.edge && <path className="fz-medge" d={s.edge} />}
              {s.tide && <rect className="fz-mtide" x={s.tide.x} y={s.tide.y - 0.75} width={s.tide.w} height={1.5} rx={0.75} fill={`url(#${uid}t)`} />}
              {s.angle && <path className="fz-mangle" d={s.angle} />}
            </g>
          )
        })}
      </svg>
      {/* Un tramo que la lente mira y la luz no tiene: su banda de luz, en su propia capa (la mezcla va en el <svg>). */}
      {band && (
        <svg className="fz-months-light" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
          <defs>
            <linearGradient id={`${uid}b`} x1="0" x2="1" y1="0" y2="0">
              <stop offset="0" stopColor="var(--wash-light)" stopOpacity="0" />
              <stop offset="0.12" stopColor="var(--wash-light)" stopOpacity="0.35" />
              <stop offset="0.8" stopColor="var(--wash-light)" stopOpacity="0.35" />
              <stop offset="1" stopColor="var(--wash-light)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <rect className="fz-held-band" x={band.x0} y={PLOT.t} width={band.x1 - band.x0} height={base - PLOT.t} fill={`url(#${uid}b)`} />
        </svg>
      )}
      <div className="fz-mons" style={{ '--fz-base': `${base}px` } as CSSProperties}>
        {columns.map((c, i) => (
          <button
            key={c.month}
            type="button"
            tabIndex={-1}
            className="fz-mon"
            aria-pressed={inLens(i)}
            aria-label={sayColumns(model, i, i, o).spoken}
            data-now={i === now ? '' : undefined}
            style={{ left: PLOT.l + i * step, width: step, height: H }}
            onPointerDown={() => (pressed.current = performance.now())}
            onClick={() => toggle(i)}
          >
            <span className="fz-mon-word">{label(c.month)}</span>
          </button>
        ))}
      </div>
    </>
  )

  return (
    <figure className="fz-months" data-enter={enter ? '' : undefined} data-held={link.holds ? '' : undefined} data-focus={model.focused ? '' : undefined} style={{ height: H }} {...link.bind}>
      <figcaption className="sr">{t('dinero.pleamar')}</figcaption>
      <Explore key={`${lens.currency}:${link.gen}`} hits={hits} size={{ W, H }} plot={PLOT} read={read} kind="categorical" where="page" ficha="none" maxPicked={1} onChange={onChange} label={t('dinero.meses')}>
        {chart}
      </Explore>
      {/* Las cifras de encima, sobre la luz: el velo de lo que no se mira nunca cae sobre una cifra. */}
      <svg className="fz-months-figs" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
        {shapes.map((s, i) =>
          columns[i]!.out > 0 ? (
            <text key={columns[i]!.month} className="fz-t" x={s.cx} y={s.figY} textAnchor="middle" data-start={columns[i]!.partial === 'start' ? '' : undefined} data-off={held && !inside[i] ? '' : undefined}>
              {compactNum(Math.round(columns[i]!.out))}
            </text>
          ) : null,
        )}
      </svg>
    </figure>
  )
}
