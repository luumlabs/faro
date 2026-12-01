import { createHash, randomBytes } from 'node:crypto'
import type { Db } from '../db.ts'
import type { SecretStore } from '../secrets.ts'
import { now, UserError } from '../util.ts'
import { ProviderError } from './types.ts'
import { friendly } from './chatgpt-oauth.ts'
import { say } from '../i18n/index.ts'

/*
 * «Entrar con Google» for Gemini, the official way (ai.google.dev/gemini-api/docs/oauth): the person signs in to
 * her Google account and gives Faro access to the Generative Language API of HER OWN Google Cloud project, through
 * an OAuth client of type «Desktop app» that she created there. Calls are billed to that project (its free tier or
 * its billing), exactly as with a key, but nothing long-lived is copied around and access is revoked from her
 * Google account.
 *
 * What this is NOT: signing in with the Gemini CLI's or Antigravity's client to use a Google AI Pro/Ultra plan
 * from Faro. Google's terms forbid reaching those services from third-party software and say the account may be
 * suspended for it (geminicli.com/docs/resources/tos-privacy, Apr 2026). Faro never uses another app's client id.
 *
 * Same shape as openrouter-oauth.ts and chatgpt-oauth.ts: PKCE S256, a one-time state, the callback lands on this
 * server on the loopback address. The client secret and the refresh token live in the Keychain (secrets.ts); the
 * access token (one hour) only in memory. Errors never carry token values.
 */

export const GOOGLE_AUTH = {
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
  // The API itself, plus who she is (shown in Ajustes so she knows which account is in).
  scope: 'https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/generative-language.retriever openid email',
  callbackPath: '/api/providers/google/callback',
}

const SECRET = 'provider:google:oauth'
const FLOW_TTL_MS = 10 * 60_000
const REFRESH_EARLY_MS = 5 * 60_000

/** A «Desktop app» client id: `<project number>-<random>.apps.googleusercontent.com`. */
const CLIENT_ID = /^(\d{6,20})-[a-z0-9]{8,64}\.apps\.googleusercontent\.com$/

/** The Cloud project a client belongs to (its number): the one the calls are billed to. */
export function projectOf(clientId: string): string | undefined {
  return CLIENT_ID.exec(clientId.trim())?.[1]
}

interface Stored {
  clientId: string
  clientSecret: string
  refreshToken: string
  email?: string
  savedAt: string
}

interface Pending {
  verifier: string
  clientId: string
  clientSecret: string
  redirectUri: string
  expires: number
}

const b64 = (b: Buffer) => b.toString('base64url')

/** The email inside an id_token that came straight from Google's token endpoint (display only). */
function emailOf(idToken: unknown): string | undefined {
  try {
    const claims = JSON.parse(Buffer.from(String(idToken).split('.')[1] ?? '', 'base64url').toString('utf8'))
    return typeof claims.email === 'string' && claims.email.length <= 254 ? claims.email : undefined
  } catch {
    return undefined
  }
}

export class GoogleAuth {
  private db: Db
  private secrets: SecretStore
  private onChange: () => void
  private pending = new Map<string, Pending>()
  private access: { token: string; expiresAt: number } | undefined
  private refreshing: Promise<string> | undefined
  /** Which session this is: a new sign-in or a sign-out starts another, and a refresh begun for an older one neither
   * overwrites the new session's token nor, by failing, erases it. */
  private epoch = 0

  constructor(db: Db, secrets: SecretStore, onChange: () => void = () => undefined) {
    this.db = db
    this.secrets = secrets
    this.onChange = onChange
  }

  private async stored(): Promise<Stored | undefined> {
    const raw = await this.secrets.get(SECRET)
    if (!raw) return undefined
    try {
      const s = JSON.parse(raw)
      return typeof s?.clientId === 'string' && typeof s?.clientSecret === 'string' && typeof s?.refreshToken === 'string' ? s : undefined
    } catch {
      return undefined
    }
  }

  /** Not secret: whether she is signed in, with which account and project. */
  session(): { signedIn: boolean; email?: string; project?: string } {
    const s = this.db.setting<{ email?: string; project?: string } | null>('google.account', null)
    return s ? { signedIn: true, ...(s.email ? { email: s.email } : {}), ...(s.project ? { project: s.project } : {}) } : { signedIn: false }
  }

