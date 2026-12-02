import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { lstat, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { App } from '../app.ts'
import { language, say } from '../i18n/index.ts'
import { log, now, parseJson, sleep } from '../util.ts'
import { withdrawAsk } from './attention.ts'
import { health } from './health.ts'

/*
 * Finanzas left Faro on 1 Dec 2026, with her word to delete what it kept of her money: her bank connections, accounts
 * and movements, the review that asked her to sort them, and the Actual Budget server Faro installed and ran on her
 * Mac. Her money reaches Faro now only through her finance connectors (YNAB, PocketSmith…: services/mcp-money.ts).
 *
 * In two parts, each step once (the flag, below, says which are finished):
 *
 * Nothing of hers is lost or changed on the way: no conversation, no question of hers, no summary, no work of hers is
 * deleted, cancelled or rewritten. Only what is provably Finanzas' goes or becomes a note; the conversations where Faro
 * talked about her money stay, and her notice says so.
 *
 * At start, awaited (financeFarewell), before the queues and the delegated work recover (App.recoverCut): only what is
 * quick.
 *   1. What there is is read and written down first: the banks she connected, how and where Faro's Actual ran (its
 *      engine, its ports), whether Finanzas used an Actual server of hers, the review's chat.
 *   2. secrets: the bank and Actual secrets leave the secret store (a few seconds at most).
 *   3. database: the review's own work that would run once the queues recover (its passes, their continuations, the
 *      steps it asked for, its consultations and what it handed on) and the cards of the finance tools; the finance
 *      group leaves every list of tools some work was allowed, which is all that changes of any other work; the settings
 *      of Finanzas, its switch, its group of tools, its rules, its part of the health board.
 *
 * Once Faro is up (financeFarewellLater, app.ts):
 *   4. sandbox: Faro's sandboxed Actual server stops: only a process `ps` shows running Faro's own Node with exactly
 *      Faro's Actual file.
 *   5. container: Faro's Actual container goes, through the engine Faro installed it into (any of Colima's profiles),
 *      and only the one that keeps this install's data (a second Faro, «Faro Dev», never removes the first one's). Its
 *      image goes if it can.
 *   6. folders: <data>/actual-server and <data>/actual, only those, inside the data folder.
 *   7. review: its questions still open, asked from its chat, are withdrawn (and their notices read); answered ones stay.
 *   8. messages: in every conversation, what the finance tools answered (her accounts and movements as JSON) becomes a
 *      short note, what the agent passed them goes (in the provider's own copy of the reply too), and what the review
 *      asked for becomes a note; a batch of messages at a time. The rows stay, so each step still answers its call;
 *      every other row, and every summary, is as it was.
 *   9. notice: if she had connected a bank, Faro ran Actual for her or Finanzas used an Actual of hers, one calm notice
 *      says what went, what stays (her server; the conversations, hers to delete), and that the permission she gave at a
 *      bank's provider (here or inside Faro's Actual Budget) stays there: Faro never could withdraw it. Then the flag
 *      forgets which banks they were.
 * After each change to the database the copies of faro.db are owed a refresh (written down before the change, cleared
 * once the refresh is asked for), so a stop in between still replaces them at the next start.
 *
 * A step that cannot be done now (the container's engine is closed, the secret store does not answer) stays owed and
 * is tried again at the next start; the finished ones are not done again. An Actual of her own, on a server of hers or
 * typed by hand, is never contacted: only the address and password Faro kept for it go. It reads nothing of the deleted
 * modules nor of their tables (db.ts drops them): only settings, thread names, sources, caps and the names of the tools.
 */

/** The flag (an `upgrade.` mark: «Borrar todo» keeps it). Absent: never run. With `done`: nothing left. */
export const FAREWELL = 'upgrade.financeFarewell'

/** Each part, done once: the first two at start, the rest once Faro is up. */
export const STEPS = ['secrets', 'database', 'sandbox', 'container', 'folders', 'review', 'messages', 'notice'] as const
export type Step = (typeof STEPS)[number]

/**
 * What it knows between starts. Never a secret, never an amount, never her words, never an address of hers. What only
 * the notice needs (which banks, which Actual) goes once the notice went.
 */
export interface FarewellState {
  /** When everything was done. */
  done?: string
  /** The bank providers she had connected (their ids), read before their settings went. */
  providers?: string[]
  /** Faro's Actual was installed. */
  actual?: boolean
  /** Finanzas used an Actual server of hers (now, or before Faro's own): Faro no longer connects to it. */
  ownServer?: boolean
  /** <data>/actual, the copy of the budget Finanzas read, was there when the farewell began. */
  copy?: boolean
  /** Some conversation holds what Finanzas did (its tools, the review): they stay, and the notice says so. */
  talked?: boolean
  /** The engine that runs Faro's Actual container, while removing it is owed. */
  engine?: Engine | null
  /** The ports of this Mac Faro's Actual answered on: where it ran, kept for good. */
  ports?: number[]
  /** The review's own chat, read before its setting went. */
  review?: string | null
  /** The steps done. */
  finished?: Step[]
  /** The copies of faro.db still hold what went: a refresh is owed. */
  refresh?: boolean
  /** The notice went (once). */
  told?: boolean
}

export interface Engine {
  kind: 'docker' | 'apple'
  /** Absolute path of its CLI. */
  bin: string
  /** What she knows it as (OrbStack, Docker Desktop, Colima, Docker…). */
  name: string
}

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

/** Runs a program without a shell. Never throws: 127 missing program, 124 timed out. */
export type Exec = (file: string, args: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<ExecResult>

export interface FarewellDeps {
  exec?: Exec
  /** process.kill (tests pass a fake). */
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void
  home?: string
  /** How long a part may wait in all on the secret store, the processes and the engine. */
  budgetMs?: number
}

export type FarewellApp = Pick<App, 'db' | 'secrets' | 'options' | 'approvals' | 'runtime' | 'conversations' | 'notifications' | 'activity' | 'policy' | 'backups' | 'agentTasks'>

export interface FarewellResult {
  /** Nothing is owed any more. */
  done: boolean
  /** The steps still owed. */
  owed: string[]
  /** The notice went now. */
  told: boolean
}

// ── What Finanzas kept (copied from the modules that are gone: services/banking.ts, services/actual-install.ts) ──

const PROVIDER_NAMES: Record<string, string> = { simplefin: 'SimpleFIN', enablebanking: 'Enable Banking', gocardless: 'GoCardless', pluggy: 'Pluggy', akahu: 'Akahu' }

/** Everything Finanzas kept in the secret store: the key that sealed her bank data, each bank's credentials, Actual's passwords. */
export const FINANCE_SECRETS = [
  'banking:encryption-key',
  ...Object.keys(PROVIDER_NAMES).map((p) => `banking:connection:${p}`),
  'actual:local',
  'actual:local:next',
  'actual:password',
  'actual:password:previous',
  'actual:encryption',
]

/** Faro's own folders for Actual in its data folder: the server (code, data, logs, pid) and the local copy of the budget. */
export const FINANCE_FOLDERS = ['actual-server', 'actual']

const CONTAINER_NAME = 'faro-actual'
const CONTAINER_LABEL_KEY = 'app.faro.managed'
/** The official image Faro pulled, by the digest it was pinned to. */
const IMAGE = 'docker.io/actualbudget/actual-server@sha256:06cf186569cf58d93e12659ff1a517b65b5b0ebee7050a3991d4bd8a1d398da6'
/** Any image of Actual's own repository (an earlier pinned one a container still ran). */
const ACTUAL_IMAGE = /^(?:docker\.io\/)?actualbudget\/actual-server[@:]/

/** What the finance tools answered becomes this (what the model reads stays in Spanish). */
export const FINANCE_ANSWER_GONE = '(Finanzas ya no está en Faro: lo que devolvió esta herramienta se borró.)'
/** What a review pass asked for, in a chat that keeps other things too, becomes this. */
export const FINANCE_REVIEW_GONE = '(Aquí empezaba una pasada de la revisión de Finanzas, que ya no está en Faro.)'

const FINANCE_TOOL = "(substr(tool_name, 1, 8) = 'finance_' OR substr(tool_name, 1, 7) = 'actual_')"
/** A reply that called a finance tool: in its calls, or in the provider's own copy of it (meta). */
const FINANCE_CALL = `(instr(tool_calls, '"name":"finance_') > 0 OR instr(tool_calls, '"name":"actual_') > 0 OR instr(meta, '"name":"finance_') > 0 OR instr(meta, '"name":"actual_') > 0)`
/** The review's questions and notices, by their thread (a range, so the thread's index answers it). */
const FINANCE_THREAD = "(thread >= 'finance-review-' AND thread < 'finance-review.')"
const FINANCE_SETTING = "(substr(key, 1, 8) = 'banking.' OR substr(key, 1, 8) = 'finance.' OR substr(key, 1, 7) = 'actual.')"
/**
 * A JSON column (or a list in it) that names the finance group: the tools some work was allowed. These tests are 0 or
 * 1, never NULL (a NULL would read as «not finance» under NOT as well). Naming it proves nothing on its own: while
 * Finanzas was on, the main agent's groups included it, and every list copied from them (a consultation's, the turn
 * that carries its result, a step asked in that turn) names it too.
 */
const namesFinance = (column: string, path?: string) => `(IFNULL(json_valid(${column}), 0) AND EXISTS (SELECT 1 FROM json_each(${column}${path ? `, '${path}'` : ''}) WHERE value = 'finance'))`
/**
 * The review's own tools, the way they mark what it did: its passes ran with exactly these groups (finance, web,
 * notify), and what they started inherits them or fewer (a continuation, a consultation, its result, a step, work
 * handed on). Her work, even started by Faro on its own (a follow-up she scheduled, its consultations, their results,
 * its steps: `alone`), carries the main agent's whole list of groups. So a list that names finance and nothing outside
 * the review's three is the review's. 0 or 1, never NULL.
 */
const REVIEW_GROUPS = "('finance', 'web', 'notify')"
const reviewTools = (column: string, path?: string) =>
  `(${namesFinance(column, path)} AND NOT EXISTS (SELECT 1 FROM json_each(${column}${path ? `, '${path}'` : ''}) WHERE value NOT IN ${REVIEW_GROUPS}))`
/**
 * What waits in a queue that is provably the review's (one `?`: its chat): its passes, their own turns (`alone`
 * 'finance'), and what waits in its chat with the review's tools (a continuation past the step ceiling, a result its
 * consultation sent back). A message of hers there has no tools of its own; work of hers has all of hers.
 */
const REVIEW_QUEUED = `((IFNULL(json_valid(input), 0) AND json_extract(input, '$.source') IS 'finance-review') OR (IFNULL(json_valid(opts), 0) AND json_extract(opts, '$.alone') IS 'finance') OR (conversation_id = ? AND ${reviewTools('opts', '$.cap')}))`
/** A step kept on its card (agents/queue-store.ts) that the review asked for, in its chat (one `?`: its chat). */
const REVIEW_STEP = `(conversation_id = ? AND ${reviewTools('step', '$.cap')})`
/** A card for a finance tool: it can never run now (the tool is gone). */
const FINANCE_CARD = "(category = 'finance' OR substr(tool, 1, 8) = 'finance_' OR substr(tool, 1, 7) = 'actual_')"
const OPEN_REQUESTS = "('pending_permission', 'pending_connection', 'queued', 'running')"
const OPEN_TASKS = "('submitted', 'working', 'input-required')"
const financeName = (name: unknown) => typeof name === 'string' && (name.startsWith('finance_') || name.startsWith('actual_'))
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
/** Messages are rewritten this many at a time (by their seq, the table's own key), with a pause between batches. */
const BATCH = 2_000

const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
/** Enough for the whole process table of a busy Mac (`ps -axo`), where Faro's Actual may be any line. */
const MAX_OUTPUT = 8 * 1024 * 1024

// ── Running programs ──

/** The minimum a CLI needs, without Faro's own environment (tokens, API keys). */
function cleanEnv(path = SYSTEM_PATH): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: path }
  for (const k of ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', '__CF_USER_TEXT_ENCODING']) if (process.env[k]) env[k] = process.env[k]
  env.HOME ??= homedir()
  return env
}

function killGroup(child: ChildProcess) {
  try {
    if (child.pid) process.kill(-child.pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}

const defaultExec: Exec = (file, args, opts) =>
  new Promise((done) => {
    let stdout = ''
    let stderr = ''
    let finished = false
    let child: ChildProcess
    try {
      // Its own process group, so a timeout also stops what it started.
      child = spawn(file, args, { env: opts.env ?? cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    } catch (e: any) {
      return done({ code: 127, stdout: '', stderr: String(e?.message ?? e) })
    }
    const finish = (code: number) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      done({ code, stdout, stderr })
    }
    const timer = setTimeout(() => {
      killGroup(child)
      finish(124)
    }, Math.max(1, opts.timeoutMs))
    child.stdout?.setEncoding('utf8').on('data', (d: string) => (stdout = (stdout + d).slice(-MAX_OUTPUT)))
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (stderr = (stderr + d).slice(-MAX_OUTPUT)))
    child.on('error', (e: any) => finish(e?.code === 'ENOENT' ? 127 : 1))
    child.on('close', (code) => finish(code ?? 1))
  })

const TIMED_OUT: ExecResult = { code: 124, stdout: '', stderr: 'no time left' }

/** A deadline shared by every wait of a part: what does not fit in it stays owed. */
class Budget {
  private end: number
  constructor(ms: number) {
    this.end = Date.now() + ms
  }
  /** How long a step may still take, at most `ms`; 0 when the budget is spent. */
  left(ms: number): number {
    const rest = this.end - Date.now()
    return rest < 250 ? 0 : Math.min(ms, rest)
  }
}

/** `work`, or `fallback` once `ms` passed (the work goes on by itself; nothing waits for it). */
async function within<T>(ms: number, work: Promise<T>, fallback: T): Promise<T> {
  if (ms <= 0) return fallback
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<T>((done) => (timer = setTimeout(() => done(fallback), ms)))
  try {
    return await Promise.race([work.catch(() => fallback), late])
  } finally {
    clearTimeout(timer)
  }
}

// ── The flag ──

const has = (state: FarewellState, step: Step) => !!state.finished?.includes(step)
const save = (app: FarewellApp, state: FarewellState) => app.db.setSetting(FAREWELL, state)
function finish(app: FarewellApp, state: FarewellState, step: Step) {
  state.finished = [...new Set([...(state.finished ?? []), step])]
  save(app, state)
}
const owedOf = (state: FarewellState) => STEPS.filter((s) => !has(state, s))

/**
 * A change to the database is coming: the copies are owed a refresh from now on (on disk before the change). Faro's
 * rule for a deliberate deletion (services/backups.ts): the copies of faro.db are replaced by a fresh one, so no copy
 * keeps her finance data once it is gone from Faro.
 */
function changing(app: FarewellApp, state: FarewellState) {
  state.refresh = true
  save(app, state)
}

/**
 * The refresh owed is asked for (backups.ts keeps it owed on its own from here), then it is no longer this flag's.
 * `changed: false`: the change it was owed for changed nothing after all.
 */
function refreshed(app: FarewellApp, state: FarewellState, changed = true) {
  if (!state.refresh) return
  if (changed) {
    app.db.shrinkWal()
    app.backups.refreshSoon()
  }
  state.refresh = false
  save(app, state)
}

// ── 1. What there is ──

function knownProviders(value: unknown): string[] {
  const connections = (value as { connections?: unknown } | null)?.connections
  if (!Array.isArray(connections)) return []
  return connections.map((c) => (c as { provider?: unknown } | null)?.provider).filter((p): p is string => typeof p === 'string' && Object.hasOwn(PROVIDER_NAMES, p))
}

function engineOf(record: unknown): Engine | null {
  const r = record as { runtime?: unknown; engine?: { kind?: unknown; bin?: unknown; name?: unknown } | null } | null
  if (!r || (r.runtime !== 'docker' && r.runtime !== 'apple')) return null
  const e = r.engine
  if (!e || (e.kind !== 'docker' && e.kind !== 'apple') || typeof e.bin !== 'string' || !isAbsolute(e.bin)) return null
  return { kind: e.kind, bin: e.bin, name: typeof e.name === 'string' && e.name.trim() ? e.name.trim().slice(0, 60) : 'Docker' }
}

const validPort = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 65535

/** The port of an address on this Mac (Faro's own Actual, or one written as localhost); none for another host. */
function loopbackPort(url: unknown): number | undefined {
  try {
    const u = new URL(String(url))
    if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(u.hostname)) return undefined
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80))
    return validPort(port) ? port : undefined
  } catch {
    return undefined
  }
}

