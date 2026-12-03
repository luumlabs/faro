import { useContext } from 'react'
import { openExternal } from '../api/platform.ts'
import { ControlArt } from '../art/ControlArt.tsx'
import { Lighthouse } from '../art/Lighthouse.tsx'
import { Mark } from '../art/Marks.tsx'
import { chipWords } from '../components/chat/refs.ts'
import { stillNow } from '../components/explore/motion.ts'
import { brandOfAddress } from '../art/marks.ts'
import { t } from '../i18n/index.ts'
import type { StoredRef } from '../../../shared/articles.ts'
import { FollowContext } from './follow.ts'
import { useReader } from './Reader.tsx'
import '../styles/senalado.css'

/*
 * What she points to, as chips (docs/visual/diseno-articulos.md §1.7): in the field while she writes (each with its
 * drawn cross), and under her words in her bubble once sent. A card shows the site's drawn mark (when the house has
 * one) and its title; words she selected show themselves in Faro's letter, and words of Faro's own answer carry the
 * small lighthouse in front: they are Faro's, not hers. Everything here is text.
 */

function Face({ r }: { r: StoredRef }) {
  const brand = r.url ? brandOfAddress(r.url) : undefined
  const words = r.kind === 'card' || r.kind === 'source'
  return (
    <>
      {r.kind === 'answer' ? <Lighthouse size={14} lit={false} className="rf-faro" /> : brand ? <Mark mark={{ kind: 'brand', id: brand }} className="rf-brand" /> : null}
      <span className={words ? 'rf-words' : 'rf-words rf-quote'}>{chipWords(r)}</span>
    </>
  )
}

/** The chips in the field, as items of its list of attachments: a cross takes each one out. */
export function FieldChips({ refs, onRemove }: { refs: readonly StoredRef[]; onRemove: (i: number) => void }) {
  return (
    <>
      {refs.map((r, i) => {
        const name = t('articulos.quitarSenalado', { what: chipWords(r) })
        return (
          <li key={i} className={`rf rf-${r.kind}`}>
            <Face r={r} />
            <button type="button" className="rf-x" aria-label={name} title={name} onClick={() => onRemove(i)}>
              <ControlArt name="close" />
            </button>
          </li>
        )
      })}
    </>
  )
}

/** The light passes once over words of Faro's she pointed to, where they are in the conversation. */
function showAnswer(message: string, letGo?: () => void) {
  const el = document.querySelector<HTMLElement>(`.prose[data-message="${CSS.escape(message)}"]`)
  const s = el?.closest<HTMLElement>('.thread')
  if (!el || !s) return
  letGo?.()
  s.scrollTo({ top: s.scrollTop + el.getBoundingClientRect().top - s.getBoundingClientRect().top - s.clientHeight / 3, behavior: stillNow() ? 'auto' : 'smooth' })
  el.removeAttribute('data-pointed')
  void el.offsetWidth
  el.setAttribute('data-pointed', '')
  window.setTimeout(() => el.removeAttribute('data-pointed'), 1600)
}

/** Her bubble's chips: a touch opens what each points to (the reader, at the passage; or Faro's words, lit once). */
export function RefChips({ refs }: { refs: readonly StoredRef[] }) {
  const reader = useReader()
  const follow = useContext(FollowContext)
  const go = (r: StoredRef, from: HTMLElement) => {
    if ((r.kind === 'card' || r.kind === 'page') && r.ref !== undefined && r.url) {
      const card = { url: r.url, site: r.site ?? '', title: r.title ?? r.site ?? '' }
      if (reader) reader.open({ message: r.message, ref: r.ref, card, from, ...(r.kind === 'page' && r.quote ? { find: r.quote } : {}) })
      else openExternal(r.url)
    } else {
      reader?.reserve()
      if (r.kind === 'answer') showAnswer(r.message, follow?.letGo)
      else if (r.url) openExternal(r.url)
    }
  }
  return (
    <ul className="rf-list" aria-label={t('articulos.senalado')}>
      {refs.map((r, i) => (
        <li key={i}>
          <button type="button" className={`rf rf-${r.kind}`} aria-description={r.kind === 'answer' ? t('articulos.deLaRespuesta') : undefined} onClick={(e) => go(r, e.currentTarget)}>
            <Face r={r} />
          </button>
        </li>
      ))}
    </ul>
  )
}
