import type { Message, State } from '../../api/store.ts'
import { browserHandoff } from '../../api/browser-control.ts'
import { lang, t as tx } from '../../i18n/index.ts'
import { legacyBrowserOutcome, toolOutcome } from '../../../../shared/tool-outcome.ts'
import { scanFences } from './prose.ts'
import { chartTypeAlias } from '../../../../shared/visual-types.ts'
import { readVisual } from './visual/read.ts'
import type { Chart } from './visual/types.ts'

/*
 * Carried from ui/src/components/chat/steps.ts as rules with no screen in them: no React, no store at run time (only
 * its types), no favicon. Its words live in the `chat` catalog (they were `chatSteps` and `gram` in the old one).
 * The names of connections and plugins are given to it (setConnectorNames; chat/hooks.ts loads them).
 *
 * Tool activity in a person's words. Every step says what happened ("Leyó fortune.com", "Buscó «mamá» en
 * Contactos"): never a URL with its query, an id (mem_…, tsk_…), a tool's internal name or JSON. The raw output
 * is only for people who turn on Ajustes › Avanzado › «Mostrar datos de herramientas».
 */

/** How a kind of work reads in the one-line summary (`did`, `many`) and in the title bar while it runs (`doing`). */
export interface Words {
  did: string
  many?: string
  doing: string
  icon: string
}

export const WORDS: Record<string, Words> = {
  search: { did: tx('chat.buscoEnLaWeb'), many: tx('chat.hizoNBusquedas'), doing: tx('chat.buscandoEnLaWeb'), icon: 'search' },
  read: { did: tx('chat.leyoUnaPagina'), many: tx('chat.leyoNPaginas'), doing: tx('chat.leyendoUnaPagina'), icon: 'globe' },
  browser: { did: tx('chat.usoElNavegador'), doing: tx('chat.usandoElNavegador'), icon: 'globe' },
  handoff: { did: tx('chat.tePasoElControl'), doing: tx('chat.esperandote'), icon: 'handoff' },
  upload: { did: tx('chat.subioUnArchivo'), many: tx('chat.subioNArchivos'), doing: tx('chat.subiendoUnArchivo'), icon: 'attach' },
  login: { did: tx('chat.inicioSesion'), doing: tx('chat.iniciandoSesion'), icon: 'vault' },
  code: { did: tx('chat.pusoElCodigo'), doing: tx('chat.esperandoElCodigo'), icon: 'vault' },
  pay: { did: tx('chat.preparoUnPago'), doing: tx('chat.preparandoUnPago'), icon: 'card' },
  mac: { did: tx('chat.usoTuMac'), doing: tx('chat.usandoTuMac'), icon: 'laptop' },
  recall: { did: tx('chat.repasoLoQueSabeDeTi'), doing: tx('chat.recordando'), icon: 'memory' },
  remember: { did: tx('chat.guardoAlgoSobreTi'), many: tx('chat.guardoNCosasSobreTi'), doing: tx('chat.tomandoNota'), icon: 'memory' },
  note: { did: tx('chat.anotoComoTrabajas'), doing: tx('chat.tomandoNota'), icon: 'edit' },
  schedule: { did: tx('chat.programoUnaTarea'), many: tx('chat.programoNTareas'), doing: tx('chat.programandoUnaTarea'), icon: 'tasks' },
  tasks: { did: tx('chat.revisoSusTareas'), doing: tx('chat.revisandoSusTareas'), icon: 'tasks' },
  cancel: { did: tx('chat.canceloUnaTarea'), many: tx('chat.canceloNTareas'), doing: tx('chat.cancelandoUnaTarea'), icon: 'tasks' },
  brief: { did: tx('chat.preparoTuResumen'), doing: tx('chat.preparandoTuResumen'), icon: 'sun' },
  calendar: { did: tx('chat.miroTuCalendario'), doing: tx('chat.mirandoTuCalendario'), icon: 'tasks' },
  event: { did: tx('chat.creoUnEvento'), many: tx('chat.creoNEventos'), doing: tx('chat.creandoUnEvento2'), icon: 'tasks' },
  reminder: { did: tx('chat.creoUnRecordatorio'), many: tx('chat.creoNRecordatorios'), doing: tx('chat.creandoUnRecordatorio'), icon: 'bell' },
  message: { did: tx('chat.envioUnMensaje'), many: tx('chat.envioNMensajes'), doing: tx('chat.enviandoUnMensaje'), icon: 'chat' },
  messages: { did: tx('chat.leyoTusMensajes'), doing: tx('chat.leyendoTusMensajes'), icon: 'chat' },
  mail: { did: tx('chat.revisoTuCorreo'), doing: tx('chat.mirandoTuCorreo'), icon: 'send' },
  draft: { did: tx('chat.preparoUnCorreo'), many: tx('chat.preparoNCorreos'), doing: tx('chat.preparandoUnCorreo'), icon: 'send' },
  send: { did: tx('chat.envioUnCorreo'), many: tx('chat.envioNCorreos'), doing: tx('chat.enviandoUnCorreo'), icon: 'send' },
  contacts: { did: tx('chat.buscoEnContactos'), doing: tx('chat.buscandoEnContactos'), icon: 'person' },
  notes: { did: tx('chat.revisoTusNotas'), doing: tx('chat.mirandoTusNotas'), icon: 'edit' },
  newnote: { did: tx('chat.creoUnaNota'), many: tx('chat.creoNNotas'), doing: tx('chat.creandoUnaNota'), icon: 'edit' },
  shortcut: { did: tx('chat.ejecutoUnAtajo'), many: tx('chat.ejecutoNAtajos'), doing: tx('chat.ejecutandoUnAtajo'), icon: 'layers' },
  shortcuts: { did: tx('chat.revisoTusAtajos'), doing: tx('chat.mirandoTusAtajos'), icon: 'layers' },
  notify: { did: tx('chat.teAviso'), doing: tx('chat.avisandote'), icon: 'bell' },
  ask: { did: tx('chat.consultoAOtroAgente'), doing: tx('chat.consultandoAOtroAgente'), icon: 'chat' },
  shell: { did: tx('chat.usoLaTerminal'), doing: tx('chat.usandoLaTerminal'), icon: 'wrench' },
  money: { did: tx('chat.revisoTusCuentas'), doing: tx('chat.revisandoTusCuentas'), icon: 'card' },
  image: { did: tx('chat.dibujoUnaImagen'), many: tx('chat.dibujoNImagenes'), doing: tx('chat.dibujando'), icon: 'camera' },
  chart: { did: tx('chat.preparoUnaGrafica'), many: tx('chat.preparoNGraficas'), doing: tx('chat.preparandoUnaGrafica'), icon: 'activity' },
  table: { did: tx('chat.preparoUnaTabla'), many: tx('chat.preparoNTablas'), doing: tx('chat.preparandoUnaTabla'), icon: 'activity' },
  slides: { did: tx('chat.preparoUnaPresentacion'), many: tx('chat.preparoNPresentaciones'), doing: tx('chat.preparandoUnaPresentacion'), icon: 'layers' },
  links: { did: tx('chat.preparoUnosEnlaces'), doing: tx('chat.preparandoUnosEnlaces'), icon: 'globe' },
  showimage: { did: tx('chat.mostroUnaImagen'), many: tx('chat.mostroNImagenes'), doing: tx('chat.mostrandoUnaImagen'), icon: 'camera' },
  files: { did: tx('chat.preparoUnosArchivos'), doing: tx('chat.preparandoUnosArchivos'), icon: 'attach' },
  facts: { did: tx('chat.mostroUnaFicha'), many: tx('chat.mostroNFichas'), doing: tx('chat.preparandoUnaFicha'), icon: 'edit' },
  weather: { did: tx('chat.mostroElTiempo'), doing: tx('chat.dibujandoElTiempo'), icon: 'sun' },
  route: { did: tx('chat.mostroElTrayecto'), many: tx('chat.mostroNTrayectos'), doing: tx('chat.dibujandoElTrayecto'), icon: 'globe' },
  showcompare: { did: tx('chat.mostroUnaComparativa'), many: tx('chat.mostroNComparativas'), doing: tx('chat.mostrandoUnaComparativa'), icon: 'camera' },
  showproof: { did: tx('chat.mostroUnPasoAPaso'), doing: tx('chat.mostrandoUnPasoAPaso'), icon: 'camera' },
  showcalendar: { did: tx('chat.mostroUnCalendario'), many: tx('chat.mostroNCalendarios'), doing: tx('chat.dibujandoUnCalendario'), icon: 'tasks' },
  showsteps: { did: tx('chat.preparoLosPasos'), many: tx('chat.preparoNPlanes'), doing: tx('chat.preparandoLosPasos'), icon: 'tasks' },
  showchecklist: { did: tx('chat.preparoUnaLista'), many: tx('chat.preparoNListas'), doing: tx('chat.preparandoUnaLista'), icon: 'tasks' },
  showtimeline: { did: tx('chat.preparoUnaLineaDeTiempo'), many: tx('chat.preparoNLineasDeTiempo'), doing: tx('chat.preparandoUnaLineaDeTiempo'), icon: 'activity' },
  showcomparison: { did: tx('chat.preparoUnaComparacion'), many: tx('chat.preparoNComparaciones'), doing: tx('chat.preparandoUnaComparacion'), icon: 'layers' },
  showtree: { did: tx('chat.dibujoUnEsquema'), many: tx('chat.dibujoNEsquemas'), doing: tx('chat.dibujandoUnEsquema'), icon: 'layers' },
  showdiagram: { did: tx('chat.dibujoUnDiagrama'), many: tx('chat.dibujoNDiagramas'), doing: tx('chat.dibujandoUnDiagrama'), icon: 'layers' },
  showquadrant: { did: tx('chat.dibujoUnCuadrante'), many: tx('chat.dibujoNCuadrantes'), doing: tx('chat.dibujandoUnCuadrante'), icon: 'layers' },
  showfigures: { did: tx('chat.preparoUnasCifras'), doing: tx('chat.preparandoUnasCifras'), icon: 'activity' },
  mixed: { did: tx('chat.tePreparoUnTablero'), many: tx('chat.tePreparoNTableros'), doing: tx('chat.preparandoUnTablero'), icon: 'layers' },
  skill: { did: tx('chat.aprendioAlgoNuevo'), doing: tx('chat.aprendiendoAlgoNuevo'), icon: 'spark' },
  skills: { did: tx('chat.revisoSusHabilidades'), doing: tx('chat.revisandoSusHabilidades'), icon: 'spark' },
  connection: { did: tx('chat.usoUnaConexion'), doing: tx('chat.usandoUnaConexion'), icon: 'plug' },
  team: { did: tx('chat.miroElEquipo'), doing: tx('chat.mirandoElEquipo'), icon: 'team' },
  agentmsg: { did: tx('chat.escribioAOtroAgente'), many: tx('chat.escribioNMensajesAOtros'), doing: tx('chat.escribiendoAOtroAgente'), icon: 'chat' },
  errand: { did: tx('chat.revisoUnEncargo'), many: tx('chat.revisoNEncargos'), doing: tx('chat.revisandoUnEncargo'), icon: 'tasks' },
  errandcancel: { did: tx('chat.canceloUnEncargo'), many: tx('chat.canceloNEncargos'), doing: tx('chat.cancelandoUnEncargo'), icon: 'tasks' },
  report: { did: tx('chat.informoDelEncargo'), doing: tx('chat.informandoDelEncargo'), icon: 'tasks' },
  artifact: { did: tx('chat.leyoUnDocumentoDeUnEncargo'), doing: tx('chat.leyendoUnDocumento'), icon: 'book' },
  attachment: { did: tx('chat.leyoTuArchivo'), doing: tx('chat.leyendoTuArchivo'), icon: 'book' },
  handover: { did: tx('chat.pasoLaConversacionAOtro'), doing: tx('chat.pasandoLaConversacion'), icon: 'team' },
  grant: { did: tx('chat.pidioAccesoAOtroAgente'), doing: tx('chat.pidiendoAcceso'), icon: 'approvals' },
  newagent: { did: tx('chat.creoUnAgente'), doing: tx('chat.creandoUnAgente'), icon: 'team' },
  board: { did: tx('chat.creoUnTablero'), doing: tx('chat.creandoUnTablero'), icon: 'layers' },
  boardpost: { did: tx('chat.publicoEnUnTablero'), many: tx('chat.publicoNVecesEnUnTablero'), doing: tx('chat.publicandoEnUnTablero'), icon: 'layers' },
  boardread: { did: tx('chat.leyoUnTablero'), doing: tx('chat.leyendoUnTablero'), icon: 'layers' },
  question: { did: tx('chat.preguntoAlgo'), many: tx('chat.preguntoNCosas'), doing: tx('chat.preguntandoteAlgo'), icon: 'chat' },
  questionend: { did: tx('chat.cerroUnaPregunta'), doing: tx('chat.cerrandoUnaPregunta'), icon: 'chat' },
  faro: { did: tx('chat.miroComoEstaFaro'), doing: tx('chat.mirandoComoEstaFaro'), icon: 'wrench' },
  faroset: { did: tx('chat.cambioUnAjusteDeFaro'), doing: tx('chat.cambiandoUnAjusteDeFaro'), icon: 'wrench' },
  vault: { did: tx('chat.usoElCofre'), doing: tx('chat.usandoElCofre'), icon: 'vault' },
  calendaredit: { did: tx('chat.cambioTuCalendario'), doing: tx('chat.cambiandoTuCalendario'), icon: 'tasks' },
  attachsave: { did: tx('chat.guardoTuArchivo'), doing: tx('chat.guardandoTuArchivo'), icon: 'attach' },
  actual: { did: tx('chat.preparoTusFinanzas'), doing: tx('chat.preparandoTusFinanzas'), icon: 'card' },
  other: { did: tx('chat.hizoUnPasoMas'), many: tx('chat.hizoNPasosMas'), doing: tx('chat.trabajando'), icon: 'spark' },
}

