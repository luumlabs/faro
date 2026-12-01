/*
 * Finanzas, las cuentas: lo que la pantalla necesita saber, sin pantalla. Nada aquí pinta, traduce ni formatea:
 * devuelve números y nombres de casos, y la vista los convierte en frases (ui/test/finanzas-model.test.ts).
 *
 * Dos reglas que no se rompen: nunca se suman monedas distintas, y lo pendiente y las transferencias no son gasto
 * (eso lo decide views/finance-data.ts, que es de donde salen todas las sumas).
 */
import type { BankAccount, BankCategory, BankConnection, BankProvider, BankTransaction } from '../../../shared/banking.ts'
import type { BankingReviewStatus } from '../../../shared/banking-review.ts'
import { Exact } from '../../../shared/finance-sums.ts'
import { institutionAccounts } from '../views/bank-accounts.ts'
import { dateKey, financeSummary, periodTransactions, transactionDay, type CategoryTotal, type FinancePeriod } from '../views/finance-data.ts'

// ── Monedas ──────────────────────────────────────────────────────────────────────────────────────────────

/** Una moneda de verdad (ISO de tres letras). Lo demás es una unidad del proveedor: puntos, millas, una dirección. */
export const isIsoCurrency = (code: string) => /^[A-Za-z]{3}$/.test(code)

/** El nombre corto de una unidad que no es moneda: el final de su dirección, o sus primeras letras. Nunca una URL entera. */
export function unitName(code: string): string {
  const raw = code.trim()
  if (!raw) return ''
  let name = raw
  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw)
      const last = url.pathname.split('/').filter(Boolean).at(-1)
      name = last ? decodeURIComponent(last) : url.hostname.replace(/^www\./, '')
    } catch {
      name = raw.replace(/^https?:\/\//i, '')
    }
  }
  name = name.replace(/[-_]+/g, ' ').trim()
  return name.length > 16 ? `${name.slice(0, 15).trimEnd()}…` : name
}

export interface CurrencyBalance {
  currency: string
  /** Lo que hay en las cuentas con saldo a favor. */
  have: number
  /** Lo que se debe (tarjetas, descubiertos), en positivo. */
  owe: number
  accounts: number
}

/**
 * Lo que tiene y lo que debe, moneda por moneda. La primera es la principal: la que más cuentas tiene (a igualdad,
 * una moneda de verdad antes que una unidad del proveedor, y luego la que llegó antes).
 */
export function balancesByCurrency(accounts: BankAccount[]): CurrencyBalance[] {
  const by = new Map<string, CurrencyBalance & { order: number }>()
  for (const account of accounts) {
    if (!Number.isFinite(account.balance)) continue
    let line = by.get(account.currency)
    if (!line) by.set(account.currency, (line = { currency: account.currency, have: 0, owe: 0, accounts: 0, order: by.size }))
    line.accounts++
    if (account.balance >= 0) line.have += account.balance
    else line.owe -= account.balance
  }
  return [...by.values()]
    .sort((a, b) => b.accounts - a.accounts || Number(isIsoCurrency(b.currency)) - Number(isIsoCurrency(a.currency)) || a.order - b.order)
    .map(({ order: _order, ...line }) => line)
}

/** Los movimientos de una moneda: los de las cuentas en esa moneda. Un movimiento sin cuenta conocida no entra en ninguna suma. */
export function rowsInCurrency(rows: BankTransaction[], accounts: BankAccount[], currency: string): BankTransaction[] {
  const ids = new Set(accounts.filter((a) => a.currency === currency).map((a) => a.id))
  return rows.filter((row) => ids.has(row.accountId))
}

// ── El mes, en una frase ─────────────────────────────────────────────────────────────────────────────────

export type Pace = 'none' | 'same' | 'less' | 'muchLess' | 'more' | 'muchMore'

/**
 * Lo gastado este mes y cómo va frente al anterior **a estas mismas alturas** (del día 1 al de hoy): comparar medio
 * mes con uno entero siempre diría «menos». Sin datos del mes anterior no se compara.
 */
