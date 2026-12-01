import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { App } from '../app.ts'
import type { Db } from '../db.ts'
import type { SecretStore } from '../secrets.ts'
import { log, sleep, UserError } from '../util.ts'
import { ActualBusy, actualInstaller, actualState, FINANCE_SECRET, loginActual, logoutActual, sameServer } from './actual-install.ts'
import { say } from '../i18n/index.ts'

/**
 * Finanzas through Actual Budget, on this Mac (services/actual-install.ts installs it) or on a server of the person's
 * own. Faro reads accounts, balances and transactions, creates the budget and manual accounts, and asks Actual to pull
 * from linked banks. Nothing here can move money. The person types her bank's credentials in Actual, never here.
 *
 * Sessions (04-actual M1, M2): Actual's password sessions never expire and every local client shares its limit of
 * requests, so Faro signs in once, keeps that one session in memory (`api.init({ sessionToken })`) and ends it at quit.
 * A «too many requests» or an answer that is not JSON becomes «Actual está ocupado» after a short wait and a retry.
 */

/** What the person reads (pages, tools' answers she hears). Goes to the finanzas catalog with C9. */
const TXT = {
  get notConnected() {
    return say('finance.notConnected')
  },
  get noBudget() {
    return say('finance.noBudget')
  },
  get url() {
    return say('finance.url')
  },
  get retype() {
    return say('finance.retype')
  },
  get notActual() {
    return say('finance.notActual')
  },
  get unbootstrapped() {
    return say('finance.unbootstrapped')
  },
  get wrongPassword() {
    return say('finance.wrongPassword')
  },
  get noPassword() {
    return say('finance.noPassword')
  },
  get unreachable() {
    return say('finance.unreachable')
  },
  get odd() {
    return say('finance.odd')
  },
  connected: (n: number) => say('finance.connectedN', { n }),
  get connectedEmpty() {
    return say('finance.connectedEmpty')
  },
  get several() {
    return say('finance.several')
  },
  get notSaved() {
    return say('finance.notSaved')
  },
  get noBanks() {
    return say('finance.noBanks')
  },
  synced: (n: number) => say('finance.syncedN', { n }),
  get accountName() {
    return say('finance.accountName')
  },
  resumeNote: '[Tu persona pulsó «Listo» en Actual. Mira con actual_status cómo quedó y sigue.]',
}

/** The budget Faro creates: short Spanish names, Spanish number and date formats (04-actual A2). */
export const BUDGET = {
  name: 'Mi presupuesto',
  income: 'Ingresos',
  groups: [
    { name: 'Gastos', categories: ['Casa', 'Comida', 'Transporte', 'Facturas', 'Ocio', 'Salud'] },
    { name: 'Ahorro', categories: ['Ahorro'] },
  ],
  /** Actual 26.11's synced preferences: 1.234,56 · dd/mm/aaaa · weeks start on Monday. */
  prefs: { numberFormat: 'dot-comma', dateFormat: 'dd/MM/yyyy', firstDayOfWeekIdx: '1' } as Record<string, string>,
}

export interface FinanceConfig {
  serverURL: string
  syncId?: string
  /** The budget's name, as Actual lists it. */
  name?: string
}

export interface FinanceAccount {
  id: string
  name: string
  type?: string
  offBudget: boolean
  closed: boolean
  balance: number
}

export interface FinanceSummary {
  budget: string | null
  accounts: { id: string; name: string; balance: number; offBudget: boolean }[]
  /** On-budget total, in the budget's currency. */
  total: number
  /** Accounts linked to a bank (Actual pulls their movements); the rest are manual or imported. */
  linked: number
  /** The latest pull from a bank, if any. */
  bankSyncAt: string | null
  /** When Faro read this. */
  at: string
}

export interface BudgetFile {
  syncId: string
  name: string
}

