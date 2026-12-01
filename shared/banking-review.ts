/** Counts cover the entire encrypted banking snapshot, across currencies and accounts. */
export interface BankingReviewStatus {
  enabled: boolean
  state: 'disabled' | 'idle' | 'queued' | 'reviewing' | 'needs_input' | 'blocked' | 'error'
  total: number
  pending: number
  classified: number
  manualUncategorized: number
  unresolved: number
  /** Pending movements attached to a durable clarification, not the number of cards. */
  questions: number
  updatedAt: string | null
  reviewedAt: string | null
  nextAttemptAt: string | null
  conversationId: string | null
  askId: string | null
  reason: string | null
  /** A technical blockage can coexist with a preserved clarification card. */
  recovery?: 'models' | null
  /** A scoped team wait is distinct from a question asking the person to explain a purchase. */
  waitingFor?: 'principal' | 'collaboration_permission' | null
}
