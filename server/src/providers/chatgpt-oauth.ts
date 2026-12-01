import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto'
import type { Db } from '../db.ts'
import type { SecretStore } from '../secrets.ts'
import { bus } from '../bus.ts'
import { log, now, sleep, UserError } from '../util.ts'
import { ProviderError } from './types.ts'
import { say } from '../i18n/index.ts'

/*
 * «Iniciar sesión con ChatGPT»: OpenAI's official Sign in with ChatGPT for local and open-source apps
 * (developers.openai.com/siwc/token-sharing-open-source). The person signs in in their browser; Faro registers
 * itself dynamically (client_id=dynamic_agent_client, agent_name_hint=Faro) and gets its own client id
 * (oaiapp_…) bound to that person and workspace. Inference then goes to api.openai.com/v1/responses with the
 * access token, billed to their ChatGPT plan. Never chatgpt.com/backend-api, never another app's client id.
 *
 * Same shape as openrouter-oauth.ts: PKCE S256, a one-time state, and the callback lands on this server
 * (http://127.0.0.1:<port>/auth/callback, the exact path the program requires). Tokens live in the Keychain
 * (secrets.ts); each save writes a new generation and then flips the pointer in SQLite, so a crash in the
 * middle of storing a rotated refresh token never leaves a half-written session. Refreshes are serialized.
 * Errors never carry token values. A pre-registered client id can replace dynamic registration with
 * FARO_CHATGPT_CLIENT_ID or the `chatgpt.clientId` setting.
 */

export const CHATGPT_AUTH = {
  issuer: 'https://auth.openai.com',
  authorize: 'https://auth.openai.com/api/accounts/authorize',
  token: 'https://auth.openai.com/api/accounts/oauth/token',
  revoke: 'https://auth.openai.com/api/accounts/oauth/revoke',
  jwks: 'https://auth.openai.com/.well-known/jwks.json',
  resource: 'https://api.openai.com/v1',
  scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
  planScope: 'chatgpt.tokens.use.direct',
  dynamicClient: 'dynamic_agent_client',
  appName: 'Faro',
  callbackPath: '/auth/callback',
}

/** Refresh this long before the access token expires (it lasts an hour). */
const REFRESH_EARLY_MS = 5 * 60_000
const FLOW_TTL_MS = 10 * 60_000
const TERMINAL_REFRESH = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'])

export interface ChatGPTSession {
  clientId: string
  hostId: string
  issuer: string
  sub: string
  email?: string
  idToken: string
  accessToken: string
  refreshToken: string
  tokenType: string
  /** ms since epoch */
  expiresAt: number
  earliestRefreshAt?: number
  scope: string
  savedAt: string
}

/** Not secret: which registration belongs to which account, kept after signing out to sign back in. */
interface Account {
  clientId: string
  sub: string
  email?: string
  planUsage: boolean
}

interface Pending {
  verifier: string
  nonce: string
  clientId: string
  dynamic: boolean
  redirectUri: string
  expires: number
}

/** An error the person reads as is (runtime.ts friendlyProviderError passes `friendly` through). */
export function friendly<E extends Error>(e: E, message: string): E & { friendly: string } {
  return Object.assign(e, { friendly: message })
}

class OAuthError extends Error {
  code: string
  status: number
  constructor(code: string, status: number) {
    super(`OAuth ${code} (${status})`)
    this.code = code
    this.status = status
  }
}

const b64url = (b: Buffer) => b.toString('base64url')
export const pkceChallenge = (verifier: string) => b64url(createHash('sha256').update(verifier).digest())

function decodePart(part: string): any {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
}

type Jwk = Record<string, unknown> & { kid?: string; kty?: string }

let jwksCache: { at: number; keys: Jwk[] } | undefined

/** Test hook: forget the cached signing keys. */
export function resetJwksCache() {
  jwksCache = undefined
}

