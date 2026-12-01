import { createHash, createPrivateKey, sign } from 'node:crypto'
import { fetchOnce, guardedLookup } from '../tools/netguard.ts'
import { UserError } from '../util.ts'
import type { BankAccount, BankProvider, BankTransaction } from '../../../shared/banking.ts'
import { say } from '../i18n/index.ts'

export type BankCredentials = Record<string, string>
export interface BankFeed { accounts: BankAccount[]; transactions: BankTransaction[]; warnings: string[]; accountAliases?: Record<string, string> }
export type BankRequest = (url: URL, init: RequestInit) => Promise<{ status: number; body: string }>
const HOSTS = new Set(['bridge.simplefin.org', 'beta-bridge.simplefin.org', 'api.enablebanking.com', 'bankaccountdata.gocardless.com', 'api.pluggy.ai', 'api.akahu.io'])
const MAX_BYTES = 12_000_000
const LIMIT = 40_000

/** Fixed HTTPS destinations, DNS pinned to public IPs, bounded bodies, no redirects or raw error logging. */
export const bankRequest: BankRequest = async (url, init) => {
  if (url.protocol !== 'https:' || !HOSTS.has(url.hostname) || url.port || url.username || url.password || url.hash) throw new UserError(say('bankingProviders.direccionBancariaNoPermitida'), 400)
  try {
    const r = await fetchOnce(url, { ...init, signal: AbortSignal.timeout(45_000) }, MAX_BYTES, guardedLookup())
    if (r.bytes.length >= MAX_BYTES) throw new Error('limit')
    return { status: r.res.status, body: r.body }
  } catch {
    throw new UserError(say('bankingProviders.elProveedorBancarioNo'), 502)
  }
}

export const bankId = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
export const bankText = (s: unknown, n = 160): string => String(s ?? '').replace(/<[^>]*>/g, '').replace(/https?:\/\/\S+/gi, '[enlace]').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, n)
export function bankNumber(value: unknown): number {
  if ((typeof value !== 'string' && typeof value !== 'number') || !String(value).trim() || !/^-?\d+(?:\.\d+)?$/.test(String(value))) throw new UserError(say('bankingProviders.elBancoDevolvioUnImporteNo'), 502)
  const n = Number(value)
  if (!Number.isFinite(n) || Math.abs(n) > 1e13) throw new UserError(say('bankingProviders.importeBancarioFueraDeRango'), 502)
  return n
}
function date(v: unknown): string | null {
  const t = typeof v === 'number' ? v * 1000 : Date.parse(String(v ?? ''))
  return Number.isFinite(t) && t > 0 && t < 8.64e15 ? new Date(t).toISOString() : null
}
const list = (v: any): any[] => {
  if (!Array.isArray(v) || v.length > LIMIT) throw new UserError(say('bankingProviders.laRespuestaBancariaNoTieneEl'), 502)
  return v
}
function required(c: BankCredentials, key: string) {
  const s = c[key]?.trim()
  if (!s || s.length > 20_000) throw new UserError(say('bankingProviders.faltaUnDatoDeConexionKey', { key }), 400)
  return s
}
const part = (v: unknown) => encodeURIComponent(String(v ?? ''))
function account(provider: BankProvider, id: string, name: unknown, institution: unknown, currency: unknown, balance: unknown, at: unknown, available?: unknown): BankAccount {
  const code = String(currency ?? '')
  // Custom SimpleFIN units remain distinct; never turn points into USD or fetch an untrusted currency URL.
  if ((!/^[A-Z]{3}$/.test(code) && !/^https:\/\/[^\s]+$/.test(code)) || code.length > 200) throw new UserError(say('bankingProviders.laCuentaNoIndicaUnaMoneda'), 502)
  return { id: bankId(provider, id), provider, name: bankText(name) || 'Cuenta', institution: bankText(institution) || provider, currency: code, balance: bankNumber(balance), balanceAt: date(at), ...(available != null ? { available: bankNumber(available) } : {}) }
}
/**
 * Without a stable provider id a movement is known by its content (`content` adds what the row does not show, such as
 * the counterparty) and by which of the identical rows of that account it is, counted in `seen` over one read: two
 * equal coffees the same day stay two and keep their ids on every fetch. The first of them keeps the id it always had.
 */
