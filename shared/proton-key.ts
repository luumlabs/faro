/*
 * The private form of a conversation where she pastes the password Proton Mail Bridge shows for mail apps
 * (server/src/services/proton-setup.ts opens it for `proton_connect`; ui/src/chat/Private.tsx draws it).
 *
 * The request itself is no secret: which conversation asked, her Proton address when it is already known, and a
 * token that ties her answer to this very form. The password travels once, from the form's own field to its route,
 * and is never part of a request, an event or an answer.
 *
 * Shared by the server and the apps so the two cannot drift. No imports: it runs the same in Node and in the phone.
 */

export interface ProtonKeyRequest {
  id: string
  conversationId: string
  status: 'pending' | 'saved' | 'cancelled' | 'expired'
  /** Her Proton address, when Faro already knows it. */
  email?: string
  token: string
  createdAt: string
  updatedAt: string
  expiresAt: string
}

/**
 * Why a password she sent was not kept, as a fixed word (never the server's or Bridge's own text, which could repeat
 * what she typed): Bridge is not open, Bridge refused it, Bridge shows another certificate than the one Faro knows,
 * or the connection could not be checked.
 */
export const PROTON_KEY_PROBLEMS = ['closed', 'wrong', 'certificate', 'failed'] as const
export type ProtonKeyProblem = (typeof PROTON_KEY_PROBLEMS)[number]

export function readProtonKeyRequest(value: unknown): ProtonKeyRequest | undefined {
  if (!value || typeof value !== 'object') return
  const r = value as ProtonKeyRequest
  if (
    typeof r.id !== 'string' ||
    typeof r.conversationId !== 'string' ||
    !['pending', 'saved', 'cancelled', 'expired'].includes(r.status) ||
    !(r.email === undefined || typeof r.email === 'string') ||
    typeof r.token !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(r.token) ||
    ![r.createdAt, r.updatedAt, r.expiresAt].every((v) => typeof v === 'string' && Number.isFinite(Date.parse(v)))
  )
    return
  // Field by field: whatever else an answer carried is not kept.
  return { id: r.id, conversationId: r.conversationId, status: r.status, ...(r.email ? { email: r.email } : {}), token: r.token, createdAt: r.createdAt, updatedAt: r.updatedAt, expiresAt: r.expiresAt }
}

/** The answer of the form's route, read strictly: saved (with the request it closed) or one fixed problem. */
export function readProtonKeyAnswer(value: unknown, expected: ProtonKeyRequest): { saved: true; request: ProtonKeyRequest } | { saved: false; problem: ProtonKeyProblem } | undefined {
  if (!value || typeof value !== 'object') return
  const a = value as { saved?: unknown; problem?: unknown; request?: unknown }
  if (a.saved === false) return (PROTON_KEY_PROBLEMS as readonly unknown[]).includes(a.problem) ? { saved: false, problem: a.problem as ProtonKeyProblem } : undefined
  const request = readProtonKeyRequest(a.request)
  if (a.saved !== true || !request || request.status !== 'saved' || request.id !== expected.id || request.token !== expected.token || request.conversationId !== expected.conversationId) return
  return { saved: true, request }
}
