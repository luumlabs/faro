import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { defineTool, obj, str, num, bool, ToolError, type Tool, type ToolContext } from './types.ts'
import { EFFECT_WEIGHT, effectNote, effectParams, readEffect, readPurpose, withRetryVerification, type Effect } from './effects.ts'
import { Vault } from '../services/vault.ts'
import { appAccountsNote, custodyNote, pickCredential } from './cofre-notes.ts'
import { hideVaultSecrets, loginsHere, missingNote } from './browser.ts'
import { fromIncognito } from './incognito.ts'
import { autonomyOf, normalizeDomain, type Action, type Autonomy } from '../gate/policy.ts'
import { childEnv, id, truncate } from '../util.ts'
import { codeHost, personGave } from './provenance.ts'
import { autoMode, channelCode, checkHandoff, CODE_REFUSED, givenSecret, HANDOFF_MOTIVO, HIDDEN, onlySheTypes, secretMayBeTyped, sheTookOver, showsMoney } from './whole-mac.ts'
import { codeIsFrom, codeJustWritten, codeSent, herCodeIn, isMoneyCode, noteCodeWritten, noteHerCodes, webChannel } from './her-codes.ts'
import { assertNotMasked, asTyped, CURSOR, noteTyped, rememberMasked, typedSoFar } from './masked-secrets.ts'
import {
  clearThreadNotices,
  markNativeControlStale,
  nativeViewState,
  publishHandoffsUpdated,
  setNativeControl,
} from '../services/native-view-state.ts'
import {
  HANDOFF_IDLE_EXPIRE_MS,
  HANDOFF_STALE_MS,
  HANDOFF_USER_AWAY_SECONDS,
  handoffIdleMs,
  type HandoffReturnMode,
} from '../../../shared/handoffs.ts'
import type { App } from '../app.ts'
import { bus } from '../bus.ts'
import { setHerIdleSource } from '../services/activity-signal.ts'
import { detectSecret } from '../memory/memory.ts'
import { language, say as sayx } from '../i18n/index.ts'
import { appCovers } from '../services/sites.ts'
import { inProtectedScope } from '../services/protected-access.ts'
import { protectedEndpoint, type ProtectedEndpoint } from '../../../shared/protected-access.ts'
import { vaultHost } from '../../../shared/vault-hosts.ts'
import { appInPlace } from '../../../shared/app-place.ts'
import { isMacSelectionControl, macSelectionNeedsRecheck, macTargetRequiresPurchase } from '../agents/step-guards.ts'
import { isPress, macAction, menuChoice, menuItems, offersAction } from './mac-names.ts'
import { codesAllowed, givenFor, noteCodeUsed, openCodeWait, withoutCodesPut } from '../services/codes.ts'
import { awaitCode, CODE_FROM, noCodeYet, waitSeconds } from './code-finder.ts'
import { asksForCode } from '../../../shared/code-given.ts'

/*
 * Computer use on the Mac, the way Codex does it, with Faro's own engine (native/macctl, `macctl serve`): one
 * resident helper per server that reads any app through its accessibility tree (every element gets a stable
 * number) and acts on those numbers in the background: accessibility actions first, then events posted to the app's
 * own process, and only when needed (asked, or the Mac is idle and unlocked) the app comes forward for a moment.
 * While it acts, an overlay says «Faro está usando tu Mac · Esc para parar»; Esc stops the run at once.
 *
 * Every step goes through Faro's gate. What a press, a menu or Return does is what the agent declares (`efecto`,
 * tools/effects.ts); the card shows its sentence next to the real labels of the elements as the app reports them.
 * Paying is money (always asked, Face ID), sending or deleting is asked like any external effect, a sensitive app
 * is asked in «Pregúntame antes» whatever the step. Typing a password: in «Pregúntame antes» never (the person gets
 * the control instead); in «Automático» only the exact text she wrote in the conversation or her Cofre's password for
 * that app, never one the agent made up.
 *
 * Apps: everything is usable except a built-in list the helper enforces itself (Keychain, password managers,
 * System Settings' security panes, Faro, and in «Pregúntame antes» the terminals: commands go through shell_run's
 * sandbox). In «Automático» (her choice: the whole Mac) the terminals, script editors and code editors are usable too;
 * the helper is started with the list of her mode and restarted when she changes it (MacEngine.follow).
 */

/**
 * Added to the helper's built-in list (Faro in development runs as Electron), which already has the terminals and
 * script editors. Apps that run commands or code on the person's behalf are like terminals: typing into one would
 * run a command outside Faro's sandboxed shell (shell_run), with no question. Agent apps (OpenCode, DeepSeek's
 * harness, Hermes, Codex), editors with a terminal, Shortcuts and the automation launchers are never driven.
 */
export const DENY = [
  'com.faro.*',
  'com.github.Electron',
  // Coding agents.
  'ai.opencode.*',
  'com.deepseek.*',
  'com.nousresearch.*',
  'com.openai.codex*',
  // Editors and IDEs with a terminal or a task runner.
  'com.apple.dt.Xcode',
  'com.microsoft.VSCode*',
  'com.visualstudio.code.oss',
  'com.vscodium*',
  'com.todesktop.*',
  'com.exafunction.windsurf',
  'dev.zed.*',
  'com.jetbrains.*',
  'com.panic.Nova',
  // Automation that runs scripts.
  'com.apple.shortcuts*',
  'com.raycast.macos',
  'com.runningwithcrayons.Alfred*',
  'com.stairways.keyboardmaestro.*',
  'org.hammerspoon.Hammerspoon',
  'com.hegenberg.BetterTouchTool',
  'com.docker.docker',
]

/**
 * «Automático»: the whole Mac, terminals and code runners included. Only Faro itself stays out on Faro's side; the
 * helper's own list keeps the password apps and the system's sign-in prompts, and its panes check keeps System
 * Settings' security panes (they would ask for her Mac password or her fingerprint anyway).
 */
export const DENY_AUTO = ['com.faro.*', 'com.github.Electron']

/** Proton Mail Bridge, as the helper names it when it refuses (its built-in list: native/macctl Policy.swift). */
const BRIDGE_APP = /com\.protonmail\.bridge|protonmail-bridge/i

/** Apps the helper's built-in list closes only in «Pregúntame antes» (MACCTL_ALLOW_RUNNERS opens them). */
const RUNNERS = /com\.apple\.(Terminal|ScriptEditor2|Automator)|com\.googlecode\.iterm2|dev\.warp\.|com\.mitchellh\.ghostty|alacritty|net\.kovidgoyal\.kitty|co\.zeit\.hyper|com\.github\.wez\.wezterm|com\.latenightsw\.ScriptDebugger/i

/**
 * The environment `macctl serve` starts with in each mode. «Automático» also lets it type into a password field the
 * steps Faro marked `secret` (a text she gave, or her Cofre's password): the helper refuses any other.
 */
export function macctlEnv(mode: Autonomy): Record<string, string> {
  const lang = { MACCTL_LANG: language().lang }
  return mode === 'auto' ? { ...lang, MACCTL_DENY: DENY_AUTO.join(','), MACCTL_ALLOW_RUNNERS: '1', MACCTL_SECURE_TYPING: '1' } : { ...lang, MACCTL_DENY: DENY.join(','), MACCTL_SECURE_TYPING: '1' }
}

/**
 * Apps where a click or a keystroke can send, delete, buy or publish as the person: acting there is tier 2 whatever
 * the agent declares (even organizing), so «Pregúntame antes» asks; «Automático» does not (only money and Faro's
 * secrets are asked there). Her browsers are here because every site in them is signed in.
 */
const SENSITIVE =
  /^(ch\.protonmail\.desktop|me\.proton\.mail|com\.apple\.(mail|MobileSMS|finder|iChat|FaceTime|shortcuts|Console|dt\.Xcode|Safari|SafariTechnologyPreview|AppStore|systempreferences|Settings)|net\.whatsapp|ru\.keepcoder\.Telegram|com\.tinyspeck\.slackmacgap|com\.hnc\.Discord|org\.whispersystems|com\.microsoft\.(Outlook|VSCode|edgemac|teams)|com\.todesktop|com\.anthropic|com\.openai|com\.google\.Chrome|org\.chromium|org\.mozilla\.(firefox|thunderbird)|company\.thebrowser|com\.brave\.Browser|com\.operasoftware|com\.vivaldi|app\.zen-browser|com\.kagi\.kagimacOS|ai\.perplexity|com\.readdle\.Spark|com\.mimestream|us\.zoom|com\.tencent\.xinWeChat|jp\.naver\.line|com\.facebook\.archon)/i
const SENSITIVE_NAMES =
  /^(mail|correo|proton mail|protonmail|messages|mensajes|finder|whatsapp|telegram|slack|discord|signal|outlook|facetime|shortcuts|atajos|console|consola|xcode|visual studio code|code|cursor|claude|chatgpt|safari|(google )?chrome|chromium|firefox|arc|dia|brave( browser)?|(microsoft )?edge|opera|vivaldi|zen( browser)?|orion|comet|app store|spark|mimestream|thunderbird|(microsoft )?teams|zoom|wechat|line|messenger|system settings|ajustes del sistema|configuraci[oó]n del sistema)$/i

/** Where installed apps live. An app is named by its name or bundle id, or by a path inside one of these. */
export function appFolders(home = homedir()): string[] {
  return ['/Applications', '/System/Applications', join(home, 'Applications'), '/System/Library/CoreServices', '/System/Volumes/Preboot/Cryptexes/App/System/Applications']
}

/**
 * The `app` an agent names. A path is accepted only for a bundle installed in the standard application folders
 * (resolved through links): anything the shell box can write (its work folder, the temp folders) would otherwise be
 * launched by the helper outside the box, as the person.
 */
export function checkApp(app: unknown, home = homedir()): string | undefined {
  if (app === undefined || app === null || app === '') return undefined
  const a = String(app).trim()
  if (!/[/~]|^file:/i.test(a)) return a
  const path = resolve(a.replace(/^file:\/\//i, '').replace(/^~(?=$|\/)/, home))
  let real: string
  try {
    real = realpathSync(path)
  } catch {
    real = ''
  }
  const inside = (dir: string) => {
    let root = dir
    try {
      root = realpathSync(dir)
    } catch {}
    return real.startsWith(root.endsWith(sep) ? root : root + sep)
  }
  if (!real || !/\.app$/i.test(real) || !appFolders(home).some(inside)) {
    throw new ToolError('Solo uso apps instaladas: nómbrala por su nombre («Notas») o su bundle id. Una ruta solo vale dentro de /Applications, /System/Applications o ~/Applications; nunca abro un programa de una carpeta de trabajo.')
  }
  return a
}

/** Any `app` in a request to the helper passes checkApp first. */
function withApp(args: Record<string, unknown>): Record<string, unknown> {
  if ('app' in args) checkApp(args.app)
  return args
}

export function sensitiveApp(app: string | undefined) {
  if (!app) return false
  return SENSITIVE.test(app) || SENSITIVE_NAMES.test(app.trim())
}

/**
 * Whether Faro.app is still the folders it was opened from, right before the helper is launched from there. The desktop
 * checks that every few seconds and before the helpers it launches itself, but this one is launched here: a swap of the
 * whole bundle by renames (which the files watch does not see) could otherwise be run for up to those seconds. The
 * desktop hands over what it recorded (FARO_APP_PLACE, shared/app-place.ts); a mismatch is told to it (it refuses as
 * for its own check) and the helper is not started. Without that record (development, tests) nothing is checked.
 */
export { appInPlace }

const APP_SWAPPED = 'No inicio el control de la Mac: la carpeta de Faro.app ya no es con la que se abrió Faro (otra copia ocupa su sitio). Faro lo está comprobando.'

export function macctlPath(): string | undefined {
  const candidates = [
    process.env.FARO_MACCTL,
    resolve(import.meta.dirname, '../../../native/macctl/bin/macctl'),
    resolve(import.meta.dirname, '../../native/macctl/bin/macctl'),
    resolve(process.cwd(), 'native/macctl/bin/macctl'),
    resolve(process.cwd(), '../native/macctl/bin/macctl'),
  ].filter(Boolean) as string[]
  return candidates.find((p) => existsSync(p))
}

/** Both permissions as macOS answers them now, and whose they are (the app the person must switch on). */
export interface MacAccessStatus {
  /** False where there is no helper (not a Mac, or macctl not built): nothing to grant there. */
  available: boolean
  accessibility: boolean
  screenRecording: boolean
  responsible: MacResponsible | null
}

/**
 * A fresh reading for «Acceso a tu Mac» on any device (the iPhone shows where it stands and says it is done on the
 * Mac): a new helper process, which gets macOS's current answer (a running one keeps the Screen Recording answer it
 * started with). Never prompts. A grant the resident engine has not seen yet retires it, so the next step sees it.
 */
export function macAccessStatus(bin = macctlPath()): Promise<MacAccessStatus> {
  const none: MacAccessStatus = { available: false, accessibility: false, screenRecording: false, responsible: null }
  if (!bin || !appInPlace()) return Promise.resolve(none)
  return new Promise((done) => {
    execFile(bin, ['permissions'], { timeout: 5000, encoding: 'utf8', env: childEnv() }, (err, stdout) => {
      try {
        if (err) throw err
        const j = JSON.parse(stdout)
        const status: MacAccessStatus = { available: true, accessibility: j.accessibility === true, screenRecording: j.screenRecording === true, responsible: j.responsible ?? null }
        noteMacAccess(status.accessibility)
        const seen = shared?.info
        if (seen && ((status.accessibility && seen.accessibility === false) || (status.screenRecording && seen.screenRecording === false))) shared?.retire()
        done(status)
      } catch {
        done(none)
      }
    })
  })
}

// ── The resident engine ──

export interface EngineEvent {
  event: string
  [key: string]: unknown
}

export class EngineError extends ToolError {
  readonly code: string
  readonly step?: number
  readonly done?: unknown[]
  /** Facts that go with the refusal (how much of a secret had been typed when it stopped: native/macctl Act.typeSecret). */
  readonly info?: Record<string, unknown>
  constructor(message: string, code: string, step?: number, done?: unknown[], info?: Record<string, unknown>) {
    super(message)
    this.code = code
    this.step = step
    this.done = done
    this.info = info
  }
}

interface Pending {
  proc: ChildProcess
  cmd: string
  timeoutMs: number
  resolve: (v: any) => void
  reject: (e: Error) => void
  /** Armed when the request reaches the front of the helper's queue. */
  timer?: NodeJS.Timeout
}

/** Whose permission macOS checks for the helper (native/macctl, MacCtlCore/Responsible.swift): Faro.app under Faro. */
export interface MacResponsible {
  name: string
  bundleId?: string | null
  path?: string
  adhoc?: boolean
}

/** What the helper said about itself when it started (its `ready` line). */
export interface MacEngineInfo {
  protectedAccess?: { installed: boolean; endpoint?: ProtectedEndpoint }
  accessibility?: boolean
  screenRecording?: boolean
  responsible?: MacResponsible | null
}

/**
 * One `macctl serve` process, started on first use and restarted if it dies or hangs (a request past its time
 * kills it, so the next one starts clean). Requests and replies are JSON lines; unsolicited lines are events
 * (cancelled, locked, unlocked, handback).
 *
 * The helper answers one request at a time, in order. A request's clock starts when it reaches the front of that
 * queue: a quick read queued behind a long action (another agent typing a page of text) neither times out for the
 * wait nor, timing out, kills the action in progress.
 */
export class MacEngine extends EventEmitter {
  private proc?: ChildProcess
  private pending = new Map<string, Pending>()
  private seq = 0
  /** Settings last sent to this process (sent again after a restart). */
  private configured?: string
  /** Start a fresh process once the current one is idle (after a permission changed: see retire()). */
  private retiring = false
  /** The current process's `ready` line. */
  info: MacEngineInfo = {}
  /** When the current process started (its Screen Recording answer is from then). */
  startedAt = 0
  /** How long a helper that did not answer gets to end after SIGTERM before it is killed (its own alarm ends it in two seconds). */
  killAfterMs = 2500
  /** Which process this is, counting from the first one (a new one knows nothing of what the last one was doing). */
  generation = 0
  /** The process that answers the next request: this one while it runs, else the one that request starts. */
  get numbering() {
    return this.running ? this.generation : this.generation + 1
  }

  /** Her mode, which the next process starts with (macctlEnv); the current one started with `startedMode`. */
  mode: Autonomy = 'ask'
  private startedMode?: Autonomy
  private startedLanguage?: string

  private bin: () => string | undefined
  private env: (mode: Autonomy) => Record<string, string>
  private args: string[]
  privateStatePath?: string
  lockPolicy?: 'background' | 'stop'

  constructor(bin: () => string | undefined = macctlPath, env: (mode: Autonomy) => Record<string, string> = macctlEnv, args: string[] = ['serve']) {
    super()
    this.bin = bin
    this.env = env
    this.args = args
  }

  /**
   * Follows her mode: the helper reads its deny list and whether it may type a password she gave once, when it starts
   * (Safety.deny in native/macctl), so a change of mode starts a new one. Back to «Pregúntame antes» (less allowed):
   * at once, even mid-step. To «Automático»: once nothing is in flight.
   */
  follow(mode: Autonomy) {
    this.mode = mode
    if (!this.running || (this.startedMode === mode && this.startedLanguage === language().lang)) return
    // A language change waits for the current action; it never cuts typing or narrows the mode.
    if (this.startedMode !== mode && mode === 'ask') this.stop()
    else this.retire()
  }

  get running() {
    return !!this.proc && this.proc.exitCode === null && this.proc.signalCode === null
  }

  private start(): ChildProcess {
    const bin = this.bin()
    if (!bin) throw new ToolError('El control de la Mac (macctl) no está instalado. Ejecuta native/macctl/build.sh.')
    if (!appInPlace()) throw new ToolError(APP_SWAPPED)
    const p = spawn(bin, this.args, { env: childEnv({ ...this.env(this.mode), ...(this.privateStatePath ? { MACCTL_PRIVATE_STATE_PATH: this.privateStatePath } : {}), ...(this.lockPolicy ? { MACCTL_LOCK_POLICY: this.lockPolicy } : {}) }), stdio: ['pipe', 'pipe', 'ignore'] })
    this.proc = p
    this.startedMode = this.mode
    this.startedLanguage = language().lang
    this.configured = undefined
    this.retiring = false
    this.info = {}
    this.startedAt = Date.now()
    this.generation++
    createInterface({ input: p.stdout! }).on('line', (line) => this.onLine(line))
    let ended = false
    const gone = () => {
      if (this.proc === p) this.proc = undefined
      this.failAll(p, new ToolError('El control de la Mac se reinició a mitad de la acción. Vuelve a leer la app antes de seguir.'))
      if (!ended) { ended = true; this.emit('exit') }
    }
    p.on('exit', gone)
    p.on('error', gone)
    p.stdin!.on('error', () => undefined)
    return p
  }

  private onLine(line: string) {
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (typeof msg?.event === 'string') {
      if (msg.event === 'ready') {
        this.info = { accessibility: msg.accessibility, screenRecording: msg.screenRecording, responsible: msg.responsible ?? null }
        if (typeof msg.protectedAccess?.installed === 'boolean') {
          const endpoint = msg.protectedAccess.endpoint
          this.info.protectedAccess = { installed: msg.protectedAccess.installed,
            ...(protectedEndpoint(endpoint, process.getuid?.() ?? -1) && endpoint.pid === this.proc?.pid ? { endpoint } : {}) }
        }
        if (this === shared && typeof msg.accessibility === 'boolean') noteMacAccess(msg.accessibility)
      }
      this.emit('event', msg as EngineEvent)
      return
    }
    const p = this.pending.get(String(msg?.id))
    if (!p) return
    clearTimeout(p.timer)
    this.pending.delete(String(msg.id))
    if (msg.ok) p.resolve(msg.result)
    else p.reject(new EngineError(String(msg.error ?? 'error'), String(msg.code ?? 'internal'), msg.step, msg.done, msg.info && typeof msg.info === 'object' ? msg.info : undefined))
    this.armHead(p.proc)
    if (this.retiring && this.proc === p.proc && !this.busy(p.proc)) this.stop()
  }

  private busy(proc: ChildProcess) {
    for (const p of this.pending.values()) if (p.proc === proc) return true
    return false
  }

  /** Starts the clock of the request at the front of this process's queue. */
  private armHead(proc: ChildProcess) {
    for (const [rid, p] of this.pending) {
      if (p.proc !== proc) continue
      p.timer ??= setTimeout(() => this.timedOut(rid), p.timeoutMs)
      return
    }
  }

  private timedOut(rid: string) {
    const p = this.pending.get(rid)
    if (!p) return
    this.pending.delete(rid)
    p.reject(new ToolError(`La app no respondió a tiempo (${p.cmd}). Reinicié el control de la Mac; vuelve a leer la app.`))
    // A hung app (or helper) must not hold the next request hostage: the next call starts a fresh one.
    if (this.proc === p.proc) this.proc = undefined
    // SIGTERM first: a paste in flight gives her clipboard back before the helper ends (it does within two seconds,
    // even with its main thread stuck); SIGKILL only for what has not ended by then.
    p.proc.kill('SIGTERM')
    const hard = setTimeout(() => p.proc.kill('SIGKILL'), this.killAfterMs)
    hard.unref()
    p.proc.once('exit', () => clearTimeout(hard))
  }

  private failAll(proc: ChildProcess, e: Error) {
    for (const [key, p] of this.pending) {
      if (p.proc !== proc) continue
      clearTimeout(p.timer)
      this.pending.delete(key)
      p.reject(e)
    }
  }

  /**
   * The next request gets a new process, once nothing is in flight. macOS gives a process its Screen Recording
   * answer when it starts, and the Esc watcher starts with the permission it finds: after a missing permission, a
   * grant made meanwhile is only seen by a new helper.
   */
  retire() {
    if (!this.running) return
    if (this.busy(this.proc!)) this.retiring = true
    else this.stop()
  }

  /** Stops the helper now if nothing is in flight (the next call starts a fresh one); false if it is busy. */
  restartIfIdle(): boolean {
    if (this.running && this.busy(this.proc!)) return false
    this.stop()
    return true
  }

  refreshProtectedInstallation(): boolean {
    if (process.platform !== 'darwin' || !this.running || !this.info.protectedAccess) return true
    const installed = existsSync('/Library/Application Support/Faro/LockedUse/FaroLockService')
    return installed === this.info.protectedAccess.installed || this.restartIfIdle()
  }

  /**
   * Seconds since HER last keyboard, mouse or trackpad input, as the helper tells it: its own keys and clicks are not
   * hers (native/macctl PresenceClock), which the system's idle time cannot tell. Null when it is not running or does
   * not answer within `waitMs` (a long action in front of the question): never starts a process for this.
   */
  herIdleSeconds(waitMs = 2000): Promise<number | null> | null {
    if (!this.running) return null
    let timer: NodeJS.Timeout | undefined
    const answer = this.call<{ userIdleSeconds?: unknown }>('status', {}, 10_000).then(
      (r) => (typeof r?.userIdleSeconds === 'number' && Number.isFinite(r.userIdleSeconds) && r.userIdleSeconds >= 0 ? r.userIdleSeconds : null),
      () => null,
    )
    return Promise.race([answer, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), waitMs)))]).finally(() => clearTimeout(timer))
  }

  /** Settings that survive restarts: sent once per process, and again when they change. */
  async configure(config: Record<string, unknown>) {
    const text = JSON.stringify(config)
    if (this.running && this.configured === text) return
    await this.call('config', config, 5000)
    this.configured = text
  }

  call<T = any>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<T> {
    // Live requests can preempt a queued capture. Carry the current policy with the request instead of
    // waiting behind that capture for a separate config command, including after a helper restart.
    if (this.lockPolicy && (cmd === 'live_capture' || cmd === 'live_input')) args = { ...args, lockPolicy: this.lockPolicy }
    let proc: ChildProcess
    try {
      proc = this.running ? this.proc! : this.start()
    } catch (e) {
      return Promise.reject(e)
    }
    const rid = `m${++this.seq}`
    return new Promise<T>((resolvePromise, reject) => {
      this.pending.set(rid, { proc, cmd, timeoutMs, resolve: resolvePromise, reject })
      this.armHead(proc)
      proc.stdin!.write(`${JSON.stringify({ id: rid, cmd, args })}\n`)
    })
  }

  /**
   * Stops a run's actions (handled ahead of the queue by the helper). Named by its session (its runId), only that run
   * stops, an act of it still waiting in the queue too; without one, whatever acted last.
   */
  cancel(reason: string, session?: string) {
    if (!this.running) return
    this.proc!.stdin!.write(`${JSON.stringify({ id: `c${++this.seq}`, cmd: 'cancel', args: { reason, ...(session ? { session } : {}) } })}\n`)
  }

  stop() {
    this.proc?.kill('SIGTERM')
    this.proc = undefined
  }
}

let shared: MacEngine | undefined
let wiredTo: MacEngine | undefined
// Her presence is told from Faro's own input by the helper that posts it (services/activity-signal.ts).
setHerIdleSource(() => (typeof shared?.herIdleSeconds === 'function' ? shared.herIdleSeconds() : null))

export function macEngine(): MacEngine {
  shared ??= new MacEngine()
  return shared
}

/** Tests swap the engine for a fake (a new engine starts with nobody driving the Mac). */
export function setMacEngine(engine: MacEngine | undefined) {
  shared = engine
  wiredTo = undefined
  turn = undefined
}

// ── One agent drives the Mac at a time ──

/** How long the Mac stays an agent's after its last step (the next step of a run usually follows within seconds). */
const TURN_IDLE_MS = 30_000
let turn: { key: string; agent: string; conversationId: string; until: number } | undefined
const turnWaiters = new Set<() => void>()
const waitingRuns = new Set<ToolContext>()
let humanStops = 0
const turnKey = (ctx: { agent: { id: string }; conversationId: string }) => `${ctx.agent.id}|${ctx.conversationId}`

