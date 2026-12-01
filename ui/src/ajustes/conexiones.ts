import { visible } from '../components/approval-words.ts'
import { sameSite } from '../components/site.ts'
import { list } from '../fmt.ts'
import { t, type Key } from '../i18n/index.ts'

/*
 * Conexiones, antes de dibujarlas: lo que el servidor cuenta de cada servicio conectado como una palabra tranquila y
 * lo único que se puede hacer con él ahora; el catálogo, ordenado; lo que envía cada formulario; y lo que se puede
 * afirmar del calendario de la Mac. Sin React y sin DOM (ui/test/conexiones.test.ts).
 *
 * Todo lo que un servicio dice de sí mismo (su nombre, su descripción, su error) es texto de fuera: se enseña en una
 * línea, cortado y con lo invisible a la vista. Nunca es una instrucción y nunca es HTML.
 */

// ── Texto de fuera ──

/** Una ristra larga de letras y números puede ser una llave que el servicio repite en su error: no se enseña. */
const KEY_LIKE = /[A-Za-z0-9_+=-]{24,}/g

/** Texto que escribió otro, para leerlo: una sola línea, lo invisible marcado, cortado a `max` caracteres. */
export function outside(text: unknown, max = 60): string {
  if (typeof text !== 'string') return ''
  const flat = [...visible(text.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ')).trim()]
  return flat.length <= max ? flat.join('') : `${flat.slice(0, max - 1).join('').trimEnd()}…`
}

// ── Apps y servicios ──

/** Un servicio conectado, como lo da `GET /api/mcp` (lo que aquí se usa). */
export interface Service {
  id: string
  name: string
  enabled: boolean
  connected?: boolean
  connecting?: boolean
  toolCount?: number
  error?: string | null
  authUrl?: string | null
  /** Su dirección (una conexión por http) y, si salió del catálogo, de qué entrada. */
  url?: string | null
  catalogId?: string | null
  /** `ready | connecting | needs_sign_in | connected_without_tools | error | disabled` (server/src/services/mcp.ts). */
  state?: string
}

export type ServiceState = 'ready' | 'paused' | 'signin' | 'connecting' | 'empty' | 'down'

/** La marca con la que el servidor dice «falta que ella entre» cuando no trae dirección. */
const SIGN_IN = 'Falta iniciar sesión'

/**
 * Dónde está un servicio. «Conectado» solo se dice de uno que puede usarse ahora mismo: encendido, con conexión,
 * sin fallo y con algo que ofrecer. Todo lo demás tiene su propia palabra.
 */
export function serviceState(s: Service): ServiceState {
  if (!s.enabled) return 'paused'
  if (s.connecting) return 'connecting'
  if (s.authUrl || s.state === 'needs_sign_in' || s.error === SIGN_IN) return 'signin'
  if (s.error) return 'down'
  if (!s.connected) return s.state === 'connecting' ? 'connecting' : 'down'
  return s.toolCount ? 'ready' : 'empty'
}

const STATE: Record<ServiceState, Key> = {
  ready: 'conexiones.conectado',
  paused: 'conexiones.pausado',
  signin: 'conexiones.necesitaEntrar',
  connecting: 'conexiones.conectando',
  empty: 'conexiones.sinNada',
  down: 'conexiones.noResponde',
}

export type ServiceAction = 'pause' | 'resume' | 'signin' | 'retry'

/**
 * Lo único que se ofrece junto a «Quitar». Entrar solo se ofrece en la Mac: la página del servicio devuelve el
 * navegador a esta Mac (127.0.0.1), y desde el iPhone no llegaría.
 */
export function serviceAction(state: ServiceState, onMac: boolean): ServiceAction | null {
  switch (state) {
    case 'ready':
      return 'pause'
    case 'paused':
      return 'resume'
    case 'signin':
      return onMac ? 'signin' : null
    case 'empty':
    case 'down':
      return 'retry'
    default:
      return null
  }
}

export const ACTION: Record<ServiceAction, Key> = {
  pause: 'conexiones.pausar',
  resume: 'conexiones.reanudar',
  signin: 'conexiones.volverAEntrar',
  retry: 'conexiones.reintentar',
}

/** Una línea de la lista: su nombre, su estado en una palabra y, si no responde, lo que dice (texto de fuera). */
export function serviceLine(s: Service): { name: string; state: ServiceState; words: string; says: string } {
  const state = serviceState(s)
  const says = state === 'down' && s.error && s.error !== SIGN_IN ? outside(s.error.replace(KEY_LIKE, '…'), 120) : ''
  return { name: outside(s.name, 40) || t('conexiones.sinNombre'), state, words: t(STATE[state]), says }
}

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/

/**
 * La página para entrar la da el servicio: es una dirección de fuera. Solo se abre si es una página cifrada (o de
 * esta misma Mac) y no lleva usuario ni contraseña dentro; si no, no se abre nada.
 */
export function signInUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 8000) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.username || url.password) return null
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.test(url.hostname)) ? url.href : null
}

