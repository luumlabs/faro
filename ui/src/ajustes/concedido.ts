import type { CollaborationPermission, CollaborationStatus } from '../../../shared/collaboration.ts'
import { visible } from '../components/approval-words.ts'
import { readableCollaborationPermission } from '../components/collaboration-model.ts'
import { clock, dayMonth, H24, list, money, weekday } from '../fmt.ts'
import { t, type Key } from '../i18n/index.ts'
import { agentMark } from '../components/agent-mark.ts'
import type { MarkRef } from '../finanzas/marks.ts'

/*
 * Lo que ella concedió y sigue en pie, cada cosa como una frase de Faro con su «Quitar»: quién puede consultar a
 * quién entre sus agentes, lo que Faro hace con horario, lo que se apuntó para volver a mirar y sus otros agentes.
 * Aquí se decide qué se enseña, con qué palabras y a qué ruta va cada «Quitar»; sin React y sin DOM
 * (ui/test/concedido.test.ts).
 *
 * Los nombres, los títulos y los motivos los escribió un agente (o vienen de fuera): son texto, recortado y con las
 * marcas invisibles a la vista. Lo que no sé leer se enseña igual, como algo que no sé leer: nunca se esconde un
 * permiso que sigue vivo.
 */

/** Texto de fuera en una línea: sin saltos, con lo invisible a la vista y recortado. */
export function brief(text: unknown, max = 120): string {
  const s = visible(typeof text === 'string' ? text : '')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s
}

// ── Quién es quién ──

export interface Known {
  id: string
  name: string
  role: string
  tagline?: string
  /** Su emblema (agents.glyph). */
  glyph?: string
}

interface Who {
  name: string
  /** El agente principal: Faro, que habla en primera persona. */
  me: boolean
}

/**
 * Un agente por su id. Uno que ya no está en el equipo no es nadie: lo suyo no se enseña (el servidor tampoco lo
 * deja usar). `fallback` solo vale mientras la lista de agentes no ha llegado.
 */
function who(agents: Known[], id: string, fallback?: { name?: string; role?: string }): Who | null {
  const a = agents.find((x) => x.id === id)
  if (a) return { name: brief(a.name, 40), me: a.role === 'main' }
  if (!agents.length && fallback?.name) return { name: brief(fallback.name, 40), me: fallback.role === 'main' }
  return null
}

// ── «Puedo consultar a Ana» · «Ana puede consultarme» · «Ana no puede consultar a Luis» ──

type Deed = 'ask' | 'task' | 'read' | 'write' | 'board' | 'all'
const DEED: Record<Deed, { other: Key; me: Key }> = {
  ask: { other: 'concedido.consultarA', me: 'concedido.consultarMe' },
  task: { other: 'concedido.encargarA', me: 'concedido.encargarMe' },
  read: { other: 'concedido.leerA', me: 'concedido.leerMe' },
  write: { other: 'concedido.escribirA', me: 'concedido.escribirMe' },
  board: { other: 'concedido.tableroA', me: 'concedido.tableroMe' },
  all: { other: 'concedido.todoA', me: 'concedido.todoMe' },
}

function reach(from: Who, to: Who, deed: Deed, not = false): string {
  const que = to.me ? t(DEED[deed].me) : t(DEED[deed].other, { name: to.name })
  if (from.me) return t(not ? 'concedido.noPuedo' : 'concedido.puedo', { que })
  return t(not ? 'concedido.noPuede' : 'concedido.puede', { name: from.name, que })
}

/** «… hasta que lo quites.» · «… hasta el 2 de diciembre.» */
function until(que: string, expiresAt: string | null | undefined): string {
  const at = expiresAt ? new Date(expiresAt) : null
  return at && Number.isFinite(at.getTime()) ? t('concedido.hastaElDia', { que, day: dayMonth(at) }) : t('concedido.hastaQueQuites', { que })
}

// ── Las filas ──

export type RowKind = 'collab' | 'between' | 'open' | 'suggestion' | 'routine' | 'check' | 'agent'

