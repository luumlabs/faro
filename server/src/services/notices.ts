import type { App } from '../app.ts'
import type { Principal } from '../api/auth.ts'
import type { Approval } from '../gate/approvals.ts'
import { bus, type FaroEvent } from '../bus.ts'
import { lockScreenText, nextRun, type Notification, type Task } from './basics.ts'
import { calendarAlarms } from './calendar-alarms.ts'
import { signInEpoch } from './mcp.ts'
import { handoffThread } from './handoff.ts'
import { pushService, noticeLevel, approvalLevel } from './push.ts'
import { Briefs, localDate } from './today.ts'
import { log, now } from '../util.ts'
import { say } from '../i18n/index.ts'
import { detectSecret } from '../memory/memory.ts'
import { sensitiveCategory } from '../memory/sensitive.ts'
import { herCodeIn } from '../tools/her-codes.ts'
import { visibleTaskTitle } from '../memory/branch-evidence.ts'
import { bankCarried } from './bank-context.ts'

/** Where in Ajustes a notice sends her, as the app names it. */
const TXT = {
  get 'avisos.conector.ruta'() {
    return say('notices.conectorRuta')
  },
}

/*
 * The notices that are not an agent's notify_user, and what the apps need to show every notice the same way on
 * the Mac and the iPhone:
 *   - the answer to what she asked for, when it is ready and she is not there to see it (or it took long);
 *   - a connection that needs them to sign in again;
 *   - what the iPhone schedules as local notifications for times known in advance (the morning brief, a
 *     reminder), so they arrive with the app closed, since Faro has no push relay;
 *   - which device allows notices (each app reports its own permission), and the test notice.
 */

/** A run longer than this, started by the person's own message, ends with a notice wherever she is: she may have looked away. */
export const LONG_RUN_MS = 30_000
/** Her request stops waiting for its answer after this long (a handoff she never came back to). */
const WAIT_MAX_MS = 6 * 3_600_000
/** A connection just added is being set up on screen: the sign-in page is already open. */
const CONNECTOR_NEW_MS = 10 * 60_000

/** Watches the bus for answers the person waited for and connections to sign in to. Returns the unsubscribe. */
export function watchNotices(app: App): () => void {
  const waiting = new Map<string, number>()
  return bus.subscribe((e: FaroEvent) => {
    try {
      if (e.type === 'message.created') {
        const m = e.message as { role?: string; source?: string; conversationId?: string; createdAt?: string } | undefined
        // Words of hers that moved to their topic (memory/branches.ts rehome) were not written now.
        if (e.moved || m?.role !== 'user' || (m.source !== 'mac' && m.source !== 'iphone') || !m.conversationId) return
        if (waiting.size > 200) waiting.clear()
        waiting.set(m.conversationId, Date.parse(m.createdAt ?? '') || Date.now())
        // She is in that chat, writing: the answer that waited there waits no more (it leaves every device).
        const read = app.db.all<{ id: string }>('SELECT id FROM notifications WHERE thread = ? AND read = 0', answerThread(m.conversationId)).map((r) => r.id)
        if (read.length) app.notifications.markRead(read)
      } else if (e.type === 'run.finished') {
        const conversationId = String(e.conversationId ?? '')
        const since = waiting.get(conversationId)
        if (!since) return
        // The work is not over: it goes on with her yes or with the window she was handed (each has its own notice),
        // and its answer comes with the turn that ends it.
        if (Date.now() - since < WAIT_MAX_MS && waitsOnHer(app, conversationId)) return
        waiting.delete(conversationId)
        if (e.error || e.stopped || Date.now() - since > WAIT_MAX_MS) return
        // A quick answer with her at one of her devices is seen on screen.
        if (Date.now() - since < LONG_RUN_MS && pushService(app).present()) return
        answerReady(app, conversationId, String(e.agentId ?? ''), since, String(e.runId ?? ''))
      } else if (e.type === ('mcp.auth' as FaroEvent['type'])) {
        connectorNeedsSignIn(app, String(e.serverId ?? ''))
      }
    } catch (err: any) {
      log.warn('notice watcher:', err?.message ?? err)
    }
  })
}

/** A step of this conversation waits for her permission, or she holds a window it handed her: the work goes on when she is done. */
function waitsOnHer(app: App, conversationId: string): boolean {
  return app.approvals.list('pending').some((a) => a.conversationId === conversationId) || !!app.db.get('SELECT 1 FROM notifications WHERE thread = ? AND read = 0', handoffThread(conversationId))
}

