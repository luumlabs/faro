import { Capacitor, registerPlugin } from '@capacitor/core'
import type { MacUpdatesBridge } from './updates.ts'
import { device, t as tx } from '../i18n/index.ts'
import { externalStyle } from './device.ts'
import { readDevConnection } from './dev-connection'
import { clearDeviceSession, readDeviceSession, writeDeviceSession } from './device-session.ts'

/*
 * One UI, three hosts:
 *  - desktop: Electron. The preload script exposes `window.faroDesktop` with the local server URL, the admin
 *    token, and Touch ID–backed actions that run in the main process.
 *  - mobile:  Capacitor on iOS. Native plugins: FaroSecure (Keychain + Secure Enclave key with Face ID) and
 *    FaroTailscale (embedded tailnet node + a loopback forwarder to the Mac).
 *  - web:     development in a browser, with ?server=…&token=… in the URL hash.
 */

/** Where to reach the server right now. */
export interface Endpoint {
  baseUrl: string
  /**
   * On the iPhone through the tailnet: the loopback forwarder's secret for its current port, sent on every
   * request (`_ft`). The forwarder dials the Mac only for connections that carry it, so no other app on the
   * phone can use the tunnel.
   */
  tunnel?: string
}

export interface EndpointOptions {
  reset?: boolean
  checkTunnel?: boolean
  /** Move this local port if still current. Existing streams remain open. */
  replacePort?: number
}

export interface Connection {
  baseUrl: string
  token: string
  /**
   * Asked before every request when present: the iPhone's forwarder moves to a fresh port (with a fresh secret)
   * whenever the app may have been suspended, and a cached port could by then belong to another app.
   */
  endpoint?: (opts?: EndpointOptions) => Promise<Endpoint>
}

/** `path` (with or without a query) on `e`, plus the forwarder's secret when there is one; `ws` for a socket. */
export function endpointUrl(e: Endpoint, path: string, ws = false): string {
  let url = `${e.baseUrl}${path}`
  if (e.tunnel) url += `${url.includes('?') ? '&' : '?'}_ft=${encodeURIComponent(e.tunnel)}`
  return ws ? url.replace(/^http/, 'ws') : url
}

