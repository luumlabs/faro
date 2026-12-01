import { useEffect, useRef, useState } from 'react'
import { api, getState, useStore } from '../api/store.ts'
import { retryMedia } from '../api/media-cache.ts'
import { liveShown, liveShownWait, type LiveShown, type LiveSurface } from '../components/chat/live.ts'
import { connectorNamesFrom, knownConnectorNames, setConnectorNames, type ToolName } from '../components/chat/steps.ts'

/*
 * The conversation's small hooks: the names of her connections, a clock, a picture from the Mac, a value that does
 * not change faster than a person can read it, and the live picture's way of leaving.
 */

let connectorLoad: { key: string; promise: Promise<Map<string, ToolName>> } | undefined

/** Connection and plugin names («Exa», «Tablero»), loaded once and again whenever either list or connection changes. */
export function useConnectorNames(): Map<string, ToolName> {
  const key = useStore((s) => `${s.connectionEpoch}:${s.versions.mcp ?? 0}:${s.versions.plugins ?? 0}`)
  const [names, setNames] = useState(knownConnectorNames)
  useEffect(() => {
    let client: ReturnType<typeof api>
    try {
      client = api()
    } catch {
      return
    }
    if (connectorLoad?.key !== key) {
      const get = (path: string) =>
        client
          .get<unknown>(path)
          .catch(() => [])
      connectorLoad = { key, promise: Promise.all([get('/api/mcp'), get('/api/plugins')]).then(([servers, plugins]) => connectorNamesFrom(servers, plugins)) }
    }
    let alive = true
    void connectorLoad.promise.then((m) => {
      setConnectorNames(m)
      if (alive) setNames(m)
    })
    return () => {
      alive = false
    }
  }, [key])
  return names
}

/** A clock that ticks every `every` ms while `on`. */
export function useNow(on: boolean, every = 1000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), every)
    return () => clearInterval(id)
  }, [on, every])
  return now
}

/**
 * One of the Mac's images as an object URL, for as long as this is on screen. They need the auth header, so they are
 * fetched and handed to <img> as blobs (api/media-cache.ts): every hold is paired with its release.
 */
export function useMedia(id: string | undefined): { url?: string; failed: boolean } {
  const [state, setState] = useState<{ id?: string; url?: string; failed: boolean; failedAt?: number }>({ failed: false })
  const [again, setAgain] = useState(0)
  const epoch = useStore((s) => s.connectionEpoch)
  const clientEpoch = useStore((s) => s.clientEpoch)
  const online = useStore((s) => s.conn === 'online')
  // A picture that failed is held again when the connection comes back (once per change), not left failed for good.
  useEffect(() => {
    if (state.id === id && state.failed && retryMedia(state.failedAt, epoch, online)) setAgain((n) => n + 1)
  }, [id, state, epoch, online])
  useEffect(() => {
    if (!id) return
    let alive = true
    const failedAt = getState().connectionEpoch
    let found: ReturnType<typeof api>
    try {
      found = api()
    } catch {
      setState({ id, failed: true, failedAt })
      return
    }
    const client = found
    const held = client.holdMedia(id)
    held.then(
      (url) => alive && setState({ id, url, failed: false }),
      () => alive && setState({ id, failed: true, failedAt }),
    )
    return () => {
      alive = false
      client.releaseMedia(id, held)
    }
  }, [id, again, clientEpoch])
  return state.id === id ? { url: state.url, failed: state.failed } : { failed: false }
}

/**
 * A line that changes no faster than it can be read: each new one (a new `key`) stays at least `ms`; when they come
 * faster, what shows waits its time and then jumps to the newest. The same line with new words changes at once.
 */
export function useSteady<T extends { key: string; text: string; note?: string; state?: string }>(value: T, ms: number): T {
  const [shown, setShown] = useState(value)
  const since = useRef(Date.now())
  const latest = useRef(value)
  latest.current = value
  const same = shown.key === value.key
  const equal = same && shown.text === value.text && shown.note === value.note && shown.state === value.state
  useEffect(() => {
    if (equal) return
    if (same || ms <= 0) return setShown(latest.current)
    const wait = ms - (Date.now() - since.current)
    if (wait <= 0) {
      since.current = Date.now()
      return setShown(latest.current)
    }
    const id = setTimeout(() => {
      since.current = Date.now()
      setShown(latest.current)
    }, wait)
    return () => clearTimeout(id)
  }, [equal, same, ms, value.key])
  return ms <= 0 ? value : shown
}

/**
 * The live picture under a turn's line as it is on screen: there as soon as it is wanted, and, once it is not, for
 * as long as its leaving takes (components/chat/live.ts liveShown: a grace, then a slow fold).
 */
export function useLiveShown(wanted: LiveSurface | undefined, live: boolean, cut: boolean): LiveShown | undefined {
  const [shown, setShown] = useState<LiveShown | undefined>(wanted && { surface: wanted })
  const at = useRef(shown)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const step = () => {
      const now = Date.now()
      const next = liveShown(at.current, { wanted, live, cut, now })
      if (next?.surface !== at.current?.surface || next?.idleSince !== at.current?.idleSince || next?.foldSince !== at.current?.foldSince) setShown((at.current = next))
      const wait = liveShownWait(next, now)
      if (wait !== undefined) timer = setTimeout(step, wait + 16)
    }
    step()
    return () => clearTimeout(timer)
  }, [wanted, live, cut])
  // Wanted, it shows in the frame that asks for it; the state above only says how it leaves.
  if (wanted) return { surface: wanted }
  return cut ? undefined : shown
}
