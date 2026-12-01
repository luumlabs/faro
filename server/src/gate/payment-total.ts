/**
 * Conservative evidence for automatic payments. A shipping charge, subtotal, card suffix or arbitrary number
 * is not a final total. Ambiguous dollar symbols and conflicting totals cannot establish the currency/amount.
 * This checks the checkout displayed by the trusted site, not what its payment processor will eventually charge.
 */
export function finalTotalMatches(text: string, amountCents: number, currency: string): boolean {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || !/^[A-Z]{3}$/.test(currency)) return false
  const rows = String(text ?? '').split(/\n/)
  // The currency being paid counts when the total line writes its code, also outside the usual ones (JPY, SEK…):
  // every rule of hers is checked here now, in whatever currency she set it.
  const own = new RegExp(`\\b${currency}\\b`, 'i')
  const amounts: { cents: number; currency: string }[] = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!.trim().replace(/^[•·*\-]\s*/, '')
    const label = row.match(/^(?:(?:order|grand|final|payment)\s+total|total(?:\s+(?:a\s+pagar|del\s+pedido|final|de\s+la\s+compra))?|amount\s+due|importe\s+total)\b(.*)$/i)
    if (!label) continue
    // «Total savings», «Total rewards» or prose about a total is not the checkout's total label.
    const tail = label[1]!.replace(/\b(?:USD|EUR|GBP|CAD|AUD|MXN|COP|ARS|CLP|PEN|CHF|BRL|NZD)\b|(?:US|CA|AU)\s*\$/gi, '').replace(own, '').replace(/[€£$():·\[\]\s]/g, '')
    if (tail && !/^[\d.,]+$/.test(tail)) continue
    const line = /\d/.test(row) ? row : `${row} ${rows[i + 1] ?? ''}`
    const currencies = [...line.toUpperCase().matchAll(/\b(USD|EUR|GBP|CAD|AUD|MXN|COP|ARS|CLP|PEN|CHF|BRL|NZD)\b/g)].map((m) => m[1]!)
    if (own.test(line)) currencies.push(currency)
    if (line.includes('€')) currencies.push('EUR')
    if (line.includes('£')) currencies.push('GBP')
    if (/US\s*\$/i.test(line)) currencies.push('USD')
    if (/CA\s*\$/i.test(line)) currencies.push('CAD')
    if (/AU\s*\$/i.test(line)) currencies.push('AUD')
    const found = [...new Set(currencies)]
    const numbers = [...line.matchAll(/\d[\d.,\u00a0\u202f ]*/g)].map((m) => m[0].trim())
    if (found.length !== 1 || numbers.length !== 1) return false
    const value = numbers[0]!.replace(/[ \u00a0\u202f]/g, '')
    if (!/^\d+(?:[.,]\d{3})*(?:[.,]\d{2})?$/.test(value)) return false
    const dec = value.match(/^(.*)[.,](\d{2})$/)
    const cents = Number((dec ? dec[1]! : value).replace(/[.,]/g, '')) * 100 + (dec ? Number(dec[2]) : 0)
    if (!Number.isSafeInteger(cents)) return false
    amounts.push({ cents, currency: found[0]! })
  }
  return amounts.length > 0 && amounts.every((a) => a.cents === amountCents && a.currency === currency)
}

/**
 * Amounts written on a page, in cents: «34,90 €», «US$1,234.56», «1.234,56», «12.345», «¥3,490». Two digits after
 * the last mark are cents, three are thousands. Generous on purpose: it only has to find an authorized amount.
 */
export function amountsOn(text: string): Set<number> {
  const out = new Set<number>()
  const scan = (t: string, groups: string) => {
    const re = new RegExp(`\\d{1,3}(?:[${groups}]\\d{3})+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?`, 'g')
    for (const m of t.matchAll(re)) {
      const dec = m[0].match(/^(.*?)[.,](\d{1,2})$/)
      const units = (dec ? dec[1]! : m[0]).replace(/\D/g, '')
      out.add(Number(units || '0') * 100 + (dec ? Number(dec[2]!.padEnd(2, '0')) : 0))
    }
  }
  const s = String(text ?? '')
  scan(s, ".,'   ")
  scan(s, ".,'  ")
  return out
}

