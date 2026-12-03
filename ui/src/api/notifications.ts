import { useEffect, useSyncExternalStore } from 'react'
import type { Place } from '../App.tsx'
import { device, t } from '../i18n/index.ts'
import { MAC_PROOF } from '../words.ts'
import { choiceOnly, vaultReviewRequired } from './ask-policy.ts'
import { answerSoon, isBackground, lockSafe, onAsksLoaded, openAskReview, readAsk, readDigest } from './asks.ts'
import { flushDrafts } from './drafts.ts'
import * as phone from './notices/iphone.ts'
import { approvalLine, approvalWords, askChoice, catchUp as catchUpPlan, inbox, keptInBitacora, lockWords, macContext, noticeLine, offers, placeOf, readDelivered, readNotice, readNotices, onItsBar, readTap, saysApproval, saysNotice, tapOf, toldLine, toldOrder, toldShown, type Line, type Moment, type Notice, type NoticeAsk, type Permission, type Screen, type Tap, type Target, type ToldLine } from './notices/rules.ts'
import { FaroTailscale, platform, resetTailnetPort } from './platform.ts'
import { onPresenceReady } from './presence.ts'
import { api, bump, getState, hasClient, requestConversation, requestLive, useStore, type Approval } from './store.ts'
import { watchMacUpdates } from './updates.ts'

export type { Line, Target } from './notices/rules.ts'

/*
 * Notices: everything that tells her something when she is not looking at it. The same on the Mac and the iPhone;
 * one module decides, for every event, what this device does (the rules are in notices/rules.ts, tested):
 *
 *   - Faro in front: one quiet line at the top of the window that leaves by itself (ui/Notices.tsx), never a system
 *     notification, and the server hears she saw it, so the other device does not say it again. Nothing is added
 *     when what it points to is already on screen (that conversation, a question's card);
 *   - the Mac with its window away: the app's main process has its own socket and shows the system notification
 *     itself (desktop/src/notifications.ts); this page only tells it what it shows and keeps the count on the icon;
 *   - the iPhone with Faro behind: a local notification with words fit for a lock screen (the server's `preview`;
 *     a permission says what and how much, never the request's words), after the Mac says this phone may show it.
 *     A question's options are its buttons, and answer it without opening Faro;
 *   - the iPhone with Faro closed: the native code asks the Mac on its own (notices/iphone.ts sets it up), and what
 *     is known in advance (the morning brief, reminders) is scheduled on the phone;
 *   - read or seen elsewhere: gone from this device's notification center and from the number on its icon;
 *   - back in front: what arrived meanwhile and this device did not show, as one line (or none on the Bitácora,
 *     which lists it under «Te aviso»).
 *
 * A tap leads to one of the three places: a conversation in Faro, the Bitácora, or Ajustes.
 */

const proof = device === 'Android' ? t('platform.androidPrueba') : platform === 'mobile' ? 'Face ID' : MAC_PROOF
const agentName = (agentId: string | null) => getState().agents.find((a) => a.id === agentId)?.name ?? 'Faro'

// ── Where she is ─────────────────────────────────────────────────────────────────────────────────────────

let screen: Screen = { place: 'bitacora', covered: false, chat: null }
let appActive = true
const frontSubs = new Set<() => void>()
const frontChanged = () => frontSubs.forEach((s) => s())

/** Faro is on screen and it is the app she is using: lines instead of system notifications. */
function inFront(): boolean {
  if (document.visibilityState !== 'visible') return false
  return platform === 'mobile' ? appActive : document.hasFocus()
}

const moment = (id: string): Moment => ({ front: inFront(), host: platform, shown: shown.has(id), screen })

/** The chat has this conversation open (and its cards on screen) until the returned function is called. */
export function showingConversation(agentId: string, conversationId: string): () => void {
  const chat = { agentId, conversationId }
  screen = { ...screen, chat }
  tellMac()
  return () => {
    if (screen.chat !== chat) return
    screen = { ...screen, chat: null }
    tellMac()
  }
}