async function signingKey(kid: string | undefined): Promise<Jwk> {
  const find = () => jwksCache?.keys.find((k) => (kid ? k.kid === kid : k.kty === 'RSA'))
  if (!jwksCache || Date.now() - jwksCache.at > 3_600_000 || !find()) {
    const res = await fetch(CHATGPT_AUTH.jwks, { signal: AbortSignal.timeout(15_000) })
    const body: any = await res.json().catch(() => ({}))
    if (!res.ok || !Array.isArray(body.keys)) throw new UserError(say('chatgptOauth.noPudeComprobarLaFirmaDe'), 502)
    jwksCache = { at: Date.now(), keys: body.keys }
  }
  const key = find()
  if (!key) throw new UserError(say('chatgptOauth.openaiFirmoElInicioDeSesion'), 502)
  return key
}

/** Validates an ID token's RS256 signature against OpenAI's JWKS, then issuer, audience, expiry and nonce. */
export async function verifyIdToken(jwt: string, clientId: string, nonce?: string): Promise<{ sub: string; email?: string }> {
  const parts = String(jwt ?? '').split('.')
  if (parts.length !== 3) throw new UserError(say('chatgptOauth.openaiNoDevolvioUnaIdentidad'), 502)
  const [h, p, s] = parts as [string, string, string]
  let header: any
  let claims: any
  try {
    header = decodePart(h)
    claims = decodePart(p)
  } catch {
    throw new UserError(say('chatgptOauth.openaiNoDevolvioUnaIdentidad'), 502)
  }
  if (header.alg !== 'RS256') throw new UserError(say('chatgptOauth.laIdentidadDeOpenaiNoViene'), 502)
  const jwk = await signingKey(header.kid)
  const ok = verify('RSA-SHA256', Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk as any, format: 'jwk' }), Buffer.from(s, 'base64url'))
  if (!ok) throw new UserError(say('chatgptOauth.laFirmaDeLaIdentidadDeOpenai'), 502)
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (claims.iss !== CHATGPT_AUTH.issuer) throw new UserError(say('chatgptOauth.laIdentidadNoLaEmitioOpenai'), 502)
  if (!aud.includes(clientId)) throw new UserError(say('chatgptOauth.laIdentidadDeOpenaiEsPara'), 502)
  if (typeof claims.exp !== 'number' || claims.exp * 1000 < Date.now() - 60_000) throw new UserError(say('chatgptOauth.laIdentidadDeOpenaiYaCaduco'), 502)
  if (nonce !== undefined && claims.nonce !== nonce) throw new UserError(say('chatgptOauth.laRespuestaDeOpenaiNo'), 400)
  if (typeof claims.sub !== 'string' || !claims.sub) throw new UserError(say('chatgptOauth.openaiNoDijoQueCuentaEsNoSe'), 502)
  return { sub: claims.sub, email: typeof claims.email === 'string' ? claims.email : undefined }
}

async function tokenRequest(form: Record<string, string>): Promise<any> {
  let res: Response
  try {
    res = await fetch(CHATGPT_AUTH.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(20_000),
    })
  } catch (e: any) {
    throw new ProviderError(`No hay conexión con OpenAI (${e?.cause?.code ?? e?.name ?? 'red'})`, undefined, true)
  }
  const body: any = await res.json().catch(() => ({}))
  if (!res.ok) {
    const code = typeof body?.error === 'string' ? body.error : typeof body?.error?.code === 'string' ? body.error.code : `http_${res.status}`
    throw new OAuthError(code, res.status)
  }
  if (typeof body.access_token !== 'string') throw new OAuthError('no_access_token', res.status)
  return body
}

export class ChatGPTAuth {
  private db: Db
  private secrets: SecretStore
  private onChange: () => void
  private pending = new Map<string, Pending>()
  private cache: ChatGPTSession | null | undefined
  private refreshing: Promise<ChatGPTSession> | undefined
  /**
   * Counts the sessions this object has closed or replaced (sign-out, another account, a dead token). A refresh
   * that began under an older one neither writes its tokens down nor erases the session that came after it.
   */
  private epoch = 0
  /** A refreshed session that is only in memory: its refresh token is the only live one. */
  private unsaved = false

  constructor(db: Db, secrets: SecretStore, onChange: () => void = () => undefined) {
    this.db = db
    this.secrets = secrets
    this.onChange = onChange
  }

