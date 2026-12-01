// An invented bank for the Finanzas tests: the same rows for the same seed, with everything the sums must sort out.
// Two currencies and a row of an account nobody knows; categories saved by her, by Faro, without a source (old), only
// hinted, left unknown on purpose and never named; refunds, transfers, pending, zero and broken amounts; undated rows
// and rows dated after today; amounts with cents, so a float sum in the wrong order would show. Never real data.
import type { BankAccount, BankCategory, BankTransaction } from '../../../shared/banking.ts'
import { addDays } from '../../../shared/finance-sums.ts'

/** A small seeded generator (mulberry32): the same seed, the same numbers, on any machine. */
export function seeded(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!,
    chance: (p: number) => next() < p,
  }
}

export const ACCOUNTS: BankAccount[] = [
  { id: 'eur-main', provider: 'enablebanking', institution: 'Caja Brisa', name: 'Cuenta diaria', currency: 'EUR', balance: 3200.4, balanceAt: null },
  { id: 'eur-card', provider: 'enablebanking', institution: 'Caja Brisa', name: 'Tarjeta', currency: 'EUR', balance: -420.15, balanceAt: null },
  { id: 'usd-main', provider: 'simplefin', institution: 'Harborlight Bank', name: 'Checking', currency: 'USD', balance: 1200, balanceAt: null },
]

/** Every category a spending line can carry: nine named ones and `other`, so a month can have more than seven. */
const SPENDING: readonly BankCategory[] = ['groceries', 'dining', 'transport', 'home', 'utilities', 'health', 'shopping', 'entertainment', 'education', 'travel', 'other']
/** Descriptions the local hints recognize (a suggestion, never organized) and ones they do not. */
const HINTED = ['MERCADONA 2231', 'Restaurante La Ola', 'Farmacia Centro', 'NETFLIX', 'Hotel Mirador']
const PLAIN = ['COMPRA TPV 1234', 'Tienda del barrio', 'Pago en comercio', 'Ferretería Norte']

/**
 * `days` days of movements up to `today` (and a few after it): up to `perDay` a day in each euro account, half that in dollars.
 * Amounts are whole cents, as banks send them.
 */
export function inventedBank(seed = 1, today = '2026-11-16', days = 200, perDay = 4): { accounts: BankAccount[]; rows: BankTransaction[] } {
  const r = seeded(seed)
  const rows: BankTransaction[] = []
  let n = 0
  const cents = (lo: number, hi: number) => r.int(Math.round(lo * 100), Math.round(hi * 100)) / 100
  const add = (accountId: string, day: string | null, amount: number, description: string, extra: Partial<BankTransaction> = {}) => {
    // Some carry a time, as SimpleFIN sends them; the day is still their first ten characters.
    const date = day === null ? null : r.chance(0.3) ? `${day}T${String(r.int(0, 23)).padStart(2, '0')}:${String(r.int(0, 59)).padStart(2, '0')}:00.000Z` : day
    rows.push({ id: `m${++n}`, accountId, date, amount, description, pending: false, ...extra })
  }
  for (let back = days - 1; back >= -3; back--) {
    const day = addDays(today, -back)
    for (const account of ['eur-main', 'eur-card', 'usd-main']) {
      const many = r.int(0, account === 'usd-main' ? Math.max(1, Math.round(perDay / 2)) : perDay)
      for (let i = 0; i < many; i++) {
        const roll = r.next()
        if (roll < 0.42) add(account, day, -cents(1, 160), r.pick(PLAIN), { category: r.pick(SPENDING), categorySource: r.chance(0.5) ? 'automatic' : 'user' })
        else if (roll < 0.5) add(account, day, -cents(1, 90), r.pick(PLAIN), { category: r.pick(SPENDING) }) // saved before sources existed: hers
        else if (roll < 0.62) add(account, day, -cents(1, 80), r.pick(HINTED)) // a hint only: loose
        else if (roll < 0.7) add(account, day, -cents(1, 120), r.pick(PLAIN)) // nobody named it: loose
        else if (roll < 0.73) add(account, day, -cents(1, 60), r.pick(PLAIN), { category: 'uncategorized', categorySource: 'user' }) // left unknown on purpose
        else if (roll < 0.76) add(account, day, -cents(5, 200), r.pick(PLAIN), { category: r.pick(SPENDING), pending: true })
        else if (roll < 0.79) add(account, day, -cents(50, 900), 'Transferencia entre mis cuentas')
        else if (roll < 0.81) add(account, day, -cents(50, 900), 'Traspaso ahorro', { category: 'transfer', categorySource: 'user' })
        else if (roll < 0.85) add(account, day, cents(1, 60), 'Devolución', { category: r.pick(SPENDING), categorySource: 'automatic' }) // a refund: income
        else if (roll < 0.88) add(account, day, cents(100, 2400), 'NOMINA ESTUDIO NORTE SL')
        else if (roll < 0.9) add(account, day, 0, 'Ajuste')
        else if (roll < 0.91) add(account, day, Number.NaN, 'Sin importe')
        else if (roll < 0.95) add(account, day, -cents(1, 50), 'Pago con tarjeta', { category: 'income', categorySource: 'user' }) // odd, but hers
        else add(account, day, -cents(20, 300), 'PAGO TARJETA CREDITO') // the card payment nobody marked: loose
      }
    }
  }
  // Rows with no usable day, and a row of an account that is gone: in no sum.
  add('eur-main', null, -33.33, 'Sin fecha', { category: 'dining', categorySource: 'user' })
  rows.push({ id: `m${++n}`, accountId: 'eur-main', date: 'ayer', amount: -12.5, description: 'Fecha rota', pending: false, category: 'dining', categorySource: 'user' })
  add('gone', today, -999.99, 'De una cuenta que ya no está', { category: 'dining', categorySource: 'user' })
  // The server sends the newest first; the screen must not depend on it, so a few are moved out of place.
  rows.reverse()
  for (let i = 0; i < 12; i++) {
    const a = r.int(0, rows.length - 1)
    const b = r.int(0, rows.length - 1)
    ;[rows[a], rows[b]] = [rows[b]!, rows[a]!]
  }
  return { accounts: ACCOUNTS, rows }
}