/** The conversation the chat holds now, if any (a reconnect reads it again first: api/store.ts). */
export const chatOnScreen = (): string | null => screen.chat?.conversationId ?? null

let macTimer: number | undefined

/** The Mac's main process hears what the window shows: a notice about what she is reading stays quiet there too. */
function tellMac() {
  const mac = window.faroDesktop
  if (!mac?.noticeContext) return
  clearTimeout(macTimer)
  macTimer = window.setTimeout(() => mac.noticeContext!(macContext(screen, { visible: document.visibilityState === 'visible', focused: document.hasFocus() })), 50)
}

// ── The quiet line ───────────────────────────────────────────────────────────────────────────────────────

let line: (Line & { key: number }) | null = null
let lineTimer: number | undefined
let lineKey = 0
const lineSubs = new Set<() => void>()

function showLine(l: Line) {
  line = { ...l, key: ++lineKey }
  clearTimeout(lineTimer)
  lineTimer = window.setTimeout(dismissLine, l.urgent ? 10_000 : 6000)
  lineSubs.forEach((s) => s())
}

function dismissLine() {
  clearTimeout(lineTimer)
  if (!line) return
  line = null
  lineSubs.forEach((s) => s())
}

/** The line waits while the pointer or the focus rests on it, so it can be read. */
export function holdLine(hold: boolean) {
  clearTimeout(lineTimer)
  if (!hold && line) lineTimer = window.setTimeout(dismissLine, 4000)
}

export function useNoticeLine(): (Line & { key: number }) | null {
  return useSyncExternalStore(
    (cb) => {
      lineSubs.add(cb)
      return () => void lineSubs.delete(cb)
    },
    () => line,
  )
}

// ── Said on this device (each notice once per device), seen, the number on the icon ──────────────────────

/** Away from the front this long, the iPhone app is taken as suspended: its socket to the Mac is replaced, not asked. */
export const SUSPENDED_MS = 3000
/** Away this long, it was suspended for sure, whatever the page heard about being hidden. */
export const LONG_AWAY_MS = 30_000
const SHOWN_KEY = 'faro.notices.shown'
const shown = new Set<string>(
  (() => {
    try {
      return JSON.parse(localStorage.getItem(SHOWN_KEY) ?? '[]') as string[]
    } catch {
      return []
    }
  })(),
)

function remember(id: string) {
  shown.add(id)
  // The native side hides a push that arrives with Faro in front only for what this page has live.
  if (platform === 'mobile') phone.handled([id])
  try {
    localStorage.setItem(SHOWN_KEY, JSON.stringify([...shown].slice(-300)))
  } catch {}
}

/**
 * Notices whose own words this page put in front of her, and the day it did. They count as seen everywhere at once;
 * the Bitácora keeps them for that day, so a line that left by itself can still be found.
 */
const told = new Map<string, string>()
const dayNow = () => new Date().toDateString()

function tell(ids: string[]) {
  const day = dayNow()
  for (const [id, at] of told) if (at !== day) told.delete(id)
  for (const id of ids) {
    told.set(id, day)
    remember(id)
  }
  markSeen(ids)
}

let pendingSeen: { ids: string[]; read: boolean }[] = []

/** Shown here (`read`: opened here): the other device drops it and does not say it again. */
function markSeen(ids: string[], read = false) {
  if (!ids.length) return
  if (!hasClient()) return void pendingSeen.push({ ids, read })
  void api()
    .post('/api/notifications/seen', { ids, read })
    .catch(() => pendingSeen.push({ ids, read }))
}

function flushSeen() {
  const waiting = pendingSeen.slice(-50)
  pendingSeen = []
  for (const w of waiting) markSeen(w.ids, w.read)
}

let badgeTimer: number | undefined
let badgeNow = -1