export function monthPace(rows: BankTransaction[], now = new Date()): { spent: number; before: number | null; pace: Pace } {
  const spent = financeSummary(periodTransactions(rows, 'month', now)).outgoing
  const first = new Date(now.getFullYear(), now.getMonth() - 1, 1)
  const lastDay = new Date(now.getFullYear(), now.getMonth(), 0).getDate()
  const start = dateKey(first)
  const end = dateKey(new Date(first.getFullYear(), first.getMonth(), Math.min(now.getDate(), lastDay)))
  let reaches = false
  const stretch = rows.filter((row) => {
    const day = transactionDay(row.date)
    if (!day) return false
    if (day <= end) reaches = true
    return day >= start && day <= end
  })
  const before = reaches ? financeSummary(stretch).outgoing : null
  if (before === null || before <= 0 || spent <= 0) return { spent, before, pace: 'none' }
  const ratio = spent / before
  const pace: Pace = Math.abs(ratio - 1) < 0.08 ? 'same' : ratio < 0.7 ? 'muchLess' : ratio < 1 ? 'less' : ratio > 1.3 ? 'muchMore' : 'more'
  return { spent, before, pace }
}

// ── En qué se fue ────────────────────────────────────────────────────────────────────────────────────────

/**
 * «Este mes», «El anterior» y «90 días» dichos como un tiempo de la lente (finanzas/lens.ts `periodSpan`). Ya no son
 * palabras en la pantalla: los meses de «En qué se fue» (Months.tsx) eligen cualquier mes y cualquier tramo.
 */
export type SpendPeriod = Exclude<FinancePeriod, 'all'>

export interface SpendLine {
  /** Una categoría; `other` es «Otros» (la categoría y, si no caben, las pequeñas dobladas dentro); `loose` es lo que nadie ha ordenado. */
  id: BankCategory | 'loose'
  amount: number
  count: number
  /** El largo de su barra, de 0 a 1: la línea mayor mide 1 y las demás guardan su proporción. */
  bar: number
  /** Solo en «Otros»: las categorías que lleva dentro (`other` incluida si tiene gasto). La lente elige justo esas. */
  folded?: BankCategory[]
}

/** Cuántas líneas de categoría caben como mucho, «Otros» incluida. */
export const MAX_LINES = 7

/**
 * Qué categorías tienen línea propia y cuáles se doblan en «Otros», con las categorías ya en el orden de las líneas
 * (`financeSummary`: la mayor primero). `other` va siempre dentro de «Otros»; si no caben todas, también las menores.
 * Es la misma regla para las líneas y para la lente (finanzas/lens.ts), así que «Otros» elige justo lo que suma.
 */
export function foldLines(categories: readonly CategoryTotal[], max = MAX_LINES): { head: CategoryTotal[]; folded: CategoryTotal[] } {
  const named = categories.filter((c) => c.id !== 'other')
  const other = categories.find((c) => c.id === 'other')
  const fits = named.length + (other ? 1 : 0) <= max
  const head = fits ? named : named.slice(0, max - 1)
  const folded = fits ? (other ? [other] : []) : [...named.slice(max - 1), ...(other ? [other] : [])]
  return { head, folded }
}

/**
 * El gasto de un periodo en pocas líneas: como mucho `max` categorías (lo que sobra se dobla en «Otros», que va
 * siempre al final) y, aparte, lo que sigue sin ordenar. `total` es todo lo gastado: las líneas suman `total`.
 *
 * `held`: con «Otros» elegido, lo que llevaba dentro cuando ella lo tocó (finanzas/lens.ts). Mientras lo mira, «Otros»
 * dobla justo eso en cualquier tiempo, y las demás categorías tienen su línea, aunque pasen de `max`: así su cifra es
 * la de la lista y la de los meses y los días.
 */