export interface DesktopBridge {
  platform: 'desktop'
  serverUrl: string
  token: string
  decideStrong(approvalId: string, decision: string, rule?: unknown): Promise<any>
  addRuleStrong(rule: unknown): Promise<any>
  /** Removes rules after one Touch ID (removing «Preguntar» or «Nunca» lets agents do more). */
  deleteRulesStrong?(ids: string[]): Promise<any>
  setAutonomyStrong?(mode: 'auto' | 'ask'): Promise<any>
  /**
   * A system notification (not shown while Faro's window is in front unless `force`). `id` lets it be removed
   * when it is seen elsewhere; `tap` comes back as the `notification` command when it is clicked.
   * `actions` are buttons and `reply` a reply field's placeholder (a question's options): pressing one comes back
   * as the `notificationAction` command, `{ ...tap, action: index }` or `{ ...tap, reply: text }`.
   */
  notify(title: string, body: string, opts?: { id?: string; tap?: unknown; force?: boolean; actions?: string[]; reply?: string }): void
  /** Removes delivered notifications from Notification Center (seen or decided on another device). */
  notifyClear?(ids: string[]): void
  /**
   * Whether macOS lets Faro notify: macOS's own answer when the app can ask it (`source: 'macos'`, never a prompt),
   * else what the last notification showed. `silent`: allowed, but shown nowhere visible.
   */
  notifyStatus?(): Promise<{ supported: boolean; state: 'granted' | 'denied' | 'prompt' | 'unknown'; silent?: boolean; source?: 'macos' | 'last-notice' | 'none'; style?: string; error?: string }>
  /** What the page shows (the main process shows the server's notices itself, but not about what she is reading). */
  noticeContext?(ctx: { visible: boolean; focused: boolean; view: { kind: string; id?: string }; chats: string[] }): void
  /** Opens System Settings › Notifications on Faro's page. */
  notifySettings?(): Promise<void>
  /** A test notice through the server to every device; the Mac's shows even with the window in front. */
  notifyTest?(): Promise<unknown>
  /** The count on the menu-bar icon and the Dock: pending approvals plus notices nobody has seen. */
  setBadge?(count: number): void
  claudeLogin?(): Promise<boolean>
  openExternal(url: string): void
  /** The Mac's preferred languages (BCP 47) and its region locale, for «Idioma: Como tu Mac». */
  languages?: string[]
  locale?: string
  tailnet(): Promise<any>
  tailnetLogin(): Promise<void>
  /** Signs this Mac's node out of Tailscale; resolves once it is out (then `logged_out` → `needs_login`). */
  tailnetLogout?(): Promise<void>
  onTailnet(cb: (status: any) => void): () => void
  /**
   * «Dar acceso a tu Mac»: Accessibility and Screen Recording for Faro, read live (never prompts), with the app whose
   * row in System Settings decides (`app`), whether that is not this Faro (`mismatch`) and whether «Reparar» can run.
   */
  macAccess?(): Promise<{
    accessibility: boolean
    screenRecording: boolean
    app?: { name: string; bundleId: string | null; path: string; adhoc: boolean }
    mismatch?: boolean
    canRepair?: boolean
  }>
  protectedSetup?(action: import('../../../shared/protected-access.ts').ProtectedSetupAction): Promise<import('../../../shared/protected-access.ts').ProtectedSetupState>
  /** Opens System Settings at that permission's list; only then macOS is asked to put Faro on it. */
  openPrivacyPane?(which: 'accessibility' | 'screen'): Promise<void>
  /** «Reparar»: takes Faro's own old row out of that list, adds Faro again and opens it. `fix`: what to do by hand. */
  repairPrivacyPane?(which: 'accessibility' | 'screen'): Promise<{ reset: boolean; fix?: string }>
  setLoginItem(open: boolean): Promise<boolean>
  confirm?(o: { title: string; message?: string; action: string }): Promise<boolean>
  getLoginItem(): Promise<boolean>
  /** Apariencia: the window and the quick panel follow it (nativeTheme.themeSource). */
  setTheme?(pref: 'system' | 'light' | 'dark'): void
  /** Updates from GitHub Releases (desktop/src/updater.ts; api/updates.ts). Absent on an app built before them. */
  updates?: MacUpdatesBridge
  askMicrophone?(): Promise<boolean>
  // Mac shell (desktop/src/main.ts). Optional: a page built ahead of the app must not break on an older bridge.
  /** Menu bar, tray and quick-panel commands; subscribing tells the app the page is listening. */
  onCommand?(cb: (c: ShellCommand) => void): () => void
  /** What the menu bar shows: agents in sidebar order (⌘1–⌘9), sidebar, open chat, pending approvals. */
  setShellState?(state: { agents?: { id: string; name: string }[]; sidebarHidden?: boolean; inChat?: boolean; attention?: number; canBack?: boolean; canForward?: boolean }): void
  /** A native context menu; resolves to the chosen item's id, or null. */
  contextMenu?(items: ContextMenuItem[]): Promise<string | null>
  /** Pauses or resumes every agent; resolves to the new state. */
  setPaused?(paused: boolean): Promise<boolean>
  // Quick panel (⌥Space) only.
  quickHide?(): void
  quickResize?(height: number): void
  openMain?(target?: { agentId?: string; conversationId?: string }): void
  onQuickShown?(cb: () => void): () => void
}

export interface ShellCommand {
  command: 'go' | 'open' | 'newConversation' | 'newAgent' | 'toggleSidebar' | 'search' | 'stop' | 'history' | 'paused' | (string & {})
  arg?: unknown
}

export type ContextMenuItem = { id: string; label: string; enabled?: boolean } | { type: 'separator' }

declare global {
  interface Window {
    faroDesktop?: DesktopBridge
    faroLinux?: Readonly<{ baseUrl: string; token: string; claudeLogin?: boolean }>
  }
}