/** The part of @actual-app/api Faro uses (tests pass a stand-in). */
export interface ActualApi {
  init(config: { dataDir: string; serverURL: string; sessionToken: string; verbose?: boolean }): Promise<unknown>
  shutdown(): Promise<void>
  getBudgets(): Promise<any[]>
  downloadBudget(syncId: string, opts?: { password?: string }): Promise<void>
  runImport(name: string, fn: () => Promise<void>): Promise<void>
  sync(): Promise<void>
  runBankSync(args?: { accountId: string }): Promise<unknown>
  getAccounts(): Promise<any[]>
  getAccountBalance(id: string): Promise<number>
  createAccount(account: { name: string; offbudget?: boolean }, initialBalance?: number): Promise<string>
  getTransactions(accountId: string, start: string, end: string): Promise<any[]>
  getPayees(): Promise<any[]>
  getCategories(): Promise<any[]>
  getCategoryGroups(): Promise<any[]>
  createCategoryGroup(group: { name: string; is_income?: boolean; hidden?: boolean }): Promise<string>
  updateCategoryGroup(id: string, fields: { name?: string }): Promise<void>
  createCategory(category: { name: string; group_id: string; is_income?: boolean; hidden?: boolean }): Promise<string>
  updateCategory(id: string, fields: { name?: string }): Promise<void>
  setPreference(id: any, value: string): Promise<void>
  q?: (table: string) => any
  aqlQuery?: (query: any) => Promise<unknown>
}

export interface FinanceDeps {
  loadApi?: () => Promise<ActualApi>
  fetch?: typeof fetch
  /** Waits before each retry when Actual is busy (tests shorten them). */
  retryMs?: number[]
}

/** Actual's own chatter in the server log (B2): breadcrumbs, sync counters, spreadsheet loads. */
const NOISE = /^(\[Breadcrumb\]|Got messages from server|Syncing since|Loading fresh spreadsheet|Loaded spreadsheet|Loading budget|Closing budget|Performing transaction reconciliation|Starting budget|Downloading budget|Downloaded budget)/
let quieted = false
function quietActualLogs() {
  if (quieted) return
  quieted = true
  for (const level of ['log', 'info', 'debug'] as const) {
    const original = console[level].bind(console)
    console[level] = (...args: unknown[]) => {
      if (typeof args[0] === 'string' && NOISE.test(args[0])) return
      original(...args)
    }
  }
}

/** A «too many requests» or an answer that was not JSON (how Actual's limit shows through the API). */
export function isBusy(e: unknown): boolean {
  if (e instanceof ActualBusy) return true
  const m = String((e as any)?.message ?? e ?? '')
  return /too many requests|rate.?limit|\b429\b/i.test(m) || e instanceof SyntaxError || /Unexpected token|is not valid JSON|JSON\.parse/i.test(m)
}

const remoteBudgets = (files: any[]): BudgetFile[] => {
  const out = new Map<string, BudgetFile>()
  for (const b of files ?? []) {
    const syncId = b?.groupId ?? b?.cloudFileId
    if (typeof syncId === 'string' && syncId && !out.has(syncId)) out.set(syncId, { syncId, name: String(b?.name ?? '').trim() || 'Presupuesto' })
  }
  return [...out.values()]
}

/** Builds Faro's budget inside Actual's import (runImport keeps only the income group; this adds the rest). */
export async function seedBudget(api: ActualApi) {
  for (const [key, value] of Object.entries(BUDGET.prefs)) await api.setPreference(key, value)
  const income = (await api.getCategoryGroups()).find((g) => g?.is_income)
  if (income) {
    await api.updateCategoryGroup(income.id, { name: BUDGET.income })
    // «Starting Balances» stays as it is: Actual finds that category by name for an account's opening balance.
    const cat = (income.categories ?? []).find((c: any) => c?.name === 'Income')
    if (cat) await api.updateCategory(cat.id, { name: BUDGET.income })
  }
  for (const g of BUDGET.groups) {
    const id = await api.createCategoryGroup({ name: g.name, is_income: false, hidden: false })
    for (const name of g.categories) await api.createCategory({ name, group_id: id, is_income: false, hidden: false })
  }
}

export class Finance {
  private queue: Promise<unknown> = Promise.resolve()
  private dataDir: string
  private db: Db
  private secrets: SecretStore
  private deps: FinanceDeps
  private fetch: typeof fetch
  /** Faro's one session on the server Finanzas uses (kept in memory only, ended at quit). */
  private session: { url: string; token: string } | null = null

