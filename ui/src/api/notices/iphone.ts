import { registerPlugin } from '@capacitor/core'
import type { ActionType } from '@capacitor/local-notifications'
import { t } from '../../i18n/index.ts'
import { lockSafe } from '../asks.ts'
import { mobileOS, savedPairing, storedDeviceToken, tokenHash } from '../platform.ts'
import { api, getState, hasClient } from '../store.ts'
import { localNotifications as local } from './local.ts'
import type { NoticeHealth } from '../../ajustes/logic.ts'
import { askAsNotified, iosAskActions, lockScreenStale, lockText, numericId, readTarget, type LockScreenMark, type NoticeAsk, type Tap } from './rules.ts'

/*
 * Mobile local notifications and actions. Apple-only features (badge, background refresh and APNs) use the
 * native iOS plugins. Android posts local notices and registers its own action groups.
 */

const FaroBadge = registerPlugin<{ set(o: { count: number }): Promise<void> }>('FaroBadge')

interface FaroNoticesPlugin {
  status(): Promise<{
    configured: boolean
    host?: string
    pushAvailable: boolean
    environment: string
    topic: string
    apnsToken?: string
    backgroundRefresh?: 'available' | 'denied' | 'restricted' | 'unknown'
    lowPower?: boolean
    background?: { runs: number; lastAt?: string; lastOkAt?: string; lastError?: string }
  }>
  /** The background refresh now, to prove the path works without waiting for iOS. */
  checkNow(): Promise<{ ok: boolean }>
  forget(): Promise<void>
  configure(o: { mode: string; host: string; port: number; url?: string; fetchToken: string; key?: string; hostname?: string }): Promise<void>
  registerPush(): Promise<{ token: string }>
  registerCategories(o: { types: ActionType[] }): Promise<void>
  clear(o: { ids: string[] }): Promise<void>
  /** The notices this phone really showed: the extension's own record, the app's, and what its lock screen holds. */
  shown(): Promise<{ ids: string[] }>
  /** These notices are live in this page (it said them or marked them seen): a push for one is not shown over it. */
  handled(o: { ids: string[] }): Promise<void>
  listening(): Promise<void>
  addListener(event: 'action', cb: (a: { actionId: string; inputValue?: string; notification?: { extra?: any } }) => void): Promise<{ remove(): Promise<void> }>
}
const FaroNotices = registerPlugin<FaroNoticesPlugin>('FaroNotices')

// ── Permission, badge ────────────────────────────────────────────────────────────────────────────────────

export async function permission(): Promise<'granted' | 'denied' | 'prompt'> {
  const { display } = await (await local()).ln.checkPermissions()
  return display === 'granted' ? 'granted' : display === 'denied' ? 'denied' : 'prompt'
}

/** The one prompt iOS shows. */
export async function askPermission() {
  await (await local()).ln.requestPermissions()
}

/** What decides whether a notice reaches the closed app, for Ajustes (the native side keeps it; nothing is sent anywhere). */
export async function lockScreenHealth(): Promise<NoticeHealth> {
  const [st, notices] = await Promise.all([FaroNotices.status(), permission().catch(() => 'prompt' as const)])
  return { notices, backgroundRefresh: st.backgroundRefresh ?? 'unknown', lowPower: !!st.lowPower, configured: st.configured, lastOkAt: st.background?.lastOkAt, runs: st.background?.runs ?? 0 }
}

/** The background refresh now: whether it reached the Mac. */
export async function checkLockScreenNow(): Promise<boolean> {
  return FaroNotices.checkNow().then((r) => !!r.ok, () => false)
}

/** The number on Faro's icon. */
export function setBadge(count: number) {
  if (mobileOS() === 'ios') void FaroBadge.set({ count }).catch(() => undefined)
}

/** In front or not, for the Mac: in front, this page's own line; behind, the lock screen. */
export function reportState(active: boolean) {
  if (hasClient()) void api().put('/api/push/state', { active }).catch(() => undefined)
}

// ── A notice on the lock screen ──────────────────────────────────────────────────────────────────────────

/**
 * The Mac says whether this lock screen may show it (it went to the Mac while she was there, or a push or the
 * background refresh already showed it). If the Mac cannot say: better shown twice than not at all.
 */
export async function mayShow(id: string): Promise<boolean> {
  if (!hasClient()) return true
  try {
    const r = await api().post<{ ids: string[] }>('/api/push/claim', { ids: [id] })
    return Array.isArray(r?.ids) ? r.ids.includes(id) : true
  } catch {
    return true
  }
}

