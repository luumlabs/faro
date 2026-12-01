import type { Db } from '../db.ts'
import { ALONE_DAILY_USD } from './budget.ts'

/*
 * The person's rhythm (docs/proactividad-v2.md §1), learned locally from her presence: every time she uses Faro
 * (the app comes to the front, a message, an approval, an answer) a heartbeat is stored, and so does her using the
 * Mac at all (keyboard or trackpad, read from the system's idle time: services/activity-signal.ts), because her
 * quiet hours are when she sleeps, not when she happens not to open Faro. From the last 21 days Faro reads when she
 * usually wakes (her first activity after ≥ 5 h without any, across the night) and when she goes quiet.
 *
 * What it learns is applied only within bounds (each edge at most 2 h from 23:00–07:30, at most 9 h long): an
 * evening without Faro must not silence her mornings. Anything else is a proposal she confirms
 * («Parece que descansas de 23:30 a 7:15»), never applied in silence. Until there are enough nights, 23:00–07:30.
 * Hours she set by hand (rhythm.quiet) and her answer to a proposal (rhythm.confirmed, rhythm.dismissed) are
 * honoured as stored.
 *
 * Everything here is plain functions of the database and a clock, so the tests can pass any time they like.
 */

export const DEFAULT_QUIET = { start: '23:00', end: '07:30' } as const
export const WINDOW_DAYS = 21
/** Nights needed before the learned rhythm replaces the default. */
export const MIN_NIGHTS = 5
/** A night: no presence for at least this long, across 04:00. */
export const NIGHT_GAP_MS = 5 * 3_600_000
/** Heartbeats of one device closer than this are one. */
export const HEARTBEAT_MIN_MS = 4 * 60_000
/** Without a heartbeat, what waited all night still goes out this long after her usual waking time. */
export const NET_MINUTES = 30
/** An early riser: a first presence this close to the end of her quiet hours (after a night) is her waking up. */
export const EARLY_WAKE_MINUTES = 90
const PRESENCE_KEEP_DAYS = 30
/** Without her confirmation, a learned edge moves at most this far from the default… */
export const MAX_SHIFT_MIN = 120
/** …and the learned window is at most this long. */
export const MAX_QUIET_MIN = 9 * 60
/** A learned window this far from what applies is worth proposing to her. */
const PROPOSE_DIFF_MIN = 30
/** Presence from the Mac itself (keyboard, trackpad), not from Faro: it shapes her rhythm but is not «in Faro». */
export const SYSTEM_DEVICE = 'mac-system'

export interface QuietHours {
  start: string
  end: string
}

export interface Rhythm {
  quiet: QuietHours
  source: 'default' | 'learned' | 'manual'
  /** What her heartbeats say, unbounded (what applies may be the bounded version of it, or her confirmed one). */
  learned: (QuietHours & { nights: number }) | null
  /** She confirmed a learned window in Ajustes: it applies as is. */
  confirmed: boolean
  /** Her usual waking time: the end of the quiet hours. */
  wakeTypical: string
  /** wakeTypical + NET_MINUTES: the wake delivery goes out by then even without a heartbeat. */
  netAt: string
}

const pad = (n: number) => String(n).padStart(2, '0')
export const toMinutes = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}
export const fromMinutes = (m: number) => {
  const x = ((Math.round(m) % 1440) + 1440) % 1440
  return `${pad(Math.floor(x / 60))}:${pad(x % 60)}`
}
const minutesOf = (d: Date) => d.getHours() * 60 + d.getMinutes()
export const validTime = (v: unknown): v is string => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v)

