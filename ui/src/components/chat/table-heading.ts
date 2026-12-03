/** A year or an identifier can name a row even when every cell in its column is numeric. */
const identifier = /^(?:#|id|n\.?[º°]|n[úu]mero (?:de |del )?(?:pedido|registro|cuenta|serie)|order (?:number|no\.?|id)|año|ano|year|mes|month|semana|week|día|day|hora|hour|fecha|date|periodo|período|period|código|code|identificador|identifier|puesto|rank)(?:$|[\s(.])/iu

const amount = /^\(?[+−-]?\s*(?:\p{Sc}|[A-Z]{3})?\s*\d+(?:[\s.,'’]\d+)*(?:\s*(?:\p{Sc}|\p{L}{1,5}|[%‰]))?\)?$/u

/** Formatted quantities in Markdown can contain letters, for example "125,50 EUR". */
function textRowHeading(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const text = value.trim()
  return /^\d{4}-\d{2}(?:-\d{2})?$/.test(text) || (/\p{L}/u.test(text) && !amount.test(text))
}

export function firstColumnNamesRows(label: string, values: readonly unknown[]): boolean {
  if (identifier.test(label.trim())) return true
  return values.some(textRowHeading) && !values.some((v) => typeof v === 'number' || (typeof v === 'string' && amount.test(v.trim())))
}
