import { visible } from '../components/approval-words.ts'
import { ago, currency, dayMonth, list, money, num, pct } from '../fmt.ts'
import { fromBrowser } from '../api/failed.ts'
import { t, type Key } from '../i18n/index.ts'
import { resolveEffort, supportedEfforts, type ModelEffort } from '../../../shared/model-policy.ts'

/*
 * Lo que Ajustes dice, antes de dibujarlo: cada cosa del servidor (una regla, el estado de la red privada, una
 * actualización, lo que hay en el Cofre) como una frase. Sin React y sin DOM (ui/test/ajustes-logic.test.ts).
 */

/** Un fallo, como frase: la del servidor tal cual; de la app de la Mac, sin el prefijo que le pone Electron. */
export function sentence(e: unknown): string {
  const text = e instanceof Error ? (fromBrowser(e) ? '' : e.message) : typeof e === 'string' ? e : ''
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, '').trim() || t('ajustes.noSePudo')
}

// ── «No me preguntes más»: las reglas ──

export interface Rule {
  id: string
  agentId: string | null
  category: string
  tool: string
  conditions: {
    domain?: string
    merchant?: string
    app?: string
    currency?: string
    maxAmountCents?: number
    budget?: { amountCents: number; period: 'day' | 'week' | 'month' }
    maxPayments?: { count: number; period: 'day' | 'week' | 'month' }
    purchase?: { what?: string }
  }
  effect: 'allow' | 'ask' | 'deny'
  note?: string
  expiresAt: string | null
}

/** Una regla que todavía decide algo (el servidor devuelve también las caducadas). */
export const isLive = (r: Pick<Rule, 'expiresAt'>, now = Date.now()) => !r.expiresAt || Date.parse(r.expiresAt) > now

/**
 * Quitar una regla viva de «pregúntame» o «nunca» deja a Faro hacer más: el servidor pide la prueba fuerte (Touch ID
 * en la Mac, Face ID firmado en el iPhone). Quitar un «sin preguntar» no pide nada. Como `removingWidens` del servidor.
 */
export const removalNeedsProof = (r: Pick<Rule, 'effect' | 'expiresAt'>, now = Date.now()) => r.effect !== 'allow' && isLive(r, now)

const WHAT: Record<string, Key> = {
  '*': 'ajustes.queTodo',
  memory: 'ajustes.queMemory',
  tasks: 'ajustes.queTasks',
  notify: 'ajustes.queNotify',
  agents: 'ajustes.queAgents',
  web: 'ajustes.queWeb',
  browser: 'ajustes.queBrowser',
  browser_submit: 'ajustes.queBrowserSubmit',
  credentials: 'ajustes.queCredentials',
  payments: 'ajustes.quePayments',
  mac: 'ajustes.queMac',
  mac_sensitive: 'ajustes.queMacSensitive',
  apps: 'ajustes.queApps',
  messages: 'ajustes.queMessages',
  finance: 'ajustes.queFinance',
  images: 'ajustes.queImages',
  visuals: 'ajustes.queVisuals',
  plugins: 'ajustes.quePlugins',
  shell: 'ajustes.queShell',
  mcp: 'ajustes.queMcp',
}
const TOOL: [RegExp, Key][] = [
  [/^mail_send/, 'ajustes.queMailSend'],
  [/^mail_draft/, 'ajustes.queMailDraft'],
  [/^imessage_send/, 'ajustes.queImessage'],
  [/^(calendar_create|reminder_create)/, 'ajustes.queCalendar'],
]
const PER: Record<string, Key> = { day: 'ajustes.porDia', week: 'ajustes.porSemana', month: 'ajustes.porMes' }
const EFFECT: Record<Rule['effect'], Key> = { allow: 'ajustes.reglaPermite', ask: 'ajustes.reglaPregunta', deny: 'ajustes.reglaNunca' }

/**
 * Una regla, en una frase: qué (la herramienta si la nombra, si no su clase), dónde, hasta cuánto, quién y hasta
 * cuándo. «Sin preguntarte: pagar en amazon.com, hasta 30,00 € cada vez, solo hoy.»
 */
