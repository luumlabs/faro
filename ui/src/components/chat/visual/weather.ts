import { t, type Key } from '../../../i18n/index.ts'
import { df, formatDateLabel, formatValue, parseIso } from './format.ts'
import type { Sky, WeatherChart } from './types.ts'

/*
 * The weather's days as chat/Weather.tsx draws them (the server read them: server/src/tools/visual-schema.ts
 * readWeather): each day's name (the agent's word, else the weekday of its date), its sky, its degrees as she reads
 * them («18°», «18,5°») and the sentence a screen reader says for it, in words: «Lunes: lluvia, 18° de máxima y 12°
 * de mínima.» Pure; every word comes out as text. Its words are in the `visual` catalog.
 */

export const SKIES: readonly Sky[] = ['sun', 'partly', 'cloud', 'rain', 'storm', 'snow', 'fog', 'wind']

const SKY_WORDS: Record<Sky, Key> = {
  sun: 'visual.cieloSol',
  partly: 'visual.cieloSolYNubes',
  cloud: 'visual.cieloNublado',
  rain: 'visual.cieloLluvia',
  storm: 'visual.cieloTormenta',
  snow: 'visual.cieloNieve',
  fog: 'visual.cieloNiebla',
  wind: 'visual.cieloViento',
}

/** The sky in her words («lluvia»). */
export const skyWords = (sky: Sky) => t(SKY_WORDS[sky])

export interface Day {
  /** Its name: the agent's word, else the weekday of its date («Lunes»). */
  name: string
  /** Its name short («Mié», «Wed»), for a narrow column: only when its name is a weekday. */
  short?: string
  /** Its date, short («24 nov»), when it has one. */
  when?: string
  sky: Sky
  /** The degrees as she reads them in a sentence or a table: «22°», «68 °F». */
  high?: string
  low?: string
  /**
   * The degrees as the drawing writes them: the unit once, on the first figure of all («68 °F», then «71°» and «54°»),
   * so that a week of rows keeps its room for the stretch between them.
   */
  shown: { high?: string; low?: string }
  note?: string
  /** What a screen reader says for it, in words. */
  said: string
  /** Where its low and its high stand between the coldest and the warmest of all the days (0…1), when it has both. */
  band?: { from: number; to: number }
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const words = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)

/** «22°», «−3°» (a true minus, as a degree is printed), «18,5°»: the visual's language decides the decimal sign; Fahrenheit says so. */
export function degrees(v: number, locale: string, unit?: 'C' | 'F'): string {
  return t(unit === 'F' ? 'visual.gradosF' : 'visual.grados', { n: formatValue(v, { decimals: Number.isInteger(v) ? 0 : 1 }, locale).replace(/^-/, '−') })
}

/** A name as it begins a line: «Lunes», «Mié». */
const capital = (s: string, locale: string) => s.charAt(0).toLocaleUpperCase(locale) + s.slice(1)
/** A word without its accents or its case, to know it however it was written: «Miércoles» is «miercoles». */
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

/** A language's week: each weekday's name, folded, to its short name («miercoles» → «Mié»). */
const weeks = new Map<string, Map<string, string>>()
function week(locale: string): Map<string, string> {
  let names = weeks.get(locale)
  if (!names) {
    names = new Map()
    // 23 November 2026 is a Monday: it and the six days after it are a week.
    for (let i = 0; i < 7; i++) {
      const day = new Date(2026, 10, 23 + i)
      names.set(fold(df(locale, { weekday: 'long' }).format(day)), capital(df(locale, { weekday: 'short' }).format(day).replace(/\.$/, ''), locale))
    }
    weeks.set(locale, names)
  }
  return names
}

/**
 * «Mié» for a day named «Miércoles»: in the visual's language, or in English, which the agent may write in either
 * way. Nothing for a name that is not a weekday («Hoy», «Mañana»): it is said whole.
 */
function shortOf(name: string, locale: string): string | undefined {
  const key = fold(name)
  return week(locale).get(key) ?? week('en').get(key)
}

/** «Lunes» from 2026-11-23, in the visual's language, with its first letter as a name begins. */
function weekday(date: string, locale: string): string | undefined {
  const p = parseIso(date)
  if (!p || p.precision !== 'day') return undefined
  return capital(df(locale, { weekday: 'long' }).format(p.date), locale)
}

export function weatherDays(c: WeatherChart, locale: string): Day[] {
  const raw = Array.isArray(c.days) ? c.days.filter((d) => d && SKIES.includes(d.sky)) : []
  const unit = c.unit === 'F' ? 'F' : undefined
  const all = raw.flatMap((d) => [d.high, d.low]).filter(finite)
  const cold = Math.min(...all)
  const warm = Math.max(...all)
  // The unit is written once, on the first figure drawn: the others are read against it.
  let unitShown = false
  const drawn = (v: number) => {
    const once = unitShown ? undefined : unit
    unitShown = true
    return degrees(v, locale, once)
  }
  return raw.slice(0, 7).flatMap((d): Day[] => {
    const date = words(d.date, 10)
    const name = words(d.label, 24) ?? (date ? weekday(date, locale) : undefined)
    if (!name) return []
    const day: Day = { name, sky: d.sky, shown: {}, said: '' }
    const short = shortOf(name, locale)
    if (short && short !== name) day.short = short
    if (date && parseIso(date)?.precision === 'day') day.when = formatDateLabel(date, locale, 'short')
    if (finite(d.high)) {
      day.high = degrees(d.high, locale, unit)
      day.shown.high = drawn(d.high)
    }
    if (finite(d.low)) {
      day.low = degrees(d.low, locale, unit)
      day.shown.low = drawn(d.low)
    }
    const note = words(d.note, 80)
    if (note) day.note = note
    if (finite(d.high) && finite(d.low) && warm > cold) day.band = { from: (d.low - cold) / (warm - cold), to: (d.high - cold) / (warm - cold) }
    const sky = skyWords(d.sky)
    const said = day.high && day.low ? t('visual.diaMaxMin', { day: name, sky, high: day.high, low: day.low }) : day.high ? t('visual.diaMax', { day: name, sky, high: day.high }) : day.low ? t('visual.diaMin', { day: name, sky, low: day.low }) : t('visual.diaCielo', { day: name, sky })
    day.said = note ? `${said} ${note}` : said
    return [day]
  })
}
