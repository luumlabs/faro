/** Shared preferences for the Mac and every paired device; observations are transient. */
export type KeepAwakeMode = 'working' | 'always'
export const AVAILABILITY_TTL_MS = 30_000
export const keepAwakeMode = (value: unknown): KeepAwakeMode => value === 'always' ? 'always' : 'working'

export interface AvailabilityReport {
  mode: KeepAwakeMode
  holding: boolean
  suspended: boolean
  onBattery: boolean | null
  error: boolean
  /** Missing on older desktop versions. Never infer these from a saved preference. */
  keepDisplayAwake?: boolean
  displayHolding?: boolean
  locked?: boolean | null
}

export interface AvailabilityStatus {
  mode: KeepAwakeMode
  keepDisplayAwake?: boolean
  observation: (AvailabilityReport & { observedAt: string; ageMs: number }) | null
  ttlMs: number
}

export type AvailabilityPhase = 'unavailable' | 'applying' | 'suspended' | 'locked' | 'error' | 'always' | 'interactive' | 'working' | 'idle'

/** The UI adds elapsed time since receiving the response; a cached acknowledgement never stays green. */
export function availabilityPhase(status: AvailabilityStatus | undefined, elapsedMs = 0, online = true): AvailabilityPhase {
  const seen = status?.observation
  if (!online || !seen || !Number.isFinite(elapsedMs) || seen.ageMs + Math.max(0, elapsedMs) >= status!.ttlMs) return 'unavailable'
  if (seen.suspended) return 'suspended'
  if (seen.mode !== status!.mode) return 'applying'
  if ((seen.keepDisplayAwake === true) !== (status!.keepDisplayAwake === true)) return 'applying'
  if (seen.error || (seen.mode !== 'working' && !seen.holding)) return 'error'
  if (status!.keepDisplayAwake) {
    if (seen.locked === true) return 'locked'
    if (seen.locked !== false) return 'unavailable'
    if (!seen.displayHolding) return 'error'
    return 'interactive'
  }
  return seen.holding ? seen.mode : 'idle'
}
