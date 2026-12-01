import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { App } from '../app.ts'
import { bus } from '../bus.ts'
import { actualView, closeFinanceSessions, wireActualView } from './finance.ts'
import type { SecretStore } from '../secrets.ts'
import { faroPorts, realPath, SandboxUnavailable, sandboxed, within, type SandboxPolicy } from '../tools/seatbelt.ts'
import { log, sleep, UserError } from '../util.ts'
import { PINS_FROZEN_AT } from './pins.ts'
import { say } from '../i18n/index.ts'

/*
 * «Instalar Actual» in one click: Faro installs Actual Budget's sync server on this Mac, in the background,
 * starts it, sets its password and connects Finanzas to it, so nobody opens a Terminal nor types a password.
 *
 * Where it runs, in this order:
 *   1. A Docker-compatible engine the person already has running (Docker Desktop, OrbStack, Colima: the
 *      `docker` CLI; or Apple's `container` CLI). Faro never installs an engine, never starts one, and never
 *      uses a Docker endpoint inside ~/.lima (the person's own Lima VMs). The official image, pinned by
 *      digest, read-only, without capabilities, as a non-root user, published on 127.0.0.1 only.
 *   2. Otherwise Faro's own sandbox: @actual-app/sync-server installed with Faro's Node and npm into Faro's
 *      data folder and run inside the Seatbelt box (tools/seatbelt.ts): it may read its code, write only its
 *      data and the temporary folders, listen on its one loopback port, reach the internet (bank sync) and
 *      never this Mac's other services (Faro's ports included). npm itself runs in the same box.
 *
 * The data lives in <Faro data>/actual-server/data with either runtime (a bind mount for containers), so it
 * is in the person's backups. The server's password is random (256 bits), lives only in the Keychain
 * ('actual:local', copied to 'actual:password' for finance.ts), and never reaches the UI, a log or an event.
 *
 * One install at a time; it survives the person leaving the screen (progress goes out on the bus as
 * `actual.install`), can be cancelled, and resumes when Faro starts again if Faro quit halfway.
 */

/** Actual's sync server for the sandbox path; the same version as @actual-app/api in server/package.json. */
export const ACTUAL_VERSION = '26.11.0'

/**
 * The official image, pinned by the digest of its multi-arch index (linux/amd64 + linux/arm64) for tag 26.11.0.
 * To update: choose the tag matching @actual-app/api, then read the index digest with either
 *   docker buildx imagetools inspect actualbudget/actual-server:<tag>          ("Digest:" line)
 *   curl -s https://hub.docker.com/v2/repositories/actualbudget/actual-server/tags/<tag>   (".digest")
 * and change `tag` and `digest` together (and ACTUAL_VERSION, for the sandbox path).
 */
export const ACTUAL_IMAGE = {
  repo: 'docker.io/actualbudget/actual-server',
  tag: '26.11.0',
  digest: 'sha256:06cf186569cf58d93e12659ff1a517b65b5b0ebee7050a3991d4bd8a1d398da6',
}

export const imageRef = () => `${ACTUAL_IMAGE.repo}@${ACTUAL_IMAGE.digest}`
export const CONTAINER_NAME = 'faro-actual'
export const CONTAINER_LABEL = 'app.faro.managed=actual'
export const DEFAULT_PORT = 5006
/** The image runs Actual on this port inside the container; Faro publishes it on 127.0.0.1:<port>. */
const CONTAINER_PORT = 5006
/** The user the image creates for Actual (owner of /data), used if Faro itself ever ran as root. */
const IMAGE_USER = 1001

const BOX = 'actual-server'
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
const MAX_OUTPUT = 256 * 1024

// ── Types ──────────────────────────────────────────────────────────────────────────────────────────────────

export type ActualRuntime = 'docker' | 'apple' | 'sandbox'
export type ActualPhase = 'idle' | 'preparing' | 'downloading' | 'starting' | 'ready' | 'stopped' | 'error'

export interface Engine {
  kind: 'docker' | 'apple'
  /** Absolute path of the CLI. */
  bin: string
  /** What the person knows it as: Docker Desktop, OrbStack, Colima, Docker, contenedores de Apple. */
  name: string
}

/** What Faro remembers about the installation (settings 'actual.install'); nothing secret. */
export interface InstallRecord {
  runtime: ActualRuntime
  engine: Engine | null
  port: number
  installed: boolean
  /** An install was in flight when Faro quit: it resumes on the next start. */
  job: boolean
  version: string
  installedAt: string | null
}

/** What the UI sees. Never the password. */
export interface ActualStatus {
  phase: ActualPhase
  /** 0 Preparando · 1 Descargando · 2 Iniciando · 3 Listo */
  step: number
  progress: number
  runtime: ActualRuntime | null
  engine: string | null
  url: string | null
  installed: boolean
  busy: boolean
  error: string | null
  /** Finanzas points at this server. */
  connected: boolean
  /** …and has a budget chosen. */
  budget: boolean
  /** Installing from Faro needs macOS. */
  supported: boolean
  /** Finanzas points at an Actual of the person's own (typed by hand), not Faro's. */
  manual: boolean
  /** Finanzas has a budget chosen, on whichever server. */
  linked: boolean
  /** What Faro last read there (finance.ts): the budget's name, open accounts and when. Nothing else. */
  seen: { budget: string | null; accounts: number; at: string } | null
}

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

export interface ExecOptions {
  env?: NodeJS.ProcessEnv
  timeout?: number
  signal?: AbortSignal
  cwd?: string
  /** Each line of output as it arrives (progress), stdout and stderr alike. */
  onLine?: (line: string) => void
}

/** Runs a program without a shell. Never throws: 127 missing program, 124 timeout, 130 cancelled. */
export type Exec = (file: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>

type Fetch = typeof fetch

export interface ActualDeps {
  db: { setting<T>(key: string, fallback: T): T; setSetting(key: string, value: unknown): void }
  secrets: SecretStore
  /** Faro's data folder. */
  dataDir: string
  /**
   * A notice on every device (the install finished or failed while the person was elsewhere). `data.section` is
   * where tapping it leads in Ajustes (C7).
   */
  notify?: (title: string, body: string, data?: { section: string }) => void
  /**
   * After a fresh install: Faro creates «Mi presupuesto» and connects Finanzas to it (finance.ts), so the person never
   * meets an empty Actual. Absent in tests and wherever there is no Finance.
   */
  createBudget?: () => Promise<{ name: string } | null>
  /** An agent asked for the install (actual_setup): its conversation hears how it ended, instead of a notice. */
  resume?: (conversationId: string, note: string) => void
  /** The sessions Faro holds on this Actual end (finance.ts): at quit, and when its password changes. */
  closeSessions?: () => Promise<void>
  exec?: Exec
  fetch?: Fetch
  spawn?: typeof nodeSpawn
  home?: string
  /** Directories of the PATH searched for the CLIs, besides the usual install locations. */
  pathEnv?: string
  /** npm's entry script; defaults to the one next to this Node. */
  npmCli?: string | null
  /** The user the container runs as (defaults to this process's). */
  uid?: number
  gid?: number
  /** Health polling interval and deadline (tests shorten them). */
  pollMs?: number
  healthTimeoutMs?: number
  platform?: NodeJS.Platform
}

// ── Running programs ───────────────────────────────────────────────────────────────────────────────────────

/** The minimum a CLI needs, without Faro's own environment (tokens, API keys). */
export function cleanEnv(extra: Record<string, string> = {}, path = SYSTEM_PATH): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: path }
  for (const k of ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', '__CF_USER_TEXT_ENCODING']) if (process.env[k]) env[k] = process.env[k]
  env.HOME ??= homedir()
  return { ...env, ...extra }
}