/** El sitio de una dirección, para decirle a dónde se le abrió el navegador. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

export interface SignIn {
  /** La página, ya comprobada por `signInUrl`. */
  url: string
  /** Su sitio, para decírselo antes de abrir nada. */
  host: string
  /** No es el sitio de la conexión ni el que el catálogo da para ella: se dice tal cual. */
  foreign: boolean
}

/** El sitio de una dirección o de un dominio suelto («notion.so»), o nada. */
function siteOfAddress(raw: unknown): string {
  if (typeof raw !== 'string' || !raw || raw.length > 8000) return ''
  return hostOf(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`)
}

/**
 * A dónde lleva «Entrar», decidido antes de abrir nada. La página la dicta el servicio conectado, así que primero se
 * le dice a ella el sitio («Se abrirá X») y es ella quien va. `own` son las direcciones que ya son de esa conexión:
 * la suya y las que el catálogo da para su entrada. Si la página no está en ninguno de esos sitios (ni en esta Mac),
 * es `foreign` y la línea lo dice («no es el sitio de Notion»). Una dirección que no se puede abrir no da plan.
 */
export function signInPlan(authUrl: unknown, own: readonly unknown[]): SignIn | null {
  const url = signInUrl(authUrl)
  if (!url) return null
  const host = hostOf(url)
  const here = LOOPBACK.test(new URL(url).hostname)
  const sites = own.map(siteOfAddress).filter(Boolean)
  const theirs = sites.some((o) => sameSite(o, host)) || SIGN_IN_DOORS.some((d) => d.doors.includes(host) && sites.some((o) => d.houses.some((h) => sameSite(o, h))))
  return { url, host, foreign: !here && !theirs }
}

/**
 * Casas que entran por una puerta con otro dominio que el suyo: la de Microsoft vive en microsoftonline.com y
 * live.com. Solo esas páginas exactas, y solo para una conexión que ya es de esa casa; sin esto la línea diría
 * «no es el sitio de Microsoft» de su propia página de entrada.
 */
const SIGN_IN_DOORS: { houses: string[]; doors: string[] }[] = [
  { houses: ['microsoft.com', 'cloud.microsoft', 'outlook.com', 'live.com', 'office.com'], doors: ['login.microsoftonline.com', 'login.live.com', 'login.microsoft.com'] },
  { houses: ['google.com', 'googleapis.com'], doors: ['accounts.google.com'] },
  { houses: ['todoist.com', 'todoist.net'], doors: ['todoist.com'] },
]

/** «Calendario y 2 servicios»: la línea de Ajustes. Nada se afirma de lo que todavía no se ha leído. */
export function connectionsLine(calendar: boolean | undefined, services: Service[] | undefined): string {
  const states = (services ?? []).map(serviceState)
  const ready = states.filter((s) => s === 'ready').length
  const waiting = states.filter((s) => s === 'signin').length
  const parts = [calendar ? t('conexiones.calendario') : '', ready ? t('conexiones.nServicios', { n: ready }) : '', waiting ? t('conexiones.nNecesitan', { n: waiting }) : ''].filter(Boolean)
  if (parts.length) return list(parts)
  return calendar === undefined || services === undefined ? t('conexiones.ver') : t('conexiones.nada')
}

// ── El catálogo ──

export interface CatalogField {
  key: string
  label: string
  secret?: boolean
  optional?: boolean
  default?: string
  helpUrl?: string
}

/** Una entrada de `GET /api/mcp/catalog` (lo que aquí se usa). */
export interface CatalogEntry {
  id: string
  name: string
  vendor?: string
  category?: string
  description?: string
  summary?: string
  transport: 'stdio' | 'http' | 'sse'
  auth: 'oauth-dcr' | 'oauth-manual' | 'api-key' | 'none'
  oauthCallback?: string
  url?: string
  /** El sitio de quien lo hace («notion.so»). */
  domain?: string
  fields: CatalogField[]
  docs?: string
  featured?: boolean
  developer?: boolean
  hidden?: boolean
  /** Una preparación propia (Proton): no cabe en un formulario. */
  setup?: string
  installed?: { id: string } | null
}

export type How = 'account' | 'key' | 'ownApp' | 'mac' | 'macApp' | 'open'

/** Cómo se conecta una entrada, para decirlo en dos palabras antes de que elija. */
export function entryHow(e: CatalogEntry): How {
  if (e.auth === 'oauth-dcr') return 'account'
  if (e.auth === 'api-key') return 'key'
  if (e.auth === 'oauth-manual') return 'ownApp'
  if (e.transport === 'stdio') return 'mac'
  return /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(e.url ?? '') ? 'macApp' : 'open'
}

/**
 * Lo que se puede ofrecer: lo que no está ya conectado, no está escondido, no necesita una preparación propia y
 * puede llegar a conectarse (una que pide «tu propia app» sin dejar dónde escribirla no conecta).
 */
export const connectable = (e: CatalogEntry) => !e.hidden && !e.setup && !e.installed && !(e.auth === 'oauth-manual' && !e.fields?.length)

/** Elegirla ya la conecta: no hay nada que escribir. */
export const startsAtOnce = (e: CatalogEntry) => !e.fields?.length

const HOW_RANK: Record<How, number> = { account: 1, open: 1, macApp: 2, mac: 2, key: 3, ownApp: 4 }

/** El catálogo para elegir: lo destacado, luego lo que conecta en un paso, luego lo que pide más; filtrado por lo escrito. */
export function catalogChoices(entries: CatalogEntry[], filter = ''): CatalogEntry[] {
  const q = filter.trim().toLocaleLowerCase()
  const rank = (e: CatalogEntry) => (e.featured ? 0 : HOW_RANK[entryHow(e)] + (e.developer ? 4 : 0))
  return entries
    .filter(connectable)
    .filter((e) => !q || [e.name, e.vendor, e.summary, e.description, e.category].some((s) => (s ?? '').toLocaleLowerCase().includes(q)))
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
}

/**
 * Lo que se envía al conectar una entrada con campos: solo sus campos, sin espacios alrededor. Uno vacío no se envía
 * (el servidor pone su valor de fábrica); si es obligatorio y no tiene, se dice cuál falta y no se envía nada.
 */
export function catalogValues(e: CatalogEntry, form: Record<string, string>): { values: Record<string, string> } | { missing: string } {
  const values: Record<string, string> = {}
  for (const f of e.fields ?? []) {
    const v = (form[f.key] ?? '').trim()
    if (v) values[f.key] = v
    else if (!f.optional && !f.default) return { missing: f.label }
  }
  return { values }
}

// ── Añadir por dirección ──

function privateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host)
  const [a, b] = v4 ? [Number(v4[1]), Number(v4[2])] : [-1, -1]
  return host === 'localhost' || host === '::1' || a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.local$/.test(host)
}

/** «mcp.uber.com» → «Uber»: un nombre para una conexión a la que ella no puso ninguno. */
export function nameFromAddress(hostname: string): string {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':')) return host
  const labels = host.split('.')
  const tld = labels.length > 2 && labels.at(-1)!.length === 2 && ['co', 'com', 'org', 'net', 'gob', 'gov', 'ac'].includes(labels.at(-2)!) ? 2 : 1
  const core = labels[labels.length - tld - 1] ?? host
  return core.charAt(0).toUpperCase() + core.slice(1)
}

export interface AddressBody {
  name: string
  transport: 'http'
  url: string
  headers: Record<string, string>
}

/**
 * Lo que envía «Añadir por dirección»: la dirección (cifrada, o de su propia red; sin usuario ni contraseña dentro),
 * la llave como cabecera `Authorization: Bearer …` solo si la escribió, y un nombre (el suyo, o el del sitio).
 * La llave nunca va en la dirección ni en el nombre.
 */
export function byAddress(form: Record<string, string>): { body: AddressBody } | { problem: Key } {
  const raw = (form.url ?? '').trim()
  if (!raw || /\s/.test(raw)) return { problem: 'conexiones.direccionMala' }
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`)
  } catch {
    return { problem: 'conexiones.direccionMala' }
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || !url.hostname) return { problem: 'conexiones.direccionMala' }
  if (url.protocol === 'http:' && !privateHost(url.hostname)) return { problem: 'conexiones.direccionSinCifrar' }
  const key = (form.key ?? '').trim().replace(/^Bearer\s+/i, '')
  // Una cabecera solo lleva letras, números y signos corrientes: ni espacios ni saltos de línea.
  if (key && !/^[\x21-\x7e]+$/.test(key)) return { problem: 'conexiones.llaveMala' }
  const name = (form.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) || nameFromAddress(url.hostname)
  return { body: { name, transport: 'http', url: url.href, headers: key ? { Authorization: `Bearer ${key}` } : {} } }
}