/** The number on the iPhone's icon and on the Mac's: what waits for her permission plus what nobody saw. */
function setBadge(n: number) {
  if (n === badgeNow) return
  badgeNow = n
  if (platform === 'desktop') window.faroDesktop?.setBadge?.(n)
  else if (platform === 'mobile') phone.setBadge(n)
}

interface Summary {
  unseen: unknown
  approvals: Approval[]
  badge: number
}
const summary = () => api().get<Summary>('/api/notifications/summary')

function refreshBadgeSoon() {
  clearTimeout(badgeTimer)
  badgeTimer = window.setTimeout(() => {
    if (!hasClient()) return
    void summary()
      .then((s) => setBadge(s.badge))
      .catch(() => undefined)
  }, 700)
}

// ── Whether this device lets Faro notify ─────────────────────────────────────────────────────────────────

let permissionNow: Permission | undefined
let reported: Permission | undefined
const permSubs = new Set<() => void>()

async function checkPermission(): Promise<void> {
  let p: Permission = 'unknown'
  try {
    if (platform === 'mobile') p = await phone.permission()
    else if (platform === 'desktop') {
      const s = await window.faroDesktop?.notifyStatus?.()
      p = !s ? 'unknown' : !s.supported ? 'unsupported' : s.state
    } else p = 'unsupported'
  } catch {}
  if (p !== permissionNow) {
    permissionNow = p
    permSubs.forEach((s) => s())
  }
  void reportPermission()
}

/** The Mac's main process reports its own; the iPhone's is known only to this page. */
async function reportPermission() {
  if (platform !== 'mobile' || !hasClient() || !permissionNow || reported === permissionNow) return
  const p = permissionNow
  try {
    await api().put('/api/notifications/device', { permission: p })
    reported = p
  } catch {}
}

/** Allowed on the iPhone: its lock screen with Faro closed, and what is known in advance. */
function lockScreenReady() {
  if (platform !== 'mobile' || permissionNow !== 'granted') return
  void phone.setupLockScreen()
  syncScheduleSoon(1200)
}

let syncTimer: number | undefined
function syncScheduleSoon(delay = 1500) {
  if (platform !== 'mobile') return
  clearTimeout(syncTimer)
  syncTimer = window.setTimeout(() => permissionNow === 'granted' && void phone.syncSchedule(), delay)
}

/** «¿Te aviso cuando te necesite?»: whether the Bitácora offers it on this device now. */
export function useNoticeOffer(): boolean {
  const permission = useSyncExternalStore(
    (cb) => {
      permSubs.add(cb)
      return () => void permSubs.delete(cb)
    },
    () => permissionNow,
  )
  return offers(platform, permission)
}

/**
 * She said yes. On the iPhone this is the one prompt iOS shows. On the Mac, macOS asks with the first notice, so
 * one is posted even with Faro in front.
 */
export async function allowNotices(): Promise<void> {
  try {
    if (platform === 'mobile') await phone.askPermission()
    else if (platform === 'desktop') {
      window.faroDesktop?.notify(t('avisos.avisosActivados'), t('avisos.asiTeAvisare'), { id: 'faro-permission', force: true, tap: { target: { kind: 'today' } } })
      await new Promise((r) => setTimeout(r, 1500))
    }
  } catch {}
  await checkPermission()
  lockScreenReady()
}

// ── The iPhone's lock screen, in the few seconds Faro still runs behind ──────────────────────────────────

/** `words` must be fit for a lock screen. It counts as said here unless iOS could not take it. */
async function onLockScreen(id: string, words: { title: string; body: string }, tap: Tap, o: { urgent?: boolean; ask?: NoticeAsk } = {}) {
  // Scheduling would make iOS ask for permission: that belongs to the Bitácora's offer, never to a notice.
  if (permissionNow !== 'granted') return
  if (!(await phone.mayShow(id)) || (await phone.post(id, words, tap, o))) remember(id)
}

// ── Coming back ──────────────────────────────────────────────────────────────────────────────────────────

let catchTimer: number | undefined
function catchUpSoon(delay = 500) {
  clearTimeout(catchTimer)
  catchTimer = window.setTimeout(() => void catchUp(), delay)
}

