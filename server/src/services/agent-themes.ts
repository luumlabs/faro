import { containedIn, hashedTerms, normalize, terms } from '../memory/memory.ts'
import type { SensitiveCategory } from '../memory/sensitive.ts'
import { sha256 } from '../util.ts'

/*
 * What she keeps coming back to in her chats with Faro, read in code (pure: no database). The suggestion of a new agent
 * (services/agent-suggestions.ts) is built on it: a theme is something she wrote herself in several stretches of her
 * chats, on different days, over weeks, and the stretch was about it too (its episode names it). A dictionary groups
 * the words of one theme («vuelo», «hotel» and «maleta» are travel), the way automations.ts INTENTS groups daily wishes.
 *
 * Short and English words only match whole (a listed form), so «carta» is not a car and «resumen» is not a CV; longer
 * stems match as the start of a word («aeropuert» is «aeropuerto» and «aeropuertos», «financ» is «finance» and
 * «financiero»).
 */

/** Words that name a theme: whole forms, and stems of 6 letters or more that start a word. Accent-free, lower case. */
interface Lexicon {
  words: ReadonlySet<string>
  stems: readonly string[]
}

const lexicon = (words: string, stems = ''): Lexicon => ({ words: new Set(words.split(/\s+/).filter(Boolean)), stems: stems.split(/\s+/).filter(Boolean) })

/** Whether one of these words is in the lexicon. */
export function hits(words: readonly string[], lex: Lexicon): boolean {
  return words.some((w) => lex.words.has(w) || lex.stems.some((s) => w.startsWith(s)))
}

/** The themes a person brings to an assistant, by the words that name them (Spanish and English). */
export const THEME_GROUPS: Record<string, Lexicon> = {
  viajes: lexicon(
    'viaje viajes viajar viajo viajas viaja viajamos viajando viajado vuelo vuelos avion aviones hotel hoteles maleta maletas visado visados airbnb hostal hostales escapada escapadas vacaciones travel travels traveling travelling trip trips flight flights airport airports hotels luggage itinerary passport vacation',
    'aeropuert alojamient equipaj itinerari pasaport',
  ),
  cocina: lexicon('cocina cocinas cocinar cocino cocinando cocinado receta recetas horno guiso guisos postre postres bizcocho recipe recipes cooking cook cooks bake baking oven', 'ingredient reposteri'),
  deporte: lexicon(
    'deporte deportes entreno entrenos entrenar entrenador gimnasio correr corriendo maraton maratones yoga pilates ciclismo bici bicicleta natacion nadar pesas futbol padel tenis workout workouts training fitness running gym cycling marathon exercise exercises',
    'entrenamient gimnasi ejercici',
  ),
  estudios: lexicon(
    'examen examenes estudiar estudio estudios estudiando apuntes temario oposiciones oposicion universidad tesis deberes asignatura asignaturas selectividad master exam exams study studying homework thesis university college lecture lectures',
    'asignatur universid',
  ),
  idiomas: lexicon('idioma idiomas vocabulario gramatica pronunciacion conjugacion duolingo language languages grammar vocabulary pronunciation', 'vocabulari gramatic'),
  hogar: lexicon(
    'reforma reformas mueble muebles sofa limpieza limpiar bricolaje fontanero electricista mudanza mudanzas armario armarios decoracion decorar renovation furniture cleaning plumber electrician decor decorating',
    'bricolaj fontaner electricist',
  ),
  jardin: lexicon('planta plantas jardin jardines huerto huertos riego regar semilla semillas maceta macetas poda podar cesped abono garden gardening plant plants seeds watering lawn', 'jardiner'),
  mascotas: lexicon('perro perros perra perrito gato gatos gata gatito mascota mascotas veterinario veterinaria cachorro cachorros dog dogs cat cats pet pets vet puppy kitten', 'veterinar'),
  coche: lexicon('coche coches neumatico neumaticos mecanico gasolina gasolinera aparcar aparcamiento itv car cars mechanic tyre tyres tire tires'),
  musica: lexicon('cancion canciones guitarra guitarras piano acordes musica partitura partituras concierto conciertos ukelele cantar song songs guitar chords music concert'),
  lectura: lexicon('libro libros novela novelas lectura lecturas autor autora autores biblioteca poesia book books novel novels author'),
  crianza: lexicon('crianza guarderia panal panales biberon lactancia pediatra colegio extraescolares baby babies daycare toddler kids diaper diapers parenting'),
  eventos: lexicon('boda bodas cumpleanos fiesta fiestas invitados invitado celebracion celebrar aniversario wedding birthday party parties guests celebration anniversary', 'cumplean celebraci'),
  trabajo: lexicon('cliente clientes informe informes presentaciones curriculum entrevista entrevistas trabajo trabajos oficina empleo client clients report reports interview interviews job jobs', 'curricul'),
  compras: lexicon('compra compras comprar comprando comprado precio precios tienda tiendas rebajas descuento descuentos chollo chollos shop shopping buy buying price prices deal deals discount'),
  dinero: lexicon(
    'dinero gasto gastos gastar saldo saldos presupuesto presupuestos factura facturas ahorro ahorros ahorrar banco bancos finanzas inversiones impuestos hacienda money budget budgets expense expenses spend spending saving savings balance balances invoice invoices bank banks taxes',
    'presupuest finanz financ',
  ),
}

