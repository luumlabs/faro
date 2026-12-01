import { df } from './format.ts'
import { fit, textWidth } from './geometry.ts'
import type { CalendarChart, CalendarEvent, Tone } from './types.ts'
import { clockText } from '../../../fmt.ts'
import { t as tx } from '../../../i18n/index.ts'

/*
 * The calendar sheet for `month`, `week` and `agenda` (chat/plot/Calendar.tsx): pure arithmetic, with UTC date math so
 * the time zone never shifts a day, down to 320 px, and joined to `<Explore>` by the day (month) or the thing (week,
 * agenda).
 *
 * A day is a line of hours, the hand of the Bitácora's day (styles/bitacora.css `.day`): the hour on the right of a
 * narrow column, a thread of ink going down (only where a day has several things for it to join) and a small drop of
 * paint for each thing, the title in sans and, under it, the place in small. A thing without an hour says «todo el día»
 * under its name and leaves the hour column empty. Days are headed by their name in serif, with their date, and
 * separated by air; a day with nothing keeps its name, faint, and days with nothing in a row are one line. Today is the
 * only day marked: by the ring of the light round its number, in the month and in a heading alike.
 *
 * The month is a sheet with a hairline between its weeks: the number of each day, a small blot of paint for each of its
 * things (up to three, then how many more) set right after the number, and, where a day has room, its first thing
 * written small. Whatever is written is written whole: where a title does not fit in the lines it has, it is not cut,
 * the day only counts it. Each week is as tall as its fullest day needs.
 *
 * The sheet's own caption («Noviembre de 2026») is only there when the piece's title does not already say it.
 */

export interface CalendarEventItem {
  i: number
  date: string
  /** «09:30–10:30», or «Todo el día»: what the ficha and the table say. */
  timeLabel: string
  /** The hour it starts, when it has one, and the hour it ends when that is after it, as her clock writes them. */
  start?: string
  end?: string
  title: string
  place?: string
  tone?: Tone
  raw: CalendarEvent
}

/** A day of the month: its number, a blot of paint for each of its things and, where there is room, its first one. */
export interface MonthCell {
  r: number
  c: number
  date: string | null
  day: number
  inMonth: boolean
  today: boolean
  events: CalendarEventItem[]
  x: number
  y: number
  w: number
  h: number
  /** Where the number is written, and the centre of it: the ring, the brush and the light take it. */
  num?: { x: number; base: number; anchor: 'start' | 'middle'; cx: number; cy: number; w: number }
  /** One blot for each of the first three things, in the tone of its thing; `more` counts the rest, written after them. */
  blots: { x: number; y: number; r: number; tone: number }[]
  more: number
  moreAt?: { x: number; base: number }
  /** Its first thing, when its title fits whole in the lines a day has (wide months only). */
  said?: { event: CalendarEventItem; lines: string[]; x: number; base: number; lead: number }
  /** Today's ring, drawn by hand round the number. */
  ring?: { cx: number; cy: number; r: number }
  /** The words that head the day when it is opened under the month: «Lunes», «23 de noviembre». */
  name?: string
  when?: string
}

export interface MonthCalendarLayout {
  kind: 'month'
  W: number
  H: number
  /** The sheet's own caption, only when the piece's title does not already say the month. */
  title?: string
  titleBase: number
  weekdays: string[]
  weekdayBase: number
  rows: number
  /** `ys`: where each week's hairline is (one more than weeks); a week is as tall as its fullest day. */
  grid: { x0: number; y0: number; cw: number; ys: number[] }
  cells: MonthCell[]
  compact: boolean
  /**
   * A phone's month with few things (`FEW_IN_MONTH` or fewer): they are written under the sheet as well, day by day, as
   * the agenda's lines (the day's name, the hour, the title), so what is due and when is read without a tap per day.
   */
  list?: { H: number; heads: DayHead[]; rows: CalendarRow[] }
}

/** Up to how many things a phone's month writes under its sheet. */
export const FEW_IN_MONTH = 6

/** The heading of a day: its name in serif, its date in sans, and what marks it. */
export interface DayHead {
  date: string
  name: string
  when: string
  today: boolean
  x: number
  base: number
  /** Nothing on it: its name is faint. Days with nothing in a row are one line: `span` is where the last of them is. */
  empty?: boolean
  span?: { name: string; when: string }
  /** What an empty day that is asked about, or a run of them, says after its name; at `quietAt` when there is no room beside it. */
  quiet?: string
  quietAt?: { x: number; base: number }
  /** The thread that joins its things (a hairline of ink; a day with one thing has none). */
  thread?: { x: number; y0: number; y1: number }
  /**
   * Today: the ring of the light round its number, as the month has it (one mark for today in every calendar, and the
   * ring a line of time and a plan give what is now). `at` and `len`: where the number is in `when`, for the drawing to
   * put the ring right on it once the letters are laid (chat/plot/Calendar.tsx); `cx` is the layout's own measure.
   */
  ring?: { cx: number; cy: number; r: number; at: number; len: number }
}

