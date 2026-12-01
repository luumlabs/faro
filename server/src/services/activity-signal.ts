import { execFile } from 'node:child_process'
import { log } from '../util.ts'

/*
 * Is she at her Mac at all? (docs/profundidad/02-proactividad.md, A7.) Her quiet hours must follow her sleep, not the
 * moments she happens to open Faro: someone who works at the Mac from 08:00 and opens Faro at 10:20 is awake at 08:00.
 * macOS keeps the time since the last keyboard, mouse or trackpad input in the IORegistry (IOHIDSystem's
 * HIDIdleTime). Reading it needs no permission and shows no prompt; nothing about what she did is read, only how
 * long ago she touched the Mac. A sample every few minutes becomes a presence heartbeat of the Mac itself
 * (rhythm.SYSTEM_DEVICE) when she touched it recently — never while the Mac sleeps (the process sleeps too).
 */

/** How often the Mac's idle time is read. */
export const SAMPLE_EVERY_MS = 5 * 60_000
/** Touched within this long before a sample: she was at the Mac. */
export const ACTIVE_WITHIN_S = 5 * 60

/** Seconds since the last keyboard, mouse or trackpad input on this Mac; null where that cannot be read. */
export function systemIdleSeconds(): Promise<number | null> {
  if (process.platform !== 'darwin') return Promise.resolve(null)
  return new Promise((resolve) => {
    execFile('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4', '-r', '-k', 'HIDIdleTime'], { timeout: 5000, maxBuffer: 1 << 20 }, (err, out) => {
      if (err) return resolve(null)
      const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(String(out))
      resolve(m ? Number(m[1]) / 1e9 : null)
    })
  })
}

/**
 * Where the helper that drives the Mac (macctl) can say how long it has been since HER last input: its own keys and
 * clicks, posted at the same level as hers, are left out (native/macctl PresenceClock), while the system's reading
 * above counts them as someone at the keyboard. Null while no helper is running: then every input is hers.
 */
type HerIdle = () => Promise<number | null> | null
let herIdle: HerIdle | undefined

export function setHerIdleSource(source: HerIdle | undefined) {
  herIdle = source
}

/** The helper's reading of her idle time, when it is running and answers in time; null otherwise (never throws). */
export function herIdleNow(): Promise<number | null> | null {
  try {
    const asked = herIdle?.()
    return asked ? asked.catch(() => null) : null
  } catch {
    return null
  }
}

/**
 * How long since she touched the Mac: the system's reading, or the helper's when it says it was longer (the
 * difference is Faro's own input). Null where the system's cannot be read.
 */
export async function userIdleSeconds(system: () => Promise<number | null> = systemIdleSeconds): Promise<number | null> {
  const raw = await system()
  if (raw === null) return null
  const hers = await herIdleNow()
  return typeof hers === 'number' && Number.isFinite(hers) ? Math.max(raw, hers) : raw
}


/**
 * Samples the Mac's idle time every SAMPLE_EVERY_MS and calls `active(at)` with the moment she last touched it,
 * when that was recent. Returns the stop function. Off outside macOS, and when FARO_NO_ACTIVITY_SIGNAL is set.
 */
export function watchMacActivity(active: (at: Date) => void, read: () => Promise<number | null> = userIdleSeconds): () => void {
  if (process.platform !== 'darwin' || process.env.FARO_NO_ACTIVITY_SIGNAL === '1') return () => undefined
  let stopped = false
  const sample = async () => {
    if (stopped) return
    try {
      const idle = await read()
      if (idle === null || stopped) return
      const now = Date.now()
      if (idle <= ACTIVE_WITHIN_S) active(new Date(now - idle * 1000))
    } catch (e: any) {
      log.warn('mac activity signal:', e?.message ?? e)
    }
  }
  const first = setTimeout(() => void sample(), 30_000)
  const timer = setInterval(() => void sample(), SAMPLE_EVERY_MS)
  first.unref?.()
  timer.unref?.()
  return () => {
    stopped = true
    clearTimeout(first)
    clearInterval(timer)
  }
}
