import type { Message } from '../../api/store.ts'
import { readPending, type PendingKind, type TaskProgress } from '../../../../shared/task-progress.ts'
import { list } from '../../fmt.ts'
import { t as tx } from '../../i18n/index.ts'
import { capitalize, clip, describeStep, HANDOFFS, hostOf, lower, mine, parseArgs, picturesOf, plainStep, READS, shownOf, siteName, stateNote, stepLine, stepState, toolLabel, words, type Step, type StepState, type StepView, type ToolName, type Words } from './steps.ts'
import { stepKind, type StepKind } from './step-kind.ts'
import { noteLine } from './turn.ts'

/*
 * One turn's work as the chat says it (carried from ui/src/components/chat/work.ts, WorkLine.tsx and WorkThread.tsx,
 * without their screens): each tool call with its real arguments and result and the state it is in, the one line
 * that says what is happening now, and the sentence that says what was done («Busqué «precio del oro» y leí
 * kitco.com»). Pure: chat/WorkLine.tsx draws it and ui/test/work.test.ts proves it.
 *
 * The rule that matters most: a step is «done» only when its result says nothing against it. One that only asked
 * her, that she refused, that failed, or whose receipt says `blocked` / `unverified` is never counted as done.
 */

export interface StepRow {
  step: Step
  view: StepView
  state: StepState
  kind: string
  /** When the call went out (ms), and when its result came back. */
  start?: number
  end?: number
  /**
   * For a step that did not come out: what it was trying to do, in its own words («Abriendo turismo.example»). Its
   * `view` only says «Resultado de la acción» then, so that nothing blocked or unconfirmed reads as done; the line
   * that says it failed still has to say what failed.
   */
  tried?: string
}

/** When a streamed call (only its name so far) was first seen: its clock starts there until the call is saved. */
const firstSeen = new Map<string, number>()

export function stepRows({
  conversationId,
  messages,
  liveTools = [],
  live = false,
  waiting = false,
  asked = [],
  names = new Map(),
}: {
  conversationId: string
  messages: Message[]
  /** Calls still streaming in: only their names so far. */
  liveTools?: string[]
  live?: boolean
  /** A permission of hers is pending on this turn. */
  waiting?: boolean
  /** The tools of the permissions pending in this conversation. */
  asked?: string[]
  names?: Map<string, ToolName>
}): StepRow[] {
  const results = new Map(messages.filter((m) => m.role === 'tool').map((m) => [m.toolCallId, m]))
  const saved = messages.flatMap((m) => (m.toolCalls ?? []).map((c) => ({ c, at: Date.parse(m.createdAt) })))
  const steps: (Step & { start?: number; end?: number })[] = [
    ...saved.map(({ c, at }) => {
      const result = results.get(c.id)
      return { id: c.id, name: c.name, args: parseArgs(c.arguments), result, pending: live && !result, start: at, end: result ? Date.parse(result.createdAt) : undefined }
    }),
    ...liveTools.map((name, i) => {
      const key = `${conversationId}:${saved.length + i}:${name}`
      if (!firstSeen.has(key)) firstSeen.set(key, Date.now())
      return { id: `live${i}`, name, args: {}, pending: true, start: firstSeen.get(key) }
    }),
  ]
  let waitingAt = waiting ? steps.findIndex((s) => s.pending && asked.includes(s.name)) : -1
  if (waiting && waitingAt < 0) waitingAt = steps.map((s) => s.pending).lastIndexOf(true)
  return steps.map((s, i) => {
    // A handoff waits on the person too: she has the Mac or the window until she gives it back.
    const state = stepState(s, i === waitingAt || (s.pending && HANDOFFS.has(s.name)))
    const tried = state === 'failed' || state === 'blocked' || state === 'unverified' ? stepLine(describeStep({ ...s, result: undefined, pending: true }, names, false)) : undefined
    return { step: s, state, view: describeStep(s, names, state === 'done'), kind: words(s.name, s.args, s.result?.visual)[0], start: s.start, end: s.end, ...(tried ? { tried } : {}) }
  })
}

/** The row in one line, as the live line says it: «Buscando «precio del oro»», «Leí kitco.com». */
export const rowLine = (r: StepRow) => stepLine(r.view)