/** One thing of a day, on a line of hours or in a column of the week. */
export interface CalendarRow {
  i: number
  dayIndex: number
  event: CalendarEventItem
  /** The whole row: where a tap lands. */
  x: number
  y: number
  w: number
  h: number
  /** Where the words begin, and the baseline of the title's first line (the hour shares it in a list). */
  textX: number
  base: number
  /** The drop of paint on the thread. */
  dot: { x: number; y: number }
  /** The hour it starts (and ends): on the right of its column in a list, from the left above the title in a week's column. */
  hour?: { x: number; anchor: 'start' | 'end'; base: number; start: string; end?: string; endBase?: number; label?: string }
  /** The title whole, in as many lines as it needs; cut only past the most a row allows. */
  titleLines: string[]
  /** «todo el día», and the place, small under the title. */
  subLines: string[]
  subBase: number
  /** The leading of its lines: the title's and the place's. */
  lead: { title: number; sub: number }
  /** Where the light lands. */
  light: { x: number; y: number }
}

export interface WeekCalendarLayout {
  kind: 'week'
  W: number
  H: number
  /** The sheet's own caption, only when the piece's title does not already say both ends of the week. */
  title?: string
  titleBase: number
  stacked: boolean
  /** In seven columns, the size of the letters: the largest where no word is wider than its column. */
  type?: { title: number; sub: number; hour: number }
  /** A week with nothing in it is one quiet line, not seven. */
  empty?: { words: string; base: number }
  days: DayHead[]
  blocks: CalendarRow[]
}

export interface AgendaCalendarLayout {
  kind: 'agenda'
  W: number
  H: number
  /** An agenda with nothing in it is one quiet line, in Faro's words. */
  empty?: { words: string; base: number }
  groups: DayHead[]
  rows: CalendarRow[]
}

export type CalendarLayout = MonthCalendarLayout | WeekCalendarLayout | AgendaCalendarLayout

const r1 = (v: number) => Math.round(v * 10) / 10

/** The width from which a week is drawn as seven columns: a day then has room for a title. */
export const WEEK_COLUMNS_FROM = 640

/** The sizes the sheet is drawn in (the rules `pc-…` of styles/plot-paint.css): the layout measures with the same. */
const SIZE = { title: 15, place: 12.5, name: 17, when: 12.5, num: 12.5, said: 11.5, count: 11, hour: 12.5, hourEnd: 11.5 }
/** The leading of the lines of a row in a list: the title's and the place's. */
const LIST_LEAD = { title: 19, sub: 16 } as const
/** From the last line of a title to the place under it: room for the stroke that underlines a title she has picked. */
const PLACE_GAP = 20
/** A week's columns: the largest letters first; a smaller step only when a word would not fit its column. */
const COLUMN_TYPE = [
  { title: 13.5, sub: 12, hour: 12, lead: { title: 17, sub: 15 } },
  { title: 12.5, sub: 11.5, hour: 11.5, lead: { title: 16, sub: 14.5 } },
  { title: 11.5, sub: 11, hour: 11, lead: { title: 15, sub: 14 } },
] as const
/** The width of a digit of the day numbers, in em: they are written with tabular figures, so a «1» is as wide as an «8» (textWidth measures it narrow). */
const DIGIT = 0.58
/** A margin on the room a line has: the sans of the device is a little wider than the one measured. */
const SAFE = 0.96
/** The most lines a title takes in a list and in a column of the week, a place anywhere, and a day of the month. */
const TITLE_LINES = 4
const COLUMN_TITLE_LINES = 8
const PLACE_LINES = 3
const COLUMN_PLACE_LINES = 4
const CELL_LINES = 3
/** What a day of the month writes its first thing in: the size, the leading, and the room left at the right of a day. */
export const CELL_TYPE = { size: SIZE.said, lead: 13.5, gutter: 10 } as const
/** Empty at the right of every day of the month: the blots of one day are never near the number of the next. */
export const MONTH_GUTTER = 14

/** Parses `YYYY-MM-DD` as a strict UTC calendar date (round-trip checked so e.g. 2026-02-29 returns undefined). */
function utcDay(iso: string | undefined): Date | undefined {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return undefined
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number]
  if (m < 1 || m > 12 || d < 1 || d > 31) return undefined
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (Number.isNaN(dt.getTime())) return undefined
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return undefined
  return dt
}

/** Parses `YYYY-MM` or valid `YYYY-MM-DD` into `[year, month]` with strict month 1..12 validation. */
function yearMonth(iso: string | undefined): [number, number] | undefined {
  if (!iso) return undefined
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const dt = utcDay(iso)
    return dt ? [dt.getUTCFullYear(), dt.getUTCMonth() + 1] : undefined
  }
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(iso)
  if (!m) return undefined
  return [Number(m[1]), Number(m[2])]
}

