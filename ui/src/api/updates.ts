import { useEffect, useSyncExternalStore } from 'react'
import type { UpdateState } from '../ajustes/logic.ts'
import { t } from '../i18n/index.ts'
import type { Tap } from './notices/rules.ts'

const isDesktop = () => typeof window !== 'undefined' && 'faroDesktop' in window

export interface MacUpdatesBridge {
  state(): Promise<UpdateState>
  check(): Promise<unknown>
  install(): Promise<unknown>
  rollback?(): Promise<unknown>
  onState(cb: (s: UpdateState) => void): () => void
}

export interface UpdateNotice {
  key: string
  id: string
  title: string
  body: string
  tap: Tap
}

const ANNOUNCED_KEY = 'faro.updates.announced'

/**
 * What an automatic GitHub Releases check on the Mac announces once: a version ready to install (never one that
 * already failed on this Mac, nor a source-tree dev run), or that Faro just finished updating itself.
 */
export function updateNotice(s: UpdateState | null | undefined): UpdateNotice | null {
  if (!s) return null
  if (s.status === 'available' && s.available?.version && !s.failedBefore && s.blocked !== 'dev') {
    const version = s.available.version
    return {
      key: `mac:${version}+${s.available.build ?? 0}`,
      id: 'faro-update',
      title: t('avisos.versionNueva'),
      body: s.blocked ? t('ajustes.hayVersionSinInstalar', { version }) : t('avisos.versionLista', { version }),
      tap: { target: { kind: 'settings', level: 'mac' } },
    }
  }
  if (s.updatedFrom && s.current?.version) {
    const version = s.current.version
    return {
      key: `mac-installed:${version}+${s.current.build ?? 0}`,
      id: 'faro-updated',
      title: t('avisos.faroActualizado'),
      body: t('avisos.ahoraVersion', { version }),
      tap: { target: { kind: 'settings', level: 'mac' } },
    }
  }
  return null
}

interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function readAnnounced(store: StorageLike | undefined): string[] {
  try {
    const raw = JSON.parse(store?.getItem(ANNOUNCED_KEY) ?? '[]')
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function saveAnnounced(store: StorageLike | undefined, list: string[]) {
  try {
    store?.setItem(ANNOUNCED_KEY, JSON.stringify(list.slice(-12)))
  } catch {}
}

let current: UpdateState | null = null
let viewingMac = 0
const subs = new Set<() => void>()

function setUpdate(next: UpdateState | null) {
  current = next
  subs.forEach((cb) => cb())
}

const defaultBridge = (): MacUpdatesBridge | undefined => (typeof window !== 'undefined' ? window.faroDesktop?.updates : undefined)

/**
 * Subscribes to `faroDesktop.updates` and announces each newly discovered version (or completed update) at most once.
 * `announce` returns `false` when the host could not surface it yet (e.g. backgrounded with system notices denied),
 * leaving it unrecorded so coming back to the front announces it as a quiet line.
 */
export function watchMacUpdates(
  announce: (n: UpdateNotice) => boolean | void,
  opts?: { bridge?: MacUpdatesBridge; storage?: StorageLike; visible?: () => boolean; viewing?: () => boolean },
): () => void {
  const bridge = opts?.bridge ?? (isDesktop() ? defaultBridge() : undefined)
  if (!bridge) return () => {}
  const store = opts?.storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined)
  const isVisible = opts?.visible ?? (() => typeof document !== 'undefined' && document.visibilityState === 'visible')
  const isViewing = opts?.viewing ?? (() => viewingMac > 0)

  const checkAnnounce = (s: UpdateState | null) => {
    const n = updateNotice(s)
    if (!n) return
    const seen = readAnnounced(store)
    if (seen.includes(n.key)) return
    // Already reading Ajustes › Esta Mac: she sees the line right there, so mark it seen without a duplicate banner.
    if (isViewing() && isVisible()) {
      saveAnnounced(store, [...seen, n.key])
      return
    }
    if (announce(n) === false) return
    saveAnnounced(store, [...seen, n.key])
  }

  let alive = true
  const onState = (s: UpdateState) => {
    if (!alive) return
    setUpdate(s)
    checkAnnounce(s)
  }
  void bridge
    .state()
    .then(onState)
    .catch(() => undefined)
  const off = bridge.onState(onState)
  const retryOnFocus = () => checkAnnounce(current)
  if (typeof window !== 'undefined' && !opts?.bridge) window.addEventListener('focus', retryOnFocus)
  return () => {
    alive = false
    off?.()
    if (typeof window !== 'undefined' && !opts?.bridge) window.removeEventListener('focus', retryOnFocus)
  }
}

/** Live update state on macOS; `viewing = true` marks «Esta Mac» as open so its own check does not raise a top banner. */
export function useMacUpdate(viewing = false): UpdateState | null {
  const state = useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      return () => void subs.delete(cb)
    },
    () => current,
  )
  useEffect(() => {
    if (!isDesktop()) return
    if (viewing) viewingMac++
    const bridge = defaultBridge()
    let alive = true
    void bridge
      ?.state?.()
      .then((s) => alive && setUpdate(s))
      .catch(() => undefined)
    const off = bridge?.onState?.((s) => alive && setUpdate(s))
    return () => {
      alive = false
      if (viewing) viewingMac = Math.max(0, viewingMac - 1)
      off?.()
    }
  }, [viewing])
  return isDesktop() ? state : null
}
