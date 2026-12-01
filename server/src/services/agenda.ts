import { createHash } from 'node:crypto'
import type { App } from '../app.ts'
import { isHers, newsTaken, nextRun, WATCH_SEEN, type Task, type TaskNews, type WatchState } from './basics.ts'
import { health } from './health.ts'
import { fireCalendarAlarms } from './calendar-alarms.ts'
import { enforceMandate } from './proactivity.ts'
import { isWakeBrief } from './vigia.ts'
import type { RoutineResume } from '../agents/runtime.ts'
import { shellLook } from '../tools/mac.ts'
import { log } from '../util.ts'

/*
 * The agenda: what Faro does by itself because it is written down (the `tasks` table), and the one beat that
 * starts it. One central, robust mechanism for everything Faro does by itself, not a separate watcher for each
 * thing.
 *
 * A task has one of three reasons to run, and all three live here, in one loop:
 *
 *   - at an hour (once, daily) or every so often (interval): it runs when its moment comes;
 *   - when something changes (watch) — «si llega un correo de esta dirección, actívate»: every few minutes code
 *     takes a look that changes nothing (the command the agent registered when she asked: the mail of one sender,
 *     a page, a folder) and compares what it prints, line by line, with what it printed before. Nothing new: no
 *     model is called. Something new: the task runs, as any other, with those lines.
 *
 * One run of a task at a time, never while its last run is not written down, never a task whose mandate no longer
 * holds; paused, nothing. Every run goes through the same queue and leaves its row in the same ledger
 * (agents/runtime.ts unattended).
 *
 * What a look finds:
 *   - What was there when it was set up is not news. Many new things between two looks wake it once, with all.
 *   - A line is «seen» only once its run is done. If Faro quits or is paused meanwhile, the next look finds it
 *     again and the task runs then; if the run fails (its model is down), it is tried again later each time
 *     (twice the wait, up to six hours) and she is told once, not at every try nor at every new mail meanwhile.
 *     A run cut after it began acting is not done again (agents/runtime.ts routineCut): its news counts as seen. A
 *     run cut between two of its rounds (the step ceiling) goes on where it was, and its news is seen once it ends;
 *     if going on fails, it is tried again as any failed run is (at its retry, or at once with what is new
 *     meanwhile), always going on where it was, never from the start.
 *   - It obeys what the terminal obeys, at every look: the agent has the terminal, she has not switched it off,
 *     no rule of hers forbids it, and this server is the one that drives her Mac.
 *   - It wakes the agent a limited number of times a day; and one that brings something new at every look (a line
 *     that changes by itself: an hour, «hace 5 min») stops waking it and says so on the health board.
 *   - A look that keeps failing is said there too, once, without what the command printed.
 *   - What it brings is content from outside: stored as that, never as her words (shared/her-words.ts), and its
 *     run is treated as one that read some (agents/runtime.ts runTask).
 */

export { WATCH_SEEN }
/** How many it may print when it is set up: room for what it lists to grow. */
export const WATCH_LINES = 400
/** How many times a day one watch may wake the agent. */
export const WATCH_FIRES_A_DAY = 24
/** Something new at this many looks in a row is a look that changes by itself, not news. */
export const WATCH_STREAK = 6
/** After this many failed looks in a row she is told. */
const FAILS_TO_SAY = 3
/** The longest a run that keeps failing waits to be tried again with the same news. */
const RETRY_MAX_MS = 6 * 3_600_000

const keyOf = (line: string) => createHash('sha256').update(line).digest('hex').slice(0, 16)

/** What a look printed, one thing per line as it came, without the empty ones or the same one twice. */
export function linesOf(out: string): string[] {
  return [...new Set(out.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean))]
}

/**
 * The lines the watch had not seen, and what it has seen with them. A watch that has never looked sees everything
 * and finds nothing new. What is printed now goes last, so that it is the last to be forgotten.
 */
export function freshLines(state: WatchState | null, lines: string[]): { fresh: string[]; seen: string[] } {
  const keys = lines.map(keyOf)
  if (!state?.seen) return { fresh: [], seen: keys.slice(-WATCH_SEEN) }
  const known = new Set(state.seen)
  const here = new Set(keys)
  return { fresh: lines.filter((_, i) => !known.has(keys[i]!)), seen: [...state.seen.filter((k) => !here.has(k)), ...keys].slice(-WATCH_SEEN) }
}

/**
 * Why this watch may not look now, or undefined: what the terminal itself obeys (tools/registry.ts toolsFor, the
 * gate's rules), asked again at every look, since she can switch the terminal off after a watch was set.
 */