interface FaroSecurePlugin {
  /**
   * A new approval key. `pending`: kept beside the current one until `commitKey` (after the Mac accepted it), so a
   * failed pairing never breaks the Face ID approvals of the pairing that still works.
   */
  createKey(options?: { pending?: boolean }): Promise<{ publicKey: string; secureEnclave: boolean }>
  /** Makes the pending key the approval key, if it is the one given; `committed` also when it already is. */
  commitKey(options: { publicKey: string }): Promise<{ committed: boolean }>
  /** Drops the pending key (the pairing it was made for failed). */
  discardKey(): Promise<void>
  publicKey(): Promise<{ publicKey: string | null; secureEnclave: boolean }>
  sign(options: { message: string; reason: string; lang?: string }): Promise<{ signature: string }>
  authenticate(options: { reason: string }): Promise<{ ok: boolean }>
  setItem(options: { key: string; value: string }): Promise<void>
  getItem(options: { key: string }): Promise<{ value: string | null }>
  removeItem(options: { key: string }): Promise<void>
  /** The phone's name; `simulator` on the iOS Simulator (only there may a code point at this Mac directly). */
  deviceName(): Promise<{ name: string; simulator?: boolean }>
}

interface FaroTailscalePlugin {
  start(options: { hostname?: string; authKey?: string }): Promise<{ state: string; authURL?: string; ips?: string[] }>
  /** The forwarder to host:port: its current port and secret (a fresh pair after the app may have been suspended). */
  connect(options: { host: string; port?: number } & EndpointOptions): Promise<{ localPort: number; url?: string; secret?: string }>
  status(): Promise<{ state: string; authURL?: string; ips?: string[] }>
  stop(): Promise<void>
  /** Signs this iPhone's node out of Tailscale and forgets its state (after it was removed from the Mac). */
  logout?(): Promise<void>
  addListener(event: 'status', cb: (s: { state: string; authURL?: string; ips?: string[]; message?: string }) => void): Promise<{ remove: () => void }>
  addListener(event: 'networkChanged', cb: (s: { online: boolean; changed: boolean }) => void): Promise<{ remove: () => void }>
  addListener(event: 'foreground', cb: (s: { suspended: boolean; online: boolean; awayMs?: number; returnedAt?: number }) => void): Promise<{ remove: () => void }>
  addListener(event: 'forwarderClosed', cb: () => void): Promise<{ remove: () => void }>
}

export const FaroSecure = registerPlugin<FaroSecurePlugin>('FaroSecure')
export const FaroTailscale = registerPlugin<FaroTailscalePlugin>('FaroTailscale')

export type PlatformKind = 'desktop' | 'linux' | 'mobile' | 'web'

export const platform: PlatformKind = window.faroDesktop ? 'desktop' : window.faroLinux ? 'linux' : Capacitor.isNativePlatform() ? 'mobile' : 'web'

export function mobileOS(): 'ios' | 'android' {
  return Capacitor.getPlatform?.() === 'android' ? 'android' : 'ios'
}
export function mobileNodeName(): string { return mobileOS() === 'android' ? 'faro-android' : 'faro-iphone' }

/** Use the mobile shell in native clients and browser previews. */
export const mobileLayout = platform === 'mobile' || /[?&]mobile\b/.test(location.search)

export interface Pairing {
  /** How the phone reaches the Mac: through the embedded tailnet node, or a direct URL (dev / Cloudflare). */
  mode: 'tailscale' | 'direct'
  host: string
  port: number
  url?: string
  name: string
  /** The approval key the Mac registered with this pairing (to finish promoting it if the app quit halfway). */
  publicKey?: string
  /** Authenticated by redeeming the pairing code; independent of this phone's rotating approval key. */
  calendarStoreId?: string
}

const PAIRING_KEY = 'faro.pairing'
let changingPairing: Promise<unknown> = Promise.resolve()

function changePairing<T>(change: () => Promise<T>): Promise<T> {
  const next = changingPairing.then(change)
  changingPairing = next.catch(() => undefined)
  return next
}

function cachePairing(pairing: Pairing) {
  try { localStorage.setItem(PAIRING_KEY, JSON.stringify(pairing)) } catch { /* The Keychain keeps the session. */ }
}

export function savedPairing(): Pairing | null {
  try {
    return JSON.parse(localStorage.getItem(PAIRING_KEY) ?? 'null')
  } catch {
    return null
  }
}

