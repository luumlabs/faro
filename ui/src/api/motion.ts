// Timing helpers of the data layer (no animation lives here: that is CSS).

/**
 * Many calls in one frame become one, with the last arguments. `flush()` runs a pending call now (before an event
 * that must see it), `cancel()` drops it. A hidden page has no frames: a timer stands in.
 */
export function rafCoalesce<A extends unknown[]>(fn: (...args: A) => void, fallbackMs = 120): ((...args: A) => void) & { flush: () => void; cancel: () => void } {
  let args: A | null = null
  let frame = 0
  let timer = 0
  const run = () => {
    cancelAnimationFrame(frame)
    clearTimeout(timer)
    frame = timer = 0
    const a = args
    args = null
    if (a) fn(...a)
  }
  const call = ((...a: A) => {
    args = a
    if (frame || timer) return
    frame = requestAnimationFrame(run)
    timer = window.setTimeout(run, fallbackMs)
  }) as ((...args: A) => void) & { flush: () => void; cancel: () => void }
  call.flush = () => {
    if (args) run()
  }
  call.cancel = () => {
    cancelAnimationFrame(frame)
    clearTimeout(timer)
    frame = timer = 0
    args = null
  }
  return call
}
