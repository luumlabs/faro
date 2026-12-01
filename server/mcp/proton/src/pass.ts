import { mkdirSync } from 'node:fs'
import { baseEnv, exec as defaultExec, failure, parseJsonOutput, type Exec } from './cli.ts'
import { fileSha256 } from './file-hash.ts'

/*
 * Proton Pass through the official `pass-cli`, signed in with an agent token Faro created for itself (role
 * viewer, only the vaults the person chose). Every read carries PROTON_PASS_AGENT_REASON, which Pass keeps in
 * an encrypted log the person can review with `pass-cli agent monitor`.
 *
 * What leaves this module is metadata only: vault names, item titles, usernames and site addresses. Passwords,
 * one-time codes, notes, card numbers and custom fields are never copied, even if the CLI prints them: items
 * are rebuilt from a whitelist, not filtered. Filling a password is done by Faro's own vault, server-side
 * (services/vault.ts), after the Action Gate approved it; nothing here reads a secret field.
 */

export interface PassVault {
  name: string
  shareId: string | null
}

export interface PassItem {
  ref: string | null
  shareId: string | null
  itemId: string | null
  vault: string | null
  title: string
  type: string
  username: string | null
  urls: string[]
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const rec = (v: unknown): Record<string, any> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : undefined)

/** Only scheme, host and path: a query string can carry tokens. */
export function cleanUrl(value: unknown): string | null {
  const s = str(value)
  if (!s) return null
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    if (u.username || u.password) return `${u.protocol}//${u.host}`
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`
  } catch {
    return null
  }
}

/** Rebuilds an item from known metadata fields only. Unknown shapes produce less, never more. */
export function passItemMeta(raw: unknown, vault?: { name?: string | null; shareId?: string | null }): PassItem | null {
  const outer = rec(raw)
  if (!outer) return null
  const item = rec(outer.item) ?? outer
  const content = rec(item.content)
  const inner = rec(content?.content)
  const [kindKey, kindBody] = inner ? (Object.entries(inner)[0] ?? []) : []
  const type = (str(kindKey) ?? str(item.type) ?? str(content?.type) ?? str(item.item_type) ?? 'item').toLowerCase()
  const login = rec(kindBody) ?? rec(item.login) ?? rec(content?.login) ?? (type === 'login' ? item : undefined) ?? {}
  const isLogin = type === 'login' || !!rec(item.login) || !!rec(content?.login)
  const title = str(content?.title) ?? str(item.title) ?? str(item.name) ?? ''
  const username = isLogin ? (str(login.username) ?? str(login.item_username) ?? str(login.email) ?? str(login.item_email) ?? null) : null
  const urlList = Array.isArray(login.urls) ? login.urls : Array.isArray(item.urls) ? item.urls : str(login.url) ? [login.url] : []
  const urls = [...new Set(urlList.map(cleanUrl).filter((u: string | null): u is string => !!u))].slice(0, 10)
  const shareId = str(item.share_id) ?? str(item.shareId) ?? str(vault?.shareId ?? undefined) ?? null
  const itemId = str(item.item_id) ?? str(item.itemId) ?? str(item.id) ?? null
  if (!title && !itemId) return null
  return {
    ref: shareId && itemId ? `pass://${shareId}/${itemId}` : null,
    shareId,
    itemId,
    vault: str(vault?.name ?? undefined) ?? str(item.vault_name) ?? null,
    title: title.slice(0, 200) || '(sin título)',
    type: isLogin ? 'login' : type.slice(0, 30),
    username: username?.slice(0, 200) ?? null,
    urls,
  }
}

export function parseItemList(stdout: string, vault?: { name?: string | null; shareId?: string | null }): PassItem[] {
  const j = parseJsonOutput(stdout)
  const list: unknown[] = Array.isArray(j) ? j : (rec(j)?.items ?? rec(j)?.data ?? [])
  return (Array.isArray(list) ? list : []).map((x) => passItemMeta(x, vault)).filter((x): x is PassItem => !!x)
}

export function parseVaultList(stdout: string): PassVault[] {
  const j = parseJsonOutput(stdout)
  const list: unknown[] = Array.isArray(j) ? j : (rec(j)?.vaults ?? rec(j)?.shares ?? rec(j)?.data ?? [])
  return (Array.isArray(list) ? list : [])
    .map((v) => {
      const o = rec(v)
      if (!o) return null
      const name = str(o.name) ?? str(rec(o.content)?.name) ?? str(rec(o.vault)?.name) ?? str(o.title)
      const shareId = str(o.share_id) ?? str(o.shareId) ?? str(o.id) ?? null
      return name ? { name: name.slice(0, 120), shareId } : null
    })
    .filter((v): v is PassVault => !!v)
}

/**
 * `pass-cli agent create` prints {"token": "PROTON_PASS_PERSONAL_ACCESS_TOKEN=pst_…::KEY", …} once. Returns
 * just the token value.
 */