  /** Opens the sign-in: the client she created (or the one she used last), a one-time state and a PKCE pair. */
  async start(port: number, input: { clientId?: unknown; clientSecret?: unknown } = {}): Promise<{ url: string }> {
    for (const [k, v] of this.pending) if (v.expires < Date.now()) this.pending.delete(k)
    const before = await this.stored()
    const clientId = (typeof input.clientId === 'string' && input.clientId.trim()) || (process.env.FARO_GOOGLE_CLIENT_ID ?? '').trim() || before?.clientId || ''
    const clientSecret = (typeof input.clientSecret === 'string' && input.clientSecret.trim()) || (process.env.FARO_GOOGLE_CLIENT_SECRET ?? '').trim() || (before?.clientId === clientId ? before.clientSecret : '') || ''
    if (!projectOf(clientId)) throw new UserError(say('googleOauth.clienteNoValido'), 400)
    if (!clientSecret || clientSecret.length > 200 || /\s/.test(clientSecret)) throw new UserError(say('googleOauth.faltaElSecreto'), 400)
    const state = b64(randomBytes(18))
    const verifier = b64(randomBytes(48))
    const redirectUri = `http://127.0.0.1:${port}${GOOGLE_AUTH.callbackPath}`
    this.pending.set(state, { verifier, clientId, clientSecret, redirectUri, expires: Date.now() + FLOW_TTL_MS })
    const q = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: GOOGLE_AUTH.scope,
      code_challenge: b64(createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
      state,
      // A refresh token, every time she signs in (Google only returns one with consent).
      access_type: 'offline',
      prompt: 'consent',
    })
    return { url: `${GOOGLE_AUTH.authorize}?${q}` }
  }

  private async tokenRequest(form: Record<string, string>): Promise<any> {
    let res: Response
    try {
      res = await fetch(GOOGLE_AUTH.token, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(20_000) })
    } catch {
      throw new ProviderError(say('googleOauth.googleNoResponde'), undefined, true)
    }
    const body: any = await res.json().catch(() => ({}))
    if (!res.ok) {
      // Google's own words about the request (invalid_client, invalid_grant…), never the values that were sent.
      const code = typeof body?.error === 'string' ? body.error.slice(0, 60) : `HTTP ${res.status}`
      throw Object.assign(new ProviderError(say('googleOauth.googleRechazo', { code }), res.status), { oauthError: code })
    }
    return body
  }

  /** The callback: the code becomes a session, checked against the API before it is kept. */
  async finish(query: URLSearchParams, check: (accessToken: string, project: string) => Promise<void>): Promise<{ email?: string }> {
    const state = query.get('state') ?? ''
    const p = this.pending.get(state)
    this.pending.delete(state)
    if (!p || p.expires < Date.now()) throw new UserError(say('googleOauth.esteInicioCaduco'), 400)
    if (query.get('error')) throw new UserError(say('googleOauth.noDisteAcceso'), 400)
    const code = query.get('code') ?? ''
    if (!code) throw new UserError(say('googleOauth.googleNoDevolvioElCodigo'), 400)
    const body = await this.tokenRequest({ grant_type: 'authorization_code', code, client_id: p.clientId, client_secret: p.clientSecret, redirect_uri: p.redirectUri, code_verifier: p.verifier })
    if (typeof body.access_token !== 'string' || typeof body.refresh_token !== 'string') throw new UserError(say('googleOauth.sinPermisoDuradero'), 502)
    const project = projectOf(p.clientId)!
    // Signed in is not enough: the project must have the API on, or every answer would fail later.
    await check(body.access_token, project)
    const email = emailOf(body.id_token)
    const stored: Stored = { clientId: p.clientId, clientSecret: p.clientSecret, refreshToken: body.refresh_token, ...(email ? { email } : {}), savedAt: now() }
    this.epoch++
    this.refreshing = undefined
    await this.secrets.set(SECRET, JSON.stringify(stored))
    this.db.setSetting('google.account', { ...(email ? { email } : {}), project })
    this.access = { token: body.access_token, expiresAt: Date.now() + Math.max(60, Number(body.expires_in) || 3600) * 1000 }
    this.onChange()
    return email ? { email } : {}
  }

  /** The token for a call (refreshed when due, one refresh at a time), or undefined when she is not signed in. */
  async credentials(): Promise<{ accessToken: string; project: string } | undefined> {
    const s = await this.stored()
    if (!s) return undefined
    const project = projectOf(s.clientId)
    if (!project) return undefined
    if (this.access && this.access.expiresAt - Date.now() > REFRESH_EARLY_MS) return { accessToken: this.access.token, project }
    const mine = (this.refreshing ??= this.refresh(s, this.epoch))
    void mine.finally(() => { if (this.refreshing === mine) this.refreshing = undefined }).catch(() => undefined)
    return { accessToken: await mine, project }
  }

  private async refresh(s: Stored, epoch: number): Promise<string> {
    let body: any
    try {
      body = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: s.refreshToken, client_id: s.clientId, client_secret: s.clientSecret })
    } catch (e: any) {
      // The session is over on Google's side (revoked, expired, the client deleted): forget it and say so — unless
      // she signed in again meanwhile, in which case this failure is about a session that no longer exists.
      if (e?.oauthError === 'invalid_grant' || e?.oauthError === 'invalid_client' || e?.oauthError === 'unauthorized_client') {
        if (epoch === this.epoch) await this.forget()
        const msg = say('googleOauth.sesionTerminada')
        throw friendly(new UserError(msg, 412), msg)
      }
      throw e
    }
    if (typeof body.access_token !== 'string') throw new ProviderError(say('googleOauth.googleNoResponde'), undefined, true)
    // An answer for a session that was replaced or closed while it travelled is not kept.
    if (epoch !== this.epoch) {
      const now = await this.credentials()
      if (!now) throw new UserError(say('googleOauth.sesionTerminada'), 412)
      return now.accessToken
    }
    this.access = { token: body.access_token, expiresAt: Date.now() + Math.max(60, Number(body.expires_in) || 3600) * 1000 }
    return this.access.token
  }

  private async forget() {
    this.epoch++
    this.refreshing = undefined
    this.access = undefined
    await this.secrets.delete(SECRET)
    this.db.setSetting('google.account', null)
    this.onChange()
  }

  /** «Desconectar»: Google is told to revoke the access (best effort), and Faro forgets it either way. */
  async signOut(): Promise<void> {
    const s = await this.stored()
    // The token goes in the body, never in the address (addresses end up in logs).
    if (s) await fetch(GOOGLE_AUTH.revoke, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: s.refreshToken }).toString(), signal: AbortSignal.timeout(10_000) }).catch(() => undefined)
    await this.forget()
  }
}