  constructor(db: Db, secrets: SecretStore, dataDir: string, deps: FinanceDeps = {}) {
    this.db = db
    this.secrets = secrets
    this.deps = deps
    this.fetch = deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a))
    this.dataDir = join(dataDir, 'actual')
    mkdirSync(this.dataDir, { recursive: true })
  }

  config(): FinanceConfig | undefined {
    return this.db.setting<FinanceConfig | undefined>('finance.actual', undefined) ?? undefined
  }

  status() {
    const c = this.config()
    return { configured: !!c?.serverURL && !!c?.syncId, serverURL: c?.serverURL ?? null, syncId: c?.syncId ?? null, budget: c?.syncId ? (c.name ?? null) : null }
  }

  /**
   * «Borrar todo»: the copy of her budget the Actual API keeps here (the budget itself stays in Actual) is emptied.
   * It waits for a read in flight, so nothing is written back after it.
   */
  eraseLocalCopy(): Promise<void> {
    return this.exclusive(async () => {
      let names: string[] = []
      try {
        names = readdirSync(this.dataDir)
      } catch {
        // Not there: nothing to delete.
      }
      for (const name of names) {
        try {
          rmSync(join(this.dataDir, name), { recursive: true, force: true })
        } catch (e: any) {
          log.warn('finance: could not remove the local budget copy at the erase:', e?.message ?? e)
        }
      }
    })
  }

  // ── Plumbing ──

  /** Serializes access: the Actual API is a process-wide singleton. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work)
    this.queue = next.catch(() => undefined)
    return next
  }

  private async loadApi(): Promise<ActualApi> {
    if (this.deps.loadApi) return this.deps.loadApi()
    quietActualLogs()
    return (await import('@actual-app/api')) as unknown as ActualApi
  }

  /** Busy: wait a little and try again, then say so plainly. */
  private async retrying<T>(work: () => Promise<T>): Promise<T> {
    const waits = this.deps.retryMs ?? [1500, 4000]
    for (let i = 0; ; i++) {
      try {
        return await work()
      } catch (e) {
        if (!isBusy(e)) throw e
        if (i >= waits.length) throw new ActualBusy()
        await sleep(waits[i]!)
      }
    }
  }

  /** Faro's session on `url`: the one it holds, or a new one signed in with the stored password. */
  private async token(url: string): Promise<string> {
    if (this.session && sameServer(this.session.url, url)) return this.session.token
    await this.endSession()
    const password = await this.secrets.get(FINANCE_SECRET)
    if (!password) throw new UserError(TXT.noPassword, 412)
    const token = await loginActual(url, password, this.fetch).catch((e) => {
      if (e instanceof UserError) throw e
      throw new UserError(TXT.unreachable, 502)
    })
    if (!token) throw new UserError(TXT.wrongPassword, 412)
    this.session = { url, token }
    return token
  }

  /** Ends the session Faro holds (at quit, when the server or its password changes). */
  async endSession() {
    const s = this.session
    this.session = null
    if (s) await logoutActual(s.url, s.token, this.fetch)
  }

  /** The password changed under Faro (actual-install.ts rotated it): the old session is gone already. */
  forgetSession() {
    this.session = null
  }

  /** The API, signed in on `url` with Faro's session (a new one if the kept one expired). */
  private async init(api: ActualApi, url: string) {
    const attempt = async () => api.init({ dataDir: this.dataDir, serverURL: url, sessionToken: await this.token(url), verbose: false })
    try {
      await attempt()
    } catch (e: any) {
      if (isBusy(e)) throw e
      if (e?.code === 'token-expired' || /expired|invalid.*token/i.test(String(e?.message))) {
        this.session = null
        await api.shutdown().catch(() => undefined)
        await attempt()
        return
      }
      if (e instanceof UserError) throw e
      log.warn('finance: init failed', String(e?.message ?? e).slice(0, 80))
      throw new UserError(e?.code === 'network-failure' ? TXT.unreachable : TXT.odd, 502)
    }
  }

  /** Runs `fn` on Finanzas' budget (or only signed in, `needBudget` false), one at a time, retried when busy. */
  private run<T>(fn: (api: ActualApi, c: FinanceConfig) => Promise<T>, needBudget = true): Promise<T> {
    const c = this.config()
    if (!c?.serverURL) return Promise.reject(new UserError(TXT.notConnected, 412))
    if (needBudget && !c.syncId) return Promise.reject(new UserError(TXT.noBudget, 412))
    return this.exclusive(() =>
      this.retrying(async () => {
        const api = await this.loadApi()
        await this.init(api, c.serverURL)
        try {
          if (needBudget) {
            const encryption = await this.secrets.get('actual:encryption')
            await api.downloadBudget(c.syncId!, encryption ? { password: encryption } : undefined)
          }
          return await fn(api, c)
        } finally {
          await api.shutdown().catch(() => undefined)
        }
      }),
    )
  }

  // ── Connecting ──

  /**
   * Connects Finanzas to an Actual by hand (the «servidor propio» form). Nothing is kept until it is known to work:
   * the address answers as Actual, it has a password, the password signs in, and its budgets are listed (A5).
   */
  async configure(input: { serverURL: string; password?: string; syncId?: string; encryptionPassword?: string }) {
    const serverURL = String(input?.serverURL ?? '')
      .trim()
      .replace(/\/+$/, '')
    if (!/^https?:\/\/[^/\s]+/.test(serverURL)) throw new UserError(TXT.url)
    const before = this.config()
    const stored = await this.secrets.get(FINANCE_SECRET)
    const samePlace = !!before?.serverURL && sameServer(before.serverURL, serverURL)
    if (!input.password && before?.serverURL && !samePlace && stored) throw new UserError(TXT.retype)
    const password = input.password || (samePlace || !before?.serverURL ? stored : undefined)
    return this.exclusive(() =>
      this.retrying(async () => {
        const state = await actualState(serverURL, this.fetch).catch((e) => {
          if (isBusy(e)) throw e
          return null
        })
        if (state === null) throw new UserError(TXT.notActual)
        if (state === 'needs-password') throw new UserError(TXT.unbootstrapped)
        if (!password) throw new UserError(TXT.noPassword)
        const token = await loginActual(serverURL, password, this.fetch)
        if (!token) throw new UserError(TXT.wrongPassword)
        let list: BudgetFile[]
        const api = await this.loadApi()
        try {
          await api.init({ dataDir: this.dataDir, serverURL, sessionToken: token, verbose: false })
          list = remoteBudgets(await api.getBudgets())
        } catch (e: any) {
          await logoutActual(serverURL, token, this.fetch)
          if (isBusy(e) || e instanceof UserError) throw e
          throw new UserError(TXT.odd)
        } finally {
          await api.shutdown().catch(() => undefined)
        }
        // It works: only now Faro keeps the address, the password and this session.
        if (input.password) await this.secrets.set(FINANCE_SECRET, input.password)
        if (input.encryptionPassword) await this.secrets.set('actual:encryption', input.encryptionPassword)
        let pick = list.find((b) => b.syncId === input.syncId)
        if (!pick && samePlace) pick = list.find((b) => b.syncId === before?.syncId)
        if (!pick && list.length === 1) pick = list[0]
        await this.endSession()
        this.session = { url: serverURL, token }
        this.db.setSetting('finance.actual', { serverURL, syncId: pick?.syncId, name: pick?.name })
        return { budgets: list, ...this.status(), message: list.length ? TXT.connected(list.length) : TXT.connectedEmpty }
      }),
    )
  }

  /** The budgets on the connected server (to choose one when there are several). */
  async budgets(): Promise<BudgetFile[]> {
    return this.run(async (api) => remoteBudgets(await api.getBudgets()), false)
  }

  /**
   * «Mi presupuesto», created by Faro in Spanish and connected (A2). Never a second one: if the server has a budget
   * already, that one is used (or, with several, the person chooses).
   */
  async createBudget(): Promise<BudgetFile & { created: boolean }> {
    return this.run(async (api, c) => {
      const existing = remoteBudgets(await api.getBudgets())
      if (existing.length) {
        const pick = existing.find((b) => b.syncId === c.syncId) ?? (existing.length === 1 ? existing[0] : undefined)
        if (!pick) throw new UserError(TXT.several, 409)
        this.db.setSetting('finance.actual', { serverURL: c.serverURL, syncId: pick.syncId, name: pick.name })
        return { ...pick, created: false }
      }
      await api.runImport(BUDGET.name, () => seedBudget(api))
      const mine = remoteBudgets(await api.getBudgets()).find((b) => b.name === BUDGET.name)
      if (!mine) throw new UserError(TXT.notSaved, 502)
      this.db.setSetting('finance.actual', { serverURL: c.serverURL, syncId: mine.syncId, name: mine.name })
      log.info('finance: created the budget')
      return { ...mine, created: true }
    }, false)
  }

  // ── Reading ──

  async accounts(): Promise<FinanceAccount[]> {
    return this.run(async (api, c) => {
      const out: FinanceAccount[] = []
      for (const a of (await api.getAccounts()) as any[]) {
        const cents = await api.getAccountBalance(a.id)
        out.push({ id: a.id, name: a.name, type: a.type, offBudget: !!a.offbudget, closed: !!a.closed, balance: cents / 100 })
      }
      this.remember(c, out.filter((a) => !a.closed).length)
      return out
    })
  }

  /** Accounts linked to a bank, with their last pull (Actual's own fields; 0 when it cannot say). */
  private async linkedAccounts(api: ActualApi): Promise<{ id: string; lastSync: string | null }[]> {
    if (!api.q || !api.aqlQuery) return []
    try {
      const r: any = await api.aqlQuery(api.q('accounts').select(['id', 'closed', 'account_sync_source', 'last_sync']))
      return ((r?.data ?? []) as any[]).filter((a) => !a.closed && a.account_sync_source).map((a) => {
        const d = a.last_sync ? new Date(Number(a.last_sync) || a.last_sync) : null
        return { id: a.id, lastSync: d && Number.isFinite(d.getTime()) ? d.toISOString() : null }
      })
    } catch {
      return []
    }
  }

  /** What Faro last read (status() shows it without asking Actual again): the budget, how many accounts, when. */
  private remember(c: FinanceConfig, accounts: number) {
    this.db.setSetting('finance.seen', { syncId: c.syncId, budget: c.name ?? null, accounts, at: new Date().toISOString() })
  }

  /** The read-only summary of Finanzas: accounts and balances, the total, linked banks and when it was read. */
  async summary(): Promise<FinanceSummary> {
    return this.run(async (api, c) => {
      const accounts: FinanceSummary['accounts'] = []
      for (const a of (await api.getAccounts()) as any[]) {
        if (a.closed) continue
        accounts.push({ id: a.id, name: a.name, balance: (await api.getAccountBalance(a.id)) / 100, offBudget: !!a.offbudget })
      }
      const linked = await this.linkedAccounts(api)
      const last = linked.map((l) => l.lastSync).filter(Boolean).sort().at(-1) ?? null
      this.remember(c, accounts.length)
      return {
        budget: c.name ?? null,
        accounts,
        total: Math.round(accounts.filter((a) => !a.offBudget).reduce((s, a) => s + a.balance, 0) * 100) / 100,
        linked: linked.length,
        bankSyncAt: last,
        at: new Date().toISOString(),
      }
    })
  }

  async transactions(input: { accountId?: string; days?: number; search?: string; limit?: number }) {
    const days = Math.min(365, Math.max(1, input.days ?? 30))
    const end = new Date()
    const start = new Date(end.getTime() - days * 86_400_000)
    const fmt = (d: Date) => d.toISOString().slice(0, 10)
    return this.run(async (api) => {
      const accounts = (await api.getAccounts()) as any[]
      const payees = new Map(((await api.getPayees()) as any[]).map((p) => [p.id, p.name]))
      const categories = new Map(((await api.getCategories()) as any[]).map((c) => [c.id, c.name]))
      const targets = input.accountId ? accounts.filter((a) => a.id === input.accountId || a.name === input.accountId) : accounts.filter((a) => !a.closed)
      const rows: any[] = []
      for (const a of targets) {
        for (const t of (await api.getTransactions(a.id, fmt(start), fmt(end))) as any[]) {
          rows.push({
            date: t.date,
            account: a.name,
            payee: payees.get(t.payee) ?? t.imported_payee ?? '',
            category: categories.get(t.category) ?? null,
            amount: t.amount / 100,
            notes: t.notes ?? '',
          })
        }
      }
      const q = input.search?.toLowerCase()
      return rows
        .filter((r) => !q || `${r.payee} ${r.notes} ${r.category ?? ''}`.toLowerCase().includes(q))
        .sort((x, y) => (x.date < y.date ? 1 : -1))
        .slice(0, input.limit ?? 200)
    })
  }

  // ── Changing (never money: a manual account, a pull from linked banks) ──

  /** A manual account with its opening balance (in the budget's currency, e.g. 1234.56). Off budget: investments. */
  async createAccount(input: { name: string; balance?: number; offBudget?: boolean }): Promise<{ id: string; name: string }> {
    const name = String(input?.name ?? '').trim().slice(0, 80)
    if (!name) throw new UserError(TXT.accountName)
    const cents = Math.round((Number(input.balance) || 0) * 100)
    return this.run(async (api, c) => {
      const id = await api.createAccount({ name, offbudget: !!input.offBudget }, cents)
      await api.sync().catch(() => undefined)
      const open = ((await api.getAccounts()) as any[]).filter((a) => !a.closed).length
      this.remember(c, open)
      return { id, name }
    })
  }

  /** Asks Actual to pull from the banks linked to it; with none linked, says so (B4). */
  async syncBanks(): Promise<string> {
    return this.run(async (api) => {
      const linked = await this.linkedAccounts(api)
      if (!linked.length) return TXT.noBanks
      await api.runBankSync()
      await api.sync()
      return TXT.synced(linked.length)
    })
  }
}

