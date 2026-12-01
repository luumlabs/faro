import { useSyncExternalStore } from 'react'

/*
 * A tiny store outside React for what a finger reads (Finanzas §4.6, critica.md §3.1): while she scrubs, only what
 * reads it draws again (the big figure, a sentence), never the page around it nor the chart underneath. Memory only.
 */

export interface Reading<T> {
  get(): T
  /** The same value (Object.is) tells no one. */
  set(v: T): void
  /** The value, in a component: it draws again when the value changes. */
  use(): T
  subscribe(listener: () => void): () => void
}

export function reading<T>(initial: T): Reading<T> {
  let value = initial
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => void listeners.delete(listener)
  }
  const get = () => value
  return {
    get,
    set(v) {
      if (Object.is(v, value)) return
      value = v
      for (const listener of [...listeners]) listener()
    },
    // A hook: only called from a component's render.
    use: () => useSyncExternalStore(subscribe, get, get),
    subscribe,
  }
}