export function ruleSentence(r: Rule, agents: { id: string; name: string }[] = [], now = new Date()): string {
  const c = r.conditions ?? {}
  const money = (cents: number) => currency(cents / 100, c.currency || 'USD')
  const tool = r.tool && r.tool !== '*' ? TOOL.find(([re]) => re.test(r.tool))?.[1] : undefined
  const what = c.purchase?.what ? t('ajustes.queCompra', { what: c.purchase.what }) : tool ? t(tool) : WHAT[r.category] ? t(WHAT[r.category]!) : r.category
  const place = c.domain || c.merchant || c.app
  const parts = [place ? t('ajustes.enSitio', { what, place }) : what]
  if (c.maxAmountCents) parts.push(t('ajustes.hastaCadaVez', { money: money(c.maxAmountCents) }))
  if (c.budget?.amountCents) parts.push(t('ajustes.comoMucho', { money: money(c.budget.amountCents), per: t(PER[c.budget.period] ?? 'ajustes.porMes') }))
  if (c.maxPayments?.count) parts.push(t('ajustes.pagosComoMucho', { n: c.maxPayments.count, per: t(PER[c.maxPayments.period] ?? 'ajustes.porMes') }))
  const agent = r.agentId ? agents.find((a) => a.id === r.agentId)?.name : undefined
  if (agent) parts.push(t('ajustes.soloAgente', { name: agent }))
  if (r.expiresAt) {
    const until = new Date(r.expiresAt)
    parts.push(until.toDateString() === now.toDateString() ? t('ajustes.soloHoy') : t('ajustes.hastaElDia', { day: dayMonth(until) }))
  }
  return t(EFFECT[r.effect] ?? 'ajustes.reglaPermite', { que: parts.join(', ') })
}

/** Lo que firma un iPhone con Face ID para borrarlo todo; como `eraseMessage()` del servidor. */
export const eraseSigningMessage = (nonce: string) => `faro-erase:v1:${nonce}`

/** La frase que hay que escribir para borrar: la de su idioma (el servidor acepta la de cualquiera). */
export const erasePhraseTyped = (typed: string) => typed.trim().toLocaleLowerCase() === t('ajustes.fraseBorrar')

// ── Con qué piensa ──

/** El modelo con el que empieza cada proveedor (los mismos que el servidor da a un agente nuevo). */
export const PREFERRED: Record<string, string> = {
  deepseek: 'deepseek-flash',
  venice: 'qwen-3-8-flash',
  groq: 'openai/gpt-oss-120b',
  anthropic: 'claude-sonnet-5',
  openai: 'gpt-5',
  xai: 'grok-4',
  openrouter: 'deepseek/deepseek-chat',
  commandcode: 'deepseek/deepseek-v4.1-flash',
  google: 'gemini-3.8-flash',
}
/** El que se ofrece primero a quien no tiene ninguno. */
export const RECOMMENDED = 'deepseek'

export interface ModelInfo {
  id: string
  label?: string
  tools?: boolean
  /** Cuánto puede pensar, según su proveedor (server/src/providers: lo que el propio catálogo o el proveedor dicen). */
  reasoning?: boolean
  reasoningLevels?: ModelEffort[]
  reasoningDefault?: ModelEffort
}

// ── Cuánto piensa ──

const EFFORT_WORD: Record<ModelEffort, Key> = {
  off: 'ajustes.esfuerzoNada',
  minimal: 'ajustes.esfuerzoMinimo',
  low: 'ajustes.esfuerzoPoco',
  medium: 'ajustes.esfuerzoNormal',
  high: 'ajustes.esfuerzoMucho',
  xhigh: 'ajustes.esfuerzoMuchisimo',
  max: 'ajustes.esfuerzoMaximo',
}

/**
 * Los niveles de esfuerzo que ese modelo admite de verdad (cada proveedor tiene los suyos: shared/model-policy.ts),
 * con «Automático» delante diciendo cuál elige Faro por su cuenta. Vacío cuando el modelo no deja elegir: entonces
 * no se enseña nada. `chosen` es lo que está en uso: lo que ella eligió, si ese modelo lo admite; si no, automático.
 */
export function effortChoices(provider: string, model: string, wanted: string | undefined, info?: ModelInfo): { options: { value: 'auto' | ModelEffort; label: string }[]; chosen: 'auto' | ModelEffort } {
  const levels = supportedEfforts(provider, model, info)
  if (levels.length < 2) return { options: [], chosen: 'auto' }
  const auto = resolveEffort(provider, model, 'auto', info)
  const options = [{ value: 'auto' as const, label: t('ajustes.esfuerzoAuto', { level: t(EFFORT_WORD[auto]).toLowerCase() }) }, ...levels.map((value) => ({ value, label: t(EFFORT_WORD[value]) }))]
  return { options, chosen: levels.includes(wanted as ModelEffort) ? (wanted as ModelEffort) : 'auto' }
}

/** El modelo para estrenar un proveedor: el preferido si está en su lista, si no el primero que sabe usar herramientas. */
export function firstModel(provider: string, models: ModelInfo[]): string | undefined {
  const preferred = PREFERRED[provider]
  if (preferred && (!models.length || models.some((m) => m.id === preferred))) return preferred
  return (models.find((m) => m.tools !== false) ?? models[0])?.id ?? preferred
}

