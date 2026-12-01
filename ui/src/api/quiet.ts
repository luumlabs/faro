/** How long a burst of changes (a hundred steps of one run) waits before Hoy is read again. */
export const TODAY_QUIET_MS = 1000

/** The longest a burst holds a read back: a run that keeps acting still has Hoy read every few seconds. */
export const TODAY_MAX_WAIT_MS = 5000

/** When the burst a read is waiting for began (one per page: Hoy keeps it across its effects). */
export interface Burst {
  since?: number
}

/**
 * Runs `read` once things have been quiet for `ms`, or at once when `now` (the first read, her own retry). Returns the
 * cancel: an effect that fires again cancels the one before, so a burst of events is one read at its end. A burst that
 * never goes quiet is read at the latest `maxMs` after its first event (`burst` remembers when that was).
 */
export function afterQuiet(read: () => void, ms: number, now: boolean, burst: Burst = {}, maxMs = TODAY_MAX_WAIT_MS): () => void {
  const go = () => {
    burst.since = undefined
    read()
  }
  if (now) {
    go()
    return () => undefined
  }
  burst.since ??= Date.now()
  const timer = setTimeout(go, Math.max(0, Math.min(ms, burst.since + maxMs - Date.now())))
  return () => clearTimeout(timer)
}
