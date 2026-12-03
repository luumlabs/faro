import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, useStore, type Agent, type TaskProgress } from '../api/store.ts'
import { ownWords } from '../api/failed.ts'
import { plainStep } from '../components/chat/steps.ts'
import { holdInertOutside } from '../components/inert.ts'
import { Lighthouse } from '../art/Lighthouse.tsx'
import { ago } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import { plainTitle } from '../../../shared/plain-title.ts'
import { asleepIn, sheetSections } from './sheet-sections.ts'

/*
 * With whom, and which session: the one quiet sheet behind the name at the top of the conversation. Two lists and
 * nothing else — her agents (to talk to another one) and this agent's sessions (open one, start a new one, rename one
 * in its own line, delete one after a second tap). Titles are the server's: Faro gives each chat a short one, and the
 * name she gives one is hers for good (server/src/agents/titles.ts). Every screen hears a new one (conversation.updated).
 * A session with no title yet is named by its last line or the line a search found, as plain words (an older Mac sends
 * an agent's line with its Markdown).
 *
 * On the Mac it drops from the name like a small sheet of paper; on the iPhone it rises from the bottom. Either way
 * it takes the keyboard while it is open (Tab stays inside, Esc closes it) and gives the focus back when it goes.
 */

export interface Conversation {
  /** Present on a direct room lookup from a server that knows the canonical trunk. */
  isTrunk?: boolean
  id: string
  agentId: string
  title: string
  kind?: 'chat' | 'task' | 'delegation'
  incognito?: boolean
  updatedAt: string
  lastMessage?: string
  /** A search's hit: the bit of the session that has her words. */
  match?: string
  /** Structured progress persisted on the conversation (C3). */
  taskProgress?: TaskProgress
}

export type SessionPulse = 'turn' | 'running' | 'idle'

export interface SessionPulseState {
  running?: Record<string, string>
  approvals?: readonly { conversationId?: string | null; agentId?: string | null }[]
  asks?: readonly { conversationId?: string | null; agentId?: string | null; status?: string; later?: boolean; replyPolicy?: string; vaultReview?: unknown; vaultEdit?: unknown }[]
  handoffs?: readonly { conversationId: string; agentId?: string }[]
  control?: Record<string, { why?: string }>
  macHeld?: string | null
  taskProgress?: Record<string, TaskProgress>
}

const EMPTY_REC: Record<string, never> = {}
const EMPTY_LIST: readonly never[] = []

const askWaitingNow = (a: { status?: string; later?: boolean; replyPolicy?: string; vaultReview?: unknown; vaultEdit?: unknown }) =>
  a.status === 'open' && (!a.later || a.replyPolicy === 'choice_only' || !!a.vaultReview || !!a.vaultEdit)

/** Whether a session is waiting for her turn, actively running, or calm. */
export function sessionStatus(conversationId: string, s: SessionPulseState): SessionPulse {
  if ((s.approvals ?? EMPTY_LIST).some((a) => a.conversationId === conversationId)) return 'turn'
  if ((s.asks ?? EMPTY_LIST).some((a) => a.conversationId === conversationId && askWaitingNow(a))) return 'turn'
  if ((s.handoffs ?? EMPTY_LIST).some((h) => h.conversationId === conversationId)) return 'turn'
  const why = s.control?.[conversationId]?.why
  if (why === 'handoff' || why === 'person' || s.macHeld === conversationId) return 'turn'
  // Running wins: «paused» is both a task that was interrupted (she is to say «sigue») and, for a moment, one whose
  // step she just decided waits for the turn that takes it in. It is her turn only while nothing works on it.
  if (s.running && conversationId in s.running) return 'running'
  if (s.taskProgress?.[conversationId]?.status === 'paused') return 'turn'
  return 'idle'
}

/** Whether an agent has any session waiting for her turn or actively working. */
export function agentStatus(agentId: string, s: SessionPulseState, conversations?: readonly Conversation[]): SessionPulse {
  if ((s.approvals ?? EMPTY_LIST).some((a) => a.agentId === agentId)) return 'turn'
  if ((s.asks ?? EMPTY_LIST).some((a) => a.agentId === agentId && askWaitingNow(a))) return 'turn'
  if ((s.handoffs ?? EMPTY_LIST).some((h) => h.agentId === agentId)) return 'turn'
  if (conversations?.some((c) => c.agentId === agentId && sessionStatus(c.id, s) === 'turn')) return 'turn'
  if (Object.values(s.running ?? EMPTY_REC).includes(agentId)) return 'running'
  if (conversations?.some((c) => c.agentId === agentId && sessionStatus(c.id, s) === 'running')) return 'running'
  return 'idle'
}