// ── The view of Actual inside Faro (Mac): the server's side of the IPC channel ─────────────────────────────────

/** The part of `process` the bridge uses (tests pass a fake desktop). */
export interface ViewChannel {
  send?: (message: unknown) => boolean
  on(event: 'message', listener: (message: any) => void): unknown
}

export type ActualPlace = 'presupuesto' | 'cuentas' | 'nueva-cuenta' | 'banco' | 'importar'
export const PLACES: ActualPlace[] = ['presupuesto', 'cuentas', 'nueva-cuenta', 'banco', 'importar']

/** What the view shows when the agent reads it (desktop/src/actual-view.ts). Never a field's value. */
export interface ActualScreen {
  open: boolean
  title?: string
  path?: string
  text?: string
  lines?: string[]
}

interface ViewDeps {
  /** A session for the view (actual-install.ts viewSession). */
  session: () => Promise<{ origin: string; token: string }>
  logout: (origin: string, token: string) => Promise<void>
  resume: (conversationId: string, note: string) => void
  /** Started by Faro's Mac app (tokens over IPC): there is a desktop to ask. */
  desktop: boolean
  timeoutMs?: number
}

/**
 * Asks the Mac app's main process to open, update, read or point at the view of Actual, and answers its requests:
 *  - `actual.session` → a session for the view, which only the main process ever sees (never a page or a URL that
 *    leaves Faro); every session handed out ends when the view closes;
 *  - `actual.done` → «Listo»: the conversation that opened it goes on, once, with a note (no card, no notice);
 *  - `actual.closed` → the view is gone (also with ×, which resumes nothing).
 */