/**
 * The pairing lives in the Keychain beside the device token (the web view's storage can be cleared when the app is
 * reinstalled — every 7 days with a free signing profile), and in localStorage for the synchronous reads.
 */
export function savePairing(p: Pairing, token: string) {
  return changePairing(async () => {
    await import('./calendar').then(m => m.prepareCalendarPairing(p.calendarStoreId))
    await writeDeviceSession(FaroSecure, { pairing: p, token })
    cachePairing(p)
  })
}

/**
 * Forgets the pairing: the token and the pairing in the Keychain, the reminders scheduled for this Mac (they would
 * keep ringing for a week) and, unless `tailnet: 'keep'`, this iPhone's Tailscale node (a removed or handed-down
 * phone must not stay in the person's private network).
 */
export function forgetPairing(opts: { tailnet?: 'keep' | 'logout' } = {}) {
  return changePairing(() => clearPairing(opts))
}

async function clearPairing(opts: { tailnet?: 'keep' | 'logout' }) {
  await clearDeviceSession(FaroSecure)
  const calendar = await import('./calendar')
  const eraseCalendar = calendar.forgetCalendar().then(() => undefined, error => error)
  try {
    localStorage.removeItem(PAIRING_KEY)
    sessionStorage.removeItem('faro.mobile.place')
    sessionStorage.removeItem('faro.mobile.chat')
  } catch {}
  const calendarError = await eraseCalendar
  if (platform !== 'mobile') { if (calendarError) throw calendarError; return }
  try {
    const { LocalNotifications: ln } = await import('@capacitor/local-notifications')
    const pending = (await ln.getPending()).notifications.filter((n) => n.extra?.faro)
    if (pending.length) await ln.cancel({ notifications: pending.map((n) => ({ id: n.id })) })
    await ln.removeAllDeliveredNotifications()
  } catch {}
  // The lock screen's own copy of the pairing (narrow token, notice key, background refresh) goes with it. Loaded
  // here, not imported at the top: iphone.ts imports this module (Vite says it does not split it off; that is fine).
  await import('./notices/iphone.ts').then((m) => m.forgetLockScreen()).catch(() => undefined)
  if (opts.tailnet !== 'keep') await FaroTailscale.logout?.().catch(() => undefined)
  if (calendarError) throw calendarError
}

const loadDeviceSession = () => readDeviceSession(FaroSecure, savedPairing)

/** The device token in the Keychain, or null. */
export async function storedDeviceToken(): Promise<string | null> {
  return (await changePairing(loadDeviceSession))?.token ?? null
}

/**
 * The Mac said this token is revoked or expired: forget the pairing, unless the Keychain already holds another
 * token (a new pairing replaced it, and the old socket only now heard). Returns whether it forgot.
 */
export async function forgetRefusedPairing(token: string, reason: 'revoked' | 'expired'): Promise<boolean> {
  return changePairing(async () => {
    if ((await loadDeviceSession())?.token !== token) return false
    await clearPairing({ tailnet: reason === 'revoked' ? 'logout' : 'keep' })
    return true
  })
}

/** sha256 (hex) of a token, as the server stores it; undefined where WebCrypto is missing. */
export async function tokenHash(t: string): Promise<string | undefined> {
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t))
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  } catch {
    return undefined
  }
}

/**
 * The Keychain would not answer (the phone is locked: its items open only while unlocked, and the page can load in the
 * background): not the same as «nothing is stored», which is a pairing that is not there.
 */
export const keychainClosed = (e: unknown) => !!(e as { keychain?: boolean } | null)?.keychain
const closed = (e: unknown) => Object.assign(new Error(tx('platform.llaveroCerrado')), { keychain: true })

/** One question to the plugin at a time per target: concurrent requests share its answer. */
const asking = new Map<string, { request: Promise<Endpoint>; replacePort?: number }>()
const recentEndpoints = new Map<string, { endpoint: Endpoint; at: number }>()
let forceResetForwarder = false
const ENDPOINT_TTL_MS = 3000
const endpointClock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())