/** The faint words after a step that did not simply go on («no salió», «bloqueado», «espera tu permiso»). */
export function rowNote(r: StepRow): string | undefined {
  if (r.state === 'unverified') return tx('chat.sinConfirmar')
  if (r.state === 'blocked') return stateNote(r.state, r.step.result?.content)
  if (r.state === 'waiting') return lower(HANDOFFS.has(r.step.name) ? tx('chat.teToca') : tx('chat.esperaTuPermiso'))
  if (r.state === 'failed') return tx('chat.lineFailed')
  if (r.state === 'declined') return stateNote('declined', r.step.result?.content) ?? tx('chat.lineDeclined')
  if (r.state === 'stopped') return tx('chat.sinTerminar')
  return undefined
}

/** One piece of the turn as it happened: something it said on the way, or one of its steps. */
export type LineEvent = { note: { id: string; text: string } } | { row: StepRow; index: number }

/**
 * A turn's notes and steps in the order they happened: a reply's words on the way, then its steps; the steps still
 * streaming in (only their names so far) last.
 */
export function lineEvents(messages: Message[], rows: StepRow[], notes: { id: string; text: string }[]): LineEvent[] {
  const byId = new Map(rows.map((r, i) => [r.step.id, { row: r, index: i }]))
  const said = new Map(notes.map((n) => [n.id, n]))
  const out: LineEvent[] = []
  const used = new Set<string>()
  for (const m of messages) {
    if (m.role !== 'assistant') continue
    const note = said.get(m.id)
    if (note) out.push({ note })
    for (const c of m.toolCalls ?? []) {
      const hit = byId.get(c.id)
      if (hit && !used.has(c.id)) {
        out.push(hit)
        used.add(c.id)
      }
    }
  }
  rows.forEach((r, i) => {
    if (!used.has(r.step.id)) out.push({ row: r, index: i })
  })
  return out
}

/** Several of the same step in a row, done, as one line in the agent's voice: «Pulsé 3 botones». */
export function burstLine(rows: StepRow[]): string {
  const n = rows.length
  const last = rows[n - 1]!
  if (n === 1) return rowLine(last)
  const name = last.step.name
  if (['browser_click', 'mac_click', 'mac_press'].includes(name)) return tx('chat.pulseNBotones', { n })
  if (['browser_type', 'mac_set_text'].includes(name)) return tx('chat.escribiEnNCampos', { n })
  if (name === 'browser_key' || name === 'mac_keyboard') return tx('chat.pulseNTeclas', { n })
  if (name === 'web_search' || name === 'web_reddit') return tx('chat.hiceNBusquedas', { n })
  if (name === 'show_image') return mine(tx('chat.mostroNImagenes', { n: rows.reduce((sum, r) => sum + picturesOf(r.step), 0) }))
  if (name === 'memory_search') return tx('chat.busqueNVecesEnTuMemoria', { n })
  if (name === 'browser_scroll' || name === 'mac_scroll') return mine(last.view.title)
  if (['browser_snapshot', 'browser_open', 'web_fetch', 'browser_screenshot'].includes(name)) {
    const hosts = new Set(rows.map((r) => r.view.host).filter(Boolean))
    return hosts.size > 1 ? tx('chat.leiNPaginas', { n }) : rowLine(last)
  }
  return rowLine(last)
}

export interface ProgressView {
  status: TaskProgress['status']
  goal?: string
  currentStep?: string
  done: string[]
  pending: string[]
  lastVerified?: string
  steps: number
  round: number
  hasDetails: boolean
}

/** What each kind of pending step waits for, in her language (the server stores only the kind and the step's title). */
const PENDING_WORDS: Record<PendingKind, 'chat.progresoVerificar' | 'chat.progresoEsperaAprobacion' | 'chat.progresoComprobar' | 'chat.progresoRetomar'> = {
  verify: 'chat.progresoVerificar',
  approval: 'chat.progresoEsperaAprobacion',
  check: 'chat.progresoComprobar',
  resume: 'chat.progresoRetomar',
}

/** A pending item as she reads it: its kind in her words, then the step. One an earlier build stored is just the step. */
function pendingLine(item: string): string {
  const { kind, title } = readPending(item)
  return kind ? tx(PENDING_WORDS[kind], { title }) : title
}

