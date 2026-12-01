import type { Db } from '../db.ts'
import type { SecretStore } from '../secrets.ts'
import { bus } from '../bus.ts'
import { log, now, parseJson, UserError } from '../util.ts'
import { PROVIDERS, providerById } from './catalog.ts'
import { ChatGPTAuth, friendly } from './chatgpt-oauth.ts'
import { GoogleAuth } from './google-oauth.ts'
import { PREFERRED_GEMINI } from './gemini.ts'
import { clearCommandCodeCache } from './commandcode.ts'
import { maxCost, type Price } from './prices.ts'
import { readingSpelledCalls } from './spelled-calls.ts'
import { Budget } from '../services/budget.ts'
import { embedPause, type EmbedPause } from './embed-pause.ts'
import { noteProviderCall } from '../services/health.ts'
import { clearModelUsageCache, noteProviderSuccess, noteProviderUsageError } from '../services/model-usage-state.ts'
import type { ChatRequest, ModelInfo, Provider, ProviderConfig, StreamEvent } from './types.ts'
import { say } from '../i18n/index.ts'
import { supportedEfforts, resolveEffort } from '../../../shared/model-policy.ts'

export interface ProviderStatus {
  id: string
  label: string
  description: string
  cacheStrategy: string
  auth: 'api-key' | 'oauth' | 'none'
  keyUrl?: string
  experimental: boolean
  enabled: boolean
  configured: boolean
  baseUrl: string
  defaultBaseUrl: string
}

/** This Mac itself: the only place a model server may be reached without TLS. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/** Provider configuration lives in SQLite; API keys live only in the Keychain. */
export class ProviderService {
  private modelCache = new Map<string, { at: number; models: ModelInfo[] }>()
  /**
   * Each provider's setup as it stands, counted: a new key, address, on/off or sign-in moves it on. A model list asked
   * before a change and answered after it is not kept (the old account's list would be served for an hour), and what
   * was chosen from a provider's setup (the memory's embedder, app.ts) is chosen again.
   */
  private setups = new Map<string, number>()

  private db: Db
  private secrets: SecretStore
  /** Every model call is reserved and settled here (services/budget.ts). */
  readonly budget: Budget
  /** «Iniciar sesión con ChatGPT» (chatgpt-oauth.ts). */
  readonly chatgpt: ChatGPTAuth
  /** «Entrar con Google» for Gemini, in her own Cloud project (google-oauth.ts). A key and a sign-in are two ways into the same provider. */
  readonly google: GoogleAuth
  /** The providers that refused embeddings (no credit, a refused key) and are left alone for a while (embed-pause.ts). */
  readonly embedPause: EmbedPause

  constructor(db: Db, secrets: SecretStore) {
    this.db = db
    this.secrets = secrets
    this.budget = new Budget(db)
    this.embedPause = embedPause(db)
    this.chatgpt = new ChatGPTAuth(db, secrets, () => this.changed('chatgpt'))
    let googleSync = Promise.resolve()
    this.google = new GoogleAuth(db, secrets, () => {
      // Signed in counts as connected; signed out with no key left, as not. Serialized to avoid async races.
      googleSync = googleSync
        .then(async () => {
          if (!this.db.raw.isOpen) return
          const signedIn = this.google.session().signedIn
          const key = await this.secrets.get('provider:google')
          if (!this.db.raw.isOpen) return
          const row = this.row('google')
          this.db.run(
            `INSERT INTO providers (id, enabled, base_url, has_key, extra, updated_at) VALUES ('google', ?, NULL, ?, '{}', ?)
             ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, has_key = excluded.has_key, updated_at = excluded.updated_at`,
            signedIn ? 1 : row ? row.enabled : 0,
            signedIn || key ? 1 : 0,
            now(),
          )
          this.changed('google')
          clearModelUsageCache('google')
          this.embedPause.clear('google')
          bus.publish({ type: 'providers.updated' })
        })
        .catch((e: any) => log.warn('google auth state sync failed:', e?.message ?? e))
    })
  }

  private row(id: string) {
    return this.db.get<{ enabled: number; base_url: string | null; has_key: number; extra: string }>('SELECT * FROM providers WHERE id = ?', id)
  }

  list(): ProviderStatus[] {
    return PROVIDERS.map((p) => this.status(p))
  }