/**
 * A table's own entry for a key the model wrote (a tool's name, an action, a step): never one every object inherits.
 * The model's raw calls are stored and drawn whatever they say, and «__proto__» or «constructor» would otherwise
 * index Object.prototype and throw while the conversation is drawn.
 */
function listed<T>(table: Record<string, T>, key: unknown): T | undefined {
  const k = String(key)
  return Object.hasOwn(table, k) ? table[k] : undefined
}

export const TOOL_KIND: Record<string, string> = {
  proton_connect: 'connection',
  provider_connect: 'connection',
  web_search: 'search',
  web_reddit: 'search',
  web_fetch: 'read',
  attachment_read: 'attachment',
  browser_open: 'read',
  browser_snapshot: 'read',
  browser_handoff: 'handoff',
  browser_verification: 'handoff',
  browser_upload: 'upload',
  mac_handoff: 'handoff',
  browser_fill_login: 'login',
  browser_code: 'code',
  mac_code: 'code',
  browser_fill_card: 'pay',
  payment_authorize: 'pay',
  memory_search: 'recall',
  memory_about: 'recall',
  memory_remember: 'remember',
  memory_update: 'remember',
  agent_note: 'note',
  task_schedule: 'schedule',
  task_list: 'tasks',
  task_cancel: 'cancel',
  brief_publish: 'brief',
  calendar_events: 'calendar',
  calendar_create_event: 'event',
  reminder_create: 'reminder',
  imessage_send: 'message',
  messages_recent: 'messages',
  mail_search: 'mail',
  mail_read: 'mail',
  mail_draft: 'draft',
  mail_send: 'send',
  contacts_find: 'contacts',
  notes_search: 'notes',
  notes_read: 'notes',
  notes_create: 'newnote',
  shortcuts_list: 'shortcuts',
  shortcuts_run: 'shortcut',
  notify_user: 'notify',
  agent_ask: 'ask',
  agent_task_create: 'ask',
  shell_run: 'shell',
  image_generate: 'image',
  show_chart: 'chart',
  show_table: 'table',
  show_slides: 'slides',
  show_image: 'showimage',
  plugin_create: 'skill',
  plugin_list: 'skills',
  agent_directory: 'team',
  agent_message: 'agentmsg',
  agent_task_status: 'errand',
  agent_task_cancel: 'errandcancel',
  agent_task_update: 'report',
  agent_artifact_read: 'artifact',
  agent_handoff: 'handover',
  agent_grant_request: 'grant',
  agent_create: 'newagent',
  board_create: 'board',
  board_post: 'boardpost',
  board_read: 'boardread',
  ask_person: 'question',
  ask_resolve: 'questionend',
  plan_check: 'schedule',
  conversation_recall: 'recall',
  branch_list: 'recall',
  branch_open: 'recall',
  branch_search: 'recall',
  dossier_inspect: 'recall',
  preference_save: 'remember',
  preference_remove: 'remember',
  faro_status: 'faro',
  faro_configure: 'faroset',
  payment_trust: 'pay',
  purchase_authorize: 'pay',
  vault_accounts: 'vault',
  vault_edit: 'vault',
  vault_import_file: 'vault',
  vault_prepare_account: 'vault',
  calendar_update_event: 'calendaredit',
  calendar_delete_event: 'calendaredit',
  apple_calendar_events: 'calendar',
  apple_calendar_write: 'event',
  attachment_save: 'attachsave',
  actual_status: 'actual',
  actual_setup: 'actual',
  actual_open: 'actual',
  actual_screen: 'actual',
  actual_point: 'actual',
  shell_processes: 'shell',
  shell_stop: 'shell',
  agent_collaborate: 'ask',
  agent_collaboration_status: 'ask',
  skills_list: 'skills',
  skill_view: 'skills',
  skill_manage: 'skill',
}

/** A plugin's or connection's tool, by the names the person gave them ("Exa", "Tablero"), never by a slug. */
export interface ToolName {
  app: string
  action: string
}