/** Formats a UTC Date back to `YYYY-MM-DD`. */
function isoOf(d: Date): string {
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** Today where she is (not in UTC), as `YYYY-MM-DD`. */
export function localIso(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function capitalize(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s
}

/** A word without its accents and in lower case: where a title and the name of a month meet. */
const plainWord = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()

/** Whether `text` has `word` as a word of its own: «noviembre» in «Gastos de noviembre», not «mayo» in «mayor». */
function says(text: string, word: string, locale: string): boolean {
  // In English a month starts with a capital: «May» is a month, «may» is not.
  const [t, w] = /^en\b/i.test(locale) ? [text, capitalize(word)] : [plainWord(text), plainWord(word)]
  const literal = w.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
  return new RegExp(`(^|[^\\p{L}])${literal}($|[^\\p{L}])`, 'u').test(t)
}

/**
 * What of the sheet's own caption the title of the piece already says, so the same words are not written twice: `where`,
 * the month (for a week, both ends of it, with their day numbers) and `year`, a year she can take for granted: this one,
 * or the one the title writes.
 */
function titleSays(title: string | undefined, ends: Date[], today: string, locale: string, days: number[] = []): { where: boolean; year: boolean } {
  const text = title?.trim()
  if (!text) return { where: false, year: false }
  const month = df(locale, { month: 'long', timeZone: 'UTC' })
  const year = (d: Date) => d.getUTCFullYear()
  const numbers = new Set((text.match(/\d+/g) ?? []).map(Number))
  return {
    where: ends.every((d) => says(text, month.format(d), locale)) && days.every((n) => numbers.has(n)),
    year: ends.every((d) => String(year(d)) === today.slice(0, 4) || new RegExp(`(^|\\D)${year(d)}(\\D|$)`).test(text)),
  }
}

/**
 * Maps a calendar event tone to one of Faro's tones (styles/plot.css): ink for what is marked, sea for good, rose for
 * bad, sand for nothing in particular. The light is only for a warning, the thing that asks for her hand: it is the
 * tone of today's brush too, so a calendar full of marked things must not turn into one lit sheet.
 */
export function calTone(tone: Tone | undefined): number {
  if (tone === 'good') return 1
  if (tone === 'warning') return 2
  if (tone === 'bad') return 3
  if (tone === 'accent') return 0
  return 4
}

/** How wide an hour is written: its figures are tabular (each as wide as a «0»), the rest as the letter has it. */
const hourWidth = (s: string, size: number) => [...s].reduce((w, ch) => w + (/\d/.test(ch) ? DIGIT * size : textWidth(ch, size)), 0)

function readEvents(c: CalendarChart): CalendarEventItem[] {
  const raw = Array.isArray(c.events) ? c.events.filter((e) => e && typeof e.date === 'string' && typeof e.title === 'string') : []
  const sorted = [...raw].sort((a, b) => (a.date + (a.time ?? '')).localeCompare(b.date + (b.time ?? '')))
  return sorted.map((e, i) => {
    // As her clock writes hours (fmt.ts): «07:45» on a 24-hour clock, «7:45 a. m.» on a 12-hour one, as the Bitácora's day.
    // (A time that is not words, from a shape nobody expected, is written as it came, as it always was.)
    const words = (v: unknown) => (typeof v === 'string' ? clockText(v) : String(v))
    const start = e.time ? words(e.time) : undefined
    const end = e.time && e.end && e.end >= e.time ? words(e.end) : undefined
    return {
      i,
      date: e.date,
      timeLabel: start ? `${start}${end ? `–${end}` : ''}` : tx('chat.vTodoElDia'),
      start,
      end,
      title: e.title,
      place: e.place,
      tone: e.tone,
      raw: e,
    }
  })
}

/** The things of each day, by date. */
function byDay(events: CalendarEventItem[]): Map<string, CalendarEventItem[]> {
  const out = new Map<string, CalendarEventItem[]>()
  for (const e of events) {
    const arr = out.get(e.date)
    if (arr) arr.push(e)
    else out.set(e.date, [e])
  }
  return out
}

/** Localized weekday names starting Monday (Mon..Sun). */
function weekNames(locale: string, style: 'short' | 'long' = 'short'): string[] {
  // 2026-11-02 is a Monday in UTC.
  const fmt = df(locale, { weekday: style, timeZone: 'UTC' })
  return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(Date.UTC(2026, 10, 2 + i))).replace(/\.$/, ''))
}

/**
 * A text in at most `maxLines` lines of `room` px: filled line by line at the spaces, the way a paragraph is, so a short
 * word is not left alone on the last one. A word wider than a line is broken between its syllables, with a hyphen, the
 * way a printed column does it. Only past the last line is the text cut, with an ellipsis. The words keep their order.
 */
export function wrapLines(text: string, size: number, room: number, maxLines: number): string[] {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return []
  if (textWidth(clean, size) <= room) return [clean]
  const words = clean.split(' ')
  const lines: string[] = []
  let line = ''
  let k = 0
  while (k < words.length) {
    if (lines.length === maxLines - 1) {
      // The last line takes what is left, and is cut if that is more than it holds.
      lines.push(fit([line, ...words.slice(k)].filter(Boolean).join(' '), size, room))
      return unorphaned(lines, size, room)
    }
    const next = line ? `${line} ${words[k]}` : words[k]!
    if (textWidth(next, size) <= room) {
      line = next
      k++
    } else if (line) {
      lines.push(line)
      line = ''
    } else {
      // One word wider than the line: broken, and the line goes on from its last piece.
      const pieces = broken(words[k]!, size, room)
      const room4 = maxLines - 1 - lines.length
      for (const piece of pieces.slice(0, Math.min(pieces.length - 1, room4))) lines.push(piece.endsWith('-') ? piece : `${piece}-`)
      line = pieces.slice(Math.min(pieces.length - 1, room4)).join('')
      k++
    }
  }
  if (line) lines.push(line)
  return unorphaned(lines, size, room)
}

const VOWEL = /[aeiouáéíóúüAEIOUÁÉÍÓÚÜ]/
/** Pairs of consonants that stay together and go with the vowel after them (a-pre-tar, ha-blar). */
const CLUSTER = /^(?:[pbfgtcd][lr]|ch|ll|rr)$/i

