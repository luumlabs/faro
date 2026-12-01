import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import messages from './tailnet-messages.ts'

export const signInUnsaved = (message: string) => message.startsWith('unsaved:')
type MessageKey = keyof typeof messages
interface TunnelHost {
  binary(): string
  data(): string
  hostname(): string
  allowed(): boolean
  env?: NodeJS.ProcessEnv
  message?(key: MessageKey, params?: { v: string }): string
}

export interface TailnetStatus {
  state: 'starting' | 'needs_login' | 'needs_machine_auth' | 'running' | 'logged_out' | 'error' | 'stopped' | 'unavailable'
  authURL?: string
  hostname?: string
  dnsName?: string
  ips?: string[]
  port?: number
  /** Tailscale account that owns this Mac's node: only devices signed in with that same account get through. */
  user?: string
  /** The last device that reached the Mac and was turned away (another account, or a tagged device). */
  refused?: { user: string; node: string; reason: 'other_user' | 'tagged' | 'unknown'; at: string }
  message?: string
  /** Running, but something she should know now: the sign-in could not be saved, so the next start will ask for it. */
  warning?: string
}

/** Environment variables the sidecar must never inherit: Faro's own secrets (it gets the proxy key on stdin). */
const PRIVATE_ENV = /^(FARO_.*(TOKEN|KEY|SECRET)|ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$/

/**
 * The Mac's own Tailscale node, embedded through `faro-tsnet` (tailscale.com/tsnet). It joins the person's
 * tailnet as "faro-mac" and reverse-proxies the tailnet port to the local server, stamping each request with
 * the caller's tailnet identity and the per-launch proxy key. Nothing is exposed to the internet.
 *
 * The proxy key travels on the sidecar's stdin (never argv or the environment, which `ps` and child processes
 * can read); the server gets the same key over its IPC channel and only trusts X-Faro-Tailnet-* headers on
 * requests that carry it. Only devices signed in to Tailscale with the same account as this Mac get through.
 * stdin also carries commands ({"cmd":"logout"}), and the sidecar exits when it closes, so it dies with Faro.
 */
export class Tailnet {
  status: TailnetStatus = { state: 'starting' }
  private child?: ChildProcess
  private listeners = new Set<(s: TailnetStatus) => void>()
  private stopping = false
  private failures = 0
  private restartTimer?: NodeJS.Timeout
  private pendingLogout?: (e?: Error) => void
  /** The sidecar's last fatal 'error', kept for the status once it exits (its log: logs/tailnet.log). */
  private lastError?: string

  private targetPort: number
  private proxyKey: string
  private host: TunnelHost

  constructor(port: number, proxyKey: string, host: TunnelHost) {
    this.targetPort = port
    this.proxyKey = proxyKey
    this.host = host
  }

  private text(key: MessageKey, params?: { v: string }) {
    return this.host.message?.(key, params) ?? messages[key].replace('{v}', () => params?.v ?? '')
  }

  onChange(cb: (s: TailnetStatus) => void) {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  private set(s: TailnetStatus) {
    // Who was turned away stays known across state changes until a new refusal replaces it.
    this.status = this.status.refused && !s.refused ? { ...s, refused: this.status.refused } : s
    // One listener that throws (a window torn down meanwhile) does not keep the state from the others.
    for (const l of this.listeners) {
      try {
        l(this.status)
      } catch {}
    }
  }

  start() {
    if (this.stopping || this.child) return
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = undefined
    if (!this.host.allowed()) return this.set({ state: 'unavailable', message: this.text('laAppYaNoEsLaQueSeAbrio') })
    const bin = this.host.binary()
    if (!existsSync(bin)) return this.set({ state: 'unavailable', message: this.text('faltaCompilar') })
    const stateDir = join(this.host.data(), 'tailscale')
    // The node's private keys live here: only this user may read them (faro-tsnet's own 0700 does not apply
    // to a folder that already exists).
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    chmodSync(stateDir, 0o700)
    const env: NodeJS.ProcessEnv = {}
    for (const [k, v] of Object.entries(this.host.env ?? process.env)) if (!PRIVATE_ENV.test(k)) env[k] = v
    const child = spawn(bin, ['--state-dir', stateDir, '--hostname', this.host.hostname(), '--target', `127.0.0.1:${this.targetPort}`, '--listen-port', '80'], { stdio: ['pipe', 'pipe', 'ignore'], env })
    this.child = child
    child.stdin?.on('error', () => undefined)
    // First stdin line: the config. The sidecar refuses to start without the key.
    child.stdin?.write(`${JSON.stringify({ proxyKey: this.proxyKey })}\n`)
    createInterface({ input: child.stdout! }).on('line', (line) => {
      let ev: any
      try {
        ev = JSON.parse(line)
      } catch {
        return
      }
      if (child !== this.child) return
      this.onEvent(ev)
    })
    let ended = false
    const ended_ = () => {
      if (ended) return
      ended = true
      if (child === this.child) this.child = undefined
      this.pendingLogout?.(new Error(this.text('elConectorDeTailscaleSe')))
      if (this.stopping) return
      this.set({ state: 'error', message: this.text('elConectorDeTailscaleSe2', { v: this.lastError ? ` (${this.lastError})` : '' }) })
      this.lastError = undefined
      this.restartTimer = setTimeout(() => this.start(), Math.min(60_000, 1000 * 2 ** this.failures++))
    }
    child.on('error', ended_)
    child.on('exit', ended_)
  }

  private onEvent(ev: any) {
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
    switch (ev?.type) {
      case 'running':
        this.failures = 0
        this.lastError = undefined
        this.set({ state: 'running', hostname: str(ev.hostname), dnsName: str(ev.dnsName), ips: Array.isArray(ev.ips) ? ev.ips.filter((ip: unknown) => typeof ip === 'string') : undefined, port: typeof ev.port === 'number' ? ev.port : undefined, user: str(ev.user) })
        break
      case 'needs_login':
        this.set({ state: 'needs_login', authURL: str(ev.authURL) })
        break
      case 'needs_machine_auth':
        this.set({ state: 'needs_machine_auth', message: this.text('apruebaEstaMacEnElPanelDe') })
        break
      case 'logged_out':
        this.set({ state: 'logged_out', message: this.text('estaMacSalioDeTuRedPrivada') })
        this.pendingLogout?.()
        break
      case 'peer_refused': {
        const reason = ev.message === 'peer belongs to another Tailscale user' ? 'other_user' : ev.message === 'tagged devices are not allowed' ? 'tagged' : 'unknown'
        this.set({ ...this.status, refused: { user: str(ev.user) ?? '', node: str(ev.node) ?? '', reason, at: new Date().toISOString() } })
        break
      }
      case 'error': {
        const message = str(ev.message) ?? this.text('errorDeTailscale')
        if (message.startsWith('logout:')) {
          this.pendingLogout?.(new Error(this.text('noSePudoCerrarLaSesionDe')))
          this.set({ ...this.status, message })
        } else if (signInUnsaved(message)) {
          // The sidecar says it right after each "running" for as long as it holds (the reason: logs/tailnet.log).
          this.set({ ...this.status, warning: this.text('noPudeGuardarLaSesionDe') })
        } else if (this.status.state === 'running') {
          // A non-fatal error (control briefly unreachable…) while the node still runs: keep "running" so the
          // pairing code keeps using the tailnet. A fatal one ends the process, and the exit handler reports it.
          this.lastError = message
          this.set({ ...this.status, message })
        } else {
          this.lastError = message
          this.set({ ...this.status, state: 'error', message })
        }
        break
      }
      case 'starting':
        this.set({ state: 'starting' })
        break
    }
  }

  /**
   * Signs this Mac's node out of Tailscale. Paired iPhones stop reaching the Mac until it signs in again (the
   * sidecar asks for a new login at once, so «Iniciar sesión…» works right after). Their pairing is kept.
   */
  logout(): Promise<void> {
    const stdin = this.child?.stdin
    if (!stdin?.writable) return Promise.reject(new Error(this.text('tailscaleNoEstaEnMarcha')))
    if (this.pendingLogout) return Promise.reject(new Error(this.text('yaSeEstaCerrandoLaSesion')))
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => done(new Error('Tailscale no respondió')), 20_000)
      const done = (e?: Error) => {
        clearTimeout(timer)
        this.pendingLogout = undefined
        if (e) reject(e)
        else resolve()
      }
      this.pendingLogout = done
      stdin.write(`${JSON.stringify({ cmd: 'logout' })}\n`)
    })
  }

  /** Tells the embedded tsnet sidecar that macOS woke from sleep so sockets rebind and re-STUN immediately. */
  woke() {
    const stdin = this.child?.stdin
    if (!stdin?.writable) return
    try {
      stdin.write(`${JSON.stringify({ cmd: 'woke' })}\n`)
    } catch {}
  }

  stop(): Promise<void> {
    this.stopping = true
    if (this.restartTimer) clearTimeout(this.restartTimer)
    const child = this.child
    if (!child) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        clearTimeout(giveUpTimer)
        resolve()
      }
      child.once('exit', done)
      child.once('error', done)
      try {
        child.stdin?.end()
      } catch {}
      try {
        child.kill('SIGTERM')
      } catch {}
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {}
      }, 2500)
      const giveUpTimer = setTimeout(done, 3500)
      killTimer.unref?.()
      giveUpTimer.unref?.()
    })
  }
}
