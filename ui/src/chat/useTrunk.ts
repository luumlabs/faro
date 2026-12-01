import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, getState, leftBehind, useStore } from '../api/store.ts'
import { readBackTo, trunkGroups, trunkNeedsPage, type StreamPage } from '../components/chat/trunk.ts'

/** A conversation whose rows this screen holds live: loaded, and read again after the last reconnect. */
const live = (conversationId: string) => !!getState().messages[conversationId] && !leftBehind(conversationId)

export function useTrunk(enabled: boolean, current: string, visible: boolean) {
  const epoch = useStore(s => s.connectionEpoch)
  const online = useStore(s => s.conn === 'online')
  const [page, setPage] = useState<StreamPage>()
  /** The connection the page on screen was read under: one from before a gap says nothing about what changed in it. */
  const [readUnder, setReadUnder] = useState(-1)
  const [legacy, setLegacy] = useState(false)
  const [error, setError] = useState(false)
  const cached = useStore(s => enabled ? s.messages : undefined)
  const generation = useRef(0)
  const refresh = useRef<() => void>(() => {})
  // What the page and the conversation on screen are now, for the events (the listener outlives a render).
  const seen = useRef({ page, current })
  seen.current = { page, current }
  const paging = useRef<AbortController | null>(null)
  useEffect(() => {
    const gen = ++generation.current
    if (!enabled) { setPage(undefined); setError(false); setLegacy(false); return }
    if (!online || !visible) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let retryDelay = 1000
    let reading = false, dirty = false, fresh = true, revision = 0
    const load = async () => {
      if (reading) { dirty = true; return }
      clearTimeout(retry)
      reading = true
      const started = revision
      try {
        const latest = await api().get<StreamPage>('/api/faro/stream', controller.signal)
        if (gen !== generation.current || started !== revision || !Array.isArray(latest?.messages) || !latest.trunkId) return
        const reset = fresh
        // Read again from the start (a new connection, the trunk shown again, a branch deleted): what she had opened
        // further up is read again too, so it is still there and checked.
        const next = reset ? await readBackTo(latest, seen.current.page?.messages[0]?.seq, async (seq) => {
          const prev = await api().get<StreamPage>(`/api/faro/stream?before=${seq}`, controller.signal)
          return gen === generation.current && started === revision && Array.isArray(prev?.messages) ? prev : undefined
        }) : latest
        if (!next || gen !== generation.current || started !== revision) return
        setLegacy(false)
        setReadUnder(epoch)
        fresh = false
        setPage(prev => {
          if (!prev || reset || !next.hasMore || !prev.messages.length || !next.messages.length) return next
          const first = next.messages[0]!.seq
          if (first > prev.messages.at(-1)!.seq) return next
          const earlier = prev.messages.filter(m => m.seq < first)
          return earlier.length ? { ...next, messages: [...earlier, ...next.messages], hasMore: prev.hasMore } : next
        })
        retryDelay = 1000
        setError(false)
      } catch (e) {
        const status = (e as { status?: number })?.status
        if (gen !== generation.current) return
        if (status === 404) { setLegacy(true); return }
        setError(true)
        if (!status || status >= 500 || status === 408 || status === 429) {
          retry = setTimeout(load, retryDelay)
          retryDelay = Math.min(15_000, retryDelay * 2)
        }
      } finally {
        reading = false
        if (dirty && !controller.signal.aborted) { dirty = false; queue() }
      }
    }
    function queue() {
      if (!timer) timer = setTimeout(() => { timer = undefined; void load() }, 120)
    }
    refresh.current = queue
    void load()
    const off = api().on(e => {
      if (e.type === 'conversation.updated' && e.deleted) {
        fresh = true
        revision++
        paging.current?.abort()
        setPage(prev => prev && ({ ...prev, messages: prev.messages.filter(m => m.conversationId !== e.deleted), branches: prev.branches.filter(b => b.id !== e.deleted) }))
      }
      if (trunkNeedsPage(e, seen.current.page, seen.current.current, live)) queue()
    })
    return () => { generation.current++; refresh.current = () => {}; clearTimeout(timer); clearTimeout(retry); paging.current?.abort(); controller.abort(); off() }
  }, [enabled, online, epoch, visible])
  const earlier = useCallback(async () => {
    const before = page?.messages[0]?.seq
    if (!before || !enabled || !online || !visible || (paging.current && !paging.current.signal.aborted)) return
    const gen = generation.current
    const request = new AbortController()
    paging.current = request
    try {
      const prev = await api().get<StreamPage>(`/api/faro/stream?before=${before}`, request.signal)
      if (generation.current !== gen || request.signal.aborted) return
      setPage(now => now && now.messages[0]?.seq === before ? { ...now, messages: [...prev.messages, ...now.messages], hasMore: prev.hasMore } : now)
    } finally { if (paging.current === request) paging.current = null }
  }, [page, enabled, online, visible])
  // Once the page is from this connection, it is the truth for the conversations the reconnect left unread; until it
  // lands, what the screen held stays as it was (nothing leaves and comes back).
  const groups = useMemo(() => page && cached && current ? trunkGroups(page, cached, current, readUnder === epoch ? leftBehind : undefined) : undefined, [page, cached, current, readUnder, epoch])
  return { page, groups, earlier, error, legacy, refresh }
}
