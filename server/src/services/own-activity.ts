import type { Db } from '../db.ts'
import { amountsOn } from '../gate/payment-total.ts'
import { language } from '../i18n/index.ts'
import { bankAccess } from './bank-context.ts'

/*
 * What Faro itself did on the sites an alert names, from its own records: where its browser was (the site the browser
 * reported for each step, kept with it: ToolResult.page; never the page's words, which can read «Ahora en: …» too) and
 * what it paid (the ledger). A sign-in or a charge is often Faro, the day before, doing one of her errands: the agent
 * gets these facts beside the alert and judges. The alert only says which sites, amounts and times to look up; it never
 * adds to what is found. When it says when (a time, a day), only what Faro did then is told. An incognito chat leaves
 * no trace here, nor a routine scheduled from one: a payment made there says so on its row (ledger.incognito), since
 * the chat itself is gone when it ends. What another agent paid is a movement of hers: once she gives access to her bank
 * in Finanzas, an agent she gives no access to her movements is told only that it paid there, not how much, and never
 * finds it by the amount (services/bank-context.ts).
 */

const MINUTE_MS = 60_000
const DAY_MS = 86_400_000
const BROWSER_DAYS = 3
/** A payment found by its merchant may be older; one found by its amount alone is of these last days. */
const PAYMENT_DAYS = 14
const AMOUNT_DAYS = 3
/** Steps closer than this are one stay on a site; further apart, two. */
const STAY_GAP_MS = 30 * MINUTE_MS
/** How far from the time an alert says Faro's doing still is «then». */
const NEAR_MS = 60 * MINUTE_MS
const MAX_FACTS = 6

const plain = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const named = (text: string, name: string) =>
  name.length >= 3 && [name, name.replace(/-/g, ' ')].some((n) => new RegExp(`(?<![\\p{L}\\p{N}])${escaped(n)}(?![\\p{L}\\p{N}])`, 'u').test(text))

/** The site of a web address: its registrable name and domain («www.mercadito.test» → mercadito, mercadito.test). */
function siteOf(address: string): { name: string; domain: string } | null {
  let host: string
  try {
    const url = new URL(address)
    if (!/^https?:$/.test(url.protocol)) return null
    host = url.hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return null
  }
  const labels = host.split('.')
  if (labels.length < 2 || /^\d+$/.test(labels.at(-1)!)) return null
  const i = labels.length >= 3 && /^(com|net|org|gov|gob|edu|ac|co|mil)$/.test(labels.at(-2)!) ? labels.length - 3 : labels.length - 2
  return { name: labels[i]!, domain: labels.slice(i).join('.') }
}