function releaseTurn(key: string) {
  if (turn?.key !== key) return
  turn = undefined
  for (const w of [...turnWaiters]) w()
}

/**
 * Only one agent drives the Mac at a time (two would fight over the focus and click into each other's apps). The
 * next one waits its turn, never fails for it, and its result says it waited so it can tell the person. The turn
 * ends when the driver's run stops or ends, Esc, or after a short while without steps (the idle time counts from the
 * end of its call: while one runs, the Mac stays its own).
 */
async function takeTurn(ctx: ToolContext, holdMs = 0): Promise<string> {
  const key = turnKey(ctx)
  const stopAtStart = humanStops
  const checkStop = () => {
    if (ctx.signal?.aborted) throw ctx.signal.reason ?? new Error('Detenido')
    if (humanStops !== stopAtStart) throw new ToolError(sayx('computer.parasteElControl'))
  }
  const free = () => {
    if (!turn || turn.key === key || Date.now() > turn.until) return true
    try {
      if (typeof ctx.app.runtime?.isRunning === 'function' && !ctx.app.runtime.isRunning(turn.conversationId)) return true
    } catch {}
    return false
  }
  let note = ''
  if (!free()) {
    const other = turn!.agent
    const started = Date.now()
    const limit = Math.max(20_000, Number(ctx.app.db?.setting?.('tools.timeoutMs', 5 * 60_000) ?? 5 * 60_000) - 30_000)
    waitingRuns.add(ctx)
    try {
      while (!free()) {
        checkStop()
        if (Date.now() - started > limit) throw new ToolError(`${other} sigue usando la Mac. Espera un poco y vuelve a intentarlo; no hace falta preguntarle nada a tu persona.`)
        await new Promise<void>((done) => {
          const wake = () => {
            clearTimeout(timer)
            turnWaiters.delete(wake)
            ctx.signal?.removeEventListener('abort', wake)
            done()
          }
          const timer = setTimeout(wake, 500)
          turnWaiters.add(wake)
          ctx.signal?.addEventListener('abort', wake, { once: true })
        })
      }
      checkStop()
      note = `(Esperé ${Math.max(1, Math.round((Date.now() - started) / 1000))} s mi turno: ${other} estaba usando la Mac.)\n`
    } finally { waitingRuns.delete(ctx) }
  }
  // `holdMs`: the call this turn is for (it can run longer than the idle time: long typing, waits). Held for all of it,
  // else another conversation takes the Mac in the middle of it.
  turn = { key, agent: ctx.agent.name, conversationId: ctx.conversationId, until: Date.now() + holdMs + TURN_IDLE_MS }
  return note
}

/** Runs that are driving the Mac now: the Esc of the person stops exactly those. */
const drivers = new Map<string, { app: ToolContext['app']; conversationId: string; agentId: string; at: number }>()
/** A run's entry outlives its last step by the overlay's idle time; this is long past it. */
const DRIVER_TTL_MS = 15 * 60_000

function drive(ctx: ToolContext) {
  const now = Date.now()
  for (const [k, d] of drivers) if (now - d.at > DRIVER_TTL_MS) drivers.delete(k)
  drivers.set(ctx.runId, { app: ctx.app, conversationId: ctx.conversationId, agentId: ctx.agent.id, at: now })
}
/**
 * mac_handoff calls waiting for «Devolver el control»: she gave it back saying she finished (`returned`) or without
 * saying so (`released`), or Faro took it back because she was away from the Mac (`expired`).
 */
type HandbackOutcome = 'returned' | 'released' | 'expired'
const handbacks = new Map<string, Set<(outcome?: HandbackOutcome) => void>>()
const handoffOwners = new Map<string, string>()
type HandoffContext = { app: App; conversationId: string; agentId: string; reason: string; owner: string }
const handoffContexts = new Map<string, HandoffContext>()
/**
 * What a waiting mac_handoff asked of the helper, by its lease. Only that process knows she has the Mac (its panel, its
 * refusal of every agent): a new one (the old one stopped for a change of mode, hung, crashed) is asked again before
 * any agent's step reaches it (handoffsBack).
 */
type Asked = { ctx: ToolContext; reason: string; on: number; failures: number; again?: Promise<void> }
const asked = new Map<string, Asked>()

function resumeMacConversation(app: App, conversationId: string) {
  try {
    const row = app.db?.get?.<{ kind: string; tainted: number; incognito: number }>(
      'SELECT kind, tainted, incognito FROM conversations WHERE id = ?',
      conversationId,
    )
    if (app.runtime?.isRunning?.(conversationId)) return
    const code = givenFor(conversationId)?.surface === 'mac'
      ? ' Tu persona te dio el código (no lo ves): ponlo con mac_code en el campo del código.'
      : ''
    const note = `[Tu persona devolvió el control de la Mac.${code} Vuelve a leer la app con mac_ui antes de seguir.]`
    if (typeof app.runtime?.resume === 'function') {
      app.runtime.resume(conversationId, note, 'mac', !!row?.tainted, !!row?.incognito)
      return
    }
    if (typeof app.runtime?.enqueue === 'function') {
      app.runtime.enqueue(conversationId, {
        kind: 'resume',
        input: { text: note, source: 'mac', hidden: true },
        opts: { depth: 0, tainted: !!row?.tainted, incognito: !!row?.incognito },
      })
    }
  } catch {}
}

/** Every mac_handoff still active (waiting or held on the Mac panel) is held by the helper running now (three tries at most). */
async function handoffsBack(e: MacEngine): Promise<void> {
  for (const [owner, h] of asked) {
    const waiting = (handbacks.get(owner)?.size ?? 0) > 0
    const heldByOwner = nativeViewState(h.ctx.app).control?.handoffId === owner
    if ((!waiting && !heldByOwner) || h.ctx.signal?.aborted) { asked.delete(owner); continue }
    while (!(e.running && h.on === e.generation) && h.failures < 3 && asked.get(owner) === h) {
      h.again ??= callIn(h.ctx, e, 'handoff', { reason: h.reason, handoffId: owner, conversationId: h.ctx.conversationId }, 15_000)
        .then(() => { h.on = e.generation; h.failures = 0 }, () => { h.failures++ })
        .finally(() => { h.again = undefined })
      await h.again
    }
  }
}

function wire(engine: MacEngine) {
  if (wiredTo === engine) return
  wiredTo = engine
  // Her panel comes back with a new helper even when no agent is calling.
  engine.on('exit', () => { if (asked.size) void handoffsBack(engine).catch(() => undefined) })
  engine.on('event', (e: EngineEvent) => {
    if (e.event === 'cancelled') {
      if (e.reason === 'esc' || e.reason === 'button') {
        // Invalidate the existing queue before releasing its owner. A later request gets a fresh epoch.
        humanStops++
        const queued = [...waitingRuns]
        for (const ctx of queued) {
          launchedBy.delete(ctx.conversationId)
          ctx.app.runtime.stop(ctx.conversationId, 'her')
        }
        for (const wake of [...turnWaiters]) wake()
      }
      const session = typeof e.session === 'string' ? e.session : undefined
      const d = session ? drivers.get(session) : undefined
      if (!d) return
      drivers.delete(session!)
      releaseTurn(`${d.agentId}|${d.conversationId}`)
      if (e.reason === 'server') return
      // Her Esc is «hands off my Mac»: what the agent had opened stays as it is, hers now.
      launchedBy.delete(d.conversationId)
      // Esc (or «Parar»): the whole run stops now, not only the action in progress.
      d.app.activity.add(d.agentId, 'blocked', e.reason === 'locked' ? sayx('computer.seBloqueoLaPantalla') : sayx('computer.parasteElControl'))
      d.app.runtime.stop(d.conversationId, e.reason === 'locked' ? 'lock' : 'her')
    }
    if (e.event === 'hers') usedByHer(e.pid, e.launched)
    if (e.event === 'handback' && typeof e.handoffId === 'string') {
      const owner = e.handoffId
      for (const [conversation, id] of handoffOwners) if (id === owner) handoffOwners.delete(conversation)
      asked.delete(owner)
      const waiters = handbacks.get(owner)
      const waited = (waiters?.size ?? 0) > 0
      const ctxInfo = handoffContexts.get(owner)
      handoffContexts.delete(owner)
      for (const w of [...(waiters ?? [])]) w('returned')
      handbacks.delete(owner)
      if (ctxInfo) {
        const state = nativeViewState(ctxInfo.app)
        const ctrl = state.control
        const stillOurs = ctrl?.handoffId === owner || state.held === ctxInfo.conversationId
        const resumable = stillOurs && ctrl?.resumable === true && !waited
        if (stillOurs) setNativeControl(ctxInfo.app, undefined, { how: 'done' })
        clearThreadNotices(ctxInfo.app, `computer:${ctxInfo.conversationId}`)
        ctxInfo.app.db?.setSetting?.('computer.live.hold', null)
        if (resumable) {
          sheTookOver(ctxInfo.conversationId)
          resumeMacConversation(ctxInfo.app, ctxInfo.conversationId)
        }
      }
    }
  })
}

/** A failed step in the person's words, with the helper's code kept (callers decide on it, not on the text). */
export class MacToolError extends ToolError {
  readonly code: string
  /** In a batch, the step that failed (the ones before it were done). */
  readonly step?: number
  /** True when the failure came from a helper process restart (old AX numbers are invalid). */
  readonly restarted?: boolean
  /** True when the helper failed strictly because the target field did not take focus before anything was typed. */
  readonly focusLost?: boolean
  constructor(message: string, code: string, step?: number, opts?: { restarted?: boolean; focusLost?: boolean }) {
    super(message)
    this.code = code
    this.step = step
    this.restarted = opts?.restarted
    this.focusLost = opts?.focusLost
  }
}

const PERMISSION_CODES = new Set(['no_accessibility', 'no_screen_recording'])
/** How long one request to the person covers: within it, agents are told she was already asked. */
const ASKED_WINDOW_MS = 12 * 3_600_000
type PermissionCode = 'no_accessibility' | 'no_screen_recording'
let askedAt: Record<PermissionCode, number> = { no_accessibility: 0, no_screen_recording: 0 }
let announcedAt = 0
/** Where the last request is kept, so a restart of Faro does not ask her again (docs/auditoria-ui/05 A1). */
const ASKED_KEY = 'mac.accessAskedAt'
let askedLoaded = false

/** Settings, as tools see them (tests pass a stand-in without setSetting). */
type SettingsDb = { setting?: <T>(key: string, fallback: T) => T; setSetting?: (key: string, value: unknown) => void } | undefined

/** The requests made before this server started, once. */
function loadAsked(db: SettingsDb) {
  if (askedLoaded || !db?.setting) return
  askedLoaded = true
  try {
    const saved = db.setting<Partial<Record<PermissionCode, number>>>(ASKED_KEY, {}) ?? {}
    for (const code of ['no_accessibility', 'no_screen_recording'] as const) {
      const at = Number(saved[code])
      if (Number.isFinite(at) && at > askedAt[code] && at <= Date.now()) askedAt[code] = at
    }
  } catch {}
}

function saveAsked(db: SettingsDb) {
  try {
    db?.setSetting?.(ASKED_KEY, { ...askedAt })
  } catch {}
}

/** Tests start from a Mac nobody was asked about (and whose permission nobody knows yet). */
export function resetMacAccessNotices() {
  askedAt = { no_accessibility: 0, no_screen_recording: 0 }
  announcedAt = 0
  askedLoaded = false
  access = undefined
}

/**
 * What is known of Accessibility now, and since when: the helper's own answer when it starts, a fresh check
 * (macAccessStatus, which never prompts), a step it refused, or one that read an app.
 */
let access: { ok: boolean; at: number } | undefined
let checking = false
/** A known «missing» is checked again this often: she may switch it on in System Settings at any moment. */
const RECHECK_MS = 5 * 60_000

export function noteMacAccess(ok: boolean) {
  access = { ok, at: Date.now() }
}

function recheckAccess() {
  if (checking) return
  checking = true
  void macAccessStatus()
    .catch(() => undefined)
    .finally(() => (checking = false))
}

/** The line in the turn's <contexto> while Accessibility is missing (agents/prompt.ts contextBlock `macNote`). */
export const MAC_NOTE = 'Mac: falta Accesibilidad. Abrir apps sí funciona; leer y pulsar dentro, no. Ya se le pidió: no lo intentes ni lo pidas.'

/**
 * For an agent that can use the Mac, one line when Accessibility is known to be missing, so it loses no step on
 * mac_ui and asks her nothing again; nothing when it is there or unknown. Never prompts: a known «missing» (or a
 * request made before Faro restarted) is checked again in the background, for the next turn.
 */
export function macContextLine(app: { db?: SettingsDb } | undefined, agent: { tools?: readonly string[] } | undefined): string | undefined {
  if (!agent?.tools?.includes('mac')) return undefined
  const now = Date.now()
  if (access) {
    if (access.ok) return undefined
    if (now - access.at > RECHECK_MS) recheckAccess()
    return MAC_NOTE
  }
  loadAsked(app?.db)
  if (askedAt.no_accessibility && now - askedAt.no_accessibility < ASKED_WINDOW_MS) recheckAccess()
  return undefined
}

/** The app whose row in System Settings decides, as the person reads it in that list. */
function grantee(): string {
  return shared?.info.responsible?.name?.trim() || 'Faro'
}

const WHAT_STILL_WORKS =
  'Sin ese permiso sigue funcionando: abrir una app o traerla al frente (mac_open_app, con al_frente: true si tu persona quiere verla), ver qué apps hay abiertas (mac_apps), el navegador de Faro (browser_*, p. ej. la versión web de la app) y las conexiones propias de cada app (Telegram, correo, calendario… si están conectadas).'
/** The terminal and apps, as each mode has it (mac.ts shell_run). */
const TERMINAL_APPS = {
  ask: 'No intentes abrir ni controlar apps desde la terminal (open, osascript, lsregister): está bloqueado a propósito.',
  auto: 'En modo automático la terminal también abre apps (open -a) y las controla con osascript (la primera vez con cada app, macOS puede pedirle a tu persona que deje a Faro controlarla).',
}

/**
 * What the agent reads when macOS has not given Faro a permission: what still works, and what to ask the person,
 * once (Faro's notice, notify_user with a fixed subject). Every agent after that, for a while, hears she was asked.
 */
function permissionText(code: PermissionCode, db?: SettingsDb, auto = false): string {
  const who = grantee()
  const now = Date.now()
  loadAsked(db)
  const asked = now - askedAt[code] < ASKED_WINDOW_MS
  if (!asked) {
    askedAt[code] = now
    saveAsked(db)
  }
  const minutes = Math.max(1, Math.round((now - askedAt[code]) / 60_000))
  if (code === 'no_accessibility') {
    const ask = asked
      ? `Ya se le pidió a tu persona hace ${minutes} min: no se lo vuelvas a pedir ni lo reintentes. Sigue con lo que funciona; si todo depende de esto, díselo en una frase.`
      : `Pídeselo a tu persona UNA sola vez, con notify_user (asunto «acceso-mac», nivel resumen): título «Faro necesita acceso a tu Mac», texto «Para usar tus apps por ti: en tu Mac, abre Faro › Ajustes › Estado, pulsa «Dar acceso» y activa ${who} en la lista que se abre. Si ${who} ya aparece activado ahí, pulsa «Reparar» (o quítalo con − y vuelve a añadirlo).» Si te escribe desde el iPhone, dile que esto se hace en su Mac. Después sigue con lo que sí funciona y no reintentes mac_ui.`
    return `macOS no le da a «${who}» el permiso de Accesibilidad, así que no puedo leer ni pulsar nada dentro de las apps. ${WHAT_STILL_WORKS} ${TERMINAL_APPS[auto ? 'auto' : 'ask']} ${ask}`
  }
  const ask = asked
    ? `Ya se le pidió a tu persona hace ${minutes} min: no se lo vuelvas a pedir.`
    : `Si de verdad necesitas la captura, pídeselo a tu persona UNA sola vez con notify_user (asunto «acceso-mac», nivel resumen): «En tu Mac: Faro › Ajustes › Estado › Dar acceso, y activa ${who} en la lista de Grabación de pantalla».`
  return `macOS no le da a «${who}» el permiso de Grabación de pantalla: solo hace falta para capturas. Lee la app sin captura (mac_ui sin screenshot), que casi siempre basta. ${ask}`
}

/**
 * After a missing permission: the next request gets a new helper (a grant made meanwhile is then seen), and the
 * Mac's own window hears it (MacAccessMoment: «Faro quiere usar tus apps», at most every 10 minutes).
 */
function permissionMissing(code: string) {
  if (!PERMISSION_CODES.has(code)) return
  if (code === 'no_accessibility') noteMacAccess(false)
  shared?.retire()
  const now = Date.now()
  if (now - announcedAt < 10 * 60_000) return
  announcedAt = now
  try {
    bus.publish({ type: 'mac.access', missing: code === 'no_accessibility' ? 'accessibility' : 'screenRecording', app: grantee() })
  } catch {}
}