const hasPath = (path: string) => {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * Whether anything of Finanzas is left here at all (a new install has nothing: the flag is set and nothing runs). Only
 * what is quick to ask: settings, folders, the review's threads (by their index), the switch, the agents, the cards,
 * the rules and the health board. (Every install that ran an earlier Faro has an `actual.` setting.)
 */
function anythingLeft(app: FarewellApp): boolean {
  const db = app.db
  if (db.get(`SELECT 1 FROM settings WHERE ${FINANCE_SETTING} LIMIT 1`)) return true
  if (FINANCE_FOLDERS.some((name) => hasPath(join(app.options.dataDir, name)))) return true
  if (db.get(`SELECT 1 FROM asks WHERE ${FINANCE_THREAD} LIMIT 1`) || db.get(`SELECT 1 FROM notifications WHERE ${FINANCE_THREAD} LIMIT 1`)) return true
  const disabled = db.setting<unknown>('capabilities.disabled', [])
  if (Array.isArray(disabled) && disabled.includes('finance')) return true
  if (db.get(`SELECT 1 FROM agents WHERE instr(tools, '"finance"') > 0 LIMIT 1`)) return true
  if (db.get(`SELECT 1 FROM tasks WHERE instr(cap, '"finance"') > 0 LIMIT 1`)) return true
  if (db.get("SELECT 1 FROM approvals WHERE category = 'finance' LIMIT 1") || db.get("SELECT 1 FROM rules WHERE category = 'finance' LIMIT 1")) return true
  return health(db).state('banking') !== undefined
}

/** What there is now, with what an earlier start wrote down (whose settings may be gone by now). */
function gather(app: FarewellApp, saved: FarewellState | null): FarewellState {
  const db = app.db
  const record = db.setting<{ installed?: unknown; port?: unknown } | null>('actual.install', null)
  const serverOf = (key: 'finance.actual' | 'actual.previous') => db.setting<{ serverURL?: unknown } | null>(key, null)?.serverURL
  const ports = [...new Set([...(saved?.ports ?? []), record?.port, loopbackPort(serverOf('finance.actual')), loopbackPort(serverOf('actual.previous'))].filter(validPort))].sort((a, b) => a - b)
  // Faro's own Actual answered on its port of this Mac; any other address Finanzas used (or would go back to) was hers.
  const faroPort = record?.installed === true && validPort(record.port) ? record.port : undefined
  const hers = (url: unknown) => typeof url === 'string' && !!url.trim() && !(faroPort !== undefined && loopbackPort(url) === faroPort)
  const providers = [...new Set([...(saved?.providers ?? []), ...knownProviders(db.setting<unknown>('banking.config', null))])]
  const review = db.setting<string>('banking.review.conversation', '') || saved?.review || null
  const finished = saved?.finished ?? []
  // What only the notice needs, until it went (then the flag never holds it again).
  const notice = saved?.told
    ? {}
    : {
        ...(providers.length ? { providers } : {}),
        ...(saved?.actual || record?.installed === true ? { actual: true } : {}),
        ...(saved?.ownServer || hers(serverOf('finance.actual')) || hers(serverOf('actual.previous')) ? { ownServer: true } : {}),
        ...(saved?.copy || (!finished.includes('folders') && hasPath(join(app.options.dataDir, 'actual'))) ? { copy: true } : {}),
        ...(saved?.talked ? { talked: true } : {}),
      }
  return {
    ...notice,
    engine: finished.includes('container') ? null : (engineOf(record) ?? saved?.engine ?? null),
    ...(ports.length ? { ports } : {}),
    ...(review ? { review } : {}),
    finished,
    ...(saved?.refresh ? { refresh: true } : {}),
    ...(saved?.told ? { told: true } : {}),
  }
}

// ── 2. The secrets ──

async function forgetSecrets(app: FarewellApp, budget: Budget): Promise<boolean> {
  // Each one on its own: a store that fails on one must not keep the rest.
  const results = await within(
    budget.left(8_000),
    Promise.all(FINANCE_SECRETS.map((name) => app.secrets.delete(name).then(() => '', (e: any) => String(e?.message ?? e).slice(0, 120) || 'failed'))),
    null,
  )
  const failed = results ? results.filter(Boolean) : ['no answer in time']
  if (failed.length) log.warn(`finance farewell: ${results ? failed.length : 'the'} secret(s) could not be removed (${failed[0]}); tried again at the next start`)
  return !failed.length
}

// ── 3. What the database kept, quickly ──

/**
 * The review's consultations and the work it handed on, still open: cancelled before the delegated work recovers
 * (App.recoverCut), so none of it runs again or comes back to its chat. Only those asked from its chat with the review's
 * tools (reviewTools: a consultation or a follow-up of hers there carries all of hers), and what they handed on in turn.
 * In the database, without telling anyone: nothing waits for them any more, and nothing runs yet. (Run before the
 * finance group leaves the lists: it is how they are told apart.)
 */
function cancelReviewWork(app: FarewellApp, review: string | null | undefined) {
  if (!review) return
  const db = app.db
  const reason = say('collaboration.cancelled')
  const requests = db.all<{ id: string; approval_id: string | null; task_id: string | null; payload: string }>(
    `SELECT id, approval_id, task_id, payload FROM collaboration_requests WHERE state IN ${OPEN_REQUESTS} AND conversation_id = ? AND ${reviewTools('payload', '$.cap')}`,
    review,
  )
  const roots = [
    ...requests.map((r) => r.task_id).filter((t): t is string => !!t),
    ...db.all<{ id: string }>(`SELECT id FROM agent_tasks WHERE state IN ${OPEN_TASKS} AND origin_conversation_id = ? AND ${reviewTools('cap')}`, review).map((t) => t.id),
  ]
  const tasks = roots.length
    ? db.all<{ id: string }>(
        `WITH RECURSIVE below(id) AS (SELECT value FROM json_each(?) UNION SELECT t.id FROM agent_tasks t JOIN below b ON t.parent_id = b.id)
         SELECT a.id FROM agent_tasks a JOIN below USING (id) WHERE a.state IN ${OPEN_TASKS}`,
        JSON.stringify(roots),
      )
    : []
  // Their cards expire as any card does (every screen hears it).
  for (const r of requests) if (r.approval_id) app.approvals.expire(r.approval_id, 'deleted')
  for (const t of tasks) app.approvals.expireForTask(t.id)
  db.tx(() => {
    for (const r of requests) {
      const payload = parseJson<unknown>(r.payload, {})
      db.run("UPDATE collaboration_requests SET state = 'cancelled', payload = ?, updated_at = ? WHERE id = ?", JSON.stringify({ ...(isRecord(payload) ? payload : {}), reason, notified: true }), now(), r.id)
    }
  })
  for (const t of tasks) app.agentTasks.update(t.id, { state: 'canceled', error: reason })
}

/**
 * The finance group leaves a list of tools some work was allowed, and nothing else of it changes: it runs, waits or
 * asks as it did, with its other tools. `path`: where the list is in the column's JSON (none: the column is the list).
 */
function withoutFinanceGroup(db: FarewellApp['db'], table: 'run_queue' | 'approvals' | 'collaboration_requests' | 'agent_tasks', column: string, path?: '$.cap') {
  const drop = (cap: unknown) => (Array.isArray(cap) ? cap.filter((g) => g !== 'finance') : cap)
  for (const r of db.all<{ id: string; value: string }>(`SELECT id, ${column} AS value FROM ${table} WHERE ${namesFinance(column, path)}`)) {
    const value = parseJson<unknown>(r.value, null)
    if (path ? !(isRecord(value) && Array.isArray(value.cap)) : !Array.isArray(value)) continue
    db.run(`UPDATE ${table} SET ${column} = ? WHERE id = ?`, JSON.stringify(path ? { ...(value as Record<string, unknown>), cap: drop((value as Record<string, unknown>).cap) } : drop(value)), r.id)
  }
}

/**
 * All in one transaction: the review's work is told apart by the finance group in its tools, which leaves every list
 * at the end of this step, so a step cut halfway leaves nothing changed and the next start tells them apart again. (The
 * review's chat comes from the flag: a retry still knows it once its setting is gone.)
 */
function forgetSettingsAndCards(app: FarewellApp, review: string | null | undefined) {
  const db = app.db
  const chat = review ?? ''
  db.tx(() => {
    // A card for a finance tool (it could never run now), or for a step the review asked for, expires as any card does
    // (every screen hears it). No other card changes.
    for (const r of db.all<{ id: string }>(`SELECT id FROM approvals WHERE status = 'pending' AND (${FINANCE_CARD} OR ${REVIEW_STEP})`, chat)) app.approvals.expire(r.id, 'deleted')
    // The review's own work would run once the queues and the delegated work recover (runtime.ts, dispatch.ts recover).
    cancelReviewWork(app, review)
    db.run(`DELETE FROM run_queue WHERE ${REVIEW_QUEUED}`, chat)
    // So do the steps kept on their cards to run after a restart, for a finance tool or for the review.
    db.run(`UPDATE approvals SET step_state = 'dropped' WHERE step IS NOT NULL AND step_state IN ('asked', 'queued', 'running') AND (${FINANCE_CARD} OR ${REVIEW_STEP})`, chat)
    // Every other piece of work keeps going as it was, without the finance group in its tools: what waits in a queue,
    // the steps on their cards, consultations, work handed on, routines.
    withoutFinanceGroup(db, 'run_queue', 'opts', '$.cap')
    withoutFinanceGroup(db, 'approvals', 'step', '$.cap')
    withoutFinanceGroup(db, 'collaboration_requests', 'payload', '$.cap')
    withoutFinanceGroup(db, 'agent_tasks', 'cap')
    // A routine allowed the finance tools keeps its other tools; the word would only show as «finance» in its card.
    for (const t of db.all<{ id: string; cap: string }>(`SELECT id, cap FROM tasks WHERE instr(cap, '"finance"') > 0`)) {
      const cap = parseJson<unknown[]>(t.cap, [])
      if (Array.isArray(cap)) db.run('UPDATE tasks SET cap = ? WHERE id = ?', JSON.stringify(cap.filter((g) => g !== 'finance')), t.id)
    }
    // Its settings: the sealed snapshot of her banks, the connections, who could read them, the review, Actual's.
    db.run(`DELETE FROM settings WHERE ${FINANCE_SETTING}`)
    const disabled = db.setting<unknown>('capabilities.disabled', [])
    if (Array.isArray(disabled) && disabled.includes('finance')) db.setSetting('capabilities.disabled', disabled.filter((g) => g !== 'finance'))
    for (const a of db.all<{ id: string; tools: string }>(`SELECT id, tools FROM agents WHERE instr(tools, '"finance"') > 0`)) {
      const tools = parseJson<unknown[]>(a.tools, [])
      if (Array.isArray(tools)) db.run('UPDATE agents SET tools = ? WHERE id = ?', JSON.stringify(tools.filter((g) => g !== 'finance')), a.id)
    }
    // The cards of the finance group's own tools.
    db.run("DELETE FROM approvals WHERE category = 'finance'")
    for (const r of db.all<{ id: string }>("SELECT id FROM rules WHERE category = 'finance'")) app.policy.deleteRule(r.id)
    if (health(db).state('banking') !== undefined) health(db).forget('banking')
  })
}

// ── 4. Faro's sandboxed Actual ──

/** The file Faro's sandboxed Actual ran: Faro's own Node with exactly this file is Faro's Actual, and nothing else is. */
const entryOf = (dataDir: string) => join(dataDir, 'actual-server', 'app', 'node_modules', '@actual-app', 'sync-server', 'build', 'app.js')

/**
 * Whether `pid` is Faro's sandboxed Actual: its executable is a Node and its command line is exactly that executable
 * and the entry file, nothing else (as it was started: services/actual-install.ts startSandbox). The path has spaces
 * («Application Support»), so the line is compared whole, never split. A pager or an editor that opened the same file
 * is not it. 'unknown' when it cannot be looked at now.
 */
async function isFaroActual(pid: number, entry: string, exec: Exec, budget: Budget): Promise<'ours' | 'other' | 'unknown'> {
  const ask = async (column: 'command=' | 'comm=') => {
    const left = budget.left(5_000)
    return left ? exec('/bin/ps', ['-o', column, '-p', String(pid)], { timeoutMs: left }) : TIMED_OUT
  }
  const line = await ask('command=')
  if (line.code === 124) return 'unknown'
  if (line.code !== 0) return 'other'
  const command = line.stdout.trim()
  if (!command.endsWith(` ${entry}`)) return 'other'
  const exe = command.slice(0, command.length - entry.length - 1)
  const name = await ask('comm=')
  if (name.code === 124) return 'unknown'
  if (name.code !== 0) return 'other'
  // macOS gives the executable as it was started (argv[0]); some systems give only its name.
  const comm = name.stdout.trim()
  return basename(exe) === 'node' && (exe === comm || basename(exe) === comm) ? 'ours' : 'other'
}

/**
 * The sandboxed server left by a Faro that did not quit cleanly: stopped, if it is Faro's own (named by its pid file,
 * or found running Faro's Actual file). False when one is still running or cannot be looked at now.
 */
async function stopSandbox(dataDir: string, exec: Exec, kill: NonNullable<FarewellDeps['kill']>, budget: Budget): Promise<boolean> {
  const entry = entryOf(dataDir)
  const pids = new Set<number>()
  try {
    const pid = Number(readFileSync(join(dataDir, 'actual-server', 'server.pid'), 'utf8').trim())
    if (Number.isInteger(pid)) pids.add(pid)
  } catch {}
  const ps = budget.left(5_000) ? await exec('/bin/ps', ['-axo', 'pid=,command='], { timeoutMs: budget.left(5_000) }) : TIMED_OUT
  // Nothing to look by: owed only when a pid file names a process (its folder goes all the same, and with it the file).
  if (ps.code !== 0) return !pids.size
  for (const line of ps.stdout.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(.*)$/)
    if (m && m[2]!.trimEnd().endsWith(` ${entry}`)) pids.add(Number(m[1]))
  }
  let stopped = true
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue
    const which = await isFaroActual(pid, entry, exec, budget)
    if (which === 'unknown') stopped = false
    if (which !== 'ours') continue
    if (!(await ends(pid, kill, budget))) stopped = false
  }
  return stopped
}