/** What this device showed outside the app (its lock screen, Notification Center), as the server recorded it. */
async function deliveredHere(): Promise<{ settled: string[]; waiting: string[] }> {
  if (platform === 'web') return { settled: [], waiting: [] }
  try {
    return readDelivered(await api().get<unknown>('/api/push/delivered'))
  } catch {
    return { settled: [], waiting: [] }
  }
}

/** Pushes the Mac still counts as shown only provisionally: not announced now, but not remembered as said either. */
const awaitingConfirmation = new Set<string>()

async function catchUp() {
  if (!hasClient()) return
  let s: Summary
  try {
    s = await summary()
  } catch {
    return
  }
  setBadge(s.badge)
  // Before the Mac is asked what was shown: what this phone really showed makes its pushes final there.
  if (platform === 'mobile') await phone.confirmShown()
  if (!inFront()) return
  // What this device's lock screen or Notification Center already showed is not announced again.
  const delivered = await deliveredHere()
  for (const id of delivered.settled) remember(id)
  awaitingConfirmation.clear()
  for (const id of delivered.waiting) awaitingConfirmation.add(id)
  const plan = catchUpPlan(readNotices(s.unseen), Array.isArray(s.approvals) ? s.approvals : [], { shown: (id) => shown.has(id) || awaitingConfirmation.has(id), screen, nameOf: agentName, proof })
  for (const id of plan.remember) remember(id)
  // What this page itself counts as said now was shown here: the Mac does not offer it to the lock screen later.
  if (platform === 'mobile' && plan.remember.length) void phone.confirmShown(plan.remember)
  markSeen(plan.seen)
  tell(plan.told)
  if (plan.line) say(plan.line)
}

/** A line in the window; when it is a notice's own words, she has now been told. */
function say(l: Line) {
  if (l.tap.noticeId) tell([l.tap.noticeId])
  showLine(l)
}

// ── Events from the server ───────────────────────────────────────────────────────────────────────────────

function onNotice(n: Notice) {
  refreshBadgeSoon()
  const says = saysNotice(n, moment(n.id))
  if (says === 'none') return
  if (platform === 'mobile' && (n.kind === 'brief' || n.kind === 'digest')) void phone.dropScheduledBrief()
  if (says === 'lock') return void onLockScreen(n.id, lockWords(n, lockSafe), tapOf(n), { urgent: n.urgent, ask: n.ask })
  remember(n.id)
  if (says === 'line') say(noticeLine(n))
  // Quiet because the Bitácora is in front: it is read there, so it is told (kept there), not just marked seen.
  else if (says === 'seen') keptInBitacora(n, screen) ? tell([n.id]) : markSeen([n.id])
}

function onApproval(a: Approval) {
  refreshBadgeSoon()
  const id = `apr:${a.id}`
  const says = saysApproval(a, moment(id))
  if (says === 'none') return
  if (says === 'lock') return void onLockScreen(id, approvalWords(a, agentName(a.agentId), proof), { approvalId: a.id, target: { kind: 'today' } }, { urgent: a.tier >= 3 })
  remember(id)
  if (says === 'line') showLine(approvalLine(a, agentName(a.agentId), proof))
}

/** Answered, put off, expired or withdrawn (here or on the other device), or its contract changed: its line and its notification go. */
function onAskUpdated(raw: unknown) {
  const a = readAsk(raw)
  if (!a) return
  const changed = choiceOnly(a) || vaultReviewRequired(a)
  if (a.status === 'open' && !a.later && !changed) return
  if (line?.tap.askId === a.id) dismissLine()
  if (platform !== 'mobile') return
  if (changed) void phone.registerAskTypes()
  void phone.askLeft(a.id, a.status !== 'open')
}

/** Every event from the server passes through here (api/store.ts). */
/** El panel de ⌥Espacio oye los mismos eventos que la ventana: solo la ventana avisa (si no, un aviso llegado con el
 * panel delante se marcaría como visto sin que nadie lo dibujara). */