export interface Row {
  kind: RowKind
  id: string
  /** La frase. */
  line: string
  /** Una línea más, tenue: para qué, cuándo toca, quién lo hace. */
  detail: string
  /** Un agente (o uno que le propuse): su emblema, dibujado junto a la línea. */
  mark?: MarkRef
}

/**
 * A qué ruta va el «Quitar» (o el «Cancelar», o el «No, gracias») de una fila. Ninguna pide prueba fuerte: todas le quitan
 * mano a Faro.
 */
export function removal(row: Pick<Row, 'kind' | 'id'>): { method: 'post' | 'del'; path: string; body?: Record<string, string> } {
  const id = encodeURIComponent(row.id)
  switch (row.kind) {
    case 'collab':
      return { method: 'post', path: `/api/collaboration-grants/${id}/revoke` }
    case 'open':
      return { method: 'post', path: `/api/collaborations/${id}/cancel` }
    // Un agente que le propuse: su «No, gracias», el mismo que en su tarjeta (para siempre en ese tema).
    case 'suggestion':
      return { method: 'post', path: `/api/asks/${id}/answer`, body: { option: 'agent-no' } }
    case 'between':
      return { method: 'del', path: `/api/grants/${id}` }
    case 'routine':
      return { method: 'del', path: `/api/tasks/${id}` }
    case 'check':
      return { method: 'del', path: `/api/checks/${id}` }
    case 'agent':
      return { method: 'del', path: `/api/agents/${id}` }
  }
}

// ── 1. Permisos entre sus agentes que duran ──

/** Un permiso de colaboración que ella aprobó para más de una vez (GET /api/collaboration-grants). */
export interface CollabGrant {
  id: string
  revokedAt?: string | null
  permission?: CollaborationPermission
}

/** Sigue en pie: ni quitado ni caducado. Uno que no sé leer cuenta como vivo. */
export function collabLive(g: CollabGrant, now = Date.now()): boolean {
  if (g.revokedAt) return false
  const d = g.permission?.duration
  return !(d?.kind === 'until' && Date.parse(d.expiresAt) <= now)
}

function collabRow(g: CollabGrant, agents: Known[]): Row | null {
  const p = g.permission
  if (!readableCollaborationPermission(p)) return { kind: 'collab', id: g.id, line: t('concedido.permisoIlegible'), detail: '' }
  const from = who(agents, p.requester.id, p.requester)
  const to = who(agents, p.recipient.id, p.recipient)
  if (!from || !to) return null
  const que = reach(from, to, p.operation === 'task' ? 'task' : 'ask')
  const line = p.duration.kind === 'once' ? t('concedido.sinMas', { que }) : until(que, p.duration.kind === 'until' ? p.duration.expiresAt : null)
  return { kind: 'collab', id: g.id, line, detail: brief(p.purpose) }
}

/** Un paso que ella abrió (o cerró) entre dos agentes (GET /api/grants). */
export interface AgentGrant {
  id: string
  /** De quién son las cosas. */
  ownerAgentId: string
  /** Quién llega a ellas. */
  peerAgentId: string
  scope: string
  mode: string
  tags?: string[]
  expiresAt?: string | null
}

export const betweenLive = (g: AgentGrant, now = Date.now()) => !g.expiresAt || !(Date.parse(g.expiresAt) <= now)

function betweenRow(g: AgentGrant, agents: Known[]): Row | null {
  const from = who(agents, g.peerAgentId)
  const to = who(agents, g.ownerAgentId)
  if (!from || !to) return null
  const writes = g.mode === 'write' || g.mode === 'readwrite'
  // Un ámbito que no conozco se dice como el más ancho: mejor de más que de menos.
  const deed: Deed = g.scope === 'ask' ? 'ask' : g.scope === 'task' ? 'task' : g.scope === 'memory' ? (writes ? 'write' : 'read') : g.scope === 'board' ? 'board' : 'all'
  const tags = (g.tags ?? []).map((x) => brief(x, 30)).filter(Boolean)
  return {
    kind: 'between',
    id: g.id,
    line: until(reach(from, to, deed, g.mode === 'none'), g.expiresAt),
    detail: g.scope === 'memory' && g.mode !== 'none' && tags.length ? t('concedido.soloDe', { temas: list(tags) }) : '',
  }
}