/** SIGTERM, a moment, then SIGKILL: whether the process is gone. */
async function ends(pid: number, kill: NonNullable<FarewellDeps['kill']>, budget: Budget): Promise<boolean> {
  const alive = () => {
    try {
      kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    try {
      kill(pid, signal)
    } catch {
      return true
    }
    for (let waited = 0; waited < (signal === 'SIGTERM' ? 3000 : 1000) && budget.left(100); waited += 100) {
      if (!alive()) return true
      await sleep(100)
    }
  }
  return !alive()
}

// ── 5. Faro's Actual container ──

/** A Docker endpoint inside ~/.lima belongs to her own Lima VMs: Faro never uses it. */
function isLimaEndpoint(endpoint: string, home: string): boolean {
  const m = endpoint.trim().match(/^unix:\/\/(.+)$/)
  if (!m) return false
  const rel = relative(join(home, '.lima'), resolve(m[1]!))
  return !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * Every Colima profile's socket (~/.colima/<profile>/docker.sock; ~/.colima/docker.sock in older versions): Faro
 * recorded only that it was Colima, not which profile. The default profile first; one socket under two names (a link)
 * once. Colima's own folders (_lima, _templates…) are no profiles.
 */
function colimaSockets(home: string, exists: (path: string) => boolean): string[] {
  const root = join(home, '.colima')
  let profiles: string[] = []
  try {
    profiles = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('_') && d.name !== 'default')
      .map((d) => join(root, d.name, 'docker.sock'))
      .sort()
  } catch {}
  const seen = new Set<string>()
  return [join(root, 'default', 'docker.sock'), join(root, 'docker.sock'), ...profiles].filter((socket) => {
    if (!exists(socket)) return false
    let real = socket
    try {
      real = realpathSync(socket)
    } catch {}
    if (seen.has(real)) return false
    seen.add(real)
    return true
  })
}

/**
 * Where the engine Faro installed into listens, by the name it recorded (services/actual-install.ts engineName): the
 * same engine whatever Docker context she uses today. `undefined` for an engine without a known place (plain
 * «Docker»: its CLI's own context, as the installer used it); none when its place is not there (it is not running).
 */
function engineHosts(engine: Engine, home: string, exists: (path: string) => boolean): string[] | undefined {
  const sockets =
    engine.name === 'OrbStack'
      ? [join(home, '.orbstack', 'run', 'docker.sock')].filter(exists)
      : engine.name === 'Docker Desktop'
        ? [join(home, '.docker', 'run', 'docker.sock')].filter(exists)
        : engine.name === 'Colima'
          ? colimaSockets(home, exists)
          : undefined
  return sockets?.map((s) => `unix://${s}`)
}

function dockerEnv(bin: string, home: string, host: string | undefined): NodeJS.ProcessEnv {
  let real = bin
  try {
    real = realpathSync(bin)
  } catch {}
  const dirs = [dirname(bin), dirname(real), join(home, '.docker', 'bin'), join(home, '.orbstack', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', SYSTEM_PATH]
  const env = cleanEnv([...new Set(dirs)].join(':'))
  if (host) env.DOCKER_HOST = host
  return env
}

/** This install's Actual folder, as a container's mount names it: the path written then, or its real place. */
function boxesOf(dataDir: string): string[] {
  const out = [join(dataDir, 'actual-server')]
  try {
    out.push(join(realpathSync(dataDir), 'actual-server'))
  } catch {}
  try {
    out.push(realpathSync(join(dataDir, 'actual-server')))
  } catch {}
  return [...new Set(out)]
}
/** A bind mount's source as an engine reports it (Docker Desktop may put its own /host_mnt before the Mac's path). */
const insideBox = (source: string, boxes: string[]) => {
  const path = source.replace(/^\/host_mnt(?=\/)/, '')
  return boxes.some((b) => path === b || path.startsWith(`${b}/`))
}

/**
 * Faro's Actual container in one Docker engine (`host`: its socket; none: the CLI's own context). 'removed' it was
 * there and went (with its image, best effort); 'absent' the engine says there is none (its image goes, best effort,
 * if it is still there); 'theirs' one by that name keeps another Faro's data and is left alone; 'owed' the engine is
 * not reachable now or an answer could not be read.
 */
async function dockerContainer(engine: Engine, host: string | undefined, boxes: string[], exec: Exec, home: string, budget: Budget): Promise<'removed' | 'absent' | 'theirs' | 'owed'> {
  const env = dockerEnv(engine.bin, home, host)
  const run = (args: string[], ms: number): Promise<ExecResult> => (budget.left(ms) ? exec(engine.bin, args, { env, timeoutMs: budget.left(ms) }) : Promise.resolve(TIMED_OUT))
  if (!host) {
    const context = await run(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], 8_000)
    const endpoint = context.code === 0 ? context.stdout.trim() : ''
    if (endpoint && isLimaEndpoint(endpoint, home)) return 'owed'
  }
  if ((await run(['info', '--format', '{{.OperatingSystem}}'], 10_000)).code !== 0) return 'owed'
  const images = new Set([IMAGE])
  const state = await run(['container', 'inspect', '--format', `{{index .Config.Labels "${CONTAINER_LABEL_KEY}"}}|{{.Config.Image}}|{{range .Mounts}}{{.Source}}{{"\\t"}}{{end}}`, CONTAINER_NAME], 8_000)
  let outcome: 'removed' | 'absent' = 'absent'
  if (state.code === 0) {
    const [label = '', image = '', ...rest] = state.stdout.trim().split('|')
    const sources = rest.join('|').split('\t').map((s) => s.trim()).filter(Boolean)
    if (label !== 'actual' || !sources.some((s) => insideBox(s, boxes))) {
      log.info('finance farewell: a container named faro-actual that is not this Faro\'s was left alone')
      return 'theirs'
    }
    if ((await run(['rm', '--force', CONTAINER_NAME], 20_000)).code !== 0) return 'owed'
    if (ACTUAL_IMAGE.test(image)) images.add(image)
    outcome = 'removed'
  } else if (!/no such/i.test(`${state.stderr}\n${state.stdout}`)) return 'owed'
  // The image holds no data of hers (Actual's code, public): best effort, it may still serve another container.
  for (const image of images) await run(['image', 'rm', image], 20_000)
  return outcome
}

/**
 * Faro's Actual container, and its image, removed with the engine's own CLI. 'owed' when the engine is not reachable
 * now (closed, or only reachable through her own Lima VMs), or an answer could not be read: the next start tries again.
 * An engine that is gone altogether took its containers with it. A container named like Faro's is removed only when
 * it is labelled as Faro's and keeps this install's data (another Faro on this Mac, «Faro Dev», has its own). In
 * Colima, every profile is looked in: it is gone once one held it, or once every profile says it holds none.
 */
async function removeContainer(engine: Engine, dataDir: string, exec: Exec, home: string, exists: (path: string) => boolean, budget: Budget): Promise<'done' | 'owed'> {
  if (!exists(engine.bin)) return 'done'
  const boxes = boxesOf(dataDir)
  const images = new Set([IMAGE])
  if (engine.kind === 'docker') {
    const hosts = engineHosts(engine, home, exists)
    if (hosts && !hosts.length) return 'owed'
    let owed = false
    for (const host of hosts ?? [undefined]) {
      const outcome = await dockerContainer(engine, host, boxes, exec, home, budget)
      if (outcome === 'removed') return 'done'
      if (outcome === 'owed') owed = true
    }
    return owed ? 'owed' : 'done'
  }
  const env = cleanEnv()
  const run = (args: string[], ms: number): Promise<ExecResult> => (budget.left(ms) ? exec(engine.bin, args, { env, timeoutMs: budget.left(ms) }) : Promise.resolve(TIMED_OUT))
  const status = await run(['system', 'status'], 8_000)
  if (status.code !== 0 || /not running|stopped|unregistered/i.test(status.stdout + status.stderr)) return 'owed'
  const state = await run(['inspect', CONTAINER_NAME], 8_000)
  // Its JSON may write «/» as «\/».
  const answer = state.stdout.trim().replace(/\\\//g, '/')
  // Gone only when the engine says so: an empty list, or «not found». A timeout or any other failure stays owed.
  const missing = (state.code === 0 && (!answer || answer === '[]')) || (state.code !== 0 && state.code !== 124 && /not found|no such|does not exist/i.test(`${state.stderr}\n${state.stdout}`))
  if (!missing) {
    if (state.code !== 0) return 'owed'
    if (!answer.includes(CONTAINER_LABEL_KEY) || !boxes.some((b) => answer.includes(`"${b}"`) || answer.includes(`"${b}/`))) {
      log.info('finance farewell: a container named faro-actual that is not this Faro\'s was left alone')
      return 'done'
    }
    if ((await run(['delete', '--force', CONTAINER_NAME], 20_000)).code !== 0) return 'owed'
    const image = answer.match(/"reference"\s*:\s*"([^"]+)"/)?.[1]
    if (image && ACTUAL_IMAGE.test(image)) images.add(image)
  }
  // The image holds no data of hers (Actual's code, public): best effort, it may still serve another container.
  for (const image of images) await run(['image', 'delete', image], 20_000)
  return 'done'
}

// ── 6. Faro's Actual folders ──

/**
 * <data>/actual-server and <data>/actual, only as Faro's own: a folder whose real place is not right inside the data
 * folder with that name is left alone, and a link goes without what it points at. Without blocking: the server's code
 * can be thousands of files. False when one could not go.
 */
async function removeFolders(dataDir: string): Promise<boolean> {
  let root: string
  try {
    root = await realpath(dataDir)
  } catch {
    return true
  }
  let ok = true
  for (const name of FINANCE_FOLDERS) {
    const path = join(dataDir, name)
    try {
      if ((await lstat(path)).isSymbolicLink()) {
        await rm(path, { force: true })
        continue
      }
      const real = await realpath(path)
      if (dirname(real) !== root || basename(real) !== name) {
        log.warn(`finance farewell: ${name} is not Faro's own folder and was left alone`)
        continue
      }
      await rm(real, { recursive: true, force: true, maxRetries: 2 })
    } catch (e: any) {
      if (e?.code === 'ENOENT') continue
      ok = false
      log.warn(`finance farewell: ${name} could not be removed (${String(e?.message ?? e).slice(0, 120)}); tried again at the next start`)
    }
  }
  return ok
}

// ── 7. The review's questions ──

/**
 * The review's questions still open, which nobody would act on any more, are withdrawn as any question is (their
 * notices are read on every screen). Only those provably its own: asked from its chat, with its thread, and asked as
 * the review asked (in the background, its origin; or the thread it made of its own id, «finance-review-frev…»). A card
 * of hers may have a thread like it, from a subject the model chose (attention.ts threadKey), even in that chat: it was
 * asked in a turn of hers (origin 'chat'). Nothing is deleted: a question she answered, a digest that carried one, what
 * the activity log says of them, and the review's chat itself stay.
 */
function forgetReview(app: FarewellApp, review: string | null | undefined): number {
  if (!review) return 0
  const asks = app.db.all<{ id: string }>(
    `SELECT id FROM asks WHERE ${FINANCE_THREAD} AND status = 'open' AND origin_conversation_id = ? AND (origin IS 'background' OR substr(thread, 1, 19) = 'finance-review-frev')`,
    review,
  )
  for (const a of asks) withdrawAsk(app, a.id)
  return asks.length
}

// ── 8. The finance tools' answers ──

/** What a step's own record says of it without carrying anything it read: kept on a finance tool's answer. */
const STEP_META = ['outcome', 'effect', 'next']

/** A finance tool's answer: the note, and of its record only what says how the step went (no page, search or picture). */
function answerGone(meta: string | null): { meta: string | null } {
  const was = parseJson<unknown>(meta, null)
  const kept = isRecord(was) ? Object.fromEntries(STEP_META.filter((k) => was[k] !== undefined).map((k) => [k, was[k]])) : {}
  return { meta: Object.keys(kept).length ? JSON.stringify(kept) : null }
}

const emptyInput = (v: unknown) => isRecord(v) && !Object.keys(v).length

/**
 * The provider's own copy of a reply, which the next request replays word for word (providers/anthropic.ts
 * assistantBlocks, providers/gemini.ts modelParts), without what the finance calls were passed. Anthropic's blocks keep
 * their place and their ids with an empty input; Gemini's parts carry signatures for what it wrote, so with a finance
 * call among them they go and the reply is rebuilt from the message (as for calls read from text:
 * providers/spelled-calls.ts). ChatGPT's copy names its calls without their arguments; reasoning is the model's own
 * words and stays.
 */
function withoutFinanceArgs(meta: Record<string, unknown>): Record<string, unknown> | undefined {
  let changed = false
  const next = { ...meta }
  if (Array.isArray(next.anthropic_content)) {
    next.anthropic_content = next.anthropic_content.map((b: unknown) => {
      if (!isRecord(b) || b.type !== 'tool_use' || !financeName(b.name) || emptyInput(b.input)) return b
      changed = true
      return { ...b, input: {} }
    })
  }
  if (Array.isArray(next.gemini_parts) && next.gemini_parts.some((p: unknown) => isRecord(p) && isRecord(p.functionCall) && financeName(p.functionCall.name))) {
    delete next.gemini_parts
    changed = true
  }
  return changed ? next : undefined
}

/**
 * In every conversation, only the rows that are provably Finanzas': her accounts and movements as the finance tools
 * answered them (a note instead, the step and its call kept); what the agent passed them (a merchant, an amount, a
 * question about a movement), in its calls and in the provider's copy of the reply; and what a review pass asked for,
 * with the context it was given with (replayed after it: conversations.ts history). Nothing else of any row, and no
 * summary, is touched: the replies' words and reasoning are the model's, and the rest is hers. A batch of messages at a
 * time, by the table's own key, with a pause between batches: Faro keeps answering meanwhile. `seen`: how many such
 * rows there were, changed now or before.
 */
async function neutralizeAnswers(app: FarewellApp): Promise<{ changed: number; seen: number }> {
  const db = app.db
  const last = Number(db.get<{ s: number | null }>('SELECT MAX(seq) AS s FROM messages')?.s ?? 0)
  let changed = 0
  let seen = 0
  for (let from = 0; from < last; from += BATCH) {
    if (!db.raw.isOpen) throw new Error('Faro stopped')
    db.tx(() => {
      for (const m of db.all<{ id: string; content: string; meta: string | null }>(`SELECT id, content, meta FROM messages WHERE seq > ? AND seq <= ? AND role = 'tool' AND ${FINANCE_TOOL}`, from, from + BATCH)) {
        seen++
        const gone = answerGone(m.meta)
        if (m.content === FINANCE_ANSWER_GONE && m.meta === gone.meta) continue
        db.run('UPDATE messages SET content = ?, meta = ? WHERE id = ?', FINANCE_ANSWER_GONE, gone.meta, m.id)
        changed++
      }
      for (const m of db.all<{ id: string; tool_calls: string | null; meta: string | null }>(`SELECT id, tool_calls, meta FROM messages WHERE seq > ? AND seq <= ? AND role = 'assistant' AND ${FINANCE_CALL}`, from, from + BATCH)) {
        seen++
        const calls = parseJson<unknown>(m.tool_calls, null)
        const blank = Array.isArray(calls) && calls.some((c) => isRecord(c) && financeName(c.name) && c.arguments !== '{}')
        const meta = parseJson<unknown>(m.meta, null)
        const copy = isRecord(meta) ? withoutFinanceArgs(meta) : undefined
        if (!blank && !copy) continue
        db.run(
          'UPDATE messages SET tool_calls = ?, meta = ? WHERE id = ?',
          blank ? JSON.stringify((calls as unknown[]).map((c) => (isRecord(c) && financeName(c.name) ? { ...c, arguments: '{}' } : c))) : m.tool_calls,
          copy ? (Object.keys(copy).length ? JSON.stringify(copy) : null) : m.meta,
          m.id,
        )
        changed++
      }
      const review = "seq > ? AND seq <= ? AND role = 'user' AND source = 'finance-review'"
      seen += Number(db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM messages WHERE ${review}`, from, from + BATCH)?.n ?? 0)
      changed += Number(db.run(`UPDATE messages SET content = ?, context = '' WHERE ${review} AND (content != ? OR context != '')`, FINANCE_REVIEW_GONE, from, from + BATCH, FINANCE_REVIEW_GONE).changes)
    })
    await new Promise<void>((done) => setImmediate(done))
  }
  return { changed, seen }
}

// ── 9. Her notice ──

/** Whether there is anything to tell her: a bank she connected, Faro's Actual, or an Actual of hers Finanzas used. */
const worthTelling = (state: FarewellState) => (state.providers?.length ?? 0) > 0 || !!state.actual || !!state.ownServer

/**
 * One notice, saying only what is done: what went from Faro and from her Mac, what is still to go and when (a container
 * whose engine was closed goes at a later start of Faro, with that engine running), what stays (the conversations where
 * Faro talked about her money, hers to delete; an Actual server of hers, never contacted), and the permission she gave
 * at a bank's provider, which Faro never could withdraw.
 */
function tell(app: FarewellApp, state: FarewellState) {
  const names = (state.providers ?? []).map((p) => PROVIDER_NAMES[p]).filter((n): n is string => !!n)
  const providers = new Intl.ListFormat(language().locale, { style: 'long', type: 'conjunction' }).format(names)
  const engine = state.engine?.kind === 'apple' ? say('financeFarewell.contenedoresDeApple') : (state.engine?.name ?? 'Docker')
  const containerGone = has(state, 'container')
  const filesGone = has(state, 'folders') && has(state, 'sandbox')
  const actualGone = !!state.actual && containerGone && filesGone
  const said: string[] = []
  if (names.length) said.push(say(actualGone ? 'financeFarewell.bancosYActual' : 'financeFarewell.bancos'))
  // Faro's Actual: uninstalled with its budget, or its budget gone from her Mac while its container waits.
  if (state.actual && filesGone && !(names.length && actualGone)) said.push(say(containerGone ? 'financeFarewell.soloActual' : 'financeFarewell.soloCopia'))
  if (state.actual && !containerGone) said.push(say('financeFarewell.actualPendiente', { engine }))
  if (state.talked) said.push(say('financeFarewell.conversaciones'))
  // An Actual of hers: Faro forgot its address and password (and its copy of her budget, when it read hers): the rest is hers.
  if (state.ownServer) said.push(say(!state.actual && state.copy && has(state, 'folders') ? 'financeFarewell.servidorPropioCopia' : 'financeFarewell.servidorPropio'))
  if (names.length) said.push(say('financeFarewell.permiso', { providers }))
  if (state.actual) said.push(say(names.length ? 'financeFarewell.permisoActual' : 'financeFarewell.permisoSoloActual'))
  // Calm: no ring, nothing red. One only, whatever happens to the flag (the key makes a second one the same notice).
  app.notifications.send({ agentId: null, title: say('financeFarewell.titulo'), body: said.join(' '), urgency: 'low', kind: 'notice', idempotencyKey: 'finance-farewell' })
}

/** Once the notice went (or there was nothing to tell), the flag keeps only what a step still owed needs. */
function forgetNoticeData(state: FarewellState) {
  delete state.providers
  delete state.actual
  delete state.ownServer
  delete state.copy
  delete state.talked
  delete state.review
}

// ── The two parts ──

/** At start (app.ts), awaited: what is quick. Never throws; what it could not do stays owed. */
export async function financeFarewell(app: FarewellApp, deps: FarewellDeps = {}): Promise<FarewellResult> {
  try {
    return await quickPart(app, deps)
  } catch (e: any) {
    log.warn(`finance farewell: stopped (${String(e?.message ?? e).slice(0, 200)}); tried again at the next start`)
    return { done: false, owed: ['farewell'], told: false }
  }
}

async function quickPart(app: FarewellApp, deps: FarewellDeps): Promise<FarewellResult> {
  const db = app.db
  const saved = db.setting<FarewellState | null>(FAREWELL, null)
  if (saved?.done) return { done: true, owed: [], told: false }
  if (!saved && !anythingLeft(app)) {
    db.setSetting(FAREWELL, { done: now() } satisfies FarewellState)
    return { done: true, owed: [], told: false }
  }
  // 1. What there is, written down before anything goes: a start cut halfway knows what is still owed.
  const state = gather(app, saved)
  save(app, state)
  // A refresh of the copies an earlier start owed (it stopped between a change and asking for it).
  refreshed(app, state)
  const budget = new Budget(deps.budgetMs ?? 10_000)
  if (!has(state, 'secrets') && (await forgetSecrets(app, budget))) finish(app, state, 'secrets')
  if (!has(state, 'database')) {
    changing(app, state)
    try {
      forgetSettingsAndCards(app, state.review)
      finish(app, state, 'database')
    } catch (e: any) {
      log.warn(`finance farewell: the settings could not all go (${String(e?.message ?? e).slice(0, 200)}); tried again at the next start`)
    }
    refreshed(app, state)
  }
  return { done: false, owed: owedOf(state), told: false }
}

const later = new WeakMap<object, Promise<FarewellResult>>()

/**
 * Once Faro is up (app.ts schedules it): what takes longer. One run at a time; never throws; what it could not do
 * stays owed for the next start.
 */
export function financeFarewellLater(app: FarewellApp, deps: FarewellDeps = {}): Promise<FarewellResult> {
  const running = later.get(app.db)
  if (running) return running
  const work = laterPart(app, deps)
    .catch((e: any) => {
      log.warn(`finance farewell: stopped (${String(e?.message ?? e).slice(0, 200)}); tried again at the next start`)
      return { done: false, owed: ['farewell'], told: false }
    })
    .finally(() => later.delete(app.db))
  later.set(app.db, work)
  return work
}

async function laterPart(app: FarewellApp, deps: FarewellDeps): Promise<FarewellResult> {
  const db = app.db
  const state = db.setting<FarewellState | null>(FAREWELL, null)
  if (!state || state.done) return { done: !!state?.done, owed: [], told: false }
  const exec = deps.exec ?? defaultExec
  const kill = deps.kill ?? ((pid: number, signal: NodeJS.Signals | 0) => void process.kill(pid, signal))
  const home = deps.home ?? homedir()
  const budget = new Budget(deps.budgetMs ?? 15_000)
  const dataDir = app.options.dataDir
  const open = () => db.raw.isOpen
  const stopped = () => ({ done: false, owed: owedOf(state), told: false })

  if (!has(state, 'sandbox') && (await stopSandbox(dataDir, exec, kill, budget).catch(() => false))) {
    if (!open()) return stopped()
    finish(app, state, 'sandbox')
  }
  if (!has(state, 'container')) {
    const outcome = state.engine ? await removeContainer(state.engine, dataDir, exec, home, existsSync, budget).catch(() => 'owed' as const) : 'done'
    if (!open()) return stopped()
    if (outcome === 'done') {
      state.engine = null
      finish(app, state, 'container')
    }
  }
  if (!has(state, 'folders') && (await removeFolders(dataDir))) {
    if (!open()) return stopped()
    finish(app, state, 'folders')
  }
  if (!open()) return stopped()
  // Only once what the review would run is gone (step 3): until then a pass of it may still ask.
  if (!has(state, 'review') && has(state, 'database')) {
    changing(app, state)
    let changed = 1
    try {
      changed = forgetReview(app, state.review)
      finish(app, state, 'review')
    } catch (e: any) {
      log.warn(`finance farewell: the review could not all go (${String(e?.message ?? e).slice(0, 200)}); tried again at the next start`)
    }
    refreshed(app, state, changed > 0)
  }
  if (!has(state, 'messages')) {
    changing(app, state)
    let changed = 1
    try {
      const pass = await neutralizeAnswers(app)
      changed = pass.changed
      // (Written down with the step: the notice may go at a later start.)
      if (pass.seen && !state.told) state.talked = true
      finish(app, state, 'messages')
    } catch (e: any) {
      if (!open()) return stopped()
      log.warn(`finance farewell: the finance answers could not all be rewritten (${String(e?.message ?? e).slice(0, 200)}); tried again at the next start`)
    }
    refreshed(app, state, changed > 0)
  }
  // Her notice, once, when what it says is so: her banks gone from Faro (secrets, settings, the review, the answers).
  let told = false
  if (!has(state, 'notice') && (['secrets', 'database', 'review', 'messages'] as const).every((s) => has(state, s))) {
    if (!state.told && worthTelling(state)) {
      tell(app, state)
      state.told = told = true
    }
    forgetNoticeData(state)
    finish(app, state, 'notice')
  }
  const owed = owedOf(state)
  if (owed.length) {
    log.info(`finance farewell: owed for the next start: ${owed.join(', ')}`)
    return { done: false, owed, told }
  }
  db.setSetting(FAREWELL, { done: now(), ...(state.told ? { told: true } : {}), ...(state.ports?.length ? { ports: state.ports } : {}) } satisfies FarewellState)
  log.info(`finance farewell: Finanzas is gone${state.told ? ' (she was told)' : ''}`)
  return { done: true, owed: [], told }
}