/**
 * Tells the Mac which pushes this phone really showed (the extension's record and its lock screen's contents, plus
 * `also`: what this page itself said). Apple's «accepted» only makes a push provisional there: until the phone says
 * so, a push counts as shown for a few minutes and is then offered again. Sent even with nothing to confirm: it is
 * also how the Mac learns this app confirms (an app from before never does, and its pushes stay as they were).
 * Best effort; the next catch up tries again.
 */
export async function confirmShown(also: string[] = []): Promise<void> {
  if (!hasClient()) return
  try {
    const native = mobileOS() === 'android' ? [] : await FaroNotices.shown().then((r) => (Array.isArray(r?.ids) ? r.ids.filter((x) => typeof x === 'string') : []), () => [] as string[])
    const ids = [...new Set([...native, ...also])].slice(-100)
    await api().post('/api/push/confirm', { ids })
  } catch {}
}

/** The native side hides a push that arrives with Faro in front only for the notices this page has (A114). */
export function handled(ids: string[]) {
  if (ids.length && mobileOS() === 'ios') void FaroNotices.handled({ ids }).catch(() => undefined)
}

/** Each question as its notification offered it, and which notice carried it. */
const notified = new Map<string, { noticeId: string; ask: NoticeAsk }>()

const typeId = (askId: string) => `faro-ask-${askId}`

/**
 * Posts a local notification. `words` must already be fit for a lock screen (rules.ts lockWords, approvalWords).
 * `ask`: a question, whose options become its buttons. Resolves to false when iOS could not take it, so the caller
 * does not count it as said (coming back to Faro says it then).
 */
export async function post(id: string, words: { title: string; body: string }, tap: Tap, o: { urgent?: boolean; ask?: NoticeAsk } = {}): Promise<boolean> {
  const ask = o.ask && askAsNotified(o.ask, getState().asks.find((a) => a.id === o.ask!.id))
  // iOS shows a notification's buttons only if their category was registered before it is delivered.
  const android = mobileOS() === 'android'
  if (ask) {
    notified.set(ask.id, { noticeId: id, ask })
    if (!android) await registerAskTypes()
  }
  const faro = { ...tap, ...(ask?.replyPolicy ? { replyPolicy: ask.replyPolicy } : {}) }
  const { ln } = await local()
  const notice = { id: numericId(id), title: words.title, body: words.body, extra: { faro }, threadIdentifier: 'faro', sound: 'default', interruptionLevel: o.urgent ? 'timeSensitive' as const : 'active' as const }
  try {
    if (android) {
      const { postAndroidNotice } = await import('./android.ts')
      await postAndroidNotice(ln, notice, ask, lockSafe)
    } else {
      await ln.schedule({ notifications: [{ ...notice, ...(ask ? { actionTypeId: typeId(ask.id) } : {}) }] })
    }
    return true
  } catch { return false }
}

/**
 * Each open question is a category of buttons. The native registry merges them with categories from pushes,
 * including questions this page has not loaded yet. Its shared records also coordinate the extension process.
 */
export async function registerAskTypes() {
  if (mobileOS() === 'android') return
  const types = new Map<string, ActionType>()
  const add = (ask: NoticeAsk) => types.set(ask.id, { id: typeId(ask.id), iosHiddenPreviewsBodyPlaceholder: t('avisos.unaPregunta'), actions: iosAskActions(ask, lockSafe) })
  const asks = getState().asks
  // A proposed agent has no buttons outside the app: it is created only from its card.
  for (const a of asks) if (a.status === 'open' && !a.agentSuggestion) add(askAsNotified({ id: a.id, options: a.options.map((o) => ({ id: o.id, label: o.label })) }, a))
  for (const [askId, n] of notified) if (!types.has(askId) && !asks.some((a) => a.id === askId && a.status !== 'open')) add(n.ask)
  try {
    await FaroNotices.registerCategories({ types: [...types.values()] })
  } catch {}
}

/**
 * Removes delivered notices whichever path posted them (this page, the background refresh, a push), and a reminder's
 * stand-in still scheduled («sched:…») whose real notice came.
 */
export async function clear(ids: string[]) {
  if (!ids.length) return
  if (mobileOS() === 'ios' && await FaroNotices.clear({ ids }).then(() => true, () => false)) return
  const { ln } = await local()
  await ln.removeDeliveredNotificationsById({ ids: ids.map(numericId) }).catch(() => undefined)
  await ln.cancel({ notifications: ids.filter((x) => x.startsWith('sched:')).map((x) => ({ id: numericId(x) })) }).catch(() => undefined)
}