/** The default emblem of each theme, when the model's choice is not one of the emblems. */
export const GROUP_GLYPH: Record<string, string> = {
  viajes: 'globe',
  cocina: 'flower',
  deporte: 'bolt',
  estudios: 'book',
  idiomas: 'feather',
  hogar: 'house',
  jardin: 'sprout',
  mascotas: 'heart',
  coche: 'key',
  musica: 'wave',
  lectura: 'book',
  crianza: 'heart',
  eventos: 'star',
  trabajo: 'compass',
  compras: 'basket',
  dinero: 'coin',
}

/** What an agent of hers that already takes a delicate topic says of itself (or it may know it: sensitiveOk). */
export const CATEGORY_WORDS: Record<SensitiveCategory, Lexicon> = {
  salud: lexicon('salud medico medica medicos doctor doctora bienestar sintomas farmacia health wellness doctor', 'medicin'),
  dinero: lexicon('dinero cuentas gastos saldos presupuesto banco finanzas money budget bank expenses spending balances', 'finanz financ presupuest'),
  creencias: lexicon('fe religion espiritual espiritualidad iglesia faith religion spiritual church'),
  sexualidad: lexicon('sexualidad sexual intimidad sexuality intimacy'),
  legal: lexicon('legal legales abogado abogada tramites juridico law lawyer legal', 'juridic'),
  familia: lexicon('familia familiar family parenting'),
}

/**
 * What Faro does itself, and the routine proposals already cover (automations.ts): never a theme for an agent of its
 * own. Her mail, her calendar, reminders, notes, messages, the weather, her Mac and its files, and Faro's summaries.
 */
const FARO_OWN = lexicon(
  'correo correos email emails mail mails gmail bandeja inbox calendario agenda cita citas reunion reuniones recuerdame alarma alarmas tarea tareas nota notas mensaje mensajes whatsapp telegram tiempo clima lluvia llover llueve weather mac iphone pantalla archivo archivos carpeta carpetas descarga descargas captura capturas faro resumen resumenes summary',
  'recordatori pronostic',
)