/** Structured task progress formatted for the chat work drawer and Bitácora live cards. */
export function progressView(progress: TaskProgress | undefined): ProgressView | null {
  if (!progress) return null
  const rawGoal = typeof progress.goal === 'string' ? progress.goal.trim() : ''
  const goal = rawGoal && !/^\[Primer vistazo\]/i.test(rawGoal) ? rawGoal : undefined
  const done = progress.done.filter((item) => typeof item === 'string' && item.trim().length > 0)
  const pending = progress.pending.filter((item) => typeof item === 'string' && item.trim().length > 0).map(pendingLine)
  const hasDetails = Boolean(goal || progress.currentStep || done.length || pending.length || progress.lastVerified)
  if (!hasDetails && !progress.steps) return null
  return {
    status: progress.status,
    ...(goal ? { goal } : {}),
    ...(progress.currentStep ? { currentStep: plainStep(progress.currentStep) } : {}),
    done,
    pending,
    ...(progress.lastVerified ? { lastVerified: progress.lastVerified } : {}),
    steps: progress.steps,
    round: progress.round,
    hasDetails,
  }
}

/** Compact step/ratio trail shown on the live work line («2/4» or «4 pasos»). */
export function progressTrail(pv: ProgressView | null, rowCount: number, showStepCount: boolean): string {
  if (pv && pv.done.length > 0 && pv.pending.length > 0) return `${pv.done.length}/${pv.done.length + pv.pending.length}`
  const total = Math.max(rowCount, pv?.steps ?? 0)
  if (showStepCount || total >= 3) return tx('chat.nPasos', { n: total })
  return ''
}

export interface LineNow {
  /** What changes when the line says something else (a step, a note, the thinking): a new key is a new line. */
  key: string
  text: string
  state: StepState | 'thinking' | 'note'
  /** Quieter words after it: «no salió», «espera tu permiso». */
  note?: string
}

/**
 * What the line says right now, while the turn is at work: the step under way in a gerund («Leyendo kitco.com»),
 * or between steps what it said on the way or the last thing it did, in its own voice; «Pensando» before the first
 * step; «Espera tu permiso» while a card waits; the provider's retry as the line itself.
 */
export function liveLine(events: LineEvent[], { retries = 0, waiting = false, long = false, progress }: { retries?: number; waiting?: boolean; long?: boolean; progress?: TaskProgress } = {}): LineNow {
  const lines: LineNow[] = []
  let burst: StepRow[] = []
  let burstKey = ''
  const flush = () => {
    if (!burst.length) return
    const last = burst[burst.length - 1]!
    lines.push({ key: burstKey, text: burstLine(burst), state: last.state, note: rowNote(last) })
    burst = []
  }
  for (const e of events) {
    if ('note' in e) {
      flush()
      lines.push({ key: `n:${e.note.id}`, text: noteLine(e.note.text), state: 'note' })
      continue
    }
    const r = e.row
    const prev = burst[burst.length - 1]
    // The same step, finished, one after another: one line that counts them.
    if (prev && r.state === 'done' && prev.state === 'done' && prev.step.name === r.step.name) {
      burst.push(r)
      continue
    }
    flush()
    burst = [r]
    burstKey = `s${e.index}`
  }
  flush()
  const busy = events.some((e) => 'row' in e && (e.row.state === 'running' || e.row.state === 'waiting'))
  if (waiting && !lines.some((l) => l.state === 'waiting')) return { key: 'wait', text: tx('chat.esperaTuPermiso'), state: 'waiting' }
  if (retries > 0 && !busy) {
    return {
      key: `retry:${retries}`,
      text: retries >= 2 ? tx('chat.lineSlow') : tx('chat.lineReconnecting'),
      state: 'thinking',
      ...(retries >= 2 ? { note: tx('chat.reintentoN', { n: retries }) } : {}),
    }
  }
  const latest = lines[lines.length - 1]
  if (!busy && progress?.status === 'running' && progress.currentStep && (!latest || latest.state === 'done')) {
    return { key: `p:${progress.round}:${progress.currentStep}`, text: plainStep(progress.currentStep), state: 'running' }
  }
  return latest ?? { key: 't', text: long ? tx('chat.lineStillThinking') : tx('chat.pensando'), state: 'thinking' }
}

