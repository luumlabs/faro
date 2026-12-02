import type { AgentGlyph } from '../../../shared/agent-glyphs.ts'

/*
 * Qué dibujo le toca a cada cosa (los dibujos están en art/Marks.tsx): solo decide, no pinta.
 *
 *  · Una conexión: la marca del servicio; si no, un sello con sus iniciales y un color que sale de su nombre y no
 *    cambia.
 *  · Un proveedor de IA: su marca, por su id del catálogo de Faro.
 *  · Lo que Faro instaló para sí: su sello, nunca una marca.
 *  · Un enlace: la marca de la casa en cuyo sitio está.
 *
 * Una marca dice «esto es de tal casa», y eso no se gana con un nombre: una conexión solo la lleva si su entrada del
 * catálogo es la de esa casa o si su dirección está en un sitio de esa casa (`sites`). Un servidor que solo se LLAMA
 * «Notion» lleva su sello. Lo que Faro instaló, nunca una marca.
 *
 * Los nombres y las direcciones los escriben los servicios: es texto de fuera. Aquí solo se compara por palabras
 * enteras, ya normalizadas, sobre un trozo acotado del texto; no se construye ninguna expresión con lo que llega y de
 * lo que llega no sale más que un identificador de esta lista o una o dos letras A–Z/0–9.
 */

/** Los objetos. */
export const GLYPH_IDS = [
  'car',
  'basket',
  'cup',
  'fork',
  'box',
  'note',
  'screen',
  'plane',
  'train',
  'ticket',
  'pump',
  'bed',
  'house',
  'bulb',
  'drop',
  'phone',
  'cross',
  'heart',
  'hanger',
  'book',
  'dumbbell',
  'paw',
  'gift',
  'wrench',
  'umbrella',
  'coins',
  'arrows',
  'card',
  'cash',
  'percent',
  'receipt',
  'bag',
  'tag',
  'bank',
  'plug',
] as const
export type GlyphId = (typeof GLYPH_IDS)[number]

/** Los colores de un sello: aguadas que se llevan bien con el papel, de día y de noche. */
export const SEAL_TONES = ['sea', 'sand', 'rose', 'light', 'teal', 'violet', 'pine', 'coral', 'sky', 'blue'] as const
export type SealTone = (typeof SEAL_TONES)[number]

/**
 * Las marcas dibujadas y los nombres con que aparecen en el catálogo de conexiones: `says`, como se escribe la casa;
 * `bank`, su nombre como banco; `app`, su nombre como conexión. Cada nombre son palabras ya normalizadas; `^` delante
 * lo ata al principio del texto (para nombres que también son palabras corrientes).
 */