/** How she asks, not what: the words of any request, and the ones of any sentence. Never what a theme is called. */
const FILLER = new Set(
  (
    'hoy dime mira revisa revisar necesito algo algun alguno alguna tengo hace hacer porfa favor puedes podrias quiero saber manana tarde noche ahora importante importantes urgente urgentes nuevo nuevos ' +
    'ayuda ayudame busca buscar buscame hazme cosa cosas tema temas pregunta preguntas vale bueno buena buenas gracias hola perfecto genial listo claro verdad igual ' +
    'porque entonces siempre nunca mejor peor estoy estas esta estamos estaba tambien despues antes mucho mucha muchos muchas poco pocos otra otro otros otras mismo misma ' +
    'sobre donde cuando cuanto cuantos cuales alguien nada todo todos todas tiene tienes tenemos puede pueda poder podria deberia quieres queria gusta gustaria dame decir ' +
    'pasa pasado primero primera ultimo ultima semana semanas dias meses anos hora horas minutos momento veces forma manera parte gente persona personas ejemplo idea ideas ' +
    'dato datos info informacion lista listas opcion opciones mejores siguiente siguientes resume resumir resumenme explicame explica ' +
    'escribe escribir escribeme escribio escribi responde responder contesta contestar llama llamar llamame manda mandar mandame envia enviar enviame ' +
    'quiere querer puedo podemos hacemos hecho dicho decirle preguntar pregunto ponme pasame dejame ' +
    'enero febrero marzo abril mayo junio julio agosto septiembre setiembre octubre noviembre diciembre lunes martes miercoles jueves viernes sabado sabados domingo domingos ' +
    'please thanks thank could would should help tell find check about which there their these those thing things really maybe think where other again after before ' +
    'because still today tomorrow yesterday something anything everything want need know make just also some more much very what when with from have this that your them ' +
    'they then than been will here write send give show look january february march april june july august september october november december monday tuesday wednesday ' +
    'thursday friday saturday sunday week weeks month months ' +
    // What any request is about, whatever it is about: a problem, a text, a link, a page, a name, a date.
    'problema problemas error errores fallo fallos texto textos enlace enlaces pagina paginas nombre nombres fecha fechas numero numeros version versiones ' +
    'respuesta respuestas documento documentos imagen imagenes articulo articulos video videos problem problems issue issues text texts link links page pages ' +
    'name names date dates number numbers answer answers document documents image images article articles'
  ).split(' '),
)

/** A theme word: five letters or more, not a number, and not how she asks or what Faro does itself. */
function themeWord(w: string): boolean {
  return w.length >= 5 && !/^\d/.test(w) && !FILLER.has(w) && !hits([w], FARO_OWN)
}

/** Whether a word is how she asks, what Faro does itself, or too short to name a theme alone. */
export function isNoise(w: string): boolean {
  return FILLER.has(w) || hits([w], FARO_OWN)
}

/** The theme groups a word belongs to. */
export function groupsOf(words: readonly string[]): string[] {
  return Object.entries(THEME_GROUPS)
    .filter(([, lex]) => hits(words, lex))
    .map(([g]) => g)
}

const prefixMatch = (q: string, m: string) => m.startsWith(q) || (m.length >= 4 && q.startsWith(m))

/** A stretch of her chats with Faro (one episode): what she wrote that it was about. */
export interface Stretch {
  episodeId: string
  conversationId: string
  endedAt: string
  /** Her local day (rhythm.dayOf). */
  day: string
  /** Her words that the episode also names; none when the stretch is delicate. */
  words: string[]
  /** The theme groups both her words and the episode name. */
  groups: string[]
  /** A delicate topic: memory labelled the episode with it and her own words are about it. */
  category: SensitiveCategory | null
  /** How she wrote each word (normalized → as written). */
  surface: Map<string, string>
}

/** A link or an address says where something is, never what she talks about: no «https», no site, no path. */
const LINKS = /\b(?:https?:\/\/|www\.)\S+|\S+@\S+\.\S+/gi
const withoutLinks = (text: string) => text.replace(LINKS, ' ')

/**
 * Her words and the groups of a stretch: her terms (minus how she asks, what Faro does, links, and the names in
 * `skip`) that the episode as it stands now names too. A page or a mail read in that chat can be in the episode, never
 * in her words.
 */
export function stretchWords(herWords: string, episodeWords: string, skip: ReadonlySet<string>): { words: string[]; groups: string[]; surface: Map<string, string> } {
  const herText = withoutLinks(herWords)
  const her = terms(herText).filter((w) => !skip.has(w) && !isNoise(w))
  const epi = terms(withoutLinks(episodeWords))
  const words = her.filter((h) => epi.some((m) => prefixMatch(h, m)))
  const groups = Object.entries(THEME_GROUPS)
    .filter(([, lex]) => hits(her, lex) && hits(epi, lex))
    .map(([g]) => g)
  const surface = new Map<string, string>()
  for (const token of herText.match(/[\p{L}\p{N}]+/gu) ?? []) {
    const key = normalize(token)
    if (!surface.has(key)) surface.set(key, token.toLowerCase())
  }
  return { words, groups, surface }
}