export function spendLines(rows: BankTransaction[], max = MAX_LINES, held?: readonly BankCategory[], selected?: BankCategory): { total: number; lines: SpendLine[] } {
  const summary = financeSummary(rows)
  const inside = held && new Set(held)
  const { head, folded } = inside ? { head: summary.categories.filter((c) => !inside.has(c.id)), folded: summary.categories.filter((c) => inside.has(c.id)) } : foldLines(summary.categories, max)
  // A selected category can drop below the cutoff when the period changes.
  // Keep its row directly accessible, subtracting it from the folded total.
  const index = selected && selected !== 'other' ? folded.findIndex(c => c.id === selected) : -1
  if (index >= 0) head.push(...folded.splice(index, 1))
  const lines: Omit<SpendLine, 'bar'>[] = head.map(({ id, amount, count }) => ({ id, amount, count }))
  // «Otros» se suma exacta (Exact): la misma cifra que da sumar uno a uno sus movimientos, como hace la lente.
  if (folded.length) lines.push({ id: 'other', amount: folded.reduce((s, c) => s.add(c.amount), new Exact()).value, count: folded.reduce((s, c) => s + c.count, 0), folded: folded.map((c) => c.id) })
  if (summary.toOrganize > 0 && summary.unorganized > 0) lines.push({ id: 'loose', amount: summary.unorganized, count: summary.toOrganize })
  const top = Math.max(0, ...lines.map((l) => l.amount))
  return { total: summary.outgoing, lines: lines.map((l) => ({ ...l, bar: top > 0 ? l.amount / top : 0 })) }
}

// ── Movimientos ──────────────────────────────────────────────────────────────────────────────────────────


/** Short words that stay small inside a name («Cafe del Puerto», «Bank of Maine»). */
const PARTICLES = new Set(['de', 'del', 'la', 'las', 'el', 'los', 'y', 'e', 'en', 'a', 'al', 'of', 'the', 'and', 'da', 'do', 'dos', 'di'])

/**
 * A bank's description written all in capitals, said quietly: «CAFE DEL PUERTO» → «Cafe del Puerto». Only the
 * letter case changes, and only when the bank sent no lowercase at all: a name that already has its own case is
 * left exactly as it is. What comes after a dot stays small («ZARA.COM» → «Zara.com»); a short run with no vowel
 * is an abbreviation and keeps its capitals («SL», «TFN»); digits and symbols are never touched. The line shows
 * this; the open movement shows the bank's own text.
 */
export function calmName(description: string): string {
  const text = description.trim()
  if (text !== text.toUpperCase() || text === text.toLowerCase()) return text
  let first = true
  return text.replace(/\p{L}+/gu, (word, at: number) => {
    const lead = first
    first = false
    const small = word.toLowerCase()
    if (text[at - 1] === '.') return small
    if (word.length <= 3 && !/[aeiouáéíóúü]/i.test(word)) return word
    if (!lead && PARTICLES.has(small)) return small
    return small.charAt(0).toUpperCase() + small.slice(1)
  })
}

/** Los últimos primero; los que no traen fecha, al final. El orden del servidor decide entre los del mismo día. */
export function latestFirst(rows: BankTransaction[]): BankTransaction[] {
  return rows
    .map((row, index) => ({ row, index, day: transactionDay(row.date) ?? '' }))
    .sort((a, b) => (a.day === b.day ? a.index - b.index : a.day < b.day ? 1 : -1))
    .map((item) => item.row)
}

/** El día de un movimiento como fecha de aquí (mediodía: una fecha sin hora no cambia de día con el huso). */
export function movementDate(value: string | null): Date | null {
  const day = transactionDay(value)
  return day ? new Date(`${day}T12:00:00`) : null
}

// ── Cuentas y conexiones ─────────────────────────────────────────────────────────────────────────────────

export interface ConnectionBlock {
  provider: BankProvider
  /** Ausente solo si quedan cuentas de una conexión que ya no está (no debería pasar; se enseñan igual). */
  connection: BankConnection | null
  banks: ReturnType<typeof institutionAccounts>
}

