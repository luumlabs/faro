/*
 * How many painted washes are kept, and how they get painted (art/Wash.tsx; critica.md §2.5). Pure, so it is proved
 * in ui/test/wash.test.ts without a page.
 *
 * Each wash layer is a large image (up to 1750 × 650 px), and the articles alone could ask for dozens of them. So
 * at most `max` are kept that no wash on screen is showing: the one unseen the longest is let go (its image freed
 * with `free`, URL.revokeObjectURL). One that is on screen is never let go, however many there are.
 */
export class PaintedCache {
  private urls = new Map<string, string>()
  private holders = new Map<string, number>()
  private readonly max: number
  private readonly free: (url: string) => void

  constructor(max: number, free: (url: string) => void) {
    this.max = max
    this.free = free
  }

  /** The painted image for `key`, if kept (and it becomes the most recently seen). */
  get(key: string): string | undefined {
    const url = this.urls.get(key)
    if (url === undefined) return undefined
    this.urls.delete(key)
    this.urls.set(key, url)
    return url
  }

  put(key: string, url: string): void {
    const old = this.urls.get(key)
    if (old !== undefined && old !== url) this.free(old)
    this.urls.delete(key)
    this.urls.set(key, url)
    this.trim()
  }

  /** A wash on screen shows `key`: it is kept until every holder lets go. Returns the letting go (once). */
  hold(key: string): () => void {
    this.holders.set(key, (this.holders.get(key) ?? 0) + 1)
    let held = true
    return () => {
      if (!held) return
      held = false
      const n = (this.holders.get(key) ?? 1) - 1
      if (n > 0) this.holders.set(key, n)
      else this.holders.delete(key)
      this.trim()
    }
  }

  get size(): number {
    return this.urls.size
  }

  has(key: string): boolean {
    return this.urls.has(key)
  }

  /** Lets go of the oldest unseen until at most `max` are kept (those on screen do not count against it). */
  private trim() {
    let over = this.urls.size - this.max
    if (over <= 0) return
    for (const [key, url] of this.urls) {
      if (over <= 0) break
      if (this.holders.has(key)) continue
      this.urls.delete(key)
      this.free(url)
      over--
    }
  }
}

/**
 * One painting at a time, each when the page has a moment (`idle`): the first visit to a page full of washes paints
 * them one after another, never eight at once. Jobs run in the order they were asked for.
 */
export function paintQueue(idle: (run: () => void) => void): <T>(job: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(job: () => Promise<T>) => {
    const run = tail.then(
      () =>
        new Promise<T>((done, fail) => {
          idle(() => {
            job().then(done, fail)
          })
        }),
    )
    // A failed painting does not stop the ones after it.
    tail = run.catch(() => undefined)
    return run
  }
}