interface Names {
  says?: string
  bank?: string
  app?: string
  /** Los sitios propios de la casa: una conexión cuya dirección está en uno de ellos (o debajo) lleva su marca. */
  sites?: string
}
const BRANDS = {
  // Comercios y servicios.
  uber: { says: 'uber|uber trip|uber bv|uber technologies' },
  ubereats: { says: 'uber eats|ubereats|uber eat' },
  lyft: { says: 'lyft' },
  cabify: { says: 'cabify' },
  bolt: { says: '^bolt|bolt eu|bolt operations|bolt taxi|bolt ride' },
  amazon: { says: 'amazon|amzn|amz|prime video|primevideo|amazon prime|audible|kindle', sites: 'amazon.com|amazon.es|amazon.co.uk|amazon.de|amazon.fr|amazon.it|amazon.ca|amazon.com.mx|amazon.com.br|audible.com' },
  apple: { says: '^apple|apple com|apple store|apple services|apple pay|apple online|itunes|app store|icloud', sites: 'apple.com|icloud.com' },
  google: { says: 'google|google play|google one|google storage|google cloud', app: 'google chat|google contacts|google contactos|google tasks|google workspace', sites: 'google.com|people.googleapis.com|chatmcp.googleapis.com|tasks.googleapis.com' },
  microsoft: { says: 'microsoft|msft|msbill|microsoft 365|office 365|xbox', sites: 'microsoft.com|cloud.microsoft|office.com' },
  spotify: { says: 'spotify', sites: 'spotify.com' },
  netflix: { says: 'netflix' },
  disney: { says: 'disney|disney plus|disneyplus' },
  hbo: { says: 'hbo|hbo max|hbomax|max com' },
  youtube: { says: 'youtube|youtube premium|youtubepremium|youtube music|youtube tv', sites: 'youtube.com' },
  starbucks: { says: 'starbucks|sbux' },
  mcdonalds: { says: 'mcdonalds|mcdonald|mc donalds|mcd' },
  burgerking: { says: 'burger king|burgerking' },
  dominos: { says: 'dominos|dominos pizza|domino s' },
  mercadona: { says: 'mercadona' },
  carrefour: { says: 'carrefour|carrefour express|carrefour market' },
  lidl: { says: 'lidl' },
  aldi: { says: 'aldi' },
  elcorteingles: { says: 'el corte ingles|corte ingles|elcorteingles|eci' },
  walmart: { says: 'walmart|wal mart|wm supercenter', sites: 'walmart.com' },
  costco: { says: 'costco|costco whse|costco gas', sites: 'costco.com' },
  target: { says: '^target|target com|target store|target t', sites: 'target.com' },
  wholefoods: { says: 'whole foods|wholefoods|wholefds|wfm', sites: 'wholefoodsmarket.com' },
  instacart: { says: 'instacart', sites: 'instacart.com' },
  doordash: { says: 'doordash|door dash', sites: 'doordash.com' },
  glovo: { says: 'glovo|glovoapp', sites: 'glovoapp.com' },
  zara: { says: 'zara|zara home', sites: 'zara.com' },
  hm: { says: 'h m|h and m|hm com|hennes', sites: 'hm.com' },
  ikea: { says: 'ikea', sites: 'ikea.com' },
  nike: { says: 'nike|nike com|nikestore', sites: 'nike.com' },
  adidas: { says: 'adidas', sites: 'adidas.com' },
  ebay: { says: 'ebay', sites: 'ebay.com|ebay.es|ebay.co.uk|ebay.de' },
  airbnb: { says: 'airbnb', sites: 'airbnb.com|airbnb.es' },
  booking: { says: '^booking|booking com|bookingcom', sites: 'booking.com' },
  iberia: { says: 'iberia|iberia express' },
  ryanair: { says: 'ryanair' },
  repsol: { says: 'repsol' },
  shell: { says: 'shell|shell oil' },
  bp: { says: 'bp|bp oil|british petroleum' },
  movistar: { says: 'movistar|telefonica' },
  vodafone: { says: 'vodafone' },
  orange: { says: '^orange|orange espagne|orange espana|orange france|orange movil|orange sa' },
  verizon: { says: 'verizon|vzw|vzwrlss|verizon wireless|verizon fios' },
  att: { says: 'at t|att|atandt' },
  tmobile: { says: 't mobile|tmobile' },
  paypal: { says: 'paypal', sites: 'paypal.com' },
  venmo: { says: 'venmo' },
  cashapp: { says: 'cash app|cashapp' },
  visa: { says: 'visa' },
  mastercard: { says: 'mastercard|master card' },
  amex: { says: 'american express|amex|americanexpress' },
  // Los bancos.
  chase: { says: 'jpmorgan chase|jp morgan chase|chase bank|chase credit|chase card', bank: 'chase|jpmorgan|jp morgan' },
  bankofamerica: { says: 'bank of america|bankofamerica|bofa' },
  wellsfargo: { says: 'wells fargo|wellsfargo' },
  citi: { says: 'citibank|citicards|citi card|citigroup', bank: 'citi' },
  capitalone: { says: 'capital one|capitalone' },
  usbank: { says: 'u s bank|us bank|usbank|us bancorp|u s bancorp' },
  discover: { says: 'discover bank|discover card|discover e payment', bank: 'discover' },
  schwab: { says: 'schwab|charles schwab' },
  santander: { says: 'santander|banco santander' },
  bbva: { says: 'bbva' },
  caixabank: { says: 'caixabank|la caixa|lacaixa|imagin|imaginbank' },
  sabadell: { says: 'sabadell|banc sabadell|banco sabadell|bancsabadell' },
  ing: { says: 'ing direct|ing bank|ing diba', bank: 'ing' },
  n26: { says: 'n26' },
  revolut: { says: 'revolut' },
  wise: { says: '^wise|wise payments|wise com|wise europe|transferwise', bank: 'wise' },
  monzo: { says: 'monzo' },
  barclays: { says: 'barclays|barclaycard' },
  hsbc: { says: 'hsbc' },
  deutschebank: { says: 'deutsche bank|deutschebank' },
  bnp: { says: 'bnp paribas|bnpparibas|bnp' },
  unicredit: { says: 'unicredit' },
  nubank: { says: 'nubank|nu pagamentos', bank: 'nu' },
  mercadopago: { says: 'mercado pago|mercadopago', sites: 'mercadopago.com' },
  // Las conexiones.
  notion: { says: 'notion labs|notion so', app: 'notion', sites: 'notion.com|notion.so' },
  todoist: { says: 'todoist|doist', sites: 'todoist.com|todoist.net' },
  ynab: { says: 'ynab|you need a budget', sites: 'ynab.com' },
  pocketsmith: { says: 'pocketsmith|pocket smith', sites: 'pocketsmith.com' },
  linear: { says: 'linear app|linear orbit', app: 'linear', sites: 'linear.app' },
  atlassian: { says: 'atlassian|jira|confluence', sites: 'atlassian.com' },
  github: { says: 'github', sites: 'github.com|githubcopilot.com' },
  gitlab: { says: 'gitlab', sites: 'gitlab.com' },
  slack: { says: 'slack', sites: 'slack.com' },
  gmail: { says: 'gmail', sites: 'gmail.com|mail.google.com|gmailmcp.googleapis.com' },
  gcal: { app: 'google calendar', sites: 'calendar.google.com|calendarmcp.googleapis.com' },
  gdrive: { app: 'google drive', sites: 'drive.google.com|drivemcp.googleapis.com' },
  gdocs: { app: 'google docs', sites: 'docs.google.com|docsmcp.googleapis.com' },
  gsheets: { app: 'google sheets', sites: 'sheets.google.com|sheetsmcp.googleapis.com' },
  gslides: { app: 'google slides', sites: 'slides.google.com|slidesmcp.googleapis.com' },
  gmaps: { app: 'google maps', sites: 'maps.google.com|mapstools.googleapis.com' },
  bigquery: { app: 'bigquery', sites: 'bigquery.googleapis.com' },
  dropbox: { says: 'dropbox', sites: 'dropbox.com' },
  box: { says: 'box com', app: 'box', sites: 'box.com' },
  stripe: { says: 'stripe', sites: 'stripe.com' },
  square: { says: '^square|squareup|square inc', app: 'square', sites: 'squareup.com' },
  shopify: { says: 'shopify', sites: 'shopify.com' },
  canva: { says: 'canva', sites: 'canva.com' },
  figma: { says: 'figma', sites: 'figma.com' },
  trello: { says: 'trello', sites: 'trello.com' },
  asana: { says: 'asana', sites: 'asana.com' },
  monday: { says: 'monday com', app: 'monday', sites: 'monday.com' },
  clickup: { says: 'clickup', sites: 'clickup.com' },
  airtable: { says: 'airtable', sites: 'airtable.com' },
  zapier: { says: 'zapier', sites: 'zapier.com' },
  outlook: { app: 'outlook|outlook com|hotmail', sites: 'outlook.com|outlook.office.com|outlook.live.com' },
  onedrive: { says: 'onedrive', sites: 'onedrive.com|onedrive.live.com' },
  teams: { app: 'teams|microsoft teams', sites: 'teams.microsoft.com' },
  telegram: { says: 'telegram', sites: 'telegram.org' },
  proton: { says: 'proton|proton mail|protonmail|proton ag|protonvpn', sites: 'proton.me|protonmail.com' },
  obsidian: { says: 'obsidian', sites: 'obsidian.md' },
  cloudflare: { says: 'cloudflare', sites: 'cloudflare.com' },
  vercel: { says: 'vercel', sites: 'vercel.com' },
  netlify: { says: 'netlify', sites: 'netlify.com' },
  supabase: { says: 'supabase', sites: 'supabase.com' },
  huggingface: { says: 'hugging face|huggingface', sites: 'huggingface.co' },
  hubspot: { says: 'hubspot', sites: 'hubspot.com' },
  salesforce: { says: 'salesforce', sites: 'salesforce.com' },
  intercom: { says: 'intercom io', app: 'intercom', sites: 'intercom.com|intercom.io' },
  homeassistant: { says: 'home assistant|nabu casa', app: 'homeassistant', sites: 'home-assistant.io' },
  brave: { app: 'brave|brave search', sites: 'brave.com' },
  // Los proveedores de IA.
  openai: { says: 'openai|openai llc|openai com', sites: 'openai.com' },
  chatgpt: { says: 'chatgpt|chatgpt plus|chatgpt subscription', sites: 'chatgpt.com|chat.openai.com' },
  anthropic: { says: 'anthropic|claude ai|claude com|claude subscription|claude pro|claude max', sites: 'anthropic.com|claude.ai|claude.com' },
  gemini: { app: 'google gemini|gemini api', sites: 'gemini.google.com|generativelanguage.googleapis.com|aistudio.google.com' },
  xai: { says: 'xai|grok|grok com|x ai corp', sites: 'x.ai|grok.com' },
  deepseek: { says: 'deepseek', sites: 'deepseek.com' },
  groq: { says: 'groq|groq inc', sites: 'groq.com' },
  venice: { says: 'venice ai|veniceai', sites: 'venice.ai' },
  openrouter: { says: 'openrouter', sites: 'openrouter.ai' },
  commandcode: { says: 'command code|commandcode', sites: 'commandcode.ai|commandcode.dev' },
  opencode: { says: 'opencode', sites: 'opencode.ai' },
  ollama: { says: 'ollama', sites: 'ollama.com|ollama.ai' },
  lmstudio: { says: 'lm studio|lmstudio', sites: 'lmstudio.ai' },
} as const satisfies Record<string, Names>

