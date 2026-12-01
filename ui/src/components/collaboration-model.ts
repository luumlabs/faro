import type { CollaborationPermission, CollaborationStatus } from '../../../shared/collaboration.ts'

/** Fail closed on incomplete/new proposals instead of offering a decision for an unreadable scope. */
export function readableCollaborationPermission(value: unknown): value is CollaborationPermission {
  if (!value || typeof value !== 'object') return false
  const p = value as CollaborationPermission
  const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(text)
  const party = (v: CollaborationPermission['requester']) => v && text(v.id) && text(v.name) && ['main', 'specialist'].includes(v.role)
  if (p.version !== 1 || !text(p.requestId) || !text(p.fingerprint) || !text(p.purpose) || !party(p.requester) || !party(p.recipient)) return false
  if (!['knowledge', 'task'].includes(p.operation) || !strings(p.capabilities) || !strings(p.allowedActions) || !strings(p.forbiddenActions)) return false
  if (!Array.isArray(p.sharedData) || !p.sharedData.every(d => d && text(d.kind) && strings(d.fields) && text(d.preview))) return false
  if (!Array.isArray(p.resources) || !p.resources.every(r => r && r.kind === 'website' && validCollaborationOrigin(r.origin) && (r.accountLabel === undefined || text(r.accountLabel)))) return false
  return !!p.duration && (p.duration.kind === 'once' || p.duration.kind === 'until_revoked' || (p.duration.kind === 'until' && Number.isFinite(Date.parse(p.duration.expiresAt))))
}

/** A displayed origin is never a URL supplied by an agent with credentials, paths or query parameters. */
export function validCollaborationOrigin(origin: string): boolean {
  try {
    const url = new URL(origin)
    return url.protocol === 'https:' && url.origin === origin && !url.username && !url.password
  } catch {
    return false
  }
}

/** Internal agent conversation never creates a sign-in link. Only the server's connection blocker does. */
export function canOpenCollaborationConnection(status: CollaborationStatus): boolean {
  return status.state === 'pending_connection' && !!status.connection?.conversationId && validCollaborationOrigin(status.connection.origin)
}
