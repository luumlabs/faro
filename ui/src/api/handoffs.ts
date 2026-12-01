import type { ActiveHandoff, HandoffReturnMode, HandoffSurface } from '../../../shared/handoffs.ts'

/*
 * Active Browser & Mac handoffs (C2): unified client helpers for reading `/api/handoffs` / `/api/state` / WS
 * `handoffs.updated` and returning or releasing control with strict `controlId` fencing.
 */

const SURFACES = new Set<HandoffSurface>(['browser', 'mac'])
const REASONS = new Set(['handoff', 'person'] as const)

/** Normalizes a raw handoff entry from `/api/state`, `/api/handoffs`, or `handoffs.updated`, or returns undefined. */
export function readHandoff(raw: unknown): ActiveHandoff | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  if (!SURFACES.has(r.surface as HandoffSurface)) return undefined
  if (typeof r.conversationId !== 'string' || !r.conversationId) return undefined
  const surface = r.surface as HandoffSurface
  const reason = REASONS.has(r.reason as 'handoff' | 'person') ? (r.reason as 'handoff' | 'person') : 'person'
  const since = typeof r.since === 'number' && Number.isFinite(r.since) ? r.since : Date.now()
  const lastActivityAt = typeof r.lastActivityAt === 'number' && Number.isFinite(r.lastActivityAt) ? r.lastActivityAt : since
  const idleMs = typeof r.idleMs === 'number' && Number.isFinite(r.idleMs) && r.idleMs >= 0 ? r.idleMs : Math.max(0, Date.now() - lastActivityAt)
  return {
    surface,
    conversationId: r.conversationId,
    ...(typeof r.agentId === 'string' && r.agentId ? { agentId: r.agentId } : {}),
    ...(typeof r.controlId === 'string' && r.controlId ? { controlId: r.controlId } : {}),
    reason,
    waiting: r.waiting === true,
    ...(typeof r.why === 'string' && r.why.trim() ? { why: r.why.trim() } : {}),
    ...(typeof r.app === 'string' && r.app.trim() ? { app: r.app.trim() } : {}),
    ...(typeof r.site === 'string' && r.site.trim() ? { site: r.site.trim() } : {}),
    ...(r.newSite === true ? { newSite: true } : {}),
    since,
    lastActivityAt,
    idleMs,
    stale: r.stale === true,
    canReturn: r.canReturn !== false,
    canRelease: r.canRelease !== false,
  }
}

/** Validates and sorts a list of active handoffs from the server (oldest hold first). */
export function parseHandoffs(raw: unknown): ActiveHandoff[] {
  if (!Array.isArray(raw)) return []
  const out: ActiveHandoff[] = []
  for (const item of raw) {
    const h = readHandoff(item)
    if (h) out.push(h)
  }
  return out.sort((a, b) => a.since - b.since)
}

export interface HandoffReturnResult {
  surface: HandoffSurface
  conversationId: string
  holder: 'agent'
  how: 'done' | 'released'
  handoffs: ActiveHandoff[]
}

/**
 * Returns or releases an active Browser or Mac hold using the unified C2 endpoint.
 * Always sends the `controlId` captured from the rendered `ActiveHandoff` so server-side fencing rejects races (409).
 */
export function returnActiveHandoff(
  post: <T = unknown>(path: string, body?: unknown) => Promise<T>,
  handoff: Pick<ActiveHandoff, 'surface' | 'conversationId' | 'controlId'>,
  mode: HandoffReturnMode = 'done',
): Promise<HandoffReturnResult> {
  return post<HandoffReturnResult>(`/api/handoffs/${handoff.surface}/${encodeURIComponent(handoff.conversationId)}/return`, {
    mode,
    controlId: handoff.controlId,
  })
}

/** Default return mode for the primary «Devolver control» button on an active hold. */
export function defaultReturnMode(handoff: Pick<ActiveHandoff, 'reason' | 'canReturn' | 'canRelease'>): HandoffReturnMode {
  if (handoff.reason === 'handoff' && handoff.canReturn) return 'done'
  if (handoff.canReturn && !handoff.canRelease) return 'done'
  return handoff.canRelease ? 'release' : 'done'
}
