import type { App } from '../app.ts'
import { bus } from '../bus.ts'
import { AVAILABILITY_TTL_MS, keepAwakeMode, type AvailabilityReport, type AvailabilityStatus } from '../../../shared/availability.ts'

const states = new WeakMap<App, { sequence: number; owner: object | null; report: AvailabilityReport | null; at: number }>()

export const availabilityMode = (app: App) => keepAwakeMode(app.db?.setting('power.keepAwake', 'working'))
export const displayAwakeEnabled = (app: App) => availabilityMode(app) === 'always' && app.db?.setting<boolean>('power.keepDisplayAwake', false) === true

export function availabilityStatus(app: App, now = Date.now()): AvailabilityStatus {
  const state = states.get(app)
  return { mode: availabilityMode(app), keepDisplayAwake: displayAwakeEnabled(app), ttlMs: AVAILABILITY_TTL_MS,
    observation: state?.report ? { ...state.report, observedAt: new Date(state.at).toISOString(), ageMs: Math.max(0, now - state.at) } : null }
}

/** Called only by the authenticated desktop socket. No supplied timestamps or device claims are trusted. */
export function reportAvailability(app: App, owner: object, sequence: number, value: unknown, now = Date.now()): boolean {
  const old = states.get(app), v = value as Partial<AvailabilityReport> | null
  if (old && (sequence < old.sequence || (sequence === old.sequence && old.owner !== owner))) return false
  if (!v || (v.mode !== 'working' && v.mode !== 'always') || typeof v.holding !== 'boolean' || typeof v.suspended !== 'boolean' || typeof v.error !== 'boolean' || (v.onBattery !== null && typeof v.onBattery !== 'boolean')) return false
  if ((v.keepDisplayAwake !== undefined && typeof v.keepDisplayAwake !== 'boolean') || (v.displayHolding !== undefined && typeof v.displayHolding !== 'boolean') || (v.locked !== undefined && v.locked !== null && typeof v.locked !== 'boolean')) return false
  const report: AvailabilityReport = { mode: v.mode, holding: v.holding, suspended: v.suspended, onBattery: v.onBattery, error: v.error, keepDisplayAwake: v.keepDisplayAwake === true, displayHolding: v.displayHolding === true, locked: v.locked ?? null }
  const changed = !old?.report || JSON.stringify(old.report) !== JSON.stringify(report) || now - old.at >= AVAILABILITY_TTL_MS
  states.set(app, { sequence, owner, report, at: now })
  if (changed) bus.publish({ type: 'power.updated' })
  return true
}

export function forgetAvailability(app: App, owner: object) {
  const old = states.get(app)
  if (!old || old.owner !== owner) return
  // Retain the sequence: a late report from an older connection cannot revive its observation.
  states.set(app, { ...old, owner: null, report: null })
  bus.publish({ type: 'power.updated' })
}