function transaction(seen: Map<string, number>, accountId: string, id: unknown, amount: unknown, at: unknown, description: unknown, pending = false, content: unknown[] = []): BankTransaction {
  const d = date(at)
  const text = bankText(description, 300)
  const n = bankNumber(amount)
  if (id) return { id: bankId(accountId, String(id)), accountId, amount: n, date: d, description: text, pending }
  const same = [d, n, text, ...content.map(v => String(v ?? '')), ...(pending ? [true] : [])]
  const key = JSON.stringify([accountId, same]), nth = seen.get(key) ?? 0
  seen.set(key, nth + 1)
  return { id: bankId(accountId, JSON.stringify(nth ? [...same, nth] : same)), accountId, amount: n, date: d, description: text, pending }
}
export function simplefinURL(raw: string, claim: boolean): URL {
  let u: URL
  try { u = new URL(raw) } catch { throw new UserError(say('bankingProviders.elCodigoDeSimplefinNoEs'), 400) }
  if (u.protocol !== 'https:' || !['bridge.simplefin.org', 'beta-bridge.simplefin.org'].includes(u.hostname) || u.port || u.hash || u.search || !u.pathname.startsWith('/simplefin') || (claim ? (!!u.username || !!u.password || !/^\/simplefin\/claim\/[^/]+$/.test(u.pathname)) : (!u.username || !u.password || !/^\/simplefin(?:\/[^/]+)*\/?$/.test(u.pathname)))) throw new UserError(say('bankingProviders.elCodigoDebeProcederDe'), 400)
  return u
}