export class ActualViewBridge {
  private seq = 0
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()
  private handed: { origin: string; token: string }[] = []
  /** The conversation the open view belongs to (its «Listo» resumes it, once). */
  private opener: string | null = null
  private channel: ViewChannel | null
  private deps: ViewDeps

  constructor(channel: ViewChannel | null, deps: ViewDeps) {
    this.channel = channel
    this.deps = deps
    channel?.on('message', (m: any) => void this.handle(m))
  }

  get available(): boolean {
    return this.deps.desktop && typeof this.channel?.send === 'function'
  }

  private request<T>(message: Record<string, unknown>): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.available) return reject(new UserError(TXT_VIEW.noDesktop, 409))
      const id = ++this.seq
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        reject(new UserError(TXT_VIEW.noAnswer, 504))
      }, this.deps.timeoutMs ?? 30_000)
      timer.unref?.()
      this.waiting.set(id, { resolve, reject, timer })
      try {
        this.channel!.send!({ ...message, id })
      } catch (e) {
        clearTimeout(timer)
        this.waiting.delete(id)
        reject(new UserError(TXT_VIEW.noDesktop, 409))
      }
    })
  }

  /** Opens the view at a place with a step for Faro's bar; open already, it only changes the step (and the place). */
  async open(input: { place?: unknown; step?: string; conversationId?: string }): Promise<{ opened: boolean; updated: boolean }> {
    const place = PLACES.includes(input.place as ActualPlace) ? (input.place as ActualPlace) : 'presupuesto'
    const step = typeof input.step === 'string' ? input.step.trim().slice(0, 120) : ''
    const r = await this.request<{ opened: boolean; updated: boolean }>({ type: 'actual.open', place, step, conversationId: input.conversationId ?? null })
    // Opened (or taken over) from a conversation: its «Listo» resumes that one. From Ajustes: «Listo» only closes.
    if (input.conversationId) this.opener = input.conversationId
    else if (!r?.updated) this.opener = null
    return { opened: !!r?.opened, updated: !!r?.updated }
  }

  /** What the open view shows, read-only and marked untrusted by the tool; `open: false` when there is none. */
  async screen(): Promise<ActualScreen> {
    if (!this.available) return { open: false }
    const r = await this.request<ActualScreen>({ type: 'actual.screen' })
    return r && typeof r === 'object' ? r : { open: false }
  }

  /** A soft ring on one element of the view and the step in Faro's bar. Never a click, never a credential field. */
  async point(target: string, step?: string): Promise<{ open: boolean; found: boolean }> {
    if (!this.available) return { open: false, found: false }
    const r = await this.request<{ open: boolean; found: boolean }>({ type: 'actual.point', target: String(target ?? '').slice(0, 120), step: typeof step === 'string' ? step.slice(0, 120) : '' })
    return { open: !!r?.open, found: !!r?.found }
  }

  /** Closes the view (uninstall, quit, a new password): told, not awaited, so a quitting app never holds this up. */
  async close(): Promise<void> {
    if (this.available) {
      try {
        this.channel!.send!({ type: 'actual.close' })
      } catch {}
    }
    this.opener = null
    await this.endSessions()
  }

  private async endSessions() {
    const handed = this.handed
    this.handed = []
    for (const s of handed) await this.deps.logout(s.origin, s.token).catch(() => undefined)
  }

  /** A message from the Mac app's main process. */
  async handle(m: any) {
    if (!m || typeof m !== 'object' || typeof m.type !== 'string' || !m.type.startsWith('actual.')) return
    if (m.type === 'actual.reply' && typeof m.id === 'number') {
      const w = this.waiting.get(m.id)
      if (!w) return
      this.waiting.delete(m.id)
      clearTimeout(w.timer)
      if (m.ok === true) w.resolve(m.value)
      else w.reject(new UserError(typeof m.error === 'string' && m.error ? m.error.slice(0, 200) : TXT_VIEW.failed, 409))
      return
    }
    if (m.type === 'actual.session' && typeof m.id === 'number') {
      const reply = (r: Record<string, unknown>) => this.channel?.send?.({ type: 'actual.session:result', id: m.id, ...r })
      try {
        const s = await this.deps.session()
        this.handed.push(s)
        reply({ ok: true, origin: s.origin, token: s.token })
      } catch (e: any) {
        reply({ ok: false, error: e instanceof UserError ? e.message : TXT_VIEW.failed })
      }
      return
    }
    if (m.type === 'actual.done') {
      const conversationId = typeof m.conversationId === 'string' ? m.conversationId : this.opener
      const opener = this.opener
      this.opener = null
      await this.endSessions()
      // Only the conversation that opened the view, and only once.
      if (conversationId && conversationId === opener) this.deps.resume(conversationId, TXT.resumeNote)
      return
    }
    if (m.type === 'actual.closed') {
      this.opener = null
      await this.endSessions()
    }
  }
}

