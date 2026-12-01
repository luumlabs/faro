import type { App } from '../app.ts'
import type { Db } from '../db.ts'
import { describeSchedule, type DigestItem, type Schedule } from './basics.ts'
import { containedIn, terms } from '../memory/memory.ts'
import { dayOf, fromMinutes } from './rhythm.ts'
import { id, now, UserError } from '../util.ts'
import { say, sayAll } from '../i18n/index.ts'

/*
 * Routines Faro proposes on its own (docs/proactividad-v2.md §5; docs/profundidad/02-proactividad.md A8). Proposing
 * is cheap and annoying, so the guardrails live here, in code: Faro only proposes what the person asked for herself on
 * ≥ 3 different days at a similar hour (read from her own messages, not from what a model claims), at most one
 * proposal a week, and a subject proposed once is never proposed again — a «No» is final, and so is a question she
 * let expire.
 * Her requests are grouped by what she wants, not by her exact words: «¿qué tiempo va a hacer hoy?», «va a llover hoy
 * en madrid?» and «necesito paraguas hoy?» are one daily wish (INTENTS); other requests group by shared key words.
 * Code decides when a proposal may be made: in her chat, right after Faro answered the third one (vigia.ts,
 * proposeAfterTurn). The model writes it, its question and its buttons (ROUTINE_PROMPT), or sees none worth making; each
 * button says what it schedules (rutina), so what she taps is never read from its words.
 * Also: routines whose notices nobody reads for two weeks are paused, and the digest says so.
 */

export const MIN_DAYS = 3
const WINDOW_DAYS = 21
/** How close in time of day two requests must be to be "the same routine". */
const HOUR_SPREAD_MIN = 90
export const PROPOSAL_EVERY_DAYS = 7
const SIMILAR = 0.6
export const UNWATCHED_DAYS = 14

/**
 * The daily wishes people ask an assistant for, by the words that name them (accent-free word starts). A request
 * naming one of these is that wish, whatever else it says; two requests with the same wish are the same routine.
 */
const INTENTS: Record<string, string[]> = {
  tiempo: ['tiempo', 'clima', 'llov', 'lluv', 'llue', 'paragua', 'temperatura', 'grados', 'pronostic', 'prevision', 'frio', 'calor', 'nublad', 'abrigo', 'weather'],
  correo: ['correo', 'email', 'mail', 'gmail', 'bandeja', 'inbox'],
  agenda: ['agenda', 'calendario', 'cita', 'reunion', 'evento'],
  noticias: ['noticia', 'titular', 'prensa', 'periodico', 'news'],
  trafico: ['trafico', 'atasco', 'trayecto', 'carretera'],
  gastos: ['gasto', 'gaste', 'saldo', 'movimiento', 'presupuesto'],
  pendientes: ['pendiente', 'tarea', 'recordatorio'],
  bolsa: ['bolsa', 'cotizacion', 'bitcoin', 'cripto', 'ibex', 'nasdaq'],
}
/** Words that say how she asks, not what: never part of what a routine is remembered by. */
const FILLER = new Set('hoy dime mira revisa revisar necesito algo algun alguno alguna tengo hace hacer porfa favor puedes podrias quiero saber manana tarde noche ahora importante importantes urgente urgentes nuevo nuevos'.split(' '))

/** The daily wishes a request names (none for most messages). */
export function intentsOf(words: string[]): string[] {
  return Object.entries(INTENTS)
    .filter(([, starts]) => words.some((w) => starts.some((s) => w.startsWith(s))))
    .map(([name]) => name)
}

/** Two requests are the same routine: the same daily wish, or (naming none) mostly the same key words. */
function sameWish(a: { words: string[]; intents: string[] }, b: { words: string[]; intents: string[] }): boolean {
  if (a.intents.length && b.intents.length) return a.intents.some((i) => b.intents.includes(i))
  if (a.intents.length || b.intents.length) return false
  return similar(a.words, b.words)
}

export interface RoutineCandidate {
  /** The key words her requests share (the wish first, when there is one): what a proposal is remembered by. */
  signature: string
  /** One of her requests, as she wrote it (the latest). */
  example: string
  /** When to run it: a little before she usually asks. */
  time: string
  /** When she usually asks (HH:MM). */
  typical: string
  weekdaysOnly: boolean
  days: string[]
  count: number
  /** When she last asked (ISO): a proposal is made right after the request that completes it. */
  lastAt: string
}

/** What an ask carries when it proposes a routine (asks.routine). */
export interface RoutineSpec {
  signature: string
  title: string
  time: string
  instructions: string
  proposalId: string
}

