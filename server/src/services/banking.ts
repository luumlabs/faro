import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import type { App } from '../app.ts'
import type { Db } from '../db.ts'
import type { SecretStore } from '../secrets.ts'
import { UserError, log } from '../util.ts'
import { bus } from '../bus.ts'
import { BankAdapters, type BankCredentials, type BankFeed } from './banking-providers.ts'
import { BANK_PROVIDERS, type BankAccess, type BankAccount, type BankCategory, type BankCategoryCandidate, type BankCategoryDecision, type BankCategoryEvidence, type BankCategoryResult, type BankConnection, type EvidenceProblem, type BankProvider, type BankSnapshot, type BankTransaction, type BankingView } from '../../../shared/banking.ts'
import { say } from '../i18n/index.ts'
import { ambiguousPaymentContext, categoryMerchantKey, isBankCategory, isMerchantActivitySummary, localCategoryHint, researchedMerchantProblem, transactionCategory } from '../../../shared/banking-categories.ts'

const EMPTY = (): BankSnapshot => ({ accounts: [], transactions: [], history: [] })
const KEY = 'banking:encryption-key'
const SECRET = (id: BankProvider) => `banking:connection:${id}`
const CONFIG = 'banking.config'
const SNAPSHOT = 'banking.sealed'
interface Config { connections: BankConnection[]; syncHours: number }
interface CategoryRule { id: string; key: string; accountId: string; category: BankCategory; at: string }
interface PrivateSnapshot extends BankSnapshot {
  /** Stable provider account hash → existing local id; upgrades retain learned rule keys and history. */
  enableAccountIds?: Record<string, string>
  /** Older UID-only data which a revoked provider session can no longer match; kept encrypted and in exports. */
  enableUnmatched?: { accounts: BankAccount[]; transactions: BankTransaction[]; categoryRules: CategoryRule[] }
  categoryRules?: CategoryRule[]
  connectionEpochs?: Partial<Record<BankProvider, string>>
}
export interface BankingSnapshotReady { reason: 'connect' | 'sync'; automatic: boolean; downloaded: number; failed: number; skipped: number }
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const manual = (row: BankTransaction) => isBankCategory(row.category) && row.categorySource !== 'automatic'
/**
 * Which of several identical stored copies an incoming movement takes (merge): one she categorized by hand, so the
 * copy kept matched to the bank is the one her category is on; otherwise the first. Taken out of `ids`. Exported for tests.
 */
export function takeCopy(ids: string[] | undefined, rows: ReadonlyMap<string, BankTransaction>): string | undefined {
  if (!ids?.length) return undefined
  const mine = ids.findIndex(id => { const row = rows.get(id); return !!row && manual(row) })
  return ids.splice(Math.max(0, mine), 1)[0]
}
const compareId = (a: BankTransaction, b: BankTransaction) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0
const evidenceEqual = (a: BankCategoryEvidence, b: BankCategoryEvidence) => {
  const fields = (e: BankCategoryEvidence) => e.kind === 'merchant' ? [e.kind, e.merchant, e.sourceUrl, e.summary, e.itemDetail ?? null] : e.kind === 'user_confirmation' ? [e.kind, e.confirmationId] : [e.kind, e.ruleId]
  return hash(fields(a)) === hash(fields(b))
}
export function bankProvider(value: unknown): BankProvider {
  if (!BANK_PROVIDERS.some(p => p.id === value)) throw new UserError(say('banking.proveedorBancarioDesconocido'), 400)
  return value as BankProvider
}
const RANK: Record<BankAccess, number> = { none: 0, balances: 1, transactions: 2 }

/** Private finance store. SQLite holds only an authenticated ciphertext; the key stays in the app's vault. */
/** Reads of one agent closer than this share one entry of the audit trail. */
const AUDIT_MERGE_MS = 10 * 60_000

