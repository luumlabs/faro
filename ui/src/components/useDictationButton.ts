import { useRef, type MouseEvent, type PointerEvent } from 'react'
import type { VoicePhase } from './chat/turn.ts'

/** One tap starts, a second stops. Releasing a hold stops it, while a cancelled pointer discards it. */
export function useDictationButton(voice: VoicePhase, start: () => void, finish: () => void, cancel: () => void, awaitingPermission: () => boolean) {
  const press = useRef<{ id: number; at: number; startedHere: boolean } | null>(null)
  const handled = useRef(false)
  return {
    onPointerDown(e: PointerEvent<HTMLButtonElement>) {
      if (e.button !== 0 || e.isPrimary === false || press.current || voice === 'transcribing') return
      handled.current = true
      press.current = { id: e.pointerId, at: e.timeStamp, startedHere: voice === 'idle' }
      try { e.currentTarget.setPointerCapture(e.pointerId) } catch {}
      if (voice === 'idle') start()
    },
    onPointerUp(e: PointerEvent<HTMLButtonElement>) {
      const p = press.current
      if (!p || p.id !== e.pointerId) return
      press.current = null
      if (awaitingPermission()) cancel()
      else if (!p.startedHere || e.timeStamp - p.at >= 450) finish()
    },
    onPointerCancel(e: PointerEvent<HTMLButtonElement>) {
      if (press.current?.id !== e.pointerId) return
      press.current = null
      cancel()
    },
    onClick(e: MouseEvent<HTMLButtonElement>) {
      // A pointer already acted. Keyboard and assistive-technology activations have no preceding press.
      if (handled.current && e.detail !== 0) { handled.current = false; return }
      handled.current = false
      if (voice === 'idle') start()
      else if (voice !== 'transcribing') finish()
    },
  }
}