function killTree(child: ChildProcess, signal: NodeJS.Signals) {
  try {
    if (child.pid) process.kill(-child.pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {}
  }
}

export const defaultExec: Exec = (file, args, opts = {}) =>
  new Promise((done) => {
    if (opts.signal?.aborted) return done({ code: 130, stdout: '', stderr: 'cancelado' })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let finished = false
    const pending = { out: '', err: '' }
    let child: ChildProcess
    try {
      // Its own process group, so a cancel also stops what it started (npm's install scripts).
      child = nodeSpawn(file, args, { env: opts.env ?? cleanEnv(), cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    } catch (e: any) {
      return done({ code: 127, stdout: '', stderr: String(e?.message ?? e) })
    }
    const lines = (which: 'out' | 'err', chunk: string) => {
      if (!opts.onLine) return
      const parts = (pending[which] + chunk).split(/\r?\n|\r/)
      pending[which] = parts.pop() ?? ''
      for (const line of parts) if (line.trim()) opts.onLine(line)
    }
    child.stdout?.setEncoding('utf8').on('data', (d: string) => {
      stdout = (stdout + d).slice(-MAX_OUTPUT)
      lines('out', d)
    })
    child.stderr?.setEncoding('utf8').on('data', (d: string) => {
      stderr = (stderr + d).slice(-MAX_OUTPUT)
      lines('err', d)
    })
    const stop = () => {
      killTree(child, 'SIGTERM')
      setTimeout(() => killTree(child, 'SIGKILL'), 3000).unref()
    }
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, opts.timeout ?? 60_000)
    const onAbort = () => {
      aborted = true
      stop()
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    const finish = (code: number) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      for (const w of ['out', 'err'] as const) if (pending[w].trim()) opts.onLine?.(pending[w])
      done({ code: aborted ? 130 : timedOut ? 124 : code, stdout, stderr })
    }
    child.on('error', (e: any) => {
      stderr += String(e?.message ?? e)
      finish(e?.code === 'ENOENT' ? 127 : 1)
    })
    child.on('close', (code) => finish(code ?? 1))
  })

// ── Pure helpers (unit-tested) ─────────────────────────────────────────────────────────────────────────────

/** A strong random password for Actual's server: 256 bits, URL-safe. */
export function newPassword(): string {
  return randomBytes(32).toString('base64url')
}

export function validPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535 && !faroPorts().includes(port)
}

/** A host folder that can be bind-mounted safely: absolute, no characters Docker's mount syntax splits on. */
export function validMountPath(path: string): boolean {
  return isAbsolute(path) && !/[,:\u0000-\u001f"]/.test(path) && resolve(path) === path
}

export interface RunOptions {
  port: number
  dataPath: string
  uid: number
  gid: number
  image?: string
  name?: string
}

function checkRun(o: RunOptions) {
  if (!validPort(o.port)) throw new UserError(say('actualInstall.puertoInvalidoParaActual'))
  if (!validMountPath(o.dataPath)) throw new UserError(say('actualInstall.laCarpetaDeDatosDeActual'))
  for (const n of [o.uid, o.gid]) if (!Number.isInteger(n) || n < 0) throw new UserError(say('actualInstall.usuarioInvalidoParaActual'))
}

function containerUser(o: RunOptions): string {
  // Never root: Faro runs as the person; if it ever ran as root, use the image's own `actual` user.
  return o.uid === 0 ? `${IMAGE_USER}:${IMAGE_USER}` : `${o.uid}:${o.gid}`
}

const ACTUAL_ENV = ['ACTUAL_HOSTNAME=0.0.0.0', `ACTUAL_PORT=${CONTAINER_PORT}`, 'ACTUAL_LOGIN_METHOD=password', 'ACTUAL_ALLOWED_LOGIN_METHODS=password', 'NODE_ENV=production']

/** `docker run` for Actual, hardened. Every value is a separate argument: nothing goes through a shell. */
export function dockerRunArgs(o: RunOptions): string[] {
  checkRun(o)
  return [
    'run',
    '--detach',
    '--name', o.name ?? CONTAINER_NAME,
    '--label', CONTAINER_LABEL,
    '--restart', 'unless-stopped',
    '--pull', 'never',
    '--read-only',
    '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true',
    '--pids-limit', '256',
    '--memory', '1g',
    '--memory-swap', '1g',
    '--user', containerUser(o),
    '--publish', `127.0.0.1:${o.port}:${CONTAINER_PORT}`,
    '--mount', `type=bind,source=${o.dataPath},target=/data`,
    ...ACTUAL_ENV.flatMap((e) => ['--env', e]),
    '--health-cmd', 'node src/scripts/health-check.js',
    '--health-interval', '30s',
    '--health-timeout', '5s',
    '--health-retries', '3',
    '--health-start-period', '30s',
    '--log-driver', 'local',
    '--log-opt', 'max-size=10m',
    '--log-opt', 'max-file=3',
    '--stop-timeout', '10',
    o.image ?? imageRef(),
  ]
}

/**
 * The same for Apple's `container`: each container is its own lightweight VM. It has no restart policy (Faro
 * starts it when Faro starts), no --security-opt and no --pids-limit.
 */
export function appleRunArgs(o: RunOptions): string[] {
  checkRun(o)
  return [
    'run',
    '--detach',
    '--name', o.name ?? CONTAINER_NAME,
    '--label', CONTAINER_LABEL,
    '--read-only',
    '--tmpfs', '/tmp',
    '--cap-drop', 'ALL',
    '--memory', '1G',
    '--user', containerUser(o),
    '--publish', `127.0.0.1:${o.port}:${CONTAINER_PORT}`,
    '--volume', `${o.dataPath}:/data`,
    ...ACTUAL_ENV.flatMap((e) => ['--env', e]),
    o.image ?? imageRef(),
  ]
}

/** Where a `docker` CLI may be: the engines' own folders, Homebrew's, then the PATH. */
export function dockerCandidates(home: string, pathEnv = ''): string[] {
  const dirs = [
    join(home, '.orbstack', 'bin'),
    '/Applications/OrbStack.app/Contents/MacOS/xbin',
    join(home, '.docker', 'bin'),
    '/Applications/Docker.app/Contents/Resources/bin',
    '/usr/local/bin',
    '/opt/homebrew/bin',
    ...pathEnv.split(':'),
  ]
  return [...new Set(dirs.filter((d) => d && isAbsolute(d)).map((d) => join(d, 'docker')))]
}

export function appleCandidates(pathEnv = ''): string[] {
  return [...new Set(['/usr/local/bin', '/opt/homebrew/bin', ...pathEnv.split(':')].filter((d) => d && isAbsolute(d)).map((d) => join(d, 'container')))]
}

/** A Docker endpoint inside ~/.lima belongs to the person's own Lima VMs: Faro never uses it. */
export function isLimaEndpoint(endpoint: string, home: string): boolean {
  const m = endpoint.trim().match(/^unix:\/\/(.+)$/)
  if (!m) return false
  return within(resolve(m[1]!), join(home, '.lima'))
}

export function engineName(info: string, endpoint: string): string {
  if (/orbstack/i.test(info) || /\.orbstack/.test(endpoint)) return 'OrbStack'
  if (/docker desktop/i.test(info) || /\.docker\/run/.test(endpoint)) return 'Docker Desktop'
  if (/colima/i.test(info) || /\.colima/.test(endpoint)) return 'Colima'
  return 'Docker'
}

export interface DetectDeps {
  exec: Exec
  exists: (path: string) => boolean
  home: string
  pathEnv?: string
}

function dockerEnv(bin: string, home: string): NodeJS.ProcessEnv {
  // Credential helpers (docker-credential-*) are looked up in the PATH: the CLI's own folders first.
  let real = bin
  try {
    real = realPath(bin)
  } catch {}
  const dirs = [dirname(bin), dirname(real), join(home, '.docker', 'bin'), join(home, '.orbstack', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', SYSTEM_PATH]
  return cleanEnv({}, [...new Set(dirs)].join(':'))
}

/** A running engine through this CLI, or null. Reads the endpoint first (no daemon contact) to skip Lima's. */
export async function probeDocker(bin: string, d: DetectDeps): Promise<Engine | null> {
  const env = dockerEnv(bin, d.home)
  const ctx = await d.exec(bin, ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { env, timeout: 10_000 })
  const endpoint = ctx.code === 0 ? ctx.stdout.trim() : ''
  if (endpoint && isLimaEndpoint(endpoint, d.home)) {
    log.info('actual: skipping a Docker context that points into ~/.lima')
    return null
  }
  const info = await d.exec(bin, ['info', '--format', '{{.OperatingSystem}}|{{.Name}}'], { env, timeout: 15_000 })
  if (info.code !== 0 || !info.stdout.trim()) return null
  return { kind: 'docker', bin, name: engineName(info.stdout, endpoint) }
}

export async function probeApple(bin: string, d: DetectDeps): Promise<Engine | null> {
  const r = await d.exec(bin, ['system', 'status'], { env: cleanEnv(), timeout: 10_000 })
  if (r.code !== 0 || /not running|stopped|unregistered/i.test(r.stdout + r.stderr)) return null
  return { kind: 'apple', bin, name: 'contenedores de Apple' }
}

/** The runtime for a new install: a running Docker-compatible engine, then Apple's, else null (the sandbox). */
export async function detectEngine(d: DetectDeps): Promise<Engine | null> {
  const seen = new Set<string>()
  for (const bin of dockerCandidates(d.home, d.pathEnv)) {
    if (!d.exists(bin)) continue // a dangling link (an uninstalled Docker Desktop) does not exist
    let real = bin
    try {
      real = realPath(bin)
    } catch {}
    if (seen.has(real)) continue
    seen.add(real)
    const engine = await probeDocker(bin, d)
    if (engine) return engine
  }
  for (const bin of appleCandidates(d.pathEnv)) {
    if (!d.exists(bin) || seen.has(bin)) continue
    seen.add(bin)
    const engine = await probeApple(bin, d)
    if (engine) return engine
  }
  return null
}

/** The addresses a process listens on, from `lsof -nP -a -p <pid> -iTCP -sTCP:LISTEN -F n`. */
export function listenAddresses(lsofOutput: string): string[] {
  return lsofOutput
    .split('\n')
    .filter((l) => l.startsWith('n'))
    .map((l) => l.slice(1).trim())
}

export function loopbackOnly(addresses: string[]): boolean {
  return addresses.every((a) => /^(127\.0\.0\.1|\[::1\]|localhost):\d+$/.test(a))
}

/** Is something already answering on 127.0.0.1:<port>? */
export function portInUse(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((done) => {
    const s = net.connect({ host: '127.0.0.1', port })
    const end = (v: boolean) => {
      s.destroy()
      done(v)
    }
    s.setTimeout(timeoutMs, () => end(false))
    s.once('connect', () => end(true))
    s.once('error', () => end(false))
  })
}

function canListen(port: number): Promise<number | null> {
  return new Promise((done) => {
    const srv = net.createServer()
    srv.once('error', () => done(null))
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      const got = (srv.address() as net.AddressInfo).port
      srv.close(() => done(got))
    })
  })
}

/** A free loopback port: 5006 if it can, the next few after it, else one the system picks. */
export async function pickPort(preferred = DEFAULT_PORT): Promise<number> {
  const tries = [preferred, ...Array.from({ length: 10 }, (_, i) => DEFAULT_PORT + 1 + i)].filter(validPort)
  for (const p of [...new Set(tries)]) if (!(await portInUse(p)) && (await canListen(p)) === p) return p
  for (let i = 0; i < 5; i++) {
    const p = await canListen(0)
    if (p && validPort(p)) return p
  }
  throw new UserError(say('actualInstall.noEncontreUnPuertoLibreEn'))
}

/** npm's entry script next to a Node binary (Node's own layout: bin/node, lib/node_modules/npm). */
export function npmCliFor(execPath = process.execPath): string | null {
  for (const p of [join(dirname(execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')]) {
    if (existsSync(p)) return resolve(p)
  }
  return null
}

/** Plain Spanish for what went wrong, from a tool's output (which the person never sees). */
export function friendlyFailure(output: string, fallback: string): string {
  if (/ENOSPC|no space left/i.test(output)) return 'No hay espacio suficiente en el disco para Actual (necesita unos 400 MB). Libera espacio y vuelve a intentarlo.'
  if (/ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|network|TLS handshake|i\/o timeout|dial tcp|Could not resolve|getaddrinfo/i.test(output)) {
    return 'No pude descargar Actual. Revisa tu conexión a internet y vuelve a intentarlo.'
  }
  if (/permission denied|EACCES|EPERM/i.test(output)) return `${fallback} No tuve permiso para escribir sus archivos.`
  return fallback
}

// ── Password and connection ────────────────────────────────────────────────────────────────────────────────

export const LOCAL_SECRET = 'actual:local'
export const FINANCE_SECRET = 'actual:password'
const PREVIOUS_SECRET = 'actual:password:previous'
/** A new password on its way in (the rotation below): kept until Actual took it, so a crash never loses either one. */
const NEXT_SECRET = 'actual:local:next'

/** What the person reads (UI, notices, errors the agents repeat). Goes to the finanzas catalog with C9. */
const TXT = {
  get lostPassword() {
    return say('actualInstall.lostPassword')
  },
  get busy() {
    return say('actualInstall.busy')
  },
  get odd() {
    return say('actualInstall.odd')
  },
  get notRunning() {
    return say('actualInstall.notRunning')
  },
  get noView() {
    return say('actualInstall.noView')
  },
  get readyTitle() {
    return say('actualInstall.readyTitle')
  },
  get readyBody() {
    return say('actualInstall.readyBody')
  },
  get readyNoBudget() {
    return say('actualInstall.readyNoBudget')
  },
}

/** Actual answered «too many requests» (it shares one limit with every local client) or with something not JSON. */
export class ActualBusy extends UserError {
  constructor() {
    super(TXT.busy, 503)
  }
}

export async function actualJson(f: Fetch, url: string, init?: { method?: string; body?: unknown; signal?: AbortSignal; token?: string }): Promise<any> {
  const res = await f(url, {
    method: init?.method ?? 'GET',
    headers: { ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(init?.token ? { 'x-actual-token': init.token } : {}) },
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: init?.signal ?? AbortSignal.timeout(15_000),
  })
  if (res.status === 429) throw new ActualBusy()
  return res.json().catch(() => null)
}

/** A session token for the local server, with the password from the Keychain (or null). */
export async function loginActual(url: string, password: string, f: Fetch = fetch, signal?: AbortSignal): Promise<string | null> {
  const j = await actualJson(f, `${url}/account/login`, { method: 'POST', body: { loginMethod: 'password', password }, signal })
  return j?.status === 'ok' && typeof j?.data?.token === 'string' ? j.data.token : null
}

/** Ends a session (Actual's own sign-out: POST /account/logout {token}). Never throws: a dead server ends it too. */
export async function logoutActual(url: string, token: string, f: Fetch = fetch): Promise<void> {
  await actualJson(f, `${url}/account/logout`, { method: 'POST', body: { token }, token, signal: AbortSignal.timeout(5000) }).catch(() => undefined)
}

/** Whether a server answers as Actual and has a password: 'ready', 'needs-password', or null (not Actual). */
export async function actualState(url: string, f: Fetch = fetch, signal?: AbortSignal): Promise<'ready' | 'needs-password' | null> {
  const j = await actualJson(f, `${url}/account/needs-bootstrap`, { signal }).catch((e) => {
    if (e instanceof ActualBusy) throw e
    return null
  })
  if (j?.status !== 'ok') return null
  return j.data?.bootstrapped ? 'ready' : 'needs-password'
}

/**
 * Sets Actual's server password the first time (POST /account/bootstrap), or checks the one Faro set before.
 * The password is in the Keychain before it is sent, so a crash in between never locks the person out.
 * The session the check opens is closed again: Actual's password sessions never expire, and they piled up (M1).
 */
export async function bootstrapActual(url: string, secrets: SecretStore, f: Fetch = fetch, signal?: AbortSignal): Promise<'new' | 'existing'> {
  const state = await actualJson(f, `${url}/account/needs-bootstrap`, { signal })
  if (state?.status !== 'ok') throw new UserError(TXT.odd)
  let result: 'new' | 'existing' = 'existing'
  if (!state.data?.bootstrapped) {
    const password = newPassword()
    await secrets.set(LOCAL_SECRET, password)
    const boot = await actualJson(f, `${url}/account/bootstrap`, { method: 'POST', body: { password }, signal })
    if (boot?.status === 'ok') result = 'new'
    else if (boot?.reason !== 'already-bootstrapped') throw new UserError(say('actualInstall.actualNoAceptoLaContrasena'))
  }
  let password = await secrets.get(LOCAL_SECRET)
  let token = password ? await loginActual(url, password, f, signal) : null
  // A rotation cut between Actual taking the new password and the Keychain hearing of it: the new one is the one.
  const next = token ? undefined : await secrets.get(NEXT_SECRET)
  if (next) {
    token = await loginActual(url, next, f, signal)
    if (token) {
      password = next
      await secrets.set(LOCAL_SECRET, next)
      await secrets.delete(NEXT_SECRET)
    }
  }
  if (!password || !token) throw new UserError(TXT.lostPassword)
  await logoutActual(url, token, f)
  await secrets.set(FINANCE_SECRET, password)
  return result
}

/**
 * Once: a new password for Faro's own Actual (POST /account/change-password). Actual drops every password session
 * with it, so the ones earlier versions left open (one per start of Faro, one per «Abrir Actual») all end (M1).
 * The new password is in the Keychain before Actual hears of it.
 */
export async function rotateActualPassword(url: string, secrets: SecretStore, f: Fetch = fetch): Promise<boolean> {
  const current = await secrets.get(LOCAL_SECRET)
  if (!current) return false
  const token = await loginActual(url, current, f)
  if (!token) return false
  const next = newPassword()
  await secrets.set(NEXT_SECRET, next)
  let r: any = null
  let unsure = false
  try {
    r = await actualJson(f, `${url}/account/change-password`, { method: 'POST', body: { token, password: next, currentPassword: current }, token })
    // An answer that is not JSON does not say whether Actual took it.
    if (r === null) unsure = true
  } catch (e) {
    // Busy (429) is a refusal: nothing changed. A dropped connection or a timeout is not: Actual may have taken it.
    unsure = !(e instanceof ActualBusy)
    if (!unsure) {
      await secrets.delete(NEXT_SECRET)
      await logoutActual(url, token, f)
      throw e
    }
  }
  if (unsure) {
    // The new password is only given up when Actual is seen to still take the old one; if it takes the new one, it is adopted.
    const adopted = await loginActual(url, next, f).catch(() => null)
    if (adopted) {
      await logoutActual(url, adopted, f)
      r = { status: 'ok' }
    } else {
      const still = await loginActual(url, current, f).catch(() => null)
      if (still) {
        await secrets.delete(NEXT_SECRET)
        await logoutActual(url, still, f)
      }
      // Neither could be tried or none worked: NEXT_SECRET stays for bootstrapActual, and the next start tries again.
      throw new ActualBusy()
    }
  }
  if (r?.status !== 'ok') {
    await secrets.delete(NEXT_SECRET)
    await logoutActual(url, token, f)
    return false
  }
  await secrets.set(LOCAL_SECRET, next)
  await secrets.set(FINANCE_SECRET, next)
  await secrets.delete(NEXT_SECRET)
  // The new password works (and its own check session is closed again).
  const check = await loginActual(url, next, f)
  if (check) await logoutActual(url, check, f)
  return true
}

/** The same server written two ways: localhost, 127.0.0.1 and [::1] with the same port are one. */
export function sameServer(a: string | null | undefined, b: string | null | undefined): boolean {
  const key = (u: string | null | undefined) => {
    try {
      const x = new URL(String(u))
      const host = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(x.hostname) ? 'loopback' : x.hostname.toLowerCase()
      return `${x.protocol}//${host}:${x.port || (x.protocol === 'https:' ? '443' : '80')}`
    } catch {
      return null
    }
  }
  const ka = key(a)
  return !!ka && ka === key(b)
}

/** A server on this Mac (Faro's own Actual, or one typed as localhost). */
export function isLoopback(url: string | null | undefined): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(new URL(String(url)).hostname)
  } catch {
    return false
  }
}

// ── The installer ──────────────────────────────────────────────────────────────────────────────────────────

class Cancelled extends Error {
  constructor() {
    super('Cancelado')
  }
}

/** The engine is there but closed: not an error the person must fix in Faro. */
class NotRunning extends Error {}

interface FinanceConfig {
  serverURL?: string
  syncId?: string
}

interface LiveState {
  phase: ActualPhase
  step: number
  progress: number
  error: string | null
  runtime: ActualRuntime | null
  engine: string | null
}

const STEP: Record<ActualPhase, number | null> = { idle: 0, preparing: 0, downloading: 1, starting: 2, ready: 3, stopped: null, error: null }

export class ActualInstaller {
  private deps: ActualDeps
  private exec: Exec
  private fetch: Fetch
  private spawn: typeof nodeSpawn
  private home: string
  private live: LiveState
  private job: { promise: Promise<void>; abort: AbortController } | null = null
  private proc: ChildProcess | null = null
  private crashes: number[] = []
  private stopping = false
  private lastPublish = 0
  private publishTimer: NodeJS.Timeout | null = null

  constructor(deps: ActualDeps) {
    this.deps = deps
    this.exec = deps.exec ?? defaultExec
    this.fetch = deps.fetch ?? fetch
    this.spawn = deps.spawn ?? nodeSpawn
    this.home = deps.home ?? homedir()
    const r = this.record()
    this.live = { phase: r?.installed ? 'stopped' : 'idle', step: r?.installed ? 3 : 0, progress: r?.installed ? 1 : 0, error: null, runtime: r?.runtime ?? null, engine: r?.engine?.name ?? null }
  }

  // ── Paths and records ──

  private box(...parts: string[]) {
    return join(this.deps.dataDir, BOX, ...parts)
  }

  get dataPath() {
    return this.box('data')
  }

  private appDir() {
    return this.box('app')
  }

  private entry() {
    return join(this.appDir(), 'node_modules', '@actual-app', 'sync-server', 'build', 'app.js')
  }

  private marker() {
    return join(this.appDir(), '.faro-installed')
  }

  record(): InstallRecord | null {
    const r = this.deps.db.setting<InstallRecord | null>('actual.install', null)
    return r && typeof r === 'object' && validPort(r.port) ? r : null
  }

  private save(r: InstallRecord | null) {
    this.deps.db.setSetting('actual.install', r)
  }

  private url(port: number) {
    return `http://127.0.0.1:${port}`
  }

  private finance(): FinanceConfig | null {
    return this.deps.db.setting<FinanceConfig | null>('finance.actual', null)
  }

  status(): ActualStatus {
    const r = this.record()
    const url = r ? this.url(r.port) : null
    const fin = this.finance()
    const connected = !!url && !!r?.installed && fin?.serverURL === url
    const kept = this.deps.db.setting<{ syncId?: string; budget?: string | null; accounts?: number; at?: string } | null>('finance.seen', null)
    const seen = fin?.syncId && kept?.syncId === fin.syncId && typeof kept.at === 'string' ? { budget: kept.budget ?? null, accounts: Number(kept.accounts) || 0, at: kept.at } : null
    return {
      phase: this.live.phase,
      step: this.live.step,
      progress: Math.round(this.live.progress * 1000) / 1000,
      runtime: this.live.runtime ?? r?.runtime ?? null,
      engine: this.live.engine ?? r?.engine?.name ?? null,
      url: r?.installed ? url : null,
      installed: !!r?.installed,
      busy: !!this.job,
      error: this.live.error,
      connected,
      budget: connected && !!fin?.syncId,
      supported: (this.deps.platform ?? process.platform) === 'darwin',
      manual: !!fin?.serverURL && !connected,
      linked: !!fin?.serverURL && !!fin?.syncId,
      seen,
    }
  }

  private set(patch: Partial<LiveState>, force = false) {
    const before = this.live.phase
    Object.assign(this.live, patch)
    if (patch.phase) {
      const step = STEP[patch.phase]
      if (step !== null) this.live.step = step
    }
    this.publish(force || this.live.phase !== before)
  }

  /** Progress at most ~4 times a second; phase changes at once. */
  private publish(now: boolean) {
    const send = () => {
      this.publishTimer = null
      this.lastPublish = Date.now()
      bus.publish({ type: 'actual.install', status: this.status() } as any)
    }
    if (now || Date.now() - this.lastPublish > 250) {
      if (this.publishTimer) clearTimeout(this.publishTimer)
      return send()
    }
    this.publishTimer ??= setTimeout(send, 250)
  }

  private progress(p: number) {
    if (p > this.live.progress) this.set({ progress: Math.min(0.99, p) })
  }

  private check(signal: AbortSignal) {
    if (signal.aborted) throw new Cancelled()
  }

  // ── Public actions ──

  /**
   * Starts (or resumes) the install; returns at once. A second click while one runs changes nothing.
   * `conversationId`: an agent asked for it there (actual_setup); that conversation hears how it ended.
   */
  install(opts: { conversationId?: string } = {}): ActualStatus {
    if ((this.deps.platform ?? process.platform) !== 'darwin') throw new UserError(say('actualInstall.instalarActualDesdeFaroSolo'))
    if (opts.conversationId) this.requestedFrom = opts.conversationId
    if (!this.job) this.startJob(false)
    return this.status()
  }

  /** The conversation that asked for the install in course (one at a time; the last one to ask). */
  private requestedFrom: string | null = null

  /**
   * Once per Faro: what earlier versions left behind.
   *  - `actual.previous`: a «servidor anterior» Finanzas would go back to on uninstall, saved from the manual form's
   *    pre-filled example (localhost:5006) that never had a budget nor a password (A5). Only a real one stays.
   */
  migrate() {
    const done = this.deps.db.setting<Record<string, boolean>>('actual.migrated', {})
    if (done.previous) return
    const prev = this.deps.db.setting<FinanceConfig | null>('actual.previous', null)
    if (prev && (!prev.serverURL || !prev.syncId || isLoopback(prev.serverURL))) {
      this.deps.db.setSetting('actual.previous', null)
      void this.deps.secrets.delete(PREVIOUS_SECRET).catch(() => undefined)
      log.info('actual: forgot a previous server that was never really connected')
    }
    this.deps.db.setSetting('actual.migrated', { ...done, previous: true })
  }

  /** Once, with Faro's own Actual running: a new password ends every session earlier versions left open (M1). */
  private async rotateOnce(url: string) {
    const done = this.deps.db.setting<Record<string, boolean>>('actual.migrated', {})
    if (done.rotated) return
    try {
      if (await rotateActualPassword(url, this.deps.secrets, this.fetch)) {
        await this.deps.closeSessions?.().catch(() => undefined)
        log.info('actual: password rotated once; old sessions closed')
      }
      this.deps.db.setSetting('actual.migrated', { ...this.deps.db.setting<Record<string, boolean>>('actual.migrated', {}), rotated: true })
    } catch (e: any) {
      // Busy or gone: the next start tries again.
      log.warn('actual: password rotation postponed', e?.message ?? e)
    }
  }

  async cancel(): Promise<ActualStatus> {
    const job = this.job
    if (job) {
      job.abort.abort()
      await job.promise.catch(() => undefined)
    }
    return this.status()
  }

  /** Resolves once no install or start is running. */
  async settled() {
    while (this.job) await this.job.promise.catch(() => undefined)
  }

  /** On Faro's start: resume a cut install, or start the server that is installed. */
  async boot() {
    this.migrate()
    const r = this.record()
    if (!r || (!r.installed && !r.job) || (this.deps.platform ?? process.platform) !== 'darwin') return
    if (!this.job) this.startJob(true)
    await this.settled()
  }

  /** On Faro's quit: Faro's sessions end; the sandboxed server stops with Faro; a container keeps its restart policy. */
  async shutdown() {
    this.stopping = true
    if (this.job) {
      this.job.abort.abort()
      await this.job.promise.catch(() => undefined)
    }
    await this.deps.closeSessions?.().catch(() => undefined)
    await this.stopProcess()
  }

  private startJob(boot: boolean) {
    const abort = new AbortController()
    const promise = this.run(abort.signal, boot).finally(() => {
      if (this.job?.abort === abort) this.job = null
      this.publish(true)
    })
    this.job = { promise, abort }
    this.publish(true)
  }

  // ── The job ──

  private async run(signal: AbortSignal, boot: boolean) {
    const before = this.record()
    const wasInstalled = !!before?.installed
    let createdContainer = false
    // This attempt could not bring what is installed up to the pinned version, and starts what was there.
    let keptOld = false
    // A container made from another image than the pinned one is replaced (same data, same port) once the new one is pulled.
    let replace: string | null = null
    this.set({ phase: wasInstalled ? 'starting' : 'preparing', progress: wasInstalled ? 0.8 : 0.02, error: null }, true)
    try {
      // 1. Preparando: where it runs, which port, its folders.
      let r = await this.prepare(before, signal)
      this.set({ runtime: r.runtime, engine: r.engine?.name ?? null })
      this.check(signal)

      // 2. Descargando.
      if (!wasInstalled) this.set({ phase: 'downloading', progress: 0.08 })
      if (r.runtime === 'sandbox') keptOld = !(await this.downloadSandbox(signal))
      else {
        const state = wasInstalled ? await this.containerState(r.engine!) : null
        const outdated = !!state?.ours && !!state.image && state.image !== imageRef()
        if (!state || outdated) {
          try {
            await this.pullImage(r.engine!, signal)
            if (outdated) replace = state!.image!
          } catch (e) {
            // The one that works stays: only a container that does not exist yet needs this to succeed.
            if (!outdated || e instanceof Cancelled || signal.aborted) throw e
            keptOld = true
            log.warn(`actual: the pinned image could not be pulled; the container keeps running its earlier one (${e instanceof Error ? e.message : e})`)
          }
        }
      }
      this.check(signal)

      // 3. Iniciando.
      this.set({ phase: 'starting', progress: Math.max(this.live.progress, 0.75) })
      if (r.runtime === 'sandbox') r = await this.startSandbox(r, signal)
      else createdContainer = await this.startContainer(r, signal, replace)
      this.progress(0.85)
      await this.waitHealthy(this.url(r.port), signal)
      if (r.runtime === 'sandbox') await this.assertLoopback()
      this.progress(0.92)

      // 4. Password, connection, done.
      if (!wasInstalled) await this.rememberPrevious(this.url(r.port))
      await bootstrapActual(this.url(r.port), this.deps.secrets, this.fetch, signal)
      this.connect(this.url(r.port), before)
      // The version is written once what runs is that version (and stays the earlier one if it could not be updated).
      this.save({ ...r, version: keptOld ? r.version : ACTUAL_VERSION, installed: true, job: false, installedAt: r.installedAt ?? new Date().toISOString() })
      this.crashes = []
      if (wasInstalled) await this.rotateOnce(this.url(r.port))
      else this.deps.db.setSetting('actual.migrated', { ...this.deps.db.setting<Record<string, boolean>>('actual.migrated', {}), rotated: true })
      // A fresh Actual gets its budget from Faro, in Spanish and already connected (A2): never an empty Actual.
      let budget: { name: string } | null = null
      if (!wasInstalled && this.deps.createBudget) budget = await this.deps.createBudget().catch((e) => (log.warn('actual: budget not created', e?.message ?? e), null))
      this.set({ phase: 'ready', progress: 1, error: null }, true)
      if (!wasInstalled) {
        log.info(`actual: installed (${r.runtime}${r.engine ? `, ${r.engine.name}` : ''}) on 127.0.0.1:${r.port}`)
        this.finished(TXT.readyTitle, budget ? TXT.readyBody : TXT.readyNoBudget, budget ? `[Actual ya está instalado en el Mac y Faro creó «${budget.name}». Sigue con lo que ibais a hacer; mira antes con actual_status cómo está.]` : '[Actual ya está instalado en el Mac, aún sin presupuesto. Sigue con actual_setup.]')
      }
    } catch (e: any) {
      if (e instanceof Cancelled || signal.aborted) {
        this.requestedFrom = null
        await this.afterCancel(before, createdContainer)
        return
      }
      const r = this.record()
      if (r) this.save({ ...r, job: false })
      if (e instanceof NotRunning) {
        this.set({ phase: 'stopped', error: e.message }, true)
        return
      }
      const message = e instanceof UserError || e instanceof SandboxUnavailable ? e.message : 'Algo salió mal al instalar Actual. Vuelve a intentarlo.'
      if (!(e instanceof UserError)) log.warn('actual: install failed', e?.message ?? e)
      this.set({ phase: wasInstalled ? 'stopped' : 'error', error: message }, true)
      if (!boot || !wasInstalled) this.finished(wasInstalled ? 'Actual no arrancó' : 'No se pudo instalar Actual', message, `[No se pudo poner en marcha Actual: ${message} Díselo en una frase y ofrécele reintentarlo.]`)
    }
  }

  /**
   * How an install ended reaches the person once: in the conversation that asked for it (the agent goes on there, and
   * its answer is the notice), or else as the notice that leads to Finanzas.
   */
  private finished(title: string, body: string, note: string) {
    const from = this.requestedFrom
    this.requestedFrom = null
    if (from && this.deps.resume) {
      try {
        return this.deps.resume(from, note)
      } catch {}
    }
    this.deps.notify?.(title, body, { section: 'finanzas' })
  }

  /** Cancelled by the person: undo what this attempt left half-done (never the data). Quitting keeps it to resume. */
  private async afterCancel(before: InstallRecord | null, createdContainer: boolean) {
    const r = this.record()
    if (this.stopping) {
      this.set({ phase: before?.installed ? 'stopped' : 'idle' }, true)
      return
    }
    if (!before?.installed) {
      await this.stopProcess()
      if (!existsSync(this.marker())) rmSync(this.appDir(), { recursive: true, force: true })
      rmSync(this.box('home'), { recursive: true, force: true })
      if (createdContainer && r?.engine) await this.removeContainer(r.engine).catch(() => undefined)
      this.save(null)
      this.set({ phase: 'idle', progress: 0, error: null, runtime: null, engine: null }, true)
    } else {
      if (r) this.save({ ...r, job: false })
      this.set({ phase: this.proc ? 'ready' : 'stopped', error: null }, true)
    }
  }

  private async prepare(before: InstallRecord | null, signal: AbortSignal): Promise<InstallRecord> {
    let engine: Engine | null = null
    let runtime: ActualRuntime
    const detect = { exec: this.exec, exists: (p: string) => existsSync(p), home: this.home, pathEnv: this.deps.pathEnv ?? process.env.PATH ?? '' }
    if (before?.installed) {
      // Installed: same runtime as before (its container and data are there). A closed engine is not a reason
      // to start a second server on the same data elsewhere.
      runtime = before.runtime
      if (runtime !== 'sandbox') {
        const e = before.engine
        engine = e && existsSync(e.bin) ? (e.kind === 'docker' ? await probeDocker(e.bin, detect) : await probeApple(e.bin, detect)) : null
        if (!engine) throw new NotRunning(`${e?.name ?? 'Docker'} no está abierto. Ábrelo y Actual volverá a estar disponible.`)
      }
    } else {
      this.set({ progress: 0.03 })
      engine = await detectEngine(detect)
      runtime = engine ? engine.kind : 'sandbox'
    }
    this.check(signal)
    this.progress(0.05)
    mkdirSync(this.dataPath, { recursive: true, mode: 0o700 })
    if (runtime === 'sandbox') {
      if (!this.npmCli()) throw new UserError(say('actualInstall.noEncontreNpmJuntoAlNodeDe'))
      // Fails closed (SandboxUnavailable) before anything is downloaded.
      sandboxed([process.execPath, '--version'], this.policy(DEFAULT_PORT + 1))
    } else if (!validMountPath(this.dataPath)) {
      throw new UserError(say('actualInstall.laCarpetaDeDatosDeFaroTiene'))
    }
    const port = before?.port && (before.installed || !(await portInUse(before.port))) ? before.port : await pickPort()
    const r: InstallRecord = { runtime, engine, port, installed: !!before?.installed, job: true, version: before?.installed ? before.version : ACTUAL_VERSION, installedAt: before?.installedAt ?? null }
    this.save(r)
    return r
  }

  private npmCli(): string | null {
    return this.deps.npmCli === undefined ? npmCliFor() : this.deps.npmCli
  }

  // ── Sandbox path ──

  private policy(port: number): SandboxPolicy {
    return { workDir: this.dataPath, dataDir: this.deps.dataDir, network: 'internet', listen: port, inner: [{ path: this.appDir(), write: false }] }
  }

  private installedVersion(): string | null {
    try {
      return readFileSync(this.marker(), 'utf8').trim() || null
    } catch {
      return null
    }
  }

  /** The earlier install, put aside while the pinned version downloads: it comes back if that does not finish. */
  private oldDir() {
    return this.box('app.old')
  }

  private working(): boolean {
    return this.installedVersion() !== null && existsSync(this.entry())
  }

  /**
   * True when what is installed is the pinned version; false when an earlier working one was kept because the
   * pinned one could not be installed now (offline, the registry down): that one starts, and the next start tries again.
   */
  private async downloadSandbox(signal: AbortSignal): Promise<boolean> {
    const app = this.appDir()
    const old = this.oldDir()
    // What an earlier attempt that never finished left: a complete install stays and the aside copy goes; a broken
    // one gives its place back to the working one that was put aside.
    if (existsSync(old)) {
      if (this.working()) rmSync(old, { recursive: true, force: true })
      else {
        rmSync(app, { recursive: true, force: true })
        renameSync(old, app)
      }
    }
    if (this.installedVersion() === ACTUAL_VERSION && existsSync(this.entry())) {
      this.progress(0.72)
      return true
    }
    const keep = this.working()
    try {
      await this.installSandbox(signal, keep)
      rmSync(old, { recursive: true, force: true })
      return true
    } catch (e) {
      rmSync(app, { recursive: true, force: true })
      if (keep && existsSync(old)) renameSync(old, app)
      if (!keep || e instanceof Cancelled || signal.aborted) throw e
      log.warn(`actual: could not install ${ACTUAL_VERSION} (${e instanceof Error ? e.message : e}); the working Actual ${this.installedVersion()} starts instead`)
      this.progress(0.72)
      return false
    }
  }

  private async installSandbox(signal: AbortSignal, keep: boolean) {
    const app = this.appDir()
    const home = this.box('home')
    if (keep) {
      rmSync(this.oldDir(), { recursive: true, force: true })
      renameSync(app, this.oldDir())
    } else rmSync(app, { recursive: true, force: true })
    mkdirSync(app, { recursive: true, mode: 0o700 })
    mkdirSync(home, { recursive: true, mode: 0o700 })
    writeFileSync(join(app, 'package.json'), `${JSON.stringify({ name: 'faro-actual-server', private: true }, null, 2)}\n`)
    // npm and the packages' install scripts run in the box too: they write only in Faro's actual-server folder
    // and the temporary folders, reach the internet, and never this Mac's services nor the person's files.
    const box: SandboxPolicy = { workDir: this.box(), dataDir: this.deps.dataDir, network: 'internet' }
    const argv = [
      process.execPath,
      this.npmCli()!,
      'install',
      '--prefix', app,
      '--omit=dev',
      '--no-audit',
      '--no-fund',
      '--save-exact',
      '--loglevel=http',
      '--registry=https://registry.npmjs.org/',
      // What its dependencies were the day this version was pinned, not what a range finds today (services/pins.ts).
      `--before=${PINS_FROZEN_AT}`,
      `@actual-app/sync-server@${ACTUAL_VERSION}`,
    ]
    const { command, args } = sandboxed(argv, box)
    const env = cleanEnv(
      {
        HOME: home,
        npm_config_cache: join(home, '.npm'),
        npm_config_userconfig: join(home, '.npmrc'),
        npm_config_update_notifier: 'false',
        npm_config_devdir: join(home, '.node-gyp'),
      },
      `${dirname(process.execPath)}:${SYSTEM_PATH}`,
    )
    let fetched = 0
    const r = await this.exec(command, args, {
      env,
      cwd: this.box(),
      signal,
      timeout: 20 * 60_000,
      onLine: (line) => {
        if (/\bhttp fetch GET 200\b/.test(line)) this.progress(0.08 + 0.6 * (1 - Math.exp(-++fetched / 150)))
      },
    })
    this.check(signal)
    if (r.code !== 0) {
      log.warn(`actual: npm install failed (${r.code}): ${(r.stderr || r.stdout).split('\n').slice(-6).join(' | ').slice(0, 800)}`)
      throw new UserError(friendlyFailure(`${r.stderr}\n${r.stdout}`, r.code === 124 ? 'La descarga de Actual tardó demasiado. Vuelve a intentarlo.' : 'No pude instalar Actual.'))
    }
    const pkg = join(app, 'node_modules', '@actual-app', 'sync-server', 'package.json')
    let version = ''
    try {
      version = JSON.parse(readFileSync(pkg, 'utf8')).version
    } catch {}
    if (version !== ACTUAL_VERSION || !existsSync(this.entry())) {
      throw new UserError(say('actualInstall.laDescargaDeActualNoTraeLo'))
    }
    writeFileSync(this.marker(), ACTUAL_VERSION)
    // Only what runs stays: npm's cache and node-gyp's headers go (the disk is precious).
    rmSync(home, { recursive: true, force: true })
    this.progress(0.72)
  }

  private pidFile() {
    return this.box('server.pid')
  }

  /** A server left by a Faro that did not quit cleanly (killed): stop it if it is really ours. */
  private async killStale() {
    let pid = 0
    try {
      pid = Number(readFileSync(this.pidFile(), 'utf8'))
    } catch {
      return
    }
    rmSync(this.pidFile(), { force: true })
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return
    const ps = await this.exec('/bin/ps', ['-o', 'command=', '-p', String(pid)], { timeout: 5000 })
    if (ps.code !== 0 || !ps.stdout.includes(this.entry())) return
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      return
    }
    for (let i = 0; i < 30; i++) {
      await sleep(100)
      try {
        process.kill(pid, 0)
      } catch {
        return
      }
    }
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  }

  private async startSandbox(r: InstallRecord, signal: AbortSignal): Promise<InstallRecord> {
    await this.stopProcess()
    await this.killStale()
    this.check(signal)
    // Right after Faro restarts, the previous Faro's Actual may still be letting go of the port: wait a moment
    // before moving, so Finanzas keeps the address it knows.
    for (let i = 0; i < 16 && (await portInUse(r.port)); i++) await sleep(250)
    // The port Faro chose may have been taken since (by something else): move, and tell Finanzas (whichever way its
    // address was written: «localhost» or «127.0.0.1»).
    if (await portInUse(r.port)) {
      const port = await pickPort(r.port)
      const fin = this.finance()
      if (fin && sameServer(fin.serverURL, this.url(r.port))) this.deps.db.setSetting('finance.actual', { ...fin, serverURL: this.url(port) })
      r = { ...r, port }
      this.save(r)
    }
    const { command, args } = sandboxed([process.execPath, this.entry()], this.policy(r.port))
    const logs = this.box('logs')
    mkdirSync(logs, { recursive: true, mode: 0o700 })
    const logFile = join(logs, 'server.log')
    try {
      if (statSync(logFile).size > 5 * 1024 * 1024) renameSync(logFile, `${logFile}.1`)
    } catch {}
    const out = createWriteStream(logFile, { flags: 'a', mode: 0o600 })
    out.on('error', () => undefined)
    const child = this.spawn(command, args, {
      cwd: this.dataPath,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cleanEnv(
        {
          HOME: this.dataPath,
          NODE_ENV: 'production',
          NO_COLOR: '1',
          ACTUAL_DATA_DIR: this.dataPath,
          ACTUAL_PORT: String(r.port),
          ACTUAL_HOSTNAME: '127.0.0.1',
          ACTUAL_LOGIN_METHOD: 'password',
          ACTUAL_ALLOWED_LOGIN_METHODS: 'password',
        },
        SYSTEM_PATH,
      ),
    })
    child.stdout?.pipe(out, { end: false })
    child.stderr?.pipe(out, { end: false })
    child.on('error', (e) => {
      log.warn('actual: server failed to start', e.message)
      out.end()
      if (this.proc === child) {
        this.proc = null
        rmSync(this.pidFile(), { force: true })
      }
    })
    if (child.pid) writeFileSync(this.pidFile(), String(child.pid))
    this.proc = child
    child.on('exit', (code, sig) => {
      out.end()
      if (this.proc !== child) return
      this.proc = null
      rmSync(this.pidFile(), { force: true })
      if (!this.stopping && this.live.phase === 'ready') this.crashed(code, sig)
    })
    return r
  }

  /** The sandboxed server stopped on its own: back up to three times in ten minutes, then say so. */
  private crashed(code: number | null, sig: NodeJS.Signals | null) {
    log.warn(`actual: server exited (${sig ?? code})`)
    const now = Date.now()
    this.crashes = [...this.crashes.filter((t) => now - t < 600_000), now]
    if (this.crashes.length > 3) {
      this.set({ phase: 'stopped', error: 'Actual se detuvo varias veces seguidas.' }, true)
      return
    }
    this.set({ phase: 'stopped', error: null }, true)
    setTimeout(() => {
      if (!this.stopping && !this.job && this.record()?.installed) this.startJob(true)
    }, 2000).unref()
  }

  /** Seatbelt pins the port; that it is 127.0.0.1 and nothing wider is checked on the live process. */
  private async assertLoopback() {
    const pid = this.proc?.pid
    if (!pid) return
    const r = await this.exec('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-F', 'n'], { timeout: 10_000 })
    if (r.code !== 0) return // no lsof answer: Actual's own setting (ACTUAL_HOSTNAME=127.0.0.1) stands
    const addresses = listenAddresses(r.stdout)
    if (loopbackOnly(addresses)) return
    log.warn(`actual: listening beyond loopback (${addresses.join(', ')}); stopped`)
    await this.stopProcess()
    throw new UserError(say('actualInstall.actualIntentoAbrirseAOtros'))
  }

  private async stopProcess() {
    const child = this.proc
    if (!child) return
    this.proc = null
    const exited = new Promise<void>((done) => {
      if (child.exitCode !== null || child.signalCode !== null) return done()
      child.once('exit', () => done())
    })
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 4000)
    await exited
    clearTimeout(timer)
    rmSync(this.pidFile(), { force: true })
  }

  // ── Container path ──

  private engineEnv(engine: Engine) {
    return engine.kind === 'docker' ? dockerEnv(engine.bin, this.home) : cleanEnv()
  }

  private async engineExec(engine: Engine, args: string[], opts: ExecOptions = {}) {
    return this.exec(engine.bin, args, { env: this.engineEnv(engine), timeout: 60_000, ...opts })
  }

  /** `image`: the reference it was created from, when the engine says it. */
  private async containerState(engine: Engine): Promise<{ status: string; ours: boolean; image?: string } | null> {
    if (engine.kind === 'docker') {
      const r = await this.engineExec(engine, ['container', 'inspect', '--format', '{{.State.Status}}|{{index .Config.Labels "app.faro.managed"}}|{{.Config.Image}}', CONTAINER_NAME])
      if (r.code !== 0) return null
      const [status, label, image] = r.stdout.trim().split('|')
      return { status: status ?? '', ours: label === 'actual', ...(image ? { image } : {}) }
    }
    const r = await this.engineExec(engine, ['inspect', CONTAINER_NAME])
    if (r.code !== 0 || !r.stdout.trim() || r.stdout.trim() === '[]') return null
    const image = r.stdout.match(/"reference"\s*:\s*"([^"]+)"/)?.[1]
    return { status: r.stdout.match(/"status"\s*:\s*"(\w+)"/i)?.[1]?.toLowerCase() ?? '', ours: r.stdout.includes('app.faro.managed'), ...(image ? { image } : {}) }
  }

  private async pullImage(engine: Engine, signal: AbortSignal) {
    const ref = imageRef()
    if (engine.kind === 'docker' && (await this.engineExec(engine, ['image', 'inspect', '--format', '{{.Id}}', ref])).code === 0) return this.progress(0.72)
    const layers = new Map<string, boolean>()
    let lines = 0
    const r = await this.engineExec(engine, engine.kind === 'docker' ? ['pull', ref] : ['image', 'pull', ref], {
      signal,
      timeout: 30 * 60_000,
      onLine: (line) => {
        const m = line.match(/^([0-9a-f]{12,64}): (.+)$/)
        if (m) {
          const done = /pull complete|already exists/i.test(m[2]!)
          layers.set(m[1]!, done || (layers.get(m[1]!) ?? false))
        }
        lines++
        const total = layers.size
        const done = [...layers.values()].filter(Boolean).length
        this.progress(total >= 2 ? 0.08 + 0.64 * (done / total) : 0.08 + 0.4 * (1 - Math.exp(-lines / 40)))
      },
    })
    this.check(signal)
    if (r.code !== 0) {
      log.warn(`actual: image pull failed (${r.code}): ${r.stderr.split('\n').slice(-4).join(' | ').slice(0, 600)}`)
      throw new UserError(friendlyFailure(r.stderr + r.stdout, `${engine.name} no pudo descargar Actual.`))
    }
    this.progress(0.72)
  }

  /** Creates (or starts) the container. True when this attempt created it. */
  private async startContainer(r: InstallRecord, signal: AbortSignal, replaceImage: string | null = null): Promise<boolean> {
    const engine = r.engine!
    const state = await this.containerState(engine)
    this.check(signal)
    if (state && !state.ours) throw new UserError(say('actualInstall.yaHayUnContenedorLlamado', { CONTAINER_NAME }))
    if (state && r.installed && !replaceImage) {
      if (state.status !== 'running') {
        const s = await this.engineExec(engine, ['start', CONTAINER_NAME], { signal })
        if (s.code !== 0) throw new UserError(friendlyFailure(s.stderr, `${engine.name} no pudo iniciar Actual.`))
      }
      return false
    }
    if (state) await this.removeContainer(engine) // a container from an attempt that did not finish, or the one the pinned image replaces
    if (await portInUse(r.port)) throw new UserError(say('actualInstall.otroProgramaEmpezoAUsarEl'))
    const opts: RunOptions = { port: r.port, dataPath: this.dataPath, uid: this.deps.uid ?? process.getuid?.() ?? IMAGE_USER, gid: this.deps.gid ?? process.getgid?.() ?? IMAGE_USER }
    const created = await this.engineExec(engine, engine.kind === 'docker' ? dockerRunArgs(opts) : appleRunArgs(opts), { signal, timeout: 120_000 })
    if (created.code !== 0) {
      log.warn(`actual: container run failed (${created.code}): ${created.stderr.split('\n').slice(-4).join(' | ').slice(0, 600)}`)
      await this.removeContainer(engine).catch(() => undefined)
      // The one that was working is put back (same data, same port) while the engine still has its image.
      if (replaceImage) {
        const back = { ...opts, image: replaceImage }
        await this.engineExec(engine, engine.kind === 'docker' ? dockerRunArgs(back) : appleRunArgs(back), { timeout: 120_000 }).catch(() => undefined)
      }
      throw new UserError(friendlyFailure(created.stderr, `${engine.name} no pudo iniciar Actual.`))
    }
    return true
  }

  private async removeContainer(engine: Engine) {
    await this.engineExec(engine, engine.kind === 'docker' ? ['rm', '--force', CONTAINER_NAME] : ['delete', '--force', CONTAINER_NAME], { timeout: 60_000 })
  }

  // ── Health, password, connection ──

  /** Ready when /health says UP and /info says it is Actual's server (not something else on that port). */
  private async waitHealthy(url: string, signal: AbortSignal) {
    const deadline = Date.now() + (this.deps.healthTimeoutMs ?? 120_000)
    const every = this.deps.pollMs ?? 500
    while (Date.now() < deadline) {
      this.check(signal)
      if (this.live.runtime === 'sandbox' && !this.proc) throw new UserError(say('actualInstall.actualSeCerroAlArrancar'))
      try {
        const health = await actualJson(this.fetch, `${url}/health`, { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) })
        if (health?.status === 'UP') {
          const info = await actualJson(this.fetch, `${url}/info`, { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) })
          if (info?.build?.name === '@actual-app/sync-server') return
          throw new UserError(say('actualInstall.otroProgramaRespondeEnEl'))
        }
      } catch (e) {
        if (e instanceof UserError) throw e
      }
      this.progress(this.live.progress + 0.005)
      await sleep(every, signal).catch(() => undefined)
    }
    this.check(signal)
    throw new UserError(say('actualInstall.actualNoArrancoATiempoVuelve'))
  }

  /**
   * Someone else's Actual (typed in Finanzas) is kept, with its password, to come back to on uninstall: only one
   * that really worked (a budget chosen and a password), and never this same server written another way (A5).
   */
  private async rememberPrevious(url: string) {
    const fin = this.finance()
    if (!fin?.serverURL || !fin.syncId || sameServer(fin.serverURL, url) || this.deps.db.setting('actual.previous', null)) return
    const pw = await this.deps.secrets.get(FINANCE_SECRET)
    if (!pw) return
    this.deps.db.setSetting('actual.previous', fin)
    await this.deps.secrets.set(PREVIOUS_SECRET, pw)
  }

  private connect(url: string, before: InstallRecord | null) {
    const fin = this.finance()
    const same = sameServer(fin?.serverURL, url) || (before && sameServer(fin?.serverURL, this.url(before.port)))
    this.deps.db.setSetting('finance.actual', { serverURL: url, syncId: same ? fin?.syncId : undefined })
  }

  /**
   * A session on Faro's own Actual for the view inside Faro (desktop/src/actual-view.ts), asked for by the Mac app's
   * main process over the IPC channel and never by a page. The password stays in the Keychain; the view's session
   * ends when the view closes (finance.ts closes it).
   */
  async viewSession(): Promise<{ origin: string; token: string }> {
    const r = this.record()
    if (!r?.installed || this.live.phase !== 'ready') throw new UserError(TXT.notRunning, 409)
    const origin = this.url(r.port)
    const password = await this.deps.secrets.get(LOCAL_SECRET)
    const token = password ? await loginActual(origin, password, this.fetch) : null
    if (!token) throw new UserError(say('actualInstall.noPudeIniciarSesionEnActual'))
    return { origin, token }
  }

  /** Where Faro's own Actual answers, while it runs (no secret in it). */
  origin(): string | null {
    const r = this.record()
    return r?.installed && this.live.phase === 'ready' ? this.url(r.port) : null
  }

  // ── Uninstall ──

  async uninstall(input: { deleteData?: boolean } = {}): Promise<ActualStatus> {
    await this.cancel()
    this.migrate()
    await this.deps.closeSessions?.().catch(() => undefined)
    const r = this.record()
    const deleteData = input.deleteData === true
    // A container needs its engine to be removed; an engine that is gone altogether took the container with it.
    if (r?.runtime && r.runtime !== 'sandbox' && r.engine && existsSync(r.engine.bin)) {
      const detect = { exec: this.exec, exists: existsSync, home: this.home }
      const engine = r.engine.kind === 'docker' ? await probeDocker(r.engine.bin, detect) : await probeApple(r.engine.bin, detect)
      if (!engine) throw new UserError(say('actualInstall.abreNameParaQueFaroPueda', { name: r.engine.name }), 409)
      const state = await this.containerState(engine)
      if (state && !state.ours) throw new UserError(say('actualInstall.elContenedorContainerNameNo', { CONTAINER_NAME }))
      if (state) await this.removeContainer(engine)
      await this.engineExec(engine, engine.kind === 'docker' ? ['image', 'rm', imageRef()] : ['image', 'delete', imageRef()], { timeout: 120_000 })
    }
    await this.stopProcess()
    await this.killStale()
    for (const p of ['app', 'app.old', 'home', 'logs']) rmSync(this.box(p), { recursive: true, force: true })
    if (deleteData) {
      const box = realPath(this.box())
      // Only Faro's own actual-server folder, inside Faro's data folder.
      if (within(box, realPath(this.deps.dataDir)) && box !== realPath(this.deps.dataDir) && box.endsWith(`${sep}${BOX}`)) rmSync(box, { recursive: true, force: true })
      await this.deps.secrets.delete(LOCAL_SECRET)
    }
    // Finanzas goes back to what it used before, or to nothing.
    const fin = this.finance()
    if (r && sameServer(fin?.serverURL, this.url(r.port))) {
      this.deps.db.setSetting('finance.seen', null)
      const prev = this.deps.db.setting<FinanceConfig | null>('actual.previous', null)
      const prevPw = await this.deps.secrets.get(PREVIOUS_SECRET)
      this.deps.db.setSetting('finance.actual', prev ?? null)
      if (prev && prevPw) await this.deps.secrets.set(FINANCE_SECRET, prevPw)
      else await this.deps.secrets.delete(FINANCE_SECRET)
    }
    this.deps.db.setSetting('actual.previous', null)
    await this.deps.secrets.delete(PREVIOUS_SECRET)
    this.save(null)
    this.set({ phase: 'idle', step: 0, progress: 0, error: null, runtime: null, engine: null }, true)
    log.info(`actual: uninstalled${deleteData ? ' (data deleted)' : ''}`)
    return this.status()
  }
}