  status(p: Provider): ProviderStatus {
    const row = this.row(p.id)
    return {
      id: p.id,
      label: p.label,
      description: p.description,
      cacheStrategy: p.cacheStrategy,
      auth: p.auth,
      keyUrl: p.keyUrl,
      experimental: !!p.experimental,
      enabled: row ? !!row.enabled : false,
      // An OAuth provider is configured while signed in with plan usage on (chatgpt-oauth.ts keeps has_key).
      configured: p.auth === 'none' ? !!row : !!row?.has_key,
      baseUrl: row?.base_url || p.defaultBaseUrl,
      defaultBaseUrl: p.defaultBaseUrl,
    }
  }

  async configure(id: string, input: { apiKey?: string | null; baseUrl?: string | null; enabled?: boolean }) {
    const p = providerById(id)
    if (!p) throw new UserError(say('service.proveedorDesconocidoId', { id }), 404)
    if (p.auth === 'oauth') {
      // Signing in is the only way in; «Desconectar» signs out (and revokes), «En pausa» keeps the session.
      if (input.apiKey) throw new UserError(say('service.labelSeConectaIniciando', { label: p.label }))
      if (input.apiKey === null) await this.chatgpt.signOut()
      else if (input.enabled !== undefined) this.db.run('UPDATE providers SET enabled = ?, updated_at = ? WHERE id = ?', input.enabled ? 1 : 0, now(), id)
      this.changed(id)
      clearModelUsageCache(id)
      this.embedPause.clear(id)
      bus.publish({ type: 'providers.updated' })
      return this.status(p)
    }
    const row = this.row(id)
    if (input.baseUrl) {
      let next: URL
      try {
        next = new URL(input.baseUrl)
      } catch {
        throw new UserError(say('service.laUrlDelServidorNoEsValida'))
      }
      if (!['http:', 'https:'].includes(next.protocol)) throw new UserError(say('service.laUrlDelServidorDebeEmpezar'))
      // A key travels encrypted: plain http only to this Mac itself (a local model server).
      if (next.protocol === 'http:' && p.auth === 'api-key' && !LOOPBACK.has(next.hostname)) throw new UserError(say('service.laUrlDelServidorDebeEmpezar'))
      // Gemini's key and Google sign-in only ever go to Google: its address is not hers to change.
      if (id === 'google' && next.origin !== new URL(p.defaultBaseUrl).origin) throw new UserError(say('service.cambiasteElServidorDeLabel', { label: p.label, host: next.host }))
      // A saved key is only ever sent to the server it was entered for: the same origin (scheme, host and port), not
      // just the same host — «http://» to the same name would send it in the clear.
      const before = new URL(row?.base_url || p.defaultBaseUrl).origin
      if (p.auth === 'api-key' && row?.has_key && !input.apiKey && next.origin !== before) {
        throw new UserError(say('service.cambiasteElServidorDeLabel', { label: p.label, host: next.host }))
      }
    }
    // «Desconectar» leaves nothing behind, the address included: an address set while there was no key (by anyone
    // who could reach this route) must not be waiting for the key she pastes next.
    if (input.apiKey === null && input.baseUrl === undefined) input = { ...input, baseUrl: null }
    if (input.apiKey) await this.secrets.set(`provider:${id}`, input.apiKey.trim())
    if (input.apiKey === null) await this.secrets.delete(`provider:${id}`)
    // «Desconectar» Gemini leaves nothing behind: the key and the Google sign-in both go. Pasting a key means that
    // is how she wants in from now on: the sign-in is closed, so the two never disagree about which one is used.
    if (id === 'google' && (input.apiKey === null || input.apiKey) && this.google.session().signedIn) await this.google.signOut()
    const hasKey = input.apiKey ? 1 : input.apiKey === null ? 0 : (row?.has_key ?? 0)
    this.db.run(
      `INSERT INTO providers (id, enabled, base_url, has_key, extra, updated_at) VALUES (?, ?, ?, ?, '{}', ?)
       ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, base_url = excluded.base_url, has_key = excluded.has_key, updated_at = excluded.updated_at`,
      id,
      input.enabled === undefined ? (row ? row.enabled : 1) : input.enabled ? 1 : 0,
      input.baseUrl === undefined ? (row?.base_url ?? null) : input.baseUrl || null,
      hasKey,
      now(),
    )
    this.changed(id)
    clearModelUsageCache(id)
    if (id === 'commandcode') clearCommandCodeCache()
    // A new key, address or on/off for a provider that refused embeddings is a reason to ask it again now: once it is
    // saved, not before (a request out with the old key may still be refused, and that must not outlive the change).
    this.embedPause.clear(id)
    bus.publish({ type: 'providers.updated' })
    return this.status(p)
  }