/**
 * The tailnet forwarder's address right now, from the plugin. Kept briefly (3 s, strictly under
 * LoopbackForwarder's 5 s suspendGap) while the page stays continuously in front so bursts of HTTP
 * requests on «ready» and immediate message sends reuse the warm keep-alive socket without waiting on
 * the Capacitor bridge; cleared at once on any backgrounding, scene transition, network switch or close.
 */
export function tailnetEndpoint(host: string, port: number, resetNow = false, checkTunnel = false, replacePort?: number): Promise<Endpoint> {
  const key = `${host}:${port}`
  if (checkTunnel || resetNow) resetTailnetPort(true)
  if (!forceResetForwarder) {
    const warm = recentEndpoints.get(key)
    if (warm && endpointClock() - warm.at < ENDPOINT_TTL_MS && (!replacePort || Number(new URL(warm.endpoint.baseUrl).port) !== replacePort)) return Promise.resolve(warm.endpoint)
  }
  const pending = asking.get(key)
  if (pending && (!replacePort || pending.replacePort === replacePort)) return pending.request
  if (replacePort) recentEndpoints.delete(key)
  const reset = forceResetForwarder
  forceResetForwarder = false
  // A forwarder that cannot get a port in 10 s is an error like any other: the client retries later.
  let timer: ReturnType<typeof setTimeout>
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(tx('platform.tunelNoRespondio'))), 10_000)
  })
  const options: EndpointOptions = {}
  if (reset) options.reset = true
  if (checkTunnel) options.checkTunnel = true
  if (replacePort) options.replacePort = replacePort
  const p = Promise.race([FaroTailscale.connect({ host, port, ...options }), late])
    .then((r) => {
      // A network change invalidates pending bridge replies as well as cached ports.
      if (asking.get(key)?.request !== p) throw new Error(tx('platform.tunelNoRespondio'))
      const endpoint = { baseUrl: `http://127.0.0.1:${r.localPort}`, tunnel: r.secret }
      recentEndpoints.set(key, { endpoint, at: endpointClock() })
      return endpoint
    })
    .finally(() => {
      clearTimeout(timer)
      if (asking.get(key)?.request === p) asking.delete(key)
    })
  asking.set(key, { request: p, replacePort })
  return p
}

/** Resolve how to reach the server; null on a phone that is not paired yet. */
export async function resolveConnection(): Promise<Connection | null> {
  if (platform === 'desktop') return { baseUrl: window.faroDesktop!.serverUrl, token: window.faroDesktop!.token }
  if (platform === 'linux') return window.faroLinux!
  // Read from the hash once, then taken out of the address bar (api/dev-connection.ts).
  if (platform === 'web') return readDevConnection({ hash: location.hash, path: location.pathname + location.search, storage: localStorage, replace: (url) => history.replaceState(history.state, '', url) })
  // A Keychain that does not answer is an error to try again, never «this phone is not paired».
  const session = await changePairing(loadDeviceSession).catch(e => { throw closed(e) })
  if (!session) return null
  const { pairing, token } = session
  cachePairing(pairing)
  // A pairing saved before its new approval key was promoted (the app quit in between): finish it now.
  if (pairing.publicKey) await FaroSecure.commitKey({ publicKey: pairing.publicKey }).catch(() => undefined)
  if (pairing.mode === 'direct') return { baseUrl: pairing.url ?? `http://${pairing.host}:${pairing.port}`, token }
  const status = await FaroTailscale.start({ hostname: mobileNodeName() })
  if (status.state !== 'running') throw Object.assign(new Error('tailnet'), { tailnet: status })
  const endpoint = (opts?: EndpointOptions) => tailnetEndpoint(pairing.host, pairing.port, opts?.reset === true, opts?.checkTunnel === true, opts?.replacePort)
  return { baseUrl: (await endpoint()).baseUrl, token, endpoint }
}

/** The forwarder closed or may have moved: nothing is cached any more, the next request asks the plugin for a new one. */
export function resetTailnetPort(rotate = false) {
  asking.clear()
  recentEndpoints.clear()
  if (rotate) forceResetForwarder = true
}

