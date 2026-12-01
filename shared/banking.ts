/** Public finance contract. Credentials and provider account numbers never cross this boundary. */
export type BankProvider = 'simplefin' | 'enablebanking' | 'gocardless' | 'pluggy' | 'akahu'
export type BankAccess = 'none' | 'balances' | 'transactions'
export type BankCategory = 'groceries' | 'dining' | 'transport' | 'home' | 'utilities' | 'health' | 'shopping' | 'entertainment' | 'education' | 'travel' | 'income' | 'transfer' | 'other' | 'uncategorized'
export type BankCategoryEvidence =
  | { kind: 'local_hint'; ruleId: string }
  | { kind: 'learned_rule'; ruleId: string }
  // summary supports the general category; this optional caveat never supplies missing evidence.
  | { kind: 'merchant'; merchant: string; sourceUrl: string; summary: string; itemDetail?: 'unknown' }
  | { kind: 'user_confirmation'; confirmationId: string }
export interface BankCategoryReview {
  agentId: string
  at: string
  operationId: string
  inputFingerprint: string
  evidence: BankCategoryEvidence
}
export interface BankAccount {
  id: string
  provider: BankProvider
  name: string
  institution: string
  currency: string
  balance: number
  available?: number
  balanceAt: string | null
}
export interface BankTransaction {
  id: string
  accountId: string
  date: string | null
  amount: number
  description: string
  pending: boolean
  /** Legacy categories without a source are explicit human choices. */
  category?: BankCategory
  categorySource?: 'user' | 'automatic'
  categoryReview?: BankCategoryReview
  /** Changes even on reset, preventing a stale review from undoing a newer decision. */
  categoryVersion?: string
}
export interface BankCategoryCandidate extends BankTransaction {
  fingerprint: string
  suggestion?: { category: BankCategory; evidence: BankCategoryEvidence }
}
export interface BankCategoryDecision {
  transactionId: string
  expectedFingerprint: string
  category: BankCategory
  evidence: BankCategoryEvidence
  operationId: string
}
/** Why a categorization's evidence was not enough for this movement. */
export type EvidenceProblem = 'not_spending' | 'payment_context' | 'item_detail' | 'summary' | 'source_url' | 'rule_mismatch' | 'not_literal' | 'processor' | 'mixed_or_marketplace'

export interface BankCategoryResult {
  applied: number
  unchanged: number
  /** `detail`: for `evidence`, what the evidence lacks (banking.ts evidenceProblem): the agent is told what to do about it. */
  conflicts: { transactionId: string; reason: 'manual' | 'changed' | 'missing' | 'evidence'; detail?: EvidenceProblem }[]
}
export interface BankSnapshot {
  accounts: BankAccount[]
  transactions: BankTransaction[]
  history: { date: string; totals: Record<string, number> }[]
}
export interface BankConnection {
  provider: BankProvider
  connectedAt: string
  syncedAt: string | null
  attemptedAt: string | null
  error: string | null
  warnings: string[]
}
/** A movement as her screen gets it (Banking.view): the review's record and version stay on the Mac. */
export type BankViewTransaction = Omit<BankTransaction, 'categoryReview' | 'categoryVersion'>
export interface BankingView extends BankSnapshot {
  transactions: BankViewTransaction[]
  connections: BankConnection[]
  syncHours: number
  syncing: boolean
  grants: Record<string, BankAccess>
  agentId: string | null
}
export const BANK_PROVIDERS = [
  { id: 'simplefin', name: 'SimpleFIN', region: 'US · CA', url: 'https://bridge.simplefin.org/simplefin/create', fields: ['setupToken'] },
  { id: 'enablebanking', name: 'Enable Banking', region: 'EU · UK', url: 'https://enablebanking.com/cp/applications', fields: ['appId', 'privateKey', 'sessionId'] },
  { id: 'gocardless', name: 'GoCardless', region: 'EU · UK', url: 'https://bankaccountdata.gocardless.com/', fields: ['secretId', 'secretKey', 'requisitionId'] },
  { id: 'pluggy', name: 'Pluggy', region: 'BR', url: 'https://dashboard.pluggy.ai/', fields: ['clientId', 'clientSecret', 'itemId'] },
  { id: 'akahu', name: 'Akahu', region: 'NZ', url: 'https://my.akahu.nz/developers', fields: ['appToken', 'userToken'] },
] as const