const toolWords = (name: string) =>
  name
    .replace(/^API[-_]/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase()

let connectorNames = new Map<string, ToolName>()

/** The names known now (empty until chat/hooks.ts has loaded them). */
export const knownConnectorNames = () => connectorNames
export function setConnectorNames(names: Map<string, ToolName>) {
  connectorNames = names
}

/** The two lists (`GET /api/mcp`, `GET /api/plugins`) as names by tool: «Exa», «Tablero». */
export function connectorNamesFrom(servers: unknown, plugins: unknown): Map<string, ToolName> {
  const map = new Map<string, ToolName>()
  for (const s of Array.isArray(servers) ? servers : []) for (const t of s?.tools ?? []) if (t?.qualified) map.set(t.qualified, { app: String(s.name), action: toolWords(String(t.name)) })
  for (const p of Array.isArray(plugins) ? plugins : []) {
    for (const t of p?.tools ?? []) map.set(`plugin__${String(p.slug).replace(/-/g, '_')}__${t.name}`.slice(0, 64), { app: String(p.name), action: toolWords(String(t.name)) })
  }
  return map
}

/**
 * What a visual tool showed, as a kind of work and how many of it: a calendar, a plan, a comparison, a diagram or a
 * ficha is not «una gráfica», and each says its own words; a board of pieces of different kinds is a board (the
 * weather, a journey and a hotel's ficha are not «the weather»). Read from what the result carries, the visual as the
 * server drew it, so a gallery is counted by the pictures it shows whatever the list was called; from the arguments
 * only while the call is still under way (then a piece nobody can name yet is a chart, like any other).
 */
export function shownOf(name: string, args: unknown, visual?: unknown): { kind: string; n: number } | undefined {
  if (name !== 'show_chart' && name !== 'show_image') return undefined
  const v = readVisual(visual)
  if (v?.kind === 'board') return boardKind(v.charts.map(pieceOf))
  const a = (typeof args === 'string' ? parseArgs(args) : args) as Record<string, unknown> | undefined
  if (name === 'show_image') return pictureKind(typeof a?.mode === 'string' ? a.mode : undefined, picturesShown(a))
  const charts = Array.isArray(a?.charts) ? (a.charts as unknown[]) : a?.chart ? [a.chart] : []
  return charts.length ? boardKind(charts.map(guessedPiece)) : undefined
}

/** One piece and what it counts: a picture is counted as a picture, anything else as one piece. */
type Piece = { kind: string; n: number }

/** A gallery's pictures: compared, step by step, or so many shown. */
const pictureKind = (mode: string | undefined, n: number): Piece => {
  const m = mode?.toLowerCase()
  return m === 'compare' ? { kind: 'showcompare', n: 1 } : m === 'proof' ? { kind: 'showproof', n: 1 } : { kind: 'showimage', n: Math.max(1, n) }
}

/** The pieces of one call: one kind for all of them (and they add up), or a board. */
function boardKind(pieces: Piece[]): Piece | undefined {
  if (!pieces.length) return undefined
  if (pieces.every((p) => p.kind === pieces[0]!.kind)) return { kind: pieces[0]!.kind, n: pieces.reduce((sum, p) => sum + p.n, 0) }
  return { kind: 'mixed', n: 1 }
}

/** The kind of work of each piece the server drew. A chart is any drawing along axes, in parts, or a dial. */
const PIECE_KIND: Record<string, string> = {
  calendar: 'showcalendar', timeline: 'showtimeline', comparison: 'showcomparison', tree: 'showtree', diagram: 'showdiagram', quadrant: 'showquadrant',
  kpi: 'showfigures', table: 'table', facts: 'facts', weather: 'weather', route: 'route', links: 'links', files: 'files',
}
function pieceOf(c: Chart): Piece {
  if (c.type === 'gallery') return pictureKind(c.mode, Array.isArray(c.images) ? c.images.length : 1)
  if (c.type === 'steps') return { kind: c.style === 'checklist' ? 'showchecklist' : 'showsteps', n: 1 }
  return { kind: listed(PIECE_KIND, c.type) ?? 'chart', n: 1 }
}

/**
 * The same, from what the model wrote while the call is still under way (or when it drew nothing): its type read by
 * the names the server reads it by (shared/visual-types.ts), under any of the keys the server takes for it. A name
 * the server does not know is a chart, like any other, until the result says.
 */
function guessedPiece(raw: unknown): Piece {
  const c = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const alias = chartTypeAlias(c.type ?? c.kind ?? c.chart ?? c.tipo)
  if (alias?.type === 'gallery') return pictureKind(typeof (c.mode ?? c.modo) === 'string' ? String(c.mode ?? c.modo) : undefined, pictureList(c)?.length ?? 1)
  if (alias?.type === 'steps') {
    const style = c.style ?? c.mode ?? c.variant ?? ('patch' in alias && 'style' in alias.patch ? alias.patch.style : undefined)
    return { kind: typeof style === 'string' && CHECKLIST.has(style.toLowerCase()) ? 'showchecklist' : 'showsteps', n: 1 }
  }
  return { kind: listed(PIECE_KIND, alias?.type) ?? 'chart', n: 1 }
}
/** The styles a plan of boxes to tick is written as (visual-schema.ts readSteps). */
const CHECKLIST = new Set(['checklist', 'check', 'checkbox', 'todo', 'lista'])

/** A gallery's list, under any of the names the server takes for it (visual-schema.ts readGallery). */
const pictureList = (a: Record<string, unknown> | undefined): unknown[] | undefined => {
  for (const k of ['images', 'imagenes', 'items', 'photos', 'fotos']) if (Array.isArray(a?.[k])) return a[k] as unknown[]
  return undefined
}

/** How many pictures a `show_image` call asked to show: its list, or the one it names. A call that cannot be read counts as one. */
export function picturesShown(args: unknown): number {
  const a = (typeof args === 'string' ? parseArgs(args) : args) as Record<string, unknown> | undefined
  const list = pictureList(a)
  return list && list.length > 1 ? list.length : 1
}

/** How many pictures a step showed: what its result carries, else what it asked for. */
export function picturesOf(s: { args: unknown; result?: { visual?: unknown } }): number {
  const shown = shownOf('show_image', s.args, s.result?.visual)
  return shown?.kind === 'showimage' ? shown.n : picturesShown(s.args)
}

/** A tool's kind of work and its words. A visual tool's kind is what it showed (`shownOf`): `visual` is what its result carries. */
export function words(name: string, args?: unknown, visual?: unknown): [kind: string, words: Words] {
  const kind = shownOf(name, args, visual)?.kind ?? listed(TOOL_KIND, name) ?? (name.startsWith('browser_') ? 'browser' : name.startsWith('mac_') ? 'mac' : name.startsWith('finance_') ? 'money' : undefined)
  if (kind) return [kind, WORDS[kind]!]
  if (name.startsWith('mcp__') || name.startsWith('plugin__')) {
    const known = connectorNames.get(name)
    const icon = name.startsWith('mcp__') ? 'plug' : 'spark'
    if (known) return [`app:${known.app}`, { did: tx('chat.usoApp', { app: known.app }), doing: tx('chat.usandoApp', { app: known.app }), icon }]
    return name.startsWith('mcp__') ? ['connection', WORDS.connection!] : ['skill', { ...WORDS.skill!, did: tx('chat.usoUnaHabilidad'), doing: tx('chat.usandoUnaHabilidad') }]
  }
  // A tool this list doesn't know says its own name, in words («Agent directory»): never a guess at what it did. None
  // of Faro's own should get here: ui/test/trabajo-visuales.test.ts fails for a tool added without words of its own.
  const own = toolLabel(name)
  return [`tool:${name}`, { did: own, doing: own, icon: 'spark' }]
}

/** A tool's own name in plain words: «board_read» → «Board read»; a connection's tool without its server prefix. */
export function toolLabel(name: string): string {
  const bare = name.replace(/^(?:mcp|plugin)__.+?__/, '')
  return capitalize(toolWords(bare) || bare)
}

export const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
export const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1)
export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** Short, whole words: "precio de la onza de oro…" never cuts a word in half. */
export function clip(v: unknown, max = 60): string {
  if (typeof v !== 'string') return ''
  const s = v.replace(/\s+/g, ' ').trim()
  return s.length <= max ? s : `${s.slice(0, max).replace(/\s+\S*$/, '')}…`
}

/** "Ana", ["ana@example.com", "luis@example.com"] → "Ana", "ana@example.com y 1 más". */
function who(v: unknown): string {
  const list = (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/\s*[,;]\s*/) : []).map(String).filter(Boolean)
  if (!list.length) return tx('chat.alguien')
  return list.length === 1 ? clip(list[0], 40) : tx('chat.clipYVMas', { clip: clip(list[0], 40), v: list.length - 1 })
}

export function parseArgs(args: string): Record<string, any> {
  try {
    const a = JSON.parse(args || '{}')
    return a && typeof a === 'object' && !Array.isArray(a) ? a : {}
  } catch {
    return {}
  }
}

export function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    const u = new URL(url)
    return /^https?:$/.test(u.protocol) ? u.hostname : undefined
  } catch {
    return undefined
  }
}

/** Tracking parameters, and Amazon's signed-URL family, by their whole name. */
const TRACKING_PARAM = /^(?:utm_.+|fbclid|gclid|x-amz-.+)$/i

/** The last word of a parameter name that makes it a credential. */
const CREDENTIAL_WORDS = new Set(['token', 'key', 'secret', 'sig', 'signature', 'jwt', 'ticket', 'password', 'passwd', 'pass', 'pwd', 'auth', 'session', 'sid', 'code', 'credential', 'credentials', 'otp', 'bearer', 'apikey', 'accesstoken', 'authtoken', 'sessionid'])
const CREDENTIAL_COMPOUNDS = new Set(['authorization', 'passcode', 'passphrase', 'secretkey', 'clientsecret', 'sessiontoken', 'refreshtoken', 'idtoken', 'authkey', 'oauthverifier', 'keypairid', 'hmac', 'digest'])
const CREDENTIAL_QUALIFIERS = new Set(['api', 'access', 'auth', 'authorization', 'authentication', 'login', 'security', 'recovery', 'encryption', 'decryption', 'secret', 'private', 'oauth', 'client', 'verification', 'otp', 'totp', 'mfa', '2fa', 'session', 'signing'])

/** A parameter name's words: split on `_`, `-`, `.` and camelCase (`AWSAccessKeyId`: aws, access, key, id). */
const nameWords = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s_.-]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase())

/**
 * A parameter name that is a credential or tracking: one whose last word is a credential's (`token`, `api_key`,
 * `access_token`, `clientSecret`, `refreshToken`, `X-Goog-Credential`), or a key's or a session's id
 * (`AWSAccessKeyId`, `sessionId`). Not a name that merely contains one (`keyword`, `postcode`, `design`).
 */
function secretParam(name: string): boolean {
  if (TRACKING_PARAM.test(name)) return true
  const words = nameWords(name)
  const last = words.at(-1) ?? ''
  const compact = words.join('')
  if (CREDENTIAL_COMPOUNDS.has(compact) || [...CREDENTIAL_QUALIFIERS].some((word) => compact === `${word}code` || compact === `${word}key`)) return true
  if (last === 'code' || last === 'key') return words.length === 1 || CREDENTIAL_QUALIFIERS.has(words.at(-2) ?? '')
  return CREDENTIAL_WORDS.has(last) || (last === 'id' && (words.at(-2) === 'key' || words.at(-2) === 'session'))
}

/**
 * A link without what could carry a secret (?token=, ?key=, ?sig=…) or tracking. The #fragment goes too, except a
 * route (#/docs, #!/docs) which is where a hash-routed site keeps its page, unless it carries a credential itself.
 */