/** A kind of work, done `n` times, in the agent's own voice and without a capital: «busqué en la web», «leí 3 páginas». */
function said(kind: string, w: Words, n: number): string {
  if (kind.startsWith('tool:')) return `${lower(toolLabel(kind.slice(5)))}${n > 1 ? ` ${tx('chat.gramNTimes', { n })}` : ''}`
  return lower(mine(n > 1 && w.many ? w.many.replace('{n}', String(n)) : w.did).replace(/…$/, ''))
}

/** The kinds of work that show her something (a visual tool's, steps.ts `shownOf`): one after another, they share a verb. */
const SHOWN = new Set(['chart', 'table', 'slides', 'links', 'showimage', 'files', 'facts', 'weather', 'route', 'showcompare', 'showproof', 'showcalendar', 'showsteps', 'showchecklist', 'showtimeline', 'showcomparison', 'showtree', 'showdiagram', 'showquadrant', 'showfigures', 'mixed'])

/** A phrase of showing as its verb and its thing: «te preparé» and «un tablero», «showed you» and «a calendar». */
const VERB_THING = /^(.*?)\s((?:un|una|unos|unas|el|la|los|las|a|an|the|some|\d+)\s.+)$/u

/**
 * What was shown, one thing after another, is said with one verb, the first one's: «te preparé un tablero y una
 * gráfica», never «te preparé un tablero y preparé una gráfica». A phrase that does not part into a verb and its thing
 * is said whole, as it was.
 */
function shareVerb(parts: { kind: string; text: string }[]): string[] {
  const out: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const head = SHOWN.has(parts[i]!.kind) ? VERB_THING.exec(parts[i]!.text) : null
    const things = head ? [head[2]!] : []
    let j = i
    while (head && j + 1 < parts.length && SHOWN.has(parts[j + 1]!.kind)) {
      const next = VERB_THING.exec(parts[j + 1]!.text)
      if (!next) break
      things.push(next[2]!)
      j++
    }
    out.push(head && things.length > 1 ? `${head[1]} ${list(things)}` : parts[i]!.text)
    i = j
  }
  return out
}

export interface WorkSummary {
  /** «Busqué «precio del oro» y leí kitco.com», with a capital; '' when the turn took no steps. */
  text: string
  /** How many steps the turn took, whatever became of them. */
  count: number
  /** Something did not simply work out (failed, blocked, unconfirmed, only asked). */
  trouble: boolean
}

/**
 * The sentence over an answer once the turn is over. Only what happened is said as done: a step that only asked her
 * permission, that she refused, that failed, or that the server marked `blocked` / `unverified` is named as what it
 * was («pedí permiso», «un paso no salió», «un paso quedó bloqueado»), never as «usé…». Nor is a call that never
 * got its result, once the run is over: it «quedó sin terminar».
 */