// ── Lo que he instalado ──

export interface Plugin {
  slug: string
  name: string
  description?: string
  network?: boolean
  enabled: boolean
}

/** Un plugin que trae Faro y ella borró: `GET /api/plugins/recoverable`; `POST /api/plugins/:slug/restore` lo devuelve. */
export interface RecoverablePlugin {
  slug: string
  name: string
  description?: string
}
export const RECOVERABLE_PLUGINS = '/api/plugins/recoverable'
export const restorePath = (slug: string) => `/api/plugins/${encodeURIComponent(slug)}/restore`

/** Su nombre y qué es (texto de fuera), o, si no dice nada, que lo traía Faro y ella lo quitó. */
export function recoverableWords(p: RecoverablePlugin): { name: string; what: string } {
  return { name: outside(p.name, 40) || outside(p.slug, 40), what: outside(p.description ?? '', 90) || t('conexiones.borradoQueTrajeFaro') }
}

/** Algo que Faro instaló: su nombre y qué es en pocas palabras (lo escribió quien lo hizo: texto de fuera). */
export function pluginWords(p: Plugin): { name: string; what: string } {
  const what = [outside(p.description, 90), p.network ? t('conexiones.usaInternet') : '', p.enabled ? '' : t('conexiones.pausado')].filter(Boolean).join(' · ')
  return { name: outside(p.name, 40) || outside(p.slug, 40), what }
}