/**
 * Whether a word may be divided between its letters `i - 1` and `i`, the way a Spanish syllable ends: a single consonant
 * goes with the vowel after it (se-gui), two consonants split (mien-to) unless they are a pair that stays together, and
 * then the pair goes with its vowel (ha-blar). Never inside a diphthong.
 */
function syllableBreak(word: string, i: number): boolean {
  const [a, b, c] = [word[i - 1]!, word[i]!, word[i + 1]]
  if (VOWEL.test(b)) return false
  if (VOWEL.test(a)) return !!c && (VOWEL.test(c) || CLUSTER.test(b + c))
  return !CLUSTER.test(a + b)
}

/**
 * The pieces of a word wider than a line, so that each one with its hyphen fits: broken where a syllable ends when there
 * is such a place near the end of the line (or, failing that, after a vowel and before a consonant), and never leaving
 * one letter alone.
 */
function broken(word: string, size: number, room: number): string[] {
  const dash = textWidth('-', size)
  const out: string[] = []
  let rest = word
  while (rest.length > 1 && textWidth(rest, size) > room) {
    let n = Math.min(rest.length - 1, Math.max(1, rest.length - 2))
    while (n > 1 && textWidth(rest.slice(0, n), size) + dash > room) n--
    const lowest = Math.max(2, n - 6)
    let at = 0
    for (let i = n; i >= lowest && !at; i--) if (syllableBreak(rest, i)) at = i
    for (let i = n; i >= lowest && !at; i--) if (VOWEL.test(rest[i - 1]!) && !VOWEL.test(rest[i]!)) at = i
    out.push(rest.slice(0, at || n))
    rest = rest.slice(at || n)
  }
  out.push(rest)
  return out
}

/** An orphan (a short word alone on the last line) takes the word before it with it, when that fits and nothing is cut. */
function unorphaned(lines: string[], size: number, room: number): string[] {
  if (lines.length < 2 || lines.some((l) => l.endsWith('…'))) return lines
  const last = lines[lines.length - 1]!
  const before = lines[lines.length - 2]!.split(' ')
  if (last.includes(' ') || before.length < 3 || lines[lines.length - 2]!.endsWith('-') || textWidth(last, size) >= room * 0.3) return lines
  const moved = before.pop()!
  if (textWidth(`${moved} ${last}`, size) > room) return lines
  return [...lines.slice(0, -2), before.join(' '), `${moved} ${last}`]
}

/**
 * A text whole in at most `maxLines` lines of `room` px (a word wider than a line is broken between its syllables), or
 * nothing when it does not fit: for where a title is written or not at all, never cut.
 */
export function wrapWhole(text: string, size: number, room: number, maxLines: number): string[] | undefined {
  // Asked one line more than allowed, the text is cut only on that one: it fits when it does not get there.
  const lines = wrapLines(text, size, room, maxLines + 1)
  if (!lines.length || lines.length > maxLines || lines.some((l) => textWidth(l, size) > room + 0.01)) return undefined
  return lines
}

/** «todo el día», and the place: what is written small under a title. */
function subWords(ev: CalendarEventItem): string {
  return [ev.start ? '' : tx('visual.todoElDia'), ev.place ?? ''].filter(Boolean).join(' · ')
}

/** The width of a word in the serif of the headings (a little wider than the sans: it only sizes the brush). */
const serifWidth = (s: string, size: number) => textWidth(s, size) * 1.06

/** The air a ringed number keeps from what is written before and after it, so the ring touches no letter: px. */
export const RING_AIR = { alone: 10, after: 3, then: 4 } as const

/**
 * Today's ring in a heading, round the day's number where `when` writes it («23», «1 dic», «23 de noviembre», «November
 * 23»), after the name and its air (a little more than the 7 px of any other heading, and as much after it, so the ring
 * touches no letter: `RING_AIR`); nothing when `when` does not write the number.
 */
function headRing(name: string, when: string, date: string, x: number, base: number): DayHead['ring'] {
  const digits = String(Number(date.slice(8, 10)))
  const hit = new RegExp(`(^|\\D)(${digits})(\\D|$)`).exec(when)
  if (!hit) return undefined
  const at = hit.index + hit[1]!.length
  const w = digits.length * DIGIT * SIZE.when
  const before = when.slice(0, at)
  const x0 = x + serifWidth(name, SIZE.name) + (before ? 7 + textWidth(before, SIZE.when) + RING_AIR.after : RING_AIR.alone)
  return { cx: r1(x0 + w / 2), cy: r1(base - 4.5), r: r1(Math.max(10, w / 2 + 4.5)), at, len: digits.length }
}

// ── A day as a line of hours (the week as a list, the agenda) ────────────────────────────────────────────

interface Day {
  date: string
  name: string
  when: string
  today: boolean
  events: CalendarEventItem[]
  /** The name as a sentence writes it («jueves» in Spanish): where a run of days with nothing ends. */
  plain?: string
  /** Days with nothing in a row are one line: this day is the first, and the last is here. */
  to?: { name: string; when: string }
  /** A day with nothing says so after its name only when it is asked about or stands for several; a lone one keeps its name, faint. */
  says?: boolean
}