/** The message a phone signs with Face ID to approve; must match the server's approvalMessage(). */
export { approvalSigningMessage, STRONG_RULE_CATEGORIES } from '../components/permission-model.ts'

/** Must match the server's ruleDeleteMessage(): what a phone signs to remove «Preguntar» or «Nunca» rules. */
export function ruleDeleteSigningMessage(nonce: string, ruleIds: string[]) {
  return `faro-rule-delete:v1:${nonce}:${[...ruleIds].sort().join(',')}`
}

/** Face ID errors in words a person can act on. */
export function biometricError(e: any): Error {
  // Named, so a screen that only repeats sentences it knows (the live view) can tell these are Faro's own.
  const said = (message: string) => Object.assign(new Error(message), { name: 'FaceIdError' })
  if (mobileOS() === 'android') {
    switch (e?.code) {
      case 'NO_KEY':
      case 'SIGN_FAILED': return said(tx('platform.androidSinLlave'))
      case 'USER_CANCEL': return said(tx('platform.androidCancelado'))
      case 'AUTH_FAILED':
      case 'BIOMETRY_UNAVAILABLE': return said(tx('platform.androidAutenticacion'))
      case 'KEYCHAIN_ERROR': return said(tx('platform.androidAlmacen'))
      default: return said(tx('platform.faceIdNoPudoFirmar'))
    }
  }
  switch (e?.code) {
    case 'NO_KEY': return said(tx('platform.esteAparatoNoTieneLlave'))
    case 'SIGN_FAILED': return said(tx('platform.laLlaveDeEsteIphoneYaNoEs'))
    case 'USER_CANCEL': return said(tx('platform.faceIdCancelado'))
    case 'AUTH_FAILED': return said(tx('platform.faceIdNoReconoce'))
    case 'BIOMETRY_UNAVAILABLE': return said(tx('platform.faceIdNoDisponible'))
    case 'KEYCHAIN_ERROR': return said(tx('platform.faceIdLlaveroError'))
    case 'CRYPTO_ERROR':
    case 'INVALID_ARGUMENT':
    default: return said(tx('platform.faceIdNoPudoFirmar'))
  }
}

/** Parses "12,50", "12.50" or "1.234,50" as a positive amount in cents; undefined if it is not a number. */
export function parseMoney(input: string): number | undefined {
  let t = input.trim().replace(/[^\d.,]/g, '')
  if (!t) return undefined
  const lastComma = t.lastIndexOf(',')
  const lastDot = t.lastIndexOf('.')
  const decimals = t.length - Math.max(lastComma, lastDot) - 1
  // A single separator followed by exactly three digits is a thousands separator ("1.234"), not decimals.
  const isDecimal = Math.max(lastComma, lastDot) >= 0 && decimals > 0 && decimals <= 2
  t = isDecimal ? t.slice(0, t.length - decimals - 1).replace(/[.,]/g, '') + '.' + t.slice(t.length - decimals) : t.replace(/[.,]/g, '')
  const n = Number(t)
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : undefined
}

// System notifications live in ./notifications.ts (the same rules for the Mac and the iPhone).

/**
 * What the hand feels. `soft` and `rigid` are the system's other two impacts; `error` is for real failures only;
 * `pulse` is Faro's own characteristic — two soft taps 140 ms apart (.5 then .35) — for the two moments that mean
 * «Faro did it» (an answer she was watching lands after a long wait; a «Sí» she gave is sealed). It is held to once
 * every 10 s, and like every haptic it is silent on the Mac and while Faro is not on screen.
 */
export type HapticKind = 'light' | 'medium' | 'selection' | 'success' | 'warning' | 'soft' | 'rigid' | 'error' | 'pulse'

/** The iPhone's own engine (AppDelegate.swift, FaroHapticsPlugin): generators kept warm, the soft and rigid styles. */
interface FaroHapticsPlugin {
  prepare(): Promise<void>
  impact(o: { style: 'soft' | 'light' | 'medium' | 'rigid'; intensity?: number }): Promise<void>
  selection(): Promise<void>
  notify(o: { type: 'success' | 'warning' | 'error' }): Promise<void>
  pulse(): Promise<void>
}