/** La lista para elegir: el que usa ahora y el recomendado arriba, los demás como vienen; filtrada por lo escrito. */
export function modelChoices(provider: string, models: ModelInfo[], current: string | undefined, filter = ''): ModelInfo[] {
  const q = filter.trim().toLocaleLowerCase()
  const rank = (m: ModelInfo) => (m.id === current ? 0 : m.id === PREFERRED[provider] ? 1 : 2)
  return models
    .filter((m) => !q || m.id.toLocaleLowerCase().includes(q) || (m.label ?? '').toLocaleLowerCase().includes(q))
    .map((m, i) => [m, i] as const)
    .sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1])
    .map(([m]) => m)
}

/** «DeepSeek · deepseek-flash». Si su proveedor ya no está conectado, lo dice: con ese modelo no puede pensar. */
export function modelLine(agent: { provider?: string; model?: string } | undefined, providers: ProviderLike[]): string {
  if (!agent?.provider) return t('ajustes.sinModelo')
  const provider = providers.find((p) => p.id === agent.provider)
  const label = provider?.label ?? agent.provider
  if (provider && provider.configured !== undefined && !isOn(provider)) return t('ajustes.modeloSinConectar', { label })
  return agent.model ? `${label} · ${agent.model}` : label
}

/** Un proveedor, con lo poco que estas frases necesitan de él. */
export interface ProviderLike {
  id: string
  label: string
  auth?: string
  experimental?: boolean
  configured?: boolean
  enabled?: boolean
}

/** Conectado de verdad: tiene su llave (o su sesión) y no está apagado. */
export const isOn = (p: Pick<ProviderLike, 'configured' | 'enabled'> | undefined) => !!p?.configured && !!p.enabled

/**
 * Cómo se conecta un proveedor además de (o en vez de) pegar una llave: entrando con la cuenta de ChatGPT, o en un
 * toque en el navegador con OpenRouter. Las dos cosas las empieza solo la app de la Mac.
 */
export function signInKind(p: Pick<ProviderLike, 'id' | 'auth'>): 'chatgpt' | 'openrouter' | null {
  if (p.auth === 'oauth') return p.id === 'chatgpt' ? 'chatgpt' : null
  return p.id === 'openrouter' && p.auth === 'api-key' ? 'openrouter' : null
}

/** Los que salen en «En la nube»: los de llave y los de entrar con una cuenta; uno experimental, solo si ya está conectado. */
export function cloudProviders<P extends ProviderLike>(providers: P[]): P[] {
  return providers.filter((p) => (p.auth === 'api-key' || signInKind(p) !== null) && (!p.experimental || !!p.configured))
}

/**
 * La palabra que acompaña a un proveedor en la lista. «en uso» solo si de verdad se puede pensar con él: el del
 * agente principal que ya no está conectado dice «sin conectar», no «en uso».
 */
export function providerState(p: ProviderLike, mainProvider: string | undefined): { word: string; on: boolean; inUse: boolean } {
  const on = isOn(p)
  const mine = !!mainProvider && mainProvider === p.id
  if (mine) return { word: on ? t('ajustes.enUso') : t('ajustes.sinConectar'), on, inUse: true }
  return { word: on ? t('ajustes.conectado') : '', on, inUse: false }
}

/**
 * Lo que hay que decir arriba cuando Faro no puede pensar: el proveedor de su modelo ya no está conectado, o no tiene
 * modelo. Vacío si todo va bien, y también mientras no se sabe (la lista aún no ha llegado).
 */
export function thinkingTrouble(main: { provider?: string } | undefined, providers: ProviderLike[]): string {
  if (!main || !providers.length) return ''
  if (!main.provider) return t('ajustes.sinPensar')
  const mine = providers.find((p) => p.id === main.provider)
  if (isOn(mine)) return ''
  const label = mine?.label ?? main.provider
  return providers.some(isOn) ? t('ajustes.sinPensarElige', { label }) : t('ajustes.sinPensarConecta', { label })
}

/** Lo que pasa si se desconecta: se borra su llave (o se cierra su sesión) y, si es con el que piensa, Faro se queda sin modelo. */
export function disconnectWords(p: ProviderLike, mainProvider: string | undefined, providers: ProviderLike[]): string {
  if (mainProvider === p.id) return providers.some((o) => o.id !== p.id && isOn(o)) ? t('ajustes.quitaEnUsoOtro') : t('ajustes.quitaEnUso')
  return p.auth === 'oauth' ? t('ajustes.quitaSesion') : t('ajustes.quitaLlave')
}

/** Un texto que viene de fuera, en una línea: sin marcas invisibles, sin saltos y sin pasarse de largo. */
export function clip(text: string | null | undefined, max = 90): string {
  const flat = visible(String(text ?? ''))
    .replace(/\s+/g, ' ')
    .trim()
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat
}

export interface ChatgptStatus {
  signedIn: boolean
  email: string | null
  /** Entró Y dejó que Faro use su plan: solo entonces el proveedor cuenta como conectado. */
  planUsage: boolean
  /** Sin sesión, pero con una cuenta de antes a la que se puede volver. */
  previousAccount: string | null
  allowBackground: boolean
}

