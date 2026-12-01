/*
 * El dinero, escrito: siempre por fmt.ts (su moneda, su idioma). Lo único que añade esta hoja es qué hacer con una
 * «moneda» que no lo es (los puntos o las millas de un proveedor llegan como una dirección web) y las cifras
 * redondas de las frases.
 */
import { compactNum, currency, currencyCompact, num, type CurrencyDisplay } from '../fmt.ts'
import { dropZeroCents, isIsoCurrency, unitName } from './model.ts'

/**
 * «12,40 €» · «$12.40»; una unidad que no es moneda, como número y su nombre corto («1.200 millas»). Con `narrowSymbol`,
 * la moneda va con su signo corto si lo tiene («12,40 $» por «12,40 US$»).
 */
export function money(amount: number, code: string, display: CurrencyDisplay = 'symbol'): string {
  if (!Number.isFinite(amount)) return '—'
  if (isIsoCurrency(code)) return currency(amount, code.toUpperCase(), display)
  const unit = unitName(code)
  return unit ? `${num(amount)} ${unit}` : num(amount)
}

/** Para una frase: sin céntimos («1.240 €»). */
export function roundMoney(amount: number, code: string): string {
  return Number.isFinite(amount) ? dropZeroCents(money(Math.round(amount), code)) : '—'
}

/**
 * Cut short, for a figure beside a drawing: «1,2 mil €» · «12 mil €» · «€1.2K»; a unit that is not money, as number and
 * name. With `narrowSymbol`, the currency by its short sign when it has one («1,2 mil $» for «1,2 mil US$»).
 */
export function compactMoney(amount: number, code: string, display: CurrencyDisplay = 'symbol'): string {
  if (!Number.isFinite(amount)) return '—'
  if (isIsoCurrency(code)) return currencyCompact(amount, code.toUpperCase(), display)
  const unit = unitName(code)
  return unit ? `${compactNum(amount)} ${unit}` : compactNum(amount)
}
