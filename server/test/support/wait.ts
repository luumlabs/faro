import { setTimeout as sleep } from 'node:timers/promises'

/*
 * Waits for a condition instead of for a fixed time: polls until `cond` is true (or returns a value) and throws, naming
 * what it waited for, when the deadline passes. A test that used `await sleep(300)` and then asserted passes as soon as
 * the thing happens and fails with a reason when it never does, instead of passing on a fast Mac and flaking on a slow one.
 */
export async function waitFor<T>(cond: () => T | undefined | false | Promise<T | undefined | false>, opts: { ms?: number; step?: number; what?: string } = {}): Promise<T> {
  const { ms = 5000, step = 10, what = 'the condition' } = opts
  const deadline = Date.now() + ms
  for (;;) {
    const v = await cond()
    if (v) return v as T
    if (Date.now() >= deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`)
    await sleep(step)
  }
}

/** Waits for `cond` to hold; when it never becomes true the error says what was being waited for. */
export const until = (cond: () => boolean | Promise<boolean>, ms = 5000, what?: string): Promise<void> =>
  waitFor(async () => (await cond()) || undefined, { ms, what }).then(() => undefined)

/**
 * Proves something does NOT happen: holds for `ms` and fails the moment `cond` turns true. A negative has to wait out a
 * window; it is the one place a time is the point of the test, and it is bounded here, in one place.
 */
export async function staysFalse(cond: () => boolean | Promise<boolean>, ms = 150, what = 'the condition'): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await cond()) throw new Error(`${what} became true within ${ms} ms, it should not have`)
    await sleep(10)
  }
}

/**
 * The processor time this thread has used so far, in milliseconds. A test that bounds how long some work takes («this
 * stays linear», «a chart paints in 12 ms») measures with this, not with a wall clock: the suite runs its files in
 * parallel, and on a busy machine a wall clock also counts the time spent waiting for a core, so a bound that held
 * alone failed there. The work done is the same either way, and a collector on another thread is not counted.
 */
export function cpuNow(): number {
  const used = process.threadCpuUsage()
  return (used.user + used.system) / 1000
}