/** What the person sees when a step fails, in her words (the model reads it too). `db` keeps when she was asked. */
export function explain(e: unknown, db?: SettingsDb, auto = false): Error {
  if (!(e instanceof EngineError)) return e instanceof Error ? e : new Error(String(e))
  const step = e.step !== undefined ? `Paso ${e.step + 1}: ` : ''
  const done = e.done?.length ? ` (los ${e.done.length} pasos anteriores sí se hicieron)` : ''
  const say = (text: string, opts?: { restarted?: boolean; focusLost?: boolean }) => new MacToolError(`${step}${text}${done}`, e.code, e.step, opts)
  switch (e.code) {
    case 'no_accessibility':
    case 'no_screen_recording':
      permissionMissing(e.code)
      return say(permissionText(e.code, db, auto))
    case 'denied':
      if (/com\.faro\.|com\.github\.Electron/.test(e.message))
        return say('Esa es la propia Faro, que nunca se usa como app (sin app, es la que estaba al frente). Nombra la app con app («Notas», «Telegram»…).')
      // A terminal refused in «Automático»: the helper installed is older than the mode (it reads it when it starts).
      if (auto && RUNNERS.test(e.message))
        return say('El control de la Mac de este Faro todavía no puede usar terminales ni editores de scripts (hay que actualizarlo). Para comandos usa shell_run: en modo automático llega a toda la carpeta de tu persona y abre y controla apps.')
      if (BRIDGE_APP.test(e.message))
        return say('Esa es Proton Mail Bridge, cuya ventana muestra la contraseña del buzón: Faro nunca la lee ni la maneja. Para abrirla usa proton_connect con paso=abrir; la contraseña la pega tu persona en el formulario privado del chat (paso=clave).')
      if (auto)
        return say('Esa app o panel contiene credenciales o ajustes de seguridad. Para el encargo usa las herramientas del Cofre o la conexión autorizada de la app. Si necesita autenticación del sistema, tu persona la completa directamente en su Mac; nunca pidas su clave por chat ni intentes sortear el bloqueo con shell o portapapeles.')
      return say('Esa app (o ese panel de Ajustes) está protegida: Faro nunca la lee ni la usa: contraseñas, la seguridad de la Mac, la propia Faro o una terminal. Para comandos usa shell_run.')
    case 'secure_field':
      if (auto) return say(`${SECURE_AUTO} Si ya era eso, el control de la Mac de este Faro todavía no escribe en campos de contraseña (hay que actualizarlo): díselo en una frase.`)
      return say('Es un campo de contraseña: solo tu persona escribe ahí. Usa mac_handoff para pasarle el control.')
    case 'page_changed':
      return say(
        'No escribí la contraseña: justo antes de escribirla, ese campo ya no era el campo de contraseña de una página del sitio para el que se eligió la cuenta (la página cambió, el campo está en un marco dentro de la página de otro sitio o perdió el foco). Vuelve a leer la app con mac_ui y repite el paso; si vuelve a pasar, pásale el control a tu persona con mac_handoff.',
        { focusLost: /did not take the focus|no tom[oó] el foco|perdi[oó] el foco|hold the focus/i.test(e.message) },
      )
    case 'secret_interrupted':
      return say(interruptedText(e.info))
    case 'private_capture':
      if (/cannot tell which page/.test(e.message)) return say('Sin el permiso de Accesibilidad no puedo saber qué página muestra ese navegador (podría ser un gestor de contraseñas), así que no hago capturas de él.')
      return say(NO_PICTURE.private_capture)
    case 'private_window':
      return say('Esa app tiene una ventana con algo privado (una contraseña que escribió el Cofre, o algo que tecleó tu persona) de antes de que el control de la Mac se reiniciara, y ya no sé en qué campo está: no la leo hasta que esa ventana se cierre (o, si era una página, hasta que salga de ella). Sigue con otra cosa o pídele a tu persona que la cierre.')
    case 'private_field':
      return say('Ese campo tiene una contraseña que el Cofre escribió para tu persona: su texto no se copia, no se corta ni se busca. Ella puede hacerlo desde la vista en vivo.')
    case 'cancelled':
      return say('Tu persona paró el control de la Mac (Esc). No sigas usando la Mac en esta tarea; pregúntale qué prefiere.')
    case 'person_control':
      return say('Tu persona tiene el control de la Mac. Espera con mac_handoff o pregúntale en el chat si ya terminó.')
    case 'screen_locked':
      return say(`${afterStep(e)}${LOCKED_MAC}`)
    case 'protected_unavailable': {
      // The Mac is unlocked and the installed protection refused the step (native/macctl ProtectedAccess): not a lock.
      const reason = e.info?.reason
      return say(`${afterStep(e)}${reason === 'service' || reason === 'busy' || reason === 'grant' ? PROTECTED_REFUSED[reason] : PROTECTED_REFUSED.other}`)
    }
    case 'needs_foreground':
      return say('Ese paso necesita traer la app al frente un momento y tu persona está usando la Mac. Si de verdad hace falta, repítelo con foreground: true.')
    case 'ref_not_found':
      if (e.info?.restarted) return say('El control de la Mac se reinició desde tu última lectura de esa app, y los números [N] de antes ya no valen (ahora podrían ser otro control). Vuelve a leerla con mac_ui y usa los números nuevos.', { restarted: true })
      return say('Ese elemento ya no está (la interfaz cambió). Vuelve a leer la app con mac_ui y usa los números nuevos.')
    case 'app_not_found':
      return say(`No encuentro esa app: ${e.message}`)
    case 'invalid_argument':
      // ScreenCaptureKit sees no display at all: the screen is asleep or locked.
      if (/out of range \(0 display/.test(e.message)) return say(SCREEN_OFF)
      return say(e.message)
    case 'app_not_responding':
      return say('La app no responde ahora mismo. Espera un momento y vuelve a intentarlo.')
    case 'activation_failed':
      return say('No pude traer la app al frente (o tu persona cambió de app justo entonces), así que no se envió nada. Vuelve a mirar la app e inténtalo otra vez.')
    case 'cua_refused': {
      // Nothing was sent: the background route could not aim it at that one window safely (the driver's code).
      const why = typeof e.info?.refusalCode === 'string' && e.info.refusalCode
        ? e.info.refusalCode
        : /\(([a-z_]+):/.exec(e.message)?.[1]
      const base = `Ese paso no se envió: el control en segundo plano no pudo dirigirlo a esa ventana sin riesgo${why ? ` (${why})` : ''}. Vuelve a leer la app y hazlo sobre un elemento [N]; si de verdad hace falta, repítelo con foreground: true (trae la app al frente un momento).`
      const diag = formatCuaDiagnostics(e.info)
      return say(diag ? `${base} ${diag}` : base)
    }
    case 'no_window':
      return say('La app no tiene ninguna ventana que se pueda capturar (minimizada, en otro Escritorio o aún abriéndose). Tráela al frente con mac_open_app (al_frente: true) o lee su árbol con mac_ui.')
    case 'launch_failed':
      return say(`macOS no pudo abrir la app: ${e.message}`)
    default:
      if (e.info?.coveredBy || /covered by another app/i.test(e.message)) {
        return say(formatCoveredError(e.info))
      }
      if (/SCStreamErrorDomain -3811|-3811\)/.test(e.message)) return say(SCREEN_OFF)
      return say(e.message)
  }
}

type OcclusionSummary = { coveringLabel?: string; targetState?: string; targetName?: string; obscuredState: boolean }

/**
 * Which app covers the target, and the target window's state, from the helper's diagnosis. Only the covering app's
 * name and whether it floats: the covering window is always another app's, and its title is whatever that app shows
 * (a private page, a mail subject, a code), which the agent did not ask to read and which reading that app would need
 * her approval for. An older helper may still send it: it is never used.
 */
function summarizeOcclusion(info: Record<string, unknown> | undefined): OcclusionSummary {
  const cover = info?.coveredBy && typeof info.coveredBy === 'object' ? (info.coveredBy as Record<string, unknown>) : undefined
  const target = info?.target && typeof info.target === 'object' ? (info.target as Record<string, unknown>) : undefined
  let coveringLabel: string | undefined
  if (cover) {
    const app = typeof cover.app === 'string' && cover.app ? cover.app : typeof cover.bundleId === 'string' && cover.bundleId ? cover.bundleId : 'otra app'
    const overlay = cover.isOverlay === true || (typeof cover.layer === 'number' && cover.layer > 0)
    coveringLabel = `${app}${overlay ? ' (ventana flotante)' : ''}`
  }
  const targetName = target
    ? (typeof target.app === 'string' && target.app ? target.app : typeof target.bundleId === 'string' && target.bundleId ? target.bundleId : undefined)
    : undefined
  let targetState: string | undefined
  let obscuredState = false
  if (target) {
    if (target.minimized === true) { targetState = 'minimizada'; obscuredState = true }
    else if (target.hidden === true) { targetState = 'oculta'; obscuredState = true }
    else if (target.onScreen === false) { targetState = 'no visible en pantalla (otro escritorio o sin ventana)'; obscuredState = true }
    else if (target.frontmost === false) targetState = 'en segundo plano'
    else if (target.frontmost === true) targetState = 'al frente'
  }
  return { coveringLabel, targetState, targetName, obscuredState }
}

function formatCuaDiagnostics(info: Record<string, unknown> | undefined): string {
  if (!info) return ''
  const { coveringLabel, targetState, targetName, obscuredState } = summarizeOcclusion(info)
  const parts: string[] = []
  if (obscuredState) {
    parts.push(`La ventana${targetName ? ` de ${targetName}` : ''} está ${targetState}; ábrela o tráela al frente con mac_open_app.`)
  } else if (targetName) {
    parts.push(`Objetivo: ${targetName}${targetState ? ` (${targetState})` : ''}.`)
  }
  if (coveringLabel) parts.push(`Quedó tapado por ${coveringLabel}.`)
  if (info.userActive === true) parts.push('Tu persona está usando la Mac ahora mismo, así que no se forzó el foco al frente.')
  return parts.join(' ')
}

/** A covered point, said from the helper's diagnosis only: its message may carry the covering window's title. */
function formatCoveredError(info: Record<string, unknown> | undefined): string {
  const { coveringLabel, targetState, targetName } = summarizeOcclusion(info)
  const cover = coveringLabel ?? 'otra app'
  const targetPart = targetName ? ` mientras ${targetName} está ${targetState ?? 'detrás'}` : targetState ? ` (ventana objetivo ${targetState})` : ''
  const activeNote = info?.userActive === true ? ' Tu persona está usando la Mac ahora mismo, así que no se forzó el foco.' : ''
  return `El punto quedó tapado por ${cover}${targetPart}.${activeNote} Vuelve a leer la app con mac_ui y actúa sobre un elemento [N], o usa foreground: true cuando tu persona no esté escribiendo.`
}

/**
 * What the agent hears when a secret stopped being typed half way (the helper types it a character at a time and
 * stops as soon as its field is no longer where the keys land: native/macctl SecretTyping): how much went out, how
 * much of it the field is known to hold, and what to tell her. Nothing here says more than the helper could check.
 */
function interruptedText(info: Record<string, unknown> | undefined): string {
  const sent = Number(info?.sent) || 0
  const of = Number(info?.of) || 0
  const landed = typeof info?.landed === 'number' ? info.landed : undefined
  const loose = landed === undefined ? sent : Math.max(0, sent - landed)
  const hers = 'si hay que entrar, que la escriba ella (mac_handoff, se acepta ahora).'
  const start = `Dejé de escribir la contraseña a medias, cuando se habían enviado ${sent} de sus ${of} caracteres`
  // The field kept the focus and did not grow: it took the character its own way (a length it cuts at, a format).
  if (info?.focused === true && landed !== undefined)
    return `${start}: el campo seguía con el foco pero dejó de crecer con lo que se le escribía (un tope de longitud, o cambia lo que recibe), así que no puedo comprobar qué contiene. Nada salió del campo: no hace falta cambiar la contraseña. No lo reintentes ahí; ${hers}`
  const why = `${start}: su campo dejó de ser donde caen las teclas (perdió el foco, o dejó de ser el campo de contraseña de esa página).`
  if (landed === undefined)
    return `${why} Ese campo no dice cuánto contiene, así que no sé cuántos de esos ${sent} quedaron en él y cuántos cayeron en otra parte (otro campo, que sí se lee o se envía). Díselo a tu persona tal cual y recomiéndale cambiar esa contraseña. No lo reintentes ahí; ${hers}`
  if (loose)
    return `${why} De ellos, ${landed} quedaron en el campo y ${loose} ${loose === 1 ? 'pudo caer' : 'pudieron caer'} en otra parte de esa página o de esa app (otro campo, que sí se lee o se envía). Díselo a tu persona tal cual y recomiéndale cambiar esa contraseña: parte de ella pudo quedar a la vista. No lo reintentes ahí; ${hers}`
  return `${why} Los ${landed} quedaron en el campo; ninguno fue a otra parte, y no hace falta cambiar la contraseña. No lo reintentes a ciegas: vuelve a leer la app con mac_ui y, si se repite, ${hers}`
}

/** Why there is no picture of a window, as the agent reads it. */
const NO_PICTURE = {
  vault: 'No hago capturas de esta ventana: muestra un gestor de contraseñas de tu persona. Ahí solo hay lectura en texto (mac_ui, sin screenshot), con lo que puede ser un secreto oculto; sus elementos [N] se usan igual.',
  private_capture:
    'No hago capturas de esta app ahora: una de sus ventanas guarda algo privado (una contraseña que acaba de escribir el Cofre, o algo que tecleó tu persona). Léela en texto con mac_ui, sin screenshot; las capturas vuelven cuando esa página o esa ventana ya no esté.',
} as const
type NoPicture = keyof typeof NO_PICTURE

const SCREEN_OFF =
  'La pantalla de la Mac está apagada o bloqueada: ahora no hay nada que capturar. No repitas capturas; usa el navegador interno o una conexión en segundo plano. Si mac_ui devuelve screen_locked, pide que tu persona desbloquee la Mac directamente y confirme; nunca solicites la clave por chat ni intentes eludir el bloqueo.'

/**
 * The protection refused the step in its check after the step ran (macctl `info.afterStep`): it was done or partly
 * done, and only its result is not given.
 */
const afterStep = (e: EngineError) =>
  e.info?.afterStep === true ? 'Este paso llegó a hacerse, pero el acceso protegido se detuvo antes de dar su resultado: mira cómo quedó la app antes de repetirlo. ' : ''

/** Why the installed protected access refused a step on an unlocked Mac (macctl `info.reason`), as the agent reads it. */
const PROTECTED_REFUSED = {
  service:
    'La Mac no está bloqueada: el acceso protegido instalado en ella no responde (Faro no puede comprobar su servicio) y, mientras siga así, sus apps no se pueden usar. Se arregla en la Mac, en Faro › Ajustes › Esta Mac: quitar la protección y volver a instalarla. Mientras, sigue con el navegador interno o las conexiones.',
  busy: 'La Mac no está bloqueada, pero el acceso protegido aún no ha terminado de liberarla tras una tarea protegida. Vuelve a intentarlo en un momento; mientras, sigue con el navegador interno o las conexiones.',
  grant:
    'La Mac no está bloqueada, pero la app de Faro no autorizó este paso del acceso protegido. Si se repite, reiniciar Faro vuelve a conectarla con el control de la Mac.',
  other: 'La Mac no está bloqueada, pero el acceso protegido instalado no autorizó este paso. Su estado está en la Mac, en Faro › Ajustes › Esta Mac.',
} as const

const LOCKED_MAC =
  'La sesión de la Mac está bloqueada. El acceso protegido no está disponible para este paso. Conserva el encargo y continúa lo que permita el navegador interno o una conexión en segundo plano. Traer la app al frente, cambiar permisos o repetir clics no resuelve este estado. Si el paso depende de la app nativa, tu persona debe desbloquear la Mac directamente; si ya se lo pediste, espera su confirmación. Nunca pidas su clave por chat ni intentes introducirla por shell, portapapeles o loginwindow.'

interface Shot {
  origin: { x: number; y: number }
  scale: number
  /** Vertical pixels per point when it differs from `scale` by rounding. */
  scaleY: number
  /** The whole screen (mac_screenshot without app): its pixels are screen points whatever app a step names. */
  screen: boolean
  /** What it pictured, as said to the model. */
  name?: string
  /** The window captured, where it was: a step from its pixels is not clicked once it moved (native/macctl Act.run). */
  window?: { id: number; x: number; y: number }
}
/** Last screenshot of each app per conversation: x/y given by the model are pixels of that image. */
const shots = new Map<string, Shot>()
/** The last image of the Mac each conversation was given, whatever it pictured. */
const latestShot = new Map<string, Shot>()
const shotKey = (ctx: ToolContext, app: string | undefined) => `${ctx.conversationId}|${(app ?? '').trim().toLowerCase()}`

function rememberShot(ctx: ToolContext, app: string | undefined, info: any, screen = false) {
  if (!info?.origin || !(Number(info.scale) > 0)) return
  const scale = Number(info.scale)
  const origin = { x: Number(info.origin.x), y: Number(info.origin.y) }
  const name = app ?? (typeof info.name === 'string' ? info.name : undefined)
  const shot: Shot = { origin, scale, scaleY: Number(info.scaleY) > 0 ? Number(info.scaleY) : scale, screen, name, ...(!screen && Number.isInteger(info.windowId) ? { window: { id: info.windowId, ...origin } } : {}) }
  shots.set(shotKey(ctx, app), shot)
  if (typeof info.bundleId === 'string') shots.set(shotKey(ctx, info.bundleId), shot)
  if (!app && typeof info.name === 'string') shots.set(shotKey(ctx, info.name), shot)
  latestShot.delete(ctx.conversationId)
  latestShot.set(ctx.conversationId, shot)
  if (shots.size > 400) shots.delete(shots.keys().next().value!)
  if (latestShot.size > 200) latestShot.delete(latestShot.keys().next().value!)
}

/**
 * Image pixels → screen points, through the image they were read from: the app's last capture, unless the
 * conversation has been given a later picture of the whole screen since (screen pixels are screen points for any
 * app). A later picture of another app's window does not change it: the step names this app, and its own capture
 * still places them (macctl presses nothing if that window moved since: `pictured`).
 */
export function toScreen(ctx: ToolContext, app: string | undefined, x: number, y: number) {
  const own = shots.get(shotKey(ctx, app))
  const last = latestShot.get(ctx.conversationId)
  let s = own
  if (last && last !== own && last.screen) s = last
  if (!s) throw new ToolError('Las coordenadas x/y son píxeles de una captura: primero mira la app con mac_ui (screenshot: true) o mac_screenshot. Mejor aún, usa el número [N] del elemento.')
  return { x: Math.round((s.origin.x + Number(x) / s.scale) * 10) / 10, y: Math.round((s.origin.y + Number(y) / s.scaleY) * 10) / 10, ...(s.window ? { pictured: s.window } : {}) }
}

async function engine(ctx: ToolContext): Promise<MacEngine> {
  const e = macEngine()
  if (!e.refreshProtectedInstallation()) throw new ToolError('El acceso protegido cambió mientras la Mac estaba ocupada. Espera a que termine la acción y vuelve a leer la app.')
  if (ctx.app.options?.dataDir) e.privateStatePath = join(ctx.app.options.dataDir, 'native-private-windows.json')
  wire(e)
  // The helper's deny list and password typing follow her mode: a change of mode starts a new one.
  e.follow(autonomyOf(ctx.app))
  const whileLocked = ctx.app.db?.setting?.<string>('mac.whileLocked', 'background') === 'stop' ? 'stop' : 'background'
  e.lockPolicy = whileLocked
  await e.configure({ lockPolicy: whileLocked }).catch((err) => {
    throw explain(err, ctx.app.db, autoMode(ctx))
  })
  return e
}

/**
 * A call that acts: in this agent's turn at the Mac (waiting for another agent's turn to end first; `said.waited`
 * says so), registered as this run's, stopped if the run stops.
 */
/**
 * The app each conversation last worked in. A step that names no app runs in the one in front, which is usually Faro
 * itself (never used as an app): then it runs in the app the conversation was using instead of failing.
 */
const lastApps = new Map<string, string>()
const FARO_APP = /com\.faro\.|com\.github\.Electron/

/**
 * The apps each conversation's agent started itself (the helper says `launched` when a step found the app closed
 * and opened it), by bundle id, each with the name the agent calls it and which process that was (its pid and when it
 * was launched, as the helper says them): when its work there ends they are put away again (tidyMac). An app she
 * already had open is never in here, and one she asked to see (mac_open_app with al_frente) leaves it: that one is hers.
 */
const launchedBy = new Map<string, Map<string, Launched>>()
interface Launched {
  name: string
  pid?: number
  launchedAt?: number
}

/**
 * She brought this process to the front by her own hand (the helper's `hers` event, from every helper that runs): the
 * app is hers from then on and is no longer put away. The server keeps this, not the helper, so what she did survives
 * the helper being restarted (a change of mode, a hung request): only what she does between one helper and the next
 * is not seen.
 */
function usedByHer(pid: unknown, launched: unknown) {
  if (!Number.isInteger(pid) || typeof launched !== 'number') return
  for (const [conversation, mine] of launchedBy) {
    for (const [bundle, l] of mine) if (l.pid === pid && l.launchedAt !== undefined && Math.abs(l.launchedAt - launched) < 1) mine.delete(bundle)
    if (!mine.size) launchedBy.delete(conversation)
  }
}

function noteLaunched(ctx: ToolContext, args: Record<string, unknown>, r: any) {
  let bundle = r?.bundleId ?? r?.app?.bundleId ?? r?.state?.app?.bundleId
  // An app another conversation started, now used by this one: it is in use here, so it is no longer put away when
  // that other work ends. With «al frente» it is hers; otherwise this conversation takes it over (and puts it away).
  // A result that does not say the bundle is matched by the name the step used.
  const named = typeof args.app === 'string' ? args.app.trim().toLowerCase() : ''
  let inherited: Launched | undefined
  for (const [other, theirs] of launchedBy) {
    if (other === ctx.conversationId) continue
    for (const [key, l] of [...theirs]) {
      if (!(key === bundle || (named && (key.toLowerCase() === named || l.name.toLowerCase() === named)))) continue
      inherited ??= l
      bundle = typeof bundle === 'string' && bundle ? bundle : key
      theirs.delete(key)
    }
    if (!theirs.size) launchedBy.delete(other)
  }
  if (typeof bundle !== 'string' || !bundle) return
  if (args.activate === true) launchedBy.get(ctx.conversationId)?.delete(bundle)
  else if (inherited && r?.launched !== true && !launchedBy.get(ctx.conversationId)?.has(bundle)) {
    const mine = launchedBy.get(ctx.conversationId) ?? new Map<string, Launched>()
    launchedBy.delete(ctx.conversationId)
    launchedBy.set(ctx.conversationId, mine.set(bundle, inherited))
  } else if (r?.launched === true) {
    const mine = launchedBy.get(ctx.conversationId) ?? new Map<string, Launched>()
    const pid = r.pid ?? r.app?.pid
    const process = Number.isInteger(pid) && typeof r.launchedAt === 'number' ? { pid, launchedAt: r.launchedAt } : {}
    launchedBy.delete(ctx.conversationId)
    launchedBy.set(ctx.conversationId, mine.set(bundle, { name: typeof args.app === 'string' && args.app.trim() ? args.app.trim() : bundle, ...process }))
    if (launchedBy.size > 500) launchedBy.delete(launchedBy.keys().next().value!)
  }
}

/** How long an app Faro opened has to quit by itself before it is hidden instead (it may be asking about unsaved changes). */
const TIDY_QUIT_SECONDS = 3

/**
 * The work of a conversation's agent has ended (agents/runtime.ts): the Mac is left as she had it. «Faro está usando
 * tu Mac» goes at once, and each app the agent started itself is asked to quit, as ⌘Q would — never forced: one that
 * is still there after a moment (it asks about unsaved changes) is hidden instead. Only the very process the agent
 * started, and only while it is still Faro's: one she quit and opened again, one she has in front, and one she brought
 * in front herself meanwhile are left alone (native/macctl Commands.quit --tidy). Not while she holds the Mac or a
 * handoff of this conversation waits for her: then it is all still in use, and is put away when a later turn ends.
 */
export async function tidyMac(app: App, conversationId: string): Promise<void> {
  const e = shared
  if (!e?.running || nativeViewState(app).held || handoffOwners.has(conversationId)) return
  // A new turn of this conversation (her quick follow-up, a result that arrives) may begin during any wait below:
  // then the apps are in use again, and are put away when that one ends.
  const working = () => {
    try {
      return typeof app.runtime?.isRunning === 'function' && app.runtime.isRunning(conversationId)
    } catch {
      return false
    }
  }
  if (turn?.conversationId === conversationId) {
    releaseTurn(turn.key)
    await e.call('session', { op: 'end' }, 5000).catch(() => undefined)
    if (working()) return
  }
  const mine = launchedBy.get(conversationId)
  if (!mine?.size) return
  launchedBy.delete(conversationId)
  const pending = [...mine]
  for (const [i, [bundle, launched]] of pending.entries()) {
    if (working()) {
      // What is left goes back to the conversation, with whatever the new turn has started since.
      const back = launchedBy.get(conversationId) ?? new Map<string, Launched>()
      for (const [b, l] of pending.slice(i)) if (!back.has(b)) back.set(b, l)
      launchedBy.set(conversationId, back)
      return
    }
    const { pid, launchedAt } = launched
    await e.call('quit', { app: bundle, wait: TIDY_QUIT_SECONDS, tidy: true, ...(pid !== undefined ? { pid, launched: launchedAt } : {}) }, 15_000).catch(() => undefined)
  }
  // The window the conversation was working in is one of those: it has no picture of the Mac to show any more.
  const last = lastApps.get(conversationId)
  if (last !== undefined && (mine.has(last) || [...mine.values()].some((app) => app.name === last))) {
    lastApps.delete(conversationId)
    nativeViewState(app).targets.delete(conversationId)
  }
}

function noteApp(ctx: ToolContext, args: Record<string, unknown>, r: any) {
  noteLaunched(ctx, args, r)
  const named = typeof args.app === 'string' ? args.app.trim() : ''
  const app = named || (typeof r?.app?.bundleId === 'string' ? r.app.bundleId : '')
  if (!app || FARO_APP.test(app) || /^faro$/i.test(app)) return
  lastApps.delete(ctx.conversationId)
  lastApps.set(ctx.conversationId, app)
  const state = r?.state ?? r
  // One of her browsers (its pages are listed): a «Te toca» about a code in it is for a site, not for the app.
  const pages = Array.isArray(r?.pages) && r.pages.length ? r.pages : state?.pages
  if (r?.browser === true || r?.webContent === true || (Array.isArray(pages) && pages.length)) noteBrowser(ctx.conversationId, [app, r?.app?.name, r?.app?.bundleId, state?.app?.name, state?.app?.bundleId], pages)
  const views = nativeViewState(ctx.app).targets
  const prior = views.get(ctx.conversationId)
  const next = { ...(prior?.app === app ? prior : {}), app, ...(state?.app?.pid ? { pid: state.app.pid } : {}), ...(state?.frame ? { frame: state.frame } : {}), ...(Number.isInteger(state?.windowId ?? state?.screenshot?.windowId) ? { windowId: state.windowId ?? state.screenshot.windowId } : {}), ...(typeof state?.window === 'string' ? { title: state.window } : {}), paymentIntentId: ctx.paymentIntentId }
  // Polls may finish during another action in the same window. Preserve identity unless the target actually moved.
  if (!prior || JSON.stringify(prior) !== JSON.stringify(next)) views.set(ctx.conversationId, next)
  if (views.size > 500) views.delete(views.keys().next().value!)
  if (lastApps.size > 500) lastApps.delete(lastApps.keys().next().value!)
}

/** Faro was in front and the step named no app: the conversation's last app, if it had one. */
function instead(ctx: ToolContext, err: unknown, args: Record<string, unknown>): string | undefined {
  if (!(err instanceof EngineError) || err.code !== 'denied' || !FARO_APP.test(err.message) || args.app) return undefined
  return lastApps.get(ctx.conversationId)
}

/** One call to the helper; with Faro in front and no app named, once more in the conversation's last app. */
async function callIn<T>(ctx: ToolContext, e: MacEngine, cmd: string, args: Record<string, unknown>, timeoutMs: number): Promise<T> {
  // Only the resident action protocol consumes cursor ownership. Legacy CLI commands (apps/screenshot)
  // validate every field against their own schema and must not receive this transport metadata.
  if (cmd === 'act') args = { ...args, conversationId: ctx.conversationId }
  const { quiet, passive, ...sent } = args
  args = sent
  // The helper keeps one reading per app to say what changed. Where the last one was another conversation's (or the
  // server's own), this conversation has not seen it: it gets the whole interface.
  const diffs = cmd === 'state' || cmd === 'act'
  if (diffs && !args.full && !ownsReading(ctx, typeof args.app === 'string' ? args.app : lastApps.get(ctx.conversationId))) args = { ...args, full: true }
  // The helper answers one request at a time, in the order they came, and a read moves its baseline when it is
  // answered: a passive one sent now moves it before anything sent after it, however long it takes (a refusal may not
  // wait for it). Nobody owns the baseline from now on, by whichever of its names the app is asked for next (its name,
  // its bundle id); and a read sent before it that comes back after it does not take it back.
  const appKey = String(args.app ?? lastApps.get(ctx.conversationId) ?? '').toLowerCase()
  const sentAt = passivesSent
  if (diffs && passive && appKey) {
    passivesSent++
    for (const name of appNames.get(appKey) ?? [appKey]) {
      readings.set(name, '')
      lastPassive.delete(name)
      lastPassive.set(name, passivesSent)
    }
    while (lastPassive.size > 300) lastPassive.delete(lastPassive.keys().next().value!)
  }
  const noted = (r: any, asked: Record<string, unknown>, served: number) => {
    if (!diffs) return
    const apps = [asked.app, r?.app?.name, r?.app?.bundleId, r?.state?.app?.name, r?.state?.app?.bundleId]
    const names = sameApp(apps)
    const overtaken = names.some((name) => (lastPassive.get(name) ?? 0) > sentAt)
    // A read only the server made, right inside a conversation's own step, does not take its baseline away from it. A
    // passive one (words read for her codes) moved the helper's baseline to text no conversation saw: nobody owns it.
    for (const a of names) readings.set(a, passive || overtaken || (quiet && readings.get(a) !== ctx.conversationId) ? '' : ctx.conversationId)
    while (readings.size > 300) readings.delete(readings.keys().next().value!)
    // The numbers [N] this read handed the conversation are of this helper process (a new one numbers from 1 again).
    if (!passive && !quiet) {
      for (const a of apps) if (typeof a === 'string' && a) numbered.set(numberKey(ctx, a), served)
      while (numbered.size > 600) numbered.delete(numbered.keys().next().value!)
    }
  }
  return inProtectedScope(ctx, e, async metadata => {
  args = { ...args, ...metadata }
  const served = e.numbering
  if (served !== axNumbering) {
    axMemory.clear()
    axNumbering = served
  }
  const staleStep = staleNumber(ctx, served, cmd, args)
  if (staleStep !== undefined) throw new EngineError('the helper restarted since the elements were read', 'ref_not_found', staleStep, undefined, { restarted: true })
  try {
    const r = await e.call<T>(cmd, args, timeoutMs)
    // A passive read (words noted for her codes while something else is pictured) is not the app the conversation moved to.
    if (!passive) noteApp(ctx, args, r)
    noted(r, args, served)
    return r
  } catch (err) {
    const app = instead(ctx, err, args)
    if (!app) throw err
    const again = e.numbering
    const staleStep = staleNumber(ctx, again, cmd, { ...args, app })
    if (staleStep !== undefined) throw new EngineError('the helper restarted since the elements were read', 'ref_not_found', staleStep, undefined, { restarted: true })
    const r = await e.call<T>(cmd, { ...args, app }, timeoutMs)
    if (!passive) noteApp(ctx, { app }, r)
    noted(r, { app }, again)
    return r
  }
  })
}

/** Which helper process (MacEngine.generation) numbered the elements a conversation last read of each app. */
const numbered = new Map<string, number>()
const numberKey = (ctx: ToolContext, app: string) => `${ctx.conversationId}|${app.toLowerCase()}`

/**
 * The step (0 for a describe) that names an element [N] the conversation read from a helper process that is not the
 * one that would answer now: the registry of numbers lives in one process and starts again at 1 in the next, where
 * the same number is whatever control the next read numbered so. Undefined when nothing of the kind is named.
 */
function staleNumber(ctx: ToolContext, served: number, cmd: string, args: Record<string, unknown>): number | undefined {
  const named = (v: unknown) => v !== undefined && v !== null && Number.isInteger(Number(v))
  let step: number | undefined
  if (cmd === 'describe' && named(args.element)) step = 0
  else if (cmd === 'act' && Array.isArray(args.steps)) {
    const i = args.steps.findIndex((s: any) => named(s?.element))
    if (i >= 0) step = i
  }
  if (step === undefined) return undefined
  const app = typeof args.app === 'string' && args.app ? args.app : lastApps.get(ctx.conversationId)
  const read = app ? numbered.get(numberKey(ctx, app)) : undefined
  return read !== undefined && read !== served ? step : undefined
}

/** Whose reading of each app (by name or bundle id) is the helper's last, the one the next «changes» are against: a conversation's, or '' for one only the server saw. */
const readings = new Map<string, string>()
/** How many passive reads were sent (callIn); and by each name of an app, which one was sent for it last: a read answered after one of them was sent never owns the baseline. */
let passivesSent = 0
const lastPassive = new Map<string, number>()
/**
 * Each name an app was asked for or answered with (lower case) → all of them: its name, its bundle id, the name the
 * agent gave it. A read of the app by one of them moves the baseline of all.
 */
const appNames = new Map<string, Set<string>>()
/** The names of one app, as one read gave them (sameApp): those known of it before with them. */
function sameApp(names: unknown[]): string[] {
  const group = new Set<string>()
  for (const n of names) {
    if (typeof n !== 'string' || !n) continue
    const name = n.toLowerCase()
    for (const known of appNames.get(name) ?? [name]) group.add(known)
  }
  // A group that keeps growing is no app's: it starts again from what this read said.
  if (group.size > 8) {
    group.clear()
    for (const n of names) if (typeof n === 'string' && n) group.add(n.toLowerCase())
  }
  for (const name of group) {
    appNames.delete(name)
    appNames.set(name, group)
  }
  while (appNames.size > 300) appNames.delete(appNames.keys().next().value!)
  return [...group]
}
const ownsReading = (ctx: ToolContext, app: string | undefined): boolean => !!app && readings.get(app.toLowerCase()) === ctx.conversationId

async function acting<T>(ctx: ToolContext, cmd: string, args: Record<string, unknown>, timeoutMs = 45_000, said: { waited?: string } = {}): Promise<T> {
  withApp(args)
  // A Stop that lands while this call is still preparing (the helper starting, the wait for the Mac's turn) has
  // already fired: a listener added after it never hears it, so it is looked at here, before anything is sent.
  const stopped = () => ctx.signal?.aborted ? (ctx.signal.reason ?? new Error('Detenido')) : undefined
  let early = stopped()
  if (early) throw early
  const e = await engine(ctx)
  if ((early = stopped())) throw early
  said.waited = await takeTurn(ctx, timeoutMs)
  const key = turnKey(ctx)
  if ((early = stopped())) {
    releaseTurn(key)
    throw early
  }
  drive(ctx)
  const onAbort = () => {
    // This run's, never another's that acted last (its act may still wait in the helper's queue).
    e.cancel('server', ctx.runId)
    releaseTurn(key)
  }
  ctx.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    if (nativeViewState(ctx.app).held) {
      await expireStaleMacHandoffs(ctx.app).catch(() => undefined)
    }
    await handoffsBack(e)
    const active = nativeViewState(ctx.app)
    const waitingHandoff = active.control?.reason === 'handoff' && !!active.control.handoffId && (handbacks.get(active.control.handoffId)?.size ?? 0) > 0
    if (active.held && !waitingHandoff) {
      throw new ToolError('Tu persona tiene el control de la Mac desde el chat. Espera a que lo devuelva.')
    }
    const r = await callIn<T>(ctx, e, cmd, { ...args, session: ctx.runId, agent: ctx.agent.name }, timeoutMs)
    if (cmd === 'act') noteMacAccess(true)
    return r
  } catch (err) {
    dropShotFile(args)
    throw explain(err, ctx.app.db, autoMode(ctx))
  } finally {
    ctx.signal?.removeEventListener('abort', onAbort)
    if (turn?.key === key) turn.until = Date.now() + TURN_IDLE_MS
  }
}