const isQuick = typeof location !== 'undefined' && location.hash === '#quick'

// iOS replaces the whole set of categories on every registration, so it is done from what the Mac says is open.
if (platform === 'mobile') onAsksLoaded(() => void phone.registerAskTypes())

export function handleNoticeEvent(e: any) {
  if (isQuick) return
  if (!e || typeof e.type !== 'string') return
  switch (e.type) {
    case 'ready':
      flushSeen()
      onPresenceReady()
      tellMac()
      catchUpSoon(800)
      // Every connection hears this device's permission again: the Mac may be another one, or may have lost it.
      reported = undefined
      void checkPermission().then(lockScreenReady)
      if (platform === 'mobile') {
        phone.reportState(inFront())
        // Notifications already delivered keep their buttons: the open questions' categories are registered again
        // once the questions are read (onAsksLoaded below), never from a timer that may fire with none yet.
      }
      return
    case 'notification': {
      const n = readNotice(e.notification)
      if (n) onNotice(n)
      return
    }
    case 'notification.read':
    case 'notification.seen': {
      const ids: string[] = Array.isArray(e.ids) ? e.ids.filter((x: unknown) => typeof x === 'string') : []
      for (const id of ids) remember(id)
      // Opened on the other device: its line here has nothing left to say. (Seen is what this page itself reports.)
      if (e.type === 'notification.read' && line?.tap.noticeId && (e.ids === 'all' || ids.includes(line.tap.noticeId))) dismissLine()
      if (platform === 'mobile') void (e.ids === 'all' ? phone.clearAll() : phone.clear(ids))
      refreshBadgeSoon()
      return
    }
    case 'approval.created':
      if (e.approval?.id) onApproval(e.approval)
      return
    case 'approval.decided':
      if (e.approval?.id) {
        if (line?.tap.approvalId === e.approval.id) dismissLine()
        if (platform === 'mobile') void phone.clear([`apr:${e.approval.id}`])
      }
      refreshBadgeSoon()
      return
    case 'calendar.changed':
    case 'task.updated':
      syncScheduleSoon()
      return
    case 'ask.created':
      if (platform === 'mobile') void phone.registerAskTypes()
      return
    case 'ask.updated':
      refreshBadgeSoon()
      onAskUpdated(e.ask)
      return
  }
}

// ── Taps ─────────────────────────────────────────────────────────────────────────────────────────────────

type Opener = (place: Place, target?: Target) => void
let opener: Opener | undefined

/** To the chat as she left it (no conversation is asked for): where she writes to Faro. */
export function openChat() {
  opener?.('faro')
}

/** The shell says how to go to one of the two places (App.tsx). */
export function setOpener(fn: Opener | undefined) {
  opener = fn
}

/** Goes where a notice points: a conversation in Faro (that very one), the Bitácora, or Ajustes. */
export function openTarget(target: Target) {
  const to = placeOf(target)
  if (to === 'ajustes') {
    const level = target.kind === 'settings' ? target.level : undefined
    return void window.dispatchEvent(new CustomEvent('faro:open-settings', level ? { detail: { level } } : undefined))
  }
  if (target.kind === 'conversation') {
    // A notice the vigía sent from its own pass leads to the agent's chat, never to the pass (it is not a conversation).
    const conversationId = isBackground(target.conversationId) ? undefined : target.conversationId
    // A handoff's notice: the chat that shows this conversation opens its page for her to take over.
    if (target.live && conversationId) requestLive(conversationId)
    requestConversation(target.agentId, conversationId ?? '')
  }
  opener?.(to, target)
}

/**
 * A tapped line or notification (what it carried is outside data: read first). The notice counts as seen and read
 * everywhere, and Faro goes there. A question asked out of sight has no conversation to show: its card is in the
 * Bitácora.
 */