export class BankAdapters {
  private request: BankRequest
  constructor(request: BankRequest = bankRequest) { this.request = request }
  private async json(url: string, headers: Record<string, string>, body?: unknown): Promise<any> {
    const r = await this.request(new URL(url), { method: body === undefined ? 'GET' : 'POST', headers: { accept: 'application/json', ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    if ([401, 403].includes(r.status)) throw new UserError(say('bankingProviders.elProveedorRequiereRenovarLa'), 412)
    if (r.status === 402) throw new UserError(say('bankingProviders.revisaLaSuscripcionConTu'), 412)
    if (r.status === 429) throw new UserError(say('bankingProviders.elBancoHaLimitadoLas'), 429)
    if (r.status !== 200 && r.status !== 201) throw new UserError(say('bankingProviders.noSePudoLeerElProveedor'), 502)
    try { return JSON.parse(r.body) } catch { throw new UserError(say('bankingProviders.elProveedorDevolvioUna'), 502) }
  }
  private async enableSession(c: BankCredentials) {
    const iat = Math.floor(Date.now() / 1000)
    const head = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'RS256', kid: required(c, 'appId') })).toString('base64url')
    const body = Buffer.from(JSON.stringify({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat, exp: iat + 600 })).toString('base64url')
    let sig: string
    try { const key = createPrivateKey(required(c, 'privateKey')); if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error(); sig = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url') } catch { throw new UserError(say('bankingProviders.laClaveDeEnableBankingDebe'), 400) }
    const headers = { authorization: `Bearer ${head}.${body}.${sig}` }
    const root = 'https://api.enablebanking.com'
    const session = await this.json(`${root}/sessions/${part(required(c, 'sessionId'))}`, headers)
    return { session, headers, root }
  }
  async enableAccountAliases(c: BankCredentials): Promise<Record<string, string>> {
    const { session } = await this.enableSession(c)
    return this.enableAliases(session)
  }
  private enableAliases(session: any): Record<string, string> {
    return Object.fromEntries(list(session.accounts_data ?? []).filter(a => typeof a.uid === 'string' && typeof a.identification_hash === 'string' && a.identification_hash).map(a => [bankId('enablebanking', a.uid), bankId('enablebanking', a.identification_hash)]))
  }
  async claim(input: string): Promise<BankCredentials> {
    const token = input.trim()
    if (token.length > 16_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(token)) throw new UserError(say('bankingProviders.pegaElCodigoDeConfiguracion'), 400)
    const u = simplefinURL(Buffer.from(token, 'base64').toString('utf8'), true)
    const r = await this.request(u, { method: 'POST', headers: { accept: 'text/plain' } })
    if (r.status !== 200) throw new UserError(say('bankingProviders.noSePudoReclamarElCodigo'), 412)
    const access = simplefinURL(r.body.trim(), false)
    return { accessUrl: access.toString() }
  }
  async read(provider: BankProvider, c: BankCredentials): Promise<BankFeed> {
    const accounts: BankAccount[] = [], transactions: BankTransaction[] = [], warnings: string[] = [], seen = new Map<string, number>()
    const accountAliases: Record<string, string> = {}
    const start = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10)
    if (provider === 'simplefin') {
      const url = simplefinURL(required(c, 'accessUrl'), false)
      const authorization = `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64')}`
      url.username = ''; url.password = ''; url.pathname = `${url.pathname.replace(/\/$/, '')}/accounts`
      url.searchParams.set('start-date', String(Math.floor(Date.parse(start) / 1000))); url.searchParams.set('pending', '1')
      const data = await this.json(url.toString(), { authorization })
      // Provider errors can contain account identifiers. Keep only a count in connection metadata.
      const issues = (Array.isArray(data.errors) ? data.errors.length : 0) + (Array.isArray(data.errlist) ? data.errlist.length : 0)
      if (issues) warnings.push(say('bankingProviders.partial', { n: issues }))
      for (const a of list(data.accounts)) {
        const conn = (data.connections ?? []).find((v: any) => v.id === a.conn_id)
        const row = account(provider, JSON.stringify([a.conn_id ?? a.org?.['sfin-url'] ?? a.org?.domain, a.id]), a.name, a.org?.name ?? a.org?.domain ?? conn?.name, a.currency, a.balance, a['balance-date'], a['available-balance'])
        accounts.push(row)
        for (const t of list(a.transactions ?? [])) transactions.push(transaction(seen, row.id, t.id, t.amount, t.posted || t.transacted_at, t.description, t.pending === true))
      }
    } else if (provider === 'akahu') {
      const headers = { authorization: `Bearer ${required(c, 'userToken')}`, 'X-Akahu-Id': required(c, 'appToken') }
      const data = await this.json('https://api.akahu.io/v1/accounts', headers)
      for (const a of list(data.items)) {
        if (!a.balance) continue
        const row = account(provider, a._id, a.name, a.connection?.name, a.balance.currency, a.balance.current, a.refreshed?.balance, a.balance.available)
        accounts.push(row)
        if (!a.attributes?.includes('TRANSACTIONS')) continue
        let cursor = ''
        for (let page = 0; page < 100; page++) {
          const url = new URL(`https://api.akahu.io/v1/accounts/${part(a._id)}/transactions`)
          url.searchParams.set('start', `${start}T00:00:00.000Z`); if (cursor) url.searchParams.set('cursor', cursor)
          const tx = await this.json(url.toString(), headers)
          for (const t of list(tx.items)) transactions.push(transaction(seen, row.id, t._id, t.amount, t.date, t.description))
          if (!tx.cursor?.next) break
          if (cursor === tx.cursor.next || page === 99) throw new UserError(say('bankingProviders.laPaginacionDelBancoNo'), 502)
          cursor = tx.cursor.next
        }
      }
    } else if (provider === 'gocardless') {
      const root = 'https://bankaccountdata.gocardless.com/api/v2'
      const auth = await this.json(`${root}/token/new/`, {}, { secret_id: required(c, 'secretId'), secret_key: required(c, 'secretKey') })
      const access = auth.access ?? (await this.json(`${root}/token/refresh/`, {}, { refresh: auth.refresh })).access
      if (!access) throw new UserError(say('bankingProviders.gocardlessNoConcedioAcceso'), 412)
      const headers = { authorization: `Bearer ${access}` }
      const consent = await this.json(`${root}/requisitions/${part(required(c, 'requisitionId'))}/`, headers)
      if (consent.status !== 'LN') throw new UserError(say('bankingProviders.completaORenuevaEl'), 412)
      for (const id of list(consent.accounts)) {
        const details = (await this.json(`${root}/accounts/${part(id)}/details/`, headers)).account ?? {}
        const balances = list((await this.json(`${root}/accounts/${part(id)}/balances/`, headers)).balances)
        const b = balances.find((x: any) => ['closingBooked', 'interimBooked', 'expected'].includes(x.balanceType)) ?? balances[0]
        if (!b?.balanceAmount) throw new UserError(say('bankingProviders.elBancoNoEntregoUnSaldo'), 502)
        const row = account(provider, id, details.name ?? details.product ?? 'Cuenta', consent.institution_id, b.balanceAmount.currency, b.balanceAmount.amount, b.referenceDate)
        accounts.push(row)
        const tx = (await this.json(`${root}/accounts/${part(id)}/transactions/?date_from=${start}`, headers)).transactions
        if (tx?._links?.next) throw new UserError(say('bankingProviders.esteBancoDevuelveMovimientos'), 502)
        for (const t of list(tx?.booked ?? [])) transactions.push(transaction(seen, row.id, t.transactionId ?? t.internalTransactionId, t.transactionAmount?.amount, t.bookingDate ?? t.valueDate, t.remittanceInformationUnstructured ?? t.remittanceInformationUnstructuredArray?.join(' ') ?? t.creditorName ?? t.debtorName))
        for (const t of list(tx?.pending ?? [])) transactions.push(transaction(seen, row.id, t.transactionId ?? t.internalTransactionId, t.transactionAmount?.amount, t.bookingDate ?? t.valueDate, t.remittanceInformationUnstructured ?? t.creditorName ?? t.debtorName, true))
      }
    } else if (provider === 'pluggy') {
      const auth = await this.json('https://api.pluggy.ai/auth', {}, { clientId: required(c, 'clientId'), clientSecret: required(c, 'clientSecret') })
      if (!auth.apiKey) throw new UserError(say('bankingProviders.pluggyNoConcedioAcceso'), 412)
      const headers = { 'X-API-KEY': auth.apiKey }
      const item = await this.json(`https://api.pluggy.ai/items/${part(required(c, 'itemId'))}`, headers)
      if (['LOGIN_ERROR', 'WAITING_USER_INPUT', 'OUTDATED'].includes(item.status)) throw new UserError(say('bankingProviders.renuevaLaConexionDeTuBanco'), 412)
      const data = await this.json(`https://api.pluggy.ai/accounts?itemId=${part(c.itemId)}`, headers)
      if (data.totalPages > 1) throw new UserError(say('bankingProviders.pluggyDevolvioDemasiadas'), 502)
      for (const a of list(data.results)) {
        // Pluggy credit-card balances are liabilities reported as positive amounts.
        const credit = a.type === 'CREDIT'
        const row = account(provider, a.id, a.name, item.connector?.name, a.currencyCode, credit ? -bankNumber(a.balance) : a.balance, item.lastUpdatedAt)
        accounts.push(row)
        for (let page = 1; page <= 100; page++) {
          const tx = await this.json(`https://api.pluggy.ai/transactions?accountId=${part(a.id)}&from=${start}&page=${page}&pageSize=500`, headers)
          for (const t of list(tx.results)) transactions.push(transaction(seen, row.id, t.id, t.type === 'DEBIT' ? -Math.abs(bankNumber(t.amount)) : bankNumber(t.amount), t.date, t.description, t.status === 'PENDING'))
          if (!tx.totalPages || page >= tx.totalPages) break
          if (page === 100) throw new UserError(say('bankingProviders.demasiadasPaginasDe'), 502)
        }
      }
    } else if (provider === 'enablebanking') {
      const { session, headers, root } = await this.enableSession(c)
      Object.assign(accountAliases, this.enableAliases(session))
      if (session.access?.valid_until && Date.parse(session.access.valid_until) <= Date.now()) throw new UserError(say('bankingProviders.elConsentimientoBancario'), 412)
      for (const id of list(session.accounts)) {
        const detail = await this.json(`${root}/accounts/${part(id)}/details`, headers)
        const balances = list((await this.json(`${root}/accounts/${part(id)}/balances`, headers)).balances)
        const b = balances.find((x: any) => ['CLBD', 'ITBD'].includes(x.balance_type)) ?? balances[0]
        if (!b?.balance_amount) throw new UserError(say('bankingProviders.elBancoNoEntregoUnSaldo'), 502)
        const row = account(provider, id, detail.name ?? detail.details ?? 'Cuenta', session.aspsp?.name, b.balance_amount.currency, b.balance_amount.amount, b.reference_date)
        // Session UIDs address the API; identification_hash is the same account after renewed consent.
        row.id = accountAliases[row.id] ?? (typeof detail.identification_hash === 'string' && detail.identification_hash ? bankId(provider, detail.identification_hash) : row.id)
        accountAliases[bankId(provider, id)] = row.id
        accounts.push(row)
        let continuation = ''
        for (let page = 0; page < 100; page++) {
          const url = new URL(`${root}/accounts/${part(id)}/transactions`); url.searchParams.set('date_from', start); if (continuation) url.searchParams.set('continuation_key', continuation)
          const tx = await this.json(url.toString(), headers)
          // transaction_id only fetches details and may change on every request: without entry_reference, the content.
          for (const t of list(tx.transactions)) transactions.push(transaction(seen, row.id, t.entry_reference, t.credit_debit_indicator === 'DBIT' ? -Math.abs(bankNumber(t.transaction_amount?.amount)) : bankNumber(t.transaction_amount?.amount), t.booking_date ?? t.value_date, t.remittance_information?.join(' ') ?? t.creditor?.name ?? t.debtor?.name, t.status === 'PDNG', [t.transaction_amount?.currency, t.creditor?.name, t.debtor?.name]))
          if (!tx.continuation_key) break
          if (continuation === tx.continuation_key || page === 99) throw new UserError(say('bankingProviders.laPaginacionDelBancoNo'), 502)
          continuation = tx.continuation_key
        }
      }
    } else throw new UserError(say('bankingProviders.proveedorBancarioNo'), 400)
    if (accounts.length > 300 || transactions.length > LIMIT) throw new UserError(say('bankingProviders.laConexionDevuelveDemasiados'), 502)
    return { accounts, transactions: [...new Map(transactions.map(t => [t.id, t])).values()], warnings, ...(Object.keys(accountAliases).length ? { accountAliases } : {}) }
  }
}
