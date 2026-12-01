import { hourCycleTag, serverPort } from './app-profile'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { app, systemPreferences } from 'electron'
import type WebSocket from 'ws'
import { dialLocal } from './bridge-socket'
import { findNode, loginPath, paths } from './paths'
import { serverArgs, serverEnv } from './launch-guard'
import { provenSocket, requestOn } from './server-proof'
import { newerDataFailure, pidFileText, readPidFile, RotatingLog, scrubOldLines } from './server-files'
import { readPlainFile, writeFileReplacing } from './safe-write'
import { withoutSecrets } from './actual-view'
import { t } from './i18n/index.ts'
import { stopRecordedServer, stopServerChild } from './server-stop'

/** The secrets the server may ask for over its IPC channel (secret-vault.ts). */
export interface SecretsHandler {
  get(name: string): Promise<string | undefined>
  set(name: string, value: string): Promise<void>
  /** `superseded`: a name the server never reads again (secret-vault.ts keeps no tombstone for it). */
  delete(name: string, o?: { superseded?: boolean }): Promise<void>
}

const SECRET_NAME = /^[\x21-\x7e]{1,256}$/
const SECRET_MAX = 4 * 1024 * 1024

const token = () => randomBytes(32).toString('base64url')

/** The Mac's preferred languages (BCP 47 tags) and its region locale, as Electron reads them from macOS. */
export function systemLanguages(): string[] {
  try {
    return app.getPreferredSystemLanguages().filter((l) => /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(l)).slice(0, 8)
  } catch {
    return []
  }
}

export function systemLocale(): string {
  try {
    const l = app.getSystemLocale()
    if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(l)) return ''
    const on = (key: string) => {
      try {
        return systemPreferences.getUserDefault(key, 'boolean') === true
      } catch {
        return false
      }
    }
    return l + hourCycleTag(on('AppleICUForce24HourTime'), on('AppleICUForce12HourTime'))
  } catch {
    return ''
  }
}

/**
 * Keeps the Faro server alive: starts it with fresh tokens, restarts it with backoff if it dies, and stops
 * a stale one left by a previous launch. Tokens travel over the IPC channel, never in argv or the
 * environment. The admin token goes to the renderer; the strong token stays here and is only sent after
 * Touch ID or the login password; the bridge token is only for the agents' browser.
 *
 * Tokens go only to the server this process started and only while it is up, and every connection that carries one
 * has first proved it reaches that server (server-proof.ts: an HMAC of a fresh nonce under the admin token, on the
 * same connection). Something that grabbed the port while the server restarted gets nothing; and every restart
 * comes with new tokens (the page reloads to get its new one).
 * The server also asks this process for secrets over the same channel (FARO_SECRETS=ipc).
 */