export function openTap(raw: unknown) {
  const tap = readTap(raw)
  dismissLine()
  if (tap.noticeId) {
    remember(tap.noticeId)
    markSeen([tap.noticeId], true)
  }
  const hidden = tap.askId && tap.target.kind === 'conversation' && (!tap.target.conversationId || isBackground(tap.target.conversationId))
  openTarget(hidden ? { kind: 'today' } : tap.target)
}

/** After answering from a notification's button: nothing more if it went; a few words if it must wait or was too late. */
function answered(result: 'sent' | 'queued' | 'gone' | 'review', askId: string, tap: Tap) {
  if (tap.noticeId) {
    remember(tap.noticeId)
    markSeen([tap.noticeId], true)
    void phone.clear([tap.noticeId])
  }
  if (result === 'sent') return
  // A notification is never consent to change the Cofre: the full card, in the app.
  if (result === 'review') return void openAskReview(askId)
  const words = result === 'queued' ? { title: t('avisos.respuestaEnCamino'), body: t('avisos.laEnvioAlLlegar') } : { title: t('avisos.yaNoEstaAbierta'), body: t('avisos.abrelaEnFaro') }
  const back: Tap = { target: tap.target }
  if (inFront()) showLine({ ...words, urgent: false, tap: back })
  else if (permissionNow === 'granted') void phone.post(`askr:${askId}`, words, back)
}

/**
 * The iPhone: a tap on a notification, or one of a question's buttons. A button answers without opening Faro (the
 * action runs behind); a tap opens where it points. (With the lock screen set up, iOS hands a question's buttons to
 * the native code first: FaroNotices.swift answers them even with Faro not running.)
 */
function onPhoneAction(faro: unknown, actionId: string, input?: string) {
  const tap = readTap(faro)
  const askId = tap.askId
  if (!askId) return openTap(tap)
  if (actionId === 'review') return answered('review', askId, tap)
  const choice = askChoice(actionId, input)
  if (!choice) return openTap(tap)
  void answerSoon(askId, choice).then((r) => answered(r, askId, tap))
}

// ── The Bitácora ─────────────────────────────────────────────────────────────────────────────────────────

/** The page itself is what she is looking at: Faro in front, and Ajustes not open over it. */
function useFacing(): boolean {
  return useSyncExternalStore(
    (cb) => {
      frontSubs.add(cb)
      return () => void frontSubs.delete(cb)
    },
    () => inFront() && !screen.covered,
  )
}

/** Notices she explicitly dismissed / marked seen from the Bitácora: hidden at once while the server records read. */
const dismissed = new Set<string>()
let dismissedVersion = 0
const dismissSubs = new Set<() => void>()

/**
 * Marks Bitácora notices as seen/read without navigating away, removing them from «Te aviso» immediately. Several at
 * once («Todo visto») are one call to the server and one repaint, not one per notice.
 */
export function dismissNotices(ids: readonly string[]) {
  const mine = ids.filter(Boolean)
  if (!mine.length) return
  for (const id of mine) {
    dismissed.add(id)
    told.delete(id)
    remember(id)
    if (line?.tap.noticeId === id) dismissLine()
  }
  dismissedVersion++
  markSeen(mine, true)
  bump('notifications')
  dismissSubs.forEach((s) => s())
}

export function dismissNotice(id: string) {
  dismissNotices([id])
}

/**
 * «Te aviso»: what Faro told her and she has not seen, as lines (`today` is what `/api/today` answered): what asks
 * for her attention first, then today's digest («Mientras dormías», with what it bundled: its only place on the
 * page), then the rest, newest first. A handoff's notice is not a line while its bar is on the page.
 * Only what the page really draws counts as seen (`all`: the list is unfolded): a notice waiting behind «Ver todo»
 * is not marked seen by a page that never showed it. Seen lines stay here for the day; the other device drops them.
 */
