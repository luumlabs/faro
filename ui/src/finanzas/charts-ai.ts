/*
 * Finanzas, «Tus IAs» (diseño de Finanzas §5.1): lo que costaron este mes los modelos con los que piensa Faro, día a
 * día y por proveedor, del registro de gasto (`GET /api/budget/history`), y aparte, nunca sumado, lo que el banco
 * cobró a proveedores de IA. Puro: números y trazados, sin DOM, sin React y sin palabras.
 *
 * Nada se inventa: una llamada de precio desconocido cuenta como llamada, nunca como 0 (`unknown`); una que aún
 * va, o que se cortó después de enviarse, tiene dinero apartado y ningún coste todavía (`held`), y tampoco es un 0; lo
 * de su plan y lo de su Mac no son dinero («en tu plan», «en tu Mac»), y lo que el banco cobró va en su moneda, nunca
 * con los dólares del registro. Lo que se suma, se suma exacto.
 */
import type { BankAccount, BankTransaction } from '../../../shared/banking.ts'
import { classifier, daysIn, Exact, firstDay, monthOf, transactionDay, type DayKey, type MonthKey } from '../../../shared/finance-sums.ts'
import type { SpendCell, SpendCounts, SpendHistory } from '../../../shared/spend-history.ts'
import { barPath } from '../components/chat/visual/geometry.ts'
import { movementMark, providerMark, type BrandId } from './marks.ts'
import { rowsInCurrency } from './model.ts'

/** Lo que cuentan un día, un proveedor o el mes: gastado (US$), llamadas y cuántas sin precio, de su plan, de su Mac, y lo que Faro hizo por su cuenta. */
export interface AiCounts {
  spent: number
  /** Lo apartado para llamadas sin coste aún (en curso, cortadas, o sin precio), en US$: no es lo gastado. */
  held: number
  calls: number
  unknown: number
  plan: number
  local: number
  alone: number
}

export interface AiDay extends AiCounts {
  day: DayKey
  n: number
  /** Lo gastado de cada proveedor ese día, en el orden de las líneas. */
  parts: { provider: string; spent: number }[]
  /** Por proveedor, lo de ese día (para leerlo con un proveedor elegido). */
  by: Record<string, AiCounts>
  future: boolean
}

export interface AiLine extends AiCounts {
  provider: string
  /** El largo de su raya (0–1): la que más gastó mide 1. Sin dinero (su plan, su Mac, sin precio): 0. */
  bar: number
}

export interface AiModel {
  month: MonthKey
  days: AiDay[]
  /** Los proveedores del mes, el que más gastó primero (y, a igualdad, el que más llamadas tuvo). */
  lines: AiLine[]
  total: AiCounts
  /** El techo de y (US$): el mayor día × 1,12. */
  top: number
  /** El tope diario, si hay (US$). */
  cap: number | null
}

const zero = (): AiCounts => ({ spent: 0, held: 0, calls: 0, unknown: 0, plan: 0, local: 0, alone: 0 })

/** Suma exacta de dinero y entera de llamadas. */
class Counts {
  private spent = new Exact()
  private held = new Exact()
  private alone = new Exact()
  private n = { calls: 0, unknown: 0, plan: 0, local: 0 }
  add(c: Pick<SpendCounts, 'spentUsd' | 'heldUsd' | 'calls' | 'unknownCalls' | 'planCalls' | 'localCalls'> & { aloneUsd?: number }) {
    this.spent.add(num(c.spentUsd))
    this.held.add(num(c.heldUsd))
    this.alone.add(num(c.aloneUsd))
    this.n.calls += int(c.calls)
    this.n.unknown += int(c.unknownCalls)
    this.n.plan += int(c.planCalls)
    this.n.local += int(c.localCalls)
    return this
  }
  get value(): AiCounts {
    return { spent: this.spent.value, held: this.held.value, alone: this.alone.value, ...this.n }
  }
}
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
const int = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0)

