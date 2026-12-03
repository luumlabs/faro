import { useSyncExternalStore } from 'react'
import { metaParts } from '../components/chat/articles.ts'
import type { LinkCard } from '../components/chat/visual/types.ts'

const readers = new Set<() => void>()
let timer: ReturnType<typeof setTimeout> | undefined

function tick() {
  clearTimeout(timer)
  if (document.visibilityState === 'hidden') return
  for (const changed of readers) changed()
  if (readers.size) timer = setTimeout(tick, 60_000 - Date.now() % 60_000)
}

function subscribe(changed: () => void) {
  readers.add(changed)
  if (readers.size === 1) {
    document.addEventListener('visibilitychange', tick)
    window.addEventListener('pageshow', tick)
    window.addEventListener('focus', tick)
    tick()
  }
  return () => {
    readers.delete(changed)
    if (readers.size) return
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', tick)
    window.removeEventListener('pageshow', tick)
    window.removeEventListener('focus', tick)
  }
}

const idle = () => () => {}
const constant = () => 0
const calendarDay = () => new Date().setHours(0, 0, 0, 0)
const minute = () => Math.floor(Date.now() / 60_000)

/** A single clock serves the visible chat, including a reader left open while the device sleeps. */
export function useArticleMeta(card: LinkCard) {
  const first = card.published ?? '', second = card.modified ?? ''
  const clock = first.length > 10 || second.length > 10 ? minute : first || second ? calendarDay : constant
  useSyncExternalStore(clock === constant ? idle : subscribe, clock, constant)
  return metaParts(card)
}
