import type { App } from '../app.ts'
import { bus } from '../bus.ts'
import {
  handoffIdleMs,
  isHandoffStale,
  type ActiveHandoff,
  type NativeControlView,
} from '../../../shared/handoffs.ts'

export interface NativeTarget {
  app: string
  pid?: number
  frame?: Record<string, number>
  windowId?: number
  title?: string
  paymentIntentId?: string
}

/** Rich runtime state for an active Mac control hold (`mac_handoff` or live view `take`). */
export type NativeControlState = {
  conversationId: string
  handoffId?: string
  reason: 'handoff' | 'person'
  waiting: boolean
  why?: string
  app?: string
  agentId?: string
  owner?: string
  since: number
  lastActivityAt: number
  resumable: boolean
  stale?: boolean
}

type State = {
  targets: Map<string, NativeTarget>
  held?: string
  control?: NativeControlState
  revision: number
}

const states = new WeakMap<App, State>()

/**
 * Per-app Mac live-view targets and current human control holder, the saved hold included however old it is: she may
 * have kept working at the Mac with her own hands, which never touches it (the sweep gives it back once she is away).
 */
export function nativeViewState(app: App): State {
  let state = states.get(app)
  if (!state) {
    state = { targets: new Map(), revision: 0 }
    const held = app.db?.setting?.<any>('computer.live.hold', null)
    if (held?.conversation && held?.target?.app) {
      const now = Date.now()
      const since = typeof held.since === 'number' ? held.since : now
      const lastActivityAt = typeof held.lastActivityAt === 'number' ? held.lastActivityAt : since
      state.held = held.conversation
      state.targets.set(held.conversation, held.target)
      state.control = {
        conversationId: held.conversation,
        ...(typeof held.handoffId === 'string'
          ? { handoffId: held.handoffId }
          : typeof held.lease === 'string'
            ? { handoffId: held.lease }
            : {}),
        reason: held.reason === 'handoff' ? 'handoff' : 'person',
        waiting: held.waiting === true,
        ...(typeof held.why === 'string' ? { why: held.why } : {}),
        app: held.target.app,
        ...(typeof held.agentId === 'string' ? { agentId: held.agentId } : {}),
        ...(typeof held.owner === 'string' ? { owner: held.owner } : {}),
        since,
        lastActivityAt,
        resumable: held.resumable === true || held.resume === true,
        ...(held.stale === true || isHandoffStale(lastActivityAt, now) ? { stale: true } : {}),
      }
    }
    states.set(app, state)
  }
  return state
}

/** Formats the active Mac hold for `/api/state`, `/api/handoffs`, and WebSocket events. */
export function nativeControlView(app: App, now = Date.now()): NativeControlView | null {
  const state = nativeViewState(app)
  const conversationId = state.control?.conversationId ?? state.held
  if (!conversationId) return null
  const c = state.control
  const targetApp = c?.app ?? state.targets.get(conversationId)?.app
  const since = c?.since ?? now
  const lastActivityAt = c?.lastActivityAt ?? since
  return {
    conversationId,
    ...(c?.agentId ? { agentId: c.agentId } : {}),
    ...(c?.handoffId ? { controlId: c.handoffId } : {}),
    ...(c?.owner ? { owner: c.owner } : {}),
    reason: c?.reason ?? 'person',
    waiting: c?.waiting ?? false,
    ...(c?.why ? { why: c.why } : {}),
    ...(targetApp ? { app: targetApp } : {}),
    since,
    lastActivityAt,
    idleMs: handoffIdleMs(lastActivityAt, now),
    stale: Boolean(c?.stale || isHandoffStale(lastActivityAt, now)),
  }
}

function conversationAgentId(app: App, conversationId: string): string | undefined {
  try {
    return app.conversations?.get?.(conversationId)?.agentId
  } catch {
    return undefined
  }
}

/** Lists every currently held Browser or Mac handoff for `/api/state`, `/api/handoffs`, and Wave 2 UI C6 banners. */
export function listActiveHandoffs(app: App, now = Date.now()): ActiveHandoff[] {
  const out: ActiveHandoff[] = []
  const browserControls = app.bridge?.controls?.(now) ?? []
  for (const c of browserControls) {
    const agentId = conversationAgentId(app, c.sessionKey)
    out.push({
      surface: 'browser',
      conversationId: c.sessionKey,
      ...(agentId ? { agentId } : {}),
      ...(c.controlId ? { controlId: c.controlId } : {}),
      reason: c.reason,
      waiting: c.waiting,
      ...(c.why ? { why: c.why } : {}),
      ...(c.site ? { site: c.site } : {}),
      ...(c.newSite ? { newSite: true } : {}),
      since: c.since,
      lastActivityAt: c.lastActivityAt,
      idleMs: c.idleMs,
      stale: c.stale,
      canReturn: !!c.controlId,
      canRelease: true,
    })
  }
  const mac = nativeControlView(app, now)
  if (mac) {
    const agentId = mac.agentId ?? conversationAgentId(app, mac.conversationId)
    out.push({
      surface: 'mac',
      conversationId: mac.conversationId,
      ...(agentId ? { agentId } : {}),
      ...(mac.controlId ? { controlId: mac.controlId } : {}),
      reason: mac.reason,
      waiting: mac.waiting,
      ...(mac.why ? { why: mac.why } : {}),
      ...(mac.app ? { app: mac.app } : {}),
      since: mac.since,
      lastActivityAt: mac.lastActivityAt,
      idleMs: mac.idleMs,
      stale: mac.stale,
      canReturn: true,
      canRelease: true,
    })
  }
  out.sort((a, b) => a.since - b.since)
  return out
}