/** Una respuesta del servidor que se puede leer (la de otra versión, o un error, no se pinta). */
export function isHistory(h: unknown): h is SpendHistory {
  const x = h as SpendHistory | null
  return !!x && typeof x === 'object' && typeof x.from === 'string' && Array.isArray(x.cells) && !!x.caps && typeof x.caps === 'object'
}

/** El mes de `today` con lo que dice el registro: cada día del mes (los que faltan, vacíos) y cada proveedor. */
export function aiModel(h: SpendHistory, today: DayKey): AiModel {
  const month = monthOf(today)
  const cells = h.cells.filter((c: SpendCell) => typeof c.day === 'string' && c.day.startsWith(month) && c.day <= today && typeof c.provider === 'string')
  const byProvider = new Map<string, Counts>()
  for (const c of cells) {
    let p = byProvider.get(c.provider)
    if (!p) byProvider.set(c.provider, (p = new Counts()))
    p.add(c)
  }
  const lines0 = [...byProvider].map(([provider, c]) => ({ provider, ...c.value }))
  lines0.sort((a, b) => b.spent - a.spent || b.calls - a.calls || (a.provider < b.provider ? -1 : 1))
  const most = Math.max(0, ...lines0.map((l) => l.spent))
  const lines = lines0.map((l) => ({ ...l, bar: most > 0 ? l.spent / most : 0 }))
  const order = lines.map((l) => l.provider)
  const days: AiDay[] = []
  for (let n = 1; n <= daysIn(month); n++) {
    const day = `${month}-${String(n).padStart(2, '0')}`
    const here = cells.filter((c) => c.day === day)
    const all = new Counts()
    const by: Record<string, AiCounts> = {}
    for (const c of here) {
      all.add(c)
      by[c.provider] = new Counts().add(c).value
    }
    days.push({ day, n, ...all.value, by, parts: order.filter((p) => (by[p]?.spent ?? 0) > 0).map((p) => ({ provider: p, spent: by[p]!.spent })), future: day > today })
  }
  const maxDay = Math.max(0, ...days.map((d) => d.spent))
  const cap = typeof h.caps.dailyUsd === 'number' && h.caps.dailyUsd > 0 ? h.caps.dailyUsd : null
  return { month, days, lines, total: sumCounts(lines), top: maxDay > 0 ? maxDay * 1.12 : (cap ?? 1), cap }
}

/** Hay llamadas cuyo coste no se sabe: sin precio, o aún sin coste (en curso, o cortadas después de enviarse). */
export const notKnown = (c: AiCounts) => c.unknown > 0 || c.held > 0

/**
 * Lo gastado se puede decir como cifra: hay dinero, o todo lo que hubo tiene coste sabido y no fue de su plan ni de
 * su Mac. Si no, se dice con palabras (nunca «0 $»).
 */
export const paidOf = (c: AiCounts) => c.spent > 0 || (c.calls > 0 && !notKnown(c) && c.plan + c.local < c.calls)

/** Unas cuentas sumadas (un tramo de días): el dinero, exacto. */
export function sumCounts(list: readonly AiCounts[]): AiCounts {
  const c = new Counts()
  for (const x of list) c.add({ spentUsd: x.spent, heldUsd: x.held, aloneUsd: x.alone, calls: x.calls, unknownCalls: x.unknown, planCalls: x.plan, localCalls: x.local })
  return c.value
}

/** Lo de un proveedor en unas cuentas (un día, el mes): lo suyo, o nada. */
export function countsOf(d: AiDay, provider: string | null): AiCounts {
  return provider ? (d.by[provider] ?? zero()) : d
}

export interface Frame {
  W: number
  H: number
  plot: { l: number; t: number; r: number; b: number }
}

export interface AiBar {
  cx: number
  /** Lo elegido (o todo, sin nada elegido), en tinta desde la base. */
  ink: string
  /** Lo demás, retirado a la arena (con un proveedor elegido). */
  sand: string
  /** El aro abierto de un día con llamadas sin precio, o sin coste aún: dónde va. */
  ring: { x: number; y: number } | null
}