const TXT_VIEW = {
  get noDesktop() {
    return say('finance.noDesktop')
  },
  get noAnswer() {
    return say('finance.noAnswer')
  },
  get failed() {
    return say('finance.failed')
  },
}

// ── Wiring (actual-install.ts creates it with the installer, at Faro's start) ─────────────────────────────────

const views = new WeakMap<App, ActualViewBridge>()

/** The bridge to the Mac app's view of Actual, listening on this process's IPC channel. */
export function wireActualView(
  app: App,
  channel: ViewChannel | null = typeof process.send === 'function' ? (process as unknown as ViewChannel) : null,
  desktop = process.env.FARO_TOKENS_VIA_IPC === '1',
): ActualViewBridge {
  let v = views.get(app)
  if (v) return v
  v = new ActualViewBridge(channel, {
    session: () => actualInstaller(app).viewSession(),
    logout: (origin, token) => logoutActual(origin, token),
    resume: (conversationId, note) => {
      try {
        app.conversations.get(conversationId)
      } catch {
        return
      }
      app.runtime.resume(conversationId, note, 'actual', false)
    },
    desktop,
  })
  views.set(app, v)
  return v
}

export function actualView(app: App): ActualViewBridge {
  return views.get(app) ?? wireActualView(app)
}

/** Every session Faro holds on Actual ends: the API's and the view's (quit, uninstall, a new password). */
export async function closeFinanceSessions(app: App) {
  await views.get(app)?.close().catch(() => undefined)
  await app.finance.endSession().catch(() => undefined)
}