/** Everything was read elsewhere. */
export async function clearAll() {
  await (await local()).ln.removeAllDeliveredNotifications().catch(() => undefined)
}

/** A question stopped waiting (`closed`) or changed its contract: its notification leaves the lock screen. */
export async function askLeft(askId: string, closed: boolean) {
  const n = notified.get(askId)
  if (closed) notified.delete(askId)
  if (n) void clear([n.noticeId])
  try {
    const { ln } = await local()
    const mine = (await ln.getDeliveredNotifications()).notifications.filter((d) => d.extra?.faro?.askId === askId)
    if (mine.length) await ln.removeDeliveredNotificationsById({ ids: mine.map((d) => d.id) })
  } catch {}
}

// ── Times known in advance (the morning brief, reminders): they fire with Faro closed ────────────────────

interface Upcoming {
  key: string
  kind: 'brief' | 'reminder'
  at: string
  title: string
  body: string
  target: unknown
}

const dayOf = (at: string | Date) => {
  const d = new Date(at)
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

let syncing: Promise<void> | undefined
let syncRequested = false

async function reconcileSchedule() {
  if (!hasClient()) return
  const client = api()
  const sync = await client.get<{ upcoming?: Upcoming[]; clear: string[] }>('/api/push/sync')
  if (!hasClient() || api() !== client) return
  if (sync.clear?.length) await clear(sync.clear)
  if (!Array.isArray(sync.upcoming)) return
  const { ln } = await local()
  const pending = (await ln.getPending()).notifications
  const byId = new Map(pending.map(n => [n.id, n]))
  const now = Date.now()
  const want = new Map(sync.upcoming.filter(u => Date.parse(u.at) > now).map(u => [numericId(`sched:${u.key}`), u]))
  const stale = pending.filter(n => n.extra?.faro?.scheduled && !want.has(n.id))
  if (stale.length) await ln.cancel({ notifications: stale.map(n => ({ id: n.id })) })
  const changed = []
  for (const [id, u] of want) {
    const previous = byId.get(id)
    const old = previous?.extra?.faro
    if (previous && !old?.scheduled) continue
    const title = lockText(u.title, lockSafe, 120) || 'Faro'
    const body = lockText(u.body, lockSafe, 140)
    const faro = { target: u.target, scheduled: u.kind, at: u.at, day: dayOf(u.at) }
    if (previous && previous.title === title && previous.body === body && old.scheduled === faro.scheduled &&
        old.at === faro.at && old.day === faro.day && JSON.stringify(readTarget(old.target)) === JSON.stringify(readTarget(faro.target))) continue
    changed.push({ id, title, body, schedule: { at: new Date(u.at) }, extra: { faro }, threadIdentifier: 'faro', sound: 'default' })
  }
  if (!changed.length || !hasClient() || api() !== client) return
  // Background sync may use an existing exact-alarm grant, but must never open Android Settings.
  const exact = mobileOS() === 'android' && await ln.checkExactNotificationSetting().then(r => r.exact_alarm === 'granted', () => false)
  await ln.schedule({ notifications: changed.map(n => ({ ...n, isExactNotification: exact })) })
}

/** The same occurrence can change its title or destination while keeping its system notification ID. */
export function syncSchedule(): Promise<void> {
  if (!hasClient()) return Promise.resolve()
  syncRequested = true
  if (!syncing) {
    syncing = (async () => {
      try {
        while (syncRequested) {
          syncRequested = false
          await reconcileSchedule().catch(() => undefined)
        }
      } finally { syncing = undefined }
    })()
  }
  return syncing
}

/** Today's brief arrived for real: its scheduled stand-in is not needed (pending) or already said (delivered). */
export async function dropScheduledBrief() {
  try {
    const { ln } = await local()
    const today = dayOf(new Date())
    const standIn = (n: { extra?: any }) => n.extra?.faro?.scheduled === 'brief' && n.extra.faro.day === today
    const pending = (await ln.getPending()).notifications.filter(standIn)
    if (pending.length) await ln.cancel({ notifications: pending.map((p) => ({ id: p.id })) })
    const delivered = (await ln.getDeliveredNotifications()).notifications.filter(standIn)
    if (delivered.length) await ln.removeDeliveredNotificationsById({ ids: delivered.map((d) => d.id) })
  } catch {}
}

// ── With Faro closed: the background refresh and push ────────────────────────────────────────────────────

const SETUP_KEY = 'faro.notices.lockScreen'
const SETUP_EVERY_MS = 7 * 86_400_000
let settingUp: Promise<void> | undefined

/**
 * The Mac registers this phone and hands over a narrow token (it can only read this phone's lock-screen notices and
 * answer a question) and the notice key; the native code keeps both in the Keychain and from then on asks the Mac
 * on its own when iOS lets it run. Again when the Mac, the push token or a week changed, or the native side lost
 * it. Every register rotates the token, so `configure` always follows it.
 */
export function setupLockScreen(): Promise<void> {
  if (mobileOS() === 'android' || !hasClient()) return Promise.resolve()
  settingUp ??= (async () => {
    try {
      const pairing = savedPairing()
      const st = await FaroNotices.status()
      if (!pairing) return
      // Background refresh and sealed-notice keys are useful even while APNs is silent. Configure with the
      // saved token first; a new one updates that registration afterwards. Native registration has a deadline.
      const push = st.pushAvailable ? FaroNotices.registerPush().then((r) => r.token, () => st.apnsToken) : Promise.resolve(undefined)
      const last = (() => {
        try {
          return JSON.parse(localStorage.getItem(SETUP_KEY) ?? 'null') as LockScreenMark | null
        } catch {
          return null
        }
      })()
      const device = await storedDeviceToken().then((t) => (t ? tokenHash(t) : undefined), () => undefined)
      const configure = async (apnsToken: string | undefined) => {
        const r = await api().post<{ fetchToken: string; key: string }>('/api/push/register', { apnsToken, environment: st.environment, topic: st.topic })
        await FaroNotices.configure({ mode: pairing.mode, host: pairing.host, port: pairing.port, url: pairing.url, fetchToken: r.fetchToken, key: r.key, hostname: 'faro-iphone' })
        localStorage.setItem(SETUP_KEY, JSON.stringify({ at: Date.now(), host: pairing.host, apnsToken, device } satisfies LockScreenMark))
      }
      const cachedToken = st.pushAvailable ? st.apnsToken : undefined
      if (lockScreenStale(st, pairing.host, last, cachedToken, device, Date.now(), SETUP_EVERY_MS)) await configure(cachedToken)
      const apnsToken = await push
      if (apnsToken !== cachedToken) await configure(apnsToken)
    } catch {
      // It did not take this time: the app's own path (its few seconds behind) still works, and the next connect tries again.
    } finally {
      settingUp = undefined
    }
  })()
  return settingUp
}

/**
 * Unpaired: the native side forgets the narrow token, the notice key and the background refresh (else this phone
 * would go on opening the Mac's sealed pushes, and a new pairing would find a registration that is not its own).
 */
export async function forgetLockScreen(): Promise<void> {
  try { localStorage.removeItem(SETUP_KEY) } catch {}
  if (mobileOS() === 'ios') await FaroNotices.forget().catch(() => undefined)
}

// ── Taps, buttons, and the app coming and going ──────────────────────────────────────────────────────────

/**
 * Listens until the returned function is called. `action`: a tap on a notification (`actionId` 'tap') or one of its
 * buttons, with what the notification carried (`extra.faro`: outside data, read with rules.ts readTap). `active`:
 * Faro came to the front or left it.
 */
export function listen(on: { action(faro: unknown, actionId: string, input?: string): void; active(isActive: boolean): void }): () => void {
  let alive = true
  const stops: (() => void)[] = []
  const keep = (h: { remove(): Promise<void> }) => {
    if (alive) stops.push(() => void h.remove())
    else void h.remove()
  }
  const act = (a: { actionId: string; inputValue?: string; notification?: { extra?: any } }) => {
    if (a.actionId !== 'dismiss') on.action(a.notification?.extra?.faro, a.actionId, a.inputValue)
  }
  void local()
    .then(({ ln }) => ln.addListener('localNotificationActionPerformed', act))
    .then(keep, () => undefined)
  // A pushed notice's tap or button (Capacitor would hand those to a push plugin Faro does not use). Once this
  // page listens, the native side delivers what was tapped before the page existed.
  if (mobileOS() === 'ios') void FaroNotices.addListener('action', act)
    .then((h) => {
      keep(h)
      return FaroNotices.listening()
    })
    .catch(() => undefined)
  void import('@capacitor/app')
    .then(({ App }) => App.addListener('appStateChange', ({ isActive }) => on.active(isActive)))
    .then(keep, () => undefined)
  return () => {
    alive = false
    stops.forEach((s) => s())
  }
}
