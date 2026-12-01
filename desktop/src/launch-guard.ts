import { t as tx } from './i18n/index.ts'
/*
 * What the packaged Faro accepts from whoever starts it, and from whoever talks to it. Nothing on the Mac may steer
 * Faro into running someone else's code with Faro's permissions (Accessibility, Screen Recording, Automation,
 * Microphone) and its tokens: not a debugging switch, not an environment variable, not another renderer.
 *
 * No Electron import here: the desktop tests check these rules directly.
 */

/**
 * The arguments a packaged Faro refuses to start with: every switch. Faro is opened from Finder, the Dock, at login
 * or by its own updater, never with arguments; Chromium and Electron read many switches before any of Faro's code
 * runs (--remote-debugging-port, --inspect, --renderer-cmd-prefix, --browser-subprocess-path, --proxy-server,
 * --ignore-certificate-errors, --js-flags…), and Chromium takes a single dash as well as two.
 */
export function unsafeLaunchArgs(argv: readonly string[]): string[] {
  return argv.slice(1).filter((a) => /^-/.test(a) && !/^-psn_\d+_\d+$/.test(a))
}

/** Never handed to the server, packaged or not: Faro's own tokens, and the switches that turn Node into something else. */
const ALWAYS_DROP = /^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|FARO_(ADMIN|STRONG|BRIDGE)_TOKEN|FARO_PROXY_KEY|FARO_DEV_(ADMIN|STRONG)_TOKEN)$/
/**
 * Dropped in the packaged app, whatever launched it (`open --env`, `launchctl setenv`): what changes how Node and
 * npm load code (NODE_PATH, NODE_EXTRA_CA_CERTS, npm_config_registry…), OpenSSL's (OPENSSL_CONF can name a provider
 * library that Node loads at startup, OPENSSL_MODULES and OPENSSL_ENGINES where it looks for them), the dynamic
 * loader, Electron's switches and every FARO_ setting (FARO_NODE, FARO_UI_DEV, FARO_WORK_DIR…): the app sets the
 * ones it needs itself.
 */
const PACKAGED_DROP = /^(NODE_|DYLD_|ELECTRON_|FARO_|OPENSSL_)|^npm_config_/i

/** The server's environment: the desktop's, cleaned, plus what the desktop sets. */
export function serverEnv(base: NodeJS.ProcessEnv, packaged: boolean, set: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(base)) {
    if (ALWAYS_DROP.test(k)) continue
    // (FARO_DEV_NO_SANDBOX among them: running commands outside the Seatbelt box is a development switch only.)
    if (packaged && PACKAGED_DROP.test(k)) continue
    env[k] = v
  }
  return { ...env, ...set }
}

/** An OpenSSL configuration with nothing in it, that no one but root can change. */
export const EMPTY_OPENSSL_CONFIG = '/dev/null'

/**
 * The arguments for the server's Node: in the app, no debugger by signal, modules only from inside the app, and an
 * empty OpenSSL configuration: with --openssl-config Node reads neither OPENSSL_CONF nor any other configuration
 * file, so nothing outside the app names a library for it to load.
 */
export function serverArgs(entry: string, packaged: boolean, guard?: string): string[] {
  if (!packaged) return [entry]
  return ['--disable-sigusr1', `--openssl-config=${EMPTY_OPENSSL_CONFIG}`, ...(guard ? ['--require', guard] : []), entry]
}

/**
 * An IPC message is Faro's own page only when it comes from one of Faro's windows (the main window, and the quick
 * panel where allowed) and from that window's top frame. The agents' browser and the sign-in window load no preload,
 * but a compromised renderer could still forge IPC; a frame inside Faro's page is not the page either.
 */
export function trustedSender(sender: unknown, frame: { parent: unknown } | null | undefined, allowed: readonly unknown[]): boolean {
  if (!sender || !allowed.some((w) => w !== undefined && w !== null && w === sender)) return false
  return !!frame && frame.parent === null
}

/**
 * After the page's renderer dies (out of memory, a GPU crash): reload it soon, then more slowly, and if it keeps
 * dying, give up on that window so the next «Abrir Faro» builds a fresh one.
 */
export class CrashBackoff {
  private times: number[] = []
  private windowMs: number
  private max: number
  private base: number
  private cap: number

  constructor(o: { windowMs?: number; max?: number; base?: number; cap?: number } = {}) {
    this.windowMs = o.windowMs ?? 5 * 60_000
    this.max = o.max ?? 5
    this.base = o.base ?? 500
    this.cap = o.cap ?? 30_000
  }

  /** The wait before reloading after a crash at `now`; null when it crashed too often lately. */
  next(now = Date.now()): number | null {
    this.times = this.times.filter((t) => now - t < this.windowMs)
    this.times.push(now)
    if (this.times.length > this.max) {
      this.times = []
      return null
    }
    return Math.min(this.cap, this.base * 2 ** (this.times.length - 1))
  }
}

export type OwnerAuthResult = { ok: true } | { ok: false; code: string; message: string }

/**
 * What the owner-authentication helper (native/auth: LocalAuthentication, Touch ID or the login password) answered.
 * Only exit 0 with {"ok": true} counts; anything else, including no answer, is a refusal.
 */
export function ownerAuthOutcome(exitCode: number | null, stdout: string): OwnerAuthResult {
  let out: any
  try {
    out = JSON.parse(stdout.trim() || 'null')
  } catch {
    out = null
  }
  if (exitCode === 0 && out?.ok === true) return { ok: true }
  const code = typeof out?.code === 'string' ? out.code : 'failed'
  const message =
    code === 'cancel'
      ? tx('launchGuard.cancelado')
      : code === 'no_password'
        ? tx('launchGuard.estaMacNoTieneContrasenaDe')
        : code === 'timeout'
          ? tx('launchGuard.seAcaboElTiempoParaConfirmar')
          : code === 'unavailable'
            ? tx('launchGuard.estaMacNoPuedeConfirmarTu')
            : tx('launchGuard.noSePudoConfirmarQueEresTu')
  return { ok: false, code, message }
}