// ── Wiring: one instance per app, routes registered from api/http.ts, lifecycle from app.ts ──────────────────

const instances = new WeakMap<App, ActualInstaller>()

export function actualInstaller(app: App): ActualInstaller {
  let s = instances.get(app)
  if (!s) {
    s = new ActualInstaller({
      db: app.db,
      secrets: app.secrets,
      dataDir: app.options.dataDir,
      notify: (title, body, data) => {
        // `data.section` leads the tap to Finanzas (C7) once the notices keep it (server/src/services/basics.ts).
        const notice = { agentId: null, kind: 'connector' as const, urgency: 'normal' as const, title, body, data }
        void app.notifications.send(notice)
      },
      createBudget: () => app.finance.createBudget().then((b) => ({ name: b.name })),
      resume: (conversationId, note) => app.runtime.resume(conversationId, note, 'actual', false),
      closeSessions: () => closeFinanceSessions(app),
    })
    instances.set(app, s)
    // The Mac app's view of Actual talks to this server over the IPC channel (finance.ts).
    wireActualView(app)
  }
  return s
}

export interface ActualRoute {
  method: string
  path: string
  handler: (ctx: { body: any }) => unknown
  desktopOnly?: boolean
}

export function actualRoutes(app: App): ActualRoute[] {
  const P = '/api/finance/actual'
  const s = () => actualInstaller(app)
  return [
    { method: 'GET', path: P, handler: () => s().status() },
    // Accounts, total and when Faro last read them: read-only, from any device (the iPhone shows it too).
    { method: 'GET', path: `${P}/summary`, handler: () => app.finance.summary() },
    // The budgets on the connected server, to change which one Finanzas reads (only shown with more than one).
    { method: 'GET', path: `${P}/budgets`, handler: () => app.finance.budgets() },
    { method: 'POST', path: `${P}/install`, handler: () => s().install(), desktopOnly: true },
    { method: 'POST', path: `${P}/cancel`, handler: () => s().cancel(), desktopOnly: true },
    // Opens the view inside Faro on the Mac (never the system browser, never a token in a URL).
    { method: 'POST', path: `${P}/open`, handler: ({ body }) => actualView(app).open({ place: body?.place, step: typeof body?.step === 'string' ? body.step : undefined }), desktopOnly: true },
    { method: 'POST', path: `${P}/uninstall`, handler: ({ body }) => s().uninstall({ deleteData: body?.deleteData === true }), desktopOnly: true },
  ]
}