// ── Una consulta o un encargo que sigue en marcha ──

const OPEN: Record<string, Key | null> = {
  pending_permission: 'concedido.esperaPermiso',
  pending_connection: 'concedido.esperaConexion',
  queued: 'concedido.enCola',
  running: null,
}

/** Todavía se puede cancelar: espera algo o está en ello. */
export const collabOpen = (c: Pick<CollaborationStatus, 'state'>) => Object.hasOwn(OPEN, c.state)

function openRow(c: CollaborationStatus, agents: Known[]): Row | null {
  const from = who(agents, c.requester?.id, c.requester)
  const to = who(agents, c.recipient?.id, c.recipient)
  if (!from || !to) return null
  const task = c.operation === 'task'
  const state = OPEN[c.state]
  let line: string
  if (state) {
    // Todavía no ha empezado: se dice lo que quiere hacer, no que lo está haciendo.
    const que = to.me ? t(DEED[task ? 'task' : 'ask'].me) : t(DEED[task ? 'task' : 'ask'].other, { name: to.name })
    line = from.me ? t('concedido.quiero', { que }) : t('concedido.quiere', { name: from.name, que })
  } else if (from.me) line = t(task ? 'concedido.encargando' : 'concedido.consultando', { name: to.name })
  else if (to.me) line = t(task ? 'concedido.meEncarga' : 'concedido.meConsulta', { name: from.name })
  else line = t(task ? 'concedido.encargaOtro' : 'concedido.consultaOtro', { a: from.name, b: to.name })
  return { kind: 'open', id: c.id, line, detail: [state ? t(state) : '', brief(c.purpose)].filter(Boolean).join(' ') }
}

// ── Un agente que le propuse y espera su respuesta ──

/** Lo que se enseña de un agente propuesto (de una pregunta abierta con agentSuggestion). */
export interface Suggested {
  askId: string
  name: string
  theme: string
  /** Un tema delicado: no se nombra. */
  delicate: boolean
  glyph?: string
}

function suggestionRow(s: Suggested): Row {
  const name = brief(s.name, 40)
  return {
    kind: 'suggestion',
    id: s.askId,
    line: s.delicate || !brief(s.theme) ? t('concedido.propuseSolo', { name }) : t('concedido.propuseA', { name, tema: brief(s.theme, 60) }),
    detail: t('concedido.esperaRespuesta'),
    mark: agentMark(s.glyph),
  }
}

// ── 2. Lo que hace con horario ──

export type Schedule = { type: 'once'; at: string } | { type: 'interval'; minutes: number } | { type: 'daily'; time: string; days?: number[] } | { type: 'watch'; command: string; minutes: number }

export interface Routine {
  id: string
  agentId: string
  title: string
  schedule: Schedule
  nextRunAt: string | null
  enabled: boolean
}

const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()

/** «a las 9:00» · «a la 1:00». */
function atHour(at: Date): string {
  return t('concedido.aLas', { n: H24 ? at.getHours() : at.getHours() % 12 || 12, hora: clock(at) })
}

/** Un momento, en palabras: «hoy a las 21:00» · «mañana a las 9:00» · «el lunes a las 9:00» · «el 2 de diciembre a las 9:00». */
export function whenWords(at: Date | string, now = new Date()): string {
  const d = new Date(at)
  if (!Number.isFinite(d.getTime())) return ''
  const hora = atHour(d)
  const days = Math.round((midnight(d) - midnight(now)) / 86_400_000)
  if (days === 0) return t('concedido.hoy', { hora })
  if (days === 1) return t('concedido.manana', { hora })
  return t('concedido.elDia', { dia: days > 1 && days < 7 ? weekday(d) : dayMonth(d), hora })
}