/**
 * La sesión de ChatGPT en una frase y lo único que cabe hacer: entrar, o permitir el uso del plan si entró sin
 * aceptarlo. Entrar se empieza en la Mac; desde otro aparato la frase lo dice y no hay botón.
 */
export function chatgptWords(s: ChatgptStatus | undefined, canSignIn: boolean): { line: string; action: 'enter' | 'allow' | null } {
  if (!s) return { line: '', action: null }
  if (s.signedIn && s.planUsage) return { line: s.email ? t('ajustes.chatgptComo', { email: clip(s.email, 60) }) : '', action: null }
  if (s.signedIn) return canSignIn ? { line: t('ajustes.chatgptFaltaPlan'), action: 'allow' } : { line: `${t('ajustes.chatgptFaltaPlan')} ${t('ajustes.desdeLaMac')}`, action: null }
  return canSignIn ? { line: t('ajustes.chatgptQue'), action: 'enter' } : { line: t('ajustes.desdeLaMac'), action: null }
}

// ── Lo que gasto ──

export interface SpendTotals {
  spentUsd: number
  /** Respuestas a medias, o que fallaron después de enviarse: su reserva sigue contando contra el tope. */
  heldUsd: number
  unknownCalls: number
  remainingUsd: number | null
}

export interface BudgetStatus {
  dailyUsd: number | null
  monthlyUsd: number | null
  thisMonth: SpendTotals
  agents: { agentId: string; name: string; dailyUsd: number | null; monthlyUsd: number | null }[]
}

/** «Este mes llevo gastado 1,24 $», y debajo lo que hace falta saber: lo que queda hasta el tope y lo que no se pudo contar. */
export function spendWords(b: BudgetStatus): { line: string; detail: string } {
  const m = b.thisMonth
  const notes: string[] = []
  if (b.monthlyUsd !== null && m.remainingUsd !== null) notes.push(m.remainingUsd > 0 ? t('ajustes.quedaHastaTope', { money: money(m.remainingUsd) }) : t('ajustes.topeAlcanzado'))
  if (m.heldUsd > 0) notes.push(t('ajustes.gastoApartado', { money: money(m.heldUsd) }))
  if (m.unknownCalls > 0) notes.push(t('ajustes.gastoSinPrecio', { n: m.unknownCalls }))
  return { line: t('ajustes.gastadoMes', { money: money(m.spentUsd) }), detail: notes.join(' ') }
}

/** El tope como se enseña en su línea, exacto (sin redondear los céntimos, que es lo que ella escribió); vacío si no hay. */
export const capText = (usd: number | null | undefined) => (typeof usd === 'number' && Number.isFinite(usd) ? t('ajustes.dolares', { amount: num(usd, 4) }) : '')

/** Cómo escribe los números su idioma: «1.234,5» o «1,234.5». */
export function separators(): { group: string; decimal: string } {
  const m = /^1(\D?)234(\D)5$/.exec(num(1234.5, 1))
  return { group: m?.[1] ?? '', decimal: m?.[2] ?? ',' }
}

/**
 * El tope que ella escribe, en dólares: «20», «12,50», «12.50», «20 $», «$1,084» (como lo escribe Faro en su idioma).
 * Vacío es «sin tope» (null). Lo que no se entiende sin dudar —letras, tres decimales, un signo— no vale: nunca sale
 * un NaN (que al enviarse se volvería null y quitaría el tope sin decirlo), ni un número adivinado.
 */
export function parseCap(text: string, sep = separators()): { ok: true; usd: number | null } | { ok: false } {
  const clean = String(text ?? '')
    .replace(/[\s  ]/g, '')
    .replace(/^(US\$|\$|USD)|(US\$|\$|USD)$/gi, '')
  if (!clean) return { ok: true, usd: null }
  const esc = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let plain: string | undefined
  // Con separador de miles, solo tal como lo escribe su idioma: «1.084» es mil ochenta y cuatro en español, no en inglés.
  if (sep.group && new RegExp(`^\\d{1,3}(${esc(sep.group)}\\d{3})+(${esc(sep.decimal)}\\d{1,2})?$`).test(clean)) plain = clean.split(sep.group).join('').replace(sep.decimal, '.')
  else if (/^\d{1,7}([.,]\d{1,2})?$/.test(clean)) plain = clean.replace(',', '.')
  if (plain === undefined) return { ok: false }
  const usd = Number(plain)
  return Number.isFinite(usd) && usd >= 0 && usd < 10_000_000 ? { ok: true, usd } : { ok: false }
}

/**
 * Topes que puso en la interfaz de antes y que la nueva no ofrece (uno al día, o el de un agente): siguen parando a
 * Faro, así que se dicen y se pueden quitar. `clear` es lo que se le envía a `PUT /api/budget` para quitarlo.
 */