/** Days with nothing in a row (but today, which keeps its own marked line) are one: «Jueves 26 – domingo 29». */
function runsOfNothing(days: Day[]): Day[] {
  const out: Day[] = []
  const idle = (d: Day | undefined): d is Day => !!d && !d.events.length && !d.today
  for (const day of days) {
    const last = out[out.length - 1]
    if (idle(day) && idle(last)) {
      last.to = { name: day.plain ?? day.name, when: day.when }
      last.says = true
    } else out.push({ ...day })
  }
  return out
}

/**
 * The days, one under another, each headed by its name and, under it, a line of hours: the hour on the right of a
 * narrow column, the thread and its drops of paint, the words. Everything a row needs to be drawn and found.
 */
function lineOfHours(days: Day[], W: number, top: number): { heads: DayHead[]; rows: CalendarRow[]; bottom: number } {
  // The column of hours is as wide as its widest hour: «10:05 a. m.» on a 12-hour clock takes more than «10:05».
  const widest = Math.max(0, ...days.flatMap((d) => d.events.map((e) => Math.max(e.start ? hourWidth(e.start, SIZE.hour) : 0, e.end ? hourWidth(e.end, SIZE.hourEnd) : 0))))
  const hourX = Math.max(W < 360 ? 40 : 44, Math.ceil(widest / SAFE) + 2)
  const threadX = hourX + 12
  const textX = hourX + 26
  const room = Math.max(60, W - textX - 2) * SAFE
  const quiet = tx('visual.nadaApuntado')
  const heads: DayHead[] = []
  const rows: CalendarRow[] = []
  let y = top
  days.forEach((day, d) => {
    if (d) y += 18
    const base = y + 17
    const head: DayHead = { date: day.date, name: day.name, when: day.when, today: day.today, x: 0, base }
    if (day.today) head.ring = headRing(day.name, day.when, day.date, 0, base)
    heads.push(head)
    y = base + 4
    if (!day.events.length) {
      head.empty = true
      if (day.to) head.span = day.to
      if (day.says) {
        head.quiet = quiet
        // Beside the name when it fits, and under it when it does not.
        const line = serifWidth(day.name, SIZE.name) + 7 + textWidth(day.when, SIZE.when) + (day.to ? 7 + serifWidth(`– ${day.to.name}`, SIZE.name) + 7 + textWidth(day.to.when, SIZE.when) : 0) + 14 + textWidth(quiet, SIZE.when)
        if (line > W - 4) {
          head.quietAt = { x: 0, base: base + 19 }
          y = base + 23
        }
      }
      return
    }
    const mine: CalendarRow[] = []
    for (const ev of day.events) {
      const titleLines = wrapLines(ev.title, SIZE.title, room, TITLE_LINES)
      if (!titleLines.length) titleLines.push('')
      const subLines = wrapLines(subWords(ev), SIZE.place, room, PLACE_LINES)
      const first = y + 25
      const lastTitle = first + (titleLines.length - 1) * LIST_LEAD.title
      const subBase = lastTitle + PLACE_GAP
      const lastSub = subLines.length ? subBase + (subLines.length - 1) * LIST_LEAD.sub : lastTitle
      const endBase = ev.end ? first + 15 : undefined
      const bottom = Math.max(lastSub + (subLines.length ? 5 : 4) + 11, endBase ? endBase + 12 : 0)
      const h = Math.max(44, Math.ceil(bottom - y))
      const row: CalendarRow = {
        i: rows.length,
        dayIndex: d,
        event: ev,
        x: 0,
        y: r1(y),
        w: W,
        h,
        textX,
        base: r1(first),
        dot: { x: threadX, y: r1(first - 5) },
        hour: ev.start ? { x: hourX, anchor: 'end', base: r1(first), start: ev.start, end: ev.end, endBase: endBase && r1(endBase) } : undefined,
        titleLines,
        subLines,
        subBase: r1(subBase),
        lead: LIST_LEAD,
        light: { x: threadX, y: r1(first - 5) },
      }
      rows.push(row)
      mine.push(row)
      y += h
    }
    // The thread is what joins things: a day with one has only its drop.
    if (mine.length > 1) head.thread = { x: threadX, y0: r1(mine[0]!.dot.y - 4), y1: r1(mine[mine.length - 1]!.dot.y + 14) }
  })
  return { heads, rows, bottom: y }
}

