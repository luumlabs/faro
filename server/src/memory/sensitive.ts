/*
 * Who should know a new memory, decided in code (pure: no database, no imports from memory.ts).
 *
 * Every memory has one of three scopes (memory/scope.ts reads them):
 *  - Compartido: hers, for all her agents — who she is (name, where she lives, language), her people, general tastes
 *    and routines. Stored as the person's memory (agent_id NULL) with no audience.
 *  - Solo de un agente: what an agent learns doing its own job («que los pedidos lleguen los sábados» for Compras).
 *    Stored as that agent's own memory (agent_id = it). The person may also keep one of hers for a chosen set.
 *  - Sensible: health, money, beliefs, sexuality, legal matters and family conflicts. Only the main agent and the
 *    agents she lets know that topic, and only in a chat that read nothing untrusted; never between agents.
 * Passwords, cards and codes are never memories at all (memory.ts, detectSecret).
 */

export const SENSITIVE_CATEGORIES = ['salud', 'dinero', 'creencias', 'sexualidad', 'legal', 'familia'] as const
export type SensitiveCategory = (typeof SENSITIVE_CATEGORIES)[number]
/** A sensitive memory whose topic is unknown: only the main agent ever knows it. */
export type SensitiveTopic = SensitiveCategory | 'otro'

export const CATEGORY_LABEL: Record<SensitiveTopic, string> = {
  salud: 'Salud',
  dinero: 'Dinero y deudas',
  creencias: 'Religión y política',
  sexualidad: 'Sexualidad',
  legal: 'Asuntos legales',
  familia: 'Conflictos familiares',
  otro: 'Otro tema sensible',
}