/** Las barras en píxeles: una fina por día del mes (relleno de .5, como mucho 10 px), y la raya del tope. */
export function aiDrawing(m: AiModel, frame: Frame, provider: string | null): { step: number; base: number; bars: AiBar[]; cap: { y: number; pinned: boolean } | null } {
  const { W, H, plot } = frame
  const x0 = plot.l
  const y0 = plot.t
  const base = H - plot.b
  const step = (W - plot.r - x0) / Math.max(1, m.days.length)
  const w = Math.max(2, Math.min(10, step * 0.5))
  const y = (v: number) => Math.round((base - (Math.max(0, v) / m.top) * (base - y0)) * 10) / 10
  const bar = (cx: number, from: number, to: number) => (to > from ? barPath(cx - w / 2, y(to), w, y(from) - y(to), 'up', 1.5) : '')
  const bars = m.days.map((d, i): AiBar => {
    const cx = Math.round((x0 + step * (i + 0.5)) * 10) / 10
    const mine = provider ? (d.by[provider]?.spent ?? 0) : d.spent
    const top = d.spent > 0 ? y(d.spent) : base
    const c = provider ? (d.by[provider] ?? zero()) : d
    return { cx, ink: bar(cx, 0, mine), sand: provider ? bar(cx, mine, d.spent) : '', ring: notKnown(c) ? { x: cx, y: Math.round((top - 5) * 10) / 10 } : null }
  })
  const cap = m.cap === null ? null : m.cap <= m.top ? { y: y(m.cap), pinned: false } : { y: y0, pinned: true }
  return { step, base, bars, cap }
}

// ── Lo que el banco cobró ────────────────────────────────────────────────────────────────────────────────

/**
 * Las marcas que llevan los proveedores de IA de Faro (finanzas/marks.ts `providerMark`, sobre su catálogo, que da el
 * servidor): marca → proveedor. Así un cobro del banco se reconoce por la misma marca que su proveedor en Ajustes.
 */
export function aiBrands(providers: readonly { id: string; label?: string }[]): ReadonlyMap<BrandId, string> {
  const out = new Map<BrandId, string>()
  for (const p of providers) {
    const mark = providerMark(p.id, p.label)
    if (mark.kind === 'brand' && !out.has(mark.id)) out.set(mark.id, p.id)
  }
  return out
}

/**
 * Lo que el banco cobró este mes (hasta hoy) a proveedores de IA, moneda por moneda: solo salidas que cuentan (las
 * reglas de siempre: ni pendientes ni transferencias), reconocidas por la marca de quien cobró (`brands`, de
 * `aiBrands`). Nunca se suma con el registro: es dinero suyo en su moneda, y puede ser una suscripción que el registro
 * no ve.
 */
export function bankAiCharges(rows: BankTransaction[], accounts: BankAccount[], today: DayKey, brands: ReadonlyMap<BrandId, string>): { currency: string; amount: number; providers: string[] }[] {
  const from = firstDay(monthOf(today))
  const currencies = [...new Set(accounts.map((a) => a.currency))]
  const out: { currency: string; amount: number; providers: string[] }[] = []
  for (const currency of currencies) {
    const sum = new Exact()
    const who: string[] = []
    const classify = classifier()
    for (const row of rowsInCurrency(rows, accounts, currency)) {
      const day = transactionDay(row.date)
      if (!day || day < from || day > today) continue
      const is = classify(row)
      if (is.kind !== 'out') continue
      const mark = movementMark(row)
      const provider = mark.kind === 'brand' ? brands.get(mark.id) : undefined
      if (!provider) continue
      sum.add(is.amount)
      if (!who.includes(provider)) who.push(provider)
    }
    if (who.length) out.push({ currency, amount: sum.value, providers: who })
  }
  return out
}
