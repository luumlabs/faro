import type { NumberFormat, ValueFormat } from './types.ts'
import { locale as uiLocale } from '../../../i18n/index.ts'

/*
 * Numbers and dates the way the person reads them (locale `es` by default: «1234,50 €», «12.345», «25 %»,
 * «5 nov»). The scale and path math of the drawn charts is in geometry.ts.
 */

const cache = new Map<string, Intl.NumberFormat>()
function nf(locale: string, o: Intl.NumberFormatOptions): Intl.NumberFormat {
  const k = `${locale}|${JSON.stringify(o)}`
  let f = cache.get(k)
  if (!f) {
    try {
      f = new Intl.NumberFormat(locale, o)
    } catch {
      f = new Intl.NumberFormat(uiLocale, o.style === 'currency' ? { ...o, currency: 'EUR' } : o)
    }
    cache.set(k, f)
  }
  return f
}

export interface FormatOptions {
  /** Short form for axes and tight spots: 12,3 mil · 1,2 M. */
  compact?: boolean
  /** +12 % / −3 (deltas). */
  signed?: boolean
  /** Where the short form starts (10 000 by default). */
  compactFrom?: number
}

/** Decimals that read naturally for the size of the number. */
function autoDecimals(v: number): number {
  const a = Math.abs(v)
  if (a === 0 || Number.isInteger(v) || a >= 100) return 0
  if (a >= 1) return 1
  return 2
}

export function formatValue(v: number | null | undefined, f: ValueFormat | undefined, locale: string, o: FormatOptions = {}): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  const format: NumberFormat = f?.format ?? 'number'
  const sign: Intl.NumberFormatOptions = o.signed ? { signDisplay: 'exceptZero' } : {}
  const compact = (o.compact || format === 'compact') && Math.abs(v) >= (o.compactFrom ?? 10_000)
  const unit = f?.unit ? ` ${f.unit}` : ''
  switch (format) {
    case 'currency': {
      const currency = f?.currency ?? 'EUR'
      if (compact) return nf(locale, { style: 'currency', currency, notation: 'compact', maximumFractionDigits: 1, ...sign }).format(v)
      // Cents only when there are cents: «88 €», «412,50 €», «1234,56 €».
      const d = f?.decimals ?? (Number.isInteger(v) ? 0 : 2)
      return nf(locale, { style: 'currency', currency, minimumFractionDigits: d, maximumFractionDigits: d, ...sign }).format(v)
    }
    case 'percent': {
      const d = f?.decimals ?? (Math.abs(v) < 10 && !Number.isInteger(v) ? 1 : 0)
      return nf(locale, { style: 'percent', minimumFractionDigits: 0, maximumFractionDigits: d, ...sign }).format(v / 100)
    }
    case 'integer':
      return (compact ? nf(locale, { notation: 'compact', maximumFractionDigits: 1, ...sign }) : nf(locale, { maximumFractionDigits: 0, ...sign })).format(v) + unit
    case 'decimal': {
      const d = f?.decimals ?? 2
      return (compact ? nf(locale, { notation: 'compact', maximumFractionDigits: 1, ...sign }) : nf(locale, { minimumFractionDigits: d, maximumFractionDigits: d, ...sign })).format(v) + unit
    }
    default:
      return (compact ? nf(locale, { notation: 'compact', maximumFractionDigits: 1, ...sign }) : nf(locale, { maximumFractionDigits: f?.decimals ?? autoDecimals(v), minimumFractionDigits: f?.decimals ?? 0, ...sign })).format(v) + unit
  }
}

/**
 * Tick labels for an axis: as many decimals as the step needs (4,25 not 4,3), whole currency units, and
 * the short form for every tick once the axis reaches ten thousand (2,5 mil · 5 mil · 7,5 mil · 10 mil).
 */