  /** A stable opaque id for this Mac (ext_agent_host_id), created once before the first sign-in. */
  hostId(): string {
    let host = this.db.setting<string>('chatgpt.hostId', '')
    if (!host) {
      host = `urn:uuid:${randomUUID()}`
      this.db.setSetting('chatgpt.hostId', host)
    }
    return host
  }

  /** A client id registered with OpenAI ahead of time, if the person or a build set one. */
  configuredClientId(): string {
    return (process.env.FARO_CHATGPT_CLIENT_ID ?? '').trim() || this.db.setting<string>('chatgpt.clientId', '').trim()
  }

  private account(): Account | undefined {
    const a = this.db.setting<Account | null>('chatgpt.account', null)
    return a && typeof a.clientId === 'string' && typeof a.sub === 'string' ? a : undefined
  }

  allowBackground(): boolean {
    return this.db.setting<boolean>('chatgpt.allowBackground', false) === true
  }

  setAllowBackground(on: boolean) {
    this.db.setSetting('chatgpt.allowBackground', !!on)
  }

  // ── Session storage: Keychain, one generation at a time ──

  private secretName(gen: number) {
    return `provider:chatgpt:g${gen}`
  }

  async session(): Promise<ChatGPTSession | null> {
    if (this.cache !== undefined) return this.cache
    const gen = this.db.setting<number>('chatgpt.generation', 0)
    let s: ChatGPTSession | null = null
    if (gen > 0) {
      try {
        const raw = await this.secrets.get(this.secretName(gen))
        s = raw ? (JSON.parse(raw) as ChatGPTSession) : null
      } catch {
        s = null
      }
    }
    this.cache = s
    return s
  }

  private async save(session: ChatGPTSession) {
    const old = this.db.setting<number>('chatgpt.generation', 0)
    const gen = old + 1
    await this.secrets.set(this.secretName(gen), JSON.stringify(session))
    this.db.setSetting('chatgpt.generation', gen)
    this.cache = session
    // The old generation is never read again (the counter moved past it): no tombstone for it.
    if (old > 0) await this.secrets.delete(this.secretName(old), { superseded: true }).catch(() => undefined)
  }

  private async clear() {
    const gen = this.db.setting<number>('chatgpt.generation', 0)
    this.db.setSetting('chatgpt.generation', 0)
    this.cache = null
    this.unsaved = false
    this.epoch++
    if (gen > 0) await this.secrets.delete(this.secretName(gen)).catch(() => undefined)
  }

  private markProvider(configured: boolean, enabled = configured) {
    this.db.run(
      `INSERT INTO providers (id, enabled, base_url, has_key, extra, updated_at) VALUES ('chatgpt', ?, NULL, ?, '{}', ?)
       ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, has_key = excluded.has_key, base_url = NULL, updated_at = excluded.updated_at`,
      enabled ? 1 : 0,
      configured ? 1 : 0,
      now(),
    )
    this.onChange()
    bus.publish({ type: 'providers.updated' })
  }

  // ── The flow ──