/** The person's calendar day (server local time), as YYYY-MM-DD. */
export function dayOf(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

// ── Presence ──────────────────────────────────────────────────────────────────────────────────────────────

/** Stores a heartbeat; false when the same device sent one less than HEARTBEAT_MIN_MS ago. */
export function recordPresence(db: Db, device: string, at = new Date(), reason = 'active'): boolean {
  const name = String(device || 'app').slice(0, 80)
  const recent = db.get<{ at: string }>('SELECT at FROM presence WHERE device = ? ORDER BY at DESC LIMIT 1', name)
  if (recent && Math.abs(at.getTime() - Date.parse(recent.at)) < HEARTBEAT_MIN_MS) return false
  db.insert('presence', { at: at.toISOString(), device: name, reason: reason === 'foreground' || reason === 'system' ? reason : 'active' })
  db.run('DELETE FROM presence WHERE at < ?', new Date(at.getTime() - PRESENCE_KEEP_DAYS * 86_400_000).toISOString())
  learnedCache.delete(db)
  return true
}

/**
 * The latest heartbeat strictly before `at` (any device). `inFaro`: only her using Faro itself (not the Mac's own
 * activity signal): «she is looking at this chat» needs Faro on her screen.
 */
export function lastPresence(db: Db, before = new Date(Date.now() + 1), opts: { inFaro?: boolean } = {}): Date | null {
  const r = db.get<{ at: string }>(`SELECT at FROM presence WHERE at < ?${opts.inFaro ? " AND reason != 'system'" : ''} ORDER BY at DESC LIMIT 1`, before.toISOString())
  return r ? new Date(r.at) : null
}

// ── Learning ──────────────────────────────────────────────────────────────────────────────────────────────

/** Is there a local 04:00 strictly between a and b? A gap that covers it is a night, not an afternoon away. */
function spansNight(a: Date, b: Date): boolean {
  const four = new Date(a)
  four.setHours(4, 0, 0, 0)
  if (four <= a) four.setDate(four.getDate() + 1)
  return four < b
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

/**
 * Her quiet hours from her heartbeats: every gap of ≥ 5 h across 04:00 is a night; it ended when she woke (the
 * first activity after it) and began with her last activity before it. The medians, rounded to a quarter hour
 * (the start down, so it is never later than she usually goes quiet), kept between 5 and 12 hours long.
 * Null until MIN_NIGHTS nights are seen.
 */
export function learnRhythm(times: Date[]): (QuietHours & { nights: number }) | null {
  const sorted = [...times].sort((a, b) => a.getTime() - b.getTime())
  const wakes: number[] = []
  const sleeps: number[] = []
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1]!
    const b = sorted[i]!
    if (b.getTime() - a.getTime() < NIGHT_GAP_MS || !spansNight(a, b)) continue
    wakes.push(minutesOf(b))
    // Going quiet after midnight is the same night: 00:30 counts as 24:30.
    const s = minutesOf(a)
    sleeps.push(s < 12 * 60 ? s + 1440 : s)
  }
  if (wakes.length < MIN_NIGHTS) return null
  const end = Math.round(median(wakes) / 15) * 15
  let start = Math.floor(median(sleeps) / 15) * 15
  const length = (((end - start) % 1440) + 1440) % 1440
  if (length < 5 * 60) start = end - 5 * 60
  if (length > 12 * 60) start = end - 12 * 60
  return { start: fromMinutes(start), end: fromMinutes(end), nights: wakes.length }
}

/** Signed distance from b to a on the clock, in minutes, within ±12 h. */
const clockDiff = (a: number, b: number) => ((((a - b + 720) % 1440) + 1440) % 1440) - 720

/**
 * What may apply without her word: each edge at most MAX_SHIFT_MIN from the default and the window at most
 * MAX_QUIET_MIN long, shortened on the side that strayed further (a late «wake» from opening Faro late first).
 */
export function boundRhythm(q: QuietHours): QuietHours {
  const ds = toMinutes(DEFAULT_QUIET.start)
  const de = toMinutes(DEFAULT_QUIET.end)
  const clamp = (v: number) => Math.max(-MAX_SHIFT_MIN, Math.min(MAX_SHIFT_MIN, v))
  let s = ds + clamp(clockDiff(toMinutes(q.start), ds))
  let e = de + clamp(clockDiff(toMinutes(q.end), de))
  const length = (((e - s) % 1440) + 1440) % 1440
  let excess = length - MAX_QUIET_MIN
  if (excess > 0) {
    const endLate = Math.max(0, clockDiff(e, de))
    const startEarly = Math.max(0, -clockDiff(s, ds))
    const first = endLate >= startEarly ? 'end' : 'start'
    for (const edge of first === 'end' ? (['end', 'start'] as const) : (['start', 'end'] as const)) {
      const room = edge === 'end' ? endLate : startEarly
      const cut = Math.min(excess, room)
      if (edge === 'end') e -= cut
      else s += cut
      excess -= cut
    }
  }
  return { start: fromMinutes(s), end: fromMinutes(e) }
}

const far = (a: QuietHours, b: QuietHours, min = PROPOSE_DIFF_MIN) =>
  Math.abs(clockDiff(toMinutes(a.start), toMinutes(b.start))) >= min || Math.abs(clockDiff(toMinutes(a.end), toMinutes(b.end))) >= min

const learnedCache = new WeakMap<Db, { at: number; zone: string; since: string; value: (QuietHours & { nights: number }) | null }>()