/** Cada conexión con sus bancos y, dentro, sus cuentas. Una conexión sin cuentas (la primera lectura falló) también cuenta. */
export function connectionBlocks(accounts: BankAccount[], connections: BankConnection[]): ConnectionBlock[] {
  const blocks: ConnectionBlock[] = connections.map((connection) => ({ provider: connection.provider, connection, banks: institutionAccounts(accounts.filter((a) => a.provider === connection.provider)) }))
  const known = new Set(connections.map((c) => c.provider))
  const orphans = accounts.filter((a) => !known.has(a.provider))
  for (const provider of new Set(orphans.map((a) => a.provider))) blocks.push({ provider, connection: null, banks: institutionAccounts(orphans.filter((a) => a.provider === provider)) })
  return blocks
}

/**
 * Qué pasó al pedir «Actualizar»: el servidor devuelve la vista en cualquier caso, también cuando no preguntó al
 * banco porque lo había hecho hace menos de cinco minutos. Se sabe por la conexión, no por la respuesta.
 */
export function syncOutcome(before: BankConnection | undefined, after: BankConnection | undefined): 'fresh' | 'cached' | 'failed' {
  if (!after) return 'failed'
  if (after.attemptedAt === (before?.attemptedAt ?? null)) return 'cached'
  return after.error ? 'failed' : 'fresh'
}

// ── Lo que Faro pregunta ─────────────────────────────────────────────────────────────────────────────────

export type ReviewLine =
  | { kind: 'none' }
  /** Está ordenando ahora. */
  | { kind: 'working' }
  /** No puede seguir: `reason` es la frase del servidor (o nada, y la vista pone la suya). */
  | { kind: 'blocked'; reason: string | null }
  /** Hay movimientos sin ordenar y puede volver a intentarlo. */
  | { kind: 'loose'; n: number }
  /** Hay movimientos sin ordenar y Faro no los ordena solo: se ofrece. `access`: además le falta permiso para verlos. */
  | { kind: 'offer'; n: number; access: boolean }

/**
 * La línea (una, como mucho) que acompaña a la pregunta abierta.
 * `asking`: su pregunta está a la vista. `canSee`: el agente de finanzas existe y puede ver los movimientos.
 */
export function reviewLine(review: BankingReviewStatus | undefined, { asking, canSee }: { asking: boolean; canSee: boolean }): ReviewLine {
  if (!review) return { kind: 'none' }
  const n = Math.max(0, review.pending)
  if (review.state === 'reviewing' || review.state === 'queued') return { kind: 'working' }
  // Sin permiso o con la revisión apagada no hay nada que reintentar: lo que cabe es ofrecerse.
  if (!canSee) return n > 0 ? { kind: 'offer', n, access: true } : { kind: 'none' }
  if (!review.enabled || review.state === 'disabled') return n > 0 ? { kind: 'offer', n, access: false } : { kind: 'none' }
  if (review.state === 'blocked' || review.state === 'error') return { kind: 'blocked', reason: review.reason }
  if (review.state === 'needs_input') {
    // Con la pregunta delante no hace falta nada más; sin ella (la dejó para luego, o espera a otro), su frase.
    if (asking) return { kind: 'none' }
    if (review.reason) return { kind: 'blocked', reason: review.reason }
  }
  return n > 0 ? { kind: 'loose', n } : { kind: 'none' }
}

// ── Cifras ───────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Una cifra ya formateada, partida para pintar los céntimos más pequeños: «12.340» + «,25» + « €» · «$12,340» + «.25».
 * Sin decimales (yenes, o una cifra redonda) no hay nada que partir.
 */
export function splitCents(text: string): { whole: string; cents: string; tail: string } {
  const m = /^(.*\d)([.,]\d{2})(\D*)$/.exec(text)
  return m ? { whole: m[1]!, cents: m[2]!, tail: m[3]! } : { whole: text, cents: '', tail: '' }
}

/** La misma cifra sin sus céntimos cuando son cero: «1.240,00 €» → «1.240 €». Si no lo son, se queda como está. */
export function dropZeroCents(text: string): string {
  const { whole, cents, tail } = splitCents(text)
  return /^[.,]00$/.test(cents) ? whole + tail : text
}