export function workSummary(messages: Message[], { live = false, liveTools = [] }: { live?: boolean; liveTools?: string[] } = {}): WorkSummary {
  const outcome = new Map(messages.filter((m) => m.role === 'tool').map((m) => [m.toolCallId, m]))
  // A call with no result is under way only while the run is: once it is over, it was left unfinished.
  const stateOf = (c: { id: string; name: string }) => {
    const r = outcome.get(c.id)
    return stepState({ id: c.id, name: c.name, args: {}, result: r, pending: live && !r }, false)
  }
  const all = messages.flatMap((m) => m.toolCalls ?? [])
  const states = new Map(all.map((c) => [c.id, stateOf(c)]))
  const count = (state: StepState) => all.filter((c) => states.get(c.id) === state).length
  const calls = all.filter((c) => states.get(c.id) === 'done' || states.get(c.id) === 'running')
  const kinds = new Map<string, { w: Words; n: number }>()
  for (const [name, args, visual] of [...calls.map((c) => [c.name, c.arguments, outcome.get(c.id)?.visual] as const), ...liveTools.map((name) => [name, undefined, undefined] as const)]) {
    const [k, w] = words(name, args, visual)
    // What was shown is counted, not calls: a gallery of four is four pictures, a board of three charts three charts
    // (as its result carries them, whatever the list was called).
    kinds.set(k, { w, n: (kinds.get(k)?.n ?? 0) + (shownOf(name, args, visual)?.n ?? 1) })
  }
  const hosts = new Set<string>()
  for (const c of calls) {
    if (!READS.has(c.name)) continue
    const r = outcome.get(c.id)?.content
    const url = r?.match(/^# .*\n(https?:\/\/\S+)/)?.[1] ?? parseArgs(c.arguments).url
    const h = typeof url === 'string' ? hostOf(url) : undefined
    if (h) hosts.add(siteName(h))
  }
  // One search says what it looked for («busqué «precio del oro»»); several are counted.
  const searchCall = calls.find((c) => c.name === 'web_search' || c.name === 'web_reddit')
  const searchArgs = parseArgs(searchCall?.arguments ?? '')
  const query = clip(searchArgs.query ?? (searchArgs.subreddit ? `r/${String(searchArgs.subreddit).replace(/^r\//i, '')}` : undefined), 32)
  const done = shareVerb(
    [...kinds.entries()].map(([k, { w, n }]) => ({
      kind: k,
      text: k === 'read' && hosts.size ? tx('chat.sumLei', { site: [...hosts][0]!, more: hosts.size > 1 ? tx('chat.sumYMas', { n: hosts.size - 1 }) : '' }) : k === 'search' && n === 1 && query ? tx('chat.sumBusque', { query }) : said(k, w, n),
    })),
  )
  const failed = count('failed')
  const unfinished = count('stopped')
  const notDone = [
    ...(count('asked') ? [tx('chat.sumPediPermiso')] : []),
    ...(count('blocked') ? [tx('chat.sumBloqueado')] : []),
    ...(count('unverified') ? [tx('chat.sumSinConfirmar')] : []),
    ...(failed ? [failed === 1 ? tx('chat.sumUnPasoNoSalio') : tx('chat.sumPasosNoSalieron', { n: failed })] : []),
    ...(unfinished ? [unfinished === 1 ? tx('chat.sumSinTerminar') : tx('chat.sumPasosSinTerminar', { n: unfinished })] : []),
  ]
  // What went wrong is always said; what went well gives it the room it needs (three things at most in the line).
  const parts = [...done.slice(0, Math.max(1, 3 - notDone.length)), ...notDone.slice(0, 3)]
  return { text: capitalize(list(parts)), count: all.length + liveTools.length, trouble: notDone.length > 0 || count('declined') > 0 }
}

// ── The turn at a glance ─────────────────────────────────────────────────────────────────────────────────

/** A step that did not come out: it failed, something blocked it, or its result could not be confirmed. */
export const TROUBLED: ReadonlySet<StepState> = new Set<StepState>(['failed', 'blocked'])
/**
 * A step whose result could not be confirmed (tools/browser.ts afterAction: the page still loading after a click, or
 * not visibly changed): neither done nor failed. It is never drawn as done, nor in the warning ink of what did not come
 * out: most such steps worked, and Faro looks at the page again in the next one. The server's words for it are for the
 * model, not for her; her screen says only that it is not confirmed.
 */
export const UNSURE: ReadonlySet<StepState> = new Set<StepState>(['unverified'])
/** A step that waits for her: it asked her permission (and went on), or it stands until she answers. */
export const OWED: ReadonlySet<StepState> = new Set<StepState>(['waiting', 'asked'])

/**
 * What a turn's work is at a glance (chat/WorkLine.tsx): the kinds of thing it did, as small drawings; what did not
 * come out, each step said on its own so a failure is never folded away inside a sentence; and what waits for her.
 * Three things that are never drawn alike: progress, a result, and something only she can decide.
 */
export interface WorkGlance {
  /** The kinds of work that came out (or are under way), in the order they began: at most `max`. */
  kinds: StepKind[]
  troubles: StepRow[]
  owed: StepRow[]
  /** Steps she refused, a rule stopped, or that were left unfinished: said as a count, they are no failure. */
  dropped: number
}

export function workGlance(rows: readonly StepRow[], max = 3): WorkGlance {
  const kinds: StepKind[] = []
  const add = (r: StepRow) => {
    const kind = stepKind({ name: r.step.name, icon: r.view.icon })
    if (!kinds.includes(kind)) kinds.push(kind)
  }
  for (const r of rows) if (r.state === 'done' || r.state === 'running' || UNSURE.has(r.state)) add(r)
  // Nothing came out at all: the drawings say what it tried.
  if (!kinds.length) for (const r of rows) add(r)
  return {
    kinds: kinds.slice(0, max),
    troubles: rows.filter((r) => TROUBLED.has(r.state)),
    owed: rows.filter((r) => OWED.has(r.state)),
    dropped: rows.filter((r) => r.state === 'declined' || r.state === 'stopped').length,
  }
}

/** One line of a turn's list of steps: something it said on the way, or a step — several of the same one, done one after another, as one. */
export type WorkEntry = { key: string; note: { id: string; text: string } } | { key: string; rows: StepRow[] }

/**
 * A turn's notes and steps as its list shows them: in the order they happened, and a run of the same step done one
 * after another (twelve clicks on a page) as one line that counts them (`burstLine`), never twelve lines.
 */
export function workEntries(events: readonly LineEvent[]): WorkEntry[] {
  const out: WorkEntry[] = []
  for (const e of events) {
    if ('note' in e) {
      out.push({ key: `n:${e.note.id}`, note: e.note })
      continue
    }
    const last = out[out.length - 1]
    const prev = last && 'rows' in last ? last.rows[last.rows.length - 1] : undefined
    if (last && 'rows' in last && prev && prev.state === 'done' && e.row.state === 'done' && prev.step.name === e.row.step.name) last.rows.push(e.row)
    else out.push({ key: `s:${e.index}`, rows: [e.row] })
  }
  return out
}

/** The state an entry of steps is in: its last step's (a run is only ever of finished ones). */
export const entryState = (rows: readonly StepRow[]): StepState => rows[rows.length - 1]!.state

/**
 * While it works, each thing it does is a line of its own, in the order it happened, the one under way among them: the
 * last `max`, and `earlier`, how many came before those (one tap shows them all). A long task keeps its newest lines in
 * sight instead of growing down the page.
 */
export function workRows(entries: readonly WorkEntry[], max = 5): { shown: WorkEntry[]; earlier: number } {
  const shown = entries.slice(-max)
  return { shown, earlier: entries.length - shown.length }
}

/**
 * What the line says while Faro thinks between its steps, by how long nothing has happened (`quietMs`): reading her
 * message, thinking, taking its time; once it has done something, putting the answer together; and past twenty
 * seconds, that it is still at it.
 */
export function thinkingWords(quietMs: number, afterSteps: boolean): string {
  if (quietMs >= 20_000) return tx('chat.lineStillThinking')
  if (afterSteps) return tx('chat.preparandoRespuesta')
  if (quietMs < 1_400) return tx('chat.leyendoTuMensaje')
  return quietMs < 7_000 ? tx('chat.pensando') : tx('chat.pensandoConCalma')
}

/**
 * A system's own error code in brackets where a sentence ends («(ECONNRESET).», «(EAI_AGAIN)», «(UND_ERR_SOCKET)»): it
 * says nothing to her, the words before it do. A name in capitals there («(BBVA)», «(NVDA)») is hers to read and stays.
 */
const SYSTEM_CODE = /\s*\((?:E(?:CONN(?:RESET|REFUSED|ABORTED)|NOTFOUND|TIMEDOUT|PIPE|HOSTUNREACH|NETUNREACH|NETDOWN|PROTO|CANCELED|ACCES|PERM|NOENT)|EAI_[A-Z]+|(?:UND_)?ERR_[A-Z0-9_]+|ABORT_ERR)\)(?=[.!…]*(?:\s|$))/g

/**
 * Why a step did not come out, in the words of its own receipt: one sentence, for the line that says it failed. Only
 * for Faro's own tools, whose receipts Faro writes; what a connector or a plugin answers is outside text and is never
 * quoted here (the line then says only that it did not work).
 */
export function rowWhy(r: StepRow): string | undefined {
  if (!TROUBLED.has(r.state) || /^(mcp|plugin)__/.test(r.step.name)) return undefined
  const said = (r.step.result?.content ?? '').replace(/^No pude completar este paso\.\s*/, '').replace(/^Error:\s*/, '').trim()
  // The code goes before the sentence is cleaned of marks: that would take the underscores out of «EAI_AGAIN».
  const why = noteLine(said.replace(SYSTEM_CODE, ''), 120).replace(/[.!…]+$/, '')
  return why || undefined
}

/** How long a step took, when it is worth saying (two seconds or more and under an hour). */
export function stepTook(r: StepRow): number | undefined {
  if (r.start === undefined || r.end === undefined) return undefined
  const ms = r.end - r.start
  return ms >= 2000 && ms < 3_600_000 ? ms : undefined
}