export class ServerProcess {
  readonly port = serverPort(app.isPackaged, process.env.FARO_PORT)
  /** FARO_DEV_ADMIN_TOKEN pins the token in development so scripts can talk to the app's server. */
  private pinnedAdmin = (!app.isPackaged && process.env.FARO_DEV_ADMIN_TOKEN) || undefined
  private pinnedStrong = (!app.isPackaged && process.env.FARO_DEV_STRONG_TOKEN) || undefined
  private tokens = { admin: this.pinnedAdmin ?? token(), strong: this.pinnedStrong ?? token(), bridge: token() }
  /** Shared with faro-tsnet (over its stdin): the server trusts tailnet identity headers only next to this key. */
  readonly proxyKey = token()
  private child?: ChildProcess
  private stopping = false
  private failures = 0
  private readyAt = 0
  private failed = false
  private retryTimer?: NodeJS.Timeout
  private startupTimer?: NodeJS.Timeout
  private stoppingPromise?: Promise<void>
  private fatalHandler?: (error: Error) => void
  private spawns = 0
  /** The current child said it is listening, and has not exited since. */
  private up = false
  private onReady?: () => void
  private onFail?: (e: Error) => void
  private restartListeners = new Set<() => void>()
  private restartCheck?: () => Promise<boolean>
  /** Which folders were the bundle when Faro opened, for the server to check before it launches macctl (shared/app-place.ts). */
  private place?: { resources: string; identity: string[] }
  private placeChanged?: () => void
  private logFile = ''
  private log?: RotatingLog
  private secrets?: SecretsHandler
  /** The view of Actual (actual-view.ts): what the server asks of it (open, screen, point, close). */
  private actualHandler?: (m: { type: string; [k: string]: unknown }) => Promise<unknown>
  private actualSeq = 0
  private actualWaits = new Map<number, { resolve: (v: { origin: string; token: string }) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()

  constructor(secrets?: SecretsHandler) {
    this.secrets = secrets
  }

  get adminToken() {
    return this.tokens.admin
  }
  get strongToken() {
    return this.tokens.strong
  }
  get bridgeToken() {
    return this.tokens.bridge
  }

  /** Whether the server Faro started is the one listening right now (tokens may be sent). */
  get isUp() {
    return this.up
  }

  /** Called when a server that died is back with new tokens (the page reloads; the browser and keep-awake reconnect). */
  onRestart(fn: () => void) {
    this.restartListeners.add(fn)
    return () => this.restartListeners.delete(fn)
  }

  /** A restart loop after the first ready is visible through the same failure dialog as a failed launch. */
  onFailure(fn: (error: Error) => void) { this.fatalHandler = fn }

  private fail(error: Error) {
    if (this.failed || this.stopping) return
    this.failed = true
    clearTimeout(this.retryTimer)
    clearTimeout(this.startupTimer)
    const failure = Object.assign(error, { log: this.tail() })
    const pending = this.onFail
    this.onReady = undefined
    this.onFail = undefined
    if (pending) pending(failure)
    else this.fatalHandler?.(failure)
  }

  private startupDeadline(ms = 45_000) {
    clearTimeout(this.startupTimer)
    this.startupTimer = setTimeout(() => this.fail(new Error(t('server.noRespondioATiempo'))), ms)
  }

  private spawnSafely() {
    if (this.stopping || this.failed) return
    try { this.spawn() } catch (e) { this.fail(e instanceof Error ? e : new Error(String(e))) }
  }

  /**
   * Asked before a server that died starts again, since it reads its files from disk again (main.ts: are they still
   * the ones Faro was built with?). False: it does not start; whoever answered says why.
   */
  checkBeforeRestart(fn: () => Promise<boolean>) {
    this.restartCheck = fn
  }

  /**
   * The folders the app opened from, which the server checks right before each launch of macctl (it launches that one
   * itself, so main's own check every few seconds does not cover it). `changed` runs when the server found them
   * swapped: the same refusal as when main's own check finds it.
   */
  watchPlace(place: { resources: string; identity: string[] } | undefined, changed: () => void) {
    this.place = place
    this.placeChanged = changed
  }

  get url() {
    return `http://127.0.0.1:${this.port}`
  }

  private pidFile() {
    return join(paths.data(), 'server.pid')
  }

  /**
   * A server left by a previous launch is stopped, but only if that pid is still a Faro server: after a crash and a
   * reboot it may belong to any other app of hers (server-files.ts).
   */
  private async killStale() {
    const file = this.pidFile()
    if (!existsSync(file)) return
    const recorded = readPidFile(readPlainFile(file) ?? '')
    if (recorded) await stopRecordedServer(recorded, paths.serverEntry())
    // Only after exit (or a recycled pid) may a new server open these data.
    try { rmSync(file, { force: true }) } catch {} // An invalid directory here must not prevent startup.
  }

  private clearPid(child: ChildProcess) {
    try {
      if (readPidFile(readPlainFile(this.pidFile()) ?? '')?.pid === child.pid) rmSync(this.pidFile(), { force: true })
    } catch (e) { this.log?.write(`\n[desktop] could not clear server pid: ${String(e)}\n`) }
  }

  /** Resolves once the server is listening; rejects if it cannot get there (the app then explains why). */
  async start(): Promise<void> {
    mkdirSync(paths.data(), { recursive: true })
    await this.killStale()
    if (this.stopping) return
    return new Promise((resolve, reject) => {
      this.onReady = resolve
      this.onFail = reject
      this.spawnSafely()
    })
  }

  /** Last lines of the server log, for the error the person sees. */
  tail(lines = 12) {
    try {
      return (readPlainFile(this.logFile) ?? '').trimEnd().split('\n').slice(-lines).join('\n')
    } catch {
      return ''
    }
  }

  private spawn() {
    const logDir = join(paths.data(), 'logs')
    mkdirSync(logDir, { recursive: true })
    this.logFile = join(logDir, 'server.log')
    // Capped and rotated (server-files.ts); «Borrar todo» empties it from the server. Personal lines an older
    // version left there are rewritten first, once.
    if (!this.log) for (const f of [this.logFile, `${this.logFile}.1`, `${this.logFile}.2`]) scrubOldLines(f)
    this.log ??= new RotatingLog(this.logFile)
    const log = this.log
    // A restart gets new tokens: whatever was sent while the port had no server of ours is worthless now.
    const restart = this.spawns++ > 0
    if (restart) this.tokens = { admin: this.pinnedAdmin ?? token(), strong: this.pinnedStrong ?? token(), bridge: token() }
    const env = serverEnv(process.env, app.isPackaged, {
      FARO_DATA_DIR: paths.data(),
      FARO_PORT: String(this.port),
      // What Ajustes shows, so faro_status says the same release (server/package.json is never bumped).
      FARO_APP_VERSION: app.getVersion(),
      FARO_TOKENS_VIA_IPC: '1',
      FARO_MACCTL: paths.macctl(),
      ...(this.place ? { FARO_APP_PLACE: JSON.stringify(this.place) } : {}),
      // The packaged app keeps the secrets (main process, encrypted with Faro's Keychain key); development uses a
      // plain file in the data folder unless told otherwise.
      FARO_SECRETS: app.isPackaged ? 'ipc' : (process.env.FARO_SECRETS ?? 'file'),
      // The Mac's languages, for «Idioma: Como tu Mac» (i18n, C9): nothing personal, only language tags.
      FARO_SYSTEM_LANGUAGES: systemLanguages().join(','),
      FARO_SYSTEM_LOCALE: systemLocale(),
      PATH: loginPath(),
    })
    let node: string
    try {
      node = findNode()
    } catch (e: any) {
      this.fail(new Error(e?.message ?? t('server.noEncontreNodeJs')))
      return
    }
    const child = spawn(node, serverArgs(paths.serverEntry(), app.isPackaged, paths.serverGuard()), {
      cwd: paths.serverCwd(),
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    this.child = child
    this.up = false
    this.readyAt = 0
    this.startupDeadline()
    let exited = false
    let startupError: Error | undefined
    const exit = (why: string, code?: number | null) => {
      if (exited) return
      exited = true
      clearTimeout(this.startupTimer)
      this.clearPid(child)
      if (this.child === child) { this.up = false; this.child = undefined }
      for (const w of this.actualWaits.values()) (clearTimeout(w.timer), w.reject(new Error(t('server.elServidorDeFaroSeReinicio'))))
      this.actualWaits.clear()
      log.write(`\n[desktop] server ${why}\n`)
      if (this.stopping || this.failed) return
      const newer = newerDataFailure(code, t('server.datosDeUnaVersionMasNueva'))
      if (newer || startupError) return this.fail(newer ?? startupError!)
      // A quick ready/crash is still a failure. A full minute of service earns a fresh retry budget.
      if (this.readyAt && Date.now() - this.readyAt >= 60_000) this.failures = 0
      if (++this.failures >= 3) return this.fail(new Error(t('server.elServidorDeFaroNoPudo')))
      const wait = Math.min(30_000, 500 * 2 ** (this.failures - 1))
      const checked = Promise.resolve().then(() => this.restartCheck?.() ?? true).catch((e) => { this.fail(e instanceof Error ? e : new Error(String(e))); return false })
      this.retryTimer = setTimeout(() => {
        void checked.then((ok) => { if (ok && !this.stopping && !this.failed) this.spawnSafely() })
      }, wait)
    }
    const failedChild = (error: Error) => {
      void stopServerChild(child).then(() => exit(`failed: ${error.message}`)).catch((e) => this.fail(e instanceof Error ? e : new Error(String(e))))
    }
    // Install lifecycle handlers before any pid/log write or IPC send can throw.
    child.on('error', failedChild)
    child.on('exit', (code) => exit(`exited with ${code}`, code))
    child.stdout?.on('data', (d: Buffer) => log.write(d))
    child.stderr?.on('data', (d: Buffer) => log.write(d))
    child.on('message', (m: any) => {
      if (this.child !== child || this.stopping || this.failed) return
      if (m?.type === 'secret') return void this.secret(child, m)
      if (m?.type === 'place:changed') return void (this.child === child && this.placeChanged?.())
      if (typeof m?.type === 'string' && m.type.startsWith('actual.')) return void this.actual(child, m)
      if (m?.type === 'starting' && m.phase === 'database') {
        // quick_check and the pre-migration VACUUM are synchronous: the database may legitimately take minutes.
        this.startupDeadline(10 * 60_000)
      }
      if (m?.type === 'starting' && m.phase === 'services') this.startupDeadline()
      if (m?.type === 'startup:error' && m.code === 'EADDRINUSE') startupError = new Error(t('server.puertoOcupado', { port: this.port }))
      if (m?.type === 'ready' && !this.up) {
        clearTimeout(this.startupTimer)
        this.readyAt = Date.now()
        this.up = true
        this.onReady?.()
        this.onReady = undefined
        this.onFail = undefined
        if (restart) for (const fn of this.restartListeners) fn()
      }
    })
    try { writeFileReplacing(this.pidFile(), pidFileText(child.pid, paths.serverEntry())) }
    catch (e) { log.write(`\n[desktop] could not record server pid: ${String(e)}\n`) }
    try {
      child.send({ type: 'tokens', admin: this.tokens.admin, strong: this.tokens.strong, bridge: this.tokens.bridge, proxy: this.proxyKey }, (e) => { if (e) failedChild(e) })
    } catch (e) { failedChild(e instanceof Error ? e : new Error(String(e))) }
  }

  /** The server asks for a secret; the answer goes back on the same channel, to that same process only. */
  private async secret(child: ChildProcess, m: any) {
    const id = m?.id
    if (!Number.isSafeInteger(id)) return
    const reply = (r: { ok: true; value?: string } | { ok: false; error: string }) => {
      if (child.connected) child.send({ type: 'secret:result', id, ...r })
    }
    try {
      if (!this.secrets) throw new Error(t('server.losSecretosDeFaroNoEstan'))
      const name = m.name
      if (typeof name !== 'string' || !SECRET_NAME.test(name)) throw new Error('Nombre de secreto inválido')
      if (m.op === 'get') return reply({ ok: true, value: await this.secrets.get(name) })
      if (m.op === 'set') {
        if (typeof m.value !== 'string' || m.value.length > SECRET_MAX) throw new Error('Secreto inválido')
        await this.secrets.set(name, m.value)
        return reply({ ok: true })
      }
      if (m.op === 'delete') {
        await this.secrets.delete(name, m.superseded === true ? { superseded: true } : {})
        return reply({ ok: true })
      }
      throw new Error('Operación inválida')
    } catch (e: any) {
      reply({ ok: false, error: String(e?.message ?? e) })
    }
  }

  // ── The view of Actual (actual-view.ts; server/src/services/finance.ts is the other end) ──

  /** What the server asks of the view: `actual.open`, `actual.screen`, `actual.point`, `actual.close`. */
  onActual(fn: (m: { type: string; [k: string]: unknown }) => Promise<unknown>) {
    this.actualHandler = fn
  }

  /**
   * A session on Faro's own Actual for the view, asked of the server over this channel: it stays in this process,
   * never reaching a page or a URL that leaves Faro.
   */
  actualSession(): Promise<{ origin: string; token: string }> {
    return new Promise((resolve, reject) => {
      const child = this.child
      if (!child?.connected || !this.up) return reject(new Error(t('server.elServidorDeFaroSeEsta')))
      const id = ++this.actualSeq
      const timer = setTimeout(() => {
        this.actualWaits.delete(id)
        reject(new Error('Actual no respondió a tiempo.'))
      }, 20_000)
      this.actualWaits.set(id, { resolve, reject, timer })
      child.send({ type: 'actual.session', id })
    })
  }

  /** «Listo» or a plain close: the server ends the view's sessions (and, for «Listo», resumes its conversation). */
  tellActual(m: { type: 'actual.done'; conversationId: string | null } | { type: 'actual.closed' }) {
    if (this.child?.connected) this.child.send(m)
  }

  private async actual(child: ChildProcess, m: any) {
    if (m.type === 'actual.session:result') {
      const w = this.actualWaits.get(m.id)
      if (!w) return
      this.actualWaits.delete(m.id)
      clearTimeout(w.timer)
      if (m.ok === true && typeof m.origin === 'string' && /^http:\/\/127\.0\.0\.1:\d+$/.test(m.origin) && typeof m.token === 'string') w.resolve({ origin: m.origin, token: m.token })
      else w.reject(new Error(typeof m.error === 'string' && m.error ? m.error : t('server.noPudeAbrirActual')))
      return
    }
    if (!['actual.open', 'actual.screen', 'actual.point', 'actual.close'].includes(m.type)) return
    const reply = (r: { ok: true; value?: unknown } | { ok: false; error: string }) => {
      if (Number.isSafeInteger(m.id) && child.connected) child.send({ type: 'actual.reply', id: m.id, ...r })
    }
    try {
      if (!this.actualHandler) throw new Error(t('server.actualSeAbreDesdeFaroEnTuMac'))
      reply({ ok: true, value: await this.actualHandler(m) })
    } catch (e: any) {
      // Never a session in what goes back (the agent reads it): a load error quotes its whole address.
      reply({ ok: false, error: withoutSecrets(String(e?.message ?? e)).slice(0, 200) })
    }
  }

  stop(): Promise<void> {
    if (this.stoppingPromise) return this.stoppingPromise
    this.stopping = true
    this.up = false
    clearTimeout(this.retryTimer)
    clearTimeout(this.startupTimer)
    const child = this.child
    this.stoppingPromise = (async () => {
      if (child) { await stopServerChild(child); this.clearPid(child) }
    })()
    return this.stoppingPromise
  }

  /** A connection to the server that proved it is the one Faro started; nothing has been sent on it yet. */
  private async proven() {
    // Nothing (least of all a token) goes to the port while Faro's own server is not the one on it.
    if (!this.up) throw new Error(t('server.elServidorDeFaroSeEsta'))
    return provenSocket(this.port, this.tokens.admin)
  }

  /** A WebSocket to the server (keep-awake, the agents' browser) over a connection that proved itself first. */
  async dial(path: string): Promise<WebSocket> {
    const socket = await this.proven()
    return dialLocal(this.port, path, socket)
  }

  /** Server call as the desktop, optionally carrying the strong token (after Touch ID or the login password). */
  async call(method: string, path: string, body?: unknown, strong = false) {
    const socket = await this.proven()
    const res = await requestOn(socket, {
      port: this.port,
      method,
      path,
      headers: {
        authorization: `Bearer ${this.tokens.admin}`,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(strong ? { 'x-faro-strong': this.tokens.strong } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    let data: any = null
    try {
      data = JSON.parse(res.text)
    } catch {}
    if (res.status < 200 || res.status >= 300) throw new Error(data?.error ?? `HTTP ${res.status}`)
    return data
  }
}