const FaroHaptics = registerPlugin<FaroHapticsPlugin>('FaroHaptics')
/** A build without the native engine falls back to Capacitor's Haptics. */
const nativeHaptics = platform === 'mobile' && Capacitor.isPluginAvailable('FaroHaptics')
const PULSE_EVERY_MS = 10_000
let lastPulse = -Infinity
let lastHaptic = -Infinity

declare global {
  interface Window {
    /** Development: when set to an array, every haptic asked for is pushed to it (a spy for checks). */
    __faroHaptics?: HapticKind[]
  }
}

export async function haptic(kind: HapticKind = 'light') {
  if (import.meta.env.DEV) window.__faroHaptics?.push(kind)
  if (platform !== 'mobile' || document.visibilityState !== 'visible') return
  const now = performance.now()
  if (kind === 'pulse') {
    if (now - lastPulse < PULSE_EVERY_MS) return
    lastPulse = now
  }
  lastHaptic = now
  if (nativeHaptics) {
    const done =
      kind === 'selection'
        ? FaroHaptics.selection()
        : kind === 'success' || kind === 'warning' || kind === 'error'
          ? FaroHaptics.notify({ type: kind })
          : kind === 'pulse'
            ? FaroHaptics.pulse()
            : FaroHaptics.impact({ style: kind })
    await done.catch(() => undefined)
    return
  }
  const { Haptics, ImpactStyle, NotificationType } = await import('@capacitor/haptics')
  if (kind === 'selection') await Haptics.selectionStart().then(() => Haptics.selectionChanged()).then(() => Haptics.selectionEnd()).catch(() => undefined)
  else if (kind === 'pulse') {
    await Haptics.impact({ style: ImpactStyle.Light }).catch(() => undefined)
    await new Promise((r) => setTimeout(r, 140))
    await Haptics.impact({ style: ImpactStyle.Light }).catch(() => undefined)
  } else if (kind === 'light' || kind === 'medium' || kind === 'soft' || kind === 'rigid')
    await Haptics.impact({ style: kind === 'medium' ? ImpactStyle.Medium : kind === 'rigid' ? ImpactStyle.Heavy : ImpactStyle.Light }).catch(() => undefined)
  else await Haptics.notification({ type: kind === 'success' ? NotificationType.Success : kind === 'error' ? NotificationType.Error : NotificationType.Warning }).catch(() => undefined)
}

/** Fires a subtle tactile tap only when no explicit haptic already fired on the same gesture (avoids double taps). */
export function hapticIfQuiet(kind: HapticKind = 'selection', gapMs = 80) {
  if (platform !== 'mobile' || document.visibilityState !== 'visible') return
  if (performance.now() - lastHaptic < gapMs) return
  void haptic(kind)
}

let warmed = -Infinity
/**
 * A finger landed (main.tsx): the Taptic Engine wakes before the tick it may give, so the first one after a pause is
 * not late. At most every 2 s; nothing on a build without the native engine.
 */
export function warmHaptics() {
  if (!nativeHaptics) return
  const now = performance.now()
  if (now - warmed < 2000) return
  warmed = now
  void FaroHaptics.prepare().catch(() => undefined)
}

export function openExternal(url: string) {
  if (platform === 'desktop') return window.faroDesktop!.openExternal(url)
  if (platform === 'mobile') {
    // In-app Safari: sign-ins (Tailscale, provider keys) without leaving Faro. On the iPhone, «popover» becomes a
    // sheet she can pull down. On an iPad it is a real popover, and without a size it comes up as a small empty
    // box (her Tailscale sign-in «stayed blank»): on an iPad, whatever its window's width, the page takes the whole screen.
    void import('@capacitor/browser')
      .then(({ Browser }) => Browser.open({ url, presentationStyle: externalStyle(window.innerWidth, device) }))
      .catch(() => window.open(url, '_blank'))
    return
  }
  window.open(url, '_blank')
}

/** What a phone signs with Face ID to turn automatic mode on; must match the server's autonomyMessage(). */
export function autonomySigningMessage(nonce: string, mode: string) {
  return `faro-autonomy:v1:${nonce}:${mode}`
}