// ── Tu calendario de la Mac ──

/**
 * `GET /api/calendar/state` da los cambios del calendario desde un punto, y con ellos cómo está el de la Mac. Se
 * pide desde el punto más lejano posible: no vuelve ningún evento, solo el estado.
 */
export const CALENDAR_STATE = `/api/calendar/state?after=${Number.MAX_SAFE_INTEGER}`

export interface AppleCalendar {
  enabled: boolean
  /** `ask | granted | denied | restricted | writeOnly | unavailable`. */
  permission: string
  failed?: boolean
}

/** Faro lo está leyendo de verdad: encendido y con el permiso de macOS. */
export const calendarOn = (a: AppleCalendar | undefined) => !!a?.enabled && a.permission === 'granted'

/**
 * El interruptor y su línea tranquila. Apagado, avisa de que encenderlo es lo que hace que macOS pregunte; encendido
 * sin permiso, lo dice (no afirma que lo lee) y deja volver a pedirlo.
 */
export function calendarWords(a: AppleCalendar, onMac: boolean): { on: boolean; can: boolean; line: string; retry: boolean } {
  if (a.permission === 'unavailable') return { on: a.enabled, can: a.enabled, line: t('conexiones.calNoHay'), retry: false }
  if (!a.enabled) return { on: false, can: true, line: t(onMac ? 'conexiones.calAlEncender' : 'conexiones.calAlEncenderMac'), retry: false }
  if (a.permission === 'granted') return { on: true, can: true, line: a.failed ? t('conexiones.calFallo') : '', retry: !!a.failed }
  return { on: true, can: true, line: t(a.permission === 'ask' ? 'conexiones.calSinPermiso' : 'conexiones.calNegado'), retry: true }
}

// ── Qué puedo usar ──

export interface Capability {
  group: string
  name: string
  enabled: boolean
}

const CAPABILITY: Record<string, Key> = {
  web: 'conexiones.capWeb',
  browser: 'conexiones.capBrowser',
  mac: 'conexiones.capMac',
  apps: 'conexiones.capApps',
  mail: 'conexiones.capMail',
  contacts: 'conexiones.capContacts',
  notes: 'conexiones.capNotes',
  shortcuts: 'conexiones.capShortcuts',
  messages: 'conexiones.capMessages',
  images: 'conexiones.capImages',
  visuals: 'conexiones.capVisuals',
  finance: 'conexiones.capFinance',
  credentials: 'conexiones.capCredentials',
  payments: 'conexiones.capPayments',
  plugins: 'conexiones.capPlugins',
  shell: 'conexiones.capShell',
}

/** Cada cosa que Faro puede usar, en palabras de ella; una que este código aún no conoce, con el nombre del servidor. */
export const capabilityName = (c: Capability) => (Object.hasOwn(CAPABILITY, c.group) ? t(CAPABILITY[c.group]!) : outside(c.name, 40) || outside(c.group, 40))