export function cleanUrl(url: string): string {
  try {
    const u = new URL(url)
    for (const k of [...u.searchParams.keys()]) if (secretParam(k)) u.searchParams.delete(k)
    const decoded = (name: string) => {
      try {
        return decodeURIComponent(name)
      } catch {
        return name
      }
    }
    if (!/^#[/!]/.test(u.hash) || [...u.hash.matchAll(/[?&;]([^=&;#]+)=/g)].some((m) => secretParam(decoded(m[1]!)))) u.hash = ''
    return u.toString()
  } catch {
    return url
  }
}

export interface Source {
  title: string
  url: string
  /** The step's message that read or found it, word for word: what opens it in Faro's reader (api/reader.ts source). */
  from?: string
}

/** web_fetch answers "# Title\nhttps://final\n\n…"; the browser tools "Ahora en: Title — https://…". */
export function pageOf(result: string | undefined): { title?: string; url?: string; failed?: boolean } {
  if (!result) return {}
  const fetched = result.match(/^# (.*)\n(https?:\/\/\S+)/)
  if (fetched) return { title: fetched[1]!.trim() || undefined, url: fetched[2] }
  const browsed = result.match(/^Ahora en: (.*?) — (https?:\/\/\S+)/)
  if (browsed) return { title: browsed[1] === '(sin título)' ? undefined : browsed[1]!.trim() || undefined, url: browsed[2] }
  const failed = result.match(/^HTTP \d+ al leer (\S+)/)
  if (failed) return { url: failed[1], failed: true }
  return {}
}

/** The results web_search listed: Venice's "Fuentes:" block, or DuckDuckGo's "- Título — url" lines. */
export function searchSources(result: string | undefined): Source[] {
  if (!result) return []
  const out: Source[] = []
  const at = result.lastIndexOf('\nFuentes:\n')
  if (at >= 0) {
    // Line by line, with the address taken from the end: a pattern with several whitespace pieces is cubic on a title
    // padded with spaces and no address (a citation without url is written «[2] title undefined»).
    for (const raw of result.slice(at).split('\n')) {
      const line = raw.slice(0, 4000).trimEnd()
      const n = /^\[\d+\]/.exec(line)
      if (!n) continue
      let i = line.length
      while (i > n[0].length && !/\s/.test(line[i - 1]!)) i--
      const url = line.slice(i)
      if (/^https?:\/\/\S/.test(url)) out.push({ title: line.slice(n[0].length, i).trim(), url })
    }
  }
  if (!out.length) for (const m of result.matchAll(/^- (.+?) — (https?:\/\/\S+)\s*$/gm)) out.push({ title: m[1]!.trim(), url: m[2]! })
  return out.filter((s) => hostOf(s.url))
}

/** The raw output for «Mostrar datos de herramientas»: still without ids or secrets in links. */
export function scrub(text: string): string {
  return text.replace(/\b(mem|tsk|cnv|agt|epi|act|brf|run|apv|apr|ntf|rul|itm|med|plg|mcp)_[a-z0-9]{8,}\b/g, '…').replace(/https?:\/\/[^\s)\]>"']+/g, (u) => cleanUrl(u))
}

export interface Step {
  id: string
  name: string
  args: Record<string, any>
  result?: Message
  pending: boolean
}

/**
 * Where a step stands: still going, waiting on the person, or how it ended (from the server's own words). `asked`:
 * it only asked her permission (the step itself runs later, if she says yes): never «done» (CH-A9).
 */
export type StepState = 'running' | 'waiting' | 'done' | 'failed' | 'declined' | 'stopped' | 'asked' | 'blocked' | 'unverified'

/** The server's words when a step only asked her (agents/runtime.ts): «Le pedí permiso a tu persona para «…»». */
const ASKED = /^Le pedí permiso a tu persona para «(.+?)»(?=;|\.|$)/

export function stepState(s: Step, waiting: boolean): StepState {
  if (s.pending) return waiting ? 'waiting' : 'running'
  const r = s.result?.content
  if (r === undefined) return 'stopped'
  const outcome = toolOutcome(s.result?.outcome) ?? legacyBrowserOutcome(s.name, r)
  if (outcome) return outcome
  if (ASKED.test(r)) return 'asked'
  if (/^(Tu persona dijo que no|No hubo respuesta a tiempo|Bloqueado por una regla|No usé )/.test(r)) return 'declined'
  // A visual the server refused, or left with nothing to show («No se mostró nada»), showed her nothing.
  if (/^(Error\b|No pude\b|HTTP \d+ al leer|La herramienta \S+ no (?:existe|está disponible)|No tienes \S+ \(|\S+ está apagada ahora|Los argumentos no son|No se mostró nada\b)/.test(r)) return 'failed'
  return 'done'
}

/** The quiet words after a step that did not simply finish. */
export function stateNote(state: StepState, r: string | undefined): string | undefined {
  if (state === 'blocked') return tx('chat.resultBlocked')
  if (state === 'unverified') return tx('chat.resultUnverified')
  if (state === 'waiting') return tx('chat.esperaTuPermiso')
  if (state === 'asked') return undefined
  if (state === 'failed') return tx('chat.noSalio')
  if (state === 'stopped') return tx('chat.sinTerminar')
  if (state !== 'declined') return undefined
  if (/^Tu persona dijo que no/.test(r ?? '')) return tx('chat.noLoAprobaste')
  if (/^No hubo respuesta/.test(r ?? '')) return tx('chat.sinRespuestaATiempo')
  if (/^Bloqueado/.test(r ?? '')) return tx('chat.bloqueadoPorUnaRegla')
  return tx('chat.faltaTuPermiso')
}

export interface StepView {
  icon: string
  /** The site whose icon stands for the step. */
  host?: string
  /** What it does or did, verb first: "Buscando en la web" while it runs, "Buscó en la web" after. */
  title: string
  /** What it acted on, quieter: «precio del oro», a page's title, «Cena del sábado». */
  detail?: string
  /** After the detail: "8 resultados", "no se pudo abrir". */
  note?: string
  /** At the right: the site or the app. */
  meta?: string
  href?: string
  /** A search's results, listed under it when opened. */
  links?: Source[]
  /** The detail is code (a terminal command): set in the code face. */
  mono?: boolean
}

/** "https://www.fortune.com/x" or "www.fortune.com" → "fortune.com" (what a person calls the site). */
export function siteName(urlOrHost: string): string {
  let host = urlOrHost
  try {
    host = new URL(/^[a-z]+:\/\//i.test(urlOrHost) ? urlOrHost : `https://${urlOrHost}`).hostname
  } catch {}
  return host.replace(/^(www\d?|m|amp)\./i, '').toLowerCase()
}
export const site = (host: string) => siteName(host)

/** A step as the Mac names it («Leer https://www.x.example/a?b=1») said with the site a person calls it by. */
export function plainStep(step: string): string {
  return step.replace(/\bhttps?:\/\/[^\s«»"'<>]+/gi, (url) => {
    // What follows the address is the sentence's: its punctuation, and a closing bracket the address did not open.
    let end = url.length
    const opens = (to: number) => url.slice(0, to).split('(').length - url.slice(0, to).split(')').length
    while (end > 0 && ('.,;:!?]'.includes(url[end - 1]!) || (url[end - 1] === ')' && opens(end) < 0))) end--
    return siteName(url.slice(0, end)) + url.slice(end)
  })
}

/** The page a browser step ended on, wherever its result says it («Elegido «x». Ahora en: Título — https://…»). */
function pageIn(result: string | undefined): { title?: string; url?: string } | undefined {
  const m = result?.match(/(?:^|\s)Ahora en: (.*?) — (https?:\/\/\S+)/m)
  return m ? { title: m[1], url: m[2] } : undefined
}

const pasos = (n: number) => (n === 1 ? tx('chat.unPaso') : n > 1 ? tx('chat.nPasos', { n }) : tx('chat.unosPasos'))

/** A batch's steps in a few words: «pulsar · escribir «Hola» · Return y 3 más». */
type StepWord = (s: Record<string, any>) => string | undefined
const MAC_STEP: Record<string, StepWord> = {
  click: () => tx('chat.pulsar'),
  secondary: () => tx('chat.pulsar'),
  set_value: (s) => (clip(s.value, 24) ? tx('chat.ponerClip', { clip: clip(s.value, 24) }) : tx('chat.rellenar')),
  type: (s) => (clip(s.text, 24) ? tx('chat.escribirClip', { clip: clip(s.text, 24) }) : tx('chat.escribir')),
  key: (s) => (s.key ? String(s.key).slice(0, 20) : tx('chat.unaTecla')),
  scroll: () => tx('chat.desplazar'),
  drag: () => tx('chat.arrastrar'),
  select_text: () => tx('chat.seleccionar'),
  paste: () => tx('chat.pegar'),
  focus: () => undefined,
  menu: (s) => (s.path ? tx('chat.menuClip', { clip: clip(String(s.path).split('>').pop()?.trim(), 24) }) : tx('chat.unMenu')),
  wait: () => undefined,
}
const BROWSER_STEP: Record<string, StepWord> = {
  click: () => tx('chat.pulsar'),
  type: (s) => (clip(s.text, 24) ? tx('chat.escribirClip', { clip: clip(s.text, 24) }) : tx('chat.escribir')),
  key: (s) => (s.key ? String(s.key).slice(0, 20) : tx('chat.unaTecla')),
  select: (s) => (clip(s.option, 24) ? tx('chat.elegirClip', { clip: clip(s.option, 24) }) : tx('chat.elegir')),
  scroll: () => tx('chat.desplazar'),
  hover: () => undefined,
  wait: () => undefined,
}

function stepWords(list: unknown[], say: Record<string, StepWord>): string | undefined {
  const out: string[] = []
  for (const s of list) {
    if (!s || typeof s !== 'object') continue
    const w = listed(say, (s as any).action)?.(s as Record<string, any>)
    if (w && out[out.length - 1] !== w) out.push(w)
  }
  if (!out.length) return undefined
  return out.length > 4 ? tx('chat.joinYVMas', { join: out.slice(0, 3).join(' · '), v: out.length - 3 }) : out.join(' · ')
}

/**
 * What the agent did, in its own voice (D6): the step tables are written in the third person («Leyó kitco.com»);
 * done, the agent speaks for itself («Leí kitco.com»), the same in the line, the summary, the sheet and the Bitácora.
 */
const I_DID: Record<string, string> = {
  Buscó: tx('chat.busque'),
  Leyó: tx('chat.lei'),
  Volvió: tx('chat.volvi'),
  'Se desplazó': tx('chat.meDesplace'),
  Pulsó: tx('chat.pulse'),
  Escribió: tx('chat.escribi'),
  Miró: tx('chat.mire'),
  'Te pidió': tx('chat.tePedi'),
  'Te preguntó': tx('chat.tePregunte'),
  Cambió: tx('chat.cambie'),
  Inició: tx('chat.inicie'),
  Rellenó: tx('chat.rellene'),
  Pidió: tx('chat.pedi'),
  Repasó: tx('chat.repase'),
  Guardó: tx('chat.guarde'),
  Olvidó: tx('chat.olvide'),
  Dio: tx('chat.di'),
  Corrigió: tx('chat.corregi'),
  Anotó: tx('chat.anote'),
  Programó: tx('chat.programe'),
  Revisó: tx('chat.revise'),
  Canceló: tx('chat.cancele'),
  Preparó: tx('chat.prepare'),
  'Te avisó': tx('chat.teAvise'),
  Consultó: tx('chat.consulte'),
  'Le encargó': tx('chat.leEncargue'),
  Encargó: tx('chat.encargue'),
  Creó: tx('chat.cree'),
  'Le escribió': tx('chat.leEscribi'),
  Envió: tx('chat.envie'),
  Ejecutó: tx('chat.ejecute'),
  Usó: tx('chat.use'),
  Abrió: tx('chat.abri'),
  Tecleó: tx('chat.teclee'),
  Sincronizó: tx('chat.sincronice'),
  Dibujó: tx('chat.dibuje'),
  Aprendió: tx('chat.aprendi'),
  Hizo: tx('chat.hice'),
  Eligió: tx('chat.elegi'),
  Subió: tx('chat.subi'),
  'Te mostró': tx('chat.teMostre'),
  'Te preparó': tx('chat.tePrepare'),
  Escondió: tx('chat.escondi'),
  'Te pasó': tx('chat.tePase'),
  Capturó: tx('chat.capture'),
  Entregó: tx('chat.entregue'),
  Preguntó: tx('chat.pregunte'),
  Dijo: tx('chat.dije'),
  Rechazó: tx('chat.rechace'),
  Informó: tx('chat.informe'),
  Publicó: tx('chat.publique'),
  'Le pasó': tx('chat.lePase'),
  Pasó: tx('chat.pase'),
  Esperó: tx('chat.espere'),
  'Te señaló': tx('chat.teSenale'),
  Instaló: tx('chat.instale'),
  Comprobó: tx('chat.comprobe'),
  Desconectó: tx('chat.desconecte'),
}
const I_DID_RE = new RegExp(
  `^(${Object.keys(I_DID)
    .sort((x, y) => y.length - x.length)
    .join('|')})(?=\\s|$)`,
  'u',
)

/** «Leyó kitco.com» → «Leí kitco.com»; «Repasó lo que sabe de Ana» → «Repasé lo que sé de Ana». Idempotent. */
export function mine(title: string): string {
  if (lang === 'en')
    return title
      .replace(/ what it knows\b/, ' what I know')
      .replace(/ its (memory|notebook|tasks|skills)\b/, ' my $1')
  const m = title.match(I_DID_RE)
  if (!m) return title
  return (I_DID[m[1]!] + title.slice(m[1]!.length))
    .replace(/ lo que sabe\b/, ' lo que sé')
    .replace(/ su (memoria|cuaderno)\b/, ' mi $1')
    .replace(/ sus (tareas|habilidades|encargos)\b/, ' mis $1')
}

/**
 * `done`: it happened, so it reads in the past and in the agent's own voice («Busqué»); anything else (running,
 * refused, failed) reads as the attempt, a gerund without a person («Buscando»).
 */
export function describeStep(s: Step, names: Map<string, ToolName>, done = !s.pending): StepView {
  const state = stepState(s, false)
  const view = describeOperation(s, names, done && state !== 'blocked' && state !== 'unverified')
  return state === 'blocked' || state === 'unverified' ? { ...view, title: tx('chat.operationResult'), note: stateNote(state, s.result?.content) } : view
}

function describeOperation(s: Step, names: Map<string, ToolName>, done: boolean): StepView {
  const a = s.args
  const r = s.result?.content
  const vt = (doing: string, did: string) => (done ? mine(did) : doing)
  // It only asked her: the step itself did not happen (yet). The line says what it asked, never «usé» (CH-A9).
  const asked = r?.match(ASKED)
  if (asked) return { icon: words(s.name)[1].icon, title: tx('chat.pediPermiso'), detail: lower(asked[1]!) }
  const q = (v: unknown, max = 60) => clip(v, max)
  // Her language's quotes: «…» in Spanish, “…” in English.
  const quoted = (v: unknown, max = 60) => (q(v, max) ? tx('chat.quoteClip', { clip: q(v, max)! }) : undefined)
  // The app it acted on: the one it named, or the one the Mac reported ("App: Notas (com.apple.Notes)").
  const app = a.app ? String(a.app) : (r?.match(/^App: (.+?) \(/m)?.[1] ?? tx('chat.laAppAlFrente'))
  switch (s.name) {
    case 'web_search': {
      const links = searchSources(r)
      const note = r === undefined ? undefined : links.length ? plural(links.length, tx('chat.resultado'), tx('chat.resultados')) : /^Sin resultados/.test(r) ? tx('chat.sinResultados') : undefined
      const deep = a.scale === 'deep' || a.scale === 'exhaustive'
      const title = deep ? vt(tx('chat.investigandoEnLaWeb'), tx('chat.investigoEnLaWeb')) : vt(tx('chat.buscandoEnLaWeb2'), tx('chat.buscoEnLaWeb'))
      const focusTag = typeof a.focus === 'string' && a.focus && a.focus !== 'general' ? a.focus : undefined
      const scaleTag = typeof a.scale === 'string' && a.scale && a.scale !== 'standard' ? a.scale : undefined
      const meta = [scaleTag, focusTag].filter(Boolean).join(' · ') || undefined
      return { icon: 'search', title, detail: quoted(a.query), note, meta, links }
    }
    case 'web_reddit': {
      const links = searchSources(r)
      const isThread = a.action === 'thread' || (!!a.thread && !a.action)
      const isSub = a.action === 'subreddit'
      const title = isThread
        ? vt(tx('chat.leyendoHiloReddit'), tx('chat.leyoHiloReddit'))
        : isSub
          ? vt(tx('chat.explorandoReddit'), tx('chat.exploroReddit'))
          : vt(tx('chat.buscandoEnReddit'), tx('chat.buscoEnReddit'))
      const page = isThread ? pageOf(r) : {}
      const detail = isThread
        ? clip(page.title ?? a.thread, 72)
        : a.query
          ? quoted(a.query)
          : a.subreddit
            ? `r/${String(a.subreddit).replace(/^r\//i, '')}`
            : undefined
      const meta = !isSub && a.subreddit ? `r/${String(a.subreddit).replace(/^r\//i, '')}` : undefined
      const note = r === undefined ? undefined : isThread ? undefined : links.length ? plural(links.length, tx('chat.hilo'), tx('chat.hilos')) : /^Sin (resultados|comentarios)/.test(r) ? tx('chat.sinResultados') : undefined
      return { icon: isThread ? 'globe' : 'search', host: 'reddit.com', title, detail, meta, note, href: isThread && page.url ? cleanUrl(page.url) : undefined, links: isThread ? undefined : links }
    }
    case 'web_fetch':
    case 'browser_open':
    case 'browser_snapshot':
    case 'browser_back':
    case 'browser_scroll':
    case 'browser_click':
    case 'browser_wait':
    case 'browser_find':
    case 'browser_type':
    case 'browser_key':
    case 'browser_screenshot': {
      const page = pageOf(r)
      const multiUrls = s.name === 'web_fetch' && Array.isArray(a.urls) ? a.urls.filter((u: unknown) => typeof u === 'string') : []
      if (s.name === 'web_fetch' && multiUrls.length > 1) {
        const pages = [...(r ?? '').matchAll(/^# (.*)\n(https?:\/\/\S+)/gm)].map((m) => ({ title: m[1]!.trim(), url: m[2]! })).filter((p) => hostOf(p.url))
        return {
          icon: 'globe',
          title: vt(tx('chat.leyendoNPaginas', { n: multiUrls.length }), tx('chat.leyoNPaginas', { n: multiUrls.length })),
          note: r === undefined ? undefined : pages.length ? plural(pages.length, tx('chat.pagina'), tx('chat.paginas')) : undefined,
          links: pages.length ? pages : undefined,
        }
      }
      const url = page.url ?? (typeof a.url === 'string' ? a.url : multiUrls[0] ?? r?.match(/^Captura de (https?:\/\/\S+)/)?.[1])
      const host = hostOf(url)
      const href = host && url ? cleanUrl(url) : undefined
      const action: Record<string, [string, string]> = {
        browser_open: host ? [tx('chat.abriendoSite', { site: site(host) }), tx('chat.abrioSite', { site: site(host) })] : [tx('chat.abriendoUnaPagina'), tx('chat.abrioUnaPagina')],
        browser_snapshot: host ? [tx('chat.leyendoSite', { site: site(host) }), tx('chat.leyoSite', { site: site(host) })] : [tx('chat.leyendoLaPagina'), tx('chat.leyoLaPagina')],
        browser_back: [tx('chat.volviendoAtras'), tx('chat.volvioAtras')],
        browser_scroll: [tx('chat.desplazandosePorLaPagina'), tx('chat.seDesplazoPorLaPagina')],
        browser_click: [tx('chat.pulsandoEnLaPagina'), tx('chat.pulsoEnLaPagina')],
        browser_wait: a.texto || a.text ? [tx('chat.esperandoAQueAparezcaClip', { clip: clip(a.texto ?? a.text, 40) }), tx('chat.esperoAClip', { clip: clip(a.texto ?? a.text, 40) })] : [tx('chat.esperandoALaPagina'), tx('chat.esperoALaPagina')],
        browser_find: a.texto || a.text ? [tx('chat.buscandoClipEnLaPagina', { clip: clip(a.texto ?? a.text, 40) }), tx('chat.buscoClipEnLaPagina', { clip: clip(a.texto ?? a.text, 40) })] : [tx('chat.buscandoEnLaPagina'), tx('chat.buscoEnLaPagina')],
        browser_type: [tx('chat.escribiendoEnLaPagina'), tx('chat.escribioEnLaPagina')],
        browser_key: [a.key ? tx('chat.pulsandoString', { String: String(a.key) }) : tx('chat.pulsandoUnaTecla'), a.key ? tx('chat.pulsoString', { String: String(a.key) }) : tx('chat.pulsoUnaTecla')],
        browser_screenshot: [tx('chat.capturandoLaPagina'), tx('chat.capturoLaPagina')],
      }
      const words = action[s.name]
      // Opening, reading and fetching name the site themselves; the other browser steps name it at the right.
      const names = s.name === 'web_fetch' || s.name === 'browser_open' || s.name === 'browser_snapshot'
      const title = words ? vt(...words) : host ? vt(tx('chat.leyendoSite', { site: site(host) }), tx('chat.leyoSite', { site: site(host) })) : vt(tx('chat.leyendoUnaPagina2'), tx('chat.leyoUnaPagina'))
      // A click, a key or a submit carries the agent's own «para qué» (the gate judged it on that): shown as said.
      const purpose = typeof a.para_que === 'string' && a.para_que.trim() ? clip(a.para_que.trim(), 90) : undefined
      // Waiting for and finding text already say it in the verb; a click on a point of the page has no words of its own.
      const detail = purpose ?? (s.name === 'browser_type' ? quoted(a.text, 40) : s.name === 'browser_wait' || s.name === 'browser_find' ? undefined : names && page.title ? clip(page.title, 90) : undefined)
      return { icon: 'globe', host, title, detail, note: page.failed ? tx('chat.noSePudoAbrir') : undefined, meta: !names && host ? site(host) : undefined, href }
    }
    case 'browser_handoff':
      // While it waits the step reads as what the agent is doing («Faro está esperándote en el navegador»).
      return { icon: 'handoff', title: vt(tx('chat.esperandoteEnElNavegador'), tx('chat.tePasoElNavegador')), detail: quoted(a.reason, 44) }
    case 'browser_select': {
      const host = hostOf(pageIn(r)?.url)
      return { icon: 'globe', host, title: vt(tx('chat.eligiendoUnaOpcion'), tx('chat.eligioUnaOpcion')), detail: quoted(a.option, 40), meta: host ? site(host) : undefined }
    }
    case 'browser_upload': {
      const files = (Array.isArray(a.files) ? a.files : []).map((f: unknown) => String(f ?? '').split('/').pop() ?? '').filter(Boolean)
      const host = hostOf(pageIn(r)?.url)
      const what = files.length > 1 ? tx('chat.nArchivos', { n: files.length }) : tx('chat.unArchivo')
      return { icon: 'attach', host, title: vt(tx('chat.subiendoWhat', { what }), tx('chat.subioWhat', { what })), detail: files.length === 1 ? quoted(files[0], 36) : files.length ? files.slice(0, 3).map((f: string) => clip(f, 28)).join(' · ') : undefined, meta: host ? site(host) : undefined }
    }
    case 'browser_actions': {
      const list = Array.isArray(a.steps) ? a.steps : []
      const host = hostOf(pageIn(r)?.url)
      return { icon: 'globe', host, title: list.length > 1 ? vt(tx('chat.haciendoPasosEnLaPagina', { pasos: pasos(list.length) }), tx('chat.hizoPasosEnLaPagina', { pasos: pasos(list.length) })) : vt(tx('chat.usandoLaPagina'), tx('chat.usoLaPagina')), detail: stepWords(list, BROWSER_STEP), meta: host ? site(host) : undefined }
    }
    case 'browser_show':
      return a.visible === false ? { icon: 'globe', title: vt(tx('chat.escondiendoElNavegador'), tx('chat.escondioElNavegador')) } : { icon: 'globe', title: vt(tx('chat.mostrandoteElNavegador'), tx('chat.teMostroElNavegador')) }
    case 'browser_fill_login':
      return { icon: 'vault', title: vt(tx('chat.iniciandoSesionConTuCuenta'), tx('chat.inicioSesionConTuCuenta')) }
    case 'browser_code':
    case 'mac_code':
      // The code is never in the step: only that one is being waited for, then put.
      return { icon: 'vault', title: vt(tx('chat.esperandoElCodigo'), tx('chat.pusoElCodigo')) }
    case 'browser_fill_card':
      return { icon: 'card', title: vt(tx('chat.rellenandoLaTarjeta'), tx('chat.rellenoLaTarjeta')) }
    case 'vault_prepare_account':
      return { icon: 'vault', title: vt(tx('chat.preparandoUnaCuentaParaElCofre'), tx('chat.preparoUnaCuentaParaElCofre')) }
    case 'payment_authorize':
      return { icon: 'card', title: vt(tx('chat.pidiendoPermisoParaPagar'), tx('chat.pidioPermisoParaPagar')), detail: a.merchant ? tx('chat.gramAtPlace', { x: q(a.merchant, 40) }) : undefined }
    case 'memory_search':
      return { icon: 'memory', title: vt(tx('chat.buscandoEnTuMemoria'), tx('chat.buscoEnTuMemoria')), detail: quoted(a.query) }
    case 'memory_about':
      return { icon: 'memory', title: a.name ? vt(tx('chat.repasandoLoQueSeDeQ', { q: q(a.name, 40) }), tx('chat.repasoLoQueSabeDeQ', { q: q(a.name, 40) })) : vt(tx('chat.repasandoLoQueSeDeTi'), tx('chat.repasoLoQueSabeDeTi')) }
    case 'memory_remember':
      return { icon: 'memory', title: vt(tx('chat.guardandoEnTuMemoria'), tx('chat.guardoEnTuMemoria')), detail: quoted(a.content, 70) }
    case 'memory_update':
      if (a.forget) return { icon: 'memory', title: vt(tx('chat.olvidandoUnRecuerdo'), tx('chat.olvidoUnRecuerdo')) }
      if (a.expired) return { icon: 'memory', title: vt(tx('chat.dandoPorVencidoUnRecuerdo'), tx('chat.dioPorVencidoUnRecuerdo')) }
      return { icon: 'memory', title: vt(tx('chat.corrigiendoUnRecuerdo'), tx('chat.corrigioUnRecuerdo')), detail: quoted(a.content) }
    case 'agent_note':
      return { icon: 'edit', title: vt(tx('chat.anotandoComoTrabajas'), tx('chat.anotoComoTrabajas')) }
    case 'task_schedule':
      return { icon: 'tasks', title: vt(tx('chat.programandoUnaTarea2'), tx('chat.programoUnaTarea')), detail: quoted(a.title) }
    case 'task_list':
      return { icon: 'tasks', title: vt(tx('chat.revisandoTusTareas'), tx('chat.revisoTusTareas')) }
    case 'task_cancel':
      return { icon: 'tasks', title: vt(tx('chat.cancelandoUnaTarea2'), tx('chat.canceloUnaTarea')) }
    case 'brief_publish':
      return { icon: 'sun', title: vt(tx('chat.preparandoTuResumenDelDia'), tx('chat.preparoTuResumenDelDia')) }
    case 'notify_user':
      return { icon: 'bell', title: vt(tx('chat.avisandote2'), tx('chat.teAviso')), detail: quoted(a.title) }
    case 'agent_ask':
      return { icon: 'chat', title: a.agent ? vt(tx('chat.consultandoAQ', { q: q(a.agent, 30) }), tx('chat.consultoAQ', { q: q(a.agent, 30) })) : vt(tx('chat.consultandoAOtroAgente2'), tx('chat.consultoAOtroAgente')), detail: quoted(a.question ?? a.task, 50) }
    case 'agent_task_create':
      return { icon: 'tasks', title: a.to ? vt(tx('chat.encargandoleAQ', { q: q(a.to, 30) }), tx('chat.leEncargoAQ', { q: q(a.to, 30) })) : vt(tx('chat.encargandoAOtroAgente'), tx('chat.encargoAOtroAgente')), detail: quoted(a.title, 50) }
    case 'calendar_events':
      return { icon: 'tasks', title: vt(tx('chat.mirandoTuCalendario2'), tx('chat.miroTuCalendario')), detail: Number(a.days) > 0 ? tx('chat.pluralDesdeHoy', { plural: plural(Number(a.days), tx('chat.dia'), tx('chat.dias')) }) : undefined }
    case 'calendar_create_event':
      return { icon: 'tasks', title: vt(tx('chat.creandoUnEvento'), tx('chat.creoUnEvento')), detail: quoted(a.title) }
    case 'reminder_create':
      return { icon: 'bell', title: vt(tx('chat.creandoUnRecordatorio2'), tx('chat.creoUnRecordatorio')), detail: quoted(a.title) }
    case 'imessage_send':
      return { icon: 'chat', title: vt(tx('chat.escribiendoleAWho', { who: who(a.to) }), tx('chat.leEscribioAWho', { who: who(a.to) })) }
    case 'messages_recent':
      return { icon: 'chat', title: a.contact ? vt(tx('chat.leyendoTusMensajesConQ', { q: q(a.contact, 40) }), tx('chat.leyoTusMensajesConQ', { q: q(a.contact, 40) })) : vt(tx('chat.leyendoTusMensajesRecientes'), tx('chat.leyoTusMensajesRecientes')) }
    case 'mail_search':
      return { icon: 'send', title: vt(tx('chat.buscandoEnTuCorreo'), tx('chat.buscoEnTuCorreo')), detail: quoted(a.query, 50) ?? (a.from ? tx('chat.gramFromWho', { x: q(a.from, 40) }) : undefined) }
    case 'mail_read':
      return { icon: 'send', title: vt(tx('chat.leyendoUnCorreo'), tx('chat.leyoUnCorreo')) }
    case 'mail_draft':
      return { icon: 'send', title: vt(tx('chat.preparandoUnCorreoParaWho', { who: who(a.to) }), tx('chat.preparoUnCorreoParaWho', { who: who(a.to) })), detail: quoted(a.subject) }
    case 'mail_send':
      return { icon: 'send', title: vt(tx('chat.enviandoUnCorreoAWho', { who: who(a.to) }), tx('chat.envioUnCorreoAWho', { who: who(a.to) })), detail: quoted(a.subject) }
    case 'contacts_find':
      return { icon: 'person', title: vt(tx('chat.buscandoEnContactos2'), tx('chat.buscoEnContactos')), detail: quoted(a.query, 40) }
    case 'notes_search':
      return { icon: 'edit', title: vt(tx('chat.buscandoEnNotas'), tx('chat.buscoEnNotas')), detail: quoted(a.query, 40) }
    case 'notes_read':
      return { icon: 'edit', title: vt(tx('chat.leyendoUnaNota'), tx('chat.leyoUnaNota')) }
    case 'notes_create':
      return { icon: 'edit', title: vt(tx('chat.creandoUnaNota2'), tx('chat.creoUnaNota')), detail: quoted(a.title) }
    case 'shortcuts_list':
      return { icon: 'layers', title: vt(tx('chat.revisandoTusAtajos'), tx('chat.revisoTusAtajos')) }
    case 'shortcuts_run':
      return { icon: 'layers', title: vt(tx('chat.ejecutandoUnAtajo2'), tx('chat.ejecutoUnAtajo')), detail: quoted(a.name, 40) }
    case 'shell_run':
      return { icon: 'wrench', title: vt(tx('chat.usandoLaTerminal2'), tx('chat.usoLaTerminal')), detail: q(a.command, 60) || undefined, mono: true }
    case 'mac_apps':
      return { icon: 'laptop', title: vt(tx('chat.mirandoLasAppsAbiertas'), tx('chat.miroLasAppsAbiertas')) }
    case 'mac_open_app':
      return { icon: 'laptop', title: vt(tx('chat.abriendoApp', { app }), tx('chat.abrioApp', { app })) }
    case 'mac_ui':
      return { icon: 'laptop', title: vt(tx('chat.mirandoApp', { app }), tx('chat.miroApp', { app })) }
    case 'mac_press':
    case 'mac_click':
      return { icon: 'laptop', title: vt(tx('chat.pulsandoEnApp', { app }), tx('chat.pulsoEnApp', { app })), detail: purposeOf(a) }
    case 'mac_set_text':
      return { icon: 'laptop', title: vt(tx('chat.escribiendoEnApp', { app }), tx('chat.escribioEnApp', { app })) }
    case 'mac_menu':
      return { icon: 'laptop', title: vt(tx('chat.usandoUnMenuDeApp', { app }), tx('chat.usoUnMenuDeApp', { app })), detail: purposeOf(a) ?? quoted(a.path, 40) }
    case 'mac_keyboard':
      return { icon: 'laptop', title: a.combo ? vt(tx('chat.pulsandoQEnApp', { q: q(a.combo, 20), app }), tx('chat.pulsoQEnApp', { q: q(a.combo, 20), app })) : vt(tx('chat.tecleandoEnApp', { app }), tx('chat.tecleoEnApp', { app })), detail: purposeOf(a) }
    case 'mac_screenshot':
      return { icon: 'laptop', title: a.app ? vt(tx('chat.capturandoApp', { app }), tx('chat.capturoApp', { app })) : vt(tx('chat.capturandoLaPantalla'), tx('chat.capturoLaPantalla')) }
    case 'mac_scroll':
      return { icon: 'laptop', title: vt(tx('chat.desplazandosePorApp', { app }), tx('chat.seDesplazoPorApp', { app })) }
    case 'mac_actions': {
      const list = Array.isArray(a.steps) ? a.steps : []
      return { icon: 'laptop', title: list.length > 1 ? vt(tx('chat.haciendoPasosEnApp', { pasos: pasos(list.length), app }), tx('chat.hizoPasosEnApp', { pasos: pasos(list.length), app })) : vt(tx('chat.usandoApp2', { app }), tx('chat.usoApp', { app })), detail: purposeOf(a) ?? stepWords(list, MAC_STEP) }
    }
    case 'mac_handoff':
      return { icon: 'handoff', title: vt(tx('chat.esperandoteEnTuMac'), tx('chat.tePasoElControlDeTuMac')), detail: quoted(a.reason, 44) }
    case 'finance_accounts':
      return { icon: 'card', title: vt(tx('chat.revisandoTusSaldos'), tx('chat.revisoTusSaldos')) }
    case 'finance_transactions':
      return { icon: 'card', title: vt(tx('chat.revisandoTusMovimientos'), tx('chat.revisoTusMovimientos')), detail: a.account ? tx('chat.gramFromWho', { x: q(a.account, 30) }) : undefined }
    case 'finance_sync':
      return { icon: 'card', title: vt(tx('chat.sincronizandoTusBancos'), tx('chat.sincronizoTusBancos')) }
    case 'finance_create_account':
      return { icon: 'card', title: a.name || a.nombre ? vt(tx('chat.creandoLaCuentaClip', { clip: clip(a.name ?? a.nombre, 30) }), tx('chat.creoLaCuentaClip', { clip: clip(a.name ?? a.nombre, 30) })) : vt(tx('chat.creandoUnaCuenta'), tx('chat.creoUnaCuenta')) }
    case 'proton_connect': {
      // Each step of connecting Proton by talking, said as what it is (server/src/tools/proton.ts).
      const said: Record<string, [string, string]> = {
        descargar: [tx('chat.protonPreparando'), tx('chat.protonPreparo')],
        instalar: [tx('chat.protonInstalando'), tx('chat.protonInstalo')],
        abrir: [tx('chat.protonAbriendo'), tx('chat.protonAbrio')],
        clave: [tx('chat.protonPidiendoClave'), tx('chat.protonPidioClave')],
        comprobar: [tx('chat.protonComprobando'), tx('chat.protonComprobo')],
        desconectar: [tx('chat.protonDesconectando'), tx('chat.protonDesconecto')],
      }
      return { icon: 'plug', title: vt(...(listed(said, a.paso) ?? [tx('chat.protonMirando'), tx('chat.protonMiro')])) }
    }
    case 'actual_status':
      return { icon: 'card', title: vt(tx('chat.mirandoComoEstaActual'), tx('chat.miroComoEstaActual')) }
    case 'actual_setup':
      return { icon: 'card', title: vt(tx('chat.preparandoActual'), tx('chat.preparoActual')) }
    case 'actual_open':
      return { icon: 'card', title: vt(tx('chat.abriendoActual'), tx('chat.abrioActual')), detail: typeof a.paso === 'string' || typeof a.step === 'string' ? clip(a.paso ?? a.step, 60) : undefined }
    case 'actual_screen':
      return { icon: 'card', title: vt(tx('chat.leyendoLaPantallaDeActual'), tx('chat.leyoLaPantallaDeActual')) }
    case 'actual_point': {
      const what = a.texto ?? a.text ?? a.label ?? a.elemento
      return { icon: 'card', title: what ? vt(tx('chat.senalandoteClip', { clip: clip(what, 30) }), tx('chat.teSenaloClip', { clip: clip(what, 30) })) : vt(tx('chat.senalandoteAlgoEnActual'), tx('chat.teSenaloAlgoEnActual')) }
    }
    case 'image_generate':
      return { icon: 'camera', title: vt(tx('chat.dibujandoUnaImagen'), tx('chat.dibujoUnaImagen')), detail: quoted(a.prompt, 50) }
    case 'plugin_create':
      return { icon: 'spark', title: vt(tx('chat.aprendiendoUnaHabilidad'), tx('chat.aprendioUnaHabilidad')), detail: quoted(a.name, 40) }
    case 'plugin_list':
      return { icon: 'spark', title: vt(tx('chat.repasandoHabilidades'), tx('chat.revisoSusHabilidades')) }
    case 'show_chart': {
      // What it showed, as its result carries it (or as it was asked, while it is under way).
      const shown = shownOf('show_chart', a, s.result?.visual) ?? { kind: 'chart', n: 1 }
      const detail = quoted(a.title ?? (Array.isArray(a.charts) ? a.charts[0]?.title : undefined), 50)
      if (shown.kind === 'chart') return { icon: 'activity', title: shown.n > 1 ? vt(tx('chat.preparandoUnTableroDe'), tx('chat.preparoUnTableroDeGraficas')) : vt(tx('chat.preparandoUnaGrafica2'), tx('chat.preparoUnaGrafica')), detail }
      if (shown.kind === 'showimage') return { icon: 'camera', title: shown.n > 1 ? vt(tx('chat.mostrandoUnasImagenes'), tx('chat.mostroNImagenes', { n: shown.n })) : vt(tx('chat.mostrandoUnaImagen2'), tx('chat.mostroUnaImagen')), detail }
      const w = WORDS[shown.kind]!
      return { icon: w.icon, title: vt(w.doing.replace(/…$/, ''), shown.n > 1 && w.many ? w.many.replace('{n}', String(shown.n)) : w.did), detail }
    }
    case 'show_table':
      return { icon: 'activity', title: vt(tx('chat.preparandoUnaTabla2'), tx('chat.preparoUnaTabla')), detail: quoted(a.title, 50) }
    case 'show_slides':
      return { icon: 'layers', title: vt(tx('chat.preparandoUnaPresentacion2'), tx('chat.preparoUnaPresentacion')), detail: quoted(a.title, 50) }
    case 'show_image': {
      // Its mode and its pictures as the result shows them: a gallery of four is four, whatever its list was called.
      const shown = shownOf('show_image', a, s.result?.visual)
      const mode = shown?.kind === 'showcompare' ? 'compare' : shown?.kind === 'showproof' ? 'proof' : ''
      const n = picturesOf(s)
      const title =
        mode === 'compare'
          ? vt(tx('chat.mostrandoUnaComparativa'), tx('chat.mostroUnaComparativa'))
          : mode === 'proof'
            ? vt(tx('chat.mostrandoUnPasoAPaso'), tx('chat.mostroUnPasoAPaso'))
            : n > 1
              ? vt(tx('chat.mostrandoUnasImagenes'), tx('chat.mostroNImagenes', { n }))
              : vt(tx('chat.mostrandoUnaImagen2'), tx('chat.mostroUnaImagen'))
      return { icon: 'camera', title, detail: quoted(a.title ?? a.caption, 50) }
    }
    case 'agent_directory':
      return { icon: 'team', title: a.agent ? vt(tx('chat.mirandoLaTarjetaDeQ', { q: q(a.agent, 30) }), tx('chat.miroLaTarjetaDeQ', { q: q(a.agent, 30) })) : vt(tx('chat.mirandoElEquipo2'), tx('chat.miroElEquipo')) }
    case 'agent_message':
      return { icon: 'chat', title: a.to ? vt(tx('chat.escribiendoleAQ', { q: q(a.to, 30) }), tx('chat.leEscribioAQ', { q: q(a.to, 30) })) : vt(tx('chat.escribiendoSobreUnEncargo'), tx('chat.escribioSobreUnEncargo')), detail: quoted(a.text, 50) }
    case 'agent_task_status':
      return { icon: 'tasks', title: a.task ? vt(tx('chat.revisandoUnEncargo2'), tx('chat.revisoUnEncargo')) : vt(tx('chat.revisandoEncargos'), tx('chat.revisoSusEncargos')) }
    case 'agent_task_cancel':
      return { icon: 'tasks', title: vt(tx('chat.cancelandoUnEncargo2'), tx('chat.canceloUnEncargo')), detail: quoted(a.reason, 50) }
    case 'agent_task_update': {
      const said: Record<string, [string, string]> = {
        completed: [tx('chat.entregandoElEncargo'), tx('chat.entregoElEncargo')],
        'input-required': [tx('chat.preguntandoSobreElEncargo'), tx('chat.preguntoSobreElEncargo')],
        failed: [tx('chat.diciendoQueNoPudoConEl'), tx('chat.dijoQueNoPudoConElEncargo')],
        rejected: [tx('chat.rechazandoElEncargo'), tx('chat.rechazoElEncargo')],
      }
      return { icon: 'tasks', title: vt(...(listed(said, a.state) ?? [tx('chat.informandoDelAvance'), tx('chat.informoDelAvance')])), detail: quoted(a.message, 50) }
    }
    case 'agent_artifact_read':
      return { icon: 'book', title: vt(tx('chat.leyendoUnDocumentoDelEncargo'), tx('chat.leyoUnDocumentoDelEncargo')) }
    case 'agent_handoff':
      return { icon: 'team', title: a.to ? vt(tx('chat.pasandoleLaConversacionAQ', { q: q(a.to, 30) }), tx('chat.lePasoLaConversacionAQ', { q: q(a.to, 30) })) : vt(tx('chat.pasandoLaConversacion2'), tx('chat.pasoLaConversacion')), detail: quoted(a.reason, 50) }
    case 'agent_grant_request':
      return { icon: 'approvals', title: a.agent ? vt(tx('chat.pidiendoAccesoAQ', { q: q(a.agent, 30) }), tx('chat.pidioAccesoAQ', { q: q(a.agent, 30) })) : vt(tx('chat.pidiendoAcceso2'), tx('chat.pidioAcceso')), detail: quoted(a.reason, 50) }
    case 'agent_create':
      return { icon: 'team', title: vt(tx('chat.creandoUnAgente2'), tx('chat.creoUnAgente')), detail: quoted(a.name, 30) }
    case 'board_create':
      return { icon: 'layers', title: vt(tx('chat.creandoUnTablero2'), tx('chat.creoUnTablero')), detail: quoted(a.title, 40) }
    case 'board_post':
      return { icon: 'layers', title: vt(tx('chat.publicandoEnUnTablero2'), tx('chat.publicoEnUnTablero')), detail: quoted(a.text, 50) }
    case 'board_read':
      return { icon: 'layers', title: vt(tx('chat.leyendoUnTablero2'), tx('chat.leyoUnTablero')), detail: /^[a-z]{2,4}_[a-z0-9]{6,}$/i.test(String(a.board ?? '')) ? undefined : quoted(a.board, 40) }
  }
  if (s.name.startsWith('mcp__') || s.name.startsWith('plugin__')) {
    const known = names.get(s.name)
    const icon = s.name.startsWith('mcp__') ? 'plug' : 'spark'
    if (known) return { icon, title: vt(tx('chat.usandoApp2', { app: known.app }), tx('chat.usoApp', { app: known.app })), detail: capitalize(known.action) }
    return s.name.startsWith('mcp__') ? { icon, title: vt(tx('chat.usandoUnaConexion2'), tx('chat.usoUnaConexion')), detail: toolLabel(s.name) } : { icon, title: vt(tx('chat.usandoUnaHabilidad2'), tx('chat.usoUnaHabilidad')), detail: toolLabel(s.name) }
  }
  const [kind, w] = words(s.name)
  // A tool without its own words says its name as it is («Board read»), the same while it runs and after.
  if (kind.startsWith('tool:')) return { icon: w.icon, title: w.did }
  return { icon: w.icon, title: vt(w.doing.replace(/…$/, ''), w.did) }
}

/**
 * The step in one line, as the live line and the bar say it: what the call does and what it acts on, taken from
 * the call itself — «Buscando «precio del oro»», «Leyendo kitco.com», «Usando la terminal: ls ~/Faro».
 */
export function stepLine(v: StepView): string {
  // A page already named by its site («Leyó kitco.com») doesn't add its long title to the line.
  const d = v.host && v.title.includes(site(v.host)) ? undefined : v.detail
  // A search says its query as the object of the verb: «Buscando «precio del oro»», not «Buscando en la web «…»».
  const title = d && /^(Buscando|Buscó|Busqué|Searching|Searched) (en la web|the web)$/.test(v.title) ? v.title.replace(/ (en la web|the web)$/, '') : v.title
  return d ? `${title}${/^[«“]/.test(d) ? ' ' : ': '}${d}` : title
}

/** The tools that hand the Mac or the agent's browser to the person and wait until she gives it back. */
export const HANDOFFS = new Set(['mac_handoff', 'browser_handoff', 'browser_verification'])

export interface Handoff {
  /** Where she has to act: the whole Mac (its keyboard and mouse) or the agent's browser window. */
  where: 'mac' | 'browser'
  /** What the agent needs her to do, in its own sentence. */
  reason?: string
  /** The browser's page site when it was handed over (from the browser, not the agent). */
  site?: string
}

/**
 * «Te toca»: the running agent handed the Mac or its browser to the person and is waiting for it back. The browser
 * from the server's picture only (a browser_handoff call waiting on her now: api/browser-control.ts), so a
 * handback, a Stop, a timeout or a restart never leaves it showing; the Mac from its unanswered mac_handoff call.
 */
export function pendingHandoff(s: State, conversationId: string): Handoff | undefined {
  const browser = browserHandoff(s.control, conversationId)
  if (browser) return browser
  if (!(conversationId in s.running)) return undefined
  const list = s.messages[conversationId] ?? []
  const done = new Set<string>()
  for (let k = list.length - 1; k >= 0; k--) {
    const m = list[k]!
    if (m.role === 'tool' && m.toolCallId) done.add(m.toolCallId)
    else if (m.role === 'assistant' && m.toolCalls?.length) {
      const c = m.toolCalls.find((x) => !done.has(x.id) && x.name === 'mac_handoff')
      if (c) {
        const reason = parseArgs(c.arguments).reason
        return { where: 'mac', reason: typeof reason === 'string' && reason.trim() ? reason.trim() : undefined }
      }
      break
    } else if (m.role === 'user' && !m.hidden) break
  }
  return undefined
}

/**
 * One step in words, as the chat says it (C4): what it does while it runs («Leyendo kitco.com») and, done, what the
 * agent did, in its own voice («Leí kitco.com»). The profile's «Lo que aprendió» says steps with this same function.
 */
export function sayStep(step: { name: string; args?: Record<string, any> | string; result?: string }, opts: { done?: boolean; names?: Map<string, ToolName> } = {}): string {
  const args = typeof step.args === 'string' ? parseArgs(step.args) : (step.args ?? {})
  const result = step.result === undefined ? undefined : ({ content: step.result } as Message)
  return stepLine(describeStep({ id: 'say', name: step.name, args, result, pending: !opts.done }, opts.names ?? connectorNames, !!opts.done))
}

/**
 * Closes what a cut-off answer left open (code fences, inline code, `**`, `__`, `*`, `_`) so a partial or
 * stopped reply never shows raw markers like "**Los…". A marker with nothing after it yet is dropped.
 */
export function closeMarkdown(src: string): string {
  const text = src.trimEnd()
  const fences = scanFences(text)
  if (fences.open) return `${text}\n${fences.open.mark.repeat(fences.open.len)}`
  // Code is blanked out (same length) so markers inside it don't count and positions stay valid.
  let masked = fences.masked.replace(/`[^`]*`/g, s => s.replace(/[^\n]/g, ' '))
  const open: { at: number; mark: string }[] = []
  const tick = masked.indexOf('`')
  if (tick >= 0) {
    open.push({ at: tick, mark: '`' })
    masked = masked.slice(0, tick)
  }
  for (const mark of ['**', '__']) {
    const hits = [...masked.matchAll(mark === '**' ? /\*\*/g : /__/g)]
    if (hits.length % 2) open.push({ at: hits[hits.length - 1]!.index!, mark })
    masked = masked.replaceAll(mark, '  ')
  }
  const space = (c: string | undefined) => c === undefined || /\s/.test(c)
  const word = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c)
  for (const mark of ['*', '_']) {
    let count = 0
    let last = -1
    for (let i = 0; i < masked.length; i++) {
      if (masked[i] !== mark) continue
      const before = masked[i - 1]
      const after = masked[i + 1]
      // List bullets and "2 * 3" are surrounded by spaces; snake_case is inside a word.
      if ((space(before) && space(after)) || (mark === '_' && word(before) && word(after))) continue
      count++
      last = i
    }
    if (count % 2) open.push({ at: last, mark })
  }
  let out = text
  for (const { at, mark } of open.sort((a, b) => b.at - a.at)) {
    if (!out.slice(at + mark.length).trim()) out = out.slice(0, at).trimEnd()
    else out += mark
  }
  return out
}

export const READS = new Set(['web_fetch', 'browser_open', 'browser_snapshot'])

/** The pages an answer stands on: what it read, or else the first results the search found. */
export function turnSources(messages: Message[]): Source[] {
  const calls = new Map(messages.flatMap((m) => m.toolCalls ?? []).map((c) => [c.id, c]))
  const read: Source[] = []
  const found: Source[] = []
  for (const m of messages) {
    if (m.role !== 'tool' || !m.toolCallId) continue
    const name = m.toolName ?? calls.get(m.toolCallId)?.name ?? ''
    if (READS.has(name)) {
      const multi = name === 'web_fetch' ? [...m.content.matchAll(/^# (.*)\n(https?:\/\/\S+)/gm)] : []
      if (multi.length > 1) {
        for (const hit of multi) {
          const u = hit[2]!
          if (hostOf(u)) read.push({ title: hit[1]!.trim(), url: u, from: m.id })
        }
      } else {
        const page = pageOf(m.content)
        // A human-verification page was not read (Faro never reads one): it is no source.
        if (page.url && !page.failed && hostOf(page.url) && !/página de verificación humana/.test(m.content)) read.push({ title: page.title ?? '', url: page.url, from: m.id })
      }
    } else if (name === 'web_search' || name === 'web_reddit') {
      const page = name === 'web_reddit' ? pageOf(m.content) : {}
      if (page.url && hostOf(page.url)) read.push({ title: page.title ?? '', url: page.url, from: m.id })
      else found.push(...searchSources(m.content).map((s) => ({ ...s, from: m.id })))
    }
  }
  const seen = new Set<string>()
  return (read.length ? read : found.slice(0, 4)).filter((s) => {
    const key = cleanUrl(s.url).replace(/\/$/, '')
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** The agent's declared «para qué» on an action (tools/effects.ts on the server), when it gave one. */
function purposeOf(a: Record<string, unknown>): string | undefined {
  return typeof a.para_que === 'string' && a.para_que.trim() ? clip(a.para_que.trim(), 90) : undefined
}