export type BrandId = keyof typeof BRANDS
export const BRAND_IDS = Object.keys(BRANDS) as BrandId[]

export type MarkRef = { kind: 'brand'; id: BrandId } | { kind: 'glyph'; id: GlyphId } | { kind: 'seal'; tone: SealTone; letters: string } | { kind: 'agent'; id: AgentGlyph }

// ── El texto de fuera, en palabras ──

/** De un texto solo se mira el principio: lo que cabe en un nombre, y de sobra. */
const READ = 240
const MOST_WORDS = 40
const FOLD: Record<string, string> = { ø: 'o', ł: 'l', đ: 'd', ß: 'ss', æ: 'ae', œ: 'oe', ı: 'i' }

/** Las palabras de un texto de fuera: sin acentos, en minúscula, solo letras latinas y cifras. Acotado. */
export function markWords(text: unknown): string[] {
  if (typeof text !== 'string') return []
  const out: string[] = []
  let word = ''
  const flush = () => {
    if (word) out.push(word.slice(0, 32))
    word = ''
  }
  for (const raw of text.slice(0, READ).normalize('NFKD').toLowerCase()) {
    const ch = FOLD[raw] ?? raw
    const code = ch.charCodeAt(0)
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) word += ch
    // Un acento suelto o un apóstrofo no parten la palabra («McDonald's», «Zürich»).
    else if ((code >= 0x300 && code <= 0x36f) || ch === "'" || ch === '’' || ch === '‘') continue
    else flush()
    if (out.length >= MOST_WORDS) return out
  }
  flush()
  return out
}