/** El día de la semana por su número (1 = lunes … 7 = domingo). */
const dayName = (iso: number) => weekday(new Date(2024, 0, iso))

/** Un horario, en palabras: «Cada lunes a las 9:00» · «De lunes a viernes a las 8:30» · «Cada 2 horas» · «Una vez, mañana a las 9:00». */
export function scheduleWords(s: Schedule | null | undefined, now = new Date()): string {
  if (s?.type === 'once') {
    const cuando = whenWords(s.at, now)
    return cuando ? t('concedido.unaVez', { cuando }) : ''
  }
  if (s?.type === 'interval' || s?.type === 'watch') {
    const m = Math.round(Number(s.minutes))
    if (!Number.isFinite(m) || m < 1) return ''
    const cada = m % 1440 === 0 ? t('concedido.cadaNDias', { n: m / 1440 }) : m % 60 === 0 ? t('concedido.cadaHoras', { n: m / 60 }) : t('concedido.cadaMinutos', { n: m })
    // Una vigilancia no corre por el reloj: mira cada tanto y solo despierta a Faro cuando sale algo nuevo.
    return s.type === 'watch' ? t('concedido.cuandoCambie', { cada: cada.charAt(0).toLowerCase() + cada.slice(1) }) : cada
  }
  if (s?.type !== 'daily') return ''
  const time = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(typeof s.time === 'string' ? s.time : '')
  if (!time) return ''
  const hora = atHour(new Date(2024, 0, 1, Number(time[1]), Number(time[2])))
  const days = [...new Set((Array.isArray(s.days) ? s.days : []).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))].sort((a, b) => a - b)
  if (!days.length || days.length === 7) return t('concedido.cadaDia', { hora })
  const first = days[0]!
  const last = days[days.length - 1]!
  if (days.length >= 3 && last - first === days.length - 1) return t('concedido.deA', { desde: dayName(first), hasta: dayName(last), hora })
  return t('concedido.cadaDias', { dias: list(days.map(dayName)), hora })
}

/** «Lo hace Ana.», cuando no es Faro. */
function doneBy(agents: Known[], agentId: string): string {
  const a = who(agents, agentId)
  return a && !a.me ? t('concedido.loHace', { name: a.name }) : ''
}

function routineRow(r: Routine, agents: Known[], now: Date): Row {
  const cuando = scheduleWords(r.schedule, now)
  const que = brief(r.title, 100)
  // Una vigilancia no tiene «próxima»: su siguiente mirada no es una ejecución. Lo que sí se le enseña es qué mira.
  const watch = r.schedule?.type === 'watch' ? r.schedule : undefined
  const next = r.schedule?.type !== 'once' && !watch && r.nextRunAt ? whenWords(r.nextRunAt, now) : ''
  return {
    kind: 'routine',
    id: r.id,
    line: cuando ? t('concedido.rutina', { cuando, que }) : que,
    detail: [next ? t('concedido.proxima', { cuando: next }) : '', watch ? t('concedido.mira', { comando: brief(String(watch.command ?? ''), 600) }) : '', doneBy(agents, r.agentId)].filter(Boolean).join(' '),
  }
}

/** Algo que un agente se apuntó para volver a mirar (GET /api/checks: las que siguen pendientes). */
export interface Check {
  id: string
  agentId: string
  dueAt: string
  what: string
}

function checkRow(c: Check, agents: Known[], now: Date): Row {
  const due = new Date(c.dueAt)
  const cuando = (due.getTime() > now.getTime() && whenWords(due, now)) || t('concedido.enCuantoPueda')
  const que = brief(c.what, 140)
  const a = who(agents, c.agentId)
  return { kind: 'check', id: c.id, line: a && !a.me ? t('concedido.miraOtro', { name: a.name, cuando, que }) : t('concedido.miro', { cuando, que }), detail: '' }
}