export function watchRefused(app: App, task: Pick<Task, 'agentId' | 'cap'>): string | undefined {
  if (app.realMac === false) return 'este servidor no maneja la Mac'
  const agent = app.agents.list().find((a) => a.id === task.agentId)
  if (!agent) return 'su agente ya no está'
  if (app.db.setting<string[]>('capabilities.disabled', []).includes('shell')) return 'la terminal está apagada en Ajustes'
  if (!agent.tools.includes('shell') || (task.cap && !task.cap.includes('shell'))) return `${agent.name} no tiene la terminal`
  const verdict = app.policy.evaluate(agent.id, { tool: 'shell_run', category: 'shell', tier: 2, title: 'watch', details: {} }, false, [], [])
  return verdict.effect === 'deny' ? 'una regla tuya no deja usar la terminal' : undefined
}

/** Her local date, as the day a watch counts its wakes in. */
const today = () => new Date().toLocaleDateString('sv')

const looking = new Set<string>()
/**
 * When each watch last began to look in this process, and the due time it had then. A look whose bookkeeping could not be
 * written (a full or read-only disk) leaves that time as it was: the watch stays due, and without this memory its command
 * would run again at every beat (every 20 s) instead of every few minutes. A look that ended is forgotten: it wrote what
 * it found, or left the watch due on purpose (Faro paused, its run under way), and then the next beat may look.
 */
const lastLook = new Map<string, { at: number; due: string | null }>()

/** How a watch looks: the terminal's box (tools/mac.ts). Held here so that tests look with a stand-in. */
export const looker = { look: shellLook }

/** The one beat of everything written down as a task: what is due runs, or looks. */
export function agendaTick(app: App) {
  const board = health(app.db)
  // A watch that is gone, or switched off, is no longer a trouble.
  for (const part of board.ids()) {
    if (!part.startsWith('watch:')) continue
    const task = app.tasks.find(part.slice(6))
    if (!task?.enabled || task.schedule.type !== 'watch') board.forget(part)
  }
  if (app.runtime.isPaused()) return
  // A routine «Pausar Faro» cut after it had acted goes on where it was, never started over as due below.
  try {
    app.runtime.resumeHeld()
  } catch (e: any) {
    log.warn('routines held by the pause:', e?.message ?? e)
  }
  // The alarms Faro's calendar stores (reminderMinutes of its events).
  try {
    fireCalendarAlarms(app)
  } catch (e: any) {
    log.warn('calendar alarms:', e?.message ?? e)
  }
  // An enabled watch with a missing or unparseable next_run_at would never be returned by tasks.due() and stay silent.
  try {
    const ts = new Date().toISOString()
    for (const r of app.db.all<{ id: string; next_run_at: string | null }>("SELECT id, next_run_at FROM tasks WHERE enabled = 1 AND json_extract(schedule, '$.type') = 'watch'")) {
      if (!r.next_run_at || !Number.isFinite(Date.parse(r.next_run_at))) app.db.update('tasks', r.id, { next_run_at: ts, updated_at: ts })
    }
  } catch (e: any) {
    log.warn('watch schedule repair:', e?.message ?? e)
  }
  for (const task of app.tasks.due()) {
    // One run of it at a time; and none while its last run is not written down yet (a full disk): running it again
    // could repeat what it did.
    if (looking.has(task.id) || app.runningSince(task.id) !== undefined || app.runtime.routineBlocked(task.id)) continue
    // A follow-up Faro scheduled on its own runs only while its mandate holds (mode and rules unchanged).
    if (!enforceMandate(app, task)) continue
    // The brief «al despertar» runs when she wakes up (or at its net, from proactiveTick), never on this clock.
    if (isWakeBrief(app, task)) continue
    if (task.schedule.type !== 'watch') {
      // What Faro spent by itself today reached its cap (services/budget.ts): what she asked for runs as always (also
      // when her chat had read outside content and the task is the agent's); what Faro set itself waits — a follow-up
      // of a moment stays due, a recurring one moves to its next time instead of piling up for midnight.
      if (isHers(task) || !app.providers.budget.aloneHeld(task.agentId)) app.runTaskNow(task)
      else if (task.schedule.type !== 'once') {
        const next = nextRun(task.schedule)
        if (next) app.db.update('tasks', task.id, { next_run_at: next.toISOString() })
      }
      continue
    }
    // Looked a moment ago and still due as then: its write failed. It waits its own interval.
    const before = lastLook.get(task.id)
    if (before && before.due === task.nextRunAt && Date.now() - before.at < task.schedule.minutes * 60_000) continue
    lastLook.set(task.id, { at: Date.now(), due: task.nextRunAt })
    looking.add(task.id)
    void lookOnce(app, task)
      .then(() => lastLook.delete(task.id))
      .catch((e) => log.warn(`watch ${task.id}:`, e?.message ?? e))
      .finally(() => looking.delete(task.id))
  }
}