/** Something she keeps coming back to. */
export interface Theme {
  /** 'g:viajes' (a group of the dictionary), 'd:salud' (a delicate topic) or 'w:ajedrez' (a word of hers). */
  key: string
  group?: string
  category?: SensitiveCategory
  /** Her words for it, most frequent first (≤ 4); none for a delicate theme. */
  words: string[]
  /** How she wrote them. */
  surface: string[]
  episodes: string[]
  stretches: number
  days: number
  firstAt: string
  lastAt: string
}

export const MIN_STRETCHES = 4
export const MIN_DAYS = 4
export const MIN_SPAN_DAYS = 14
export const RECENT_DAYS = 10
/** A word of hers is a theme only if it is not in most of what she writes: in at most this share of her stretches… */
const DISTINCT_SHARE = 0.25
/** …or, while she has few, in at most this many. */
const DISTINCT_FLOOR = 8
const MERGE = 0.6
const DAY_MS = 86_400_000

function jaccard(a: readonly string[], b: readonly string[]): number {
  const sb = new Set(b)
  const inter = a.filter((x) => sb.has(x)).length
  return a.length + b.length - inter ? inter / (a.length + b.length - inter) : 0
}

/** The stretches' span: how many, on how many days, the first and the last. */
function span(list: Stretch[]) {
  const sorted = [...list].sort((a, b) => (a.endedAt < b.endedAt ? -1 : 1))
  return { stretches: list.length, days: new Set(list.map((s) => s.day)).size, firstAt: sorted[0]!.endedAt, lastAt: sorted.at(-1)!.endedAt }
}

/** At least MIN_STRETCHES stretches on MIN_DAYS days, first and last MIN_SPAN_DAYS apart, the last within RECENT_DAYS. */
export function recurring(list: Stretch[], at: Date): boolean {
  if (list.length < MIN_STRETCHES) return false
  const s = span(list)
  return s.days >= MIN_DAYS && Date.parse(s.lastAt) - Date.parse(s.firstAt) >= MIN_SPAN_DAYS * DAY_MS && Date.parse(s.lastAt) >= at.getTime() - RECENT_DAYS * DAY_MS
}

/**
 * The themes in her stretches: the ones the dictionary or memory names first, then her own words; most recurring first
 * within each. Each stretch anchors its groups (g:), its delicate topic (d:) and
 * its distinctive words of five letters or more that no group covers (w:). An anchor that recurs is a theme; a word
 * that recurs with a group (the same stretches) joins it, and two words that recur together are one theme.
 */
export function themesIn(stretches: Stretch[], at = new Date()): Theme[] {
  const anchors = new Map<string, Stretch[]>()
  const add = (key: string, s: Stretch) => (anchors.get(key) ?? anchors.set(key, []).get(key)!).push(s)
  for (const s of stretches) {
    if (s.category) {
      add(`d:${s.category}`, s)
      continue
    }
    for (const g of s.groups) add(`g:${g}`, s)
    for (const w of s.words) if (themeWord(w) && !groupsOf([w]).length) add(`w:${w}`, s)
  }
  const plain = stretches.filter((s) => !s.category).length
  const distinct = Math.max(DISTINCT_FLOOR, Math.ceil(plain * DISTINCT_SHARE))
  const qualified = [...anchors].filter(([key, list]) => recurring(list, at) && (!key.startsWith('w:') || list.length <= distinct))
  type Draft = { key: string; anchorWords: string[]; list: Stretch[] }
  const drafts: Draft[] = qualified.filter(([key]) => !key.startsWith('w:')).map(([key, list]) => ({ key, anchorWords: [], list }))
  const ids = (list: Stretch[]) => list.map((s) => s.episodeId)
  for (const [key, list] of qualified.filter(([k]) => k.startsWith('w:')).sort((a, b) => b[1].length - a[1].length)) {
    const word = key.slice(2)
    const home = drafts.find((d) => !d.key.startsWith('d:') && jaccard(ids(d.list), ids(list)) >= MERGE)
    if (home) {
      home.anchorWords.push(word)
      if (home.key.startsWith('w:')) for (const s of list) if (!home.list.includes(s)) home.list.push(s)
    } else drafts.push({ key, anchorWords: [word], list: [...list] })
  }
  return drafts
    .map((d): Theme => {
      const counts = new Map<string, number>()
      for (const s of d.list) for (const w of new Set(s.words)) if (themeWord(w)) counts.set(w, (counts.get(w) ?? 0) + 1)
      const common = [...counts].filter(([w, n]) => n >= Math.ceil(d.list.length / 2) && !d.anchorWords.includes(w)).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([w]) => w)
      const words = d.key.startsWith('d:') ? [] : [...d.anchorWords, ...common].slice(0, 4)
      const surface = words.map((w) => d.list.map((s) => s.surface.get(w)).find(Boolean) ?? w)
      return {
        key: d.key,
        ...(d.key.startsWith('g:') ? { group: d.key.slice(2) } : {}),
        ...(d.key.startsWith('d:') ? { category: d.key.slice(2) as SensitiveCategory } : {}),
        words,
        surface,
        episodes: ids(d.list),
        ...span(d.list),
      }
    })
    .sort((a, b) => ownWord(a) - ownWord(b) || b.stretches - a.stretches || (a.lastAt > b.lastAt ? -1 : a.lastAt < b.lastAt ? 1 : 0))
}