const fold = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()

/**
 * A checkout's final total line, as shops in Spain, Latin America and English write it: «Total», «Total del pedido»,
 * «Total a abonar», «Importe total», «Precio total», «Monto total», «Valor total», «Costo total», «Importe final»,
 * «Precio final», «Importe a pagar», «Order total», «You pay»; not a subtotal.
 */
const FINAL_TOTAL = /^(?:(?:order|grand|final|payment|estimated|importe|precio|monto|valor|coste|costo|suma|cargo)\s+total|total(?:\s+(?:a\s+pagar|a\s+abonar|del\s+pedido|final|de\s+la\s+compra|del\s+carrito|estimado|\(?iva\s+incluido\)?|\(?impuestos\s+incluidos\)?|\([a-z]{3}\)))?|(?:importe|precio|monto|valor|coste|costo|cargo)\s+final|(?:importe|monto|cantidad)\s+a\s+pagar|a\s+pagar|you\s+pay|amount\s+due)\b/
/** What a «Total …» line counts when it is not what is charged: savings, discounts, points, how many items. */
const NOT_CHARGED = /ahorr|descuento|discount|saving|reward|punto|point|cashback|reembolso|refund|\b\d+\s+(?:articulos?|productos?|items?|unidades|units)\b/
/**
 * What makes a price written after the total something else: the tax it includes, a saving, the old price, the
 * shipping in it, or a note in brackets («Total: 34,90 € (IVA incluido: 6,06 €)», «Order total: $34.90 (incl. $5.82
 * tax)», «Total 34,90 € Ahorras 5,00 €»).
 */