export function otherCaps(b: BudgetStatus): { key: string; words: string; clear: Record<string, unknown> }[] {
  const out: { key: string; words: string; clear: Record<string, unknown> }[] = []
  if (b.dailyUsd !== null) out.push({ key: 'day', words: t('ajustes.topeAlDia', { money: money(b.dailyUsd) }), clear: { dailyUsd: null } })
  for (const a of b.agents ?? []) {
    const parts = [a.dailyUsd !== null && a.dailyUsd !== undefined ? t('ajustes.topeParteDia', { money: money(a.dailyUsd) }) : '', a.monthlyUsd !== null && a.monthlyUsd !== undefined ? t('ajustes.topeParteMes', { money: money(a.monthlyUsd) }) : ''].filter(Boolean)
    if (parts.length) out.push({ key: `agent:${a.agentId}`, words: t('ajustes.topeDeAgente', { name: clip(a.name, 40), caps: list(parts) }), clear: { agents: { [a.agentId]: null } } })
  }
  return out
}

// ── Tu iPhone o iPad ──

export interface Tailnet {
  state?: string
  authURL?: string
  hostname?: string
  dnsName?: string
  ips?: string[]
  message?: string
  /** Encendida, pero con algo que ella debe saber ya (la sesión no se pudo guardar): lo dice la app de la Mac, en su idioma. */
  warning?: string
}

/** Hay una sesión de la red privada que se puede cerrar: encendida, o iniciada pero sin aprobar (cerrarla es la forma de entrar con otra cuenta). */
export const tailnetHasSession = (net: Tailnet | null | undefined) => net?.state === 'running' || net?.state === 'needs_machine_auth'

/** The private network helper publishes an enrollment link for the owner of this base. */
export function baseLoginUrl(net: Tailnet | null | undefined): string | undefined {
  if ((net?.state !== 'needs_login' && net?.state !== 'logged_out') || !net.authURL) return
  try {
    const url = new URL(net.authURL)
    if (url.origin === 'https://login.tailscale.com' && !url.username && !url.password && /^\/a\/[a-zA-Z0-9_-]+$/.test(url.pathname)) return url.href
  } catch {}
}

/** La red privada en una frase, y si lo que falta es que ella inicie sesión. */
export function tailnetWords(net: Tailnet | null | undefined): { line: string; login: boolean } {
  switch (net?.state) {
    case 'running':
      return { line: net.warning ? `${t('ajustes.redEncendida')} ${net.warning}` : t('ajustes.redEncendida'), login: false }
    case 'needs_login':
    case 'logged_out':
      return { line: t('ajustes.redSinSesion'), login: true }
    case 'needs_machine_auth':
      return { line: t('ajustes.redSinAprobar'), login: false }
    case 'error':
    case 'stopped':
    case 'unavailable':
      return { line: net.message ? `${t('ajustes.redApagada')} ${net.message}` : t('ajustes.redApagada'), login: false }
    default:
      return { line: t('ajustes.redEncendiendo'), login: false }
  }
}

/** Cuánto le queda al código, en palabras; vacío cuando ya caducó. */
export function expiryWords(msLeft: number): string {
  if (msLeft <= 0) return ''
  if (msLeft < 60_000) return t('ajustes.caducaEnseguida')
  return t('ajustes.caducaEn', { n: Math.ceil(msLeft / 60_000) })
}

export interface Device {
  platform?: string
  id: string
  name: string
  revoked?: boolean
  lastSeenAt?: string | null
}

export function offerApplePushKey(devices: Device[], key?: PushKey): boolean {
  return !!key?.configured || devices.some(d => !d.revoked && (d.platform ?? 'ios') === 'ios')
}

/** «iPhone de Ana — visto hace 3 min». */
export const deviceSeen = (d: Device) => (d.lastSeenAt ? t('ajustes.visto', { when: ago(d.lastSeenAt) }) : t('ajustes.sinVer'))

// ── Contraseñas y tarjetas ──

export interface VaultItem {
  id: string
  kind: 'login' | 'card'
  label: string
  domains: string[]
  username: string | null
  authMethod?: 'password' | 'email_code'
  brand: string | null
  last4: string | null
  /** Quién puede usarla (el servidor se la da al agente principal si al guardarla no se dice otra cosa). */
  agents?: string[]
  /** Si se le puso una fecha en la interfaz de antes: pasada esa fecha, el servidor ya no la ofrece. */
  expiresAt?: string | null
}

export type VaultKindFilter = 'all' | 'password' | 'email_code' | 'card'

export interface VaultBadge {
  text: string
  tone: 'neutral' | 'code' | 'warn'
}