export function axisFormat(ticks: number[], f: ValueFormat | undefined, locale: string): (v: number) => string {
  const big = Math.max(0, ...ticks.map(Math.abs)) >= 10_000
  const dec = Math.min(3, Math.max(0, ...ticks.map((t) => (String(t).split('.')[1] ?? '').length)))
  const ff: ValueFormat = { ...f, decimals: dec }
  return (v: number) => formatValue(v, ff, locale, big ? { compact: true, compactFrom: 1000 } : {})
}

/** A share of a whole («12 %»), for pies, funnels and progress. */
export function formatShare(part: number, whole: number, locale: string): string {
  if (!whole) return '—'
  const p = (part / whole) * 100
  return nf(locale, { style: 'percent', maximumFractionDigits: p < 10 && p > 0 ? 1 : 0 }).format(p / 100)
}

// ── Dates ──

const ISO = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/

export function parseIso(s: string): { date: Date; precision: 'year' | 'month' | 'day' } | undefined {
  const m = ISO.exec(s.trim())
  if (!m) return undefined
  const [, y, mo, d] = m
  const date = new Date(Number(y), mo ? Number(mo) - 1 : 0, d ? Number(d) : 1)
  if (Number.isNaN(date.getTime())) return undefined
  return { date, precision: d ? 'day' : mo ? 'month' : 'year' }
}

const dfCache = new Map<string, Intl.DateTimeFormat>()
export function df(locale: string, o: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const k = `${locale}|${JSON.stringify(o)}`
  let f = dfCache.get(k)
  if (!f) {
    try {
      f = new Intl.DateTimeFormat(locale, o)
    } catch {
      f = new Intl.DateTimeFormat(uiLocale, o)
    }
    dfCache.set(k, f)
  }
  return f
}

const clean = (s: string) => s.replace(/\.(?=\s|$)/g, '')

const calendarWords = new Map<string, Set<string>>()

/** A sequence of dates, weekdays, months or quarters keeps its time axis when the column gets narrow. */
export function temporalCategories(labels: string[], locale: string): boolean {
  let words = calendarWords.get(locale)
  if (!words) {
    words = new Set<string>()
    for (const lang of new Set([locale, 'en', 'es'])) {
      for (const length of ['short', 'long'] as const) {
        const months = df(lang, { month: length, timeZone: 'UTC' })
        const days = df(lang, { weekday: length, timeZone: 'UTC' })
        for (let i = 0; i < 12; i++) words.add(clean(months.format(Date.UTC(2024, i, 1))).toLowerCase())
        for (let i = 0; i < 7; i++) words.add(clean(days.format(Date.UTC(2024, 0, i + 1))).toLowerCase())
      }
    }
    calendarWords.set(locale, words)
  }
  return labels.length > 0 && labels.every((label) => {
    const s = clean(label.trim().toLowerCase())
    return ISO.test(s) || /^(?:[qt][1-4](?:[ -]\d{4})?|\d{4}[ -][qt][1-4])$/.test(s) || words.has(s.replace(/\s+(?:de\s+)?\d{4}$/, ''))
  })
}

/** "5 nov" · "nov 2026" · "2026"; anything that is not an ISO date stays as written. */
export function formatDateLabel(s: string, locale: string, style: 'short' | 'long' = 'short', withYear = false): string {
  const p = parseIso(s)
  if (!p) return s
  if (p.precision === 'year') return String(p.date.getFullYear())
  if (p.precision === 'month') return clean(df(locale, { month: style === 'long' ? 'long' : 'short', year: withYear || style === 'long' ? 'numeric' : undefined }).format(p.date))
  return clean(df(locale, { day: 'numeric', month: style === 'long' ? 'long' : 'short', year: withYear ? 'numeric' : undefined, weekday: style === 'long' ? 'long' : undefined }).format(p.date))
}

/** Category labels that are all ISO dates read as dates (with the year only when it changes). */
export function categoryLabels(labels: string[], locale: string): string[] {
  if (!labels.length || !labels.every((l) => ISO.test(l))) return labels
  const years = new Set(labels.map((l) => l.slice(0, 4)))
  return labels.map((l) => formatDateLabel(l, locale, 'short', years.size > 1 && /^\d{4}-\d{2}$/.test(l)))
}