export class Banking {
  private db: Db
  private secrets: SecretStore
  private adapters: BankAdapters
  private queue: Promise<unknown> = Promise.resolve()
  private pending = 0
  private tickPending = false
  private stopped = false
  private reviewAuthorization?: (agentId: string, chain: string[]) => boolean
  private snapshotListeners = new Set<(event: BankingSnapshotReady) => void | Promise<void>>()
  private disconnecting = new Set<BankProvider>()
  /** A bank was disconnected on purpose: the copies of faro.db that still hold its sealed snapshot are replaced (app.ts). */
  afterDelete?: () => void
  constructor(db: Db, secrets: SecretStore, adapters = new BankAdapters()) { this.db = db; this.secrets = secrets; this.adapters = adapters }
  private config(): Config { return this.db.setting(CONFIG, { connections: [], syncHours: 12 }) }
  private saveConfig(c: Config) { this.db.setSetting(CONFIG, c); bus.publish({ type: 'banking.updated' }) }
  configured() { return this.config().connections.length > 0 }
  /** Installed by the review coordinator, which owns consent, pause and task authorization. */
  installReviewAuthorization(authorize: (agentId: string, chain: string[]) => boolean) { this.reviewAuthorization = authorize }
  onSnapshotReady(listener: (event: BankingSnapshotReady) => void | Promise<void>) { this.snapshotListeners.add(listener); return () => { this.snapshotListeners.delete(listener) } }
  private snapshotReady(event: BankingSnapshotReady) { for (const listener of this.snapshotListeners) { try { void Promise.resolve(listener(event)).catch(() => undefined) } catch { /* A review failure must not undo a bank refresh. */ } } }
  private requireReview(agentId: string, chain: string[] = []) {
    this.require(agentId, 'transactions', chain)
    if (this.stopped || !this.reviewAuthorization?.(agentId, chain)) throw new UserError(say('banking.reviewNotAuthorized'), 403)
  }
  status() { const c = this.config(); return { connected: c.connections.length, needsAttention: c.connections.some(p => !!p.error), syncHours: c.syncHours } }
  /** Once native finance is selected, removing the last connection must never reopen the legacy route. */
  enabled() { return this.configured() || this.db.setting<boolean>('banking.enabled', false) }
  grants(): Record<string, BankAccess> { return this.db.setting('banking.grants', {}) }
  access(agentId: string): BankAccess { const a = this.grants()[agentId]; return Object.hasOwn(RANK, a ?? '') ? a! : 'none' }
  /**
   * Whether an agent may receive what carries `level` of her bank data (1 balances, 2 movements): what a conversation
   * that read them writes, wherever it goes (services/bank-context.ts). Nothing of the bank (0) goes anywhere.
   */
  mayReceive(agentId: string, level: number): boolean {
    return level <= 0 || RANK[this.access(agentId)] >= level
  }
  /** Rechecked before and after awaits; delegated callers must all hold the required permission. */
  require(agentId: string, access: Exclude<BankAccess, 'none'>, chain: string[] = []) {
    if ([agentId, ...chain].some(id => RANK[this.access(id)] < RANK[access])) throw new UserError(say('banking.esteAgenteNoTieneAccesoAEsos'), 403)
  }
  setAccess(agentId: string, access: unknown) {
    if (typeof access !== 'string' || !Object.hasOwn(RANK, access)) throw new UserError(say('banking.permisoBancarioNoValido'), 400)
    this.db.setSetting('banking.enabled', true)
    this.db.setSetting('banking.grants', { ...this.grants(), [agentId]: access })
    this.audit(agentId, `permission:${access}`)
    bus.publish({ type: 'banking.updated' })
  }
  private audit(agentId: string, action: string) {
    const events = this.db.setting<{ at: string; agentId: string; action: string; from?: string; n?: number }[]>('banking.audit', [])
    const at = new Date().toISOString()
    // The same read by the same agent minutes after its last one is that read going on (the finance review looks every
    // minute): one entry instead of pushing out the permission changes and reads of other agents. It keeps when the
    // reads began (`from`) and how many there were (`n`), so who read what still says how often.
    const last = events[events.length - 1]
    if (last && last.agentId === agentId && last.action === action && action.startsWith('read:') && Date.parse(at) - Date.parse(last.at) < AUDIT_MERGE_MS) {
      this.db.setSetting('banking.audit', [...events.slice(0, -1), { ...last, at, from: last.from ?? last.at, n: (last.n ?? 1) + 1 }])
      return
    }
    this.db.setSetting('banking.audit', [...events.slice(-199), { at, agentId, action }])
  }
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    this.pending++
    const work = this.queue.then(fn, fn)
    this.queue = work.catch(() => undefined).finally(() => { this.pending--; bus.publish({ type: 'banking.updated' }) })
    return work
  }
  private async key(create = false): Promise<Buffer> {
    let value = await this.secrets.get(KEY)
    if (!value && create) { value = randomBytes(32).toString('base64'); await this.secrets.set(KEY, value) }
    if (!value || Buffer.from(value, 'base64').length !== 32) throw new UserError(say('banking.noSePudoAbrirElArchivo'), 503)
    return Buffer.from(value, 'base64')
  }
  private async snapshot(): Promise<PrivateSnapshot> {
    const sealed = this.db.setting<string | null>(SNAPSHOT, null)
    if (!sealed) return EMPTY()
    try {
      const raw = Buffer.from(sealed, 'base64'), key = await this.key()
      const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12)); d.setAAD(Buffer.from('faro-banking-v1')); d.setAuthTag(raw.subarray(12, 28))
      return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'))
    } catch { throw new UserError(say('banking.noSePudieronDescifrarTus'), 503) }
  }
  private async write(data: PrivateSnapshot, beforeCommit?: () => void) {
    const key = await this.key(true), nonce = randomBytes(12)
    const c = createCipheriv('aes-256-gcm', key, nonce); c.setAAD(Buffer.from('faro-banking-v1'))
    const encrypted = Buffer.concat([c.update(JSON.stringify(data), 'utf8'), c.final()])
    beforeCommit?.()
    this.db.setSetting(SNAPSHOT, Buffer.concat([nonce, c.getAuthTag(), encrypted]).toString('base64'))
  }
  /**
   * What her screen gets. Each movement without the review's record (its evidence, often a page's summary) and its
   * version: the screen uses neither, and with them 2.000 reviewed movements weigh three times as much on every
   * `banking.updated` her phone reads (1,9 MB against 0,63: banking-vista-ligera.test.ts). The review, the agents'
   * reads and the export keep them.
   */
  async view(): Promise<BankingView> {
    const c = this.config()
    const { accounts, transactions, history } = await this.snapshot()
    const light = transactions.map(({ categoryReview: _review, categoryVersion: _version, ...row }) => row)
    return { accounts, transactions: light, history, ...c, syncing: this.pending > 0, grants: this.grants(), agentId: this.db.setting('banking.agent', null) }
  }
  private contentFingerprint(row: BankTransaction, accounts: BankAccount[]) {
    const account = accounts.find(a => a.id === row.accountId)
    return hash([row.id, row.accountId, account?.provider, account?.currency, row.date, row.amount, row.description, row.pending])
  }
  private fingerprint(row: BankTransaction, data: PrivateSnapshot) {
    const account = data.accounts.find(a => a.id === row.accountId)
    return hash([this.contentFingerprint(row, data.accounts), account && data.connectionEpochs?.[account.provider], row.category ?? null, row.categorySource ?? null, row.categoryVersion ?? null])
  }
  private snapshotFingerprint(data: PrivateSnapshot) {
    return hash([data.connectionEpochs ?? {}, [...data.transactions].sort(compareId).map(row => this.contentFingerprint(row, data.accounts))])
  }
  private ruleKey(row: BankTransaction, data: PrivateSnapshot) {
    const merchant = categoryMerchantKey(row.description), account = data.accounts.find(a => a.id === row.accountId)
    return merchant && account && row.amount !== 0 ? hash([account.id, account.currency, row.amount < 0 ? 'out' : 'in', merchant]) : undefined
  }
  private suggestion(row: BankTransaction, data: PrivateSnapshot): BankCategoryCandidate['suggestion'] {
    const key = this.ruleKey(row, data), rule = key && data.categoryRules?.find(r => r.key === key)
    return rule ? { category: rule.category, evidence: { kind: 'learned_rule', ruleId: rule.id } } : localCategoryHint(row)
  }
  private learn(row: BankTransaction, data: PrivateSnapshot) {
    const key = this.ruleKey(row, data)
    if (!key) return
    data.categoryRules = (data.categoryRules ?? []).filter(r => r.key !== key)
    if (isBankCategory(row.category) && row.category !== 'uncategorized' && row.category !== 'transfer') data.categoryRules.push({ id: randomUUID(), key, accountId: row.accountId, category: row.category, at: new Date().toISOString() })
  }
  /** Reads are written down; what they carry is marked on the conversation that takes them (services/bank-context.ts). */
  private expose(agentId: string, access: 'balances' | 'transactions') {
    this.audit(agentId, `read:${access}`)
  }
  private async reviewData(agentId: string, chain: string[]) {
    this.require(agentId, 'transactions', chain)
    const data = await this.snapshot()
    this.require(agentId, 'transactions', chain)
    this.expose(agentId, 'transactions')
    return data
  }
  /** Opaque compare-and-set version; includes category changes as well as refreshed bank content. */
  reviewRevision() { return hash(this.db.setting<string | null>(SNAPSHOT, null)) }
  async reviewSummary(agentId: string, chain: string[] = []) {
    const data = await this.reviewData(agentId, chain)
    const pending = data.transactions.filter(row => !isBankCategory(row.category)).length
    const manualUncategorized = data.transactions.filter(row => row.category === 'uncategorized' && manual(row)).length
    return { total: data.transactions.length, pending, classified: data.transactions.length - pending - manualUncategorized, manualUncategorized, fingerprint: this.snapshotFingerprint(data) }
  }
  /** ID keyset pagination remains safe when preceding candidates are categorized between pages. */
  async reviewCandidates(agentId: string, options: { cursor?: string; limit?: number } = {}, chain: string[] = []) {
    if ((options.cursor !== undefined && (typeof options.cursor !== 'string' || options.cursor.length > 200)) || (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 500))) throw new UserError(say('banking.invalidReview'), 400)
    const data = await this.reviewData(agentId, chain)
    const pending = data.transactions.filter(row => !isBankCategory(row.category)).sort(compareId)
    const tail = pending.filter(row => options.cursor === undefined || row.id > options.cursor)
    const rows = tail.slice(0, options.limit ?? 100)
    const transactions: BankCategoryCandidate[] = rows.map(row => ({ ...row, fingerprint: this.fingerprint(row, data), suggestion: this.suggestion(row, data) }))
    const hasMore = tail.length > rows.length
    return { transactions, total: pending.length, hasMore, nextCursor: hasMore ? rows.at(-1)!.id : null, fingerprint: this.snapshotFingerprint(data) }
  }
  /** What the evidence lacks for this movement, or undefined when it holds (the same checks, each with its reason). */
  private evidenceProblem(row: BankTransaction, decision: BankCategoryDecision, data: PrivateSnapshot): EvidenceProblem | undefined {
    const evidence = decision.evidence
    if (evidence.kind === 'local_hint' || evidence.kind === 'learned_rule') {
      const suggested = this.suggestion(row, data)
      return suggested?.category === decision.category && evidenceEqual(suggested.evidence, evidence) ? undefined : 'rule_mismatch'
    }
    if (evidence.kind !== 'merchant' || ['transfer', 'income', 'uncategorized'].includes(decision.category) || row.amount >= 0) return 'not_spending'
    if (ambiguousPaymentContext(row.description)) return 'payment_context'
    if (typeof evidence.merchant !== 'string') return 'not_literal'
    if (typeof evidence.sourceUrl !== 'string' || evidence.sourceUrl.length > 1000) return 'source_url'
    if (typeof evidence.summary !== 'string' || !evidence.summary.trim() || evidence.summary.length > 1000) return 'summary'
    // Item detail is a bounded caveat, never evidence that the merchant or category is known.
    // Keep uncertainty in the activity/identity blocking; do not interpret prose to remove it.
    if (evidence.itemDetail !== undefined && evidence.itemDetail !== 'unknown') return 'item_detail'
    if (!isMerchantActivitySummary(evidence.summary)) return 'summary'
    const merchant = evidence.merchant.normalize('NFKC').toLowerCase().trim()
    const named = researchedMerchantProblem(row.description, merchant)
    if (named) return named
    try {
      const url = new URL(evidence.sourceUrl)
      return url.protocol === 'https:' && !url.username && !url.password && !url.hash && url.hostname.includes('.') && !/^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|\[)/.test(url.hostname) && !/\.(local|localhost|internal)$/.test(url.hostname) ? undefined : 'source_url'
    } catch {
      return 'source_url'
    }
  }
  private validateDecisions(decisions: BankCategoryDecision[]) {
    if (!Array.isArray(decisions) || decisions.length > 500 || new Set(decisions.map(d => d?.transactionId)).size !== decisions.length || decisions.some(d => !d || typeof d.transactionId !== 'string' || !d.transactionId || d.transactionId.length > 200 || typeof d.expectedFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(d.expectedFingerprint) || !isBankCategory(d.category) || d.category === 'uncategorized' || typeof d.operationId !== 'string' || !d.operationId || d.operationId.length > 200 || !d.evidence || typeof d.evidence !== 'object')) throw new UserError(say('banking.invalidReview'), 400)
  }
  /** Agent writes are scoped to existing rows, compare-and-set, and encrypted with their evidence. */
  async applyCategories(agentId: string, decisions: BankCategoryDecision[], chain: string[] = [], beforeCommit?: () => void): Promise<BankCategoryResult> {
    this.validateDecisions(decisions)
    this.requireReview(agentId, chain)
    return this.exclusive(async () => {
      this.requireReview(agentId, chain)
      const data = await this.snapshot()
      this.requireReview(agentId, chain)
      const result: BankCategoryResult = { applied: 0, unchanged: 0, conflicts: [] }
      const changedProviders = new Set<BankProvider>()
      for (const decision of decisions) {
        const row = data.transactions.find(r => r.id === decision.transactionId), account = row && data.accounts.find(a => a.id === row.accountId)
        const conflict = (reason: BankCategoryResult['conflicts'][number]['reason']) => result.conflicts.push({ transactionId: decision.transactionId, reason })
        if (!row || !account || this.disconnecting.has(account.provider) || !this.config().connections.some(c => c.provider === account.provider)) { conflict('missing'); continue }
        if (manual(row)) { conflict('manual'); continue }
        if (row.categorySource === 'automatic' && row.categoryReview?.operationId === decision.operationId && row.categoryReview.inputFingerprint === decision.expectedFingerprint && row.category === decision.category && evidenceEqual(row.categoryReview.evidence, decision.evidence)) { result.unchanged++; continue }
        if (this.fingerprint(row, data) !== decision.expectedFingerprint) { conflict('changed'); continue }
        const problem = this.evidenceProblem(row, decision, data)
        if (problem) { result.conflicts.push({ transactionId: decision.transactionId, reason: 'evidence', detail: problem }); continue }
        row.category = decision.category; row.categorySource = 'automatic'; row.categoryVersion = randomUUID()
        row.categoryReview = { agentId, at: new Date().toISOString(), operationId: decision.operationId, inputFingerprint: decision.expectedFingerprint, evidence: structuredClone(decision.evidence) }
        changedProviders.add(account.provider); result.applied++
      }
      if (result.applied) await this.write(data, () => { this.requireReview(agentId, chain); if ([...changedProviders].some(p => this.disconnecting.has(p))) throw new UserError(say('banking.invalidReview'), 409); beforeCommit?.() })
      this.requireReview(agentId, chain)
      this.expose(agentId, 'transactions')
      return result
    })
  }
  /** Only the coordinator may call this after matching an answered ask to these exact rows. */
  async confirmCategories(agentId: string, decisions: { transactionId: string; expectedFingerprint: string; category: BankCategory }[], confirmationId: string, chain: string[] = [], beforeCommit?: () => void): Promise<BankCategoryResult> {
    const mapped: BankCategoryDecision[] = decisions.map(d => ({ ...d, operationId: confirmationId, evidence: { kind: 'user_confirmation', confirmationId } }))
    this.validateDecisions(mapped); this.requireReview(agentId, chain)
    return this.exclusive(async () => {
      this.requireReview(agentId, chain)
      const data = await this.snapshot(); this.requireReview(agentId, chain)
      const result: BankCategoryResult = { applied: 0, unchanged: 0, conflicts: [] }, changedProviders = new Set<BankProvider>()
      for (const decision of mapped) {
        const row = data.transactions.find(r => r.id === decision.transactionId), account = row && data.accounts.find(a => a.id === row.accountId)
        let reason: BankCategoryResult['conflicts'][number]['reason'] | undefined
        if (!row || !account || this.disconnecting.has(account.provider) || !this.config().connections.some(c => c.provider === account.provider)) reason = 'missing'
        else if (row.categoryReview?.operationId === confirmationId && row.categoryReview.evidence.kind === 'user_confirmation' && row.categoryReview.inputFingerprint === decision.expectedFingerprint && row.category === decision.category) { result.unchanged++; continue }
        else if (manual(row)) reason = 'manual'
        else if (this.fingerprint(row, data) !== decision.expectedFingerprint) reason = 'changed'
        if (reason || !row || !account) { result.conflicts.push({ transactionId: decision.transactionId, reason: reason ?? 'missing' }); continue }
        row.category = decision.category; row.categorySource = 'user'; row.categoryVersion = randomUUID()
        row.categoryReview = { agentId, at: new Date().toISOString(), operationId: confirmationId, inputFingerprint: decision.expectedFingerprint, evidence: decision.evidence }
        this.learn(row, data); changedProviders.add(account.provider); result.applied++
      }
      if (result.applied) await this.write(data, () => { this.requireReview(agentId, chain); if ([...changedProviders].some(p => this.disconnecting.has(p))) throw new UserError(say('banking.invalidReview'), 409); beforeCommit?.() })
      this.requireReview(agentId, chain)
      this.expose(agentId, 'transactions')
      return result
    })
  }
  async reconcileCategories(agentId: string, chain: string[] = []) {
    this.requireReview(agentId, chain)
    const result: BankCategoryResult = { applied: 0, unchanged: 0, conflicts: [] }
    let cursor: string | undefined
    do {
      const page = await this.reviewCandidates(agentId, { cursor, limit: 500 }, chain)
      this.requireReview(agentId, chain)
      const decisions = page.transactions.flatMap(row => row.suggestion ? [{ transactionId: row.id, expectedFingerprint: row.fingerprint, category: row.suggestion.category, evidence: row.suggestion.evidence, operationId: `local:${row.fingerprint}` }] : [])
      if (decisions.length) { const applied = await this.applyCategories(agentId, decisions, chain); result.applied += applied.applied; result.unchanged += applied.unchanged; result.conflicts.push(...applied.conflicts) }
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)
    const summary = await this.reviewSummary(agentId, chain); this.requireReview(agentId, chain)
    return { ...result, remaining: summary.pending }
  }
  private async merge(provider: BankProvider, feed: BankFeed) {
    const prior = await this.snapshot()
    if (provider === 'enablebanking') {
      const archived = prior.enableUnmatched
      if (archived) {
        prior.accounts = [...new Map([...archived.accounts, ...prior.accounts].map(a => [a.id, a])).values()]
        prior.transactions = [...new Map([...archived.transactions, ...prior.transactions].map(t => [t.id, t])).values()]
        prior.categoryRules = [...new Map([...archived.categoryRules, ...(prior.categoryRules ?? [])].map(r => [r.id, r])).values()]
      }
      const aliases = prior.enableAccountIds ?? {}
      for (const [old, stable] of Object.entries(feed.accountAliases ?? {})) {
        if (!aliases[stable] && prior.accounts.some(a => a.provider === provider && a.id === old)) aliases[stable] = old
      }
      for (const a of feed.accounts) aliases[a.id] ??= a.id
      feed = { ...feed, accounts: feed.accounts.map(a => ({ ...a, id: aliases[a.id]! })), transactions: feed.transactions.map(t => ({ ...t, accountId: aliases[t.accountId]! })) }
      prior.enableAccountIds = aliases
    }
    // A partial response must not erase an unavailable institution's last known accounts.
    const received = new Set(feed.accounts.map(a => a.id))
    const keep = prior.accounts.filter(a => a.provider !== provider || (feed.warnings.length > 0 && !received.has(a.id)))
    const accounts = [...keep, ...feed.accounts]
    const accountIds = new Set(accounts.map(a => a.id))
    const refreshedAccounts = new Set(feed.accounts.map(a => a.id))
    if (provider === 'enablebanking') {
      const missing = prior.accounts.filter(a => a.provider === provider && !accountIds.has(a.id))
      const ids = new Set(missing.map(a => a.id))
      if (missing.length) {
        prior.enableUnmatched = { accounts: missing, transactions: prior.transactions.filter(t => ids.has(t.accountId)), categoryRules: (prior.categoryRules ?? []).filter(r => ids.has(r.accountId)) }
        feed.warnings.push(say('banking.cuentasAnterioresConservadas'))
      } else delete prior.enableUnmatched
    }
    const cutoff = new Date(Date.now() - 180 * 86_400_000).toISOString()
    const tx = new Map(prior.transactions.filter(t => accountIds.has(t.accountId) && (!t.pending || !refreshedAccounts.has(t.accountId)) && t.date && t.date >= cutoff).map(t => [t.id, t]))
    const previousRows = new Map(prior.transactions.map(t => [t.id, t]))
    // Enable Banking movements were stored under its transaction_id, which changes on every request. A booked one that
    // comes under an id it never had takes the place of an identical stored row this feed did not claim (one she
    // categorized by hand first: takeCopy): the stable ids add no copies of what is already there. Nothing stored is
    // removed.
    const incoming = new Set(feed.transactions.map(t => t.id))
    const same = (t: BankTransaction) => JSON.stringify([t.accountId, t.date, t.amount, t.description])
    const unclaimed = new Map<string, string[]>()
    if (provider === 'enablebanking') for (const t of tx.values()) if (!t.pending && !incoming.has(t.id)) unclaimed.set(same(t), [...(unclaimed.get(same(t)) ?? []), t.id])
    for (const row of feed.transactions) {
      const stored = row.pending || previousRows.has(row.id) ? undefined : takeCopy(unclaimed.get(same(row)), previousRows)
      const t = stored ? { ...row, id: stored } : row
      // A refresh cannot overwrite a person's category, including an explicit “uncategorized”.
      const previous = previousRows.get(t.id)
      const { category: _providerCategory, categorySource: _providerSource, categoryReview: _providerReview, categoryVersion: _providerVersion, ...fresh } = t
      const unchanged = previous && this.contentFingerprint(previous, prior.accounts) === this.contentFingerprint(fresh, accounts)
      const keepCategory = previous && (manual(previous) || unchanged)
      tx.set(t.id, keepCategory ? { ...fresh, category: previous.category, categorySource: previous.categorySource, categoryReview: previous.categoryReview, categoryVersion: previous.categoryVersion } : { ...fresh, categoryVersion: previous?.categoryVersion })
    }
    const totals: Record<string, number> = {}
    for (const a of accounts) totals[a.currency] = (totals[a.currency] ?? 0) + a.balance
    const day = new Date().toISOString().slice(0, 10)
    // Historical chart contains observed balances only, never invented backfilled points.
    const history = [...prior.history.filter(h => h.date !== day), { date: day, totals }].slice(-366)
    prior.connectionEpochs ??= {}
    prior.connectionEpochs[provider] ??= randomUUID()
    await this.write({ ...prior, accounts, transactions: [...tx.values()].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '')).slice(0, 40_000), history, categoryRules: prior.categoryRules?.filter(r => accountIds.has(r.accountId)) })
  }
  async connect(provider: BankProvider, input: BankCredentials) {
    const event: BankingSnapshotReady = { reason: 'connect', automatic: false, downloaded: 0, failed: 0, skipped: 0 }
    try { return await this.exclusive(async () => {
      // Connecting a provider that is already connected renews it: an expired consent gives new credentials, and her
      // categories, rules, older movements and balance history stay (accounts keep their ids). Only «Desconectar» wipes.
      const renewing = this.config().connections.some(c => c.provider === provider)
      const fields = BANK_PROVIDERS.find(p => p.id === provider)!.fields
      const credentials: BankCredentials = {}
      for (const field of fields) {
        if (typeof input?.[field] !== 'string' || !input[field].trim() || input[field].length > 20_000) throw new UserError(say('banking.completaElCampoField', { field }), 400)
        credentials[field] = input[field].trim()
      }
      const saved = provider === 'simplefin' ? await this.adapters.claim(credentials.setupToken!) : credentials
      this.db.setSetting('banking.enabled', true)
      const previous = renewing ? await this.secrets.get(SECRET(provider)) : null
      // Older Faro stored the session UID. The previous session metadata still identifies those accounts after
      // expiry; capture its aliases before replacing credentials, without requiring old balance/transaction access.
      let aliases: Record<string, string> = {}
      if (provider === 'enablebanking' && previous) {
        try { aliases = await this.adapters.enableAccountAliases(JSON.parse(previous)) } catch { /* A revoked old session may no longer be readable. */ }
      }
      // A SimpleFIN code is one-use: retain its encrypted access even if the first bank read fails.
      await this.secrets.set(SECRET(provider), JSON.stringify(saved))
      const c = this.config()
      if (renewing) {
        const current = c.connections.find(x => x.provider === provider)!
        current.attemptedAt = null; current.error = null
      } else c.connections.push({ provider, connectedAt: new Date().toISOString(), syncedAt: null, attemptedAt: null, error: null, warnings: [] })
      this.saveConfig(c)
      try { await this.syncOne(provider, aliases) } catch (error) {
        // The new credentials did not read: a renewal keeps the ones she had.
        if (renewing && previous) await this.secrets.set(SECRET(provider), previous)
        throw error
      }
      event.downloaded++
      return this.view()
    }) } catch (error) { event.failed++; throw error } finally { this.snapshotReady(event) }
  }
  private async syncOne(provider: BankProvider, aliases: Record<string, string> = {}) {
    const c = this.config(), connection = c.connections.find(p => p.provider === provider)
    if (!connection) throw new UserError(say('banking.conectaPrimeroElProveedor'), 412)
    connection.attemptedAt = new Date().toISOString(); this.saveConfig(c)
    // Only this connection's result belongs to this read. Preferences can change while the bank is answering.
    const saveResult = () => {
      const current = this.config()
      this.saveConfig({ ...current, connections: current.connections.map(p => p.provider === provider && p.connectedAt === connection.connectedAt ? connection : p) })
    }
    try {
      const raw = await this.secrets.get(SECRET(provider))
      if (!raw) throw new UserError(say('banking.faltaLaAutorizacionBancaria'), 412)
      const feed = await this.adapters.read(provider, JSON.parse(raw))
      await this.merge(provider, { ...feed, accountAliases: { ...aliases, ...feed.accountAliases } })
      connection.syncedAt = new Date().toISOString(); connection.error = null; connection.warnings = feed.warnings
    } catch (e) {
      connection.error = e instanceof UserError ? e.message : say('banking.updateFailed')
      saveResult()
      throw new UserError(connection.error, e instanceof UserError ? e.status : 502)
    }
    saveResult()
  }
  async sync(provider?: BankProvider, automatic = false) {
    return (await this.syncWithOutcome(provider, automatic)).view
  }
  /** Per-call outcome, so a UI refresh never mistakes a cached view or failed read for new data. */
  async syncWithOutcome(provider?: BankProvider, automatic = false) {
    const event: BankingSnapshotReady = { reason: 'sync', automatic, downloaded: 0, failed: 0, skipped: 0 }
    try {
      const view = await this.exclusive(async () => {
        const c = this.config()
        for (const connection of c.connections.filter(p => !provider || p.provider === provider)) {
          const age = Date.now() - Date.parse(connection.attemptedAt ?? '')
          const minimum = automatic ? (c.syncHours || 12) * 3_600_000 : 5 * 60_000
          if (Number.isFinite(age) && age < minimum) { event.skipped++; continue }
          try { await this.syncOne(connection.provider); event.downloaded++ } catch (e) { event.failed++; if (provider) throw e }
        }
        return this.view()
      })
      return { view, outcome: { ...event } }
    } finally { this.snapshotReady(event) }
  }
  async disconnect(provider: BankProvider) {
    this.disconnecting.add(provider)
    try { return await this.exclusive(async () => {
      const data = await this.snapshot()
      if (provider === 'enablebanking') { delete data.enableAccountIds; delete data.enableUnmatched }
      data.accounts = data.accounts.filter(a => a.provider !== provider)
      const ids = new Set(data.accounts.map(a => a.id))
      data.transactions = data.transactions.filter(t => ids.has(t.accountId))
      data.categoryRules = data.categoryRules?.filter(r => ids.has(r.accountId))
      if (data.connectionEpochs) delete data.connectionEpochs[provider]
      // Aggregate history cannot be split reliably; discard it to remove the disconnected provider completely.
      data.history = []
      await this.write(data)
      this.saveConfig({ ...this.config(), connections: this.config().connections.filter(c => c.provider !== provider) })
      await this.secrets.delete(SECRET(provider))
      this.afterDelete?.()
      return this.view()
    }) } finally { this.disconnecting.delete(provider) }
  }
  /**
   * «Borrar todo»: every bank is disconnected (its credentials leave the vault), the sealed snapshot with her categories
   * and the audit are dropped, and so is the key that sealed them (a later connection makes a new one). Which agent may
   * read the banks stays (set-up), and so does the refresh interval.
   * Waits for a read of the bank in flight, so nothing written after it brings the snapshot back.
   */
  async eraseAll() {
    const everyone = BANK_PROVIDERS.map(p => p.id)
    for (const id of everyone) this.disconnecting.add(id)
    try { await this.exclusive(async () => {
      this.db.run("DELETE FROM settings WHERE key IN (?, ?)", SNAPSHOT, 'banking.audit')
      this.saveConfig({ ...this.config(), connections: [] })
      // Each one on its own: a vault that fails on one must not keep the rest.
      for (const name of [...everyone.map(SECRET), KEY]) await this.secrets.delete(name).catch(e => log.warn('banking: could not remove a secret at the erase:', e?.message ?? e))
    }) } finally { for (const id of everyone) this.disconnecting.delete(id) }
  }
  /**
   * What the export shows of her banks: which are connected and since when, the accounts, movements, balance history,
   * the categories she taught it and who read what. Never a credential. A snapshot that cannot be opened (its key is
   * gone) says so instead of failing the whole export.
   */
  async exportData() {
    const c = this.config()
    const connections = c.connections.map(({ provider, connectedAt, syncedAt }) => ({ provider, connectedAt, syncedAt }))
    const audit = this.db.setting<unknown[]>('banking.audit', [])
    try {
      const { accounts, transactions, history, categoryRules, enableUnmatched } = await this.snapshot()
      return { connections, accounts, transactions, history, categoryRules: categoryRules ?? [], audit, ...(enableUnmatched ? { unmatchedAccounts: enableUnmatched } : {}) }
    } catch {
      return { connections, unreadable: true, audit }
    }
  }
  async categorize(transactionId: unknown, category: unknown) {
    if (typeof transactionId !== 'string' || !transactionId || transactionId.length > 200 || (category !== null && !isBankCategory(category))) throw new UserError(say('banking.invalidCategory'), 400)
    return this.exclusive(async () => {
      const data = await this.snapshot()
      const row = data.transactions.find(t => t.id === transactionId)
      if (!row) throw new UserError(say('banking.transactionNotFound'), 404)
      if (category === null) { delete row.category; delete row.categorySource }
      else { row.category = category; row.categorySource = 'user' }
      delete row.categoryReview
      row.categoryVersion = randomUUID()
      this.learn(row, data)
      await this.write(data)
      return this.view()
    })
  }
  schedule(hours: unknown) {
    if (typeof hours !== 'number' || ![0, 6, 12, 24].includes(hours)) throw new UserError(say('banking.intervaloDeActualizacionNo'), 400)
    this.saveConfig({ ...this.config(), syncHours: hours })
  }
  tick() {
    if (this.stopped || this.tickPending || this.pending || !this.config().syncHours || !this.config().connections.some(c => Date.now() - Date.parse(c.attemptedAt ?? '1970-01-01') >= this.config().syncHours * 3_600_000)) return
    this.tickPending = true
    void this.sync(undefined, true).catch(() => undefined).finally(() => { this.tickPending = false })
  }
  async stop() { this.stopped = true; await this.queue }
  async forAgent(agentId: string, access: 'balances' | 'transactions', chain: string[] = []) {
    this.require(agentId, access, chain)
    const data = await this.snapshot()
    this.require(agentId, access, chain)
    this.expose(agentId, access)
    return { accounts: data.accounts, transactions: access === 'transactions' ? data.transactions.map(row => { const category = transactionCategory(row); return { ...row, category: category.id, categorySource: category.source } }) : [], connections: this.config().connections.map(c => ({ provider: c.provider, syncedAt: c.syncedAt, error: c.error })) }
  }
}

export function financeAgent(app: App) {
  const main = app.agents.main()
  if (!main) throw new UserError(say('banking.conectaPrimeroUnModeloDeIaEn'), 412)
  app.db.setSetting('banking.enabled', true)
  // Solo Faro: never creates a separate Finance specialist agent — Faro itself handles banking directly.
  if (app.db.setting<string | null>('banking.agent', null) !== main.id) app.db.setSetting('banking.agent', main.id)
  if (!app.db.setting<boolean>('banking.review.capabilities-migrated', false)) {
    app.db.setSetting('banking.review.capabilities-migrated', true)
  }
  const needed = (['finance', 'web', 'notify', 'visuals'] as const).filter((g) => !main.tools.includes(g))
  return needed.length ? app.agents.update(main.id, { tools: [...main.tools, ...needed] }) : main
}