const minutesOf = (d: Date) => d.getHours() * 60 + d.getMinutes()
const circular = (a: number, b: number) => Math.min(Math.abs(a - b), 1440 - Math.abs(a - b))
const similar = (a: string[], b: string[]) => a.length > 0 && b.length > 0 && Math.max(containedIn(a, b), containedIn(b, a)) >= SIMILAR

/** Short requests she made on ≥ MIN_DAYS different days at a similar hour, in the last three weeks. */
export function repeatedRequests(db: Db, at = new Date()): RoutineCandidate[] {
  const since = new Date(at.getTime() - WINDOW_DAYS * 86_400_000).toISOString()
  const rows = db.all<{ content: string; created_at: string }>(
    `SELECT m.content, m.created_at FROM messages m JOIN conversations c ON c.id = m.conversation_id
     WHERE m.role = 'user' AND m.hidden = 0 AND m.source IN ('mac', 'iphone') AND c.kind = 'chat' AND c.incognito = 0
       AND m.created_at >= ? AND m.created_at <= ? ORDER BY m.seq DESC LIMIT 3000`,
    since,
    at.toISOString(),
  ).reverse() // the newest 3,000 (her latest request is always among them), read oldest first
  const clusters: { words: string[]; intents: string[]; items: { at: Date; text: string; iso: string }[]; minutes: number[] }[] = []
  for (const r of rows) {
    const text = r.content.replace(/\s+/g, ' ').trim()
    const words = terms(text)
    const intents = intentsOf(words)
    // A routine is a short request; a long message is a conversation.
    if ((words.length < 2 && !intents.length) || words.length > 25 || text.length > 300) continue
    const when = new Date(r.created_at)
    const m = minutesOf(when)
    // The hour first: it is a subtraction, the words are set lookups.
    const home = clusters.find((c) => circular(m, c.minutes[0]!) <= HOUR_SPREAD_MIN && sameWish({ words, intents }, c))
    if (home) {
      home.items.push({ at: when, text, iso: r.created_at })
      home.minutes.push(m)
    } else clusters.push({ words, intents, items: [{ at: when, text, iso: r.created_at }], minutes: [m] })
  }
  const out: RoutineCandidate[] = []
  for (const c of clusters) {
    const days = [...new Set(c.items.map((i) => dayOf(i.at)))]
    if (days.length < MIN_DAYS) continue
    const counts = new Map<string, number>()
    for (const i of c.items) for (const w of new Set(terms(i.text))) counts.set(w, (counts.get(w) ?? 0) + 1)
    const wish = c.intents[0]
    const starts = wish ? INTENTS[wish]! : []
    let shared = [...counts]
      .filter(([w, n]) => n >= Math.ceil(c.items.length / 2) && !FILLER.has(w) && !starts.some((s) => w.startsWith(s)))
      .map(([w]) => w)
      .sort()
    if (wish) shared = [wish, ...shared.slice(0, 2)]
    else if (shared.length < 2) shared = c.words.filter((w) => !FILLER.has(w)).sort()
    const sorted = [...c.minutes].sort((a, b) => a - b)
    const typical = sorted[Math.floor(sorted.length / 2)]!
    out.push({
      signature: shared.slice(0, 6).join(' '),
      example: c.items.at(-1)!.text.slice(0, 160),
      // Ready a little before she usually asks.
      time: fromMinutes(Math.floor((typical - 10) / 15) * 15),
      typical: fromMinutes(typical),
      weekdaysOnly: c.items.every((i) => i.at.getDay() >= 1 && i.at.getDay() <= 5),
      days,
      count: c.items.length,
      lastAt: c.items.at(-1)!.iso,
    })
  }
  return out.sort((a, b) => b.days.length - a.days.length)
}

interface ProposalRow {
  id: string
  signature: string
  status: string
  created_at: string
}

const proposals = (db: Db) => db.all<ProposalRow>('SELECT id, signature, status, created_at FROM automation_proposals ORDER BY created_at DESC')

/** A proposal made in the last week: no other one until it is a week old. */
function recentProposal(db: Db, at: Date): ProposalRow | undefined {
  const since = new Date(at.getTime() - PROPOSAL_EVERY_DAYS * 86_400_000).toISOString()
  return proposals(db).find((p) => p.created_at >= since)
}

/** Earlier proposals of the same routine, whatever she answered. */
function proposedBefore(db: Db, signature: string): ProposalRow | undefined {
  const words = signature.split(' ')
  return proposals(db).find((p) => similar(words, p.signature.split(' ')))
}

/** Something already scheduled that does this. */
function alreadyScheduled(app: Pick<App, 'tasks'>, c: RoutineCandidate): boolean {
  const words = c.signature.split(' ')
  return app.tasks.list().some((t) => t.enabled && t.schedule.type !== 'once' && containedIn(words, terms(`${t.title} ${t.instructions}`)) >= 0.6)
}