export function Sessions({
  agent,
  current,
  inTrunk,
  onTrunk,
  onAgent: _onAgent,
  onOpen,
  onNew,
  onNewIncognito,
  onDeleted,
  onClose,
}: {
  agent: Agent
  /** The conversation on screen. */
  inTrunk?: boolean
  onTrunk?: (id: string) => void
  current: string | undefined
  onAgent: (id: string) => void
  onOpen: (c: Conversation) => void
  onNew: () => void
  /** A page that is not kept and from which nothing is learned. */
  onNewIncognito: () => void
  /** A session was deleted (the one on screen, when `id` is `current`). */
  onDeleted: (id: string) => void
  onClose: () => void
}) {
  const treeAvailable = agent.role === 'main' && !!onTrunk
  const [trunkId, setTrunkId] = useState<string>()
  const version = useStore((s) => s.versions.conversation ?? 0)
  const running = useStore((s) => s.running) ?? EMPTY_REC
  const approvals = useStore((s) => s.approvals) ?? EMPTY_LIST
  const asks = useStore((s) => s.asks) ?? EMPTY_LIST
  const handoffs = useStore((s) => s.handoffs) ?? EMPTY_LIST
  const control = useStore((s) => s.control) ?? EMPTY_REC
  const macHeld = useStore((s) => s.macHeld) ?? null
  const taskProgress = useStore((s) => s.taskProgress) ?? EMPTY_REC
  const pulseState: SessionPulseState = { running, approvals, asks, handoffs, control, macHeld, taskProgress }
  const [list, setList] = useState<Conversation[] | null>(null)
  const [failed, setFailed] = useState('')
  const [confirming, setConfirming] = useState<string>()
  // The session she is naming, and the name as she types it.
  const [renaming, setRenaming] = useState<string>()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  // The branches asleep (unwritten in for a long while): listed apart, under their own heading.
  const [dormant, setDormant] = useState<ReadonlySet<string>>(() => new Set())
  // Her search over this agent's sessions: what she typed, and what the Mac found for it.
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<{ q: string; rows: Conversation[] } | null>(null)
  const layer = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose

  const load = useCallback(() => {
    let alive = true
    if (treeAvailable) {
      void api().get<{ trunkId?: string; branches?: unknown; dormantIds?: unknown }>('/api/branches').then(tree => {
        if (!alive) return
        setTrunkId(tree?.trunkId)
        setDormant(asleepIn(tree))
      }).catch(() => undefined)
    } else setTrunkId(undefined)
    api()
      .get<Conversation[]>(`/api/agents/${agent.id}/conversations`)
      .then(
        (rows) => alive && (setList(Array.isArray(rows) ? rows : []), setFailed('')),
        (e) => alive && setFailed(ownWords(e, 'chat.noPudeLasSesiones')),
      )
    return () => {
      alive = false
    }
  }, [agent.id, treeAvailable])
  useEffect(() => load(), [load, version])

  // Asked a moment after she stops typing; what comes back for an older query is not shown.
  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) return setFound(null)
    let alive = true
    const cancelled = new AbortController()
    const wait = window.setTimeout(() => {
      api()
        .get<Conversation[]>(`/api/agents/${agent.id}/conversations?q=${encodeURIComponent(q)}`, cancelled.signal)
        .then(
          (rows) => alive && (setFound({ q, rows: Array.isArray(rows) ? rows : [] }), setFailed('')),
          (e) => alive && setFailed(ownWords(e, 'chat.noPudeLasSesiones')),
        )
    }, 250)
    return () => {
      alive = false
      clearTimeout(wait)
      cancelled.abort()
    }
  }, [query, agent.id, version])
  const sections = sheetSections(found ? found.rows : list, trunkId, dormant)
  const anyBranch = sections.some((s) => (s.kind === 'branch' || s.kind === 'dormant') && s.rows.length > 0)

  // It takes the screen while it is open: the rest is inert, Esc closes it, and the focus starts inside.
  useEffect(() => {
    const el = panel.current
    if (!el || !layer.current) return
    const release = holdInertOutside(layer.current)
    el.querySelector<HTMLElement>('[aria-current="true"]')?.focus({ preventScroll: true })
    if (!el.contains(document.activeElement)) el.focus({ preventScroll: true })
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // Esc in a search with words in it empties the search (its own handler); the sheet stays. In a name she is
      // typing, it leaves the name as it was.
      const box = e.target as HTMLInputElement | null
      if (box?.classList?.contains('sheet-search') && box.value) return
      if (box?.classList?.contains('sheet-rename-box')) return
      e.preventDefault()
      e.stopPropagation()
      close.current()
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      release()
    }
  }, [])

  const remove = async (id: string) => {
    if (busy) return
    setBusy(true)
    try {
      await api().del(`/api/conversations/${id}`)
      setList((rows) => rows?.filter((c) => c.id !== id) ?? rows)
      setFound((f) => (f ? { ...f, rows: f.rows.filter((c) => c.id !== id) } : f))
      setConfirming(undefined)
      onDeleted(id)
    } catch (e) {
      setFailed(ownWords(e, 'chat.noPudeBorrarla'))
    } finally {
      setBusy(false)
    }
  }

  const startRename = (c: Conversation) => {
    setConfirming(undefined)
    setRenaming(c.id)
    setName(c.title)
  }
  const stopRename = () => {
    setRenaming(undefined)
    panel.current?.focus({ preventScroll: true })
  }
  const rename = async (id: string) => {
    const title = name.trim()
    if (busy || !title) return
    setBusy(true)
    try {
      const saved = await api().patch<Conversation>(`/api/conversations/${id}`, { title })
      const named = typeof saved?.title === 'string' ? saved.title : title
      const put = (rows: Conversation[]) => rows.map((c) => (c.id === id ? { ...c, title: named } : c))
      setList((rows) => (rows ? put(rows) : rows))
      setFound((f) => (f ? { ...f, rows: put(f.rows) } : f))
      setFailed('')
      stopRename()
    } catch (e) {
      setFailed(ownWords(e, 'chat.noPudeRenombrarla'))
    } finally {
      setBusy(false)
    }
  }

  return createPortal(
    <div ref={layer} className="sheet-layer" data-modal>
      <div className="sheet-veil" onClick={onClose} />
      <div ref={panel} className="sheet" role="dialog" aria-modal="true" aria-label={t('chat.temas')} tabIndex={-1}>
        <section aria-labelledby="sheet-sessions">
          <div className="sheet-head">
            <h2 id="sheet-sessions" className="sheet-label">
              {t('chat.temas')}
            </h2>
            <span className="sheet-new">
              <button type="button" className="link" onClick={onNewIncognito}>
                {t('chat.efimero')}
              </button>
              <button type="button" className="link" onClick={onNew}>
                {trunkId ? t('chat.nuevaRama') : t('chat.hiloLimpio')}
              </button>
              <button type="button" className="sheet-close" aria-label={t('ajustes.cerrar')} onClick={onClose}>
                <Icon name="close" size={14} />
              </button>
            </span>
          </div>
          {failed && (
            <p className="sheet-quiet" role="alert">
              {failed}
            </p>
          )}
          {trunkId && onTrunk && <button type="button" className="tree-home" aria-current={inTrunk ? 'page' : undefined}
            onClick={() => inTrunk ? onClose() : onTrunk(trunkId)}>
            <Lighthouse size={24} /><span><strong>{t('chat.tronco')}</strong><small>{t('chat.todoElHilo')}</small></span>
          </button>}
          {trunkId && <h3 className="tree-heading">{t('chat.ramas')}</h3>}
          {trunkId && list && !anyBranch && !query && <p className="sheet-quiet">{t('chat.sinRamas')}</p>}
          {(list?.length ?? 0) > 6 || query ? (
            <input
              className="sheet-search"
              type="search"
              value={query}
              placeholder={t('chat.buscarTemas')}
              aria-label={t('chat.buscarTemas')}
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              onChange={(e) => setQuery(e.target.value)}
              // Esc empties the box first; with nothing in it, the sheet closes as always.
              onKeyDown={(e) => {
                if (e.key === 'Escape' && query) {
                  e.preventDefault()
                  e.stopPropagation()
                  setQuery('')
                }
              }}
            />
          ) : null}
          {list && !list.length && !failed && !found && <p className="sheet-quiet">{t('chat.sinSesiones')}</p>}
          <p className="sheet-quiet" aria-live="polite">
            {found && !found.rows.length ? t('chat.nadaCon', { q: found.q }) : ''}
          </p>
          {sections.filter(section => section.rows.length).map(section => <Fragment key={section.kind}>
          {section.kind === 'dormant' && <h3 className="tree-heading">{t('chat.ramasDormidas')}</h3>}
          {section.kind === 'task' && <h3 className="tree-heading">{t('chat.sesionesDeTareas')}</h3>}
          {section.kind === 'private' && <h3 className="tree-heading">{t('chat.efimero')}</h3>}
          <ul className={section.kind === 'branch' || section.kind === 'dormant' ? "sheet-list tree-branches" : "sheet-list"}>
            {section.rows.map((c) =>
              confirming === c.id ? (
                <li key={c.id} className="sheet-confirm">
                  <span>{t('chat.borrarEstaSesion')}</span>
                  <button type="button" className="btn" disabled={busy} onClick={() => void remove(c.id)}>
                    {t('chat.borrar')}
                  </button>
                  {/* El foco cae en «Cancelar»: un Intro repetido nunca borra. */}
                  <button type="button" className="btn quiet" autoFocus onClick={() => setConfirming(undefined)}>
                    {t('chat.cancelar')}
                  </button>
                </li>
              ) : renaming === c.id ? (
                <li key={c.id} className="sheet-rename">
                  <form
                    onSubmit={(e) => {
                      e.preventDefault()
                      void rename(c.id)
                    }}
                  >
                    <input
                      className="sheet-rename-box"
                      value={name}
                      maxLength={80}
                      aria-label={t('chat.nombreDeLaSesion')}
                      autoFocus
                      onFocus={(e) => e.currentTarget.select()}
                      onChange={(e) => setName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key !== 'Escape') return
                        e.preventDefault()
                        e.stopPropagation()
                        stopRename()
                      }}
                    />
                    <button type="submit" className="btn" disabled={busy || !name.trim()}>
                      {t('chat.guardarNombre')}
                    </button>
                    <button type="button" className="btn quiet" onClick={stopRename}>
                      {t('chat.cancelar')}
                    </button>
                  </form>
                </li>
              ) : (() => {
                const status = sessionStatus(c.id, pulseState)
                const progress = taskProgress[c.id] ?? c.taskProgress
                // Incognito keeps its subject and steps out of the sessions sheet.
                const step = !c.incognito && status === 'running' && progress?.currentStep ? plainStep(progress.currentStep) : undefined
                const when = ago(c.updatedAt)
                const detail = c.match ? `${when} · ${c.match}` : step || when
                return (
                  <li key={c.id} className={`sheet-row${status === 'running' ? ' is-live' : status === 'turn' ? ' is-turn' : ''}`}>
                    <button type="button" className="sheet-item" aria-current={c.id === current ? 'true' : undefined} onClick={() => (c.id === current ? onClose() : onOpen(c))}>
                      <span className="sheet-name">{c.title || plainTitle(c.lastMessage || c.match || '') || t('chat.sesionNueva')}</span>
                      <span className="sheet-sub">
                        {status !== 'idle' && (
                          <span className={`sheet-state ${status}`}>
                            <span className="sheet-dot" aria-hidden="true" />
                            {t(status === 'turn' ? 'chat.sesionTeToca' : 'chat.sesionActiva')}
                          </span>
                        )}
                        {status !== 'idle' && detail ? ' · ' : ''}
                        {detail}
                      </span>
                    </button>
                    {/* An incognito session shows no name here, so it has none to change. */}
                    {!c.incognito && (
                      <button type="button" className="sheet-ren" aria-label={t('chat.renombrarSesionTitulo', { title: c.title || t('chat.sesionNueva') })} title={t('chat.renombrar')} onClick={() => startRename(c)}>
                        <Icon name="pencil" size={13} />
                      </button>
                    )}
                    <button type="button" className="sheet-del" aria-label={t('chat.borrarSesionTitulo', { title: c.title || t('chat.sesionNueva') })} title={t('chat.borrar')}
                      onClick={() => {
                        setRenaming(undefined)
                        setConfirming(c.id)
                      }}
                    >
                      <Icon name="trash" size={15} />
                    </button>
                  </li>
                )
              })(),
            )}
          </ul>
          </Fragment>)}
        </section>
      </div>
    </div>,
    document.body,
  )
}