/** The helper may have written the picture it was asked for before the call failed or was refused: nobody will read it. */
function dropShotFile(args: Record<string, unknown>) {
  if (typeof args.out === 'string') rmSync(args.out, { force: true })
}

/** Reads change nothing: one that finds the app busy (launching, a modal opening) is tried once more. */
const READ_RETRY_MS = 800

async function reading<T>(ctx: ToolContext, cmd: string, args: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
  withApp(args)
  const privateRead = !['handoff', 'handoff_end', 'permissions', 'hello', 'status', 'ping'].includes(cmd)
  if (privateRead && nativeViewState(ctx.app).held) {
    await expireStaleMacHandoffs(ctx.app).catch(() => undefined)
    if (nativeViewState(ctx.app).held) {
      throw new ToolError('Tu persona tiene el control de la Mac. Espera a que lo devuelva antes de leer.')
    }
  }
  const revision = nativeViewState(ctx.app).revision
  const e = await engine(ctx)
  if (!e.info.protectedAccess?.installed) return readIn(ctx, e, cmd, args, timeoutMs, revision, privateRead)
  await takeTurn(ctx, timeoutMs)
  drive(ctx)
  const key = turnKey(ctx)
  try {
    return await readIn(ctx, e, cmd, args, timeoutMs, revision, privateRead)
  } finally {
    // Held for the whole read, then the idle time counts from its end, as after an action.
    if (turn?.key === key) turn.until = Date.now() + TURN_IDLE_MS
  }
}

async function readIn<T>(ctx: ToolContext, e: MacEngine, cmd: string, args: Record<string, unknown>, timeoutMs: number, revision: number, privateRead: boolean): Promise<T> {
  const read = (r: T) => {
    if (privateRead && (nativeViewState(ctx.app).held || nativeViewState(ctx.app).revision !== revision)) throw new ToolError('El control cambió mientras leía. No leo lo que escribe tu persona.')
    // An app's tree came back: Accessibility is there.
    if (cmd === 'state') noteMacAccess(true)
    return r
  }
  const auto = autoMode(ctx)
  if (privateRead) await handoffsBack(e)
  try {
    return read(await callIn<T>(ctx, e, cmd, args, timeoutMs))
  } catch (err) {
    if (!(err instanceof EngineError) || ctx.signal?.aborted) {
      dropShotFile(args)
      throw explain(err, ctx.app.db, auto)
    }
    if (err.code === 'no_screen_recording' && Date.now() - e.startedAt > 3000 && e.restartIfIdle()) {
      // macOS answered Screen Recording when this helper started; she may have granted it since: a new one knows.
      e = await engine(ctx)
    } else if (err.code === 'app_not_responding') {
      await new Promise((r) => setTimeout(r, READ_RETRY_MS))
    } else {
      dropShotFile(args)
      throw explain(err, ctx.app.db, auto)
    }
  }
  try {
    return read(await callIn<T>(ctx, e, cmd, args, timeoutMs))
  } catch (err) {
    dropShotFile(args)
    throw explain(err, ctx.app.db, auto)
  }
}

// ── What the model must not read back ──

const COFRE_MASK = `${HIDDEN} (oculta: la escribió el Cofre)`
/**
 * Her Cofre's passwords that mac_set_text wrote in each conversation, as what to look for. In memory only: never on
 * disk, never in a log, and a restart forgets them. They are taken out of everything a mac_* tool says in that
 * conversation from then on (cofreless): the app can show what its password field holds («mostrar contraseña»), put
 * it in its title or copy it into another field, and a reading would bring it back to the model. The helper does not
 * read that field nor picture that app meanwhile (native/macctl PrivateInput); this is for what gets past that.
 */
const cofreWrote = new Map<string, RegExp[]>()
/** A reading cuts a value at this many characters (native/macctl AXH.valueLimit). */
const SHOWN_VALUE = 200