/** One look of one watch: what is new wakes its task. Exported for tests. */
export async function lookOnce(app: App, task: Task): Promise<'refused' | 'failed' | 'nothing' | 'woke' | 'waits' | 'noisy'> {
  if (task.schedule.type !== 'watch') return 'nothing'
  const command = task.schedule.command
  const part = `watch:${task.id}`
  const label = { key: 'health.partWatch', params: { title: task.title } } as const
  const trouble = (error: string) => health(app.db).degraded(part, { label, detail: { key: 'health.watchFails', params: { error } }, fix: { key: 'health.watchFix' } })
  const refused = watchRefused(app, task)
  let r: Awaited<ReturnType<typeof shellLook>>
  if (refused) r = { ok: false, error: refused }
  else {
    try {
      r = await looker.look(app, task.agentId, task.schedule.command)
    } catch (e: any) {
      r = { ok: false, error: String(e?.message ?? e ?? 'falló la mirada') }
    }
  }
  const lines = r.ok ? linesOf(r.out) : []
  // More than it can compare: said as a look that fails, never compared in part (what is new could be in the rest).
  if (r.ok && lines.length > WATCH_SEEN) r = { ok: false, error: `imprime ${lines.length} líneas y una vigilancia compara ${WATCH_SEEN} como mucho: hay que acotar su comando` }
  // Removed, switched off or changed while it looked: nothing of this look is kept.
  const now = app.tasks.find(task.id)
  if (!now?.enabled || now.schedule.type !== 'watch' || now.schedule.command !== task.schedule.command) return 'nothing'
  if (!enforceMandate(app, now)) return 'nothing'
  // Paused or already running while the command executed: do not burn daily fires/streak or push next_run_at away.
  if (app.runtime.isPaused() || app.runningSince(task.id) !== undefined || app.runtime.routineBlocked(task.id)) return 'waits'
  const next = nextRun(now.schedule) ?? new Date(Date.now() + 600_000)
  let state = now.watch ?? {}
  if (!r.ok) {
    const failures = (state.failures ?? 0) + 1
    // Only Faro's own words for why (never what the command printed: that is content from outside).
    const error = r.error.slice(0, 160)
    app.tasks.looked(task.id, { ...state, failures, error }, next)
    if (refused || failures >= FAILS_TO_SAY) trouble(error)
    return refused ? 'refused' : 'failed'
  }
  // A run whose earlier rounds acted and that could not end goes on in its conversation (`goOn`), never from the
  // start; otherwise it is owed, waits and is woken as any failed run. Its conversation gone (she deleted it), it
  // cannot go on, and its news is not done twice (as routineCut): the watch carries on as one that owes nothing.
  if (state.goOn && !app.db.get('SELECT 1 FROM conversations WHERE id = ?', state.goOn.conversationId)) state = newsTaken(state)
  const { fresh, seen } = freshLines(state, lines)
  const day = today()
  const fired = state.day === day ? (state.fired ?? 0) : 0
  // An earlier wake whose run did not end (it failed, or Faro quit before it ran): what that run owes, and how
  // many tries it had. Kept while its retry is still in the air, even through a look that prints nothing for once.
  const owed = new Set(state.pending ?? [])
  const goOn = owed.size ? state.goOn : undefined
  const owing = { pending: state.pending, tries: state.tries, retryAt: state.retryAt, ...(goOn ? { goOn } : {}) }
  const waiting = !!state.retryAt && Date.parse(state.retryAt) > Date.now()
  const held = () => !isHers(task) && app.providers.budget.aloneHeld(task.agentId)
  // Going on where it was, with what this look found that its conversation does not have yet (none: it just goes on).
  const goesOn = (added: string[], record: WatchState) => {
    const tries = state.tries ?? 0
    app.tasks.looked(task.id, { ...record, pending: state.pending, tries, goOn }, next)
    app.runTaskNow(now, { lines: added, retry: tries, ...newsSettled(app, task.id, tries, { command, goOn, added: added.map(keyOf) }) }, goOn)
    return 'woke' as const
  }
  if (!fresh.length) {
    const live = !!state.retryAt && Date.parse(state.retryAt) > Date.now() - RETRY_MAX_MS
    health(app.db).ok(part, label)
    // Going on is owed until it ends, even once its look no longer prints what it was about: at its retry, it goes on.
    if (goOn) {
      if (!waiting && !held()) return goesOn([], { seen, day, fired, streak: 0 })
      app.tasks.looked(task.id, { seen, day, fired, streak: 0, ...owing }, next)
      return 'waits'
    }
    app.tasks.looked(task.id, { seen, day, fired, streak: 0, ...(live ? owing : {}) }, next)
    return 'nothing'
  }
  const keys = fresh.map(keyOf)
  // Only what it already owes: the same news again, which waits its turn to be tried again if its run failed.
  const again = owed.size > 0 && keys.every((k) => owed.has(k))
  if (again && waiting) {
    health(app.db).ok(part, label)
    app.tasks.looked(task.id, { seen: state.seen, day, fired, streak: state.streak, ...owing }, next)
    return 'waits'
  }
  // Something new at every look is not news: it is a look that changes by itself. It stops waking the agent (what
  // it shows now counts as seen) until a look brings nothing new, and she is told. While a run is owed, what comes
  // is not that: the looks are not empty because the news was never taken (its model was down), and every new
  // mail meanwhile is one more for that same run. Only a quiet look (!fresh.length) resets streak to 0 so broken
  // slow watches (>=4h) that change on every look across midnight are still detected as noisy.
  const streak = owed.size ? (state.streak ?? 0) : (state.streak ?? 0) + 1
  if (!owed.size && streak > WATCH_STREAK) {
    trouble('lo que mira cambia solo en cada mirada')
    app.tasks.looked(task.id, { seen, day, fired, streak }, next)
    return 'noisy'
  }
  health(app.db).ok(part, label)
  // Over today's wakes, or over what Faro may spend by itself today: what is new stays unseen, and is news again at
  // a look when it can wake. The same news again is not another wake.
  if ((!again && fired >= WATCH_FIRES_A_DAY) || held()) {
    // Over today's wakes, a run going on still goes on at its retry, without what is new.
    if (goOn && !waiting && !held()) return goesOn([], { seen: state.seen, day, fired, streak: state.streak })
    app.tasks.looked(task.id, { seen: state.seen, day, fired, streak: state.streak, ...owing }, next)
    return 'waits'
  }
  const record = { seen: state.seen, day, fired: again ? fired : fired + 1, streak }
  // What it owed is in its conversation already: only what came since goes in, as news.
  if (goOn) return goesOn(fresh.filter((_, i) => !owed.has(keys[i]!)), record)
  // Tries carry on while a run is owed: she was told once that it could not be done, not at every new mail.
  const tries = owed.size ? (state.tries ?? 0) : 0
  app.tasks.looked(task.id, { ...record, pending: keys, tries }, next)
  // Tried before with this same news: she already heard that it could not be done.
  app.runTaskNow(now, { lines: fresh, retry: tries, ...newsSettled(app, task.id, tries, { command: task.schedule.command, lines }) })
  return 'woke'
}