interface Entry<T> {
  words: string[]
  anchored: boolean
  value: T
}
type Index<T> = Map<string, Entry<T>[]>

function index<T>(lists: Iterable<readonly [T, string | undefined]>): Index<T> {
  const map: Index<T> = new Map()
  for (const [value, names] of lists) {
    for (const name of (names ?? '').split('|')) {
      const anchored = name.startsWith('^')
      const words = (anchored ? name.slice(1) : name).split(' ').filter(Boolean)
      if (!words.length) continue
      const bucket = map.get(words[0]!) ?? []
      bucket.push({ words, anchored, value })
      map.set(words[0]!, bucket)
    }
  }
  return map
}

interface Found<T> {
  value: T
  at: number
  length: number
}

/** Cada nombre de la lista que aparece, palabra por palabra, en el texto. */
function matches<T>(words: string[], map: Index<T>): Found<T>[] {
  const found: Found<T>[] = []
  for (let i = 0; i < words.length; i++) {
    const bucket = map.get(words[i]!)
    if (!bucket) continue
    for (const entry of bucket) {
      if (entry.anchored && i > 0) continue
      if (i + entry.words.length > words.length) continue
      let same = true
      for (let j = 1; j < entry.words.length && same; j++) same = words[i + j] === entry.words[j]
      if (same) found.push({ value: entry.value, at: i, length: entry.words.length })
    }
  }
  return found
}

/** El primero en aparecer; entre dos que empiezan en la misma palabra, el más largo («uber eats» antes que «uber»). */
const first = <T>(found: Found<T>[]): Found<T> | undefined => found.reduce<Found<T> | undefined>((best, f) => (!best || f.at < best.at || (f.at === best.at && f.length > best.length) ? f : best), undefined)