  /**
   * The URL to open in the browser. `fresh` registers again (another ChatGPT account); otherwise the saved
   * registration is reused, as the program asks, with the retained identity as a hint.
   */
  async start(port: number, opts: { fresh?: boolean } = {}): Promise<{ url: string }> {
    for (const [k, v] of this.pending) if (v.expires < Date.now()) this.pending.delete(k)
    const account = opts.fresh ? undefined : this.account()
    const configured = this.configuredClientId()
    const clientId = configured || account?.clientId || CHATGPT_AUTH.dynamicClient
    const dynamic = clientId === CHATGPT_AUTH.dynamicClient
    const state = b64url(randomBytes(24))
    const nonce = b64url(randomBytes(24))
    const verifier = b64url(randomBytes(48))
    const redirectUri = `http://127.0.0.1:${port}${CHATGPT_AUTH.callbackPath}`
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: CHATGPT_AUTH.scope,
      resource: CHATGPT_AUTH.resource,
      state,
      nonce,
      code_challenge: pkceChallenge(verifier),
      code_challenge_method: 'S256',
      ext_agent_host_id: this.hostId(),
    })
    if (dynamic) params.set('agent_name_hint', CHATGPT_AUTH.appName)
    else {
      const s = await this.session()
      if (s?.idToken && s.clientId === clientId) params.set('id_token_hint', s.idToken)
      if (account?.email) params.set('login_hint', account.email)
      // Signed in without plan usage: ask for consent again (only then; never on every sign-in).
      if (s && account && !account.planUsage) params.set('prompt', 'consent')
    }
    this.pending.set(state, { verifier, nonce, clientId, dynamic, redirectUri, expires: Date.now() + FLOW_TTL_MS })
    return { url: `${CHATGPT_AUTH.authorize}?${params}` }
  }

  /** The browser came back to /auth/callback (or the person pasted that address). */
  async finish(query: URLSearchParams): Promise<{ email?: string; planUsage: boolean }> {
    const state = query.get('state') ?? ''
    const p = this.pending.get(state)
    this.pending.delete(state)
    if (!p || p.expires < Date.now()) throw new UserError(say('chatgptOauth.esteInicioDeSesionCaducoONo'), 400)
    const error = query.get('error')
    if (error === 'access_denied') throw new UserError(say('chatgptOauth.cancelasteElInicioDeSesionNo'), 400)
    if (error) throw new UserError(say('chatgptOauth.chatgptNoCompletoElInicioDe', { slice: error.slice(0, 80) }), 400)
    const code = query.get('code')
    if (!code) throw new UserError(say('chatgptOauth.chatgptNoDevolvioElCodigoDe'), 400)
    const returned = (query.get('client_id') ?? '').trim()
    let clientId = p.clientId
    if (p.dynamic) {
      if (!returned || returned === CHATGPT_AUTH.dynamicClient) throw new UserError(say('chatgptOauth.chatgptNoCompletoElRegistro'), 502)
      clientId = returned
    } else if (returned && returned !== p.clientId) throw new UserError(say('chatgptOauth.chatgptDevolvioUnRegistro'), 400)

    let tokens: any
    try {
      tokens = await tokenRequest({ grant_type: 'authorization_code', client_id: clientId, code, code_verifier: p.verifier, redirect_uri: p.redirectUri, resource: CHATGPT_AUTH.resource })
    } catch (e) {
      if (e instanceof OAuthError && e.code === 'invalid_grant') throw new UserError(say('chatgptOauth.elCodigoDeInicioDeSesionYaNo'), 400)
      if (e instanceof OAuthError) throw new UserError(say('chatgptOauth.openaiNoAceptoElInicioDe', { code: e.code }), 502)
      throw e
    }
    const who = await verifyIdToken(tokens.id_token, clientId, p.nonce)
    const before = this.account()
    if (!p.dynamic && before && before.clientId === clientId && before.sub !== who.sub) {
      throw new UserError(say('chatgptOauth.entrasteConOtraCuentaDe'), 409)
    }
    if (typeof tokens.refresh_token !== 'string') throw new UserError(say('chatgptOauth.openaiNoDioPermisoPara'), 502)
    const scope = String(tokens.scope ?? '')
    const planUsage = scope.split(/\s+/).includes(CHATGPT_AUTH.planScope)
    // A refresh of the session this one replaces may still be in flight: its answer must not overwrite this login.
    this.epoch++
    await this.save({
      clientId,
      hostId: this.hostId(),
      issuer: CHATGPT_AUTH.issuer,
      sub: who.sub,
      email: who.email,
      idToken: tokens.id_token,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      tokenType: String(tokens.token_type ?? 'Bearer'),
      expiresAt: Date.now() + (Number.isFinite(Number(tokens.expires_in)) && Number(tokens.expires_in) > 0 ? Number(tokens.expires_in) : 3600) * 1000,
      earliestRefreshAt: Number.isFinite(Number(tokens.earliest_refresh_at)) ? Number(tokens.earliest_refresh_at) * 1000 : undefined,
      scope,
      savedAt: now(),
    })
    this.db.setSetting('chatgpt.account', { clientId, sub: who.sub, email: who.email, planUsage } satisfies Account)
    this.markProvider(planUsage, true)
    return { email: who.email, planUsage }
  }

  // ── Using the session ──

  /** A valid access token, refreshed shortly before it expires. Never logged. */
  async accessToken(): Promise<string> {
    const s = await this.session()
    if (!s) throw friendly(new UserError(say('chatgptOauth.iniciaSesionConChatgptEn'), 412), 'Inicia sesión con ChatGPT en Ajustes › Modelo de IA para usar tu plan.')
    if (!this.account()?.planUsage) {
      const msg = 'Iniciaste sesión con ChatGPT, pero no activaste el uso de tu plan en Faro. Vuelve a iniciar sesión y acéptalo, o elige otro modelo.'
      throw friendly(new UserError(msg, 412), msg)
    }
    if (this.unsaved) await this.persist(s)
    if (!this.needsRefresh(s)) return s.accessToken
    return (await this.refresh()).accessToken
  }

  private needsRefresh(s: ChatGPTSession): boolean {
    if (s.expiresAt - REFRESH_EARLY_MS > Date.now()) return false
    // OpenAI may ask to wait before refreshing; an access token that still works is used until then.
    if (s.earliestRefreshAt && s.earliestRefreshAt > Date.now() && s.expiresAt - 30_000 > Date.now()) return false
    return true
  }

  /** One refresh at a time: the refresh token rotates, and two racing refreshes would revoke each other. */
  refresh(): Promise<ChatGPTSession> {
    this.refreshing ??= this.refreshNow().finally(() => (this.refreshing = undefined))
    return this.refreshing
  }

  private async refreshNow(): Promise<ChatGPTSession> {
    const epoch = this.epoch
    const s = await this.session()
    if (!s) throw friendly(new UserError(say('chatgptOauth.iniciaSesionConChatgptEn2'), 412), 'Inicia sesión con ChatGPT en Ajustes › Modelo de IA.')
    let tokens: any
    try {
      // The client id saved with this token set, never dynamic_agent_client; no scope, to keep the grant.
      tokens = await tokenRequest({ grant_type: 'refresh_token', client_id: s.clientId, refresh_token: s.refreshToken, resource: CHATGPT_AUTH.resource })
    } catch (e) {
      if (e instanceof OAuthError && TERMINAL_REFRESH.has(e.code)) {
        // Unless she signed out or in again meanwhile: then this failure is about a session that no longer exists.
        if (epoch === this.epoch) {
          await this.clear()
          this.markProvider(false, false)
        }
        const msg = 'Tu sesión de ChatGPT ya no es válida. Vuelve a iniciar sesión en Ajustes › Modelo de IA.'
        throw friendly(new ProviderError(msg, 401), msg)
      }
      if (e instanceof OAuthError && e.code === 'invalid_client') {
        const msg = 'OpenAI ya no reconoce el registro de Faro. Cierra la sesión de ChatGPT y vuelve a iniciarla.'
        throw friendly(new ProviderError(msg, 401), msg)
      }
      // A network or server failure is temporary: the tokens stay.
      const msg = 'No pude renovar tu sesión de ChatGPT ahora mismo. Inténtalo de nuevo en un momento.'
      throw friendly(new ProviderError(e instanceof Error ? e.message : msg, e instanceof OAuthError ? e.status : undefined, true), msg)
    }
    // OpenAI rotated the refresh token just now: the old one is dead. The new session is kept in memory and written
    // down before anything else is awaited (the id token's keys, the secrets IPC): whatever fails after this, the
    // next refresh must not start from the old token.
    const scope = typeof tokens.scope === 'string' ? tokens.scope : s.scope
    const next: ChatGPTSession = {
      ...s,
      idToken: typeof tokens.id_token === 'string' ? tokens.id_token : s.idToken,
      accessToken: tokens.access_token,
      refreshToken: typeof tokens.refresh_token === 'string' ? tokens.refresh_token : s.refreshToken,
      tokenType: String(tokens.token_type ?? s.tokenType),
      expiresAt: Date.now() + (Number.isFinite(Number(tokens.expires_in)) && Number(tokens.expires_in) > 0 ? Number(tokens.expires_in) : 3600) * 1000,
      earliestRefreshAt: Number.isFinite(Number(tokens.earliest_refresh_at)) ? Number(tokens.earliest_refresh_at) * 1000 : undefined,
      scope,
      savedAt: now(),
    }
    // An answer for a session that was closed or replaced while it travelled is not kept: it would bring it back.
    if (epoch !== this.epoch) {
      const now = await this.session()
      if (!now) throw friendly(new UserError(say('chatgptOauth.iniciaSesionConChatgptEn2'), 412), 'Inicia sesión con ChatGPT en Ajustes › Modelo de IA.')
      return now
    }
    this.cache = next
    await this.persist(next)
    // The id token only tells who and which email. It is checked afterwards; a failure to check it (OpenAI's keys not
    // reachable now) keeps the session, which the token endpoint itself just issued.
    if (typeof tokens.id_token === 'string') {
      let who: { sub: string; email?: string } | undefined
      try {
        who = await verifyIdToken(tokens.id_token, s.clientId)
      } catch (e: any) {
        log.warn('chatgpt: id token not checked on refresh:', e?.message ?? e)
      }
      if (epoch !== this.epoch) return (await this.session()) ?? next
      if (who && who.sub !== s.sub) {
        await this.clear()
        this.markProvider(false, false)
        const msg = 'OpenAI devolvió otra cuenta al renovar la sesión. Vuelve a iniciar sesión.'
        throw friendly(new ProviderError(msg, 401), msg)
      }
      if (who?.email && who.email !== next.email) {
        next.email = who.email
        await this.persist(next)
      }
    }
    const planUsage = scope.split(/\s+/).includes(CHATGPT_AUTH.planScope)
    const account = this.account()
    if (account && account.planUsage !== planUsage) {
      this.db.setSetting('chatgpt.account', { ...account, planUsage })
      this.markProvider(planUsage, true)
    }
    return next
  }

  /** Writes the session down; when that fails (the Mac app quit, a full disk) it is kept in memory and written at the next use. */
  private async persist(session: ChatGPTSession) {
    try {
      await this.save(session)
      this.unsaved = false
    } catch (e: any) {
      this.unsaved = true
      log.warn('chatgpt: the refreshed session could not be saved yet:', e?.message ?? e)
    }
  }

  /** Revokes the refresh token, then forgets the tokens. The registration and host id stay for next time. */
  async signOut(): Promise<{ revoked: boolean }> {
    // A refresh in flight rotates the refresh token: it is let land first, so the token revoked is the live one.
    await this.refreshing?.catch(() => undefined)
    const s = await this.session()
    let revoked = !s
    if (s?.refreshToken) {
      for (let attempt = 0; attempt < 3 && !revoked; attempt++) {
        try {
          const res = await fetch(CHATGPT_AUTH.revoke, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ token: s.refreshToken, token_type_hint: 'refresh_token', client_id: s.clientId }).toString(),
            signal: AbortSignal.timeout(15_000),
          })
          if (res.ok) revoked = true
          else if (res.status < 500) break
        } catch {}
        if (!revoked && attempt < 2) await sleep(500 * 2 ** attempt)
      }
      if (!revoked) log.warn('chatgpt: sign-out could not confirm revocation')
    }
    await this.clear()
    this.markProvider(false, false)
    return { revoked }
  }

  async status() {
    const s = await this.session()
    const account = this.account()
    const configured = this.configuredClientId()
    return {
      signedIn: !!s,
      email: s?.email ?? account?.email ?? null,
      planUsage: !!s && !!account?.planUsage,
      /** 'dynamic': Faro registers itself on first sign-in; 'configured': a client id set ahead of time. */
      registration: configured ? 'configured' : 'dynamic',
      registered: !!(configured || account?.clientId),
      previousAccount: !s && account?.email ? account.email : null,
      allowBackground: this.allowBackground(),
      expiresAt: s ? new Date(s.expiresAt).toISOString() : null,
    }
  }
}
