import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { openChat } from '../api/notifications.ts'
import { api, pendingComposerText, requestComposerText, useStore } from '../api/store.ts'
import { hasLearned, left, readLearned, rested, talkWords, touched, type Bubble, type LearnedSaid } from '../components/learned.ts'
import { t } from '../i18n/index.ts'

/*
 * «Aprendí algo de ti», said so that it can be looked at. The line that says it (in the Bitácora, or the note that
 * comes while she is in Faro) opens a bubble under it with what was learned, each thing in the words it is kept in:
 * resting the pointer on the line (the Mac), or touching it. Under them, one thing to do: «Hablar sobre esto», which
 * takes her to the chat with that already in the field, for her to say what she wants about it.
 * What was learned is read when the bubble opens, never before, and kept only while it is open: what she forgets
 * is never shown again from a copy kept for later (a memory change while it is open reads it again).
 */

/** The read in flight or just made for an open bubble; it goes when the bubble closes (see `Learned`). */
const read = new Map<string, Promise<LearnedSaid>>()

/** What the reflections `ids` learned (server/src/services/today.ts learnedIn); a read that failed is tried again. */
function learned(ids: string[]): Promise<LearnedSaid> {
  const key = ids.join(',')
  let p = read.get(key)
  if (!p) {
    p = api()
      .get(`/api/today/learned?ids=${encodeURIComponent(key)}`)
      .then(readLearned)
    read.set(key, p)
    p.catch(() => read.delete(key))
  }
  return p
}

/** To the chat, with what it is about in the field: the chat in front takes it; otherwise the chat comes to the front. */
function talk(said: LearnedSaid) {
  const words = talkWords(said, { about: t('ui.sobreLoQueAprendiste'), profile: t('ui.sobreLoQueSabes') })
  if (!words) return
  requestComposerText(words)
  if (pendingComposerText()) openChat()
}

/**
 * `ids`: the reflections the line stands for. `children`: the line's own words. `onOpen`: told when the bubble
 * opens and closes (a note that goes by itself waits meanwhile).
 */
export function Learned({ ids, className, children, onOpen }: { ids: string[]; className?: string; children: ReactNode; onOpen?: (open: boolean) => void }) {
  const [bubble, setBubble] = useState<Bubble>('closed')
  const [said, setSaid] = useState<LearnedSaid | 'failed' | null>(null)
  const box = useRef<HTMLSpanElement>(null)
  const timer = useRef<number | undefined>(undefined)
  const open = bubble !== 'closed'
  const memory = useStore((s) => s.versions.memory ?? 0)
  const key = ids.join(',')
  const told = useRef(onOpen)
  told.current = onOpen

  useEffect(() => {
    if (!open) return
    let alive = true
    learned(key.split(',')).then(
      (s) => alive && setSaid(s),
      () => alive && setSaid('failed'),
    )
    return () => {
      alive = false
      // Not kept for later: she may forget what it says before the bubble opens again.
      read.delete(key)
      setSaid(null)
    }
  }, [open, key, memory])

  // Open: a touch anywhere else, or Esc, closes it.
  useEffect(() => {
    if (!open) return
    told.current?.(true)
    const out = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setBubble('closed')
    }
    // Esc closes the bubble and is spent there: a permission card holding the keys must not also take it as its «No».
    // In the capture phase, so it is spent before any other listener on the window sees it.
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      setBubble('closed')
    }
    document.addEventListener('pointerdown', out, true)
    window.addEventListener('keydown', esc, true)
    return () => {
      document.removeEventListener('pointerdown', out, true)
      window.removeEventListener('keydown', esc, true)
      told.current?.(false)
    }
  }, [open])
  useEffect(() => () => clearTimeout(timer.current), [])

  // Only a pointer that can rest (a mouse): a finger touches, and that is the click below.
  const soon = (e: ReactPointerEvent, next: (b: Bubble) => Bubble, ms: number) => {
    if (e.pointerType !== 'mouse') return
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setBubble(next), ms)
  }

  return (
    <span ref={box} className={`learned${className ? ` ${className}` : ''}`} onPointerEnter={(e) => soon(e, rested, 250)} onPointerLeave={(e) => soon(e, left, 300)}>
      <button
        type="button"
        className="learned-line"
        aria-expanded={open}
        onClick={() => {
          clearTimeout(timer.current)
          setBubble(touched)
        }}
      >
        {children}
      </button>
      {open && (
        <div className="learned-bubble" role="group" aria-label={t('ui.loQueAprendi')}>
          {said === null ? (
            <p className="learned-quiet" role="status">
              {t('ui.mirandoLoAprendido')}
            </p>
          ) : said === 'failed' ? (
            <p className="learned-quiet" role="alert">
              {t('ui.noPudeLeerAprendido')}
            </p>
          ) : !hasLearned(said) ? (
            <p className="learned-quiet">{t('ui.nadaGuardado')}</p>
          ) : (
            <>
              {said.items.length ? (
                <ul className="learned-list selectable">
                  {said.items.map((i) => (
                    <li key={i.id}>{i.text}</li>
                  ))}
                </ul>
              ) : (
                <p className="learned-profile selectable">{said.profile}</p>
              )}
              {said.more > 0 && <p className="learned-quiet">{t('ui.yNMas', { n: said.more })}</p>}
              <button
                type="button"
                className="link learned-talk"
                onClick={() => {
                  setBubble('closed')
                  talk(said)
                }}
              >
                {t('ui.hablarDeEsto')}
              </button>
            </>
          )}
        </div>
      )}
    </span>
  )
}