/** Etiquetas editoriales discretas para una ficha del Cofre: tipo y caducidad (nunca secretos). */
export function vaultBadges(item: VaultItem, now = Date.now()): VaultBadge[] {
  const badges: VaultBadge[] = []
  if (item.kind === 'card') {
    badges.push({ text: t('ajustes.etiquetaTarjeta'), tone: 'neutral' })
  } else if (item.authMethod === 'email_code') {
    badges.push({ text: t('ajustes.etiquetaCodigo'), tone: 'code' })
  } else {
    badges.push({ text: t('ajustes.etiquetaContrasena'), tone: 'neutral' })
  }
  const at = item.expiresAt ? Date.parse(item.expiresAt) : Number.NaN
  if (Number.isFinite(at)) {
    badges.push(at <= now ? { text: t('ajustes.etiquetaCaducada'), tone: 'warn' } : { text: t('ajustes.etiquetaCaduca', { day: dayMonth(new Date(at)) }), tone: 'neutral' })
  }
  return badges
}

const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()

/** Filtro rápido del Cofre por nombre, sitio, usuario, marca/últimos 4 o tipo (jamás toca secretos). */
export function vaultFilter(items: VaultItem[], query: string, kind: VaultKindFilter = 'all', now = Date.now()): VaultItem[] {
  const q = fold(query.trim())
  return items.filter((item) => {
    const itemKind: Exclude<VaultKindFilter, 'all'> = item.kind === 'card' ? 'card' : item.authMethod === 'email_code' ? 'email_code' : 'password'
    if (kind !== 'all' && itemKind !== kind) return false
    if (!q) return true
    const typeTerms =
      itemKind === 'card'
        ? ['tarjeta', 'card']
        : itemKind === 'email_code'
          ? ['codigo', 'correo', 'code', 'email', 'email_code']
          : ['contrasena', 'password', 'clave', 'login']
    const hay = [
      item.label,
      ...(item.domains ?? []),
      item.username ?? '',
      item.brand ?? '',
      item.last4 ?? '',
      ...typeTerms,
      ...vaultBadges(item, now).map((b) => b.text),
    ]
      .filter(Boolean)
      .map(fold)
      .join(' ')
    return hay.includes(q)
  })
}

/** Lo que se ve de algo guardado: su nombre y dónde sirve, o la marca y los cuatro últimos números. Nunca el secreto. */
export function vaultWords(item: VaultItem): { name: string; detail: string } {
  if (item.kind === 'card') {
    const tail = item.last4 ? `${item.brand ?? t('ajustes.tarjeta')} ···· ${item.last4}` : (item.brand ?? t('ajustes.tarjeta'))
    return item.label && item.label.replace(/\s+/g, ' ') !== tail.replace(/\s+/g, ' ') && !(item.last4 && item.label.includes(item.last4)) ? { name: item.label, detail: tail } : { name: tail, detail: '' }
  }
  const sites = item.domains.join(', ')
  const who = item.username ?? ''
  const name = item.label || sites
  return { name, detail: [name === sites ? '' : sites, who].filter(Boolean).join(' · ') }
}

/** Dónde sirve: una contraseña, en sus sitios; una tarjeta, donde ella le pida pagar. */
export function whereWords(item: VaultItem): string {
  if (item.kind === 'card') return t('ajustes.sirveTarjeta')
  const sites = item.domains.map((d) => clip(d, 60)).filter(Boolean)
  return sites.length ? t('ajustes.sirveEn', { sites: list(sites) }) : t('ajustes.sirveSinSitio')
}

/**
 * Quién puede usarla, solo cuando no es lo de siempre (el agente principal): algo guardado en la interfaz de antes
 * para otro agente, o para ninguno, no lo usa Faro, y la pantalla no debe dar a entender otra cosa.
 */
export function whoWords(item: VaultItem, agents: { id: string; name: string; role?: string }[]): string {
  const main = agents.find((a) => a.role === 'main')
  if (!item.agents || !main || item.agents.includes(main.id)) return ''
  const names = item.agents.map((id) => agents.find((a) => a.id === id)?.name).filter((n): n is string => !!n)
  return names.length ? t('ajustes.soloLaUsa', { names: list(names.map((n) => clip(n, 40))) }) : t('ajustes.nadieLaUsa')
}

/**
 * Si se le puso una fecha de caducidad en la interfaz de antes (la nueva no las ofrece): pasada, Faro ya no la usa, y
 * hay que decirlo; por llegar, también. Sin fecha, nada.
 */
export function expiryNote(item: VaultItem, now = Date.now()): string {
  const at = item.expiresAt ? Date.parse(item.expiresAt) : Number.NaN
  if (!Number.isFinite(at)) return ''
  return t(at <= now ? 'ajustes.caducada' : 'ajustes.caducara', { day: dayMonth(new Date(at)) })
}

/** Una lectura del secreto, sin el secreto: para qué se aprobó, cómo acabó y cuándo. */
export interface VaultUse {
  id: string
  reason: string | null
  result: string
  createdAt: string
}