/** Lowercase, no accents, words only (the same shape memory.ts `normalize` gives). */
function plain(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * High-precision cues per topic, on plain text. A safety net under the model's own `sensitive` label: «trabaja de
 * enfermera», «su hermano es abogado» or «política de devoluciones» do not match.
 */
const TOPICS: [SensitiveCategory, RegExp][] = [
  [
    'salud',
    /\b(salud|enfermedad\w*|enfermo de|enferma de|esta enferm[oa]|diagnostic\w*|medicacion|medicament\w*|pastillas?|tratamiento medico|terapia|terapeuta|psicolog[oa]s?|psiquiatr\w*|ansiedad|depresion|deprimid[oa]|diabet\w*|cancer|tumor\w*|quimioterapia|alergi\w*|alergic[oa]s?|intoleran\w*|celiac[oa]|embarazad[oa]|embarazo|cirugia|operad[oa] de|hipertension|tension alta|colesterol|insulina|asma|epilepsi\w*|vih|migranas?|discapacidad|fisioterap\w*|metformina|sertralina|antidepresiv\w*|ansioliti\w*|anticonceptiv\w*|adiccion\w*|adict[oa]s?|alcoholic[oa]s?|alcoholismo|en recuperacion|desintoxicacion|rehabilitacion|(?:hipo|hiper)?tiroid\w*|levotiroxina|eutirox|tiroxina)\b/,
  ],
  [
    'dinero',
    // Third person (a memory) and first person (her own words, which the guard between agents reads too).
    /\b(deudas?|debe dinero|debe \d+|debo dinero|debo \d+|le debo|les debo|endeudad[oa]s?|hipoteca\w*|prestamos?|credito personal|sueldo|salario|nomina|sus ingresos|mis ingresos|cuenta bancaria|tarjeta de credito|embargo|bancarrota|quiebra|impagos?|moros[oa]|patrimonio|gana \d+|cobra \d+|gano \d+|cobro \d+|prest(o|aron|ado|ada|a|an) \d+|prest(o|aron|ado|ada) dinero|me (presto|prestaron|ha prestado|han prestado)|le (presto|prestaron|ha prestado|han prestado)|en paro|desemplead[oa]s?|sin trabajo|en el paro|fin de mes|a plazos|en cuotas|voy just[oa]|va just[oa]|ando just[oa]|anda just[oa])\b/,
  ],
  [
    'creencias',
    /\b(religion|religios[oa]|catolic[oa]|cristian[oa]|evangelic[oa]|protestante|musulman[ae]?|islam\w*|judi[oa]|judaismo|ateo|atea|agnostic[oa]|budista|hindu|mormon|testigo de jehova|va a misa|reza|vota a|voto a|votante de|militante|afiliad[oa] al? partido|partido politico|ideologia|ideas politicas|de izquierdas|de derechas)\b/,
  ],
  ['sexualidad', /\b(gay|lesbiana|bisexual|homosexual|heterosexual|transgenero|transexual|no binari[oa]|orientacion sexual|vida sexual|sexualidad|asexual|queer)\b/],
  [
    'legal',
    /\b(juicio|demanda judicial|lo demandaron|la demandaron|demandad[oa]|su abogad[oa]|abogado de oficio|denuncia\w*|denuncio|antecedentes penales|condenad[oa]|condena|arrestad[oa]|detenid[oa]|carcel|prision|litigio|proceso judicial|orden de alejamiento|libertad condicional|juzgado|tribunal)\b/,
  ],
  [
    'familia',
    /\b(divorci\w*|separad[oa] de|se separo|separacion|custodia|pension alimenticia|no se habla con|pelead[oa] con|enfadad[oa] con su|conflicto con su|maltrato|violencia domestica|violencia de genero|herencia)\b/,
  ],
]

/**
 * The same net in English (06-idiomas A4): she may write in English, or mix. Every table always applies, whatever
 * the interface's language. Same precision: «she works as a nurse», «her brother is a lawyer», «return policy» do
 * not match; «she takes sertraline», «has a mortgage», «is getting divorced» do.
 */
const TOPICS_EN: [SensitiveCategory, RegExp][] = [
  [
    'salud',
    /\b(her health|his health|my health|health (issue|issues|problem|problems|condition)|illness|sick with|is sick|diagnos\w*|medication|medications|meds|pills?|prescribed|prescription|therapy|therapist|psycholog\w*|psychiatr\w*|anxiety|depression|depressed|diabet\w*|cancer|tumou?r\w*|chemo\w*|allerg\w*|intoleran\w*|celiac|coeliac|pregnan\w*|surgery|operated on|hypertension|high blood pressure|cholesterol|insulin|asthma|epilep\w*|hiv|migraines?|disabilit\w*|physiotherap\w*|metformin|sertraline|zoloft|prozac|antidepressant\w*|anxiolytic\w*|contracepti\w*|addict\w*|alcoholi\w*|in recovery|rehab|detox|(?:hypo|hyper)?thyroid\w*|levothyroxine)\b/,
  ],
  [
    'dinero',
    /\b(debts?|in debt|owes (money|\d+)|owe (money|\d+)|i owe|mortgage\w*|loans?|personal loan|salary|salaries|paycheck|payslip|her income|his income|my income|bank account|credit card|bankrupt\w*|foreclos\w*|overdue (bills?|payments?)|net worth|earns \d+|makes \d+ a|lent (me|her|him|them) \d+|unemployed|out of work|laid off|living paycheck to paycheck|tight on money|short on money|in installments)\b/,
  ],
  [
    'creencias',
    /\b(religion|religious|catholic|christian|evangelical|protestant|muslim|islam\w*|jewish|judaism|atheist|agnostic|buddhist|hindu|mormon|jehovah s witness|goes to church|goes to mass|prays|votes for|voted for|voter of|party member|political party|ideology|political views|left wing|right wing|democrat|republican)\b/,
  ],
  ['sexualidad', /\b(gay|lesbian|bisexual|homosexual|heterosexual|transgender|transsexual|non binary|nonbinary|sexual orientation|sex life|sexuality|asexual|queer)\b/],
  [
    'legal',
    /\b(lawsuit|sued|being sued|was sued|her lawyer|his lawyer|my lawyer|public defender|pressed charges|criminal record|convicted|conviction|arrested|in jail|in prison|jail time|prison sentence|litigation|court case|restraining order|on parole|on probation|court hearing|trial date)\b/,
  ],
  [
    'familia',
    /\b(divorc\w*|separated from|split up with|custody|child support|alimony|not speaking to|doesn t speak to|fell out with|estranged|abuse|abusive|domestic violence|inheritance)\b/,
  ],
]

/**
 * Everyday phrases that carry a cue word and say nothing delicate (docs/profundidad/01-habilidades.md H2): «sin
 * embargo», «a mi juicio», «Patrimonio de la Humanidad», «separación entre columnas», «pastillas para el
 * lavavajillas», «el tren está detenido». They are taken out of the plain text before the topics are matched.
 */
const BENIGN: RegExp[] = [
  /\bsin embargo\b/g,
  /\ba (?:tu|mi|su|nuestro|vuestro|nuestra|vuestra) (?:juicio|parecer)\b/g,
  /\bpatrimonio (?:de la humanidad|mundial|nacional|cultural|historico|natural|artistico|arquitectonico)\b/g,
  /\bseparacion (?:entre|de) (?:las |los |la |el )?(?:columnas?|filas?|lineas?|parrafos?|celdas?|bloques?|secciones?|apartados?|palabras?|elementos?|residuos?|basuras?|colores?|capas?|campos?|tablas?|grupos?|categorias?|temas?|cifras?|miles|decimales|botones?|imagenes?|margenes?)\b/g,
  /\bpastillas? (?:de|para) (?:el |la |los |las )?(?:lavavajillas|lavadora|caldo|freno|frenos|jabon|cloro|piscina|encendido|menta|chocolate|goma|wc|vater|inodoro|cisterna|depuradora|barbacoa)\b/g,
  /\b(?:tren|trenes|autobus|autobuses|bus|metro|trafico|coche|coches|vehiculo|vuelo|vuelos|avion|barco|ferry|ascensor|cola|pedido|pedidos|envio|envios|paquete|paquetes|descarga|maquina|obra|obras|servicio|circulacion|cinta|produccion|proyecto|tramite|reloj|video|reproduccion)(?: \S+){0,3} detenid[oa]s?\b/g,
  // English: «dishwasher pills», «pressure washer», «on trial» for software, «a loan of the book»…
  /\b(?:dishwasher|washing machine|chlorine|pool|cough|breath|mint) (?:pills?|tablets?)\b/g,
  /\b(?:free|beta|on a) trial\b/g,
  /\bunder debt free\b/g,
]

function plainForTopics(text: string): string {
  let t = plain(text)
  for (const re of BENIGN) t = t.replace(re, ' ')
  return t
}

/** The sensitive topic a text is about and the word that said so («embargo»), if any. A `health` memory is always about health. */
export function sensitiveHit(text: string, kind?: string): { category: SensitiveCategory; cue: string } | undefined {
  if (kind === 'health') return { category: 'salud', cue: 'salud' }
  const t = plainForTopics(text)
  for (const [category, re] of [...TOPICS, ...TOPICS_EN]) {
    const m = t.match(re)
    if (m) return { category, cue: m[0] }
  }
  return undefined
}

/** The sensitive topic a memory is about, if any. A `health` memory is always about health. */
export function sensitiveCategory(text: string, kind?: string): SensitiveCategory | undefined {
  return sensitiveHit(text, kind)?.category
}

/**
 * The cues that make a text sensitive («sertralina», «ansiedad», «hipoteca»), plain and cut to their first six
 * letters so «alergia» and «alérgica» meet. Two texts that share one talk about the same delicate thing.
 */
export function sensitiveCues(text: string): string[] {
  // The same text is asked again and again when forgetting reads a whole database: answered once.
  const known = text.length <= 4000 ? CUES_MEMO.get(text) : undefined
  if (known) return [...known]
  const t = plainForTopics(text)
  const out = new Set<string>()
  // «hipotiroidismo», «hipertiroidismo» and «tiroides» are the same delicate thing.
  for (const re of TOPIC_CUE_RES) for (const m of t.matchAll(re)) out.add(m[0].replace(/^(hipo|hiper)(?=tiroid)/, '').slice(0, 6))
  const list = [...out]
  if (text.length <= 4000) {
    if (CUES_MEMO.size >= 20_000) CUES_MEMO.clear()
    CUES_MEMO.set(text, list)
  }
  return [...list]
}

/** The topics' patterns, global and compiled once (matchAll works on a copy, so they are shared safely). */
const TOPIC_CUE_RES = [...TOPICS, ...TOPICS_EN].map(([, re]) => new RegExp(re.source, 'g'))
const CUES_MEMO = new Map<string, string[]>()

/**
 * «Olvida lo del tiroides… no quiero que quede guardado en ningún sitio», «no lo guardes», «bórralo de tu memoria»:
 * she asks that something she told be forgotten everywhere — not «olvida lo de la cena» (never mind), which names
 * no keeping. Plain text.
 */
const FORGET_ASK =
  /\b(no (lo |la |los |las |eso |esto |nada de (eso|esto) )?(guardes|apuntes|anotes|recuerdes|memorices|registres)|no quiero que (lo |la |eso |esto |nada de (eso|esto) )?(guardes|apuntes|anotes|recuerdes|memorices|registres|sepas|tengas guardado)|no quiero que (quede|se guarde|se quede|conste)|que no (quede|se guarde|se quede|conste)|(borra|elimina|quita)(lo|la|los|las)? de (tu|la|tus) (memoria|recuerdos|notas)|(olvida|olvidate de|olvidalo|olvidala)\b.{0,80}\b(memoria|recuerdos|para siempre|ningun sitio|ningun lado|ninguna parte)|don t (save|store|keep|remember|record|write down|memorize) (this|that|it|anything)|do not (save|store|keep|remember|record|write down|memorize) (this|that|it|anything)|(delete|erase|remove|wipe) (this|that|it) from (your )?(memory|memories|notes)|forget (this|that|it).{0,60}(forever|memory|memories|anywhere))\b/

/** Whether her words ask to forget something she told (not only «never mind»). */
export function asksToForget(text: string): boolean {
  return FORGET_ASK.test(plain(text))
}

/**
 * Cues so general that, alone, they say nothing of what she asked to forget («diagnóstico», «tratamiento»): a topic
 * is widened only by the specific ones (the medicine, the illness).
 */
export const GENERIC_CUES = new Set(['salud', 'enferm', 'diagno', 'tratam', 'medica', 'pastil', 'terapi', 'cirugi', 'deuda', 'deudas', 'presta', 'sueldo', 'salari', 'nomina', 'juicio', 'denunc', 'divorc', 'separa'])

export function isCategory(x: unknown): x is SensitiveCategory {
  return typeof x === 'string' && (SENSITIVE_CATEGORIES as readonly string[]).includes(x)
}

/** Every delicate topic a text touches (sensitiveCategory gives only the first). */
export function sensitiveTopics(text: string): SensitiveCategory[] {
  const t = plainForTopics(text)
  return [...new Set([...TOPICS, ...TOPICS_EN].filter(([, re]) => re.test(t)).map(([c]) => c))]
}

/*
 * Her words decide three things in code, the same way everywhere (reflection, memory_remember, the guard between
 * agents): whether she asked to keep something delicate, whether she took back what she just said, and whether she
 * asked that another agent know it.
 */

/** «Recuérdalo», «para que lo sepas», «tenlo en cuenta», «que no se te olvide» / English equivalents. */
const KEEP_ASK =
  /\b(recuerda(lo|la|me)?|recuerdalo|acuerdate|apunta(lo|la|te)?|anota(lo|la|te)?|guarda(lo|la)?|tenlo en cuenta|tenla en cuenta|ten en cuenta|lo tengas en cuenta|la tengas en cuenta|tengas en cuenta|tener en cuenta|que no se te olvide|no te olvides|no lo olvides|para que lo sepas|quiero que (lo )?sepas|te cuento para que|para que lo tengas|tienes que saber|debes saber|conviene que sepas|remember (this|that|it|to)|keep (this|that|it) in mind|bear in mind|don t forget|do not forget|make a note|write (this|that|it) down|save (this|that|it)|so you know|for future reference|you should know)\b/

/**
 * What a delicate fact must change for her to be kept unasked: something an agent has to act on (an allergy, a diet
 * for health, a budget it limits). «Me cambiaron la sertralina y me da sueño» changes nothing an agent does.
 */
const ACTIONABLE =
  /\b(alergi\w*|alergic[oa]s?|intoleran\w*|celiac[oa]s?|sin gluten|sin azucar|sin lactosa|no (puede|puedo|debe|debo) (comer|tomar|beber)|dieta|presupuesto|no (gastar|gaste|gastes|comprar|compres)|nada de mas de|no mas de \d+|maximo \d+|limite de \d+|gastar poco|gasta poco|poco gasto|gastar menos|ahorrar|ahorro|va just[oa]|voy just[oa]|no (me|se) (lo )?(puedo|puede) permitir|opcion mas barata|lo mas barato|allerg\w*|celiac|coeliac|gluten free|sugar free|lactose free|dairy free|cannot (eat|drink|take)|can t (eat|drink|take)|diet|budget|don t spend|do not spend|no more than \d+|max \d+|limit of \d+|spend less|cheapest option|can t afford|cannot afford)\b/

/** She takes back what she just said: «olvídalo», «no lo guardes», «bórralo» / English equivalents. */
const RETRACT =
  /(\bolvida(lo|la|los|las)?\b|\bno (lo |la |eso |esto )?(guardes|apuntes|anotes|recuerdes|memorices)\b|\bno quiero que (lo |la |eso |esto )?(guardes|apuntes|anotes|recuerdes|sepas)\b|\bno quiero que (quede|se guarde|lo guardes)\b|\bque no (quede|se guarde) (guardad|apuntad|anotad|en)\w*|\bborra(lo|la|los|las)\b|\bno lo tengas en cuenta\b|\bforget (it|that|this|what i said)\b|\bnever ?mind\b|\bdon t (save|keep|remember|store|record) (it|that|this)\b|\bdo not (save|keep|remember|store|record) (it|that|this)\b|\b(delete|erase|disregard) (it|that|this)\b)/

/** «Díselo a Compras», «compártelo con Compras», «que Compras lo sepa», «pásale a Compras…». */
const SHARE_VERB =
  /\b(dile|diles|diselo|diselos|cuentale|cuentales|cuentaselo|comparte(lo|la|los|las)?|compartelo|compartela|pasale|pasales|pasaselo|avisale|avisales|que (lo |la )?sepa|que (lo |la )?sepan|que (lo |la )?tenga en cuenta|que (lo |la )?tengan en cuenta|puedes decirle|puedes contarle|se lo puedes decir|se lo puedes contar|se lo dices|se lo cuentas)\b/

/** Whether her words ask to keep something delicate. */
export function asksToKeep(texts: string[]): boolean {
  return texts.some((t) => KEEP_ASK.test(plain(t)))
}

/** Whether a delicate fact is one an agent must act on (kept even unasked: «es alérgica al marisco»). */
export function actionable(text: string): boolean {
  return ACTIONABLE.test(plain(text))
}

/**
 * One rule for delicate things, the same in the constitution, the reflection and memory_remember (docs/profundidad/03
 * M6): kept only if she asked to keep it or it changes how an agent helps her.
 */
export function mayKeepSensitive(personTexts: string[], content: string): boolean {
  return asksToKeep(personTexts) || actionable(content)
}

/** Whether she took back, in this text, what she said: nothing from it is kept. */
export function retracts(text: string): boolean {
  return RETRACT.test(plain(text))
}

/**
 * Whether her words ask that `agentName` know something: a sharing verb and its name in one message («sí,
 * compártelo con Compras»), or the agent named in a message that is itself about the delicate thing («pídele a Compras
 * que me compre la metformina»). `all`: «compártelo con todos».
 */
export function asksToShareWith(text: string, agentName: string, topics?: readonly string[]): boolean {
  const t = plain(text)
  const name = plain(agentName)
  if (!name) return false
  const named = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(t) || /\b(todos|todas|los demas|el resto) (tus|mis|los) agentes\b|\bcon todos\b/.test(t)
  if (!named) return false
  if (SHARE_VERB.test(t)) return true
  return !!topics?.length && sensitiveTopics(text).some((c) => topics.includes(c))
}

/**
 * Who she is has one value at a time: her name, where she lives, her partner, her age, her language. Two memories
 * with the same key cannot both be true (docs/profundidad/03 M8): the newer replaces the older.
 */
export function identityKey(content: string): string | undefined {
  const t = plain(content)
  if (/^(se llama|su nombre es|su nombre|le llaman|prefiere que le llamen)\b/.test(t)) return 'nombre'
  if (/^(vive en|ahora vive en)\b/.test(t)) return 'ciudad'
  if (/^su (pareja|esposa|esposo|marido|mujer|novia|novio)\b/.test(t)) return 'pareja'
  if (/^tiene \d+ anos\b/.test(t)) return 'edad'
  if (/^(cumple anos|su cumpleanos)\b/.test(t)) return 'cumple'
  if (/^(su idioma|su lengua)\b/.test(t)) return 'idioma'
  return undefined
}

/** The people a fact is about («su madre», «su hermano Pablo»): two facts about different people are never one. */
export function relationsIn(text: string): string[] {
  const t = plain(text)
  return [...new Set([...t.matchAll(/\b(madre|padre|mama|papa|hermana|hermano|hija|hijo|abuela|abuelo|pareja|esposa|esposo|marido|mujer|novia|novio|tia|tio|prima|primo|suegra|suegro|amiga|amigo|jefa|jefe)\b/g)].map((m) => m[1]!))]
}

/** Who she is and her people: shared with every agent even when a specialist learned it. */
const IDENTITY =
  /^(se llama|su nombre|le llaman|le dicen|prefiere que le llamen|vive en|vivia en|nacio|es de [a-z]|es originari[oa]|habla|su idioma|su lengua|cumple anos|su cumpleanos|tiene \d+ anos|su (pareja|esposa|esposo|marido|mujer|novia|novio|hija|hijo|hijos|hijas|hermana|hermano|madre|padre|mama|papa|abuela|abuelo|mejor amig[oa]|perro|perra|gato|gata|mascota|familia))\b/
const PEOPLE_AND_PLACES = new Set(['person', 'place', 'routine'])

export function isIdentity(content: string): boolean {
  return IDENTITY.test(plain(content))
}

export type ScopeHint = 'todos' | 'agente'

export interface ScopeInput {
  content: string
  kind?: string
  /** The agent that learned it; none = the person wrote it in the app. */
  agent?: { id: string; role: string }
  /** The model's guess (reflection): useful to every agent («todos») or only to this one's work («agente»). */
  hint?: unknown
  /** The agent asked to keep it for itself (memory_remember only_me). */
  onlyMe?: boolean
  /** She asked, in her own words, that the other agents know it. */
  shareAsked?: boolean
  /** Learned in a delegated task or a routine: never a fact about her, the agent's own. */
  inTask?: boolean
  sensitive?: boolean
  category?: unknown
}

export interface ScopeDecision {
  /** Owner: null = hers (Compartido, or Sensible); an agent id = only that agent. */
  agentId: string | null
  sensitive: boolean
  category: SensitiveTopic | null
}

/**
 * Where a new memory belongs. Sensitive → hers, kept back by topic. From the main agent's chat → hers, unless the
 * model says it only helps the main agent's own work. From a specialist's chat → hers when it is who she is or
 * her people (or she asked to share it, or the model says it helps everyone); otherwise that specialist's own.
 */
export function decideScope(input: ScopeInput): ScopeDecision {
  // The model's «no» never overrides the words (docs/profundidad/03 M1): label or words, either one makes it delicate.
  const detected = sensitiveCategory(input.content, input.kind)
  const sensitive = input.sensitive === true || input.kind === 'health' || !!detected
  const category: SensitiveTopic | null = sensitive ? (isCategory(input.category) ? input.category : (detected ?? 'otro')) : null
  const agent = input.agent
  const hers = (): ScopeDecision => ({ agentId: null, sensitive, category })
  const its = (): ScopeDecision => ({ agentId: agent!.id, sensitive, category })
  if (!agent) return hers()
  // Something delicate is always hers, kept back by topic: never an agent's own, where nobody (not even that agent)
  // could ever know it (A4). In a task it is not stored at all: memory_remember refuses it there.
  if (sensitive) return hers()
  if (input.inTask || input.onlyMe) return its()
  const hint = input.hint === 'todos' || input.hint === 'agente' ? input.hint : undefined
  if (agent.role === 'main') return hint === 'agente' ? its() : hers()
  if (input.shareAsked || hint === 'todos') return hers()
  if (hint === 'agente') return its()
  return PEOPLE_AND_PLACES.has(input.kind ?? '') || isIdentity(input.content) ? hers() : its()
}

/** Migration: which of her existing memories are clearly about who she is: her people, places, tastes, routines, work and goals (instructions and the rest stay with the main agent). */
const PROFILE_KINDS = new Set(['person', 'place', 'preference', 'routine', 'work', 'goal'])
export function clearlyProfile(content: string, kind: string): boolean {
  return PROFILE_KINDS.has(kind) || isIdentity(content)
}