// ── 3. Sus otros agentes ──

function agentRow(a: Known): Row {
  return { kind: 'agent', id: a.id, line: t('concedido.trabajoCon', { name: brief(a.name, 40) }), detail: brief(a.tagline, 90), mark: agentMark(a.glyph) }
}

// ── Todo junto ──

export interface GrantedInput {
  agents: Known[]
  collab?: CollabGrant[]
  between?: AgentGrant[]
  open?: CollaborationStatus[]
  routines?: Routine[]
  checks?: Check[]
  /** Agentes que le propuse y esperan su respuesta. */
  suggestions?: Suggested[]
}

const some = <T>(x: T | null): x is T => x !== null

/**
 * Las líneas que se añaden a «Cómo lo quieres», en orden: quién puede qué, lo que está en marcha, los agentes que le
 * propuse, lo que hago con horario, lo que tengo apuntado para mirar y sus otros agentes. Un grupo sin nada no pone nada.
 */
export function grantedRows(input: GrantedInput, now = new Date()): Row[] {
  const { agents } = input
  const ms = now.getTime()
  return [
    ...(input.collab ?? []).filter((g) => collabLive(g, ms)).map((g) => collabRow(g, agents)),
    ...(input.between ?? []).filter((g) => betweenLive(g, ms)).map((g) => betweenRow(g, agents)),
    ...(input.open ?? []).filter(collabOpen).map((c) => openRow(c, agents)),
    ...(input.suggestions ?? []).map(suggestionRow),
    ...(input.routines ?? []).filter((r) => r.enabled).map((r) => routineRow(r, agents, now)),
    ...(input.checks ?? []).map((c) => checkRow(c, agents, now)),
    ...agents.filter((a) => a.role !== 'main').map(agentRow),
  ].filter(some)
}

// ── 4. De qué clase es una preferencia ──

/** Lo que cambia según su clase: enseñárselo antes o no preguntarle. Una nota de cómo lo quiere no dice nada más. */
export function preferenceKind(p: { kind?: string }): string {
  return p.kind === 'show_first' ? t('concedido.prefEnsenar') : p.kind === 'no_ask' ? t('concedido.prefSinPreguntar') : ''
}

/** What Faro did by itself today, as GET /api/rhythm counts it (vigia.today): no content, only how many and what it cost. */
export interface AloneToday {
  runs: number
  told: number
  costUsd: number | null
  /** The day's cap on what it spends by itself (none: null). */
  capUsd?: number | null
}

export function readAloneToday(raw: unknown): AloneToday | null {
  const v = (raw as { vigia?: { today?: Record<string, unknown> } } | null)?.vigia?.today
  if (!v || typeof v !== 'object') return null
  const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : 0)
  return { runs: Math.round(n(v.runs)), told: Math.round(n(v.told)), costUsd: typeof v.costUsd === 'number' && Number.isFinite(v.costUsd) ? v.costUsd : null, capUsd: typeof v.capUsd === 'number' && v.capUsd > 0 ? v.capUsd : null }
}

/**
 * «Hoy trabajé 5 veces por mi cuenta.» — «Te escribí 2 veces. Costó 0,42 $.» Nothing on a day it did nothing by
 * itself: the line is there so that what it does without her, and what that costs, is never out of sight.
 */
export function aloneTodayLine(today: AloneToday | null | undefined): { line: string; detail: string } | null {
  if (!today || today.runs < 1) return null
  const escribi = today.told > 0 ? t('concedido.teEscribi', { n: today.told }) : t('concedido.noTeEscribi')
  return {
    line: t('concedido.hoyVeces', { n: today.runs }),
    detail: today.costUsd && today.costUsd > 0 ? (today.capUsd ? t('concedido.hoyCostoDe', { escribi, cuanto: money(today.costUsd), tope: money(today.capUsd) }) : t('concedido.hoyCosto', { escribi, cuanto: money(today.costUsd) })) : t('concedido.hoySinCoste', { escribi }),
  }
}
