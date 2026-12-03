import { biometricError, endpointUrl, FaroSecure, platform, resetTailnetPort, type Connection, type EndpointOptions, type Endpoint } from './platform'
import { plainRequest, proofMessage, proofPlan, proofRequest } from '../../../shared/proof.ts'
import { lang, t } from '../i18n/index.ts'
import { LiveWatches } from './live-watch'
import { MediaCache } from './media-cache'
import { tailnetErrorKey } from './tailnet-error.ts'
import { GET_MS, EXPORT_MS, readBlobIdle, readLimit } from './read-limit'

export type Listener = (event: any) => void

/**
 * How long a connection may take to be «ready» before it is given up for a fresh one. A dial through a path that is
 * not mended yet (the iPhone back from a long sleep) neither opens nor fails by itself: it would sit there.
 * The very first attempt uses a tighter budget (`FIRST_CONNECT_MS`) and retries at once so a single dropped wake
 * packet does not cost 7.6 s.
 */
export const CONNECT_MS = 7000
export const FIRST_CONNECT_MS = 1500
/** Allow a relay round trip on wake. Sends wait for the probe, while the existing view stays interactive. */
export const RESUME_PING_MS = 850
/**
 * How long a native «offline» is believed over WebKit's «online» (the native side sees a new path first). After that a
 * wake, a send or a network change tries once: the native side may have missed telling the path came back.
 */
export const NATIVE_PATH_TRUST_MS = 5000
export { GET_MS, EXPORT_MS, readLimit }

/** What Face ID says when the caller has no sentence of its own (the live views carry no words: components/chat/live.ts). */
const proofReason = (_path: string) => t('ajustes.motivoPrueba')
const monoNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())

/** Why the server refused this client's token (the 401's `code`): only 'revoked' and 'expired' are final. */
export type Refusal = 'revoked' | 'expired' | 'unknown'

export class ApiError extends Error {
  status: number
  code?: string
  constructor(message: string, status: number, code?: string) {
    const key = tailnetErrorKey(code)
    super(key ? t(key) : message)
    this.status = status
    this.code = code
  }
}

/**
 * REST + live events for one Faro server. The WebSocket reconnects with backoff on its own.
 *
 * A pairing is forgotten only when the server itself says the token is revoked or expired, in a 401 to an
 * authenticated HTTP request. A socket closed with 4401 is checked that way first; any other close (4408 for a slow
 * auth message, a dropped link, a suspended app) just reconnects, calmly.
 */
export class FaroClient {
  readonly conn: Connection
  private ws?: WebSocket
  private listeners = new Set<Listener>()
  private statusListeners = new Set<(s: 'connecting' | 'online' | 'offline') => void>()
  private retry = 0
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private received = 0
  private closed = false
  /** Bumped by every connect(): an older attempt still waiting for its address gives up. */
  private attempt = 0
  private watchdog?: ReturnType<typeof setTimeout>
  private pingTimer?: ReturnType<typeof setTimeout>
  private confirmPromise?: Promise<boolean>
  private settleConfirm?: (ok: boolean) => void
  private beatTimer?: ReturnType<typeof setInterval>
  private lastMono = monoNow()
  private snapshotReads = new Set<AbortController>()
  private resetForwarderNext = false
  private lastConnectMono = -Infinity
  private sawFreeze = false
  private nativePathOnline?: boolean
  private pathRecheck?: ReturnType<typeof setTimeout>
  /** When the native side last said whether the path is up (monotonic ms). */
  private nativePathAt = 0
  /** The attempt that is a try over a native «offline» (connect(true)): a wake meanwhile does not drop it. */
  private probeAttempt = -1
  private networkUnsub?: () => void
  /**
   * Back in front, until the socket is ready again: how it went is told to the Mac (its log), once. `suspended`: the
   * app froze meanwhile, so the forwarder's port may be gone, and a first handshake that stalls asks for a fresh one.
   */
  private resume?: { at: number; away: number; tries: number; suspended: boolean; checkedTunnel?: boolean }
  /** Images need the auth header, so they are fetched and turned into object URLs (held and released: api/media-cache.ts). */
  private media = new MediaCache((imageId) =>
    this.url(`/api/media/${imageId}`)
      // Never into the browser's disk cache: a deleted picture must not stay there.
      .then((url) => fetch(url, { headers: { authorization: `Bearer ${this.conn.token}` }, cache: 'no-store' }))
      .then((r) => {
        if (!r.ok) throw new Error(`Error ${r.status}`)
        return r.blob()
      }),
  )
  /** Live views open on this client (and whether she drives each): the server forgets them when the socket drops, so they are re-sent. */
  private watching = new LiveWatches(message => this.send(message), 'watch')
  private computerWatching = new LiveWatches(message => this.send(message), 'computer.watch')
  status: 'connecting' | 'online' | 'offline' = 'connecting'
  /** Called once when the server no longer accepts this token, with why (the device was removed on the Mac…). */
  onUnauthorized?: (reason: Refusal) => void