export function useTold(today: unknown, all = false): (ToldLine & { id: string; at: string })[] {
  const asks = useStore((s) => s.asks.map((a) => a.id))
  const bars = useStore((s) => (s.handoffs ?? []).map((h) => h.conversationId).join(' '))
  const facing = useFacing()
  useSyncExternalStore(
    (cb) => {
      dismissSubs.add(cb)
      return () => void dismissSubs.delete(cb)
    },
    () => dismissedVersion,
  )
  const held = new Set(bars.split(' ').filter(Boolean))
  const list = inbox(today, { asks: new Set(asks), told: (id) => told.get(id) === dayNow() }).filter((n) => !dismissed.has(n.id) && !onItsBar(n, held))
  const lines = toldOrder(list.map((n) => ({ id: n.id, at: n.createdAt, ...toldLine(n) })))
  const digest = readDigest(today)
  const bundle: (ToldLine & { id: string; at: string })[] =
    digest && !digest.read && !dismissed.has(digest.id)
      ? [{ id: digest.id, at: digest.createdAt, title: digest.title, body: digest.items.length ? '' : digest.body, urgent: false, still: true, items: digest.items.map((i) => i.title), tap: { noticeId: digest.id, target: { kind: 'today' } } }]
      : []
  const first = lines.findIndex((l) => !l.urgent)
  const ordered = first < 0 ? [...lines, ...bundle] : [...lines.slice(0, first), ...bundle, ...lines.slice(first)]
  const drawn = new Set(toldShown(ordered, all).map((l) => l.id))
  // What this page already told the Mac today is not told again while the next read of the day is on its way.
  const unseen = [...list.filter((n) => !n.seen), ...bundle]
    .map((n) => n.id)
    .filter((id) => drawn.has(id) && told.get(id) !== dayNow())
    .join(' ')
  useEffect(() => {
    if (facing && unseen) tell(unseen.split(' '))
  }, [facing, unseen])
  return ordered
}

// ── Started once by App ──────────────────────────────────────────────────────────────────────────────────

/**
 * `place` and `covered` (Ajustes is open over it) are what the window shows. While the app lives: taps on system
 * notifications, Faro coming back to the front (catch up, wake the socket), and what the Mac and the phone must
 * keep hearing.
 */