/** Emits the canonical `{ type: 'handoffs.updated', handoffs }` event over the live bus and WebSocket hub. */
export function publishHandoffsUpdated(app: App, now = Date.now()): ActiveHandoff[] {
  const handoffs = listActiveHandoffs(app, now)
  bus.publish({ type: 'handoffs.updated', handoffs })
  return handoffs
}

/** Updates rich Mac control metadata and emits `computer.control` and canonical `handoffs.updated` events when relevant. */
export function setNativeControl(
  app: App,
  control: NativeControlState | undefined,
  opts?: { how?: 'done' | 'released' },
): void {
  const state = nativeViewState(app)
  const before = state.held
  const prevControl = state.control
  const next = control?.conversationId
  state.held = next
  state.control = control
  state.revision++
  if (before === next) {
    if (!next) return
    const metadataChanged =
      prevControl?.reason !== control?.reason
      || prevControl?.waiting !== control?.waiting
      || prevControl?.why !== control?.why
      || prevControl?.owner !== control?.owner
      || prevControl?.stale !== control?.stale
      || prevControl?.handoffId !== control?.handoffId
    if (metadataChanged) {
      publishHandoffsUpdated(app)
    }
    return
  }
  if (before) {
    bus.publish({
      type: 'computer.control',
      sessionKey: before,
      holder: 'agent',
      ...(opts?.how ? { how: opts.how } : {}),
      control: null,
    })
  }
  if (next) {
    bus.publish({
      type: 'computer.control',
      sessionKey: next,
      holder: 'person',
      control: nativeControlView(app),
    })
  }
  publishHandoffsUpdated(app)
}

/** Records human activity on an active Mac handoff, resetting any stale flag. */
export function touchNativeControl(app: App, conversationId?: string, now = Date.now()): void {
  const state = nativeViewState(app)
  if (!state.control) return
  if (conversationId && state.control.conversationId !== conversationId) return
  const wasStale = state.control.stale === true
  state.control.lastActivityAt = Math.max(state.control.lastActivityAt, now)
  if (wasStale) {
    state.control.stale = false
    state.revision++
    publishHandoffsUpdated(app, now)
  }
}

/** Marks the active Mac hold as stale once it passes `HANDOFF_STALE_MS`; returns true on transition. */
export function markNativeControlStale(app: App, now = Date.now()): boolean {
  const state = nativeViewState(app)
  if (!state.control || state.control.stale) return false
  if (!isHandoffStale(state.control.lastActivityAt, now)) return false
  state.control.stale = true
  state.revision++
  publishHandoffsUpdated(app, now)
  return true
}

/**
 * Which conversation she holds the Mac in (none: undefined). Said to every one of her apps as it changes, so the
 * conversation always has a way to give the Mac back — also once the turn she took it from is over.
 */
export function setNativeHeld(app: App, held: string | undefined, opts?: { how?: 'done' | 'released' }) {
  if (!held) {
    setNativeControl(app, undefined, opts)
    return
  }
  const state = nativeViewState(app)
  const existing = state.control
  const now = Date.now()
  if (existing && existing.conversationId === held) {
    setNativeControl(app, { ...existing, lastActivityAt: now, stale: false })
    return
  }
  setNativeControl(app, {
    conversationId: held,
    reason: 'person',
    waiting: false,
    ...(state.targets.get(held)?.app ? { app: state.targets.get(held)?.app } : {}),
    since: now,
    lastActivityAt: now,
    resumable: false,
  })
}

/** Marks unread notifications on `thread` (for example `browser:${key}` or `computer:${key}`) as read safely. */
export function clearThreadNotices(app: Partial<Pick<App, 'db' | 'notifications'>>, thread: string, keep?: string): void {
  try {
    if (typeof app.db?.all !== 'function' || typeof app.notifications?.markRead !== 'function') return
    const ids = app.db
      .all<{ id: string }>('SELECT id FROM notifications WHERE thread = ? AND read = 0', thread)
      .map((r) => r.id)
      .filter((x) => x !== keep)
    if (ids.length) app.notifications.markRead(ids)
  } catch {}
}