/** The routine Faro could propose now, if any: guardrails already applied. */
export function proposable(app: Pick<App, 'db' | 'tasks'>, at = new Date()): RoutineCandidate | null {
  if (recentProposal(app.db, at)) return null
  return repeatedRequests(app.db, at).find((c) => !proposedBefore(app.db, c.signature) && !alreadyScheduled(app, c)) ?? null
}

/** The routine her request at `lastAt` just completed (it is the latest of ≥ 3 days), if Faro may propose it. */
export function proposableFor(app: Pick<App, 'db' | 'tasks'>, lastAt: string, at = new Date()): RoutineCandidate | null {
  if (recentProposal(app.db, at)) return null
  const c = repeatedRequests(app.db, at).find((x) => x.lastAt === lastAt)
  return c && !proposedBefore(app.db, c.signature) && !alreadyScheduled(app, c) ? c : null
}

/**
 * The wishes the model was asked to write a routine for, and when. Whatever it answered (a card, none worth making, a
 * card that did not hold), the same wish does not wake it again for a week, however often she asks.
 */
const ROUTINE_ASKED = 'automations.routineAskedFor'
type Asked = { signature: string; at: string }

function askedFor(db: Db, at: Date): Asked[] {
  const since = at.getTime() - PROPOSAL_EVERY_DAYS * 86_400_000
  const v = db.setting<unknown>(ROUTINE_ASKED, [])
  return (Array.isArray(v) ? v : []).filter((a): a is Asked => typeof a?.signature === 'string' && typeof a?.at === 'string' && Date.parse(a.at) > since)
}

/** The model was asked about this wish (or one like it) in the last week. */
export function askedLately(db: Db, signature: string, at = new Date()): boolean {
  const words = signature.split(' ')
  return askedFor(db, at).some((a) => similar(words, a.signature.split(' ')))
}

/** The model is about to be asked about this wish. */
export function noteAsked(db: Db, signature: string, at = new Date()) {
  db.setSetting(ROUTINE_ASKED, [...askedFor(db, at), { signature, at: at.toISOString() }])
}

/**
 * An agent wants to propose a routine: allowed only if her own messages show it (≥ 3 days at a similar hour), no
 * routine was proposed this week and this one never was. Throws a UserError the agent reads.
 */
export function checkRoutine(app: Pick<App, 'db' | 'tasks'>, spec: { titulo?: unknown; instrucciones?: unknown }, at = new Date()): RoutineCandidate {
  const recent = recentProposal(app.db, at)
  if (recent) throw new UserError('Ya le propusiste una rutina esta semana: como mucho una por semana. No la propongas ahora.')
  const words = terms(`${typeof spec.titulo === 'string' ? spec.titulo : ''} ${typeof spec.instrucciones === 'string' ? spec.instrucciones : ''}`)
  const wishes = intentsOf(words)
  // The same wish («Resumen del tiempo» for her «¿va a llover hoy?»), or most of the key words of her requests.
  const match = repeatedRequests(app.db, at).find((c) => (wishes.length ? wishes.includes(c.signature.split(' ')[0]!) : containedIn(c.signature.split(' '), words) >= 0.5))
  if (!match) throw new UserError(`Solo propón una rutina cuando tu persona te haya pedido lo mismo al menos ${MIN_DAYS} días a horas parecidas; no lo veo en sus mensajes.`)
  const before = proposedBefore(app.db, match.signature)
  if (before) throw new UserError(before.status === 'declined' ? 'Ya te dijo que no a esta rutina: no se la vuelvas a proponer.' : 'Ya le propusiste esta rutina: no se la vuelvas a proponer.')
  if (alreadyScheduled(app, match)) throw new UserError('Ya hay una rutina que hace esto.')
  return match
}

/** What a button of a routine proposal schedules if she taps it (its `rutina`): every day, weekdays, or nothing. */
const ROUTINE_CHOICE = { cada_dia: 'daily', entre_semana: 'weekdays', no: 'no' } as const
export const ROUTINE_CHOICES = Object.keys(ROUTINE_CHOICE) as (keyof typeof ROUTINE_CHOICE)[]
export function routineChoice(value: unknown): (typeof ROUTINE_CHOICE)[keyof typeof ROUTINE_CHOICE] | undefined {
  return typeof value === 'string' && Object.hasOwn(ROUTINE_CHOICE, value) ? ROUTINE_CHOICE[value as keyof typeof ROUTINE_CHOICE] : undefined
}

/** What the model is asked when her requests make a routine: write the card, or say it would not help. */
export const ROUTINE_PROMPT = `Tu persona te pide lo mismo varios días a horas parecidas. Si le vendría bien que se lo prepares tú, escribe la pregunta que verá en su chat; si no, responde {"nada": true}.

Responde SOLO con JSON:
{"pregunta":"…","por_que":"…","opciones":[{"etiqueta":"…","entonces":"…","rutina":"cada_dia"}],"recomendada":1}
- opciones: 2–4; entonces, qué harás si la toca; rutina, qué programa Faro (cada_dia, entre_semana o no); sin rutina, solo te llega su elección.`