export function useNotices(place: Place, covered: boolean) {
  useEffect(() => {
    screen = { ...screen, place, covered }
    frontChanged()
    tellMac()
  }, [place, covered])

  useEffect(() => {
    const stops: (() => void)[] = []
    let leftAt: number | null = null
    let hiddenScene = false
    let wake: 'none' | 'probed' | 'replaced' = 'none'
    let duration = 0
    let webReturnedAt = 0
    let nativeReturnedAt = 0
    void checkPermission()

    const markAway = (scene = true) => {
      hiddenScene ||= scene
      if (leftAt !== null) return
      leftAt = Date.now()
      duration = 0
      wake = 'none'
      flushDrafts()
      if (platform === 'mobile') resetTailnetPort()
    }

    const resumeFromBackground = (suspended = false, nativeAway?: number) => {
      if (leftAt !== null) {
        webReturnedAt = Date.now()
        duration = Math.max(0, webReturnedAt - leftAt)
        leftAt = null
      }
      duration = Math.max(duration, nativeAway ?? 0)
      if (!hasClient()) return
      if (suspended || duration >= LONG_AWAY_MS) {
        if (wake === 'replaced') return
        wake = 'replaced'
        api().wake(true, duration, true)
      } else if (wake === 'none' && (hiddenScene || duration >= SUSPENDED_MS)) {
        wake = 'probed'
        api().wake(false, duration, true)
      }
      hiddenScene = false
    }

    // Back in front: a socket that slept is woken at 0 ms (no 100 ms delay), what arrived meanwhile is said, and she
    // may have just answered the system's prompt or changed it in its settings.
    const back = () => {
      frontChanged()
      tellMac()
      if (document.visibilityState !== 'visible') return
      if (platform === 'mobile') {
        if (leftAt !== null) resumeFromBackground()
      } else if (hasClient()) api().wake()
      void checkPermission()
      catchUpSoon()
    }
    const away = () => {
      frontChanged()
      tellMac()
    }
    const hidden = () => {
      if (document.visibilityState === 'hidden') markAway()
    }
    document.addEventListener('visibilitychange', hidden)
    stops.push(() => document.removeEventListener('visibilitychange', hidden))
    document.addEventListener('visibilitychange', back)
    window.addEventListener('focus', back)
    window.addEventListener('blur', away)
    stops.push(() => document.removeEventListener('visibilitychange', back), () => window.removeEventListener('focus', back), () => window.removeEventListener('blur', away))

    if (platform === 'mobile' && typeof window.addEventListener === 'function') {
      const onScene = (e: Event) => {
        const fg = (e as CustomEvent<{ foreground?: boolean }>).detail?.foreground
        if (fg === false) markAway()
        else if (fg === true) resumeFromBackground()
      }
      window.addEventListener('faro:scene', onScene)
      stops.push(() => window.removeEventListener('faro:scene', onScene))
    }

    // A socket that looks open after a long sleep may be dead: a ping every 30 s while in front finds out. Every
    // minute the iPhone says it is still in front (its lines, not its lock screen) and the Mac hears what is shown.
    let tick = 0
    const keepAlive = window.setInterval(() => {
      if (inFront() && hasClient()) api().wake()
      if (++tick % 2) return
      if (platform === 'mobile' && inFront()) phone.reportState(true)
      tellMac()
    }, 30_000)
    stops.push(() => clearInterval(keepAlive))

    if (platform === 'desktop') {
      stops.push(
        watchMacUpdates((n) => {
          if (inFront()) {
            showLine({ title: n.title, body: n.body, urgent: false, tap: n.tap })
            return true
          }
          if (permissionNow === 'denied' || permissionNow === 'unsupported') return false
          window.faroDesktop?.notify?.(n.title, n.body, { id: n.id, tap: n.tap })
          return true
        }),
      )
    }

    if (platform === 'mobile') {
      const netSub = FaroTailscale.addListener('networkChanged', ({ online }) => {
        resetTailnetPort()
        if (hasClient()) {
          api().noteNativePath(online)
          api().noteNetworkChanged(online)
        }
      }).catch(() => undefined)
      const fgSub = FaroTailscale.addListener('foreground', ({ suspended, online, awayMs, returnedAt }) => {
        // UIKit records one foreground event per cycle even when WebKit missed the entire departure.
        const at = returnedAt ?? Date.now()
        if (returnedAt !== undefined && at <= nativeReturnedAt) return
        if (leftAt === null && awayMs !== undefined && at - awayMs > webReturnedAt) {
          duration = 0
          wake = 'none'
        }
        nativeReturnedAt = at
        if (!hasClient()) return
        const client = api()
        const wasOffline = client.status === 'offline'
        client.noteNativePath(online)
        if (!online) {
          client.noteOffline()
          resumeFromBackground(suspended, awayMs)
          return
        }
        // WebKit can return first and try to wake on the previous offline route. UIKit's
        // usable path must get its own dial when that attempt never opened a socket.
        if (wasOffline) wake = 'none'
        resumeFromBackground(suspended || wasOffline, awayMs)
      }).catch(() => undefined)
      stops.push(
        () => void netSub.then((h) => h?.remove()),
        () => void fgSub.then((h) => h?.remove()),
        phone.listen({
          action: onPhoneAction,
          active: (isActive) => {
            appActive = isActive
            frontChanged()
            phone.reportState(isActive)
            // Leaving: flush unsent drafts to storage and schedule notices while the app still runs.
            if (!isActive) {
              markAway(false)
              return void (permissionNow === 'granted' && phone.syncSchedule())
            }
            resumeFromBackground()
            void checkPermission()
            catchUpSoon(600)
            syncScheduleSoon(1000)
          },
        }),
      )
    }
    return () => stops.forEach((s) => s())
  }, [])
}
