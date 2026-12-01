import { useCallback, useEffect, useMemo, useState } from 'react'
import type { BankAccount, BankTransaction } from '../../../shared/banking.ts'
import type { DayKey } from '../../../shared/finance-sums.ts'
import type { SpendHistory } from '../../../shared/spend-history.ts'
import { api, useStore } from '../api/store.ts'
import { Mark } from '../art/Marks.tsx'
import { ring } from '../art/marks-data.ts'
import { bandHits, type Anchor, type Hits } from '../components/explore/hits.ts'
import type { Exploring, Readout } from '../components/explore/state.ts'
import { Explore } from '../explore/Explore.tsx'
import { reading, type Reading } from '../explore/reading.ts'
import { useWidth } from '../explore/useWidth.ts'
import { currentLocale, day as dayLong, list, money as cost, weekday } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import { aiBrands, aiDrawing, aiModel, bankAiCharges, countsOf, isHistory, notKnown, paidOf, sumCounts, type AiCounts, type AiModel, type Frame } from './charts-ai.ts'
import { dayName, monthName } from './lens-words.ts'
import { providerMark } from './marks.ts'
import { money } from './money.ts'
import { SaidLine, type Said } from './Months.tsx'
import '../styles/finanzas-tiempo.css'
import '../styles/finanzas-ias.css'

/*
 * «Tus IAs» (diseño de Finanzas §5.1): lo que cuestan los modelos con los que piensa Faro, al final de Finanzas y antes
 * de Cuentas. Arriba, el mes en tinta: una barra fina por día con lo gastado, la raya discontinua del tope diario si lo
 * hay, y un aro abierto sobre un día con llamadas de precio desconocido o sin coste aún (nunca un cero pintado). Debajo, una línea por
 * proveedor, como «En qué se fue»: tocar una deja su parte de cada día en tinta y el resto en arena. Lo de su plan y lo
 * de su Mac dicen «en tu plan» y «en tu Mac», no «0 $»; lo que aún no tiene coste, «coste por saber». Al lado, nunca
 * sumado, lo que el banco cobró a proveedores de IA en el mes, en su moneda. Los dólares se escriben como en el resto
 * de Finanzas («US$» en español de España), con las cifras pequeñas del registro («0,003 US$»).
 *
 * Solo lee (`GET /api/budget/history`): mirar no mueve dinero ni pide nada. Nada se guarda en el dispositivo.
 */

const PLOT = { l: 0, t: 14, r: 0, b: 18 }
const MARKED = [1, 8, 15, 22, 29]

/** Un ángulo de tinta hacia arriba con su punta en (x, y): el tope que queda por encima de lo que se ve. */
const peakAt = (x: number, y: number) => ['M', x - 3, ' ', y + 3, 'L', x, ' ', y, 'L', x + 3, ' ', y + 3].join('')

const capital = (s: string) => (s ? s.charAt(0).toLocaleUpperCase(currentLocale()) + s.slice(1) : s)

/** Dólares del registro, escritos como Finanzas escribe los dólares del banco («12,22 US$» · «$12.22»). */
const usd = (amount: number) => cost(amount, 'symbol')

/** Lo que no es una cifra: llamadas sin precio, lo que hizo por su cuenta, su plan, su Mac. */
function extras(c: AiCounts): string[] {
  const out: string[] = []
  if (c.unknown > 0) out.push(t('dinero.sinPrecio', { n: c.unknown }))
  // Lo apartado también cubre las de precio desconocido: si ya se dicen, no se dice dos veces.
  else if (notKnown(c)) out.push(t('dinero.porSaber'))
  if (c.alone > 0) out.push(t('dinero.porSuCuenta', { amount: usd(c.alone) }))
  if (c.calls > 0 && c.spent === 0 && !notKnown(c)) {
    if (c.plan > 0) out.push(t('dinero.enTuPlan'))
    if (c.local > 0) out.push(t('dinero.enTuMac'))
  }
  return out
}

/** Lo que dicen unas cuentas: la cifra (si hay dinero que decir) y lo demás. Nunca «0 $» por algo que no se sabe. */
function say(kicker: string, c: AiCounts, spokenHead: string): Said {
  const more = extras(c)
  const value = paidOf(c) ? usd(c.spent) : ''
  const detail = c.calls === 0 ? t('dinero.diaSinGasto') : more.join(' · ')
  const words = [value, detail].filter(Boolean).join(' · ')
  return { kicker, value, detail: detail || undefined, spoken: `${spokenHead}: ${words}` }
}

