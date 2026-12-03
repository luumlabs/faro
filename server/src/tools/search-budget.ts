export class SearchHttpError extends Error {}

/** A queued or non-cooperative provider must not hold a completed search open. */
export function withinBudget<T>(work: Promise<T>, signal: AbortSignal, fallback: T): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => resolve(fallback)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}