  constructor(conn: Connection) {
    this.conn = conn
  }

  private unauthorized(reason: Refusal) {
    if (this.closed) return
    const notify = this.onUnauthorized
    this.close()
    notify?.(reason)
  }

  /** The address for this request: asked every time on the iPhone (the forwarder moves), fixed elsewhere. */
  private endpoint(options?: EndpointOptions): Promise<Endpoint> {
    return this.conn.endpoint ? this.conn.endpoint(options) : Promise.resolve({ baseUrl: this.conn.baseUrl })
  }

  private async url(path: string, ws = false, options?: EndpointOptions): Promise<string> {
    if (this.closed) throw new Error(t('store.sinConexion'))
    const endpoint = await this.endpoint(options)
    if (this.closed) throw new Error(t('store.sinConexion'))
    return endpointUrl(endpoint, path, ws)
  }

  /**
   * `as: 'blob'`: a good answer is handed back as the bytes it came in (a Blob the web view keeps outside the page's
   * memory), never read as a string and never parsed. It is for answers that are a whole file (the export of her
   * history, hundreds of MB); a refusal is still read as JSON, so its message reaches her.
   */
  async request<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, as: 'json' | 'blob' = 'json', signal?: AbortSignal): Promise<T> {
    // A read has a limit (what is sent may take its time: a dictation, a long answer).
    const limit = method === 'GET' ? new AbortController() : undefined
    const ms = readLimit(path)
    const timer = limit && setTimeout(() => limit.abort(), ms)
    // Release WKWebView's HTTP slots when a sleeping transport is replaced. A write already
    // accepted on the Mac must keep its original result and request id.
    const snapshot = limit && platform === 'mobile' && (path === '/api/state' || /^\/api\/conversations\/[^/]+\/messages\?/.test(path))
    if (snapshot) this.snapshotReads.add(limit)
    const cancel = () => limit?.abort(signal?.reason)
    if (signal?.aborted) cancel()
    else signal?.addEventListener('abort', cancel, { once: true })
    let res: Response
    let text = ''
    let file: Blob | undefined
    try {
      res = await fetch(await this.url(path), {
        method,
        headers: { authorization: `Bearer ${this.conn.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        ...(limit || signal ? { signal: limit?.signal ?? signal } : {}),
      })
      // The limit above runs until the last byte is in; for a file it is an idle limit instead (a stream that stalls
      // half way is an error, never a short file, but a slow one that keeps moving finishes).
      if (as === 'blob' && res.ok && limit) {
        clearTimeout(timer)
        file = await readBlobIdle(res, ms, () => limit.abort())
      } else if (as === 'blob' && res.ok) file = await res.blob()
      else text = await res.text()
    } finally {
      clearTimeout(timer)
      if (snapshot) this.snapshotReads.delete(limit)
      signal?.removeEventListener('abort', cancel)
    }
    if (file) return file as T
    let data: any = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = text
    }
    if (res.status === 401) this.unauthorized(data?.code === 'revoked' || data?.code === 'expired' ? data.code : 'unknown')
    if (!res.ok) throw new ApiError(data?.error ?? `Error ${res.status}`, res.status, data?.code)
    return data as T
  }

  /** Raw response (audio) with the auth header. */
  async blob(method: string, path: string, body?: unknown, timeoutMs = 60_000): Promise<Blob> {
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : undefined
    const timer = ctl && setTimeout(() => ctl.abort(), timeoutMs)
    try {
      const res = await fetch(await this.url(path), {
        method,
        headers: { authorization: `Bearer ${this.conn.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        ...(ctl ? { signal: ctl.signal } : {}),
      })
      if (!res.ok) {
        const data: any = await res.json().catch(() => ({}))
        if (res.status === 401) this.unauthorized(data?.code === 'revoked' || data?.code === 'expired' ? data.code : 'unknown')
        throw new ApiError(data?.error ?? `Error ${res.status}`, res.status, data?.code)
      }
      return await res.blob()
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /**
   * A whole file Faro handed her (GET /api/files/:id), as a Blob, with how much has come (`onProgress`, 0–1): a video
   * of hundreds of MB takes minutes over the tunnel. Stalled for GET_MS, it is an error, never a short file.
   */
  async download(path: string, onProgress?: (part: number) => void): Promise<Blob> {
    const stop = new AbortController()
    const res = await fetch(await this.url(path), { headers: { authorization: `Bearer ${this.conn.token}` }, cache: 'no-store', signal: stop.signal })
    if (!res.ok) {
      const data: any = await res.json().catch(() => ({}))
      if (res.status === 401) this.unauthorized(data?.code === 'revoked' || data?.code === 'expired' ? data.code : 'unknown')
      throw new ApiError(data?.error ?? `Error ${res.status}`, res.status, data?.code)
    }
    return readBlobIdle(res, GET_MS, () => stop.abort(), onProgress)
  }

  /**
   * What the iPhone app needs to download a file Faro handed her by itself, straight to a file (api/keep-file.ts): its
   * address on the endpoint of right now and her token's header. Never kept: asked again for every download.
   */
  async fileRequest(path: string): Promise<{ url: string; authorization: string }> {
    return { url: await this.url(path), authorization: `Bearer ${this.conn.token}` }
  }

  /**
   * Where a video or a sound Faro handed her plays from in this web view: its <video> or <audio> cannot send the auth
   * header, so the Mac gives an address of that one file that works for some minutes (server/src/api/auth.ts
   * mediaToken), on the endpoint of right now (the iPhone's forwarder moves). Asked again when it stops working.
   */
  async mediaLink(fileId: string): Promise<string> {
    const link = await this.get<{ path: string }>(`/api/files/${encodeURIComponent(fileId)}/link`)
    if (typeof link?.path !== 'string' || !link.path.startsWith(`/api/files/${fileId}?`)) throw new ApiError(t('chat.archivoNoDisponible'), 502)
    return this.url(link.path)
  }

  /**
   * A request that may give Faro more hand (shared/widening.ts). On the Mac, and in a development tab, it is a plain
   * request: the server decides. On the iPhone, when it `widens`, it carries her proof: a one-use number from the
   * Mac and a Face ID signature over exactly this method, this path and this body (shared/proof.ts), so the phone's
   * token alone never does it. `reason` is the sentence Face ID shows (without one, the sentence of that kind of
   * request). The body is hashed for the signature and goes straight to the request: it is never kept, logged or
   * repeated. Screens call it through ajustes/acts.ts `signed`.
   */
  signed = async <T = any>(method: string, path: string, body: unknown, reason?: string, widens = true): Promise<T> => {
    const sent = await this.proof(method, path, body, reason, widens)
    return this.request<T>(method, path, sent.body, sent.headers)
  }

  /**
   * `signed` for an answer that is a file: the same proof, and the good answer comes back as a Blob of the bytes the
   * server streamed, never turned into a string or parsed (the export of her whole history is hundreds of MB).
   */
  signedBlob = async (method: string, path: string, body: unknown, reason?: string, widens = true): Promise<Blob> => {
    const sent = await this.proof(method, path, body, reason, widens)
    return this.request<Blob>(method, path, sent.body, sent.headers, 'blob')
  }

  /** What a request carries: as it was (the Mac, a change that widens nothing), or with her Face ID proof (the iPhone). */
  private async proof(method: string, path: string, body: unknown, reason: string | undefined, widens: boolean): Promise<{ body?: Record<string, unknown>; headers: Record<string, string> }> {
    if (proofPlan(platform, widens) === 'plain') return plainRequest(method, body)
    const nonce = String((await this.post<{ nonce: string }>('/api/rules/nonce')).nonce)
    let signature: string
    try {
      signature = (await FaroSecure.sign({ message: proofMessage(method, path, nonce, body), reason: reason || proofReason(path), lang })).signature
    } catch (e) {
      throw biometricError(e)
    }
    return proofRequest(method, body, { nonce, signature })
  }

  get = <T = any>(path: string, signal?: AbortSignal) => this.request<T>('GET', path, undefined, {}, 'json', signal)
  post = <T = any>(path: string, body: unknown = {}) => this.request<T>('POST', path, body)
  put = <T = any>(path: string, body: unknown) => this.request<T>('PUT', path, body)
  patch = <T = any>(path: string, body: unknown) => this.request<T>('PATCH', path, body)
  del = <T = any>(path: string) => this.request<T>('DELETE', path)

  /** An image's object URL while the caller shows it: pair every call with `releaseMedia` when it leaves the screen. */
  holdMedia(imageId: string): Promise<string> {
    return this.media.hold(imageId)
  }

  /** The bytes of a picture held on screen, by the address holdMedia gave: what keeping or sharing it hands on. */
  mediaBlob(url: string): Blob | undefined {
    return this.media.blob(url)
  }

  /** The caller no longer shows it; its blob is released a little after the last one lets go. */
  releaseMedia(imageId: string, held?: Promise<string>) {
    this.media.release(imageId, held)
  }

  on(listener: Listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onStatus(listener: (s: 'connecting' | 'online' | 'offline') => void) {
    this.statusListeners.add(listener)
    return () => this.statusListeners.delete(listener)
  }

  private setStatus(s: 'connecting' | 'online' | 'offline') {
    if (s !== 'online') {
      for (const read of this.snapshotReads) read.abort()
      this.snapshotReads.clear()
    }
    this.status = s
    for (const l of this.statusListeners) l(s)
  }

  send(message: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message))
  }

  /** `drive`: she holds the window and uses it from this live view (sharper, faster frames). */
  watch(sessionKey: string, on: boolean, drive = false, privateView = false, owner = 'legacy') {
    this.watching.set(sessionKey, owner, on, drive, privateView)
  }

  watchComputer(sessionKey: string, on: boolean, owner: string) {
    this.computerWatching.set(sessionKey, owner, on)
  }

  private clearProbe(ok = false) {
    clearTimeout(this.pingTimer)
    this.pingTimer = undefined
    if (this.settleConfirm) {
      const done = this.settleConfirm
      this.confirmPromise = undefined
      this.settleConfirm = undefined
      done(ok)
    }
  }

  private startGuards() {
    if (!this.beatTimer && typeof setInterval === 'function') {
      this.lastMono = monoNow()
      this.beatTimer = setInterval(() => {
        const now = monoNow()
        if (now - this.lastMono >= 2500) this.sawFreeze = true
        this.lastMono = now
      }, 1000)
      ;(this.beatTimer as { unref?: () => void })?.unref?.()
    }
    if (!this.networkUnsub && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onOnline = () => {
        this.nativePathOnline = undefined
        if (this.status === 'offline') this.noteNetworkChanged(true)
      }
      const onOffline = () => {
        this.nativePathOnline = undefined
        this.noteOffline()
      }
      window.addEventListener('online', onOnline)
      window.addEventListener('offline', onOffline)
      this.networkUnsub = () => {
        window.removeEventListener('online', onOnline)
        window.removeEventListener('offline', onOffline)
      }
    }
  }

  private consumeFreeze(): boolean {
    const now = monoNow()
    const froze = this.sawFreeze || now - this.lastMono >= 2500
    this.sawFreeze = false
    this.lastMono = now
    return froze
  }

  /** NWPathMonitor can see the new interface before WebKit updates navigator.onLine. */
  noteNativePath(online: boolean) {
    this.nativePathOnline = online
    this.nativePathAt = monoNow()
    clearTimeout(this.pathRecheck)
    if (online || this.closed) return
    // A foreground signal can arrive just before the restored path. Check once after
    // native priority expires, even when WebKit has no new online event to deliver.
    this.pathRecheck = setTimeout(() => {
      if (this.closed || this.status !== 'offline' || this.nativePathOnline !== false) return
      if (typeof document !== 'undefined' && document.hidden) return
      if (typeof navigator === 'undefined' || !navigator.onLine) return
      this.nativePathAt = monoNow()
      this.retry = 0
      this.connect(true)
    }, NATIVE_PATH_TRUST_MS)
  }

  private offlinePath() {
    return this.nativePathOnline === undefined
      ? typeof navigator !== 'undefined' && navigator.onLine === false
      : !this.nativePathOnline
  }

  /**
   * A native «offline» that WebKit does not share, said a while ago: the path may have come back without a word from the
   * native side (a change that reached it between its look at the path and the foreground's), and nothing else would
   * end the wait. Worth one try.
   */
  private staleNativeOffline() {
    return this.nativePathOnline === false && !(typeof navigator !== 'undefined' && navigator.onLine === false) && monoNow() - this.nativePathAt >= NATIVE_PATH_TRUST_MS
  }

  /** A try over a native «offline» is on its way. */
  private probing() {
    return this.status === 'connecting' && this.probeAttempt === this.attempt
  }

  /** The device lost its network: drop any half-open socket now so the connecting screen shows at once. */
  noteOffline() {
    if (this.closed) return
    this.clearProbe(false)
    clearTimeout(this.reconnectTimer)
    clearTimeout(this.watchdog)
    this.attempt++
    const old = this.ws
    if (old) {
      old.onopen = old.onclose = old.onmessage = old.onerror = null
      if (old.readyState <= WebSocket.OPEN) old.close()
    }
    this.ws = undefined
    this.setStatus('offline')
  }

  /**
   * Network came back or switched interfaces (Wi-Fi <-> cellular), or the forwarder closed: bypass any backoff and
   * reconnect now. A native «offline» nothing has taken back does not stop this one try; failing, it waits offline.
   */
  noteNetworkChanged(online: boolean) {
    if (this.closed) return
    if (!online) return this.noteOffline()
    this.retry = 0
    this.connect(true)
  }

  /** Waits for an in-flight resume confirmation or active reconnection so a send right on wake goes out cleanly. */
  async waitForReady(maxMs = 5000): Promise<boolean> {
    if (this.closed) return false
    if (this.confirmPromise) await this.confirmPromise
    if (this.status === 'online') return true
    // Offline by the path's word: a send fails at once, unless that word went stale (wake() then tries, and this waits).
    if (this.status === 'offline' && this.offlinePath() && !this.staleNativeOffline()) return false
    if (this.status !== 'connecting') this.wake()
    return new Promise<boolean>((resolve) => {
      if ((this.status as string) === 'online') return resolve(true)
      const timer = setTimeout(() => {
        off()
        resolve(this.status === 'online')
      }, maxMs)
      const off = this.onStatus((s) => {
        if (s === 'online') {
          clearTimeout(timer)
          off()
          resolve(true)
        }
      })
    })
  }

  private scheduleReconnect(immediate = false) {
    if (this.closed) return
    clearTimeout(this.reconnectTimer)
    if (this.offlinePath()) return
    const step = this.retry++
    const wait = immediate && step === 0 ? 0 : Math.min(15_000, 300 * 2 ** step)
    this.reconnectTimer = setTimeout(() => !this.closed && this.connect(), wait)
  }

  /**
   * The socket was refused (4401). That alone never unpairs: an authenticated HTTP request says whether the token
   * is really revoked or expired (request() then calls unauthorized). If it still works, or the Mac is unreachable,
   * reconnect later.
   */
  private async confirmRefusal() {
    try {
      await this.request('GET', '/api/devices/me')
    } catch {}
    this.scheduleReconnect()
  }

  /** `probe`: one try even over a native «offline» (it may be stale); a reconnect after it fails is not scheduled. */
  connect(probe = false, replacePort?: number) {
    this.closed = false
    this.startGuards()
    this.clearProbe(false)
    clearTimeout(this.reconnectTimer)
    // A socket replaced early (wake) must not keep delivering events next to the new one.
    const old = this.ws
    if (old) {
      old.onopen = old.onclose = old.onmessage = old.onerror = null
      if (old.readyState <= WebSocket.OPEN) old.close()
    }
    this.ws = undefined
    if (!probe && this.offlinePath()) {
      this.setStatus('offline')
      return
    }
    this.setStatus('connecting')
    this.lastConnectMono = monoNow()
    const attempt = ++this.attempt
    if (probe && this.offlinePath()) this.probeAttempt = attempt
    if (this.resume) this.resume.tries++
    // Guard endpoint resolution first; once the address is in hand, `open()` tightens the
    // watchdog to `FIRST_CONNECT_MS` on try 1 so waking the tunnel never eats into the dial budget.
    clearTimeout(this.watchdog)
    this.watchdog = setTimeout(() => {
      if (attempt !== this.attempt || this.closed || this.status !== 'connecting') return
      this.setStatus('offline')
      this.scheduleReconnect(true)
    }, CONNECT_MS)
    // The address is asked first (on the iPhone, the forwarder's current port and secret).
    const reset = this.resetForwarderNext
    this.resetForwarderNext = false
    // Repeated failed handshakes after a long suspension justify an independent native check.
    // A short return, initial pairing, ordinary HTTP calls and retries after a healthy socket do not ask for it.
    const resume = this.resume
    const checkTunnel = platform === 'mobile' && !!resume?.suspended && resume.away >= 60_000
      && resume.tries >= 3 && Date.now() - resume.at >= 4500 && !resume.checkedTunnel
    if (checkTunnel && resume) resume.checkedTunnel = true
    let options: EndpointOptions | undefined
    if (checkTunnel) options = { checkTunnel: true, reset }
    else if (reset) options = { reset: true }
    else if (replacePort) options = { replacePort }
    this.url('/api/events', true, options).then(
      (url) => {
        if (attempt === this.attempt && !this.closed) this.open(url, attempt)
      },
      () => {
        if (attempt !== this.attempt || this.closed) return
        this.setStatus('offline')
        this.scheduleReconnect()
      },
    )
  }

  private open(url: string, attempt = this.attempt) {
    clearTimeout(this.watchdog)
    // A base restarting during a phone's suspension can strand both of the first two tunnels.
    // Keep the full handshake budget for a cold start's retry and for slow routes after these probes.
    const secondWakeDial = platform === 'mobile' && this.resume?.tries === 2
    const connectLimit = this.retry === 0 ? FIRST_CONNECT_MS : secondWakeDial ? 2500 : CONNECT_MS
    this.watchdog = setTimeout(() => {
      if (attempt !== this.attempt || this.closed || this.status !== 'connecting') return
      // After a suspension the forwarder's port may be gone: a fresh one. Not for a link that is only slow (the pong of a
      // keep-alive late behind a download): a reset closes the forwarder's connections, and the download with them.
      if (platform === 'mobile' && this.resume?.suspended) this.resetForwarderNext = true
      this.setStatus('offline')
      this.scheduleReconnect(true)
    }, connectLimit)
    const ws = new WebSocket(url)
    this.ws = ws
    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: this.conn.token }))
    ws.onmessage = (m) => {
      let event: any
      try {
        event = JSON.parse(String(m.data))
      } catch {
        return
      }
      this.received++
      if (this.settleConfirm && this.ws === ws) this.clearProbe(true)
      if (event.type === 'ready') {
        this.retry = 0
        // The path is up, whatever the last native word said: a reconnect later is not held back by it.
        if (this.nativePathOnline === false) this.nativePathOnline = undefined
        clearTimeout(this.watchdog)
        // A socket given up for slow that made it after all is the one: the attempt that waited to replace it is off.
        clearTimeout(this.reconnectTimer)
        this.setStatus('online')
        // How long coming back took, for the Mac's log: the only place where a slow return can be seen afterwards.
        if (this.resume) this.send({ type: 'resumed', away: this.resume.away, ms: Date.now() - this.resume.at, tries: this.resume.tries })
        this.resume = undefined
        this.watching.replay()
        this.computerWatching.replay()
      }
      for (const l of this.listeners) l(event)
    }
    ws.onclose = (e) => {
      if (this.ws !== ws) return
      this.clearProbe(false)
      this.setStatus('offline')
      if (this.closed) return
      // 4401: the token was refused; ask before believing it. Anything else (4408 slow auth, 1006…): retry.
      if (e.code === 4401) return void this.confirmRefusal()
      this.scheduleReconnect()
    }
    ws.onerror = () => ws.close()
  }

  /**
   * The app is back in front (iOS suspends sockets in the background) or a keep-alive tick: a closed socket
   * reconnects now instead of after the backoff, and an open one must answer a ping or is replaced.
   * `suspended`: the app truly froze (or its network moved while away), for `away` ms: its old socket is replaced
   * at once. `fromBackground`: the user just returned from another app while the process stayed running — confirm
   * the authenticated socket before sending. Only a missed reply starts reconnection.
   */
  wake(suspended = false, away = 0, fromBackground = false) {
    if (this.closed) return
    // The network callback can dial before UIKit reports the suspension, or the
    // foreground callback can arrive while the path is still down. Keep the wake
    // metadata in either order without replacing an attempt already in progress.
    const justConnecting = this.status === 'connecting' && monoNow() - this.lastConnectMono < 800
    if (fromBackground && suspended && (this.offlinePath() || justConnecting)) {
      const now = Date.now()
      if (!this.resume?.suspended || (away > 800 && this.resume.at < now - away)) {
        this.resume = { at: now, away, tries: justConnecting ? 1 : 0, suspended: true }
      } else {
        this.resume.away = Math.max(this.resume.away, away)
      }
    }
    if (this.offlinePath()) {
      if (this.probing()) return
      if (!this.staleNativeOffline()) return this.noteOffline()
      // One try per while (the next keep-alive or send makes the next), never a loop on a path really down.
      clearTimeout(this.pathRecheck)
      this.nativePathAt = monoNow()
      this.retry = 0
      return this.connect(true)
    }
    if (this.consumeFreeze() || suspended) {
      if (fromBackground && justConnecting) return
      if (platform === 'mobile') resetTailnetPort()
      this.retry = 0
      this.resume = { at: Date.now(), away, tries: 0, suspended: true }
      return this.connect()
    }
    const ws = this.ws
    if (!ws) {
      // Still asking for its address, or waiting out a backoff: try now.
      if (this.status !== 'connecting') {
        this.retry = 0
        if (fromBackground) this.resume = { at: Date.now(), away, tries: 0, suspended: false }
        this.connect()
      }
      return
    }
    if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      this.retry = 0
      if (fromBackground) this.resume = { at: Date.now(), away, tries: 0, suspended: false }
      return this.connect()
    }
    if (ws.readyState !== WebSocket.OPEN) return
    if (this.confirmPromise) return
    const sent = Date.now()
    const received = this.received
    this.send({ type: 'ping' })
    if (fromBackground) {
      this.clearProbe(false)
      this.confirmPromise = new Promise<boolean>((resolve) => { this.settleConfirm = resolve })
      this.pingTimer = setTimeout(() => {
        if (this.ws !== ws || this.closed || this.received !== received) return
        this.clearProbe(false)
        // A new WebSocket can authenticate while WebKit still sends chat reads on dead pooled HTTP sockets.
        // Moving only the local listener changes the origin for new reads and preserves transfers on the old port.
        const oldPort = this.conn.endpoint && ws.url ? Number(new URL(ws.url).port) : undefined
        this.retry = 0
        this.resume = { at: sent, away, tries: 0, suspended: false }
        this.connect(false, oldPort)
      }, RESUME_PING_MS)
      return
    }
    setTimeout(() => {
      if (this.ws !== ws || this.closed || this.received !== received) return
      this.retry = 0
      this.connect()
    }, 2000)
  }

  close() {
    this.closed = true
    clearTimeout(this.pathRecheck)
    for (const read of this.snapshotReads) read.abort()
    this.snapshotReads.clear()
    this.clearProbe(false)
    clearTimeout(this.reconnectTimer)
    clearTimeout(this.watchdog)
    if (this.beatTimer) {
      if (typeof clearInterval === 'function') clearInterval(this.beatTimer)
      this.beatTimer = undefined
    }
    this.networkUnsub?.()
    this.networkUnsub = undefined
    this.attempt++
    const ws = this.ws
    this.ws = undefined
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
      ws.close()
    }
    this.listeners.clear()
    this.statusListeners.clear()
    this.onUnauthorized = undefined
    // Nothing of this connection stays in memory: its images' blobs go with it.
    this.media.clear()
  }
}
