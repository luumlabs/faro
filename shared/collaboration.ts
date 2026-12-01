/** Public, secret-free contract for internal collaboration. Built by the server and bound into
 * Approval.actionHash. A model may propose work; it cannot supply this object as authority. */
export type CollaborationOperation = 'knowledge' | 'task'
export type CollaborationState =
  | 'pending_permission' | 'pending_connection' | 'queued' | 'running'
  | 'answered' | 'unknown' | 'denied' | 'cancelled' | 'failed'

export type CollaborationDuration =
  | { kind: 'once' }
  | { kind: 'until'; expiresAt: string }
  | { kind: 'until_revoked' }

export interface CollaborationParty {
  id: string
  name: string
  role: 'main' | 'specialist'
}

export interface CollaborationPermission {
  version: 1
  requestId: string
  requester: CollaborationParty
  recipient: CollaborationParty
  operation: CollaborationOperation
  purpose: string
  /** Exact data proposed for disclosure, or a concrete description of a standing scope.
   * Never a password, token, complete bank history or a model-generated permission. */
  sharedData: { kind: string; fields: string[]; preview: string }[]
  /** Human-readable capabilities. Effective tool groups remain private server state. */
  capabilities: string[]
  resources: { kind: 'website'; origin: string; accountLabel?: string }[]
  allowedActions: string[]
  forbiddenActions: string[]
  duration: CollaborationDuration
  /** Server digest of the immutable scope, excluding this field. Also covered by actionHash. */
  fingerprint: string
}

export interface CollaborationStatus {
  id: string
  requester: CollaborationParty
  recipient: CollaborationParty
  operation: CollaborationOperation
  purpose: string
  state: CollaborationState
  approvalId: string | null
  /** Only a real connection requirement may populate this; internal conversation is not OAuth. */
  connection: { origin: string; reason: string; conversationId: string | null } | null
  /** A concise result; never an authority or a new grant for the caller. */
  result: string | null
  reason: string | null
  /** Current model-delivery checks, independent of the historical terminal state. */
  resultAvailability?: 'available' | 'unavailable' | 'absent'
  reasonCode?: 'source_changed' | 'permission_unavailable' | null
  /** Existing financial access that must be configured separately. A consultation never grants it. */
  requiredFinancialAccess?: { agent: CollaborationParty; current: 'none' | 'balances' | 'transactions'; required: 'balances' | 'transactions' }[]
  createdAt: string
  updatedAt: string
}