/** What the last WINDOW_DAYS say (cached for ten minutes; a new heartbeat clears it). */
export function learnedRhythm(db: Db, at = new Date()): (QuietHours & { nights: number }) | null {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const changed = db.setting<string>('rhythm.zoneChangedAt', '')
  const since = [new Date(at.getTime() - WINDOW_DAYS * 86_400_000).toISOString(), changed].sort().at(-1)!
  const cached = learnedCache.get(db)
  if (cached && cached.zone === zone && cached.since === changed && Math.abs(at.getTime() - cached.at) < 10 * 60_000) return cached.value
  const times = db.all<{ at: string }>('SELECT at FROM presence WHERE at >= ? AND at <= ? ORDER BY at', since, at.toISOString()).map((r) => new Date(r.at))
  const value = learnRhythm(times)
  learnedCache.set(db, { at: at.getTime(), zone, since: changed, value })
  return value
}

const validQuiet = (q: QuietHours | null | undefined): q is QuietHours => !!q && validTime(q.start) && validTime(q.end)

/**
 * Her quiet hours now: what she set by hand; else a learned window she confirmed; else what Faro learned, within
 * bounds (boundRhythm); else 23:00–07:30.
 */
export function rhythm(db: Db, at = new Date()): Rhythm {
  const manual = db.setting<QuietHours | null>('rhythm.quiet', null)
  const confirmed = db.setting<QuietHours | null>('rhythm.confirmed', null)
  const learned = learnedRhythm(db, at)
  const hers = validQuiet(manual)
  const ok = !hers && validQuiet(confirmed)
  const quiet = hers ? { start: manual.start, end: manual.end } : ok ? { start: confirmed.start, end: confirmed.end } : learned ? boundRhythm(learned) : { ...DEFAULT_QUIET }
  const source = hers ? 'manual' : ok || learned ? 'learned' : 'default'
  return { quiet, source, learned, confirmed: ok, wakeTypical: quiet.end, netAt: fromMinutes(toMinutes(quiet.end) + NET_MINUTES) }
}

/**
 * A learned window worth showing her for a «Sí / Corregir» (GET /api/rhythm): it differs from what applies, she
 * did not set her hours by hand, and she did not already wave this one away.
 */
export function rhythmProposal(db: Db, at = new Date()): (QuietHours & { nights: number }) | null {
  const r = rhythm(db, at)
  if (r.source === 'manual' || !r.learned) return null
  const learned = r.learned
  if (!far(learned, r.quiet)) return null
  const dismissed = db.setting<QuietHours | null>('rhythm.dismissed', null)
  if (validQuiet(dismissed) && !far(learned, dismissed)) return null
  return learned
}

// ── The clock of the quiet hours ──────────────────────────────────────────────────────────────────────────

export function isQuiet(q: QuietHours, at = new Date()): boolean {
  const m = minutesOf(at)
  const s = toMinutes(q.start)
  const e = toMinutes(q.end)
  if (s === e) return false
  return s < e ? m >= s && m < e : m >= s || m < e
}

/** The latest moment at `hhmm` (local) that is ≤ at. */
export function lastAt(hhmm: string, at: Date): Date {
  const d = new Date(at)
  const m = toMinutes(hhmm)
  d.setHours(Math.floor(m / 60), m % 60, 0, 0)
  if (d > at) d.setDate(d.getDate() - 1)
  return d
}

/** The first moment at `hhmm` (local) that is > at. */
export function nextAt(hhmm: string, at: Date): Date {
  const d = new Date(at)
  const m = toMinutes(hhmm)
  d.setHours(Math.floor(m / 60), m % 60, 0, 0)
  if (d <= at) d.setDate(d.getDate() + 1)
  return d
}

/** The day a wake belongs to: the one whose quiet hours ended last (or end next, inside them). */
export function wakeDay(q: QuietHours, at: Date): string {
  return dayOf(isQuiet(q, at) ? nextAt(q.end, at) : lastAt(q.end, at))
}

export function lastWakeDay(db: Db): string {
  return db.setting<string>('rhythm.lastWakeDay', '')
}

/**
 * Is a heartbeat at `at` her waking up? The first one after her quiet hours ended today; or, for an early riser,
 * one inside the last EARLY_WAKE_MINUTES of them after a night without any. `previous` is her heartbeat before it.
 */
export function isWake(db: Db, at: Date, previous: Date | null): boolean {
  const { quiet } = rhythm(db, at)
  if (wakeDay(quiet, at) === lastWakeDay(db)) return false
  if (!isQuiet(quiet, at)) return true
  const toEnd = (nextAt(quiet.end, at).getTime() - at.getTime()) / 60_000
  return toEnd <= EARLY_WAKE_MINUTES && (!previous || at.getTime() - previous.getTime() >= NIGHT_GAP_MS)
}

