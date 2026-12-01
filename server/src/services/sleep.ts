/*
 * The Mac sleeps (docs/jueces/20): timers stop, the wall clock does not. Comparing the two at every tick tells when
 * it slept and for how long, so «10 minutos sin progreso» counts only time awake, approvals expire by their stored
 * time (gate/approvals.ts expireDue), and after a long sleep the person is told what ran late (app.ts).
 */

/** A jump of the wall clock this much beyond the monotonic one is a sleep (ticks run every 20 s). */
const SLEEP_GAP_MS = 60_000

export interface Sleep {
  from: number
  to: number
}

export class SleepClock {
  private lastWall: number
  private lastMono: number
  private sleeps: Sleep[] = []
  private now: () => number
  private mono: () => number

  constructor(now: () => number = Date.now, mono: () => number = () => performance.now()) {
    this.now = now
    this.mono = mono
    this.lastWall = now()
    this.lastMono = mono()
  }

  /** Called every tick: the sleep that just ended, if the Mac slept since the last call. */
  check(): Sleep | undefined {
    const wall = this.now()
    const mono = this.mono()
    const awake = Math.max(0, mono - this.lastMono)
    const gap = wall - this.lastWall - awake
    let slept: Sleep | undefined
    if (gap > SLEEP_GAP_MS) {
      slept = { from: this.lastWall + awake, to: wall }
      this.sleeps.push(slept)
      if (this.sleeps.length > 50) this.sleeps.shift()
    }
    this.lastWall = wall
    this.lastMono = mono
    return slept
  }

  /** Wall-clock time between `since` and `at` that the Mac was awake. */
  awakeBetween(since: number, at = this.now()): number {
    let asleep = 0
    for (const s of this.sleeps) asleep += Math.max(0, Math.min(at, s.to) - Math.max(since, s.from))
    return Math.max(0, at - since - asleep)
  }
}

/** One per process: the Mac sleeps for every Faro in it. */
export const sleepClock = new SleepClock()