const brandEntries = Object.entries(BRANDS) as [BrandId, Names][]
const IN_APPS = index<BrandId>(brandEntries.flatMap(([id, b]) => [[id, b.says] as const, [id, b.bank] as const, [id, b.app] as const]))

const brand = (id: BrandId): MarkRef => ({ kind: 'brand', id })
const glyph = (id: GlyphId): MarkRef => ({ kind: 'glyph', id })

/** Palabras que un banco o una empresa llevan en el nombre y no lo distinguen de otro. */
const PLAIN = new Set(
  'bank banco banca banque banc bancorp bankas the of de del la el los las y and e i na n a sa s plc ag nv inc ltd llc gmbh co corp group grupo uab se spa uk us usa es eu espana spain europe international mcp server app'.split(' '),
)

function hash(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)
  return h >>> 0
}

/** El sello de un nombre: sus iniciales (una, dos, o las tres de una sigla corta) y un color que no cambia. */
export function sealOf(name: unknown): { tone: SealTone; letters: string } {
  // Lo que va entre paréntesis es una aclaración, no el nombre: «Exa (búsqueda web)» es Exa.
  const text = typeof name === 'string' ? name.slice(0, READ) : ''
  const head = markWords(text.split('(')[0])
  const words = head.length ? head : markWords(text)
  const own = words.filter((word) => !PLAIN.has(word))
  const told = own.length ? own : words
  const letters = told.length === 1 && told[0]!.length <= 3 ? told[0]! : told.slice(0, 2).map((word) => word[0]).join('')
  // El color sale de lo que el nombre tiene de propio: «Lloyds Bank» y «LLOYDS BANK PLC» llevan el mismo sello.
  return { tone: SEAL_TONES[hash(told.join(' ')) % SEAL_TONES.length]!, letters: letters.toUpperCase() }
}

/** Cada sitio propio de una casa → su marca. */
const SITES = new Map<string, BrandId>(brandEntries.flatMap(([id, b]) => (b.sites ?? '').split('|').filter(Boolean).map((site) => [site, id] as const)))

/** La casa en cuyo sitio está una dirección: solo una página cifrada, en ese sitio o debajo de él (el más preciso). */
export function brandOfAddress(url: unknown): BrandId | undefined {
  if (typeof url !== 'string' || !url || url.length > 2000) return undefined
  let host: string
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:' || u.username || u.password) return undefined
    host = u.hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return undefined
  }
  for (let at = 0; at >= 0 && at < host.length; at = host.indexOf('.', at) + 1 || -1) {
    const known = SITES.get(host.slice(at))
    if (known) return known
  }
  return undefined
}

/**
 * El dibujo de una conexión. La marca de una casa no se gana con un nombre: la lleva la entrada del catálogo de esa
 * casa (`catalogId`: el catálogo es de Faro) o una conexión cuya dirección está en un sitio de esa casa. Cualquier
 * otra — también un servidor que se llama a sí mismo «Notion» — lleva el sello de sus iniciales.
 */
export function connectionMark(c: { catalogId?: unknown; url?: unknown; name?: unknown }): MarkRef {
  const known = first(matches(markWords(c.catalogId), IN_APPS))?.value ?? brandOfAddress(c.url)
  if (known) return brand(known)
  const seal = sealOf(c.name)
  return seal.letters ? { kind: 'seal', ...seal } : glyph('plug')
}

/** Los proveedores de Faro (su catálogo, no texto de fuera) y la marca de cada uno. */
const PROVIDER_BRANDS: Record<string, BrandId> = {
  openai: 'openai',
  chatgpt: 'chatgpt',
  anthropic: 'anthropic',
  google: 'gemini',
  xai: 'xai',
  deepseek: 'deepseek',
  groq: 'groq',
  venice: 'venice',
  openrouter: 'openrouter',
  commandcode: 'commandcode',
  opencode: 'opencode',
}
/** Los programas de modelos locales que Faro busca en esta Mac, por el nombre que les da el propio Faro. */
const LOCAL_BRANDS: Record<string, BrandId> = { Ollama: 'ollama', 'LM Studio': 'lmstudio' }

/**
 * El dibujo de un proveedor de IA en Ajustes › Modelo: su marca, por su id del catálogo de Faro; un modelo local, la
 * de Ollama o LM Studio por el nombre que les pone Faro, o la pantalla; uno que Faro aún no dibuja, su sello.
 */