/** Un pago del libro: dónde, cuánto, de qué y en qué quedó. */
export interface LedgerEntry {
  id: string
  merchant: string
  domain: string | null
  amountCents: number
  currency: string
  description: string
  status: 'authorized' | 'filled' | 'submitted' | 'expired' | 'void' | (string & {})
  vaultItem: string | null
  createdAt: string
}

/**
 * Cuándo usó Faro eso por última vez y para qué. De una tarjeta habla el libro de pagos (solo cuando la tarjeta llegó
 * a escribirse: una autorización que caducó o se anuló no es un uso); de una contraseña, su rastro de lecturas. Un
 * intento que no salió se dice como intento, nunca como uso.
 */
export function lastUseWords(item: VaultItem, uses: VaultUse[], ledger: LedgerEntry[] = []): string {
  const paid = item.kind === 'card' ? ledger.filter((e) => e.vaultItem === item.id && (e.status === 'submitted' || e.status === 'filled')).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] : undefined
  if (paid) {
    const place = clip(paid.merchant || paid.domain || '', 60)
    const what = clip(paid.description, 90).replace(/[.:;,\s]+$/, '')
    const params = { when: ago(paid.createdAt), money: currency(paid.amountCents / 100, paid.currency || 'EUR'), place, what }
    const sent = paid.status === 'submitted'
    if (!place) return t('ajustes.usoSinMas', { when: params.when })
    return what ? t(sent ? 'ajustes.usoPagoQue' : 'ajustes.usoEscritaQue', params) : t(sent ? 'ajustes.usoPago' : 'ajustes.usoEscrita', params)
  }
  const sorted = [...uses].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const ok = sorted.find((u) => u.result === 'ok')
  if (ok) {
    const what = clip(ok.reason, 90).replace(/[.:;,\s]+$/, '')
    return what ? t('ajustes.usoQue', { when: ago(ok.createdAt), what }) : t('ajustes.usoSinMas', { when: ago(ok.createdAt) })
  }
  return sorted[0] ? t('ajustes.usoFallido', { when: ago(sorted[0].createdAt) }) : t('ajustes.usoNunca')
}

// ── Sesiones abiertas: dónde tiene sesión iniciada el navegador de Faro ──

export interface BrowserProfile {
  /** El navegador vive en la app de la Mac: sin ella no hay nada que leer. */
  connected: boolean
  sites: { site: string; signedIn: boolean }[]
  storageCoverage?: 'known-origins'
}

/** Empty cookie lists can still contain storage-only sign-ins. Include every connected profile. */
export function browserProfilesToClear(profiles: { agentId: string; profile: BrowserProfile }[]): string[] {
  return [...new Set(profiles.filter(p => p.profile.connected).map(p => p.agentId))]
}

export interface OpenSession {
  key: string
  agentId: string
  /** El sitio tal como lo da el servidor: es lo que se le devuelve para cerrar la sesión. */
  site: string
  /** El sitio como se enseña. */
  label: string
  /** De quién es ese navegador, cuando no es el del agente principal. */
  who: string
}

/** Las sesiones iniciadas, las del agente principal primero; de otro agente se dice el nombre. */
export function openSessions(profiles: { agentId: string; profile: BrowserProfile }[], agents: { id: string; name: string; role?: string }[]): { connected: boolean; list: OpenSession[] } {
  const rank = (id: string) => (agents.find((a) => a.id === id)?.role === 'main' ? 0 : 1)
  const sessions = profiles
    .flatMap(({ agentId, profile }) => {
      const agent = agents.find((a) => a.id === agentId)
      const who = agent && agent.role !== 'main' ? clip(agent.name, 40) : ''
      return (profile.sites ?? []).filter((s) => s.signedIn && typeof s.site === 'string' && s.site).map((s) => ({ key: `${agentId}:${s.site}`, agentId, site: s.site, label: clip(s.site, 80), who }))
    })
    .sort((a, b) => rank(a.agentId) - rank(b.agentId) || a.site.localeCompare(b.site))
  return { connected: profiles.some((p) => p.profile.connected), list: sessions }
}

/** «08/27», «8 / 2027», «0827» → el mes y el año como los pide el servidor; null si no es una fecha de tarjeta. */
export function parseExpiry(text: string): { expMonth: string; expYear: string } | null {
  const m = /^\s*(\d{1,2})\s*[/\-. ]\s*(\d{2}|\d{4})\s*$/.exec(text) ?? /^\s*(\d{2})(\d{2})\s*$/.exec(text)
  if (!m) return null
  const month = Number(m[1])
  if (month < 1 || month > 12) return null
  return { expMonth: String(month).padStart(2, '0'), expYear: m[2]! }
}

// ── Estado ──