function layoutAgenda(events: CalendarEventItem[], W: number, locale: string, today: string): AgendaCalendarLayout {
  const weekday = df(locale, { weekday: 'long', timeZone: 'UTC' })
  const years = new Set(events.map((e) => e.date.slice(0, 4)))
  const date = (withYear: boolean) => df(locale, { day: 'numeric', month: 'long', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC' })
  const days: Day[] = []
  for (const [iso, evs] of byDay(events)) {
    const dt = utcDay(iso)
    days.push({ date: iso, name: dt ? capitalize(weekday.format(dt)) : iso, when: dt ? date(years.size > 1).format(dt) : '', today: iso === today, events: evs })
  }
  if (!days.length) return { kind: 'agenda', W, H: 32, empty: { words: tx('visual.agendaVacia'), base: 22 }, groups: [], rows: [] }
  const { heads, rows, bottom } = lineOfHours(days, W, 4)
  return { kind: 'agenda', W, H: Math.max(60, Math.ceil(bottom + 6)), groups: heads, rows }
}

// ── The week ─────────────────────────────────────────────────────────────────────────────────────────────

function layoutWeek(c: CalendarChart, events: CalendarEventItem[], W: number, locale: string, today: string): WeekCalendarLayout {
  const firstEventDay = events.map((e) => utcDay(e.date)).find((d): d is Date => !!d)
  const anchor = utcDay(c.start) ?? firstEventDay ?? new Date(Date.UTC(2026, 10, 2))
  const offset = (anchor.getUTCDay() + 6) % 7
  const monday = new Date(anchor.getTime() - offset * 86_400_000)
  const dates = Array.from({ length: 7 }, (_, i) => new Date(monday.getTime() + i * 86_400_000))
  const isos = dates.map(isoOf)
  const rangeFmt = df(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' })
  const range = (dt: Date) => rangeFmt.format(dt).replace(/\.$/, '')
  const [from, to] = [dates[0]!, dates[6]!]
  const years = [from.getUTCFullYear(), to.getUTCFullYear()]
  // The sheet's own caption: all of it, or only the year when the title of the piece says the week but not the year, or
  // none when the title says it all.
  const titled = titleSays(c.title, [from, to], today, locale, [from.getUTCDate(), to.getUTCDate()])
  const span = years[0] === years[1] ? `${years[0]}` : `${years[0]} – ${years[1]}`
  const title = titled.where ? (titled.year ? undefined : span) : years[0] === years[1] ? `${range(from)} – ${range(to)} ${years[0]}` : `${range(from)} ${years[0]} – ${range(to)} ${years[1]}`
  const mine = byDay(events)
  const plain = weekNames(locale, 'long')
  const names = plain.map(capitalize)
  // The day's number, and the month too on the first of one: «Martes 1 dic».
  const when = (dt: Date) => (dt.getUTCDate() === 1 ? range(dt) : String(dt.getUTCDate()))

  if (!isos.some((iso) => mine.has(iso))) {
    return { kind: 'week', W, H: title ? 56 : 32, title, titleBase: 16, stacked: W < WEEK_COLUMNS_FROM, empty: { words: tx('visual.semanaVacia'), base: title ? 44 : 22 }, days: [], blocks: [] }
  }

  if (W < WEEK_COLUMNS_FROM) {
    const days: Day[] = dates.map((dt, d) => ({ date: isos[d]!, name: names[d]!, plain: plain[d]!, when: when(dt), today: isos[d] === today, events: mine.get(isos[d]!) ?? [] }))
    const { heads, rows, bottom } = lineOfHours(runsOfNothing(days), W, title ? 28 : 4)
    return { kind: 'week', W, H: Math.ceil(bottom + 6), title, titleBase: 16, stacked: true, days: heads, blocks: rows }
  }

  // Seven columns, each with its own thread: the hour above its title, the title in as many lines as it needs.
  const cw = W / 7
  const short = weekNames(locale, 'short').map(capitalize)
  const whole = names.every((n, d) => serifWidth(n, SIZE.name) + 7 + textWidth(when(dates[d]!), SIZE.when) <= cw - 10)
  const textX = 14
  const room = (cw - textX - 6) * SAFE
  // The letters are the largest at which no word of the week is wider than its column: a word is never cut for want of room.
  const wordsOf = (text: string) => text.split(/\s+/).filter((w) => w && w !== '·')
  const longest = (pick: (e: CalendarEventItem) => string, size: number) => Math.max(0, ...events.flatMap((e) => wordsOf(pick(e)).map((w) => textWidth(w, size))))
  const type = COLUMN_TYPE.find((t) => longest((e) => e.title, t.title) <= room && longest(subWords, t.sub) <= room) ?? COLUMN_TYPE[COLUMN_TYPE.length - 1]!
  const headBase = title ? 46 : 20
  const heads: DayHead[] = []
  const blocks: CalendarRow[] = []
  let tallest = headBase + 28
  dates.forEach((dt, d) => {
    const x0 = r1(d * cw)
    const evs = mine.get(isos[d]!) ?? []
    const name = whole ? names[d]! : short[d]!
    const head: DayHead = { date: isos[d]!, name, when: when(dt), today: isos[d] === today, x: r1(x0 + 2), base: headBase }
    if (head.today) head.ring = headRing(name, head.when, head.date, head.x, headBase)
    // A column with nothing is left as it is, with its name faint: there is no line of days beside it to join.
    if (!evs.length) head.empty = true
    let y = headBase + 8
    const mineRows: CalendarRow[] = []
    for (const ev of evs) {
      const label = ev.start ? (textWidth(ev.timeLabel, type.hour) <= room ? ev.timeLabel : ev.start) : undefined
      const titleLines = wrapLines(ev.title, type.title, room, COLUMN_TITLE_LINES)
      if (!titleLines.length) titleLines.push('')
      const subLines = wrapLines(subWords(ev), type.sub, room, COLUMN_PLACE_LINES)
      const timeBase = y + 19
      const first = ev.start ? timeBase + type.lead.title : y + 20
      const lastTitle = first + (titleLines.length - 1) * type.lead.title
      const subBase = lastTitle + type.lead.title + 3
      const lastSub = subLines.length ? subBase + (subLines.length - 1) * type.lead.sub : lastTitle
      const h = Math.ceil(lastSub + (subLines.length ? 5 : 4) + 10 - y)
      const dotY = ev.start ? timeBase - 4 : first - 4.5
      const row: CalendarRow = {
        i: blocks.length,
        dayIndex: d,
        event: ev,
        x: x0,
        y: r1(y),
        w: r1(cw),
        h,
        textX: r1(x0 + textX),
        base: r1(first),
        dot: { x: r1(x0 + 5), y: r1(dotY) },
        hour: ev.start ? { x: r1(x0 + textX), anchor: 'start', base: r1(timeBase), start: ev.start, label } : undefined,
        titleLines,
        subLines,
        subBase: r1(subBase),
        lead: type.lead,
        light: { x: r1(x0 + 5), y: r1(dotY) },
      }
      blocks.push(row)
      mineRows.push(row)
      y += h
    }
    // The thread is what joins things: a column with one has only its drop.
    if (mineRows.length > 1) head.thread = { x: r1(x0 + 5), y0: r1(mineRows[0]!.dot.y - 4), y1: r1(mineRows[mineRows.length - 1]!.dot.y + 14) }
    tallest = Math.max(tallest, y)
    heads.push(head)
  })
  return { kind: 'week', W, H: Math.ceil(tallest + 6), title, titleBase: 16, stacked: false, type: { title: type.title, sub: type.sub, hour: type.hour }, days: heads, blocks }
}

// ── The month ────────────────────────────────────────────────────────────────────────────────────────────

/**
 * What of a day's `n` things fits in `room` px: up to three blots, as large as the room lets them be (radius 3 to 3.9,
 * with air between them, at most `maxGap` apart), and the count of the rest, `moreW` wide with its air. When three
 * blots and a count do not fit even at the smallest, fewer blots are drawn and the count says the rest: nothing is ever
 * drawn over anything.
 */
function fitDrops(n: number, room: number, maxGap: number): { shown: number; br: number; gap: number; moreW: number } {
  for (let shown = Math.min(3, n); shown > 0; shown--) {
    const moreW = n > shown ? textWidth(`+${n - shown}`, SIZE.count) + 4 : 0
    const avail = room - moreW
    if (avail < 6 * shown + 0.8 * (shown - 1)) continue
    const br = Math.min(3.9, (avail - 0.8 * (shown - 1)) / (2 * shown))
    return { shown, br, gap: shown > 1 ? Math.min(maxGap, (avail - 2 * br) / (shown - 1)) : 0, moreW }
  }
  return { shown: 0, br: 0, gap: 0, moreW: n ? textWidth(`+${n}`, SIZE.count) + 4 : 0 }
}

function layoutMonth(c: CalendarChart, events: CalendarEventItem[], W: number, locale: string, today: string): MonthCalendarLayout {
  const firstEventMonth = events.map((e) => yearMonth(e.date)).find((ym): ym is [number, number] => !!ym)
  const [year, month] = yearMonth(c.start) ?? firstEventMonth ?? [2026, 11]
  const first = new Date(Date.UTC(year, month - 1, 1))
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  // Monday = 0 .. Sunday = 6
  const lead = (first.getUTCDay() + 6) % 7
  const totalSlots = lead + daysInMonth
  const rows = Math.max(4, Math.ceil(totalSlots / 7))
  const mine = byDay(events)
  const dateOf = (n: number) => `${year}-${String(month).padStart(2, '0')}-${String(n).padStart(2, '0')}`

  // The sheet's own caption: all of it, or only the year when the title of the piece says the month but not the year, or
  // none when the title says it all.
  const titled = titleSays(c.title, [first], today, locale)
  const title = titled.where ? (titled.year ? undefined : String(year)) : capitalize(df(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(first))
  const weekdays = weekNames(locale)
  const weekday = df(locale, { weekday: 'long', timeZone: 'UTC' })
  const longDate = df(locale, { day: 'numeric', month: 'long', timeZone: 'UTC' })
  // A phone's month: the number of each day, and under it a blot for each thing. From 520 px a day has room for its
  // number, its blots and its count on one line, and to write.
  const compact = W < 520
  const headerH = title ? 50 : 22
  const cw = W / 7
  const pad = 8
  const room = (cw - pad - CELL_TYPE.gutter) * SAFE

  // What a wide day writes: its first thing, whole, in at most three lines (a long word broken between syllables); or nothing.
  const said = new Map<string, { event: CalendarEventItem; lines: string[] }>()
  if (!compact) {
    for (const [date, evs] of mine) {
      const lines = wrapWhole(evs[0]!.title, CELL_TYPE.size, room, CELL_LINES)
      if (lines) said.set(date, { event: evs[0]!, lines })
    }
  }
  // Each week is as tall as its fullest day needs: the number, and under it the lines of its first thing.
  const rowH = Array.from({ length: rows }, (_, r) => {
    if (compact) return 50
    let need = 52
    for (let col = 0; col < 7; col++) {
      const n = r * 7 + col - lead + 1
      const lines = n >= 1 && n <= daysInMonth ? said.get(dateOf(n))?.lines.length : undefined
      if (lines) need = Math.max(need, 34 + (lines - 1) * CELL_TYPE.lead + 11)
    }
    return Math.ceil(need)
  })
  const ys = [headerH]
  for (const h of rowH) ys.push(ys[ys.length - 1]! + h)
  const cells: MonthCell[] = []

  for (let r = 0; r < rows; r++) {
    for (let col = 0; col < 7; col++) {
      const dayNum = r * 7 + col - lead + 1
      const inMonth = dayNum >= 1 && dayNum <= daysInMonth
      const date = inMonth ? dateOf(dayNum) : null
      const evs = date ? (mine.get(date) ?? []) : []
      const x = r1(col * cw)
      const y = r1(ys[r]!)
      const cell: MonthCell = { r, c: col, date, day: inMonth ? dayNum : 0, inMonth, today: date === today, events: evs, x, y, w: r1(cw), h: rowH[r]!, blots: [], more: 0 }
      cells.push(cell)
      if (!inMonth) continue
      const numW = String(dayNum).length * DIGIT * SIZE.num
      const num = compact
        ? { x: r1(x + cw / 2), base: r1(y + 19), anchor: 'middle' as const, cx: r1(x + cw / 2), cy: r1(y + 15), w: numW }
        : { x: r1(x + pad), base: r1(y + 17), anchor: 'start' as const, cx: r1(x + pad + numW / 2), cy: r1(y + 13), w: numW }
      cell.num = num
      const dt = utcDay(date!)
      if (dt) [cell.name, cell.when] = [capitalize(weekday.format(dt)), longDate.format(dt)]
      if (cell.today) cell.ring = { cx: num.cx, cy: num.cy, r: r1(Math.max(10, numW / 2 + (compact ? 4.5 : 3.5))) }
      if (compact) {
        // Under the number, the blots and their count as one group, in the middle of the day. In a narrow day the
        // blots are smaller before they touch.
        const fit = fitDrops(evs.length, cw - 6, 10)
        cell.more = evs.length - fit.shown
        const left = x + cw / 2 - (fit.shown ? (fit.shown - 1) * fit.gap + 2 * fit.br + fit.moreW : fit.moreW) / 2
        for (let k = 0; k < fit.shown; k++) cell.blots.push({ x: r1(left + fit.br + k * fit.gap), y: r1(y + 35), r: r1(fit.br), tone: calTone(evs[k]!.tone) })
        if (cell.more) cell.moreAt = { x: r1(left + (fit.shown ? 2 * fit.br + (fit.shown - 1) * fit.gap + 4 : 0)), base: r1(y + 38.5) }
        continue
      }
      // On the number's line, from the left: the number, a little air (a ring of today's has its own), the blots (smaller
      // before they reach the gutter at the right of the day) and the count of the rest. Never from the right: pushed
      // against the day's edge they read as the next day's. The first thing is written under the number.
      const left = x + pad + numW + 6 + (cell.ring ? Math.max(0, cell.ring.r - numW / 2) : 0)
      const fit = fitDrops(evs.length, x + cw - MONTH_GUTTER - left, 9.5)
      cell.more = evs.length - fit.shown
      for (let k = 0; k < fit.shown; k++) cell.blots.push({ x: r1(left + fit.br + k * fit.gap), y: r1(y + 13), r: r1(fit.br), tone: calTone(evs[k]!.tone) })
      if (cell.more) cell.moreAt = { x: r1(left + (fit.shown ? 2 * fit.br + (fit.shown - 1) * fit.gap + 4 : 0)), base: r1(y + 17) }
      const s = date ? said.get(date) : undefined
      if (s) cell.said = { event: s.event, lines: s.lines, x: r1(x + pad), base: r1(y + 34), lead: CELL_TYPE.lead }
    }
  }

  // A phone's month of few things writes them under it too: the blots alone say a day has something, not what nor when.
  let list: MonthCalendarLayout['list']
  const busy = cells.filter((c) => c.inMonth && c.events.length && c.name)
  if (compact && busy.length && events.length <= FEW_IN_MONTH) {
    const lines = lineOfHours(busy.map((c) => ({ date: c.date!, name: c.name!, when: c.when ?? '', today: c.today, events: c.events })), W, 2)
    list = { H: Math.ceil(lines.bottom + 6), heads: lines.heads, rows: lines.rows }
  }
  return { kind: 'month', W, H: Math.ceil(ys[rows]! + 6), title, titleBase: 18, weekdays, weekdayBase: title ? 42 : 14, rows, grid: { x0: 0, y0: headerH, cw, ys }, cells, compact, ...(list ? { list } : {}) }
}

/**
 * A day of the month opened under it: its heading and its line of hours, as a day of the week has them, for the width
 * of the sheet. Nothing when the cell is not a day. A day with nothing says so: she asked about it.
 */
export function dayLines(cell: MonthCell, W: number): { H: number; head: DayHead; rows: CalendarRow[] } | undefined {
  if (!cell.inMonth || !cell.date || !cell.name) return undefined
  const { heads, rows, bottom } = lineOfHours([{ date: cell.date, name: cell.name, when: cell.when ?? '', today: cell.today, events: cell.events, says: true }], W, 2)
  return { H: Math.ceil(bottom + 6), head: heads[0]!, rows }
}

/** How a calendar is laid out for a width. `today` (`YYYY-MM-DD`): the day the light marks; by default, today. */
export function layoutCalendar(c: CalendarChart, W: number, locale: string, today: string = localIso()): CalendarLayout {
  const events = readEvents(c)
  if (c.view === 'month') return layoutMonth(c, events, W, locale, today)
  if (c.view === 'week') return layoutWeek(c, events, W, locale, today)
  return layoutAgenda(events, W, locale, today)
}