/**
 * How a run settles the news that woke it, read as it ends: `taken` (done) makes it seen and owed no more, so a run
 * that never happens leaves it to be found again; `failed` keeps it owed, tried again later each time. `lines`:
 * everything its look printed, all seen with it. `goOn`: how that run, which had acted, is tried again; `added`: what
 * a look found since, owed by that run from when it is in its conversation (`heard`), and news again if it never is.
 */
function newsSettled(app: App, taskId: string, tries: number, { command, lines, goOn, added }: { command?: string; lines?: string[]; goOn?: RoutineResume; added?: string[] } = {}): Pick<TaskNews, 'taken' | 'failed' | 'heard'> {
  const after = () => {
    const t = app.tasks.find(taskId)
    return t?.schedule.type === 'watch' && (command === undefined || t.schedule.command === command)
      ? { state: t.watch ?? {}, minutes: t.schedule.minutes, next: t.nextRunAt && Number.isFinite(Date.parse(t.nextRunAt)) ? new Date(t.nextRunAt) : null }
      : undefined
  }
  return {
    taken: () => {
      const a = after()
      if (a) app.tasks.looked(taskId, { ...newsTaken(a.state), ...(lines ? { seen: freshLines(a.state, lines).seen } : {}) }, a.next)
    },
    failed: () => {
      const a = after()
      if (!a) return
      const wait = Math.min(RETRY_MAX_MS, a.minutes * 60_000 * 2 ** (tries + 1))
      app.tasks.looked(taskId, { ...a.state, tries: tries + 1, retryAt: new Date(Date.now() + wait).toISOString(), ...(goOn ? { goOn } : {}) }, a.next)
    },
    ...(added?.length
      ? {
          heard: () => {
            const a = after()
            if (a) app.tasks.looked(taskId, { ...a.state, pending: [...new Set([...(a.state.pending ?? []), ...added])] }, a.next)
          },
        }
      : {}),
  }
}

/**
 * The news a watch's run still owes when a restart cut it mid-way (agents/runtime.ts recover): the run goes on, and
 * its news is settled as that run's would have been, once it ends; failing, it goes on again with `goOn` at its
 * retry. Nothing owed: undefined.
 */
export function owedNews(app: App, task: Task, goOn: RoutineResume): TaskNews | undefined {
  if (task.schedule.type !== 'watch' || !task.watch?.pending?.length) return undefined
  const tries = task.watch.tries ?? 0
  return { lines: [], retry: tries, ...newsSettled(app, task.id, tries, { command: task.schedule.command, goOn }) }
}