export function parseAgentToken(stdout: string): string {
  let candidate: string | undefined
  try {
    const j = parseJsonOutput(stdout)
    candidate = str(rec(j)?.token) ?? str(rec(j)?.personal_access_token)
  } catch {
    candidate = stdout.match(/pst_[A-Za-z0-9_\-]+::[A-Za-z0-9_\-+/=]+/)?.[0]
  }
  const token = (candidate ?? '').replace(/^\s*(export\s+)?PROTON_PASS_PERSONAL_ACCESS_TOKEN=/, '').replace(/^["']|["']$/g, '').trim()
  if (!/^pst_\S+$/.test(token)) throw new Error('Proton Pass no devolvió un token de agente')
  return token
}

/** PROTON_PASS_AGENT_REASON: non-empty, at most 300 characters, one line. */
export function agentReason(reason: string | undefined): string {
  const r = String(reason ?? '').replace(/\s+/g, ' ').trim()
  return (r || 'Faro').slice(0, 300)
}

export interface PassOptions {
  bin: string
  token?: string
  sessionDir: string
  exec?: Exec
  /**
   * SHA-256 of the pass-cli Faro connected Pass with: checked before every run, so a file put in its place (by any
   * process of hers that can write there) is never handed the token or the session.
   */
  digest?: string
}

/** The largest pass-cli Faro downloads, and so the most it reads to hash one. */
export const PASS_CLI_MAX_BYTES = 120 * 1024 * 1024

/** SHA-256 of the pass-cli at `bin` (fileSha256: one open file, never a FIFO or a device), or null. */
export const passCliSha256 = (bin: string) => fileSha256(bin, PASS_CLI_MAX_BYTES)

/**
 * The pass-cli a token may be handed to: the file Faro connected Pass with (`recorded`), or Faro's own copy exactly as
 * Proton publishes it (`own`: its path and the pinned hash, after Faro installed or updated it). Its digest, or null.
 */
export function trustedPassDigest(bin: string, recorded: string | undefined, own?: { path: string; hash: string | null }): string | null {
  const actual = passCliSha256(bin)
  if (!actual) return null
  if (recorded && actual === recorded) return actual
  if (own?.hash && bin === own.path && actual === own.hash) return actual
  return null
}

export const PASS_CLI_CHANGED = 'El pass-cli no es el mismo con el que conectaste Proton Pass; Faro no le da su acceso. Vuelve a conectarlo en Conexiones → Proton.'

export class PassCli {
  readonly bin: string
  private token?: string
  private sessionDir: string
  private exec: Exec
  private lastLogin = 0
  private digest?: string

  constructor(o: PassOptions) {
    this.bin = o.bin
    this.token = o.token
    this.sessionDir = o.sessionDir
    this.exec = o.exec ?? defaultExec
    this.digest = o.digest
  }

  /** The file about to run is the one Faro trusts with the token (when one was given). */
  private check() {
    if (this.digest && passCliSha256(this.bin) !== this.digest) throw new Error(PASS_CLI_CHANGED)
  }

  private env(reason?: string, extra: Record<string, string> = {}) {
    return baseEnv({ PROTON_PASS_SESSION_DIR: this.sessionDir, PROTON_PASS_AGENT_REASON: agentReason(reason), ...extra })
  }

  /** Agent sessions last two hours; signing in again with the token is how they are renewed. */
  async login() {
    if (!this.token) throw new Error('Proton Pass no está conectado en Faro.')
    try {
      mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 })
    } catch {}
    this.check()
    const r = await this.exec(this.bin, ['login'], { env: this.env('Faro inicia su sesión de agente', { PROTON_PASS_PERSONAL_ACCESS_TOKEN: this.token }), timeout: 60_000 })
    if (r.code !== 0) throw new Error(`Proton Pass no aceptó el acceso de Faro: ${failure(r, [this.token])}`)
    this.lastLogin = Date.now()
  }

  /**
   * Runs a command with a reason; signs in once and retries if the session is missing or expired. With
   * `secretOutput`, stdout is a secret: it is returned to the caller and never used in an error message.
   */
  async run(args: string[], reason: string, opts: { timeout?: number; secretOutput?: boolean } = {}): Promise<string> {
    const timeout = opts.timeout ?? 60_000
    this.check()
    let r = await this.exec(this.bin, args, { env: this.env(reason), timeout })
    if (r.code !== 0 && r.code !== 127 && this.token && Date.now() - this.lastLogin > 60_000) {
      await this.login()
      this.check()
      r = await this.exec(this.bin, args, { env: this.env(reason), timeout })
    }
    if (r.code !== 0) throw new Error(`Proton Pass: ${failure(opts.secretOutput ? { ...r, stdout: '' } : r, [this.token])}`)
    return r.stdout
  }

  async vaults(reason = 'Faro lista tus bóvedas'): Promise<PassVault[]> {
    return parseVaultList(await this.run(['vault', 'list', '--output', 'json'], reason))
  }

  /** Items of one vault, or of every vault Faro can see (bounded). */
  async items(opts: { vault?: string; query?: string; limit?: number; reason?: string } = {}): Promise<PassItem[]> {
    const reason = opts.reason ?? `Faro busca${opts.query ? ` «${opts.query}»` : ''} en Proton Pass`
    const vaults = (await this.vaults(reason)).filter((v) => !opts.vault || v.name.toLowerCase() === opts.vault.toLowerCase() || v.shareId === opts.vault)
    if (opts.vault && !vaults.length) throw new Error(`Faro no tiene acceso a la bóveda «${opts.vault}»`)
    const needle = fold(opts.query ?? '')
    const out: PassItem[] = []
    for (const v of vaults.slice(0, 20)) {
      const args = v.shareId ? ['item', 'list', '--share-id', v.shareId, '--output', 'json'] : ['item', 'list', '--vault-name', v.name, '--output', 'json']
      for (const item of parseItemList(await this.run(args, reason), v)) {
        if (needle && !fold(`${item.title} ${item.username ?? ''} ${item.urls.join(' ')}`).includes(needle)) continue
        out.push(item)
        if (out.length >= Math.min(opts.limit ?? 50, 200)) return out
      }
    }
    return out
  }
}

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()