/**
 * A word of hers goes after what the dictionary knows: no list of how she asks is complete, and a «nada» on such a word
 * would hold every theme for two weeks (agent-suggestions.ts).
 */
const ownWord = (t: Pick<Theme, 'key'>) => (t.key.startsWith('w:') ? 1 : 0)

/** What an agent says of itself: its name, its line, its skills and the first sentence of its instructions. */
export interface AgentText {
  name: string
  tagline: string
  skills: readonly string[]
  persona: string
  role?: string
  sensitiveOk?: readonly string[]
}

const firstSentence = (text: string) => text.split(/(?<=[.!?])\s/)[0] ?? ''

/** The agent of hers (or one she let go, or turned down) that already takes this theme, if any. Never Faro itself. */
export function coveredBy<T extends AgentText>(theme: Pick<Theme, 'key' | 'group' | 'category' | 'words'>, agents: readonly T[]): T | undefined {
  return agents.find((a) => {
    if (a.role === 'main') return false
    const text = terms(`${a.name} ${a.tagline} ${a.skills.join(' ')} ${firstSentence(a.persona)}`)
    if (theme.category) return !!a.sensitiveOk?.includes(theme.category) || hits(text, CATEGORY_WORDS[theme.category])
    if (theme.group) return hits(text, THEME_GROUPS[theme.group]!) || (theme.words.length > 0 && containedIn(theme.words, text) >= 0.5)
    return theme.words.length > 0 && containedIn(theme.words, text) >= 0.5
  })
}

/** The hash a theme's key is kept by: «never again» outlives the words a forget scrubs. */
export const keyHash = (key: string) => sha256(`faro-term:${key}`).slice(0, 16)

/** What a proposal keeps to recognise its theme after its words are forgotten: the key's hash and its words' hashes. */
export function themeHashes(theme: Pick<Theme, 'key' | 'words'>): string[] {
  return [...new Set([keyHash(theme.key), ...hashedTerms(theme.words.join(' '))])]
}

/** The theme a stored proposal was about: its signature («g:viajes vuelo hotel») and its hashes. */
export interface Remembered {
  signature: string
  hashes: readonly string[]
}

/**
 * Whether a theme is one proposed before («never again»): the same key, or (when one is a word of hers) mostly the same
 * words, or, once a forget scrubbed the words, the same hashes.
 */
export function sameTheme(theme: Pick<Theme, 'key' | 'words'>, row: Remembered): boolean {
  const [key = '', ...rest] = row.signature.split(' ').filter(Boolean)
  if (key === theme.key || row.hashes.includes(keyHash(theme.key))) return true
  // A word of hers that anchors a theme is one of its words.
  const words = key.startsWith('w:') ? [key.slice(2), ...rest.filter((w) => w !== key.slice(2))] : rest
  // Two groups (or two delicate topics) are two themes, whatever words they share.
  const free = theme.key.startsWith('w:') || key.startsWith('w:') || !key
  if (!free) return false
  if (words.length && theme.words.length && Math.max(containedIn(theme.words, words), containedIn(words, theme.words)) >= MERGE) return true
  const mine = hashedTerms(theme.words.join(' '))
  return mine.length > 0 && mine.filter((h) => row.hashes.includes(h)).length / mine.length >= MERGE
}
