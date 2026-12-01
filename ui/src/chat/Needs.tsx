import { useContext, useEffect, useState, type RefObject } from 'react'
import { pendingNow } from '../api/asks.ts'
import { openTarget } from '../api/notifications.ts'
import { haptic } from '../api/platform.ts'
import { useStore } from '../api/store.ts'
import { stillNow } from '../components/explore/motion.ts'
import { t } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import { FollowContext } from './follow.ts'

/*
 * «Te toca»: what waits for her (a permission, a question), said over the field whenever its card is not in sight.
 * A long conversation, or the trunk with several topics, can leave the one thing only she can decide far above the
 * last words; this line is never more than one: what it is, how many more there are, and a touch that takes her to
 * its card (in this thread when it is here; in its own conversation when it is not). Once the card is on screen the
 * line goes: the card says it better.
 */

interface Owed {
  /** How its card is marked in the thread (`data-needs`, chat/Thread.tsx). */
  key: string
  title: string
  agentId: string
  conversationId: string | null
}

export function Needs({ scroller }: { scroller: RefObject<HTMLElement | null> }) {
  const approvals = useStore((s) => s.approvals)
  const asks = useStore((s) => s.asks)
  const owed: Owed[] = [
    ...approvals.map((a) => ({ key: `apr:${a.id}`, title: a.title, agentId: a.agentId, conversationId: a.conversationId })),
    ...asks.filter(pendingNow).map((a) => ({ key: `ask:${a.id}`, title: a.question, agentId: a.agentId, conversationId: a.conversationId ?? null })),
  ]
  const keys = owed.map((o) => o.key).join(' ')
  const follow = useContext(FollowContext)
  // Which of their cards are on screen now: one in sight is enough to say nothing here.
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    const root = scroller.current
    if (!root || !keys || typeof IntersectionObserver === 'undefined') return setSeen(false)
    const inSight = new Set<Element>()
    const watcher = new IntersectionObserver(
      (entries) => {
        for (const e of entries) e.isIntersecting ? inSight.add(e.target) : inSight.delete(e.target)
        setSeen(inSight.size > 0)
      },
      { root, threshold: 0.25 },
    )
    // Cards come and go with the thread's rows: looked for again whenever it changes. Only those of what is still
    // owed count: a question already answered, left on screen in its slide, must not hide the line.
    const owing = new Set(keys.split(' '))
    const watch = () => {
      watcher.disconnect()
      inSight.clear()
      const cards = [...root.querySelectorAll<HTMLElement>('[data-needs]')].filter((el) => owing.has(el.dataset.needs ?? ''))
      for (const el of cards) watcher.observe(el)
      if (!cards.length) setSeen(false)
    }
    watch()
    const rows = new MutationObserver(watch)
    rows.observe(root, { childList: true, subtree: true })
    return () => {
      rows.disconnect()
      watcher.disconnect()
    }
  }, [scroller, keys])

  const first = owed[0]
  if (!first || seen) return null
  const go = () => {
    void haptic('soft')
    const card = scroller.current?.querySelector<HTMLElement>(`[data-needs="${first.key}"]`)
    if (card) {
      // The thread stops following its end first: else the line going away (the card is in sight) would make room,
      // and the thread would settle back at the bottom with the card out of sight again.
      follow?.letGo()
      card.scrollIntoView({ block: 'center', behavior: stillNow() ? 'auto' : 'smooth' })
      // The card itself takes the focus, never its first button: a second Enter must not answer or approve anything.
      card.focus({ preventScroll: true })
    } else if (first.conversationId) openTarget({ kind: 'conversation', agentId: first.agentId, conversationId: first.conversationId })
    else window.dispatchEvent(new CustomEvent('faro:open-place', { detail: { place: 'bitacora' } }))
  }
  return (
    <button type="button" className="needs" onClick={go}>
      <span className="needs-ring" aria-hidden="true" />
      <span className="needs-words">
        <b>{t('chat.teToca')}</b>
        <span className="needs-what">{first.title}</span>
        {owed.length > 1 && <span className="needs-more">{t('ui.yNMas', { n: owed.length - 1 })}</span>}
      </span>
      <Icon name="chevron" size={13} className="chev" />
    </button>
  )
}