/**
 * The first sentence of an answer, as plain words: what its notice says. When it opens with a word or two («Listo.»)
 * the sentence after goes with it.
 */
export function firstSentence(text: string, max = 120): string {
  const plain = text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/^\s*(?:#+|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|[`*]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  let end = 0
  for (const stop of plain.matchAll(/[.!?…]+(?=\s|$)/g)) {
    end = stop.index + stop[0].length
    if (end >= 40) break
  }
  const one = end > 0 ? plain.slice(0, end) : plain
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one
}

/**
 * Whether a sentence may be a notice's words (a lock screen shows them): not one that says a secret (a password, a
 * key, a card), a code sent to her (tools/her-codes.ts), or something of a delicate topic of hers (memory/sensitive.ts).
 */
const fitForNotice = (sentence: string) => !detectSecret(sentence) && !herCodeIn(sentence) && !sensitiveCategory(sentence)

/**
 * A follow-up Faro promised («a las 20:16 lo subo») is done: she was not waiting at the screen, so she
 * hears it wherever she is, with what it answered there. One notice: none if the agent rang for it itself, and not
 * yet while the work waits on her (its card or its window has its own).
 */
export function followUpDone(app: App, conversationId: string, agentId: string, since: number, taskId: string) {
  if (waitsOnHer(app, conversationId)) return
  const task = app.tasks.find(taskId)
  if (!task || task.agentId !== agentId || task.conversationId !== conversationId || task.incognito) return
  answerReady(app, conversationId, agentId, since, `task:${taskId}:${since}`, task)
}

/** The notices that say a chat has an answer waiting carry this thread: the newest stands for the ones before it. */
export const answerThread = (conversationId: string) => `answer:${conversationId}`

/**
 * How many answers wait in a chat behind its one notice: every «terminó» of that chat since the last one she opened
 * (one she opened, or that her next message there resolved, is read and was replaced by nothing).
 */
export function answersWaiting(db: App['db'], conversationId: string): number {
  const thread = answerThread(conversationId)
  const opened = db.get<{ at: string | null }>("SELECT MAX(created_at) AS at FROM notifications WHERE kind = 'reply' AND thread = ? AND read = 1 AND replaced_by IS NULL", thread)?.at ?? ''
  return Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'reply' AND thread = ? AND created_at > ?", thread, opened)?.n ?? 0)
}

function answerReady(app: App, conversationId: string, agentId: string, since: number, runId: string, task?: Task) {
  // The agent already said something itself (notify_user, a question): one notice is enough. A handoff's own
  // notice was about the window, not the answer.
  if (app.db.get('SELECT 1 FROM notifications WHERE conversation_id = ? AND created_at >= ? AND alert = 1 AND (thread IS NULL OR thread != ?)', conversationId, new Date(since).toISOString(), handoffThread(conversationId))) return
  const agent = app.agents.list().find((a) => a.id === agentId)
  if (!agent) return
  // What it answered, in its first sentence; nothing of an incognito chat is kept, a notice's words included. A
  // sentence that is not fit for a notice (looked at whole, before it is cut to size) leaves the fixed words instead.
  const conversation = app.conversations.get(conversationId)
  let title = say('notices.nameTermino', { name: agent.name })
  let privateTask = false
  if (task) {
    privateTask = !!(conversation.incognito || bankCarried(app.db, conversationId) || conversation.tainted || task.bank || task.tainted ||
      !visibleTaskTitle(app, task.title, task.createdAt) || !fitForNotice(task.title))
    title = privateTask ? say('notices.tareaTerminada') : say('notices.terminoTarea', { title: task.title })
  }
  const answer = conversation.incognito || privateTask ? undefined : [...app.conversations.messages(conversationId, { limit: 40 })].reverse().find((m) => m.role === 'assistant' && m.source === 'agent' && m.content.trim() && Date.parse(m.createdAt) >= since)
  const said = answer && fitForNotice(firstSentence(answer.content, 2000)) ? firstSentence(answer.content) : ''
  // Identity of the fact (this run of this conversation), not a time window: the same run never notifies twice, and
  // two different runs of the same chat are two answers (docs/proactividad-v3.md §4).
  const key = `answer:${conversationId}:${runId || since}`
  if (app.notifications.sent(key)) return
  const thread = answerThread(conversationId)
  const n = app.notifications.send({
    agentId,
    conversationId,
    kind: 'reply',
    urgency: 'normal',
    title,
    body: said || say('notices.tuRespuestaEstaLista'),
    // An answer made after reading a page or an e-mail may carry its words: the lock screen shows less of it.
    tainted: conversation.tainted,
    thread,
    idempotencyKey: key,
  })
  // One answer waiting per chat: the ones before it that she has not opened leave every device, and this one stands
  // for them (opening it shows them all). A morning of Faro working in her chat was twenty «Faro terminó» in a row.
  const before = app.db.all<{ id: string }>("SELECT id FROM notifications WHERE kind = 'reply' AND thread = ? AND read = 0 AND replaced_by IS NULL AND id != ?", thread, n.id).map((r) => r.id)
  if (before.length) app.notifications.replace(before, n.id)
}

function connectorNeedsSignIn(app: App, serverId: string) {
  const server = app.mcp.servers().find((s) => s.id === serverId)
  if (!server || !server.enabled) return
  // A connection just added is being set up on screen: the sign-in page is open, no notice needed yet.
  if (Date.now() - Date.parse(server.createdAt) < CONNECTOR_NEW_MS) return
  // Identity of the fact (this connection and its sign-in), not a 24 h window: it asks once per episode instead of
  // forgetting it every day (docs/proactividad-v3.md §4). Signing in again starts a new episode (a new sign-in
  // that later runs out), which is told again; the same episode seen on every retry is told once.
  const epoch = signInEpoch(app.db, serverId)
  app.notifications.send({
    agentId: null,
    kind: 'connector',
    urgency: 'normal',
    title: say('notices.nameNecesitaQueIniciesSesion', { name: server.name }),
    body: TXT['avisos.conector.ruta'],
    idempotencyKey: `connector:${serverId}:${server.createdAt}${epoch ? `:${epoch}` : ''}`,
  })
}

/** What a device that comes back catches up on, and the number on its icon. */
export function noticeSummary(app: App): { unseen: Notification[]; approvals: Approval[]; badge: number } {
  const unseen = app.notifications.unseen()
  const approvals = app.approvals.list('pending')
  return { unseen: unseen.map((n) => ({ ...n, level: noticeLevel(app, n) })), approvals: approvals.map((a) => ({ ...a, level: approvalLevel(app, a) })), badge: approvals.length + unseen.length }
}

// ── What the iPhone schedules for itself ─────────────────────────────────────────────────────────────────

export type NoticeTarget = { kind: 'today' } | { kind: 'conversation'; agentId: string; conversationId: string | null }

export interface Upcoming {
  /** Changes whenever what or when changes, so the phone replaces it. */
  key: string
  kind: 'brief' | 'reminder'
  at: string
  title: string
  body: string
  target: NoticeTarget
}

/** What every routine an agent schedules is told (tools/core.ts task_schedule appends it to its instructions). */
export const MATERIAL_CHANGE =
  '(Al ejecutarla: si es un recordatorio o un aviso que tu persona pidió, avísale con notify_user, nivel ahora. Si es una revisión, escríbele solo si algo cambió de verdad desde la última vez; si no, no envíes nada.)'

/** Explicit intent, independent of the language or a condition in the task's instructions. */
export function willNotify(task: Pick<Task, 'reminder'>): boolean {
  return task.reminder === true
}

/** The key of a reminder's stand-in on the iPhone: its task and the minute after its run. */
const standInKey = (taskId: string, run: Date) => `task:${taskId}:${new Date(run.getTime() + 60_000).toISOString()}`

/**
 * The stand-in the iPhone keeps scheduled for the run of this routine that is due now, when it has one: the real
 * notice the run sends takes its place (services/push.ts), so one reminder rings once.
 */
export function reminderStandIn(app: Pick<App, 'db' | 'tasks'>, taskId: string): string | undefined {
  try {
    const task = app.tasks.get(taskId)
    if (task.createdBy === 'suggested' || !task.nextRunAt || task.id === app.db.setting<string | null>('morningBrief.taskId', null) || !willNotify(task)) return undefined
    if (task.schedule.type === 'interval' || task.schedule.type === 'watch') return undefined
    return standInKey(task.id, new Date(task.nextRunAt))
  } catch {
    return undefined
  }
}

/** The next occurrences of a task from `from` until `until` (interval tasks are left to the live path). */
function occurrences(task: Task, from: Date, until: Date): Date[] {
  if (task.schedule.type === 'interval' || task.schedule.type === 'watch') return []
  if (task.schedule.type === 'once') {
    const at = task.nextRunAt ? new Date(task.nextRunAt) : null
    return at && at > from && at <= until ? [at] : []
  }
  const out: Date[] = []
  let cursor = new Date(from.getTime() - 60_000)
  while (out.length < 8) {
    const next = nextRun(task.schedule, cursor)
    if (!next || next > until) break
    if (next > from) out.push(next)
    cursor = next
  }
  return out
}

/**
 * Local notifications the iPhone keeps scheduled for the next days: they fire even with Faro closed. The
 * morning brief a couple of minutes after its run starts ("Tu día está listo"), and reminders a minute after
 * theirs. Nothing from an untrusted run reaches the lock screen beyond "Un recordatorio de Faro".
 */
export function upcomingNotices(app: App, from = new Date(), days = 7, limit = 40): Upcoming[] {
  const until = new Date(from.getTime() + days * 86_400_000)
  const briefTaskId = app.db.setting<string | null>('morningBrief.taskId', null)
  const agents = new Map(app.agents.list().map((a) => [a.id, a.name]))
  const out: Upcoming[] = []
  const today = localDate(from)
  const briefDone = !!new Briefs(app.db).today() || !!app.db.get("SELECT 1 FROM notifications WHERE kind IN ('brief', 'digest') AND created_at >= ?", new Date(new Date(from).setHours(0, 0, 0, 0)).toISOString())
  for (const task of app.tasks.list()) {
    if (!task.enabled || task.createdBy === 'suggested') continue
    const brief = task.id === briefTaskId
    if (!brief && !willNotify(task)) continue
    for (const run of occurrences(task, from, until)) {
      if (brief && briefDone && localDate(run) === today) continue
      const at = new Date(run.getTime() + (brief ? 2 : 1) * 60_000)
      const iso = at.toISOString()
      out.push(
        brief
          ? { key: `brief:${iso}`, kind: 'brief', at: iso, title: say('notices.briefReady'), body: say('notices.briefOpen'), target: { kind: 'today' } }
          : {
              key: standInKey(task.id, run),
              kind: 'reminder',
              at: iso,
              title: task.tainted || task.incognito ? say('notices.reminderTitle') : lockScreenText(task.title, 60),
              body: say('notices.reminderBody', { name: agents.get(task.agentId) ?? 'Faro' }),
              target: { kind: 'conversation', agentId: task.agentId, conversationId: task.conversationId },
            },
      )
    }
  }
  // The alarms of events in Faro's calendar, a minute after their time like the reminders (the Mac's real one goes first).
  try {
    for (const a of calendarAlarms(app, from.getTime(), until.getTime())) {
      const iso = new Date(a.at + 60_000).toISOString()
      out.push({ key: a.key, kind: 'reminder', at: iso, title: a.tainted ? say('notices.reminderTitle') : a.title, body: a.body, target: { kind: 'today' } })
    }
  } catch (e: any) {
    log.warn('calendar alarms not listed:', e?.message ?? e)
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : 1)).slice(0, limit)
}

// ── Which devices allow notices ──────────────────────────────────────────────────────────────────────────

export type NoticePermission = 'granted' | 'denied' | 'prompt' | 'unsupported' | 'unknown'
const PERMISSIONS: readonly NoticePermission[] = ['granted', 'denied', 'prompt', 'unsupported', 'unknown']

interface DeviceNotices {
  name: string
  platform: 'mac' | 'iphone'
  permission: NoticePermission
  at: string
}

/** Each app reports whether its system lets Faro notify: the iPhone rings for what a Mac that may not notify would have shown (push.ts atMac). */
export function reportNoticePermission(app: App, who: Principal, permission: unknown): DeviceNotices | undefined {
  if (!PERMISSIONS.includes(permission as NoticePermission)) return undefined
  const all = app.db.setting<Record<string, DeviceNotices>>('notifications.devices', {})
  const key = who.kind === 'desktop' ? 'mac' : who.deviceId
  const entry: DeviceNotices = { name: who.kind === 'desktop' ? 'Mac' : who.name, platform: who.kind === 'desktop' ? 'mac' : 'iphone', permission: permission as NoticePermission, at: now() }
  app.db.setSetting('notifications.devices', { ...all, [key]: entry })
  return entry
}