/** No heartbeat yet today and her usual waking time + NET_MINUTES has passed: deliver anyway. */
export function netDue(db: Db, at: Date): boolean {
  const r = rhythm(db, at)
  if (isQuiet(r.quiet, at) || wakeDay(r.quiet, at) === lastWakeDay(db)) return false
  return at.getTime() >= lastAt(r.quiet.end, at).getTime() + NET_MINUTES * 60_000
}

export function markWoke(db: Db, at: Date) {
  db.setSetting('rhythm.lastWakeDay', wakeDay(rhythm(db, at).quiet, at))
  db.setSetting('rhythm.lastWakeAt', at.toISOString())
}

// ── The vigía's settings (they live with the rhythm in Ajustes) ──────────────────────────────────────────

export interface VigiaConfig {
  enabled: boolean
  everyHours: number
}

export function vigiaConfig(db: Db): VigiaConfig {
  const hours = db.setting<number>('vigia.everyHours', 3)
  return { enabled: db.setting<boolean>('vigia.enabled', true) !== false, everyHours: Number.isFinite(hours) ? Math.min(12, Math.max(1, hours)) : 3 }
}

// ── API: GET /api/rhythm ─────────────────────────────────────────────────────────────────────────────────

/**
 * What Faro did by itself today, without content: «Miré 5 veces hoy, te escribí 1». Every turn that was not hers
 * is in the ledger (agents/runtime.ts unattended), and all of them are in the cost; a time it looked is one that
 * began something: not the turns that went on with it (`more`) nor the work it handed another agent (`task`). One
 * cut by a quit or a crash is `abandoned`: it did happen and its cost, if any, is counted, but it is never one
 * still in progress (docs/proactividad-v3.md §3).
 */
export function passesToday(db: Db, at = new Date()) {
  const start = new Date(at)
  start.setHours(0, 0, 0, 0)
  const r = db.get<{ runs: number; notified: number; asked: number; cost: number | null; refused: number }>(
    "SELECT SUM(CASE WHEN status != 'abandoned' AND kind NOT IN ('more', 'task') THEN 1 ELSE 0 END) AS runs, COALESCE(SUM(notified), 0) AS notified, COALESCE(SUM(asked), 0) AS asked, SUM(cost_usd) AS cost, COALESCE(SUM(refused), 0) AS refused FROM background_runs WHERE started_at >= ? AND status != 'skipped'",
    start.toISOString(),
  )
  const cap = Number(db.setting<number>('proactivity.dailyUsd', ALONE_DAILY_USD))
  return { runs: Number(r?.runs ?? 0), told: Number(r?.notified ?? 0) + Number(r?.asked ?? 0), costUsd: r?.cost == null ? null : Math.round(Number(r.cost) * 10000) / 10000, refused: Number(r?.refused ?? 0), capUsd: Number.isFinite(cap) && cap > 0 ? cap : null }
}

export function rhythmView(db: Db, at = new Date()) {
  const r = rhythm(db, at)
  const vigia = vigiaConfig(db)
  const lastRun = db.setting<string | null>('vigia.lastRunAt', null)
  const wokeAt = db.setting<string | null>('rhythm.lastWakeAt', null)
  const woke = wakeDay(r.quiet, at) === lastWakeDay(db)
  const quietNow = isQuiet(r.quiet, at)
  let nextAtIso: string | null = null
  if (vigia.enabled) {
    let next = lastRun ? new Date(Date.parse(lastRun) + vigia.everyHours * 3_600_000) : at
    if (next < at) next = at
    // Never inside the quiet hours: the first one after them.
    if (isQuiet(r.quiet, next)) next = nextAt(r.quiet.end, next)
    nextAtIso = next.toISOString()
  }
  const conversations = db.setting<Record<string, string>>('vigia.conversations', {})
  const main = db.get<{ id: string }>("SELECT id FROM agents WHERE role = 'main' AND archived = 0 ORDER BY created_at LIMIT 1")
  return {
    ...r,
    quietNow,
    wokeToday: woke ? wokeAt : null,
    lastPresenceAt: lastPresence(db, new Date(at.getTime() + 1))?.toISOString() ?? null,
    proposal: rhythmProposal(db, at),
    vigia: { ...vigia, lastRunAt: lastRun, nextAt: nextAtIso, conversationId: (main && conversations[main.id]) ?? null, background: Object.values(conversations), today: passesToday(db, at) },
  }
}