const pad = (n: number) => String(n).padStart(2, '0')
const clock = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`
const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate())
const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
function day(d: Date, at: Date): string {
  const days = Math.round((startOf(at).getTime() - startOf(d).getTime()) / DAY_MS)
  return days === 0 ? 'hoy' : days === 1 ? 'ayer' : `el ${d.toLocaleDateString(language().locale, { day: 'numeric', month: 'short' })}`
}
const span = (from: Date, to: Date, at: Date) => (clock(from) === clock(to) ? `${day(from, at)} a las ${clock(from)}` : `${day(from, at)} de ${clock(from)} a ${clock(to)}`)

/** A month as an alert writes it, whole or cut («nov», «noviembre», «Nov.»). */
const MONTHS = ['ene|enero|jan|january', 'feb|febrero|february', 'mar|marzo|march', 'abr|abril|apr|april', 'may|mayo', 'jun|junio|june', 'jul|julio|july', 'ago|agosto|aug|august', 'sep|sept|septiembre|setiembre|september', 'oct|octubre|october', 'nov|noviembre|november', 'dic|diciembre|dec|december']
const MONTH = MONTHS.join('|')
const monthOf = (word: string) => MONTHS.findIndex((m) => m.split('|').includes(word))

/**
 * When the alert says it happened: the days it names («hoy», «ayer», «anoche», «15 nov», «15/11») and its clock times
 * («03:12», «3:12 pm», «03:12 UTC»), as instants on those days (today and yesterday when it names none). Nothing said:
 * null, and the last days count.
 */
function whenSaid(text: string, at: Date): { days: Set<string>; instants: number[] } | null {
  const s = plain(text)
  const today = startOf(at)
  const shifted = (n: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + n)
  const days: Date[] = []
  if (/\b(?:hoy|today|esta (?:manana|tarde)|this (?:morning|afternoon))\b/.test(s)) days.push(shifted(0))
  if (/\b(?:ayer|yesterday)\b/.test(s)) days.push(shifted(-1))
  if (/\banteayer\b/.test(s)) days.push(shifted(-2))
  if (/\b(?:anoche|last night|esta noche|esta madrugada|tonight|overnight)\b/.test(s)) days.push(shifted(0), shifted(-1))
  const dated = (d: number, m: number) => {
    if (m < 0 || m > 11 || d < 1 || d > 31) return
    const year = new Date(today.getFullYear(), m, d) > shifted(1) ? today.getFullYear() - 1 : today.getFullYear()
    days.push(new Date(year, m, d))
  }
  for (const m of s.matchAll(new RegExp(`\\b(\\d{1,2})(?:\\s+de)?\\s+(${MONTH})\\b`, 'g'))) dated(Number(m[1]), monthOf(m[2]!))
  for (const m of s.matchAll(new RegExp(`\\b(${MONTH})\\.?\\s+(\\d{1,2})\\b`, 'g'))) dated(Number(m[2]), monthOf(m[1]!))
  for (const m of s.matchAll(/(?<![\d/])(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?(?![\d/])/g)) {
    dated(Number(m[1]), Number(m[2]) - 1)
    dated(Number(m[2]), Number(m[1]) - 1)
  }
  const times: { h: number; m: number; utc: number | null }[] = []
  for (const m of s.matchAll(/(?<![\d:])(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*(a\.?\s?m\.?|p\.?\s?m\.?)?(?:\s*(utc|gmt|z)\s*(?:([+-])(\d{1,2})(?::?(\d{2}))?)?)?(?![\d\p{L}])/gu)) {
    if (!m[2] && !m[3]) continue
    let h = Number(m[1])
    const min = Number(m[2] ?? 0)
    if (m[3]) {
      if (h < 1 || h > 12) continue
      h = (h % 12) + (m[3].startsWith('p') ? 12 : 0)
    }
    if (h > 23 || min > 59) continue
    const offset = m[4] ? (m[5] === '-' ? -1 : 1) * (Number(m[6] ?? 0) * 60 + Number(m[7] ?? 0)) : null
    times.push({ h, m: min, utc: offset })
  }
  if (!days.length && !times.length) return null
  const on = days.length ? days : [shifted(0), shifted(-1)]
  const instants: number[] = []
  for (const t of times) {
    for (const d of on) {
      if (t.utc === null) instants.push(new Date(d.getFullYear(), d.getMonth(), d.getDate(), t.h, t.m).getTime())
      // A time in another zone may fall on the day before or after hers.
      else for (const k of [-1, 0, 1]) instants.push(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate() + k, t.h, t.m) - t.utc * MINUTE_MS)
    }
  }
  return { days: new Set(on.map(dayKey)), instants }
}

/** Whether Faro's doing from `from` to `to` is when the alert says: near one of its times, else on one of its days. */
function then(when: ReturnType<typeof whenSaid>, from: Date, to: Date): boolean {
  if (!when) return true
  if (when.instants.length) return when.instants.some((i) => i >= from.getTime() - NEAR_MS && i <= to.getTime() + NEAR_MS)
  return when.days.has(dayKey(from)) || when.days.has(dayKey(to))
}

/** The money the text writes with its currency («58,40 $», «$58.40», «1.249 €»), not a time or a date. */
function moneyOn(text: string): { cents: Set<number>; currency: string }[] {
  const out: { cents: Set<number>; currency: string }[] = []
  for (const m of text.matchAll(/([$€£])\s?(\d[\d.,']{0,24})|(\d[\d.,']{0,24})\s?([$€£]|usd\b|eur\b|euros?\b|gbp\b|libras?\b|d[oó]lares\b|pesos?\b)/giu)) {
    const sign = plain(m[1] ?? m[4]!)
    const currency = sign === '€' || sign.startsWith('eur') ? 'EUR' : sign === '£' || sign.startsWith('gbp') || sign.startsWith('libra') ? 'GBP' : sign.startsWith('usd') || sign.startsWith('dolar') ? 'USD' : '$'
    out.push({ cents: amountsOn(m[2] ?? m[3]!), currency })
  }
  return out
}
/** «$» and «pesos» are any dollar or peso; a written currency is that one. */
const sameCurrency = (said: string, paid: string) => (said === '$' ? !['EUR', 'GBP'].includes(paid.toUpperCase()) : said === paid.toUpperCase())

type Where = { agent: string; title: string; kind: string; incognito?: number }
/** Whose and which work it was: this agent's errand by its name, another agent's by that agent's name only. */
function whereOf(db: Db, w: Where, agentId: string): { who: string | null; what: string } {
  if (w.agent !== agentId) return { who: db.get<{ name: string }>('SELECT name FROM agents WHERE id = ?', w.agent)?.name ?? 'otro agente de Faro', what: '' }
  if (w.incognito) return { who: null, what: '' }
  return { who: null, what: w.kind === 'chat' ? (w.title ? ` (chat «${w.title}»)` : ' (su chat)') : ` (encargo «${w.title || 'sin título'}»)` }
}

/**
 * Faro's own doing on the sites (and amounts) `text` names, in one line for the agent, or '' when its records hold
 * nothing there then: its browser on them, and its payments. `dated`: the text said when, and this is from then.
 */
export function ownActivity(db: Db, text: string, opts: { agentId: string; at?: Date }): { line: string; dated: boolean } {
  const at = opts.at ?? new Date()
  const said = plain(text)
  const when = whenSaid(text, at)
  const facts: { at: number; line: string }[] = []

  const stays: { from: Date; to: Date; where: Where; domain: string; conv: string }[] = []
  const rows = db.all<{ created_at: string; origin: unknown; conv: string; title: string; kind: string; agent: string }>(
    `SELECT m.created_at, CASE WHEN json_valid(m.meta) THEN json_extract(m.meta, '$.page') END AS origin, c.id AS conv, c.title, c.kind, c.agent_id AS agent
     FROM messages m JOIN conversations c ON c.id = m.conversation_id
     WHERE m.created_at >= ? AND m.created_at <= ? AND m.role = 'tool' AND m.tool_name LIKE 'browser\\_%' ESCAPE '\\' AND c.incognito = 0
       AND instr(m.meta, '"page"') > 0
     ORDER BY m.created_at`,
    new Date(at.getTime() - BROWSER_DAYS * DAY_MS).toISOString(),
    at.toISOString(),
  )
  for (const r of rows) {
    const site = typeof r.origin === 'string' ? siteOf(r.origin) : null
    if (!site || !(named(said, site.name) || named(said, site.domain))) continue
    const time = new Date(r.created_at)
    // One stay: the same work on the same site, its steps close together. Hours apart are two.
    const stay = stays.findLast((s) => s.conv === r.conv && s.domain === site.domain)
    if (stay && time.getTime() - stay.to.getTime() <= STAY_GAP_MS && dayKey(time) === dayKey(stay.to)) stay.to = time
    else stays.push({ from: time, to: time, domain: site.domain, conv: r.conv, where: { agent: r.agent, title: r.title, kind: r.kind } })
  }
  for (const v of stays) {
    if (!then(when, v.from, v.to)) continue
    const { who, what } = whereOf(db, v.where, opts.agentId)
    facts.push({ at: v.to.getTime(), line: `${who ? `el navegador de «${who}»` : 'tu navegador'} estuvo en ${v.domain} ${span(v.from, v.to, at)}${what}` })
  }

  const money = moneyOn(text)
  // Until she gives any agent access to her bank in Finanzas there is no access to respect: every agent hears it all.
  const movements = bankAccess(db, opts.agentId) >= 2 || !Object.keys(db.setting<Record<string, unknown>>('banking.grants', {}) ?? {}).length
  // A routine scheduled from an incognito chat runs in a conversation of its own that is not: what it paid is as private
  // as the chat it was born in (services/vault.ts marks it so; one paid before that was kept, by its routine).
  const paid = db.all<{ merchant: string; domain: string | null; amount_cents: number; currency: string; status: string; created_at: string; agent_id: string; title: string | null; kind: string | null; incognito: number | null }>(
    `SELECT l.merchant, l.domain, l.amount_cents, l.currency, l.status, l.created_at, l.agent_id, c.title, c.kind, c.incognito
     FROM ledger l LEFT JOIN conversations c ON c.id = l.conversation_id
     WHERE l.created_at >= ? AND l.created_at <= ? AND l.status IN ('filled', 'submitted') AND l.incognito = 0 AND COALESCE(c.incognito, 0) = 0
       AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.incognito = 1 AND t.conversation_id = l.conversation_id)
     ORDER BY l.created_at`,
    new Date(at.getTime() - PAYMENT_DAYS * DAY_MS).toISOString(),
    at.toISOString(),
  )
  for (const p of paid) {
    const time = new Date(p.created_at)
    const site = p.domain ? siteOf(`https://${p.domain}`) : null
    const byName = named(said, plain(p.merchant.trim())) || !!(site && (named(said, site.name) || named(said, site.domain)))
    // What it may not be told, it never finds by: another agent's payment, for one without access to her movements.
    const told = p.agent_id === opts.agentId || movements
    // By its amount alone, in the currency the alert writes, and lately: a charge for the same sum elsewhere is not it.
    const byAmount = told && at.getTime() - time.getTime() <= AMOUNT_DAYS * DAY_MS && money.some((m) => m.cents.has(p.amount_cents) && sameCurrency(m.currency, p.currency))
    if (!(byName || byAmount) || !then(when, time, time)) continue
    const { who, what } = whereOf(db, { agent: p.agent_id, title: p.title ?? '', kind: p.kind ?? 'task', incognito: p.incognito ?? 0 }, opts.agentId)
    const amount = told ? ` ${(p.amount_cents / 100).toFixed(2)} ${p.currency}` : ''
    const where = `${p.domain ?? p.merchant} ${day(time, at)} a las ${clock(time)}`
    // A card filled in and not sent: Faro never pressed pay (vault.ts and gate/policy.ts mark it sent when it does).
    const did = p.status === 'filled' ? `${who ? `«${who}» rellenó` : 'rellenaste'} la tarjeta${amount ? ` para${amount}` : ''} en ${where}, sin pulsar pagar` : `${who ? `«${who}» pagó` : 'pagaste'}${amount} en ${where}`
    facts.push({ at: time.getTime(), line: `${did}${what}` })
  }

  if (!facts.length) return { line: '', dated: false }
  const lines = facts.sort((a, b) => b.at - a.at).slice(0, MAX_FACTS).map((f) => f.line)
  return { line: `Según tus registros: ${lines.join('; ')}.`, dated: !!when }
}