export interface UpdateState {
  status: 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'verifying' | 'restarting' | 'error'
  current?: { version: string; build?: number }
  available?: { version: string; build?: number; notes?: string; size?: number; publishedAt?: string }
  progress?: { received: number; total: number }
  error?: { code?: string; message: string; version?: string }
  blocked?: string
  checkedAt?: string
  updatedFrom?: string
  failedBefore?: boolean
  previous?: { version: string; build: number; until: string }
}

/** La línea de «Esta Mac» en la primera hoja de Ajustes: falta acceso, hay versión nueva, o el resumen habitual. */
export function macEntryWords(macFails: boolean, update?: UpdateState | null): string {
  if (macFails) return t('ajustes.macFaltaAcceso')
  if (update?.status === 'available' && update.available?.version) return t('ajustes.hayVersion', { version: update.available.version })
  return t('ajustes.macQue')
}

/** Las actualizaciones en una línea, y lo único que se puede hacer ahora (buscar, instalar o nada). */
export function updateWords(s: UpdateState | null | undefined): { line: string; action?: 'check' | 'install' } {
  const version = s?.current?.version ?? ''
  if (!s) return { line: '' }
  switch (s.status) {
    case 'checking':
      return { line: t('ajustes.buscandoVersion') }
    case 'available':
      // Una copia que no puede instalarse sola (en desarrollo, sin firmar…) lo dice y no ofrece el botón.
      return s.blocked ? { line: t('ajustes.hayVersionSinInstalar', { version: s.available?.version ?? '' }) } : { line: t('ajustes.hayVersion', { version: s.available?.version ?? '' }), action: 'install' }
    case 'downloading':
      return { line: s.progress?.total ? t('ajustes.descargandoPct', { pct: pct(s.progress.received / s.progress.total) }) : t('ajustes.descargando') }
    case 'verifying':
      return { line: t('ajustes.comprobandoVersion') }
    case 'restarting':
      return { line: t('ajustes.reiniciando') }
    case 'error':
      return { line: s.error?.message || t('ajustes.noSePudo'), action: 'check' }
    default:
      return { line: t('ajustes.versionAlDia', { version }), action: 'check' }
  }
}

// ── Avisos con el iPhone cerrado ──

/** Lo que dice el servidor de la llave de avisos (GET /api/push/status › apns). */
export interface PushKey {
  configured?: boolean
  enabled?: boolean
  teamId?: string | null
  keyId?: string | null
  lastError?: string | null
  lastOkAt?: string | null
}

/**
 * La llave de avisos de Apple, en una línea: sin ella el iPhone solo se entera con Faro abierto. Lo que Apple
 * respondió la última vez no se repite (es texto de fuera): se dice que la rechazó. `act`: lo que se puede hacer.
 */
export function pushKeyLine(key: PushKey | null | undefined): { words: string; act: 'add' | 'change'; removable: boolean } {
  if (!key?.configured) return { words: t('ajustes.pushSinLlave'), act: 'add', removable: false }
  if (key.lastError) return { words: t('ajustes.pushRechazada'), act: 'change', removable: true }
  if (!key.enabled) return { words: t('ajustes.pushApagada'), act: 'change', removable: true }
  return { words: t('ajustes.pushConLlave', { team: visible(String(key.teamId ?? '')).slice(0, 12) }), act: 'change', removable: true }
}


// ── Avisos con la app cerrada ──

/** Lo que decide si un aviso llega al iPhone con Faro cerrado (lo cuenta el código nativo del iPhone). */
export interface NoticeHealth {
  notices: 'granted' | 'denied' | 'prompt'
  backgroundRefresh: 'available' | 'denied' | 'restricted' | 'unknown'
  lowPower: boolean
  configured: boolean
  lastOkAt?: string
  runs: number
}

/** Una línea en el iPhone: por qué los avisos no llegarían con Faro cerrado, o cuándo fue la última comprobación. */
export function noticeHealthLine(h: NoticeHealth): string {
  if (h.notices === 'denied') return t('ajustes.avisosApagadosIos')
  if (h.backgroundRefresh === 'denied' || h.backgroundRefresh === 'restricted') return t('ajustes.avisosSinSegundoPlano')
  if (h.lowPower) return t('ajustes.avisosBajoConsumo')
  if (!h.configured) return t('ajustes.avisosPreparando')
  if (h.lastOkAt) return t('ajustes.avisosUltima', { when: ago(h.lastOkAt) })
  return t(h.runs ? 'ajustes.avisosSinLlegar' : 'ajustes.avisosSinComprobar')
}

/** Lo que la Mac sabe de un iPhone unido, para su línea. */
export interface PushDevice {
  id: string
  push?: { registered?: boolean; error?: string | null }
}

/** Apple rechazó los avisos de ese aparato la última vez (lo que dijo es texto de fuera: no se repite). */
export const deviceNoticeNote = (d: PushDevice | undefined): string | undefined => (d?.push?.error ? t('ajustes.avisosRechazadosAparato') : undefined)