export function providerMark(id: unknown, label?: unknown): MarkRef {
  const known = typeof id === 'string' && Object.hasOwn(PROVIDER_BRANDS, id) ? PROVIDER_BRANDS[id] : undefined
  if (known) return brand(known)
  if (id === 'local') {
    const local = typeof label === 'string' && Object.hasOwn(LOCAL_BRANDS, label) ? LOCAL_BRANDS[label] : undefined
    return local ? brand(local) : glyph('screen')
  }
  const seal = sealOf(label)
  return seal.letters ? { kind: 'seal', ...seal } : glyph('plug')
}

/** El dibujo de algo que Faro instaló para sí: su sello, nunca una marca (su nombre lo escribió quien lo hizo). */
export function pluginMark(name: unknown, slug?: unknown): MarkRef {
  const seal = sealOf(markWords(name).length ? name : slug)
  return seal.letters ? { kind: 'seal', ...seal } : glyph('plug')
}

/** Cabeceras propias de cabeceras periodísticas y comercios conocidos, por su dominio real; si no, el dominio limpio. */
const MASTHEADS: Record<string, string> = {
  'theguardian.com': 'The Guardian',
  'nytimes.com': 'The New York Times',
  'washingtonpost.com': 'The Washington Post',
  'washingtonexaminer.com': 'Washington Examiner',
  'nypost.com': 'New York Post',
  'wsj.com': 'Wall Street Journal',
  'ft.com': 'Financial Times',
  'bloomberg.com': 'Bloomberg',
  'reuters.com': 'Reuters',
  'apnews.com': 'AP News',
  'economist.com': 'The Economist',
  'bbc.com': 'BBC',
  'bbc.co.uk': 'BBC',
  'cnn.com': 'CNN',
  'npr.org': 'NPR',
  'politico.com': 'Politico',
  'politico.eu': 'Politico',
  'theatlantic.com': 'The Atlantic',
  'newyorker.com': 'The New Yorker',
  'elpais.com': 'El País',
  'elmundo.es': 'El Mundo',
  'rtve.es': 'RTVE',
  'lavanguardia.com': 'La Vanguardia',
  'abc.es': 'ABC',
  'elconfidencial.com': 'El Confidencial',
  'eldiario.es': 'elDiario.es',
  'efe.com': 'EFE',
  'france24.com': 'France 24',
  'dw.com': 'DW',
  'lemonde.fr': 'Le Monde',
  'spiegel.de': 'Der Spiegel',
  'news.un.org': 'UN News',
  'globalissues.org': 'Global Issues',
  'espn.com': 'ESPN',
  'theverge.com': 'The Verge',
  'arstechnica.com': 'Ars Technica',
  'wired.com': 'Wired',
  'techcrunch.com': 'TechCrunch',
  '9to5mac.com': '9to5Mac',
  'macrumors.com': 'MacRumors',
  'nature.com': 'Nature',
  'science.org': 'Science',
  'amazon.com': 'Amazon',
  'amazon.es': 'Amazon',
  'amazon.co.uk': 'Amazon',
  'amazon.de': 'Amazon',
  'amazon.fr': 'Amazon',
  'amazon.it': 'Amazon',
  'amazon.ca': 'Amazon',
  'amazon.com.mx': 'Amazon',
  'apple.com': 'Apple',
  'ulta.com': 'Ulta',
  'roborock.com': 'Roborock',
  'twinkly.com': 'Twinkly',
  'walmart.com': 'Walmart',
  'target.com': 'Target',
  'bestbuy.com': 'Best Buy',
  'costco.com': 'Costco',
  'ebay.com': 'eBay',
  'ikea.com': 'IKEA',
  'wikipedia.org': 'Wikipedia',
  'github.com': 'GitHub',
  'reddit.com': 'Reddit',
  'youtube.com': 'YouTube',
  'youtu.be': 'YouTube',
  'substack.com': 'Substack',
  'medium.com': 'Medium',
}

export function publisherName(site: string): string {
  const clean = site.trim().toLowerCase().replace(/^(?:www|m|mobile|amp)\./, '')
  if (!clean) return site
  if (Object.hasOwn(MASTHEADS, clean)) return MASTHEADS[clean]!
  const parts = clean.split('.')
  if (parts.length >= 3) {
    const tail2 = parts.slice(-2).join('.')
    if (Object.hasOwn(MASTHEADS, tail2)) return MASTHEADS[tail2]!
    const tail3 = parts.slice(-3).join('.')
    if (Object.hasOwn(MASTHEADS, tail3)) return MASTHEADS[tail3]!
  }
  return clean
}