/** The secret wherever a text says it: as it is, parted by spaces or hyphens it does not have, or without its own. */
function secretPattern(secret: string): RegExp | undefined {
  const chars = [...secret].filter((ch) => !/[\s-]/.test(ch))
  return chars.length ? new RegExp(chars.map((ch) => ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('[\\s-]*'), 'gu') : undefined
}

function rememberWritten(conversationId: string, secret: string) {
  const chars = [...secret]
  const patterns = [secretPattern(secret), chars.length > SHOWN_VALUE ? secretPattern(chars.slice(0, SHOWN_VALUE).join('')) : undefined].filter((p): p is RegExp => !!p)
  const known = cofreWrote.get(conversationId) ?? []
  cofreWrote.delete(conversationId)
  cofreWrote.set(conversationId, [...known, ...patterns.filter((p) => !known.some((k) => k.source === p.source))])
  if (cofreWrote.size > 500) cofreWrote.delete(cofreWrote.keys().next().value!)
}

const cofreless = (conversationId: string, text: string) => (cofreWrote.get(conversationId) ?? []).reduce((t, secret) => t.replace(secret, COFRE_MASK), text)

/** Every mac_* tool, with what the Cofre wrote taken out of all it says: its result, its card and its refusals. */
function withoutCofreSecrets<A>(tool: Tool<A>): Tool<A> {
  const failed = (ctx: ToolContext, e: unknown): never => {
    if (e instanceof Error && cofreless(ctx.conversationId, e.message) !== e.message) {
      e.message = cofreless(ctx.conversationId, e.message)
      if (e.stack) e.stack = cofreless(ctx.conversationId, e.stack)
    }
    throw e
  }
  const card = (ctx: ToolContext, a: Action): Action => ({ ...a, title: cofreless(ctx.conversationId, a.title), details: Object.fromEntries(Object.entries(a.details).map(([k, v]) => [k, cofreless(ctx.conversationId, v)])) })
  return {
    ...tool,
    describe(args, ctx) {
      try {
        const a = tool.describe(args, ctx)
        return a instanceof Promise ? a.then((judged) => card(ctx, judged), (e) => failed(ctx, e)) : card(ctx, a)
      } catch (e) {
        return failed(ctx, e)
      }
    },
    async run(args, ctx) {
      try {
        const r = await tool.run(args, ctx)
        // …and a code Faro put, however the app says it back (services/codes.ts withoutCodesPut).
        return { ...r, content: withoutCodesPut(ctx.conversationId, cofreless(ctx.conversationId, r.content), HIDDEN) }
      } catch (e) {
        return failed(ctx, e)
      }
    },
  }
}

/**
 * A page of the browser itself that lists her saved passwords, or a page of one of its extensions: which extension
 * is not known, and a password manager is one, so it is read as one.
 */
const BROWSER_VAULT = /^(?:[a-z][a-z0-9+.-]*-extension:\/\/|[a-z][a-z0-9+.-]*:\/\/password-manager$|about:logins$)/i
/** Whether a page is a password manager's, by where the helper says it is (native/macctl WebPage.place). */
export const vaultPlace = (place: unknown) => typeof place === 'string' && (vaultHost(place) || BROWSER_VAULT.test(place))
/** `pages`: the pages a reading or a step shows, as the helper lists them for one of her browsers. */
const onVault = (pages: unknown) => Array.isArray(pages) && pages.some(vaultPlace)

/** The address the browser's own filter is asked with: a password manager's (hideVaultSecrets hides only on one). */
const AS_VAULT = 'https://pass.proton.me/'
/** A line of a reading that is an element (native/macctl StateText.line): indent and diff mark, its number, role, the rest. */
const MAC_LINE = /^(\s*(?:[+~-] )?)\[(\d+)\] (\S+)(.*)$/
/** A page's own words among the elements: read as its text is, a line under the one before. */
const PAGE_TEXT = /^(StaticText|Heading)(:|$)/
/** A quote inside a name or a value, as the helper writes it, while the filter reads the line (it ends a name at a quote). */
const INNER_QUOTE = '\uE000'
/** A name or a value as the app has it, from how a line quotes it (native/macctl TreeText.quote). */
const unquoted = (s: string) => s.replace(/\\(.)/g, (_, ch: string) => (ch === 'n' ? '\n' : ch === 't' ? '\t' : ch))
const mName = (line: string) => line.match(/^[^"]*"([^"]*)"/)?.[1]?.trim()

/**
 * A reading of a password manager's page in one of her real browsers, as the model may have it: through the filter
 * Faro's own browser reads those pages with (tools/browser.ts hideVaultSecrets), which also keeps what it hid from
 * being typed later in this conversation. That filter reads a page as its words, a line each, and its elements as
 * `[eN] role "name" value="…"`; an app's reading is elements only, `[N] Role "name" value="…"`. So each element goes
 * as one the filter knows (every field's value hidden, whatever it looks like), and the page's own words (its static
 * texts) go before, as lines, for what stands under a caption («Contraseña») to be hidden as it is on a page.
 */
function hideVaultLines(text: string, conversationId: string): string {
  const lines = text.split('\n')
  const words: string[] = []
  const elements = lines.map((line, i) => {
    const m = line.match(MAC_LINE)
    if (!m) return { line }
    // `placeholder=` is not a word of the filter's outline (it would read it as a token of the page): `hint=` meanwhile.
    const rest = m[4]!.replaceAll('\\"', INNER_QUOTE).replace(' placeholder="', ' hint="')
    const said = PAGE_TEXT.test(m[3]!) ? rest.match(/^ "([^"]*)"/)?.[1] : undefined
    if (said) words.push(said)
    return { line: `${m[1]}[e${i}] ${m[3]}${rest}`, id: m[2]!, word: said ? words.length - 1 : undefined, value: rest.match(/ value="([^"]*)"/)?.[1], hint: rest.includes(' hint="') }
  })
  const hidden = hideVaultSecrets(AS_VAULT, [...words, ...elements.map((e) => e.line)].join('\n'), conversationId).split('\n')
  return elements
    .map((e, i) => {
      let line = hidden[words.length + i]!
      if (e.id === undefined) return line
      // Its own words, as the page's text had them hidden (under a caption, where the element alone says nothing).
      if (e.word !== undefined && hidden[e.word] !== words[e.word]) line = line.replace(/^([^"]*)"[^"]*"/, (_, lead: string) => `${lead}"${hidden[e.word!]}"`)
      // What the filter kept from being typed is the value as the line quotes it: as the app has it, too (unless it was a plain non-secret metadata field).
      const fieldName = mName(line)
      const plainLabel = !!fieldName && /^(?:buscar|search|filtrar|filter|t[ií]tulo|title|nombre|name|carpeta|folder|etiqueta|tag)$/i.test(fieldName)
      if (e.value?.includes('\\') || e.value?.includes(INNER_QUOTE)) {
        const rawVal = unquoted(e.value.replaceAll(INNER_QUOTE, '\\"'))
        if (!line.includes(` value="${e.value}"`) && (!plainLabel || /^(?=.*\p{L})(?=.*[\p{N}!#$%&*+=?@^_~"-]).{8,}$/u.test(rawVal) || /\d(?:[\s-]?\d){5,}/.test(rawVal))) {
          rememberMasked(conversationId, rawVal)
        }
      }
      return (e.hint ? line.replace(' hint="', ' placeholder="') : line).replace(`[e${i}]`, `[${e.id}]`).replaceAll(INNER_QUOTE, '\\"')
    })
    .join('\n')
}

/** Forgets a picture the helper wrote without reading it. */
function dropImage(info: any) {
  if (info?.path) rmSync(info.path, { force: true })
}

/**
 * A reading as the model may have it. On a password manager's page in one of her browsers: the page's words with what
 * may be a secret hidden, and no picture (one the helper took is deleted unread); `noPicture` says why there is none.
 */
function readable(ctx: ToolContext, st: any, pages: unknown = st?.pages): any {
  if (!st) return st
  const refused: NoPicture | undefined = st.captureRefused ? 'private_capture' : undefined
  if (!onVault(pages)) return refused ? { ...st, noPicture: refused } : st
  const hide = <T,>(part: T) => (typeof part === 'string' ? (hideVaultLines(part, ctx.conversationId) as T) : part)
  dropImage(st.screenshot)
  const { screenshot, ...rest } = st
  const windows = Array.isArray(st.windows) ? st.windows.map((w: any) => ({ ...w, title: hide(w?.title) })) : st.windows
  return { ...rest, text: hide(st.text), diff: hide(st.diff), focused: hide(st.focused), window: hide(st.window), windows, vault: (pages as unknown[]).find(vaultPlace), ...(screenshot || refused ? { noPicture: 'vault' satisfies NoPicture } : {}) }
}

/** Where the banners of her messages and her mail show up on screen: what they say reached her, as in the app itself. */
const NOTIFICATION_CENTER = 'com.apple.notificationcenterui'
/** Her own channels among the Mac's apps where messages reach her: Mensajes, WhatsApp and Telegram. */
const MESSAGE_APPS = new Set(['com.apple.MobileSMS', 'net.whatsapp.WhatsApp', 'desktop.WhatsApp', 'ru.keepcoder.Telegram', 'org.telegram.desktop', 'com.tdesktop.Telegram'])
/** One of her channels as an app: where her messages or her mail arrive. */
const channelApp = (bundleId: unknown) => MESSAGE_APPS.has(String(bundleId ?? '')) || bundleId === 'com.apple.mail'
const COPY_KEY = /^(?:cmd|command|meta|super)\s*\+\s*[cx]$/i
const COPY_WORD = /^(?:copiar|copy|cortar|cut)\b/i
/** A step that puts what is selected on the clipboard: the shortcut, the menu or the item of a menu that says so. */
function copies(s: Step, label: string): boolean {
  if (s.action === 'key') return COPY_KEY.test(String(s.key ?? '').trim())
  if (s.action === 'menu') return COPY_WORD.test(String(s.path ?? '').split('>').at(-1)!.trim())
  if (s.action === 'secondary') return COPY_WORD.test(String(s.name ?? '').trim())
  return s.action === 'click' && COPY_WORD.test(label.trim())
}

/**
 * Which of her channels a reading is of, if any: `messages` (one of those apps), or `mail` (Mail, or her mail or her
 * messages as a page of her browser).
 */
function herChannel(st: any): 'messages' | 'mail' | undefined {
  if (MESSAGE_APPS.has(st?.app?.bundleId) || st?.app?.bundleId === NOTIFICATION_CENTER) return 'messages'
  return st?.app?.bundleId === 'com.apple.mail' || (Array.isArray(st?.pages) && st.pages.some(webChannel)) ? 'mail' : undefined
}
/**
 * A reading of one of them may show a one-time code sent to her: kept for this conversation (her-codes.ts). An
 * element's number is Faro's, never a code. A window does not say who sent what: a message names its sender in its own
 * words or not at all, and a mail or a page read this way has none (mail_read gives it).
 */
function noteChannelCodes(ctx: ToolContext, st: any) {
  const channel = herChannel(st)
  if (!channel) return
  const shown = [st.text, st.diff].filter((part) => typeof part === 'string').join('\n').replace(/\[\d+\]/g, ' ')
  noteHerCodes(ctx.conversationId, shown, channel === 'messages' ? { sms: undefined } : { mail: undefined })
}

// ── What the model reads ──

export function stateText(st: any, opts: { acted?: boolean } = {}): string {
  if (!st) return ''
  const out: string[] = []
  const app = st.app ? `${st.app.name} (${st.app.bundleId ?? 'sin id'})` : 'app'
  out.push(`App: ${app}${st.window ? ` · ventana «${st.window}»` : ''}`)
  if (Array.isArray(st.windows) && st.windows.length > 1)
    out.push(`Ventanas: ${st.windows.map((w: any) => `${w.index}: «${w.title ?? ''}»${w.current ? ' (esta)' : ''}`).join(' | ')} — lee otra con window: N`)
  if (st.menubar) out.push(`Menús: ${st.menubar}`)
  if (st.focused) out.push(`Foco: ${st.focused}`)
  if (st.locked) {
    // Old helpers can return an empty or cyclic AX tree while locked. It cannot ground an action.
    return `${out[0]}\n${LOCKED_MAC}`
  }
  if (st.unchanged && opts.acted)
    out.push('Sin cambios visibles todavía (miré dos veces). No repitas la acción a ciegas: muchas apps tardan; vuelve a mirar con mac_ui y, si de verdad no pasó nada, prueba otro camino (otro elemento, foreground: true o un menú).')
  else if (st.unchanged) out.push('Sin cambios desde la última lectura.')
  else if (st.diff) out.push(`Cambios desde la última lectura (+ nuevo, ~ cambió, - ya no está):\n${st.diff}`)
  else if (st.text) out.push(`Interfaz:\n${st.text}`)
  if (st.truncated) out.push('(Recortado: lee otra ventana o con más profundidad si falta algo.)')
  if (st.vault) out.push(`(Es un gestor de contraseñas de tu persona, ${st.vault}: lo que puede ser un secreto va oculto y no se captura. Se usa leyendo en texto.)`)
  if (st.noPicture) out.push(`Sin captura: ${NO_PICTURE[st.noPicture as NoPicture]}`)
  if (st.warning) out.push(`Aviso: ${/no window open/i.test(String(st.warning)) ? 'la app no tiene ninguna ventana abierta (minimizada, en otro Escritorio o aún abriéndose): espera un momento y vuelve a mirar, o tráela al frente con mac_open_app (al_frente: true).' : st.warning}`)
  return truncate(out.join('\n'), 16_000)
}

const ROUTE: Record<string, string> = {
  ax: 'por accesibilidad, en segundo plano',
  pid: 'con eventos a la app, en segundo plano',
  foreground: 'trayendo la app al frente un momento',
}

function stepsText(steps: any[]): string {
  return steps
    .map((s, i) => `${i + 1}. ${s.action}${s.element ? ` en ${s.element}` : ''} — ${ROUTE[s.route] ?? s.route}${s.note ? ` (${s.note})` : ''}`)
    .join('\n')
}

/** The capture's size, so the model reads its x/y off the same image the click is mapped from. */
function shotNote(info: any): string {
  const size = Number(info?.width) > 0 && Number(info?.height) > 0 ? ` de ${info.width}×${info.height} px` : ''
  return `(Captura adjunta${size}: sus x/y en píxeles sirven para mac_click si un elemento no tiene número.)`
}

/** Reads a screenshot the helper wrote, and forgets the file. */
function takeImage(info: any): { mime: string; data: string } | undefined {
  if (!info?.path || !existsSync(info.path)) return undefined
  try {
    return { mime: 'image/png', data: readFileSync(info.path).toString('base64') }
  } finally {
    rmSync(info.path, { force: true })
  }
}

const shotPath = () => join(tmpdir(), `faro-shot-${id('s')}.png`)

// ── Steps and the gate ──

export interface Step {
  action: string
  element?: number
  x?: number
  y?: number
  /** Set by Faro, never by the model: the window x/y were read from, where it was (toScreen). */
  pictured?: { id: number; x: number; y: number }
  from_x?: number
  from_y?: number
  to_x?: number
  to_y?: number
  text?: string
  value?: string
  key?: string
  repeat?: number
  name?: string
  /** The helper's other field for `name` (native/macctl Actions.secondary): Faro sends `name` alone (nameAction). */
  axAction?: unknown
  path?: string
  direction?: string
  pages?: number
  button?: string
  count?: number
  modifiers?: string
  prefix?: string
  suffix?: string
  selection?: string
  format?: string
  seconds?: number
  foreground?: boolean
  /**
   * Set by Faro only (never by the agent: prepareStep drops it): the text is hers (she wrote it in the conversation)
   * or her Cofre's password, so in «Automático» the helper may type it into a password field.
   */
  secret?: boolean
  /**
   * Set by Faro only, with her Cofre's password for a site: the origin of the page the field was on when the account
   * was chosen. The helper checks it again where it writes (native/macctl Engine.requirePage) and writes nothing if
   * the field is no longer a password field of a page of that origin.
   */
  pageOrigin?: string
}

const STEP_ACTIONS = ['click', 'secondary', 'set_value', 'type', 'key', 'scroll', 'drag', 'select_text', 'paste', 'focus', 'menu', 'wait']

/** The step as the helper takes it: coordinates of a screenshot become screen points. */
/** The steps that write a text of the agent's. */
const TYPING_STEPS = ['type', 'set_value', 'paste']

export function prepareStep(ctx: ToolContext, app: string | undefined, raw: Step): Step {
  const s: Step = { ...raw, action: String(raw.action ?? '').toLowerCase() }
  // Only Faro says a text may go into a password field, or which page it was chosen for (runSteps), or which window
  // x/y were read from (toScreen), never the agent's own step.
  delete s.secret
  delete s.pageOrigin
  delete s.pictured
  if (!STEP_ACTIONS.includes(s.action)) throw new ToolError(`Paso desconocido «${raw.action}». Usa: ${STEP_ACTIONS.join(', ')}.`)
  if (s.action === 'secondary') nameAction(s)
  // One text per step, the one the helper writes (set_value: its value; the others: their text), and a text it is: a
  // step that carried both was judged by one and written with the other, and a number was judged as no text at all
  // (the third review).
  if (s.action === 'set_value') {
    if (s.value === undefined) s.value = s.text
    delete s.text
  } else delete s.value
  for (const key of ['text', 'value'] as const) if (s[key] !== undefined && typeof s[key] !== 'string') s[key] = String(s[key])
  // What a step types goes without the signs no text has (a control character, a sign of the typed text's cursor):
  // the helper types each character as itself, and a field may leave such a sign out, keeping both sides joined, or
  // take U+0008 or U+007F for the key that deletes. So what is judged (assertStepsNotMasked) is what is typed.
  if (TYPING_STEPS.includes(s.action)) for (const key of ['text', 'value'] as const) if (typeof s[key] === 'string') s[key] = asTyped(s[key])
  if (s.element !== undefined && !Number.isInteger(Number(s.element))) throw new ToolError('element es el número [N] de la última lectura de la app')
  if (s.element !== undefined) s.element = Number(s.element)
  if (s.x !== undefined && s.y !== undefined && s.element === undefined) Object.assign(s, toScreen(ctx, app, s.x, s.y))
  if (s.from_x !== undefined && s.from_y !== undefined && s.to_x !== undefined && s.to_y !== undefined) {
    const a = toScreen(ctx, app, s.from_x, s.from_y)
    const b = toScreen(ctx, app, s.to_x, s.to_y)
    Object.assign(s, { from_x: a.x, from_y: a.y, to_x: b.x, to_y: b.y, ...(a.pictured ? { pictured: a.pictured } : {}) })
  }
  return s
}

interface Described {
  app?: { name: string; bundleId?: string | null }
  window?: string
  windowId?: number
  id?: string
  focusedSecure?: boolean
  role?: string
  subrole?: string
  title?: string
  label?: string
  identifier?: string
  value?: string
  placeholder?: string
  secure?: boolean
  line?: string
  /** The element's actions as the helper reads them out: «Press» for AXPress, an app's own action by its name. */
  actions?: string[]
  /** The app is one of her real browsers (the helper's list: native/macctl MacCtlCore/WebPage.swift). */
  browser?: boolean
  /** In a browser, `scheme://host[:port]` of the page the element is on, read from the browser; a frame says its own. */
  pageOrigin?: string
  /** The element is in a frame, and a page around that frame is not of its site: where that page is. */
  framedIn?: string
  /** The element is inside web content of an app known as a browser (signed as one or not). */
  webContent?: boolean
  /** In an app known as a browser, where the pages around the element are (native/macctl WebPage.place). */
  pages?: string[]
}

// ── Safe AX element relocation & pre-write focus identity ──

export interface AxIdentity {
  appKey: string
  window?: string
  windowId?: number
  role: string
  subrole?: string
  title?: string
  label?: string
  identifier?: string
  secure?: boolean
}

export interface ParsedAxNode {
  id: number
  role: string
  subrole?: string
  title?: string
  label?: string
  identifier?: string
  secure?: boolean
  removed?: boolean
}

const canonRole = (r: string | undefined): string => {
  const s = String(r ?? '').trim()
  return s.startsWith('AX') ? s.slice(2) : s
}

/** Parses `StateText.line` (full tree or diff) into structured AX nodes for strict, exact-match relocation. */
export function parseStateLines(text: string): ParsedAxNode[] {
  const out: ParsedAxNode[] = []
  for (const rawLine of String(text ?? '').split('\n')) {
    const m = rawLine.match(/^\s*([+~-] )?\[(\d+)\] ([^\s:]+)(?::(\S+))?(.*)$/)
    if (!m) continue
    const prefix = (m[1] ?? '').trim()
    const id = Number(m[2])
    if (!Number.isInteger(id)) continue
    const role = canonRole(m[3])
    const subrole = m[4] ? canonRole(m[4]) : undefined
    const rest = m[5] ?? ''
    const titleMatch = rest.match(/^ "((?:\\.|[^"\\])*)"/)
    const descMatch = rest.match(/ desc="((?:\\.|[^"\\])*)"/)
    const idMatch = rest.match(/ id="((?:\\.|[^"\\])*)"/)
    const title = titleMatch ? unquoted(titleMatch[1]!) : undefined
    const label = descMatch ? unquoted(descMatch[1]!) : undefined
    const identifier = idMatch ? unquoted(idMatch[1]!) : undefined
    const secure = role === 'SecureTextField' || subrole === 'SecureTextField' || rest.includes('(contraseña: solo la persona)')
    out.push({ id, role, subrole, title, label, identifier, secure, removed: prefix === '-' })
  }
  return out
}

/** Conversation + app → last observed AX element fingerprints (by numeric ID). */
const axMemory = new Map<string, Map<number, AxIdentity>>()
/** Last helper numbering generation observed for `axMemory`; changes wipe stale pre-restart entries. */
let axNumbering = 0
/** Judged element snapshot for mac_click / mac_set_text (bound to the call args object). */
const judgedElement = new WeakMap<object, Described>()

function axBucket(conversationId: string, appKey: string): Map<number, AxIdentity> {
  const key = `${conversationId}|${appKey.toLowerCase()}`
  let bucket = axMemory.get(key)
  if (!bucket) {
    bucket = new Map()
    axMemory.set(key, bucket)
    if (axMemory.size > 400) axMemory.delete(axMemory.keys().next().value!)
  }
  return bucket
}

function appKeyOf(app: { name?: string; bundleId?: string | null } | undefined, fallback?: string): string {
  return String(app?.bundleId || app?.name || fallback || '').trim()
}

function rememberAxState(ctx: ToolContext, st: any, fallbackApp?: string) {
  if (!st || typeof st !== 'object') return
  const appKey = appKeyOf(st.app, fallbackApp)
  if (!appKey) return
  const text = typeof st.text === 'string' ? st.text : typeof st.diff === 'string' ? st.diff : ''
  if (!text) return
  const nodes = parseStateLines(text)
  const bucket = axBucket(ctx.conversationId, appKey)
  const win = typeof st.window === 'string' ? st.window : undefined
  const winId = typeof st.windowId === 'number' ? st.windowId : undefined
  for (const n of nodes) {
    if (n.removed) continue
    bucket.set(n.id, {
      appKey,
      window: win,
      windowId: winId,
      role: n.role,
      subrole: n.subrole,
      title: n.title,
      label: n.label,
      identifier: n.identifier,
      secure: n.secure,
    })
  }
  if (bucket.size > 4000) {
    for (const k of [...bucket.keys()].slice(0, bucket.size - 2000)) bucket.delete(k)
  }
}

function rememberAxDescribed(ctx: ToolContext, d: Described | undefined, elementId: number | undefined, fallbackApp?: string) {
  if (!d || elementId === undefined || !d.role) return
  const appKey = appKeyOf(d.app, fallbackApp)
  if (!appKey) return
  const bucket = axBucket(ctx.conversationId, appKey)
  const prev = bucket.get(elementId)
  bucket.set(elementId, {
    appKey,
    window: d.window ?? prev?.window,
    windowId: d.windowId ?? prev?.windowId,
    role: canonRole(d.role),
    subrole: d.subrole ? canonRole(d.subrole) : prev?.subrole,
    title: d.title ?? prev?.title,
    label: d.label ?? prev?.label,
    identifier: d.identifier ?? prev?.identifier,
    secure: d.secure ?? prev?.secure,
  })
}

function lookupAxIdentity(ctx: ToolContext, appKeys: (string | undefined)[], elementId: number): AxIdentity | undefined {
  for (const k of appKeys) {
    if (!k) continue
    const hit = axMemory.get(`${ctx.conversationId}|${k.toLowerCase()}`)?.get(elementId)
    if (hit) return hit
  }
  return undefined
}

/**
 * Relocates an expired AX element ONLY when there is a single unambiguous exact match
 * in the exact same app and window (same role/subrole + exact title, label and identifier).
 * Never relocates secure/password fields or nameless controls, and fails closed if window identity is missing.
 */
export function findUniqueAxRelocation(
  wanted: AxIdentity,
  candidates: ParsedAxNode[],
  currentAppKey: string,
  currentWindow: { window?: string; windowId?: number },
): { status: 'unique'; id: number } | { status: 'ambiguous'; count: number } | { status: 'none' } {
  if (wanted.secure) return { status: 'none' }
  if (!wanted.appKey || !currentAppKey || currentAppKey.toLowerCase() !== wanted.appKey.toLowerCase()) return { status: 'none' }
  if (!sameWindowIdentity({ window: wanted.window, windowId: wanted.windowId }, currentWindow)) return { status: 'none' }
  const hasTrait = !!(wanted.title || wanted.label || wanted.identifier)
  if (!hasTrait || !wanted.role) return { status: 'none' }
  const wantRole = canonRole(wanted.role)
  const wantSub = wanted.subrole ? canonRole(wanted.subrole) : undefined
  const wantTitle = wanted.title ?? ''
  const wantLabel = wanted.label ?? ''
  const wantId = wanted.identifier ?? ''
  const matches = candidates.filter((c) => {
    if (c.removed || c.secure) return false
    if (canonRole(c.role) !== wantRole) return false
    const cSub = c.subrole ? canonRole(c.subrole) : undefined
    if ((wantSub || cSub) && wantSub !== cSub) return false
    if ((c.title ?? '') !== wantTitle) return false
    if ((c.label ?? '') !== wantLabel) return false
    if ((c.identifier ?? '') !== wantId) return false
    return true
  })
  if (matches.length === 1) return { status: 'unique', id: matches[0]!.id }
  if (matches.length > 1) return { status: 'ambiguous', count: matches.length }
  return { status: 'none' }
}

/** Fail-closed window identity check: both sides must report matching windowId (when present on either) or matching non-empty window title. */
function sameWindowIdentity(before: Pick<Described, 'window' | 'windowId'>, live: Pick<Described, 'window' | 'windowId'>): boolean {
  if (before.windowId !== undefined || live.windowId !== undefined) {
    if (before.windowId === undefined || live.windowId === undefined || before.windowId !== live.windowId) return false
    if (before.window !== undefined && live.window !== undefined && before.window !== live.window) return false
    return true
  }
  return typeof before.window === 'string' && before.window.length > 0 && before.window === live.window
}

function isPreWriteFocusError(e: unknown): boolean {
  if (!(e instanceof MacToolError)) return false
  if (e.code === 'secret_interrupted') return false
  if (e.code === 'page_changed') return e.focusLost === true
  return e.code === 'action_failed' && /did not take the focus|no tom[oó] el foco|perdi[oó] el foco|hold the focus/i.test(e.message) && !/after \d+ of|enviado \d+ de/i.test(e.message)
}

const labelOf = (d: Described | undefined) => (d ? (d.title || d.label || d.value || d.placeholder || '').replace(/\s+/g, ' ').trim().slice(0, 90) : '')
/**
 * What an element is called on her card and in the Bitácora. On a password manager's page its words are read as that
 * page is (hideVaultLines), and its value is never its name.
 */
function saidOf(ctx: ToolContext, d: Described | undefined): { label: string; line?: string } {
  if (!d || !onVault(d.pages)) return { label: labelOf(d), line: d?.line }
  return { label: hideVaultLines(labelOf({ ...d, value: undefined }), ctx.conversationId), line: d.line && hideVaultLines(d.line, ctx.conversationId) }
}
const ENTER = /^(return|enter|kp_?enter|ret)$/i
/** Keys that only move the cursor or the focus. */
const NAV_KEY = /^(shift\+)?(tab|escape|esc|up|down|left|right|arrow_?(up|down|left|right)|page_?up|page_?down|home|end)$/i
/** System Settings panes that guard the Mac (the helper also refuses to read or act inside them). */
const SECURITY_PANES = /(privacidad|privacy|seguridad|security|usuarios|users|contrase[ñn]a|password|touch id|filevault|gesti[oó]n de dispositivos|device management|perfiles|profiles|cuentas de internet|internet accounts|cuenta de apple|apple account|apple id|elementos de inicio|login items|compartir|sharing|pantalla bloqueada|lock screen)/i
const SETTINGS = /^com\.apple\.(systempreferences|Settings)$/
const DELETE_KEYS = /(cmd|command|super|meta)\+(backspace|delete|del)$/i
/** A field one types text into, as the helper names its role (a combo box is one too). */
const TEXT_FIELD = /^AX(TextField|TextArea|ComboBox|SearchField)$/
/** What the agent hears in «Automático» when it would type into a password field something that is not hers. */
export const SECURE_AUTO =
  'Es un campo de contraseña. Consulta vault_accounts y usa la cuenta autorizada del Cofre para esta app, o para el sitio de la página si es un navegador (mac_set_text con cofre); no inventes ni solicites secretos por chat o ask_person. Si falta la cuenta, tu persona puede añadirla en Ajustes → Cofre. Si es el desbloqueo de la Mac o la autenticación del sistema, lo completa tu persona directamente en su pantalla; nunca pidas ni escribas su clave.'

const NAMES = (words: string) => new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${words})(?![\p{L}\p{N}])`, 'iu')
const CODE_NAMED = NAMES('c[oó]digos?|codes?|verificaci[oó]n|verification|otp|totp|2fa')
const PASSWORD_NAMED = NAMES('contrase[ñn]as?|passwords?|passphrases?|claves?|pin')
/** A search, or a code that is something else's (a postcode, a discount), as the agents' browser tells them (desktop/src/agent-page.ts codeNamed). */
const NOT_A_CODE = NAMES(String.raw`search|buscar?|b[uú]squeda|postal|zip|promo\w*|descuento|discount|cup[oó]n|coupon|voucher`)
/**
 * A field that takes a one-time code, by what the app itself calls it (its title, label or placeholder, never its
 * value): a one-line text field, protected or not, that says «code» and says nothing of a password. Any other
 * protected field is a password's; any other field is for other text (the box a message is written in, a search).
 */
function codeField(d: Described | undefined): boolean {
  const named = [d?.title, d?.label, d?.placeholder].filter(Boolean).join(' ')
  const oneLine = !!d?.secure || (d?.role === 'AXTextField' && d.subrole !== 'AXSearchField' && !NOT_A_CODE.test(named))
  return oneLine && CODE_NAMED.test(named) && !PASSWORD_NAMED.test(named)
}

/** A code of her channels in a text the agent would type (her-codes.ts), not one she wrote in this conversation herself. */
function channelText(ctx: ToolContext, text: unknown): boolean {
  const code = herCodeIn(text)
  return !!code && !personGave(ctx, code)
}

/**
 * A code never confirms money, whatever its message said (tools/browser.ts assertNoMoney): not one whose message was
 * about money (`code`: the one being typed), not as a step declared «pagar», and not in a window that shows money, read
 * now by Faro for itself.
 */
async function assertNoMoney(ctx: ToolContext, app: string | undefined, effect: unknown, code?: unknown) {
  if (isMoneyCode(ctx.conversationId, code) || effect === 'pagar') throw new ToolError(CODE_REFUSED.payment('mac_handoff'))
  const st = await reading<{ window?: string; text?: string }>(ctx, 'state', { ...(app ? { app } : {}), full: true, quiet: true }, 40_000)
  if (showsMoney(`${st?.window ?? ''}\n${st?.text ?? ''}`)) throw new ToolError(CODE_REFUSED.payment('mac_handoff'))
}

/**
 * Where a code read in her channels may go on the Mac, as in Faro's own browser (tools/browser.ts assertCodePlace):
 * only to who sent it, and never where money is confirmed. On a page of her browser, the page's site, read from the
 * browser itself and one of hers by exact host (provenance.ts codeHost); in a field of an app of hers, that app.
 */
async function assertCodePlace(ctx: ToolContext, app: string | undefined, d: Described, text: unknown, effect: unknown) {
  await assertNoMoney(ctx, app, effect, text)
  const page = pageOf(d)
  if (!page && !d.webContent) {
    if (codeIsFrom(ctx.conversationId, text, { app: [d.app?.name, d.app?.bundleId] })) return
    throw new ToolError(CODE_REFUSED.site(d.app?.name ?? 'esa app', 'mac_handoff'))
  }
  const site = d.framedIn ? undefined : page?.site
  const from = site && codeIsFrom(ctx.conversationId, text, { site })
  if (site && from && await codeHost(ctx, site, from)) return
  throw new ToolError(CODE_REFUSED.site(page?.site ?? 'esa página', 'mac_handoff'))
}

/** Where a typed text comes from, for «Automático»: hers (her words in this conversation) or not. */
const typesText = (s: Step) => TYPING_STEPS.includes(s.action) && !!(s.text ?? s.value)
/** Where what the agent types on the Mac is kept in a row (masked-secrets.ts): the Mac, whichever app it is in. */
const MAC_TYPING = 'mac'
/** The keys that move the cursor in a field, as the helper names them (native/macctl KeyCodes.named). */
const CURSOR_KEY: Record<string, { to: string; step?: string; word?: string }> = {
  home: { to: CURSOR.start },
  end: { to: CURSOR.end },
  up: { to: CURSOR.start },
  down: { to: CURSOR.end },
  left: { to: CURSOR.start, step: CURSOR.left, word: CURSOR.wordLeft },
  right: { to: CURSOR.end, step: CURSOR.right, word: CURSOR.wordRight },
}
/**
 * What a key does to the text being typed, read as Faro's own browser reads its keys (tools/browser.ts keyText) with
 * the names the helper takes: the character it types, «\b» for the key that deletes the one before, and for the keys
 * that move the cursor, where they take it. Tab takes the focus elsewhere: where the cursor is then is not known
 * (CURSOR.lost). Any other shortcut or named key does nothing to it.
 */
function keyTyped(key: unknown, repeat?: unknown): string {
  const raw = String(key ?? '').trim()
  const plus = raw === '+' || raw.endsWith('++')
  const names = (plus ? raw.slice(0, -1) : raw).split('+').map((n) => n.trim()).filter(Boolean)
  const last = plus ? '+' : (names.pop() ?? '')
  const held = new Set(names.map((n) => n.toLowerCase()).map((n) => (/^(cmd|command|super|meta|win)$/.test(n) ? 'meta' : /^(alt|option|opt)$/.test(n) ? 'alt' : /^(ctrl|control)$/.test(n) ? 'control' : n)))
  const times = Math.min(50, Math.max(1, Number(repeat) || 1))
  const shortcut = [...held].some((m) => m !== 'shift')
  const name = last.toLowerCase().replace(/_/g, '').replace(/^arrow|arrow$/, '')
  if (name === 'tab') return CURSOR.lost
  const move = CURSOR_KEY[name]
  const where = move && (held.has('meta') ? move.to : shortcut ? (move.word ?? move.to) : (move.step ?? move.to))
  if (where) return ((held.has('shift') ? CURSOR.select : '') + where).repeat(times)
  const erase = /^(delete|backspace|bksp)$/.test(name) ? { one: '\b', word: CURSOR.wordLeft, all: CURSOR.start } : /^(forwarddelete|fwddelete|del)$/.test(name) ? { one: CURSOR.del, word: CURSOR.wordRight, all: CURSOR.end } : undefined
  if (erase) return (shortcut ? CURSOR.select + (held.has('meta') ? erase.all : erase.word) + erase.one : erase.one).repeat(times)
  if (shortcut) return name === 'a' ? CURSOR.start : ''
  const typed = /^(space|spacebar)$/.test(name) ? ' ' : [...last].length === 1 ? (held.has('shift') ? last.toUpperCase() : last) : ''
  return typed.repeat(times)
}
/** Steps after which the server cannot tell where the cursor is: the focus, and the cursor with it, may have moved. */
const MOVES_CURSOR = ['click', 'secondary', 'focus', 'select_text', 'drag', 'menu']
/**
 * What a step does to the text being typed: where it goes (set_value in place of what the field held, as a
 * browser_type without append: Home after it is the start of the new text, not of what was typed before) and its
 * text, as a field keeps it; or what its key does. Into an element, the helper focuses it first, which may leave the
 * cursor anywhere in it; a click, a menu or a text selected by its words, wherever they leave it (CURSOR.lost: what
 * follows is read there and at the start and the end of what was typed). A step that types nothing leaves the text
 * as it was.
 */
const typedBy = (s: Step): { at: string; text: string } => {
  const focused = s.element !== undefined ? CURSOR.lost : ''
  if (typesText(s)) return { at: s.action === 'set_value' ? CURSOR.field : focused, text: asTyped(s.text ?? s.value) }
  if (s.action === 'key') return { at: focused, text: keyTyped(s.key, s.repeat) }
  return { at: MOVES_CURSOR.includes(s.action) ? CURSOR.lost : '', text: '' }
}
/** All that some steps type, one after another. */
const typedByAll = (steps: Step[]) => steps.map(typedBy).map((t) => t.at + t.text).join('')

/**
 * What a reading hid from the model is not typed: each step's text by itself, and joined to what the agent typed on
 * the Mac just before it (in earlier calls of this conversation, and in the steps before it in this one), as in
 * Faro's own browser: whole, a piece or a key at a time, in whatever order the cursor puts them.
 */
function assertStepsNotMasked(ctx: ToolContext, steps: Step[]) {
  let before = ''
  for (const s of steps) {
    const { at, text } = typedBy(s)
    if (text) assertNotMasked(ctx, text, 'mac', typedSoFar(ctx.conversationId, MAC_TYPING, before + at))
    before += at + text
  }
}

/**
 * The Action the gate judges for some steps in an app. What a press, a menu or Return does is what the agent
 * declares (`efecto`, `para_que`: tools/effects.ts) — it sees the app; the card shows its sentence next to the
 * real labels of the elements. What is exact stays fixed: a sensitive app (Mail, Terminal, a browser…), a key
 * combo that deletes, System Settings' security panes, password fields.
 */
/**
 * The app a step without `app` was judged on (the frontmost one then), by its arguments: it runs there, and is
 * described there again before an approved step runs, never on whatever app is in front by then.
 */
const judgedApp = new WeakMap<object, string>()

/** All observed text names on a macOS accessibility node (filtered on password manager pages). */
function observedNames(d: Described | undefined, label: string, line?: string): string[] {
  const raw = !d || onVault(d.pages) ? [label, line] : [label, d.title, d.label, d.value, d.placeholder, line]
  return [...new Set(raw.filter((n): n is string => typeof n === 'string' && !!n.trim()).map((n) => n.replace(/\s+/g, ' ').trim().slice(0, 120)))]
}

/**
 * Whether a macOS secondary accessibility action presses a control: the action the helper performs for its name is one
 * it performs for a click (AXPress, AXConfirm, AXPick, which chooses a menu item, or AXOpen), however it was written.
 */
const isPressingSecondary = (s: Step) => s.action === 'secondary' && isPress(macAction(s))

/** A `secondary` step's action, named once as the helper reads it (mac-names.ts): sent so, and judged so. */
function nameAction(s: Step) {
  s.name = macAction(s)
  delete s.axAction
}

export async function judge(ctx: ToolContext, tool: string, appIn: string | undefined, steps: Step[], declared: { efecto?: unknown; para_que?: unknown } = {}): Promise<Action> {
  checkApp(appIn)
  const appArg = appIn || (declared && typeof declared === 'object' ? judgedApp.get(declared) : undefined)
  const base = await reading<Described>(ctx, 'describe', appArg ? { app: appArg } : {}, 10_000).catch((e) => {
    // A protected app, or no permission: nothing to ask the person about, it would not run.
    if (e instanceof MacToolError && (e.code === 'denied' || PERMISSION_CODES.has(e.code))) throw e
    if (e instanceof ToolError && /protegida/i.test(e.message)) throw e
    return {} as Described
  })
  // A step is judged and run on the same app: without `app`, the one in front now, by its bundle id. If that
  // cannot be told, it is not guessed at run time.
  if (!appArg && !base.app?.bundleId) throw new ToolError('No pude ver qué app está al frente. Nombra la app con app («Notas», «Telegram»…).')
  const appName = base.app?.name ?? appArg ?? 'la app al frente'
  const appKey = base.app?.bundleId ?? appArg ?? undefined
  if (!appIn && appKey && declared && typeof declared === 'object') judgedApp.set(declared, appKey)
  const sensitive = sensitiveApp(base.app?.bundleId ?? undefined) || sensitiveApp(base.app?.name) || sensitiveApp(appArg)
  let tier: 1 | 2 | 3 = sensitive ? 2 : 1
  let category: Action['category'] = sensitive ? 'mac_sensitive' : 'mac'
  const effects = new Set<string>()
  const lines: string[] = []
  const macTargets: NonNullable<Action['macTargets']> = []
  let acting = false
  // «Automático»: a password or a code she wrote in this conversation, exactly as she wrote it, may be typed (also in a
  // password field); one the agent made up, a card or a bank account never.
  const auto = autoMode(ctx)
  // Whatever built the steps (a tool with one text of its own, a batch): what is judged is a text.
  for (const s of steps) for (const key of ['text', 'value'] as const) if (s[key] !== undefined && typeof s[key] !== 'string') s[key] = String(s[key])
  for (const s of steps) if (s.action === 'secondary') nameAction(s)
  assertStepsNotMasked(ctx, steps)
  for (const [stepIndex, s] of steps.entries()) {
    const text = s.text ?? s.value
    const given = typesText(s) && givenSecret(ctx, text)
    if (text && typesText(s)) {
      const secret = detectSecret(text)
      if (!secretMayBeTyped(ctx, text, secret)) {
        throw new ToolError(
          auto
            ? `Eso parece ${secret}. ${SECURE_AUTO} Para pagos usa payment_authorize.`
            : `Eso parece ${secret}: Faro no escribe contraseñas, tarjetas ni códigos. Usa mac_handoff para que tu persona lo escriba.`,
        )
      }
    }
    let d: Described | undefined
    if (s.element !== undefined || (s.x !== undefined && s.y !== undefined)) {
      d = await reading<Described>(ctx, 'describe', { ...(appArg ? { app: appArg } : {}), element: s.element, x: s.x, y: s.y }, 10_000).catch(() => undefined)
      if (d && s.element !== undefined) {
        rememberAxDescribed(ctx, d, s.element, appKey)
        if (steps.length === 1 && declared && typeof declared === 'object') judgedElement.set(declared, d)
      }
    }
    const { label, line } = saidOf(ctx, d)
    const offered = Array.isArray(d?.actions) ? d.actions.filter((x) => typeof x === 'string') : undefined
    if (s.action === 'click' || isPressingSecondary(s)) {
      const names = observedNames(d, label, line)
      macTargets.push({
        label: label || line || '',
        ...(names.length ? { names } : {}),
        ...(d?.role ? { role: d.role } : {}),
        ...(d?.subrole ? { subrole: d.subrole } : {}),
        ...(d?.webContent ? { webContent: true } : {}),
        ...(offered ? { actions: offered } : {}),
        action: s.action,
        stepIndex,
      })
    } else if (s.action === 'menu' || (s.action === 'set_value' && (d?.role === 'AXPopUpButton' || d?.role === 'AXMenuButton'))) {
      // A menu's item is pressed by its path, the last item of it («Tienda > Comprar ahora»), and a pop-up or menu
      // button's by the value it is given (native/macctl Actions.setValue): by its title as the helper matches it.
      const item = menuChoice(String((s.action === 'menu' ? menuItems(String(s.path ?? ''))?.at(-1) : (s.value ?? s.text)) ?? ''))
      if (item) macTargets.push({ label: item, names: [item], role: 'AXMenuItem', action: s.action, stepIndex })
    }
    if (SETTINGS.test(base.app?.bundleId ?? '') && SECURITY_PANES.test(`${label} ${s.path ?? ''}`))
      throw new ToolError(
        auto
          ? 'Ese panel necesita autenticación de tu persona directamente en su Mac. Si hace falta, pide que complete ese paso y confirme. Nunca solicites la clave por chat o ask_person ni intentes introducirla tú.'
          : 'Ese panel de Ajustes del Sistema guarda la seguridad de la Mac: solo tu persona lo usa. Pídeselo con mac_handoff si hace falta.',
      )
    // Nothing is copied out of her Mensajes or her mail: a code copied there is pasted anywhere, and no rule sees it
    // go (the third review). What is needed from them is read, and written where it goes.
    if (channelApp(base.app?.bundleId) && copies(s, label)) throw new ToolError(CODE_REFUSED.copy(appName))
    // The helper performs one of the element's actions or none: a name that is none of them is said to be so here.
    if (s.action === 'secondary' && offered && !offersAction(offered, s.name!)) {
      throw new ToolError(`[${s.element}] no tiene la acción «${String(s.name).replace(/\s+/g, ' ').trim()}»; las suyas: ${offered.join(', ') || 'ninguna'}.`)
    }
    const typing = ['type', 'set_value', 'paste'].includes(s.action) || (s.action === 'key' && /^.$/.test(s.key ?? ''))
    const intoSecret = typing && (d?.secure || (s.element === undefined && base.focusedSecure))
    if (intoSecret && !auto) throw new ToolError('Es un campo de contraseña: solo tu persona escribe ahí. Usa mac_handoff para pasarle el control.')
    // A code read in her Mensajes or her mail is judged as one wherever it would go: whole, into a field the app calls
    // a code's (never a password's, nor the box a message is written in), in the place that sent it.
    const hers = typesText(s) && !given && channelText(ctx, text)
    const whole = hers && channelCode(ctx, text)
    const channel = whole && codeField(d)
    // A key at a time is never «her text»; a whole text she wrote is.
    if (intoSecret && (s.action === 'key' || !(given || channel))) throw new ToolError(codeField(d) ? CODE_REFUSED.text('mac_handoff') : SECURE_AUTO)
    if (hers && !channel) throw new ToolError(whole && d ? CODE_REFUSED.field('mac_handoff') : CODE_REFUSED.hers('mac_handoff'))
    if (channel) await assertCodePlace(ctx, appArg, d!, text, declared.efecto)
    // Text with a line break is typed as Return: in a chat or a command box that sends or runs what was written.
    const newline = ['type', 'paste'].includes(s.action) && /[\r\n]/.test(String(s.text ?? ''))
    const pressing = newline || s.action === 'click' || s.action === 'secondary' || s.action === 'menu' || s.action === 'drag' || (s.action === 'key' && !NAV_KEY.test(s.key ?? ''))
    if (pressing) acting = true
    if (newline && sensitive) effects.add('Puede enviar lo escrito (lleva saltos de línea)')
    if (s.action === 'key' && sensitive && ENTER.test(s.key ?? '')) {
      effects.add('Puede enviar lo escrito')
    } else if (s.action === 'key' && DELETE_KEYS.test(s.key ?? '')) {
      tier = Math.max(tier, 2) as 2 | 3
      effects.add('Puede borrar algo')
    }
    if (tier === 2 && category === 'mac') category = 'mac_sensitive'
    // What goes into a password field, and a code sent to her, are not written on the card or in the Bitácora.
    lines.push(describeStep(s, label || line, !!intoSecret || channel))
  }
  // What sends a code of her channels written in this app a moment ago (Return, a button), when the steps that wrote
  // it did not: judged as the code was, once.
  if (acting && codeJustWritten(ctx.conversationId, appKey)) {
    await assertNoMoney(ctx, appArg, declared.efecto)
    codeSent(ctx.conversationId)
  }
  // Pressing, a menu, Return or a shortcut: the agent says what it does. Typing and moving around need no word.
  // An explicit «pagar» declared by the model is NEVER silently downgraded.
  const effect = readEffect(declared.efecto, acting ? undefined : 'escribir')
  const w = EFFECT_WEIGHT[effect]
  if (effect === 'pagar') {
    tier = 3
    category = 'payments'
  } else if (w.tier >= 2) tier = Math.max(tier, 2) as 2 | 3
  const note = effectNote(effect)
  if (note) effects.add(note)
  if (tier === 2 && category === 'mac') category = 'mac_sensitive'
  const verb = steps.length === 1 ? lines[0]! : `${steps.length} pasos`
  const details: Record<string, string> = { App: appName }
  details[steps.length > 1 ? 'Pasos' : 'Paso'] = steps.length > 1 ? lines.map((l, i) => `${i + 1}. ${l}`).join('\n') : lines[0]!
  if (effects.size) details.Efecto = [...effects].join('; ')
  return { tool, category, tier, title: readPurpose(declared.para_que, `${verb} en ${appName}`), details, app: appKey ?? undefined, macTargets }
}

function whole(text: unknown): string {
  const t = String(text ?? '')
  return t.length > 20_000 ? `${t.slice(0, 20_000)}… (y ${t.length - 20_000} caracteres más)` : t
}

function describeStep(s: Step, what: string | undefined, hidden = false): string {
  const on = what ? ` «${what.slice(0, 60)}»` : s.element !== undefined ? ` [${s.element}]` : ''
  // The whole text: what is typed after the 80th character is typed too (only absurd sizes are cut).
  const shown = (t: unknown) => (hidden ? HIDDEN : whole(t))
  switch (s.action) {
    case 'click':
      return `${s.button === 'right' ? 'Clic derecho en' : (s.count ?? 1) > 1 ? 'Doble clic en' : 'Pulsar'}${on || ' un punto de la ventana'}`
    case 'secondary':
      // As the reading shows the element's actions: «Press», not AXPress.
      return `${String(s.name ?? 'Acción').replace(/^AX(?=[A-Z])/, '')} en${on}`
    case 'set_value':
      return `Poner «${shown(s.value ?? s.text)}» en${on}`
    case 'type':
      return `Escribir «${shown(s.text)}»${on ? ` en${on}` : ''}`
    case 'paste':
      return `Pegar «${shown(s.text)}»${on ? ` en${on}` : ''}`
    case 'key':
      return `Pulsar ${s.key}${(s.repeat ?? 1) > 1 ? ` ×${s.repeat}` : ''}`
    case 'scroll':
      return `Desplazar ${s.direction ?? 'abajo'}${on ? ` en${on}` : ''}`
    case 'drag':
      return 'Arrastrar'
    case 'select_text':
      return `Seleccionar «${String(s.text ?? '').slice(0, 60)}»`
    case 'menu':
      return `Menú «${s.path}»`
    case 'focus':
      return `Enfocar${on}`
    default:
      return s.action
  }
}

/** A step that types a code read in her channels into the protected field that takes one, as it was judged: it goes as her own secrets do. */
async function codeStep(ctx: ToolContext, app: string | undefined, s: Step): Promise<boolean> {
  if (s.element === undefined || !channelCode(ctx, s.text ?? s.value)) return false
  const d = await reading<Described>(ctx, 'describe', { ...(app ? { app } : {}), element: s.element }, 10_000).catch(() => undefined)
  return !!d?.secure && codeField(d)
}

/**
 * Runs steps and returns what happened plus the app's new state. In «Automático» a text she wrote in the conversation
 * (or, with `secret`, her Cofre's password; or a code of her channels into a protected code field) goes marked
 * `secret`: the helper then types it into a password field too.
 * `pageOrigin` goes with a secret chosen for a page of her browser, for the helper to check where it writes.
 */
async function runSteps(ctx: ToolContext, app: string | undefined, steps: Step[], opts: { foreground?: boolean; screenshot?: boolean; state?: boolean; secret?: boolean; code?: boolean; pageOrigin?: string } = {}) {
  const auto = autoMode(ctx)
  // Without `app`, the app the step was judged on (and approved for), not whatever is in front now.
  const target = app || ctx.action?.app
  const prepared: Step[] = []
  for (const s of steps) {
    const p = prepareStep(ctx, app, s)
    if (typesText(p) && (opts.secret || (auto && personGave(ctx, p.text ?? p.value)) || (await codeStep(ctx, target, p)))) p.secret = true
    if (opts.pageOrigin && (p.secret || opts.code)) p.pageOrigin = opts.pageOrigin
    prepared.push(p)
  }
  const wantShot = !!opts.screenshot
  const path = wantShot ? shotPath() : undefined
  const said: { waited?: string } = {}
  // What these steps type is the agent's own, kept joined to what it typed just before (and checked again now, with
  // what that is by now: a step approved a while ago). Cofre passwords and 2FA codes are never kept as agent-typed.
  if (!opts.secret && !opts.code) assertStepsNotMasked(ctx, prepared)
  const note = (done: number) => {
    const typed = opts.secret || opts.code ? '' : typedByAll(prepared.slice(0, done))
    if (typed) noteTyped(ctx.conversationId, MAC_TYPING, typed)
  }
  // Text that has to be typed key by key takes its time (on a page, about 30 ms a character, plus the waits between steps).
  const chars = prepared.reduce((n, s) => n + String(s.text ?? s.value ?? '').length, 0)
  const waits = prepared.reduce((n, s) => n + (s.action === 'wait' ? Math.min(5, Number(s.seconds) || 0.5) * 1000 : 0), 0)
  // TOCTOU guard in auto mode: any step exempted from payment approval solely because it was an AXCheckBox/AXRadioButton/
  // AXSwitch with a Pay/Pago-style label is re-described right before executing (and batches run step-by-step so an earlier
  // step cannot mutate a later selection checkbox into an AXButton before it is clicked).
  const guardedIndices = new Set(
    ctx.action?.category !== 'payments' && Array.isArray(ctx.action?.macTargets)
      ? ctx.action.macTargets.filter((t) => typeof t.stepIndex === 'number' && macSelectionNeedsRecheck(t)).map((t) => t.stepIndex!)
      : [],
  )
  const verifyLiveStep = async (s: Step, requireSelection: boolean) => {
    if (s.element === undefined && (s.x === undefined || s.y === undefined)) return
    const live = await reading<Described>(ctx, 'describe', { ...(target ? { app: target } : {}), element: s.element, x: s.x, y: s.y }, 10_000).catch(() => undefined)
    if (requireSelection && (!live || !isMacSelectionControl(live))) {
      throw new ToolError('El control cambió antes de pulsarlo (ya no es una casilla de selección): vuelve a mirar la app antes de continuar.')
    }
    if (!live) return
    const { label: liveLabel, line: liveLine } = saidOf(ctx, live)
    const liveTarget = {
      label: liveLabel || liveLine || '',
      names: observedNames(live, liveLabel, liveLine),
      role: live.role,
      subrole: live.subrole,
      webContent: live.webContent,
      actions: Array.isArray(live.actions) ? live.actions.filter((x) => typeof x === 'string') : undefined,
    }
    if (macTargetRequiresPurchase(liveTarget)) {
      throw new ToolError('El control cambió antes de pulsarlo y ahora parece un pago: vuelve a mirar la app para pedir permiso.')
    }
  }
  const runBatch = async (batch: Step[], wantState: boolean, batchShot: boolean) =>
    acting<any>(
      ctx,
      'act',
      {
        ...(target ? { app: target } : {}),
        steps: batch,
        foreground: !!opts.foreground,
        state: wantState,
        ...(batchShot ? { screenshot: true, out: path } : {}),
      },
      Math.min(300_000, 45_000 + chars * 40 + waits),
      said,
    )
  let r: any
  if (guardedIndices.size === 0) {
    r = await runBatch(prepared, opts.state !== false, wantShot).catch((e) => {
      // The steps before the one that failed were typed. A secret that stopped half way is hers to type now.
      if (e instanceof MacToolError && e.step) note(e.step)
      if (e instanceof MacToolError && e.code === 'secret_interrupted') onlySheTypes(ctx.conversationId)
      throw e
    })
    note(Array.isArray(r?.steps) ? r.steps.length : prepared.length)
  } else {
    const doneSteps: any[] = []
    const allPages: string[] = []
    let completed = 0
    for (let i = 0; i < prepared.length; i++) {
      const s = prepared[i]!
      if (guardedIndices.has(i)) await verifyLiveStep(s, true)
      else if (i > 0 && (s.action === 'click' || isPressingSecondary(s))) await verifyLiveStep(s, false)
      const isLast = i === prepared.length - 1
      const part = await runBatch([s], isLast ? opts.state !== false : false, wantShot && isLast).catch((e) => {
        note(completed + (e instanceof MacToolError && e.step ? e.step : 0))
        if (e instanceof MacToolError && e.code === 'secret_interrupted') onlySheTypes(ctx.conversationId)
        throw e
      })
      r = part
      if (Array.isArray(part?.steps)) doneSteps.push(...part.steps)
      if (Array.isArray(part?.pages)) allPages.push(...part.pages)
      if (Array.isArray(part?.state?.pages)) allPages.push(...part.state.pages)
      completed++
      if (part?.observationError || part?.observationRequired || part?.ok === false || part?.state?.locked === true) {
        if (!isLast) r = { ...part, remainingSteps: prepared.length - completed }
        break
      }
    }
    if (r) r = { ...r, steps: doneSteps, pages: allPages }
    note(completed)
  }
  // A code of her channels written as the last of these steps: what sends it next is looked at as it was (judge).
  const last = prepared.at(-1)
  if (last && typesText(last) && channelCode(ctx, last.text ?? last.value)) noteCodeWritten(ctx.conversationId, ctx.action?.app ?? app)
  // On a password manager's page (the one the steps acted on, or the one they left the window on): its words as that
  // page is read, in the state and in what each step says of its element.
  const pages = [...(Array.isArray(r?.pages) ? r.pages : []), ...(Array.isArray(r?.state?.pages) ? r.state.pages : [])]
  const state = readable(ctx, r?.state, pages)
  rememberAxState(ctx, state, target)
  noteChannelCodes(ctx, state)
  const did: any[] = onVault(pages) ? (r?.steps ?? []).map((s: any) => (typeof s?.element === 'string' ? { ...s, element: hideVaultLines(s.element, ctx.conversationId) } : s)) : (r?.steps ?? [])
  const images: { mime: string; data: string }[] = []
  const lockedObservation = r?.observationError?.code === 'screen_locked' || state?.locked === true
  if (state?.screenshot && !lockedObservation && !r?.observationError) {
    rememberShot(ctx, app, { ...state.screenshot, bundleId: state.app?.bundleId, name: state.app?.name })
    const img = takeImage(state.screenshot)
    if (img) images.push(img)
  } else dropImage(state?.screenshot)
  const outcome = lockedObservation
    ? `La entrada ya se envió; la Mac se bloqueó antes de comprobar su resultado. ${Number(r?.remainingSteps) > 0 ? `Quedan ${r.remainingSteps} pasos SIN ejecutar. ` : ''}Conserva los pasos ejecutados y no los repitas automáticamente. ${LOCKED_MAC}`
    : r?.observationError
    ? `Entrada enviada, pero no pude comprobar su resultado. ${Number(r?.remainingSteps) > 0 ? `Quedan ${r.remainingSteps} pasos SIN ejecutar. ` : ''}Conserva los pasos registrados y vuelve a observar antes de decidir cómo seguir. No repitas automáticamente el último paso.`
    : r?.observationRequired || r?.ok === false
    ? `Entrada enviada; verifica el estado mostrado antes de continuar. ${Number(r?.remainingSteps) > 0 ? `Quedan ${r.remainingSteps} pasos SIN ejecutar. ` : ''}No repitas automáticamente el último paso: su efecto aún no está confirmado.`
    : 'Hecho:'
  const content = `${said.waited ?? ''}${outcome}\n${stepsText(did)}${state ? `\n\n${stateText(state, { acted: true })}` : ''}${images.length ? `\n\n${shotNote(state.screenshot)}` : ''}`
  return { content, images: images.length ? images : undefined, tainted: true }
}

// ── Tools ──

const elementParam = num('Su número [N] en la última lectura (mac_ui)')
const appParam = str('Nombre o bundle id; nómbrala siempre (sin ella, la del frente: suele ser Faro)')

const macApps = defineTool<{}>({
  name: 'mac_apps',
  group: 'mac',
  description: 'Lista las apps abiertas en la Mac y cuál está al frente.',
  parameters: obj({}),
  describe: () => ({ tool: 'mac_apps', category: 'mac', tier: 0, title: sayx('computer.verAppsAbiertas'), details: {} }),
  async run(_a, ctx) {
    const out = await reading<any>(ctx, 'apps', {})
    const apps: any[] = out?.apps ?? []
    return { content: apps.map((a) => `${a.active ? '▶ ' : '  '}${a.name} (${a.bundleId ?? 'sin id'})`).join('\n') || 'No hay apps abiertas.' }
  },
})

const macOpen = defineTool<{ app: string; al_frente?: boolean }>({
  name: 'mac_open_app',
  group: 'mac',
  description:
    'Abre una app de la Mac o la trae al frente, aun sin permiso de Accesibilidad. Por defecto detrás, sin quitarle el foco a tu persona; si pide abrirla o verla («abre Telegram»), al_frente: true. Abre apps con esta, no con la terminal.',
  parameters: obj({ app: str('Nombre («Notas») o bundle id'), al_frente: bool('Traerla al frente (si quiere verla)') }, ['app']),
  describe: (a) => {
    // Never a bundle outside the application folders (one the shell box wrote would run outside it).
    checkApp(a.app)
    const title = `${a.al_frente ? 'Abrir y traer al frente' : 'Abrir'} ${a.app}`
    return sensitiveApp(a.app)
      ? { tool: 'mac_open_app', category: 'mac_sensitive', tier: 2, title, details: {}, app: a.app }
      : { tool: 'mac_open_app', category: 'mac', tier: 1, title, details: {}, app: a.app }
  },
  async run(a, ctx) {
    const said: { waited?: string } = {}
    const r = await acting<any>(ctx, 'open', { app: a.app, ...(a.al_frente ? { activate: true } : {}) }, undefined, said)
    const name = r?.name ?? a.app
    const where = a.al_frente ? (r?.active === false ? `, pero no pude traerla al frente${r?.locked ? ' (la pantalla está bloqueada)' : ''}` : ' y al frente') : ' en segundo plano'
    const what = `${r?.launched ? 'abierta' : 'ya estaba abierta'}${where}`
    // Opening needs no permission; reading and pressing inside it do.
    const limits = r?.accessibility === false ? ` Puedo abrirla, pero sin el permiso de Accesibilidad no puedo leerla ni pulsar en ella: ${a.al_frente ? 'tu persona ya la tiene delante; ' : ''}para lo demás usa la conexión de la app o el navegador.` : ''
    return { content: `${said.waited ?? ''}${name} ${what}.${limits}` }
  },
})

const macUi = defineTool<{ app?: string; window?: number; full?: boolean; screenshot?: boolean }>({
  name: 'mac_ui',
  group: 'mac',
  description:
    'Lee una app de la Mac, en segundo plano (la abre si hace falta), como árbol de accesibilidad: cada elemento con un número [N] estable para las demás mac_*. Tras actuar devuelve solo los cambios (+ nuevo, ~ cambió, - ya no está).',
  parameters: obj({ app: appParam, window: num('Índice de la ventana (por defecto la activa)'), full: bool('Árbol completo en vez de los cambios'), screenshot: bool('Adjuntar una captura, solo si el árbol no basta (lienzos, juegos, diseño)') }),
  describe: (a) => ({ tool: 'mac_ui', category: 'mac', tier: 0, title: sayx('computer.mirarV', { v: a.app ?? 'la app al frente' }), details: {}, app: a.app }),
  async run(a, ctx) {
    const path = a.screenshot ? shotPath() : undefined
    const st = readable(ctx, await reading<any>(ctx, 'state', { ...(a.app ? { app: a.app } : {}), ...(a.window !== undefined ? { window: a.window } : {}), full: !!a.full, ...(path ? { screenshot: true, out: path } : {}) }, 40_000))
    rememberAxState(ctx, st, a.app)
    noteChannelCodes(ctx, st)
    const images: { mime: string; data: string }[] = []
    if (st?.screenshot && !st.locked) {
      rememberShot(ctx, a.app, { ...st.screenshot, bundleId: st.app?.bundleId, name: st.app?.name })
      const img = takeImage(st.screenshot)
      if (img) images.push(img)
    } else dropImage(st?.screenshot)
    // An app's interface shows what others wrote (mail, messages, web pages): untrusted content.
    return { content: `${stateText(st)}${images.length ? `\n\n${shotNote(st.screenshot)}` : ''}`, images: images.length ? images : undefined, tainted: true }
  },
})

/**
 * An app's front window, pictured (even when covered) under the rules every picture of the Mac has: none of a
 * password manager's page nor of a window that holds what the Cofre or she wrote (said as a refusal), none while
 * the Mac is locked (`st` says so, without a picture).
 */
async function windowShot(ctx: ToolContext, app: string): Promise<{ st: any; image?: { mime: string; data: string } }> {
  const out = shotPath()
  const read = await reading<any>(ctx, 'state', { app, screenshot: true, out, max: 60, quiet: true }, 40_000).catch(async (e) => {
    // Without Accessibility the window can still be captured (Screen Recording alone): the app's front window.
    if (!(e instanceof MacToolError) || e.code !== 'no_accessibility') throw e
    const info = await reading<any>(ctx, 'screenshot', { out, app, 'max-width': 1440 }, 40_000)
    return { app: info.app, window: info.title, screenshot: info, pages: info.pages }
  })
  const st = readable(ctx, read)
  if (st?.locked) {
    dropImage(st.screenshot)
    return { st }
  }
  if (st?.noPicture) {
    dropImage(st.screenshot)
    throw new ToolError(NO_PICTURE[st.noPicture as NoPicture])
  }
  // A picture of one of her channels shows the codes sent to her as a reading of it does: the window's words are read
  // for them here (and stay here). Where they cannot be read, there is no picture of it either. Centro de notificaciones
  // is read as on a picture of the whole screen: within SCREEN_CODES_MS, and the picture goes even without its words.
  if (st?.app?.bundleId === NOTIFICATION_CENTER) {
    const words = await codesRead(ctx, NOTIFICATION_CENTER).catch(() => undefined)
    if (words !== TOO_SLOW) noteChannelCodes(ctx, words)
  } else if (herChannel(st)) {
    noteChannelCodes(ctx, await reading<any>(ctx, 'state', { app, full: true, quiet: true }, 40_000).catch((e) => {
      dropImage(st.screenshot)
      throw e
    }))
  }
  rememberShot(ctx, app, { ...st.screenshot, bundleId: st.app?.bundleId, name: st.app?.name })
  return { st, image: takeImage(st.screenshot) }
}

/**
 * The window of the app this conversation is working in, for a visual that names «screen» to show her
 * (tools/visual-media.ts): the same picture, under the same rules, as mac_screenshot.
 */
export async function windowPicture(ctx: ToolContext): Promise<{ mime: string; data: string }> {
  const app = lastApps.get(ctx.conversationId)
  if (!app) throw new ToolError('No has usado ninguna app de la Mac en esta conversación.')
  try {
    const { st, image } = await windowShot(ctx, app)
    if (!image) throw new ToolError(st?.locked ? 'La sesión de la Mac está bloqueada: ahora no hay nada que capturar.' : 'La app no tiene ninguna ventana que se pueda capturar ahora.')
    return image
  } catch (e) {
    // What the Cofre wrote there is taken out of a refusal's words, as in every mac_* tool.
    if (e instanceof Error) e.message = cofreless(ctx.conversationId, e.message)
    throw e
  }
}

/**
 * What one read for codes may take on a picture of the whole screen: past it the picture goes without (a banner's words
 * are not worth a slow capture). The helper's own limit for the call is only for a read that never comes back.
 */
const SCREEN_CODES_MS = 2500
const SCREEN_CODES_HELPER_MS = 10_000
const TOO_SLOW = Symbol('too slow')

/** A read given up on after `ms` (SCREEN_CODES_MS, for codes): it goes on in the helper and nobody waits for it. */
function capped<T>(read: Promise<T>, ms = SCREEN_CODES_MS): Promise<T | typeof TOO_SLOW> {
  read.catch(() => {})
  let timer: NodeJS.Timeout
  const late = new Promise<typeof TOO_SLOW>((resolve) => (timer = setTimeout(() => resolve(TOO_SLOW), ms)))
  return Promise.race([read, late]).finally(() => clearTimeout(timer))
}

/**
 * An app's words, read for her codes and nothing else (capped): the helper stops its own crawl at the same budget, as
 * it runs one request at a time and the model's next step on the Mac would wait behind it.
 */
const codesRead = (ctx: ToolContext, app: string) =>
  capped(reading<any>(ctx, 'state', { app, full: true, quiet: true, passive: true, budget: SCREEN_CODES_MS / 1000 }, SCREEN_CODES_HELPER_MS))

/**
 * A picture of the whole screen shows what her channels show on it: a banner of Centro de notificaciones, a window of
 * Mensajes, WhatsApp or Telegram. Their words are read for codes as a picture of one of those windows does, and kept
 * for this conversation (her-codes.ts). Only those apps are read, and a message app only if a window of it is on
 * screen; a read that takes more than SCREEN_CODES_MS ends the reading, and none stops the picture.
 */
async function noteScreenCodes(ctx: ToolContext): Promise<void> {
  try {
    const bundles = [NOTIFICATION_CENTER]
    const onScreen = await capped(reading<any>(ctx, 'windows', { passive: true }, SCREEN_CODES_HELPER_MS)).catch(() => undefined)
    if (onScreen === TOO_SLOW) return
    for (const w of Array.isArray(onScreen?.windows) ? onScreen.windows : []) if (MESSAGE_APPS.has(w?.bundleId) && !bundles.includes(w.bundleId)) bundles.push(w.bundleId)
    for (const app of bundles) {
      const st = await codesRead(ctx, app).catch(() => undefined)
      if (st === TOO_SLOW) return
      noteChannelCodes(ctx, st)
    }
  } catch {
    // Nothing to note, or nothing readable: the picture goes as before.
  }
}

const macScreenshot = defineTool<{ app?: string }>({
  name: 'mac_screenshot',
  group: 'mac',
  description: 'Captura la ventana de una app (aunque esté tapada) o, sin app, la pantalla, cuando mac_ui no basta; sus x/y en píxeles sirven para mac_click.',
  parameters: obj({ app: str('App (por defecto la pantalla principal)') }),
  describe: (a) => ({ tool: 'mac_screenshot', category: 'mac', tier: 0, title: sayx('computer.capturaDeV', { v: a.app ?? 'la pantalla' }), details: {}, app: a.app }),
  async run(a, ctx) {
    if (a.app) {
      const { st, image } = await windowShot(ctx, a.app)
      if (st?.locked) return { content: stateText(st), tainted: true }
      return { content: `Captura de ${st.app?.name ?? a.app}${st.window ? ` («${st.window}»)` : ''}: ${st.screenshot?.width}×${st.screenshot?.height} px.`, images: image ? [image] : undefined, tainted: true }
    }
    const out = shotPath()
    const info = await reading<any>(ctx, 'screenshot', { out, 'max-width': 1440 }, 40_000)
    if (onVault(info?.pages)) {
      dropImage(info)
      throw new ToolError('No hago una captura de la pantalla ahora: en ella hay una ventana de navegador con un gestor de contraseñas de tu persona. Captura la app que necesites (mac_screenshot con app) o léela con mac_ui.')
    }
    await noteScreenCodes(ctx)
    rememberShot(ctx, undefined, info, true)
    const img = takeImage(info)
    return { content: `Captura de la pantalla ${info.width}×${info.height}.`, images: img ? [img] : undefined, tainted: true }
  },
})

const macClick = defineTool<{ app?: string; element?: number; x?: number; y?: number; button?: 'left' | 'right'; double?: boolean; foreground?: boolean; efecto?: Effect; para_que?: string }>({
  name: 'mac_click',
  group: 'mac',
  description:
    'Pulsa un elemento [N] por accesibilidad, con la app en segundo plano; sin número, x/y en píxeles de su última captura. Devuelve los cambios.',
  parameters: obj({
    app: appParam,
    element: elementParam,
    x: num('X en píxeles de la captura (solo sin element)'),
    y: num('Y en píxeles de la captura'),
    button: str('Botón', { enum: ['left', 'right'] }),
    double: bool('Doble clic'),
    foreground: bool('Traerla al frente un momento, si en segundo plano no funcionó'),
    ...effectParams(),
  }, ['efecto', 'para_que']),
  describe: async (a, ctx) => judge(ctx, 'mac_click', a.app, [prepareStep(ctx, a.app, clickStep(a))], a),
  async run(a, ctx) {
    try {
      return await runSteps(ctx, a.app, [clickStep(a)], { foreground: a.foreground })
    } catch (err) {
      if (!(err instanceof MacToolError) || err.code !== 'ref_not_found' || err.restarted || a.element === undefined) throw err
      // The [N] it approved is gone. A control with the same name may stand there now, but in a state of the app the
      // agent never read (another row selected, a sheet open, another page in a browser), where the same «Eliminar»
      // acts on something else: it is named as a fact and never pressed.
      const twin = await sameControlNow(ctx, a).catch(() => undefined)
      if (twin?.status === 'unique') err.message += ` No pulsé nada. En la app tal como está ahora hay un control igual (mismo tipo y nombre, en la misma ventana) con el número [${twin.id}], en un estado que no has leído.`
      else if (twin?.status === 'ambiguous') err.message += ` No pulsé nada. En la app tal como está ahora hay ${twin.count} controles iguales en la misma ventana.`
      throw err
    }
  },
})

/** How long the read behind mac_click's hint may take: a refusal does not wait longer for its hint. */
const HINT_MS = 1_000

/** Where a control the agent read as [N] would be in the app as it is now, by its identity (findUniqueAxRelocation). */
async function sameControlNow(ctx: ToolContext, a: { app?: string; element?: number }): Promise<ReturnType<typeof findUniqueAxRelocation> | undefined> {
  const target = a.app || ctx.action?.app
  const judged = judgedElement.get(a)
  const wanted =
    lookupAxIdentity(ctx, [judged?.app?.bundleId ?? undefined, ctx.action?.app, target, judged?.app?.name], Number(a.element)) ??
    (judged?.role
      ? {
          appKey: appKeyOf(judged.app, target),
          window: judged.window,
          windowId: judged.windowId,
          role: canonRole(judged.role),
          subrole: judged.subrole ? canonRole(judged.subrole) : undefined,
          title: judged.title,
          label: judged.label,
          identifier: judged.identifier,
          secure: judged.secure,
        }
      : undefined)
  if (!wanted || wanted.secure) return undefined
  // A read for the hint alone, which the agent does not see: passive, so nobody owns the helper's «changes» baseline it
  // moves (the agent's next mac_ui comes whole and shows what changed); and short, the crawl and the wait cut at HINT_MS.
  const read = await capped(reading<any>(ctx, 'state', { ...(target ? { app: target } : {}), full: true, quiet: true, passive: true, budget: HINT_MS / 1000 }, HINT_MS + 4_000), HINT_MS)
  const st = read === TOO_SLOW ? undefined : readable(ctx, read)
  if (!st || typeof st.text !== 'string') return undefined
  return findUniqueAxRelocation(wanted, parseStateLines(st.text), appKeyOf(st.app, target), {
    window: typeof st.window === 'string' ? st.window : undefined,
    windowId: typeof st.windowId === 'number' ? st.windowId : undefined,
  })
}

function clickStep(a: { element?: number; x?: number; y?: number; button?: string; double?: boolean }): Step {
  if (a.element === undefined && (a.x === undefined || a.y === undefined)) throw new ToolError('Indica element (el número [N]) o x e y de una captura')
  return { action: 'click', element: a.element, x: a.x, y: a.y, button: a.button === 'right' ? 'right' : 'left', count: a.double ? 2 : 1 }
}

const macPress = defineTool<{ app?: string; element: number; action?: string; efecto?: Effect; para_que?: string }>({
  name: 'mac_press',
  group: 'mac',
  description: 'Hace una acción secundaria de un elemento [N], de las que muestra entre paréntesis (ShowMenu, Increment, Expand…). No inventes nombres de acción.',
  parameters: obj({ app: appParam, element: elementParam, action: str('Tal como sale en la lectura (por defecto Press)'), ...effectParams() }, ['element', 'efecto', 'para_que']),
  describe: (a, ctx) => judge(ctx, 'mac_press', a.app, [{ action: 'secondary', element: Number(a.element), name: a.action ?? 'Press' }], a),
  async run(a, ctx) {
    return runSteps(ctx, a.app, [{ action: 'secondary', element: Number(a.element), name: a.action ?? 'Press' }])
  },
})

/**
 * In one of her real browsers (Chrome, Safari…), the page a field is on, as the helper read it from the browser itself
 * and never from what the page says: `origin` when it could be read, and `site` only when that page is https (a web
 * password goes nowhere else), named as Faro's own browser names a site. Undefined outside a browser: a web view
 * inside any other app is that app, whatever address it shows.
 */
function pageOf(d: Described): { origin?: string; site?: string } | undefined {
  if (!d.browser) return undefined
  let url: URL | undefined
  try {
    url = new URL(String(d.pageOrigin ?? ''))
  } catch {}
  return { origin: url ? d.pageOrigin : undefined, site: url?.protocol === 'https:' ? normalizeDomain(url.hostname) : undefined }
}

/**
 * Logins of her Cofre this agent may use in a field: those saved for its app (its bundle id or its name, as she wrote
 * it) when the field is the app's own, and on a page of her browser those Faro's own browser would fill on that site
 * (loginsHere: the exact site or its service's own sign-in hosts, never a subdomain; the site is a host, whatever its
 * port, as the Cofre keeps it and as browser_fill_login matches it). A field inside the web content of a browser
 * (`web`) is a page's, never the browser's: a login saved for «Safari» or «Chrome» is not written into whatever page
 * is open there.
 */
function cofreFor(ctx: ToolContext, app: { name?: string; bundleId?: string | null }, account: string, where: { site?: string; web?: boolean }, approvedId?: string): { id: string; label: string; username: string | null; authMethod?: string } | undefined {
  let items: any[] = []
  try {
    items = ctx.app.vault?.list?.() ?? []
  } catch {}
  // Saved with the app's name or bundle id, or for its service («Proton Mail» or proton.me for the Proton Mail app).
  // An expired login is not offered (the same wall as a revoked one); `secret()` would refuse it anyway.
  const mine = where.web ? [] : items.filter((i) => i.kind === 'login' && !Vault.isExpired(i) && (i.agents ?? []).includes(ctx.agent.id) && (i.domains ?? []).some((d: string) => appCovers(String(d), app)))
  const here = where.site ? loginsHere(ctx, where.site).items.filter((i: any) => !mine.some((m) => m.id === i.id)) : []
  const want = account.trim()
  return pickCredential([...mine, ...here], want, approvedId)
}

/** Why the Cofre has nothing usable for this app: revoked or expired first, then what it does hold. */
function missingAppNote(ctx: ToolContext, app: { name?: string; bundleId?: string | null }): string {
  const match = (d: string) => appCovers(String(d), app)
  // Revoked or expired first; if neither, what it does have: the label may just be wrong.
  return custodyNote(ctx, match) || appAccountsNote(ctx, app, match)
}

/**
 * What the agent hears when the Cofre has no login for a password field. In a browser the field belongs to a page, so
 * it is told about the site (the browser's own name would send it looking for an account of «Google Chrome»), with
 * the notes Faro's own browser gives there; a page that is not https, or whose site could not be read, gets no web
 * password at all, and that is hers to type.
 */
function noCofreLogin(ctx: ToolContext, app: { name?: string; bundleId?: string | null }, page: ReturnType<typeof pageOf>, element: number, web = false): string {
  const add = ' Consulta vault_accounts o importa el archivo indicado con vault_import_file. Si falta una cuenta, ofrece la entrada privada del Cofre; no pidas pegar la contraseña en el chat.'
  // A field of a page is never the browser's own: what she saved for the browser as an app says nothing here.
  const forApp = web ? '' : missingAppNote(ctx, app)
  if (forApp) return forApp.trim() + add
  const hers = ' Si hay que entrar ahí, pídele a tu persona que la escriba ella con mac_handoff (se acepta sin más intentos). No busques esa contraseña por otra vía.'
  if (!page && web) {
    onlySheTypes(ctx.conversationId)
    return `[${element}] está en una página de ${app.name}, y Faro no ha comprobado quién firma ese navegador: el Cofre solo rellena la contraseña de un sitio en Safari, Chrome o DuckDuckGo tal como los firman sus fabricantes.${hers}`
  }
  if (!page) return `No tienes ninguna cuenta del Cofre para ${app.name}.${add}`
  if (page.site) return `No tienes ninguna cuenta del Cofre para ${page.site} que puedas usar.${missingNote(ctx, page.site, loginsHere(ctx, page.site).parent)}${add}`
  onlySheTypes(ctx.conversationId)
  return page.origin
    ? `[${element}] está en una página que no usa una conexión segura (${page.origin}): el Cofre solo rellena la contraseña de un sitio en páginas https.${hers}`
    : `No pude leer de qué sitio es la página de [${element}] en ${app.name}, y sin saberlo el Cofre no elige una cuenta para ella. Vuelve a leer la app con mac_ui y repite el paso.${hers}`
}

/**
 * A password field inside a frame whose page (or a page around it) is another site's gets nothing from the Cofre, as
 * in Faro's own browser (browser_fill_login): that page decides what she sees around the frame, where her clicks go
 * and which field holds the focus while the frame's is written. Hers to type, so the handoff is owed.
 */
function refuseFramed(ctx: ToolContext, d: Described, element: number) {
  if (!d.framedIn) return
  onlySheTypes(ctx.conversationId)
  const frame = pageOf(d)?.site ?? d.pageOrigin ?? 'otro sitio'
  throw new ToolError(
    `[${element}] está dentro de un marco de ${frame} incrustado en una página de ${d.framedIn}: el Cofre solo rellena la contraseña de un sitio en su propia página, no en un marco dentro de la página de otro. ` +
      'Si de verdad es su formulario de entrar, pásale el control a tu persona con mac_handoff (se acepta sin más intentos). No busques esa contraseña por otra vía.',
  )
}

/**
 * mac_set_text with `cofre`: her Cofre's password for this app into its password field [N], only in «Automático»,
 * never shown to the model. A login of the Cofre is credentials (asked with Face ID in «Pregúntame antes», where this
 * is not offered: there the person types it). In her real browser the login is the one saved for the site of the page
 * the field is on, which the gate then judges as it does a sign-in on that site.
 */
async function cofreAction(ctx: ToolContext, a: { app?: string; element: number; cofre?: string }): Promise<Action> {
  checkApp(a.app)
  if (!a.app) throw new ToolError('Nombra la app con app («Telegram», «Spotify»…): la contraseña del Cofre va solo a la app para la que la guardó.')
  const base = await reading<Described>(ctx, 'describe', { app: a.app, element: Number(a.element) }, 10_000)
  const app = { name: base.app?.name ?? a.app, bundleId: base.app?.bundleId }
  if (!base.secure) {
    if (!TEXT_FIELD.test(base.role ?? '')) throw new ToolError(`[${a.element}] no es un campo de contraseña: la contraseña del Cofre solo va en uno. Vuelve a leer la app con mac_ui.`)
    // A field the app does not mark as secure can be read back, so the Cofre never writes there: she types it.
    onlySheTypes(ctx.conversationId)
    throw new ToolError(
      `[${a.element}] es un campo de texto que la app no marca como contraseña, y lo que se escribe ahí se puede volver a leer: el Cofre no escribe en él, tampoco si insistes. ` +
        'Pídele a tu persona que la escriba ella: llama ahora a mac_handoff diciéndole qué campo rellenar (se acepta sin más intentos). ' +
        'No busques esa contraseña por otra vía: ni la terminal ni el Llavero, ni el portapapeles, ni un gestor de contraseñas, ni leyéndola en otra app.',
    )
  }
  refuseFramed(ctx, base, Number(a.element))
  const page = pageOf(base)
  const item = cofreFor(ctx, app, String(a.cofre ?? ''), { site: page?.site, web: base.webContent })
  if (!item) throw new ToolError(noCofreLogin(ctx, app, page, Number(a.element), base.webContent))
  // A login that signs in with a code has no password to write: said before anyone is asked to approve it.
  if (item.authMethod === 'email_code') throw new ToolError(sayx('vault.passwordlessNoSecret'))
  return {
    tool: 'mac_set_text',
    category: 'credentials',
    tier: 3,
    title: sayx('computer.escribirLaContrasenaDelCofre', { label: item.label, app: app.name }),
    details: { App: app.name, ...(page?.site ? { Sitio: page.site } : {}), Cuenta: item.label, Paso: describeStep({ action: 'set_value', element: Number(a.element), value: '' }, labelOf(base) || base.line, true) },
    app: app.bundleId ?? a.app,
    ...(page?.site ? { domain: page.site } : {}),
    vaultItem: item.id,
  }
}

const macSetText = defineTool<{ app?: string; element: number; text?: string; cofre?: string; efecto?: Effect; para_que?: string }>({
  name: 'mac_set_text',
  group: 'mac',
  description:
    'Pone el valor de un campo [N] (reemplaza su contenido), elige una opción de un desplegable por su nombre o mueve un deslizador. ' +
    'En un campo de contraseña usa cofre, una cuenta permitida para esa app: Faro la rellena en privado, sin que veas ni pidas el secreto. En un navegador de verdad (Chrome, Safari…) va la del sitio de la página, si es https.',
  parameters: obj({ app: appParam, element: elementParam, text: str('Texto, opción o número'), cofre: str('Cuenta del Cofre (id, etiqueta o usuario único); solo en campos de contraseña'), ...effectParams() }, ['element']),
  describe: (a, ctx) => {
    if (a.cofre !== undefined && a.cofre !== null) return cofreAction(ctx, a)
    if (a.text === undefined) throw new ToolError('Indica text (o, en un campo de contraseña y en modo automático, cofre)')
    return judge(ctx, 'mac_set_text', a.app, [{ action: 'set_value', element: Number(a.element), value: a.text }], a)
  },
  async run(a, ctx) {
    if (a.cofre !== undefined && a.cofre !== null) {
      const base = await reading<Described>(ctx, 'describe', { app: a.app, element: Number(a.element) }, 10_000)
      const app = { name: base.app?.name ?? a.app, bundleId: base.app?.bundleId }
      if (ctx.action?.app && app.bundleId && ctx.action.app !== app.bundleId) throw new ToolError('La app cambió desde que se aprobó; vuelve a leerla.')
      if (!base.secure) throw new ToolError(`[${a.element}] ya no es un campo de contraseña; vuelve a leer la app con mac_ui.`)
      // The page is looked at again: what was approved for one site is not written on another the tab moved to.
      refuseFramed(ctx, base, Number(a.element))
      const page = pageOf(base)
      if (ctx.action?.domain && page?.site !== ctx.action.domain) throw new ToolError('La página cambió desde que se aprobó; no relleno credenciales aquí. Vuelve a leer la app con mac_ui.')
      const item = cofreFor(ctx, app, String(a.cofre ?? ''), { site: page?.site, web: base.webContent }, ctx.action?.vaultItem)
      if (!item) throw new ToolError(`Ya no tienes una cuenta del Cofre para ${page?.site ?? app.name} que puedas usar.${page?.site ? missingNote(ctx, page.site, loginsHere(ctx, page.site).parent) : base.webContent ? '' : missingAppNote(ctx, app)}`)
      const secret = await ctx.app.vault.secret<{ password: string }>(item.id, ctx.action?.title, ctx.agent.id, { incognito: fromIncognito(ctx) })
      // From here on this password is not said back in this conversation, whatever the app shows of it, and the agent
      // does not type it itself either (masked-secrets.ts): before the write, so that its own result is covered too.
      rememberWritten(ctx.conversationId, secret.password)
      rememberMasked(ctx.conversationId, secret.password)
      // The origin that justified this login goes with the secret: between this look and the write the tab can
      // still navigate, and only the helper, where it writes, can tell.
      const writeSecretStep = () => runSteps(ctx, a.app, [{ action: 'set_value', element: Number(a.element), value: secret.password }], { secret: true, pageOrigin: page?.origin })
      let r: Awaited<ReturnType<typeof runSteps>>
      try {
        r = await writeSecretStep()
      } catch (err) {
        if (!isPreWriteFocusError(err)) throw err
        // One safe focus retry (never passes the secret in the focus step), followed by strict revalidation of
        // app, window, role, subrole, secure flag, frame/origin and vault grant before touching the field again.
        await acting<any>(ctx, 'act', { ...(a.app ? { app: a.app } : {}), steps: [{ action: 'focus', element: Number(a.element) }], state: false }, 15_000).catch(() => { throw err })
        const live = await reading<Described>(ctx, 'describe', { app: a.app, element: Number(a.element) }, 10_000)
        const liveApp = { name: live.app?.name ?? a.app, bundleId: live.app?.bundleId }
        const sameApp =
          (!!app.bundleId && liveApp.bundleId === app.bundleId) ||
          (!app.bundleId && !!app.name && !!liveApp.name && liveApp.name.toLowerCase() === app.name.toLowerCase())
        if (!sameApp || (ctx.action?.app && liveApp.bundleId !== ctx.action.app)) {
          throw new ToolError('La app cambió al recuperar el foco; no escribí la contraseña. Vuelve a leerla con mac_ui.')
        }
        if (!sameWindowIdentity(base, live)) {
          throw new ToolError('La ventana cambió al recuperar el foco; no escribí la contraseña. Vuelve a leer la app con mac_ui.')
        }
        if (!live.secure || live.role !== base.role || live.subrole !== base.subrole) {
          throw new ToolError(`[${a.element}] cambió o ya no es un campo de contraseña seguro tras enfocar; no escribí la contraseña. Vuelve a leer la app con mac_ui.`)
        }
        refuseFramed(ctx, live, Number(a.element))
        const livePage = pageOf(live)
        if (livePage?.site !== page?.site || livePage?.origin !== page?.origin || (ctx.action?.domain && livePage?.site !== ctx.action.domain)) {
          throw new ToolError('La página cambió al recuperar el foco; no escribí la contraseña. Vuelve a leer la app con mac_ui.')
        }
        const liveItem = cofreFor(ctx, liveApp, String(a.cofre ?? ''), { site: livePage?.site, web: live.webContent }, ctx.action?.vaultItem)
        if (!liveItem || liveItem.id !== item.id) {
          throw new ToolError('El permiso de esta cuenta cambió al recuperar el foco; no escribí la contraseña.')
        }
        r = await writeSecretStep()
      }
      try {
        ctx.app.activity?.add(ctx.agent.id, 'credentials', sayx('browserTools.usoLaCuentaLabelEnDomain', { label: item.label, domain: page?.site ?? app.name ?? '' }))
      } catch {}
      return { ...r, content: `La contraseña de «${item.label}» está puesta (no se te muestra).\n${r.content}` }
    }
    try {
      return await runSteps(ctx, a.app, [{ action: 'set_value', element: Number(a.element), value: a.text }])
    } catch (err) {
      const target = a.app || ctx.action?.app
      const judged = judgedElement.get(a)
      const before = judged
        ? {
            appKey: appKeyOf(judged.app, target),
            window: judged.window,
            windowId: judged.windowId,
            role: canonRole(judged.role),
            subrole: judged.subrole ? canonRole(judged.subrole) : undefined,
            secure: !!judged.secure,
          }
        : lookupAxIdentity(ctx, [ctx.action?.app, target], Number(a.element))
      if (!isPreWriteFocusError(err) || !before) throw err
      await acting<any>(ctx, 'act', { ...(target ? { app: target } : {}), steps: [{ action: 'focus', element: Number(a.element) }], state: false }, 15_000).catch(() => { throw err })
      const live = await reading<Described>(ctx, 'describe', { ...(target ? { app: target } : {}), element: Number(a.element) }, 10_000)
      const liveAppKey = appKeyOf(live.app, target)
      const liveSub = live.subrole ? canonRole(live.subrole) : undefined
      if (
        !before.appKey ||
        !liveAppKey ||
        liveAppKey.toLowerCase() !== before.appKey.toLowerCase() ||
        !sameWindowIdentity(before, live) ||
        canonRole(live.role) !== canonRole(before.role) ||
        liveSub !== before.subrole ||
        !!live.secure !== !!before.secure
      ) {
        throw new ToolError(`[${a.element}] cambió de app, ventana o campo al recuperar el foco; no escribí nada. Vuelve a leer la app con mac_ui.`)
      }
      return runSteps(ctx, target, [{ action: 'set_value', element: Number(a.element), value: a.text }])
    }
  },
})

const macKeyboard = defineTool<{ app?: string; text?: string; combo?: string; element?: number; repeat?: number; foreground?: boolean; efecto?: Effect; para_que?: string }>({
  name: 'mac_keyboard',
  group: 'mac',
  description:
    'Escribe texto (donde está el cursor, o en element) y/o pulsa una tecla o atajo en una app, en segundo plano. combo: "Return", "Tab", "cmd+s", "shift+Tab", "Escape", "Page_Down"… ' +
    'Return suele enviar: con Return o un atajo di efecto y para_que. Para la terminal, shell_run. Contraseñas: cofre en mac_set_text; si no, mac_handoff (nunca por chat). Nunca escribas la clave de desbloqueo de la Mac.',
  parameters: obj({ app: appParam, text: str('Texto a escribir'), combo: str('Tecla o atajo'), element: num('Elemento [N] donde escribir'), repeat: num('Veces que se pulsa la tecla'), foreground: bool('Traerla al frente un momento, si en segundo plano no funcionó'), ...effectParams() }),
  describe: async (a, ctx) => judge(ctx, 'mac_keyboard', a.app, keyboardSteps(a), a),
  async run(a, ctx) {
    return runSteps(ctx, a.app, keyboardSteps(a), { foreground: a.foreground })
  },
})

function keyboardSteps(a: { text?: string; combo?: string; element?: number; repeat?: number }): Step[] {
  const steps: Step[] = []
  if (a.text) steps.push({ action: 'type', text: a.text, element: a.element })
  if (a.combo) steps.push({ action: 'key', key: a.combo, repeat: a.repeat, element: a.text ? undefined : a.element })
  if (!steps.length) throw new ToolError('Indica text, combo o ambos')
  return steps
}

const macScroll = defineTool<{ app?: string; element?: number; x?: number; y?: number; direction: string; pages?: number }>({
  name: 'mac_scroll',
  group: 'mac',
  description: 'Desplaza por páginas una lista, documento o página de una app en segundo plano, sobre un elemento [N] o un punto de la captura.',
  parameters: obj({ app: appParam, element: elementParam, x: num('X en píxeles de la captura'), y: num('Y en píxeles'), direction: str('Dirección', { enum: ['up', 'down', 'left', 'right'] }), pages: num('Páginas (por defecto 1)') }, ['direction']),
  describe: (a) => ({ tool: 'mac_scroll', category: 'mac', tier: 0, title: sayx('computer.desplazarEnV', { v: a.app ?? 'la app al frente' }), details: {}, app: a.app }),
  async run(a, ctx) {
    return runSteps(ctx, a.app, [{ action: 'scroll', element: a.element, x: a.x, y: a.y, direction: a.direction, pages: a.pages }])
  },
})

const macMenu = defineTool<{ app: string; path: string; efecto?: Effect; para_que?: string }>({
  name: 'mac_menu',
  group: 'mac',
  description: 'Elige un elemento de la barra de menús de una app, también en segundo plano, p. ej. "Archivo>Exportar como PDF…".',
  parameters: obj({ app: str('App'), path: str('Ruta del menú separada por >'), ...effectParams() }, ['app', 'path', 'efecto', 'para_que']),
  describe: (a, ctx) => judge(ctx, 'mac_menu', a.app, [{ action: 'menu', path: a.path }], a),
  async run(a, ctx) {
    return runSteps(ctx, a.app, [{ action: 'menu', path: a.path }])
  },
})

/**
 * One step of mac_actions, every field declared (docs/auditoria-ui/05 M8): a model that sees what a step takes
 * fills it right the first time. Flat properties, which every provider accepts.
 */
export const MAC_STEP_SCHEMA = {
  type: 'object',
  properties: {
    action: str('Qué hace el paso', { enum: STEP_ACTIONS }),
    element: num('El [N] de la última lectura (mac_ui); obligatorio en secondary, set_value, select_text y focus'),
    x: num('click, scroll sin element: px de la última captura'),
    y: num('click, scroll sin element: px de la última captura'),
    from_x: num('drag: desde (px)'),
    from_y: num('drag: desde (px)'),
    to_x: num('drag: hasta (px)'),
    to_y: num('drag: hasta (px)'),
    text: str('type, paste: el texto; select_text: el texto a buscar'),
    value: str('set_value: el valor'),
    key: str('key: tecla o combinación («return», «cmd+f»)'),
    repeat: num('key: veces'),
    name: str('secondary: la acción («AXShowMenu»)'),
    path: str('menu: «Archivo > Nuevo»'),
    direction: str('scroll: dirección', { enum: ['up', 'down', 'left', 'right'] }),
    pages: num('scroll: pantallas'),
    button: str('click: botón', { enum: ['left', 'right'] }),
    count: num('click: 2 = doble clic'),
    modifiers: str('click: teclas a la vez («cmd», «shift+cmd»)'),
    prefix: str('select_text: texto justo antes'),
    suffix: str('select_text: texto justo después'),
    selection: str('select_text: qué dejar seleccionado', { enum: ['text', 'cursor_before', 'cursor_after'] }),
    format: str('paste: formato', { enum: ['text', 'html'] }),
    seconds: num('wait: segundos (máx. 5)'),
  },
  required: ['action'],
}

const macActions = defineTool<{ app?: string; steps: Step[]; foreground?: boolean; screenshot?: boolean; efecto?: Effect; para_que?: string }>({
  name: 'mac_actions',
  group: 'mac',
  description:
    'Varios pasos seguidos en una app en una sola llamada (más rápido); al final, los cambios. Cada campo del paso dice de qué action es. Agrupa lo que no dependa de ver el resultado. ' +
    'efecto y para_que: lo más fuerte que hace el conjunto (si pulsa, usa un menú, Return o un atajo).',
  parameters: obj(
    {
      app: appParam,
      steps: { type: 'array', description: 'Pasos en orden (máx. 30)', items: MAC_STEP_SCHEMA },
      foreground: bool('Traer la app al frente un momento si un paso lo necesita'),
      screenshot: bool('Adjuntar una captura al final'),
      ...effectParams(),
    },
    ['steps'],
  ),
  describe: async (a, ctx) => {
    if (!Array.isArray(a.steps) || !a.steps.length) throw new ToolError('steps debe ser una lista con al menos un paso')
    if (a.steps.length > 30) throw new ToolError('Como mucho 30 pasos por llamada')
    return judge(ctx, 'mac_actions', a.app, a.steps.map((s) => prepareStep(ctx, a.app, s)), a)
  },
  async run(a, ctx) {
    return runSteps(ctx, a.app, a.steps, { foreground: a.foreground, screenshot: a.screenshot })
  },
})

const macHandoff = defineTool<{ reason: string; motivo?: string }>({
  name: 'mac_handoff',
  group: 'mac',
  description:
    'Pausa la Mac y avisa; aún no entrega teclado remoto. Tu persona puede actuar allí o pulsar «Usar desde aquí» y luego «Teclado» en su iPhone. Espera «Listo, sigue». ' +
    'En «Pregúntame antes», para contraseñas, códigos, permisos del sistema, CAPTCHAs o lo que solo ella debe hacer. En modo automático con motivo codigo, captcha, huella o persona (si pidió intervenir), una vez. También cuando Faro se negó a escribir un secreto que solo ella puede escribir.',
  parameters: obj({ reason: str('Qué necesitas que haga, en una frase'), motivo: HANDOFF_MOTIVO }, ['reason']),
  describe: (a, ctx) => {
    checkHandoff(ctx, a.motivo)
    return { tool: 'mac_handoff', category: 'notify', tier: 0, title: sayx('computer.pasarteElControlDeLaMac', { reason: a.reason }), details: {} }
  },
  async run(a, ctx) {
    await expireStaleMacHandoffs(ctx.app).catch(() => undefined)
    const heldByOther = nativeViewState(ctx.app).held
    if (heldByOther && heldByOther !== ctx.conversationId) {
      throw new ToolError('Tu persona tiene el control de la Mac en otra conversación. Espera a que lo devuelva o expire antes de pasar el control desde aquí.')
    }
    const owner = handoffOwners.get(ctx.conversationId) ?? id('handoff')
    handoffOwners.set(ctx.conversationId, owner)
    handoffContexts.set(owner, {
      app: ctx.app,
      conversationId: ctx.conversationId,
      agentId: ctx.agent.id,
      reason: a.reason,
      owner,
    })
    const rawLimit = Number(ctx.app.db.setting('tools.timeoutMs', 5 * 60_000))
    const limit = rawLimit < 30_000 ? Math.max(5, rawLimit) : Math.max(30_000, rawLimit - 15_000)
    let settle!: (how: HandbackOutcome | 'timeout' | 'aborted') => void
    // Register before asking the helper: even an immediate handback belongs to this conversation only.
    const waiting = new Promise<HandbackOutcome | 'timeout' | 'aborted'>((done) => {
      const waiters = handbacks.get(owner) ?? new Set<(outcome?: HandbackOutcome) => void>()
      handbacks.set(owner, waiters)
      const finish = (h: HandbackOutcome | 'timeout' | 'aborted') => {
        clearTimeout(timer)
        waiters.delete(back)
        if (!waiters.size) {
          for (const [lease, listeners] of handbacks) {
            if (listeners === waiters) {
              handbacks.delete(lease)
              if (h !== 'timeout') asked.delete(lease)
            }
          }
        }
        ctx.signal?.removeEventListener('abort', onAbort)
        done(h)
      }
      settle = finish
      const back = (outcome?: HandbackOutcome) => finish(outcome ?? 'returned')
      const onAbort = () => finish('aborted')
      const timer = setTimeout(() => finish('timeout'), limit)
      waiters.add(back)
      if (ctx.signal?.aborted) return finish('aborted')
      ctx.signal?.addEventListener('abort', onAbort, { once: true })
    })
    try {
      if (ctx.signal?.aborted) throw ctx.signal.reason ?? new Error('Detenido')
      await reading(ctx, 'handoff', { reason: a.reason, handoffId: owner, conversationId: ctx.conversationId })
      if (handbacks.get(owner)?.size) {
        asked.set(owner, { ctx, reason: a.reason, on: macEngine().generation, failures: 0 })
        const now = Date.now()
        setNativeControl(ctx.app, {
          conversationId: ctx.conversationId,
          handoffId: owner,
          reason: 'handoff',
          waiting: true,
          why: a.reason,
          ...(lastApps.get(ctx.conversationId) ? { app: lastApps.get(ctx.conversationId) } : {}),
          agentId: ctx.agent.id,
          since: now,
          lastActivityAt: now,
          resumable: true,
        })
      }
    } catch (error) {
      settle('aborted')
      handoffOwners.delete(ctx.conversationId)
      handoffContexts.delete(owner)
      asked.delete(owner)
      throw error
    }
    try {
      ctx.app.notifications.send({ agentId: ctx.agent.id, title: sayx('computer.nameTePasaElControlDeLaMac', { name: ctx.agent.name }), body: a.reason, urgency: 'high', conversationId: ctx.conversationId, thread: `computer:${ctx.conversationId}`, tainted: !!ctx.tainted })
    } catch {
      // The native panel is already holding this lease. A failed notice must not orphan it.
      console.warn('[faro] No se pudo enviar el aviso de cesión del Mac; la cesión sigue activa.')
    }
    // A «Te toca» that asks for a code: a box for it under the card, for the page's site or the app it is asked in only.
    const codeAt = asksForCode(a.motivo, a.reason) ? codeAskedIn(ctx.conversationId) : undefined
    const box = codeAt ? openCodeWait(ctx.conversationId, { kind: 'handoff', surface: 'mac', ...codeAt, looking: false }) : undefined
    const how = await waiting.finally(() => box?.close())
    if (how === 'returned') {
      handoffContexts.delete(owner)
      asked.delete(owner)
      for (const [conv, oid] of handoffOwners) if (oid === owner) handoffOwners.delete(conv)
      const st = nativeViewState(ctx.app)
      if (st.control?.handoffId === owner || st.held === ctx.conversationId) setNativeControl(ctx.app, undefined, { how: 'done' })
      clearThreadNotices(ctx.app, `computer:${ctx.conversationId}`)
      try { ctx.app.db?.setSetting?.('computer.live.hold', null) } catch {}
      sheTookOver(ctx.conversationId)
      const code = givenFor(ctx.conversationId)?.surface === 'mac' ? 'Tu persona te dio el código (no lo ves): ponlo con mac_code en el campo del código. ' : ''
      return { content: `${code}Tu persona te devolvió el control de la Mac. Vuelve a leer la app con mac_ui antes de seguir.` }
    }
    if (how === 'aborted') {
      handoffContexts.delete(owner)
      asked.delete(owner)
      // Straight to the helper, outside this run's turn and protected scope (both are already over: it was stopped):
      // the end of a handoff is an administrative command. The owner stays until the helper has confirmed it.
      await engine(ctx).then((e) => e.call('handoff_end', { handoffId: owner }, 10_000)).then(() => {
        if (handoffOwners.get(ctx.conversationId) === owner) handoffOwners.delete(ctx.conversationId)
      }).catch(() => undefined)
      const st = nativeViewState(ctx.app)
      if (st.control?.handoffId === owner || st.held === ctx.conversationId) setNativeControl(ctx.app, undefined, { how: 'released' })
      clearThreadNotices(ctx.app, `computer:${ctx.conversationId}`)
      try { ctx.app.db?.setSetting?.('computer.live.hold', null) } catch {}
      throw ctx.signal.reason ?? new Error('Detenido')
    }
    if (how === 'expired' || how === 'released') {
      handoffContexts.delete(owner)
      asked.delete(owner)
      for (const [conv, oid] of handoffOwners) if (oid === owner) handoffOwners.delete(conv)
      clearThreadNotices(ctx.app, `computer:${ctx.conversationId}`)
      try { ctx.app.db?.setSetting?.('computer.live.hold', null) } catch {}
      const why = how === 'expired'
        ? 'La cesión del control de la Mac expiró por inactividad: tu persona llevaba un rato sin usar la Mac, y se liberó sin su confirmación.'
        : 'Tu persona te devolvió el control de la Mac sin decir que terminó.'
      return { content: `${why} Vuelve a leer la app con mac_ui antes de actuar; si sigue haciendo falta su intervención, pregúntale o vuelve a usar mac_handoff.` }
    }
    const st = nativeViewState(ctx.app)
    if (st.control?.handoffId === owner) {
      setNativeControl(ctx.app, { ...st.control, waiting: false })
    }
    return { content: 'Tu persona todavía tiene el control de la Mac. No la toques: pregúntale en el chat si ya terminó, o vuelve a llamar a mac_handoff para seguir esperando.' }
  },
})

/**
 * The code field each conversation last aimed at on the Mac (mac_code), for a «Te toca» about a code that follows it:
 * its app's names, and the site when it is a page of her browser. Only the place, never a code.
 */
const codeTargets = new Map<string, { names: string[]; site?: string; at: number }>()
/** How long a code field aimed at stays the place a «Te toca» about a code is for. */
const CODE_TARGET_MS = 15 * 60_000

/**
 * Where a code a «Te toca» asks for is to go, in the app this conversation works in. In one of her browsers, a site
 * only, as the browser itself says where its pages are (never the page): the one its newest reading showed, or the page
 * of the code field last aimed at there, whichever came later; never the browser as an app. Elsewhere, that app.
 * Undefined: no app, or a browser whose page Faro cannot tell; then no box (she puts it in the page herself, as the
 * handoff is for).
 */
function codeAskedIn(conversationId: string): { place: string; web: boolean } | undefined {
  const app = lastApps.get(conversationId)
  if (!app) return undefined
  const here = <T extends { names: string[]; at: number }>(seen: T | undefined) => (seen && Date.now() - seen.at < CODE_TARGET_MS && seen.names.some((n) => n.toLowerCase() === app.toLowerCase()) ? seen : undefined)
  const aimed = here(codeTargets.get(conversationId))
  if (!browsersRead.has(app.toLowerCase()) && !aimed?.site) return { place: aimed ? aimed.names[0]! : app, web: false }
  const read = here(pagesRead.get(conversationId))
  if (read && (!aimed || read.at > aimed.at)) return read.sites.length === 1 ? { place: read.sites[0]!, web: true } : undefined
  return aimed?.site ? { place: aimed.site, web: true } : undefined
}

/** The apps (by name or bundle id, in small letters) a reading said are one of her browsers. */
const browsersRead = new Set<string>()
/** The https sites the last reading of a browser showed, by conversation (native/macctl WebPage.place). */
const pagesRead = new Map<string, { names: string[]; sites: string[]; at: number }>()

/** A reading of one of her browsers: it is one, and these are the sites its pages are on. */
function noteBrowser(conversationId: string, names: unknown[], pages: unknown) {
  const known = names.filter((n): n is string => typeof n === 'string' && !!n)
  for (const n of known) browsersRead.add(n.toLowerCase())
  while (browsersRead.size > 200) browsersRead.delete(browsersRead.values().next().value!)
  if (!Array.isArray(pages) || !pages.length) return
  const sites = new Set<string>()
  for (const p of pages) {
    try {
      const url = new URL(String(p))
      const site = url.protocol === 'https:' ? normalizeDomain(url.hostname) : undefined
      if (site) sites.add(site)
    } catch {}
  }
  pagesRead.delete(conversationId)
  pagesRead.set(conversationId, { names: known, sites: [...sites], at: Date.now() })
  if (pagesRead.size > 500) pagesRead.delete(pagesRead.keys().next().value!)
}

/**
 * The field a code goes into on the Mac: one the app calls a code's (codeField), never a password's; in her browser,
 * on a page whose site Faro can read from the browser itself, never in a frame of another site's page.
 */
async function macCodeTarget(ctx: ToolContext, a: { app?: string; element: number }) {
  checkApp(a.app)
  const d = await reading<Described>(ctx, 'describe', { ...(a.app ? { app: a.app } : {}), element: Number(a.element) }, 10_000)
  if (!codeField(d)) throw new ToolError(d.secure ? 'Ese campo es de contraseña: ahí no va un código. Busca el del código con mac_ui.' : 'Ese campo no es de código: busca el del código con mac_ui.')
  const app = { name: d.app?.name ?? a.app ?? '', bundleId: d.app?.bundleId ?? undefined }
  const page = pageOf(d)
  if (d.browser || d.webContent) noteBrowser(ctx.conversationId, [app.name, app.bundleId, a.app], d.pages)
  if (d.framedIn || (d.webContent && !page?.site)) throw new ToolError(`No puedo comprobar de qué sitio es la página de [${a.element}] en ${app.name}: ahí no pongo un código. Si hace falta, lo pone tu persona (mac_handoff, motivo codigo).`)
  codeTargets.delete(ctx.conversationId)
  codeTargets.set(ctx.conversationId, { names: [app.name, app.bundleId, a.app].filter((n): n is string => !!n), site: page?.site, at: Date.now() })
  if (codeTargets.size > 500) codeTargets.delete(codeTargets.keys().next().value!)
  return { d, app, site: page?.site, origin: page?.origin }
}

const macCode = defineTool<{ app?: string; element: number; esperar?: number }>({
  name: 'mac_code',
  group: 'mac',
  description:
    'Pone en el campo [N] de una app el código de verificación que le llega a tu persona, sin que lo veas: el que ella escriba o, si te deja, el de esa app o ese sitio en sus Mensajes o su correo. Espera a que llegue.',
  parameters: obj({ app: appParam, element: elementParam, esperar: num('Segundos (por defecto 60)') }, ['element']),
  async describe(a, ctx) {
    const { d, app, site } = await macCodeTarget(ctx, a)
    const reads = !!codesAllowed(ctx.app, ctx.conversationId)
    return {
      tool: 'mac_code',
      category: 'mac',
      tier: 1,
      title: sayx('computer.ponerElCodigoEn', { place: site ?? app.name }),
      details: { App: app.name, ...(site ? { Sitio: site } : {}), Campo: labelOf(d) || sayx('browserTools.campoDelCodigo'), De: sayx(reads ? 'browserTools.codigoDeSusMensajes' : 'browserTools.codigoQueEscribaElla') },
      app: app.bundleId ?? a.app,
      ...(site ? { domain: site } : {}),
    }
  },
  async run(a, ctx) {
    const { app, site, origin } = await macCodeTarget(ctx, a)
    if (ctx.action?.app && app.bundleId && ctx.action.app !== app.bundleId && ctx.action.app !== a.app) throw new ToolError('La app cambió desde que se aprobó; vuelve a leerla.')
    if (ctx.action?.domain && site !== ctx.action.domain) throw new ToolError('La página cambió desde que se aprobó; vuelve a leerla con mac_ui.')
    const seconds = waitSeconds(a.esperar)
    const place = site ?? app.name
    const money = async () => {
      const st = await reading<{ window?: string; text?: string }>(ctx, 'state', { ...(a.app ? { app: a.app } : {}), full: true, quiet: true }, 40_000).catch(() => undefined)
      return showsMoney(`${st?.window ?? ''}\n${st?.text ?? ''}`)
    }
    // On a page of her browser, the page's site only: never one she gave for the browser as an app, nor another site's.
    const got = await awaitCode(ctx, { surface: 'mac', place, web: !!site, names: [app.name, app.bundleId ?? '', a.app ?? ''].filter(Boolean), finder: site ? { site } : { app: [app.name, app.bundleId] }, money }, seconds)
    ctx.signal?.throwIfAborted()
    if (!got.code || !got.source) return { content: noCodeYet(place, seconds, got.read, got.closed, got.money, 'mac_code'), outcome: 'unverified', effect: 'none' }
    // On a page of her browser, a code Faro read goes only to a site that is hers by the strict rule (assertCodePlace).
    if (site && got.how && !(await codeHost(ctx, site, got.how))) return { content: `Llegó un código, pero no puedo comprobar que ${site} sea quien se lo envió a tu persona: no lo puse. Puede escribirlo ella en el chat (mac_code otra vez) o en la página (mac_handoff, motivo codigo).`, outcome: 'blocked', effect: 'none' }
    // Re-validate the target after waiting (prevents 120s TOCTOU redirect to a phishing origin or different app).
    const live = await macCodeTarget(ctx, a)
    if (live.site !== site || live.origin !== origin || (app.bundleId && live.app.bundleId && live.app.bundleId !== app.bundleId)) {
      throw new ToolError('La página o la app cambió mientras llegaba el código; vuelve a leerla con mac_ui antes de ponerlo.')
    }
    // Whatever the app shows of it from now on is masked in what the model reads (withoutCofreSecrets), and never re-typed.
    rememberWritten(ctx.conversationId, got.code)
    noteCodeUsed(ctx.conversationId, got.code)
    rememberMasked(ctx.conversationId, got.code)
    const r = await runSteps(ctx, a.app, [{ action: 'set_value', element: Number(a.element), value: got.code }], { secret: !!live.d.secure, code: true, ...(origin ? { pageOrigin: origin } : {}) })
    if (got.source !== 'person') noteCodeWritten(ctx.conversationId, app.bundleId ?? a.app)
    try {
      ctx.app.activity?.add(ctx.agent.id, 'credentials', sayx(got.source === 'person' ? 'browserTools.puseElCodigoQueEscribiste' : got.source === 'mail' ? 'browserTools.puseElCodigoDeTuCorreo' : 'browserTools.puseElCodigoDeTusMensajes', { domain: place }))
    } catch {}
    return { ...r, content: `Puse el código ${CODE_FROM[got.source]} en su campo (no lo ves, ni hace falta).\n${r.content}` }
  },
})

export const computerTools = [macApps, macOpen, macUi, macScreenshot, macClick, macPress, macSetText, macKeyboard, macScroll, macMenu, macActions, macHandoff, macCode].map((tool) => withRetryVerification<any>(withoutCofreSecrets<any>(tool)))

/** The authenticated live view uses the same resident helper and handoff lease as agent computer use. */
export function nativeComputerEngine(app: App): MacEngine {
  const e = macEngine()
  e.refreshProtectedInstallation()
  e.privateStatePath = join(app.options.dataDir, 'native-private-windows.json')
  e.lockPolicy = app.db.setting<string>('mac.whileLocked', 'background') === 'stop' ? 'stop' : 'background'
  wire(e); e.follow(autonomyOf(app)); return e
}
export function nativeHandoffOwner(conversation: string, set?: string): string | undefined {
  if (set) {
    const old = handoffOwners.get(conversation)
    const waiting = old ? handbacks.get(old) : undefined
    // Her take from the live view goes on from this handoff: that hold is now hers to keep (services/native-live.ts).
    if (old && old !== set) {
      asked.delete(old)
      handoffContexts.delete(old)
    }
    if (old && old !== set && waiting) { handbacks.delete(old); handbacks.set(set, waiting) }
    handoffOwners.set(conversation, set)
  }
  return handoffOwners.get(conversation)
}

async function releaseMacHoldEngine(
  app: App,
  conversationId: string,
  opts: {
    reason: 'handoff' | 'person'
    owner?: string
    how: 'done' | 'released'
    /** Given back by the sweep because she was away, not by her: what a waiting mac_handoff is told. */
    expired?: boolean
    expectedLastActivityAt?: number
  },
): Promise<boolean> {
  const state = nativeViewState(app)
  const ctrl = state.control
  const owner = opts.owner ?? handoffOwners.get(conversationId)
  // Guard against TOCTOU races: never clear or cancel a replacement hold or recently touched activity.
  if (opts.owner && ctrl && ctrl.handoffId && ctrl.handoffId !== opts.owner) return false
  if (opts.expectedLastActivityAt !== undefined && ctrl && ctrl.lastActivityAt !== opts.expectedLastActivityAt) {
    return false
  }
  if (owner) {
    asked.delete(owner)
    handoffContexts.delete(owner)
  }
  for (const [conv, id] of handoffOwners) {
    if (conv === conversationId || (owner && id === owner)) handoffOwners.delete(conv)
  }
  // Clear control state BEFORE invoking engine RPCs so synchronous handback events cannot falsely resume an expired hold.
  if (state.held === conversationId || (owner && state.control?.handoffId === owner)) {
    setNativeControl(app, undefined, { how: opts.how })
  }
  clearThreadNotices(app, `computer:${conversationId}`)
  try { app.db?.setSetting?.('computer.live.hold', null) } catch {}

  const waiters = owner ? handbacks.get(owner) : undefined
  if (owner) handbacks.delete(owner)
  if (waiters?.size) {
    const outcome: HandbackOutcome = opts.expired ? 'expired' : opts.how === 'released' ? 'released' : 'returned'
    for (const w of [...waiters]) w(outcome)
  }

  const eng = shared
  if (eng?.running) {
    const cmd = opts.reason === 'person' ? 'live_return' : 'handoff_end'
    await eng.call(cmd, owner ? { handoffId: owner } : {}, 10_000).catch(() => undefined)
  }
  return true
}

/**
 * Returns or cancels an active Mac handoff/control hold cleanly, clearing notifications and resuming the waiting
 * conversation only when `mode === 'done'` and control was held past an earlier `mac_handoff` timeout.
 */
export async function returnMacHandoff(
  app: App,
  conversationId: string,
  opts?: { mode?: HandoffReturnMode; resume?: boolean; expectedControlId?: string },
): Promise<{ returned: boolean; how: 'done' | 'released' }> {
  const state = nativeViewState(app)
  const ctrl = state.control
  const heldHere = state.held === conversationId
  const owner = (heldHere ? ctrl?.handoffId : undefined) ?? handoffOwners.get(conversationId)
  if (!heldHere && !owner) return { returned: false, how: 'released' }
  if (opts?.expectedControlId && owner && owner !== opts.expectedControlId) {
    return { returned: false, how: 'released' }
  }
  const mode: HandoffReturnMode = opts?.mode ?? 'done'
  const how = mode === 'release' ? 'released' : 'done'
  const waited = !!(owner && handbacks.get(owner)?.size)
  const resumable = how === 'done' && !waited && (opts?.resume ?? (ctrl?.resumable === true))
  const reason = ctrl?.reason ?? 'handoff'
  const released = await releaseMacHoldEngine(app, conversationId, { reason, owner, how })
  if (!released) return { returned: false, how }
  if (resumable) {
    sheTookOver(conversationId)
    resumeMacConversation(app, conversationId)
  }
  return { returned: true, how }
}

/**
 * Marks stale Mac handoffs (`HANDOFF_STALE_MS`) and gives the Mac back from a hold nobody touched for
 * `HANDOFF_IDLE_EXPIRE_MS` only when the helper says she has been away for `HANDOFF_USER_AWAY_SECONDS`. Her own keyboard
 * and mouse at the Mac never touch the hold (only the live view does), so its age alone says nothing about her, and an
 * idle time the helper cannot give (not running, too slow) counts as her being there. Re-verifies the hold snapshot
 * after the async idle check so a hold touched or replaced meanwhile is kept.
 */
export async function expireStaleMacHandoffs(
  app: App,
  opts?: { now?: number; staleMs?: number; idleExpireMs?: number },
): Promise<{ expired: boolean; staleMarked: boolean }> {
  const state = nativeViewState(app)
  const ctrl = state.control
  if (!ctrl) return { expired: false, staleMarked: false }
  const snapshot = {
    conversationId: ctrl.conversationId,
    controlId: ctrl.handoffId,
    lastActivityAt: ctrl.lastActivityAt,
    reason: ctrl.reason,
  }
  const now = opts?.now ?? Date.now()
  const staleMs = opts?.staleMs ?? HANDOFF_STALE_MS
  const idleExpireMs = opts?.idleExpireMs ?? HANDOFF_IDLE_EXPIRE_MS
  const idleMs = handoffIdleMs(snapshot.lastActivityAt, now)

  if (idleMs >= idleExpireMs) {
    const eng = shared
    const userIdle = eng?.running && typeof eng.herIdleSeconds === 'function'
      ? await Promise.resolve(eng.herIdleSeconds(1500)).catch(() => null)
      : null
    const latest = nativeViewState(app).control
    if (
      !latest
      || latest.conversationId !== snapshot.conversationId
      || latest.handoffId !== snapshot.controlId
      || latest.lastActivityAt !== snapshot.lastActivityAt
    ) {
      return { expired: false, staleMarked: false }
    }
    if (userIdle !== null && userIdle >= HANDOFF_USER_AWAY_SECONDS) {
      const expired = await releaseMacHoldEngine(app, snapshot.conversationId, {
        reason: snapshot.reason,
        owner: snapshot.controlId,
        how: 'released',
        expired: true,
        expectedLastActivityAt: snapshot.lastActivityAt,
      })
      return { expired, staleMarked: false }
    }
  }

  if (!ctrl.stale && idleMs >= staleMs) {
    if (staleMs === HANDOFF_STALE_MS) {
      return { expired: false, staleMarked: markNativeControlStale(app, now) }
    }
    ctrl.stale = true
    state.revision++
    publishHandoffsUpdated(app, now)
    return { expired: false, staleMarked: true }
  }

  return { expired: false, staleMarked: false }
}