/** The facts of her requests the model writes the proposal from. */
export function routineFacts(c: RoutineCandidate): string {
  return `Te lo ha pedido ${c.days.length} días, hacia las ${c.typical}${c.weekdaysOnly ? ', siempre entre semana' : ''}. La última vez: «${c.example}».\nFaro lo prepararía a las ${c.time}.`
}

/** Remembers a proposal (after its question was stored): what the weekly limit and «never again» read. */
export function recordProposal(db: Db, input: { id?: string; signature: string; title: string; agentId: string; askId: string }): string {
  const proposalId = input.id ?? id('aut')
  db.insert('automation_proposals', { id: proposalId, signature: input.signature, title: input.title.slice(0, 140), agent_id: input.agentId, ask_id: input.askId, status: 'proposed', created_at: now() })
  return proposalId
}

export function closeProposal(db: Db, proposalId: string, status: 'accepted' | 'declined' | 'answered' | 'expired' | 'withdrawn') {
  db.run("UPDATE automation_proposals SET status = ?, answered_at = ? WHERE id = ? AND status = 'proposed'", status, now(), proposalId)
}

/**
 * Her answer to a routine proposal (the button she tapped, or null for her own words); returns what the agent hears.
 * What a button schedules is its id (routine-daily…). Only a card from before those ids (`legacy`) is read by its
 * label, which Faro wrote then in one of its languages.
 */
export function answerRoutine(app: Pick<App, 'db' | 'tasks' | 'activity'>, input: { agentId: string; routine: RoutineSpec; optionId?: string; label: string | null; then?: string; legacy?: boolean }): string {
  const r = input.routine
  const choice = input.optionId?.startsWith('routine-') ? input.optionId.slice('routine-'.length) : input.legacy ? (['daily', 'weekdays', 'no'] as const).find((k) => sayAll(`automations.${k}`).includes(input.label ?? '')) : undefined
  if (choice === 'daily' || choice === 'weekdays') {
    const schedule: Schedule = { type: 'daily', time: r.time, ...(choice === 'weekdays' ? { days: [1, 2, 3, 4, 5] } : {}) }
    const task = app.tasks.create({ agentId: input.agentId, title: r.title, instructions: r.instructions, schedule, createdBy: 'user' })
    closeProposal(app.db, r.proposalId, 'accepted')
    app.activity.add(input.agentId, 'task', say('automations.programoTitle', { title: task.title }), { taskId: task.id, routine: true })
    return `Ya quedó programada la rutina «${r.title}» (${describeSchedule(schedule)}). Díselo en una línea; no hace falta que hagas nada más.`
  }
  if (choice === 'no') {
    closeProposal(app.db, r.proposalId, 'declined')
    return 'No programes nada y no vuelvas a proponérselo. Si quieres, responde solo con una palabra.'
  }
  closeProposal(app.db, r.proposalId, 'answered')
  // A button that schedules nothing is what the agent said it would do then.
  return input.then ?? 'Haz lo que pide; si quiere la rutina con otro horario, prográmala con task_schedule.'
}

/**
 * Routines nobody looks at: recurring tasks (not the morning brief) older than two weeks whose last ≥ 3 notices of
 * the last two weeks are all unread and unseen. They are paused, and the digest says so.
 */
export function pauseUnwatchedRoutines(app: Pick<App, 'db' | 'tasks' | 'activity'>, at = new Date()): DigestItem[] {
  const since = new Date(at.getTime() - UNWATCHED_DAYS * 86_400_000).toISOString()
  const brief = app.db.setting<string | null>('morningBrief.taskId', null)
  const out: DigestItem[] = []
  for (const t of app.tasks.list()) {
    if (!t.enabled || t.schedule.type === 'once' || t.id === brief || !t.conversationId || t.createdAt > since) continue
    const notes = app.db.all<{ read: number; seen_at: string | null }>("SELECT read, seen_at FROM notifications WHERE conversation_id = ? AND created_at >= ? AND kind IN ('notice', 'ask')", t.conversationId, since)
    if (notes.length < 3 || notes.some((n) => n.read || n.seen_at)) continue
    app.tasks.update(t.id, { enabled: false })
    app.activity.add(t.agentId, 'task', say('automations.pausoTitleNadieMirabaSus', { title: t.title }), { taskId: t.id, paused: 'unwatched' })
    out.push({ kind: 'routine', id: t.id, title: say('automations.pausedRoutine', { title: t.title }) })
  }
  return out
}