  /**
   * Asks a provider for its models with a key: the check every way of connecting one shares. Model discovery does
   * not bill inference. `rejected`: the provider said no to the key; `failed`: it answered something else that is not
   * its list; `unreachable`: no answer at all.
   */
  async probe(id: string, key: string | undefined, base: string): Promise<'ok' | 'rejected' | 'failed' | 'empty' | 'unreachable'> {
    let probe: any
    try {
      const response = await fetch(`${base}${id === 'anthropic' ? '/v1' : ''}/models`, { headers: id === 'anthropic' ? { 'x-api-key': key ?? '', 'anthropic-version': '2023-06-01' } : id === 'google' ? { 'x-goog-api-key': key ?? '' } : key ? { authorization: `Bearer ${key}` } : {}, redirect: 'error', signal: AbortSignal.timeout(20_000) })
      if (!response.ok) return response.status === 401 || response.status === 403 || (id === 'google' && response.status === 400) ? 'rejected' : 'failed'
      probe = await response.json()
    } catch {
      return 'unreachable'
    }
    const models = probe.data ?? probe.models ?? []
    if (!Array.isArray(models) || !models.some((m) => typeof m?.id === 'string' || (id === 'google' && typeof m?.name === 'string'))) return 'empty'
    // Command Code's GET /provider/v1/models is public (returns 200 even with an invalid key).
    // Verify the key with a zero-token schema check on POST /chat/completions: auth runs first (401/403 on bad key),
    // while a valid key fails request-body validation (400/422) without calling upstream or billing any tokens.
    if (id === 'commandcode') {
      try {
        const authCheck = await fetch(`${base}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
          body: '{}',
          redirect: 'error',
          signal: AbortSignal.timeout(20_000),
        })
        if (authCheck.status === 401 || authCheck.status === 403) return 'rejected'
        if (authCheck.status !== 400 && authCheck.status !== 422 && !authCheck.ok) return 'failed'
      } catch {
        return 'unreachable'
      }
    }
    return 'ok'
  }

  /** Verify new credentials before replacing a working configuration. */
  async connect(id: string, input: { apiKey?: string; baseUrl?: string | null }) {
    const p = providerById(id)
    if (!p || p.auth === 'oauth') throw new UserError(say('service.esteProveedorSeConecta'), 400)
    let target: URL
    try { target = new URL(input.baseUrl || p.defaultBaseUrl) } catch { throw new UserError(say('service.direccionDeProveedorNoValida'), 400) }
    if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password || target.hash || target.search || (target.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname))) throw new UserError(say('service.usaUnaDireccionHttpsSin'), 400)
    const before = this.status(p)
    if (before.configured && !input.apiKey && new URL(before.baseUrl).origin !== target.origin) throw new UserError(say('service.introduceUnaClaveNuevaPara'), 400)
    const key = input.apiKey?.trim() || (p.auth === 'api-key' ? await this.secrets.get(`provider:${id}`) : undefined)
    if (p.auth === 'api-key' && !key) throw new UserError(say('service.introduceLaClaveDelProveedor'), 400)
    const verdict = await this.probe(id, key, target.toString().replace(/\/$/, ''))
    if (verdict === 'rejected') throw new UserError(say('service.elProveedorRechazoLaClave'), 412)
    if (verdict === 'failed') throw new UserError(say('service.elProveedorNoRespondio'), 412)
    if (verdict === 'unreachable') throw new UserError(say('service.noSePudoComprobarLaConexion'), 502)
    if (verdict === 'empty') throw new UserError(say('service.elProveedorNoDevolvioModelos'), 412)
    // What was checked is what is kept: with no address given, the provider's own one — never one left in the row.
    return this.configure(id, { ...input, baseUrl: input.baseUrl ?? null, enabled: true })
  }

  async config(id: string): Promise<ProviderConfig> {
    const p = providerById(id)
    if (!p) throw new UserError(say('service.proveedorDesconocidoId', { id }), 404)
    const row = this.row(id)
    // The ChatGPT session token only ever goes to OpenAI's API, whatever base URL is stored.
    if (p.auth === 'oauth') return { apiKey: await this.chatgpt.accessToken(), baseUrl: p.defaultBaseUrl, extra: {} }
    // Gemini signed in with Google: the access token goes only to Google's API, whatever base URL is stored.
    if (id === 'google') {
      const signedIn = await this.google.credentials()
      if (signedIn) return { baseUrl: p.defaultBaseUrl, extra: { accessToken: signedIn.accessToken, project: signedIn.project } }
    }
    const apiKey = p.auth === 'api-key' ? await this.secrets.get(`provider:${id}`) : undefined
    if (p.auth === 'api-key' && !apiKey) throw new UserError(say('service.labelNoTieneApiKey', { label: p.label }), 412)
    return { apiKey, baseUrl: id === 'google' ? p.defaultBaseUrl : row?.base_url || p.defaultBaseUrl, extra: parseJson(row?.extra, {}) }
  }

  async models(id: string, refresh = false): Promise<ModelInfo[]> {
    const cached = this.modelCache.get(id)
    if (!refresh && cached && Date.now() - cached.at < 3_600_000) return cached.models
    const p = providerById(id)
    if (!p) throw new UserError(say('service.proveedorDesconocidoId', { id }), 404)
    const setup = this.setup(id)
    let listed: ModelInfo[]
    try {
      listed = await p.models(await this.config(id))
    } catch (e) {
      // A list that could not be read now (a blip after waking, a 5xx, a timeout) does not unlearn what was known:
      // the last one keeps serving, its prices too, and the next refresh is tried a minute later. Asked for a
      // fresh list (Ajustes), she hears why it failed. Known before a change of key or address, it is not known now.
      if (refresh || !cached || this.setup(id) !== setup) throw e
      this.modelCache.set(id, { at: Date.now() - 3_600_000 + 60_000, models: cached.models })
      return cached.models
    }
    const models = listed.map(m => ({ ...m, reasoningLevels: supportedEfforts(id, m.id, m) }))
    models.sort((a, b) => a.id.localeCompare(b.id))
    if (this.setup(id) === setup) this.modelCache.set(id, { at: Date.now(), models })
    return models
  }

  /** How many times this provider's setup has changed (see `setups`). */
  setup(id: string): number {
    return this.setups.get(id) ?? 0
  }

  /** Its key, address, on/off or sign-in changed: the list it gave goes, and what was chosen from it is chosen again. */
  private changed(id: string) {
    this.modelCache.delete(id)
    this.setups.set(id, this.setup(id) + 1)
  }

  async modelInfo(providerId: string, model: string): Promise<ModelInfo | undefined> {
    try {
      return (await this.models(providerId)).find((m) => m.id === model)
    } catch {
      return undefined
    }
  }

  /** Fast non-blocking label lookup from the in-memory model cache (never triggers a remote fetch). */
  cachedModelLabel(providerId: string, model: string): string | undefined {
    return this.modelCache.get(providerId)?.models.find((m) => m.id === model)?.label
  }

  /** The first configured provider, used for new agents and background jobs. */
  defaultChoice(): { provider: string; model: string } | undefined {
    const preferred: Record<string, string> = { deepseek: 'deepseek-flash', venice: 'qwen-3-8-flash', anthropic: 'claude-sonnet-5', openai: 'gpt-5', groq: 'openai/gpt-oss-120b', xai: 'grok-4', openrouter: 'deepseek/deepseek-chat', commandcode: 'deepseek/deepseek-v4.1-flash', google: PREFERRED_GEMINI }
    for (const s of this.list()) if (s.enabled && s.configured && preferred[s.id]) return { provider: s.id, model: preferred[s.id]! }
    return undefined
  }

  /** The price used for a call: the person's, the provider catalog's, or the seed table (providers/prices.ts). */
  async price(providerId: string, model: string): Promise<Price | undefined> {
    const flat = this.budget.price(providerId, model)
    if (flat && (flat.source === 'subscription' || flat.source === 'free' || flat.source === 'person')) return flat
    return this.budget.price(providerId, model, (await this.modelInfo(providerId, model))?.pricing)
  }

  /**
   * The adapter, with its chat metered: the most a call can cost is reserved against the spending caps before
   * it is sent, and settled with the real cost when it ends. Everything that calls a model (the agent loop,
   * memory, background tasks) gets the provider from here, so nothing spends around the cap. Calls its model writes
   * out as text are read into real ones on the way (spelled-calls.ts).
   */
  get(id: string): Provider {
    const p = providerById(id)
    if (!p) throw new UserError(say('service.proveedorDesconocidoId', { id }), 404)
    return { ...p, chat: (req, cfg) => readingSpelledCalls(this.metered(p, req, cfg), req) }
  }

  /** Eligibility only: producers can pause before claiming an attempt. No credential is read. */
  backgroundUseBlocked(providerId: string): boolean {
    return providerById(providerId)?.auth === 'oauth' && !this.chatgpt.allowBackground()
  }

  private async *metered(p: Provider, req: ChatRequest, cfg: ProviderConfig): AsyncGenerator<StreamEvent> {
    req = { ...req, reasoning: resolveEffort(p.id, req.model, req.reasoning, await this.modelInfo(p.id, req.model), req.background) }
    if (req.background && this.backgroundUseBlocked(p.id)) {
      const msg = `Las tareas programadas no usan tu plan de ${p.label} salvo que lo permitas en Ajustes › Modelo de IA.`
      throw friendly(new UserError(msg, 409), msg)
    }
    // A long tool loop outlives a one-hour token: each call takes the current one (refreshed only when due).
    if (p.auth === 'oauth' || (p.id === 'google' && typeof cfg.extra.accessToken === 'string')) cfg = await this.config(p.id)
    const agentId =req.agentId ?? (req.cacheKey?.startsWith('agent:') ? req.cacheKey.slice(6) : undefined)
    const purpose = req.purpose ?? (req.background ? 'background' : req.cacheKey === 'memory' ? 'memory' : 'chat')
    const price = await this.price(p.id, req.model)
    const ticket = this.budget.reserve({ provider: p.id, providerLabel: p.label, model: req.model, agentId, purpose, price, estimateUsd: price ? maxCost(p.id, req, price) : 0, quiet: req.purpose === 'skills', alone: !!req.alone })
    // Metadata/OAuth/price reads may await. Recheck before entering the adapter,
    // then again at each adapter HTTP boundary (including retries).
    try { req.beforeSend?.() } catch (error) { this.budget.release(ticket); throw error }
    const beforeSend = req.beforeSend
    let sendAttempts = 0, scopeRejected = false
    if (beforeSend) req = { ...req, beforeSend: () => {
      try { beforeSend() } catch (error) { scopeRejected = true; throw error }
      sendAttempts++
    } }
    let started = false
    let closed = false
    try {
      for await (const ev of p.chat(req, cfg)) {
        started = true
        if (ev.type !== 'done') {
          yield ev
          continue
        }
        const cost = this.budget.settle(ticket, ev.usage, price)
        closed = true
        noteProviderCall(this.db, p)
        noteProviderSuccess(p.id)
        const usage = { ...ev.usage, costUsd: cost.costUsd, costSource: cost.source }
        if (cost.unknown) Object.assign(usage, { costUnknown: true })
        yield { ...ev, usage }
      }
    } catch (e: any) {
      if (!closed) {
        // Refused with an HTTP error before any output, or never connected (offline, no DNS: providers/http.ts): not billed.
        // Anything else (including aborts) may have been billed and is retained conservatively.
        if ((scopeRejected && !sendAttempts) || (!started && !req.signal?.aborted && !e?.possiblyBilled && ((typeof e?.status === 'number' && e.status >= 400) || e?.code === 'no_connection'))) this.budget.release(ticket)
        else this.budget.keep(ticket)
        closed = true
      }
      // A call she stopped, or one this Faro refused to send, says nothing about the provider (services/health.ts).
      if (!req.signal?.aborted && !scopeRejected) {
        noteProviderCall(this.db, p, e)
        try {
          noteProviderUsageError(p.id, e)
        } catch {}
      }
      throw e
    } finally {
      if (!closed) this.budget.keep(ticket)
    }
  }
}