export function Ais({ transactions, accounts, today }: { transactions: BankTransaction[]; accounts: BankAccount[]; today: DayKey }) {
  const online = useStore((s) => s.conn === 'online')
  const providers = useStore((s) => s.providers)
  const [history, setHistory] = useState<SpendHistory>()
  useEffect(() => {
    if (!online) return
    let alive = true
    api()
      .get<SpendHistory>('/api/budget/history')
      .then((h) => {
        if (alive && isHistory(h)) setHistory(h)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [online, today])
  const known = useMemo(() => (Array.isArray(providers) ? providers : []), [providers])
  const bank = useMemo(() => bankAiCharges(transactions, accounts, today, aiBrands(known)), [transactions, accounts, today, known])
  const names = useMemo(() => Object.fromEntries(known.map((p) => [p.id, p.label])), [known])
  if (!history) return null
  return <AisView history={history} bank={bank} names={names} today={today} />
}

export function AisView({ history, bank, names, today, width: given }: { history: SpendHistory; bank: { currency: string; amount: number; providers: string[] }[]; names: Record<string, string>; today: DayKey; width?: number }) {
  const model = useMemo(() => aiModel(history, today), [history, today])
  const [focus, setFocus] = useState<string | null>(null)
  const [box, measured] = useWidth()
  const width = given ?? measured
  const look = useMemo(() => reading<Said | undefined>(undefined), [])
  const name = (id: string) => names[id] ?? id
  const when = t('dinero.mesHastaHoy', { month: monthName(model.month, today) })
  const head = focus ? `${name(focus)} · ${when}` : when
  const rest = useMemo(() => {
    const line = focus ? model.lines.find((l) => l.provider === focus) : undefined
    return say(head, line ?? model.total, capital(head))
  }, [model, focus, head])
  if (!model.lines.length && !bank.length) return null
  return (
    <section className="fz-section fz-ais" aria-labelledby="fz-ais">
      <div className="fz-section-head">
        <h2 id="fz-ais" className="bt-label">
          {t('dinero.ias')}
        </h2>
      </div>
      {model.lines.length > 0 && (
        <>
          <SaidLine look={look} rest={rest} />
          <div ref={box}>{width > 0 && <Chart model={model} focus={focus} width={width} look={look} name={name} />}</div>
          <ul className="fz-lines fz-ai-lines" data-focus={focus ? '' : undefined}>
            {model.lines.map((l) => {
              const more = extras(l)
              const paid = paidOf(l)
              return (
                <li key={l.provider}>
                  <button type="button" className="fz-line" aria-pressed={focus === l.provider} onClick={() => setFocus((f) => (f === l.provider ? null : l.provider))}>
                    <Mark mark={providerMark(l.provider, name(l.provider))} />
                    <span className="fz-line-name">{name(l.provider)}</span>
                    <span className="fz-num">
                      {paid ? usd(l.spent) : more[0]}
                      {paid && more.length > 0 && <small><span className="fz-ai-sep"> · </span>{more.join(' · ')}</small>}
                      {!paid && more.length > 1 && <small><span className="fz-ai-sep"> · </span>{more.slice(1).join(' · ')}</small>}
                    </span>
                    {l.bar > 0 && (
                      <span className="fz-bar" aria-hidden="true">
                        <i style={{ width: `${Math.max(1.5, l.bar * 100)}%` }} />
                      </span>
                    )}
                  </button>
                </li>
              )
            })}
          </ul>
        </>
      )}
      {bank.map((b) => (
        <p key={b.currency} className="fz-faint fz-ai-bank">
          {t('dinero.elBanco', { amount: money(b.amount, b.currency), who: list(b.providers.map(name)) })}
        </p>
      ))}
    </section>
  )
}

function Chart({ model, focus, width, look, name }: { model: AiModel; focus: string | null; width: number; look: Reading<Said | undefined>; name: (id: string) => string }) {
  const W = width
  const H = PLOT.t + (W >= 480 ? 88 : 72) + PLOT.b
  const frame: Frame = useMemo(() => ({ W, H, plot: PLOT }), [W, H])
  const drawing = useMemo(() => aiDrawing(model, frame, focus), [model, frame, focus])
  const { step, base, bars, cap } = drawing

  const hits: Hits = useMemo(() => {
    const anchor = (i: number): Anchor => ({ x: bars[i]!.cx, y: base, box: { x0: bars[i]!.cx - step / 2, y0: PLOT.t, x1: bars[i]!.cx + step / 2, y1: base } })
    return bandHits(model.days.length, PLOT.l, step, anchor, { skip: (i) => model.days[i]!.future })
  }, [model, bars, base, step])

  const sayDays = useCallback(
    (a: number, b: number): Said | undefined => {
      const from = model.days[a]
      const to = model.days[Math.min(b, model.days.length - 1)]
      if (!from || !to || from.future) return undefined
      const kept = model.days.slice(a, b + 1).filter((d) => !d.future)
      const sum = sumCounts(kept.map((d) => countsOf(d, focus)))
      const date = (d: { day: string }) => new Date(`${d.day}T12:00:00`)
      const when = a === b ? `${weekday(date(from))} ${from.n}` : t('explorar.tramo', { from: dayName(from.day), to: dayName(kept.at(-1)!.day) })
      const kicker = focus ? `${name(focus)} · ${when}` : when
      return say(kicker, sum, a === b ? capital(dayLong(date(from))) : capital(kicker))
    },
    [model, focus, name],
  )
  const read = useCallback(
    (s: Exploring): Readout | undefined => {
      const spot = s.lit?.spot ?? s.picked[0]
      const said = s.range ? sayDays(s.range.from, s.range.to) : spot?.k === 'cat' ? sayDays(spot.i, spot.i) : undefined
      return said && { kicker: said.kicker, value: said.value, note: said.detail, rows: [], spoken: said.spoken }
    },
    [sayDays],
  )
  const onChange = useCallback(
    (_s: Exploring, r: Readout | undefined) => look.set(r ? { kicker: r.kicker, value: r.value, detail: r.note, spoken: r.spoken } : undefined),
    [look],
  )

  return (
    <figure className="fz-ai-days" data-focus={focus ? '' : undefined} style={{ height: H }}>
      <Explore key={focus ?? ''} hits={hits} size={{ W, H }} plot={PLOT} read={read} kind="categorical" where="page" ficha="none" maxPicked={1} onChange={onChange} label={t('dinero.ias')}>
        <svg className="fz-ai-art" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
          <line className="fz-base" x1={PLOT.l} x2={W - PLOT.r} y1={base} y2={base} />
          {bars.map((b, i) => (
            <g key={i} className="fz-ai-bar">
              {b.sand && <path className="fz-ai-sand" d={b.sand} />}
              {b.ink && <path className="fz-ai-ink" d={b.ink} />}
              {b.ring && <path className="fz-ai-ring" d={ring(b.ring.x, b.ring.y, 2)} />}
            </g>
          ))}
          <g className="fz-x">
            {MARKED.filter((n) => n <= model.days.length).map((n) => (
              <text key={n} className="fz-t" x={bars[n - 1]!.cx} y={H - 4} textAnchor={n === 1 ? 'start' : 'middle'} dx={n === 1 ? -bars[0]!.cx + 1 : 0}>
                {n}
              </text>
            ))}
          </g>
        </svg>
      </Explore>
      {/* El tope, sobre la luz: el velo de lo que no se mira nunca cae sobre su raya ni su cifra. */}
      {cap && (
        <svg className="fz-ai-over" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true" focusable="false">
          <g className="fz-ai-cap">
            <line x1={PLOT.l} x2={W - PLOT.r} y1={cap.y} y2={cap.y} />
            {cap.pinned && <path className="fz-mangle" d={peakAt(W - PLOT.r - 6, cap.y - 4)} />}
            <text className="fz-t" x={W - PLOT.r} y={cap.y - 4} textAnchor="end" dx={cap.pinned ? -12 : 0}>
              {t('ajustes.topeParteDia', { money: usd(model.cap!) })}
            </text>
          </g>
        </svg>
      )}
    </figure>
  )
}