const SIDE_NOTE = /\b(?:iva|vat|tax|taxes|impuestos?|igv|gst|hst|incl|inc|incluid[oa]s?|included|includes|including|ahorr\w*|descuento|discount|savings?|save|antes|was|before|envio|shipping|gastos)\b|[(\[]/
/** Real ISO-4217 currency codes so words like IVA, VAT, TAX, DUE, PAY or NET are never misread as currencies. */
const ISO_CODES =
  'EUR|USD|GBP|CAD|AUD|NZD|CHF|JPY|CNY|HKD|SGD|TWD|KRW|INR|MXN|ARS|CLP|COP|PEN|UYU|BRL|BOB|PYG|CRC|GTQ|HNL|NIO|PAB|DOP|VES|SEK|NOK|DKK|ISK|PLN|CZK|HUF|RON|BGN|HRK|RSD|TRY|UAH|RUB|ZAR|ILS|AED|SAR|QAR|KWD|BHD|OMR|EGP|MAD|NGN|KES|THB|MYR|IDR|PHP|VND|PKR|BDT|LKR'
/** A price with its currency: «34,90 €», «EUR 34.90», «US$ 34.90», «$34.90». */
const AMOUNT = String.raw`\d+(?:[.,\u00a0\u202f ]\d{3})*(?:[.,]\d{2})?`
const PRICE = new RegExp(
  `(${AMOUNT})\\s?(€|£|\\$|\\b(?:${ISO_CODES})\\b)|(€|£|(?:US|CA|AU|MX|NZ)?\\$|\\b(?:${ISO_CODES})\\b)\\s?(${AMOUNT})`,
  'gi',
)

function cents(written: string): number | undefined {
  const value = written.replace(/[\s  ]/g, '')
  if (!/^\d+(?:[.,]\d{3})*(?:[.,]\d{2})?$/.test(value)) return undefined
  const dec = value.match(/^(.*)[.,](\d{2})$/)
  const c = Number((dec ? dec[1]! : value).replace(/[.,]/g, '')) * 100 + (dec ? Number(dec[2]) : 0)
  return Number.isSafeInteger(c) ? c : undefined
}

/** The currency a price's sign or code says: a code, «€», «£», «US$»; a bare «$» is any dollar or peso. */
function signOf(sign: string): string {
  sign = sign.toUpperCase()
  if (sign === '€') return 'EUR'
  if (sign === '£') return 'GBP'
  if (/^[A-Z]{2}\$$/.test(sign)) return { US: 'USD', CA: 'CAD', AU: 'AUD', MX: 'MXN', NZ: 'NZD' }[sign.slice(0, 2)] ?? '$'
  return sign
}

/** A bare «$» is written for these. */
const DOLLAR = new Set(['USD', 'CAD', 'AUD', 'NZD', 'MXN', 'ARS', 'CLP', 'COP', 'UYU', 'SGD', 'HKD', 'TWD', 'BRL'])

/**
 * Of the prices on a total line, the one it charges: the last one that is not a note on the one before it (the tax in
 * it, a saving, the old price). The first price is always a candidate, whatever its label says («Total (IVA incluido)»).
 */
function charged(line: string, found: RegExpMatchArray[]): RegExpMatchArray | undefined {
  let pick: RegExpMatchArray | undefined
  for (let i = 0; i < found.length; i++) {
    const prev = found[i - 1]
    const lead = prev ? line.slice(prev.index! + prev[0].length, found[i]!.index) : ''
    if (!prev || !SIDE_NOTE.test(fold(lead))) pick = found[i]
  }
  return pick
}

/**
 * The final total a checkout page writes: the last «Total» line whose label is not a subtotal, savings or a count of
 * items, with what it charges (its last price that is not a note on the one before it; the next line when the label
 * stands alone) and the currency it writes. Undefined when the page has no such line.
 */
interface PagePrice { cents: number; currency?: string; written: string }

/** A bill review can list its pre-fee balance as "Amount Due" above the actual payment summary.
 * Only treat it as a component when the itemized summary accounts for every cent in one currency. */
function billCheckout(text: string): string | undefined {
  if (!/^\s*payment amount\b/im.test(text) || !/^\s*total amount\b/im.test(text)) return text
  const fields = /^(amount due|payment amount|processing fee|convenience fee|service fee|total amount)\s*:?\s*(?=$|[\d€£$]|[A-Z]{2}\$|[A-Z]{3}\s+\d)(.*)$/i
  const rows = text.split('\n').map(row => row.trim()).filter(Boolean)
    .flatMap(row => {
      const m = fields.exec(row)
      return m && m[2] ? [m[1]!, m[2]] : [row.replace(/:$/, '')]
    })
  const is = (i: number, label: string) => rows[i]?.toLowerCase() === label
  const feeLabel = /^(processing|convenience|service) fee$/i
  const start = rows.findIndex((_, i) => is(i, 'payment amount') && feeLabel.test(rows[i + 2] ?? '') && is(i + 4, 'total amount'))
  if (start < 0) return undefined
  function price(written = '') {
    const [m] = written.matchAll(PRICE)
    if (!m || m.index !== 0) return undefined
    const currency = priceCurrency(written, m)
    const tail = written.slice(m[0].length).trim().toUpperCase()
    const value = cents(m[1] ?? m[4]!)
    if (!currency || (tail && (tail !== currency || !/^[A-Z]{3}$/.test(tail))) || value === undefined) return undefined
    return { cents: value, currency, written }
  }
  const principal = price(rows[start + 1]), fee = price(rows[start + 3]), total = price(rows[start + 5])
  if (!principal || !fee || !total || principal.currency !== total.currency || fee.currency !== total.currency ||
      principal.cents + fee.cents !== total.cents) return undefined

  const other: string[] = []
  for (let i = 0; i < rows.length; i++) {
    if (i === start) {
      other.push(`Total ${total.written}`)
      i += 5
    } else if (is(i, 'amount due')) {
      const due = price(rows[++i])
      if (!due || due.currency !== principal.currency || due.cents !== principal.cents) return undefined
    } else if (i < start && is(i, 'payment amount') && is(i + 2, 'payment date') && /^[€£$]$/.test(rows[i + 1] ?? '')) {
      // An empty input can expose its currency prefix immediately before the next field's label.
      const symbol = signOf(rows[i + 1]!)
      if (symbol !== total.currency && !(symbol === '$' && DOLLAR.has(total.currency))) return undefined
      i++
    } else if (is(i, 'payment amount') || is(i, 'total amount') || feeLabel.test(rows[i]!)) {
      return undefined
    } else {
      const button = /^pay\s+(.+)$/i.exec(rows[i]!)?.[1]
      if (button && button.search(PRICE) === 0) {
        const charge = price(button)
        if (!charge || charge.cents !== total.cents) return undefined
        other.push(`Total ${charge.written}`)
      } else {
        other.push(rows[i]!)
      }
    }
  }
  return other.join('\n')
}

function* checkoutTotals(text: string) {
  const rows = String(text ?? '').split(/\n/)
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!.trim().replace(/^[•·*\-]\s*/, '')
    const label = FINAL_TOTAL.exec(fold(row))
    if (!label) continue
    const line = /\d/.test(row) ? row : `${row} ${rows[i + 1] ?? ''}`
    const prices = [...line.matchAll(PRICE)]
    // What the label says it totals, up to its first price: «Total (2 artículos)» or «Total savings» is not what is
    // charged. What follows a price is a note on it (charged), never a reason to skip the line.
    const head = fold(prices.length ? line.slice(0, prices[0]!.index) : line).slice(label[0].length)
    if (NOT_CHARGED.test(head.replace(/\d+[.,]\d{2}/g, ''))) continue
    // Extra words before a price can describe tax, an offer or an estimate. Such rows can
    // still be displayed, but are insufficient evidence for authorizing a purchase.
    const qualified = label[0] === 'you pay' || /estimated|estimado/.test(label[0]) ||
      !/^[\s():·]*(?:(?:iva incluido|impuestos incluidos|antes)[\s():·]*)?$/.test(head)
    const price = charged(line, prices)
    if (price) {
      const c = cents(price[1] ?? price[4]!)
      if (c !== undefined) yield { total: { cents: c, currency: priceCurrency(line, price), written: price[0].trim() }, qualified }
      continue
    }
    // No currency written on the line: the number it charges, when it reads as an amount.
    const number = charged(line, [...line.matchAll(/\d[\d.,   ]*\d|\d/g)])
    const c = number ? cents(number[0]) : undefined
    if (c !== undefined) yield { total: { cents: c, written: number![0].trim() }, qualified }
  }
}

function priceCurrency(line: string, match: RegExpMatchArray) {
  const sign = signOf(match[2] ?? match[3]!)
  const suffix = match[3] && new RegExp(`^\\s*\\b(${ISO_CODES})\\b`, 'i').exec(line.slice(match.index! + match[0].length))
  if (!suffix) return sign
  const code = suffix[1]!.toUpperCase()
  return code === sign || (sign === '$' && DOLLAR.has(code)) ? code : undefined
}

export function pageTotal(text: string): PagePrice | undefined {
  const checkout = billCheckout(text)
  if (checkout === undefined) return undefined
  let last: PagePrice | undefined
  for (const { total } of checkoutTotals(checkout)) last = total
  return last
}

/**
 * Whether a page shows the total of a payment she approved herself (Face ID on its card): when the page writes a
 * final total, that total is the amount, in a currency that can be hers («$» for dollars and pesos); only a page
 * with no total line (a product page's 1‑Click) falls back to the amount appearing on it.
 */
export function approvedTotalShown(text: string, amountCents: number, currency: string): boolean {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || !/^[A-Z]{3}$/.test(currency)) return false
  const matches = (price: PagePrice) => price.cents === amountCents &&
    (price.currency === currency || (price.currency === '$' && DOLLAR.has(currency)))
  const checkout = billCheckout(text)
  if (checkout === undefined) return false
  const totals = [...checkoutTotals(checkout)]
  if (totals.length) return totals.every(({ total, qualified }) => !qualified && matches(total))

  // A one-click product page can omit the total. A single unambiguous priced item is still evidence.
  const prices = String(text).split('\n')
    .filter(row => !NOT_CHARGED.test(fold(row)))
    .flatMap(row => [...row.matchAll(PRICE)].map(m => ({
      cents: cents(m[1] ?? m[4]!), currency: priceCurrency(row, m), written: m[0],
    })))
  return prices.length > 0 && prices.every(p => p.cents !== undefined && matches({ ...p, cents: p.cents }))
}
