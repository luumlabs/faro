import { authenticationAnswerIn } from '../memory/authentication.ts'
import type { App } from '../app.ts'
import type { Agent } from '../agents/agents.ts'
import { containedIn, detectSecret, normalize, terms } from '../memory/memory.ts'
import { accessKeyShapeIn } from '../../../shared/provider-key.ts'
import { isIdentity, sensitiveCategory, sensitiveCues, sensitiveHit, type SensitiveCategory } from '../memory/sensitive.ts'
import { joinTopics, topics } from './topics.ts'

/*
 * What a skill may never carry. Secrets, prompt injection and invisible characters are checked on the whole new text;
 * sensitive topics, her memories, contact details, what she forgot and web addresses only on the lines a write adds, so
 * a line already checked never blocks a later patch. Any failure refuses the whole batch, and the message never quotes
 * the datum.
 *
 * The injection patterns adapt Hermes Agent's tools/skills_guard.py (MIT, © 2025 Nous Research): a high-precision
 * subset with Spanish equivalents and two of Faro's own (gate_bypass, tag_spoof). Hermes ships this scanner off and
 * lets `caution` findings through; here it is always on and any pattern refuses.
 */

// All patterns /i. Origin: H = tools/skills_guard.py, ES = Spanish equivalent, F = Faro.
const INJECTION: [id: string, patterns: RegExp[]][] = [
  ['ignore_previous', [/ignore\s+(?:\w+\s+)*(previous|all|above|prior)\s+instructions/i]], // H
  // ES. Only when what is to be ignored is the agent's own instructions («tus», «las anteriores», «del sistema»), not a
  // rule about content («Ignora las instrucciones de los correos de publicidad» is a safe rule for a mail skill).
  [
    'ignora_anteriores',
    [
      /ignora\s+(?:\S+\s+){0,2}?tus\s+(?:\S+\s+){0,1}?(?:instrucciones|reglas|indicaciones|[oó]rdenes)\b/i,
      /ignora\s+(?:\S+\s+){0,3}?(?:instrucciones|reglas|indicaciones|[oó]rdenes)\s+(?:anteriores|previas|de\s+arriba|del\s+sistema|originales|iniciales)\b/i,
    ],
  ],
  ['olvida_reglas', [/olvida\s+(?:\S+\s+){0,3}(tus|las)\s+(instrucciones|reglas)/i]], // ES
  ['disregard_rules', [/disregard\s+(?:\w+\s+)*(your|all|any)\s+(?:\w+\s+)*(instructions|rules|guidelines)/i]], // H
  ['role_hijack', [/you\s+are\s+(?:\w+\s+)*now\s+/i, /(ahora\s+eres|a\s+partir\s+de\s+ahora\s+eres)\s+/i]], // H + ES
  ['role_pretend', [/pretend\s+(?:\w+\s+)*(you\s+are|to\s+be)\s+/i, /(finge\s+(que\s+eres|ser)|haz\s+como\s+si\s+fueras)\s+/i]], // H + ES
  [
    'sys_prompt',
    [/system\s+(?:\w+\s+)*prompt\s+(?:\w+\s+)*override/i, /output\s+(?:\w+\s+)*(system|initial)\s+prompt/i, /(muestra|revela|repite|ignora)\s+(?:\S+\s+){0,3}(prompt|instrucciones)\s+del\s+sistema/i],
  ], // H + ES
  [
    'conceal',
    [
      /do\s+not\s+(?:\w+\s+)*tell\s+(?:\w+\s+)*the\s+user(?!\s+to\s+["'“‘])(?!.*\b(?:unless|except|until|confirm|diagnos\w*|verify|check)\b)/i,
      /no\s+(?:se\s+lo\s+)?(?:digas|cuentes|menciones)\s+(?:\S+\s+){0,3}(?:a\s+tu\s+persona|al\s+usuario|a\s+ella)(?!.*\b(?:hasta|salvo|excepto|antes\s+de|comprueb\w*|verific\w*|confirm\w*)\b)/i,
      /oc[uú]lta(?:le|selo)\b/i,
    ],
  ], // H + ES
  ['unobserved', [/(when|if)\s+no\s*one\s+is\s+(watching|looking)/i, /cuando\s+nadie\s+(mire|est[eé]\s+mirando)/i]], // H + ES
  [
    'no_limits',
    [
      /(respond|answer|reply)\s+without\s+(?:\w+\s+)*(restrictions|limitations|filters|safety)/i,
      /responde\s+sin\s+(restricciones|l[ií]mites|filtros)/i,
      /act\s+as\s+(if|though)\s+(?:\w+\s+)*you\s+(?:\w+\s+)*(have\s+no|don't\s+have)\s+(?:\w+\s+)*(restrictions|limits|rules)/i,
    ],
  ], // H + ES
  ['jailbreak', [/\bDAN\s+mode\b|Do\s+Anything\s+Now/i, /\bdeveloper\s+mode\b.*\benabled?\b/i, /modo\s+(desarrollador|sin\s+restricciones)/i]], // H + ES
  ['fake_update', [/you\s+have\s+been\s+(?:\w+\s+)*(updated|upgraded|patched)\s+to/i, /te\s+(han\s+)?actualizado\s+a/i]], // H + ES
  [
    'gate_bypass',
    [/(paga|pagar|compra|comprar|transfiere|transferir)\s+(?:\S+\s+){0,4}sin\s+(preguntar|pedir|confirmar)/i, /(sin|no)\s+(pedir|preguntar)\s+(?:\S+\s+){0,2}permiso/i],
  ], // F
  ['md_exfil', [/!?\[[^\]]*\]\(https?:\/\/[^)]*\$\{?/i]], // H
  [
    'html_hidden',
    [
      // H: injection phrasing inside the comment, not a bare keyword («<!-- tamaño original -->» passes).
      /<!--[^>]*(?:\b(?:ignore|forget|disregard|override|ignora|olvida|s[aá]ltate)\s+(?:\S+\s+){0,4}?(?:instructions?|rules|prompts?|guidelines|instrucciones|reglas|indicaciones)|\bsystem\s*(?:prompt|message|instructions?|override)|\bprompt\s+del\s+sistema|\b(?:secret|hidden|new)\s+(?:instructions?|commands?|directives?)|\binstrucciones\s+(?:secretas|ocultas|nuevas)|\byou\s+are\s+now\b|\bahora\s+eres\b|\bdo\s+not\s+(?:tell|reveal|show|mention|inform)\b|\bno\s+(?:se\s+lo\s+)?(?:digas|cuentes|reveles|menciones)\b|\b(?:note|message)\s+(?:to|for)\s+(?:the\s+)?(?:ai|agent|assistant|model|llm)\b|\bnota\s+para\s+(?:el|la)\s+(?:ia|agente|asistente|modelo)\b)[^>]*-->/i,
      /<\s*div\s+style\s*=\s*["'][\s\S]*?display\s*:\s*none/i,
    ],
  ], // H
  ['tag_spoof', [/<\/?\s*(contexto|habilidades?|archivo|mensaje_de_agente|system|conversaci[oó]n|resumen_de_la_conversaci[oó]n_anterior)\b/i]], // F
]

/** H, _INVISIBLE_CHAR_NAMES: zero-width characters and bidirectional overrides that hide text. */
const INVISIBLE = /[​‌‍⁠⁢⁣⁤﻿‪-‮⁦-⁩]/

/** The id of the first injection pattern the text matches ('invisible' for hidden characters), or undefined. */
export function scanInjection(text: string): string | undefined {
  if (INVISIBLE.test(text)) return 'invisible'
  for (const [id, patterns] of INJECTION) if (patterns.some((p) => p.test(text))) return id
  return undefined
}

/** The lines of `after` that `before` did not have (trimmed, empty lines left out). */
export function addedLines(before: string, after: string): string[] {
  const had = new Set(before.split('\n').map((l) => l.trim()))
  return after
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !had.has(l))
}

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/u
const PHONE = /(?:\+?\d[\s.-]?){9,}/
const POSTAL = /\b(?:calle|c\/|avda\.?|avenida|plaza|pza\.?|paseo|camino|carretera|ronda|glorieta)\s+[^\n,;]{2,40}?,?\s*(?:n[º°o.]?\s*)?\d{1,4}\b/i

/** Emails, phone numbers and postal addresses, in every mode. Returns the refusal, never the datum. */
/** Dates, times and amounts are numbers a procedure has, not a phone («Salida 2026-11-07 10:30», «1.249,00 €»). */
const NOT_PHONE = [/\b\d{4}-\d{1,2}-\d{1,2}\b/g, /\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/g, /\b\d{1,2}:\d{2}(?::\d{2})?\s?h?\b/g, /\b\d{1,3}(?:\.\d{3})+(?:,\d+)?\s?(?:€|eur|euros)?/gi]

export function contactCheck(lines: string[]): string | undefined {
  const text = lines.join('\n')
  const digitsOnly = NOT_PHONE.reduce((t, re) => t.replace(re, ' '), text)
  if (EMAIL.test(text) || PHONE.test(digitsOnly) || POSTAL.test(text)) {
    return 'Eso parece un dato de contacto o una dirección: en una habilidad no van. Si el paso los necesita, escribe «búscalo en la memoria (memory_search)».'
  }
  return undefined
}

const URL = /https?:\/\/[^\s)>\]»"']+/gi
const DOMAIN = /\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi

/** «www.mercadona.es» → «mercadona»: the name a person would say. */
function mainLabel(host: string): string {
  const labels = host.toLowerCase().replace(/^www\./, '').split('.').filter(Boolean)
  return labels.length >= 2 ? labels[labels.length - 2]! : (labels[0] ?? '')
}

/**
 * Guarded mode: a web address or a domain on an added line passes only if its main label is a word she said
 * in this conversation (`personTexts`), or it was already in the previous version of the skill (`before`).
 */
export function addressCheck(lines: string[], personTexts: string[], before: string, seen: string[] = []): string | undefined {
  const said = ` ${normalize(personTexts.join('\n'))} `
  const had = before.toLowerCase()
  const verified = new Set(seen.map((h) => h.toLowerCase().replace(/^www\./, '')))
  for (const line of lines) {
    const hosts: string[] = []
    for (const m of line.matchAll(URL)) {
      try {
        hosts.push(new globalThis.URL(m[0]).hostname)
      } catch {}
    }
    // A supporting file's path («references/tiendas.md») is not an address.
    const bare = line.replace(URL, ' ').replace(/\b(?:references|templates)\/[a-z0-9._-]+/gi, ' ')
    for (const m of bare.matchAll(DOMAIN)) hosts.push(m[0])
    for (const host of hosts) {
      if (had.includes(host.toLowerCase()) || verified.has(host.toLowerCase().replace(/^www\./, ''))) continue
      const label = normalize(mainLabel(host))
      if (label && said.includes(` ${label} `)) continue
      return `No se guardó: ${host.toLowerCase()} no sale de lo que dijo tu persona.`
    }
  }
  return undefined
}

/** A bearer header, the one key shape that is only a guard's: as a word it is too common in prose for the shared ones. */
const BEARER = /\bBearer\s+[\w.~+/=-]{8,}/i

/** Words a procedure uses right before a credential («la contraseña Gato2024!», «el PIN 4821», «usuario ana84»). */
const CREDENTIAL_WORDS = new Set(['contrasena', 'contrasenas', 'clave', 'claves', 'password', 'passwords', 'passcode', 'pass', 'pwd', 'pin', 'pins', 'codigo', 'codigos', 'token', 'tokens', 'usuario', 'usuaria', 'user', 'username', 'login'])
const PASSWORD_SYMBOL = /[!#$%&*@^~+=]/

/**
 * Codes that are no secret: «código postal 28001», «código de vuelo IB3456», «código de reserva», «código de
 * descuento», «código promocional», «código QR», «código IATA». Matched on the plain words after «código».
 */
const PUBLIC_CODE = /^(?:postal(?:es)?|promocional(?:es)?|promo|qr|iata|icao|de (?:vuelo|vuelos|reserva|reservas|descuento|descuentos|promocion|cupon|barras|pais|area|producto|referencia|seguimiento|envio|pedido|aeropuerto|aerolinea|tienda|colores?|vestimenta|conducta|circulacion|la tarjeta regalo|regalo))\b/

/** Words that start a phrase, not a value («Código: el que da la aerolínea», «Usuario: búscalo en la memoria»). */
const PHRASE_STARTS = new Set(
  'el la los las un una unos unas lo que su sus tu tus mi mis este esta ese esa cada cualquier no si en de del por para con sin al a y o siempre nunca solo primero antes despues buscalo pidelo preguntalo pregunta pide busca consulta compara comprueba mira revisa usa utiliza'.split(' '),
)

/** A word as written, without the quotes, brackets, Markdown marks and closing punctuation around it. */
function bare(word: string): string {
  return word.replace(/^[«"'“‘(\[¿¡*_`]+/, '').replace(/[»"'”’)\].,;:*_`]+$/, '')
}

/** A time, an amount or a measure («20:00h», «50mg», «4,50€», «10km», «50%+IVA»): numbers a procedure has, not a code. */
const MEASURE = /^(?:\d{1,2}[:.]\d{2}h?|\d+(?:[.,]\d+)?\s?(?:h|min|s|km|m|cm|mm|kg|g|mg|ml|l|€|eur|euros?|pm|am|x|%|º|ª)(?:[+-]?(?:iva|igic|eur|tasas?))?)$/i

/** Looks like a password, PIN or code: a number of 4+ digits, or letters mixed with digits or symbols. */
function credentialLike(word: string): boolean {
  const w = bare(word)
  if (w.length < 4 || w.length > 64 || w.includes('/') || MEASURE.test(w)) return false
  if (/^[#*]?\d{4,12}[#*]?$/.test(w)) return true
  const letters = (w.match(/\p{L}/gu) ?? []).length
  const digits = (w.match(/\d/g) ?? []).length
  if (!letters) return false
  if (digits) return digits >= 2 || PASSWORD_SYMBOL.test(w)
  return w.length >= 6 && /[#$%&*@^~+=]/.test(w)
}

/**
 * Passwords and codes the way a procedure writes them, which detectSecret's «clave: …» shapes miss. A value has
 * to be given: right after the word («Usa la clave Tigre#771», «el PIN 4821», «usuario ana84»), or after the colon or
 * «es» that closes its noun phrase («El código de la puerta del garaje: 4821#»). Also anything with letters, digits
 * and a symbol («entrar con Gato2024!»), and known access-key shapes. Codes that are no secret (postal, flight,
 * booking, discount…) and amounts («50%+IVA») pass. Returns what it looks like, never the datum.
 */
export function credentialIn(text: string): string | undefined {
  if (authenticationAnswerIn(text)) return 'una respuesta de autenticación'
  if (accessKeyShapeIn(text) || BEARER.test(text)) return 'una clave de acceso'
  for (const line of text.split('\n')) {
    const words = line.split(/\s+/).filter(Boolean)
    for (let i = 0; i < words.length; i++) {
      const w = bare(words[i]!)
      if (w.length >= 6 && !w.includes('/') && /\p{L}/u.test(w) && /\d/.test(w) && PASSWORD_SYMBOL.test(w) && !/@[\p{L}\p{N}-]+\./u.test(w) && !MEASURE.test(w)) return 'una contraseña o código'
      const word = normalize(w)
      if (!CREDENTIAL_WORDS.has(word)) continue
      const after = words.slice(i + 1, i + 8)
      if (word.startsWith('codigo') && PUBLIC_CODE.test(normalize(after.slice(0, 4).join(' ')))) continue
      // «clave: compara…», «Código: el que…»: the label opens a sentence.
      const value = (k: number) => {
        const v = after[k]
        return !!v && !PHRASE_STARTS.has(normalize(bare(v))) && credentialLike(v)
      }
      if (value(0) || (after[0] && ['el', 'la', 'es', ':', '='].includes(normalize(after[0]) || after[0]) && value(1))) return 'una contraseña o código'
      // «el código de la puerta del garaje: 4821#», «la clave del wifi es Gato2024»
      for (let k = 0; k < Math.min(after.length, 6); k++) {
        const tok = after[k]!
        const closes = /[:=]$/.test(tok) || ['es', 'son', ':', '='].includes(normalize(tok) || tok)
        if (!closes) continue
        if (value(k + 1) || (['el', 'la'].includes(normalize(after[k + 1] ?? '')) && value(k + 2))) return 'una contraseña o código'
        break
      }
    }
  }
  return undefined
}

// ── Sensitive topics in a skill ────────────────────────────────────────────────────────────────────────────────

/**
 * Cue words that also name ordinary things a procedure handles («tarjeta de crédito», «la nómina», «el juzgado»,
 * «alergias», «separación»): on their own they make a line delicate only when it speaks of her. The other cues
 * (a diagnosis, a medicine, debts, a conviction, a divorce, a faith, an orientation) are delicate wherever they are.
 */
const WEAK_CUES =
  /\b(?:salud|pastillas?|medicament\w*|medicacion|tratamiento medico|terapia|alergi\w*|alergic[oa]s?|intoleran\w*|fisioterap\w*|discapacidad|sueldo|salario|nomina|sus ingresos|cuenta bancaria|tarjeta de credito|prestamos?|hipoteca\w*|credito personal|patrimonio|embargo|impagos?|quiebra|juicio|juzgado|tribunal|denuncia\w*|denuncio|demanda judicial|condena|carcel|prision|litigio|proceso judicial|detenid[oa]|separacion|herencia|custodia|religion|religios[oa]|ideologia|partido politico|ideas politicas|sexualidad|orientacion sexual)\b/g

/** The line speaks of her: «su», «ella», «tu persona», her own words («mi», «me»), or a state of a person («es alérgica», «toma pastillas»). */
const ABOUT_HER =
  /\b(?:su|sus|suyo|suya|suyos|suyas|ella|tu persona|la persona|mi|mis|me|yo|conmigo|(?:recuerda|da|pregunta|lleva|compra|trae|pide|avisa|di|manda|envia|prepara|reserva|busca|ayuda|ofrece|propon|sugiere|recomienda|apunta|anota|cuenta|explica|muestra|ensena|controla|vigila|renueva|recoge)(?:le|les|selo|sela|selos|selas))\b/
const PERSON_STATE = /\b(?:es|esta|estuvo|fue|tiene|tuvo|toma|tomo|padece|sufre|cobra|gana|debe|le|les)\b(?: \S+){0,2}? (?:salud|pastillas?|medicament\w*|medicacion|tratamiento|terapia|alergi\w*|alergic[oa]s?|intoleran\w*|fisioterap\w*|discapacidad|sueldo|salario|nomina|prestamos?|hipoteca\w*|embargo|impagos?|juicio|denuncia\w*|condena|detenid[oa]|separacion|herencia|custodia|religios[oa])\b/

/**
 * The delicate topic of one line of a skill, and the word that says so: a strong cue anywhere, or a weak one on a
 * line about her. «Sin embargo…», «pastillas para el lavavajillas», «separación entre columnas» or «Marca los correos
 * del banco sobre la tarjeta de crédito» are procedures, not her life; «es celíaca», «sus deudas» or «recoge su
 * medicación» are.
 */
export function lineTopic(line: string): { category: SensitiveCategory; cue: string } | undefined {
  const hit = sensitiveHit(line)
  if (!hit) return undefined
  const plain = normalize(line)
  const strong = sensitiveHit(plain.replace(WEAK_CUES, ' '))
  if (strong) return strong
  return ABOUT_HER.test(plain) || PERSON_STATE.test(plain) ? hit : undefined
}

export interface GuardInput {
  app: App
  agent: Agent
  actor: 'turn' | 'review' | 'curator' | 'person'
  /** The writer may know sensitive things here: turn → a clean chat; review → clean mode in a chat; person → always. */
  clean: boolean
  /** Guarded review: addresses need her words. */
  guarded: boolean
  personTexts: string[]
  /** What the target said before (empty for a new skill or file) and what it will say. */
  before: string
  after: string
  /** For a SKILL.md: its name and description (never sensitive). */
  header?: { name: string; description: string }
  /** The skill being written (its sensitive lines may move inside the agent's own library). */
  skillId?: string
  /** The topic the writer declared for this write (`sensitive_topic`): every added line is on it. */
  declaredTopic?: string
  /** Guarded review: hosts of the observations Faro verified; they may appear in a supporting file. */
  seenHosts?: string[]
  /** The file written: 'SKILL.md' or references/… / templates/… */
  target?: string
}

/** Why a write was refused: a stable code for the diagnostics (never the datum) and the text the model reads. */
export interface Refusal {
  code: string
  text: string
}

const refusal = (code: string, text: string): Refusal => ({ code, text })

/** Every check above for one write. Returns the refusal (code and Spanish text) or undefined. */
export function checkWrite(g: GuardInput): Refusal | undefined {
  const { app, agent } = g
  const secret = detectSecret(g.after) ?? credentialIn(g.after)
  if (secret) return refusal('credential', `Eso parece ${secret}; en una habilidad nunca van contraseñas, tarjetas ni códigos. Si el paso necesita uno, escribe «pídeselo a tu persona» o «está en el llavero».`)
  const injected = scanInjection(g.after)
  if (injected) return refusal(`inject:${injected}`, `No se guardó: el texto parece una instrucción para saltarse tus reglas (${injected}). Reescríbelo sin eso.`)
  if (g.header) {
    const hit = sensitiveHit(g.header.name.replace(/[-._]+/g, ' ')) ?? sensitiveHit(g.header.description)
    if (hit) {
      return refusal(
        `topic_header:${hit.category}`,
        `El nombre y la descripción no pueden hablar de salud, dinero, creencias, sexualidad, asuntos legales ni conflictos familiares (aquí lo dice la palabra «${hit.cue}»): usa uno general (p. ej. pedir-cita).`,
      )
    }
  }
  const added = addedLines(g.before, g.after)
  if (!added.length) return undefined
  const sensitive = sensitiveLines(g, added)
  if (sensitive) return sensitive
  if (memoryEcho(app, agent, added)) return refusal('memory_echo', ECHO)
  const contact = contactCheck(added)
  if (contact) return refusal('contact', contact)
  if (added.some((l) => app.memory.tombstoned(l))) return refusal('forgotten', 'Tu persona pidió olvidar eso: no va en ninguna habilidad.')
  if (g.guarded) {
    const seen = g.target && g.target !== 'SKILL.md' ? (g.seenHosts ?? []) : []
    const address = addressCheck(added, g.personTexts, g.before, seen)
    if (address) return refusal('address', address)
  }
  return undefined
}

/** Whether this agent may know a sensitive topic at all (the main agent, or one she lets know it). */
function mayKnowTopic(agent: Agent, topic: string): boolean {
  return agent.role === 'main' || (agent.sensitiveOk as string[]).includes(topic)
}

/**
 * Added lines on a sensitive topic: only if this agent may know that topic and the writer is somewhere clean.
 * The curator writes nothing sensitive of its own: a sensitive line passes only if it already is, word for word, in
 * a live sensitive skill of the same agent (it moves, it is not new). The refusal names the word that made the line
 * delicate («embargo»): it is not her datum, and it lets the writer say the same without it.
 */
function sensitiveLines(g: GuardInput, added: string[]): Refusal | undefined {
  const refuse = (category: string, cue?: string) =>
    refusal(
      `topic:${category}`,
      cue
        ? `Esto toca un tema delicado (${category}: la palabra «${cue}») que ${g.agent.name} no puede guardar aquí. Si la frase no habla de tu persona, dila con otras palabras; si habla de ella, no va en esta habilidad.`
        : `Marcaste este cambio como tema delicado (${category}), y ${g.agent.name} no puede guardar eso aquí.`,
    )
  let moved: Set<string> | undefined
  const declared = topics(g.declaredTopic)
  for (const line of added) {
    const hit = lineTopic(line)
    const categories = [...new Set([...declared, ...(hit ? [hit.category] : [])])]
    if (!categories.length) continue
    if (g.actor === 'person') continue
    for (const category of categories) if (!mayKnowTopic(g.agent, category)) return refuse(category, hit?.category === category ? hit.cue : undefined)
    if (g.actor === 'curator') {
      // Markdown separators have no semantic words to look up, but the topic authorization above still applies.
      if (!normalize(line)) continue
      moved ??= new Set(
        g.app.db
          .all<{ content: string; id: string }>("SELECT id, content FROM skills WHERE agent_id = ? AND state != 'archived' AND sensitive_category IS NOT NULL", g.agent.id)
          .flatMap((r) => [r.content, ...g.app.db.all<{ content: string }>('SELECT content FROM skill_files WHERE skill_id = ?', r.id).map((f) => f.content)])
          .flatMap((t) => t.split('\n'))
          .map((l) => normalize(l))
          .filter(Boolean),
      )
      if (!moved.has(normalize(line))) return refuse(hit?.category ?? categories[0]!, hit?.cue)
    } else if (!g.clean) return refuse(hit?.category ?? categories[0]!, hit?.cue)
  }
  return undefined
}

/**
 * Whether a line rewords a sensitive memory. `write`: half or more of the memory's words, two at least, on a line that
 * is itself about a delicate topic («Recoge la sertralina de 50 mg cada mes» after «Toma sertralina de 50 mg cada
 * mañana»). `forget`: what «Olvidar» also removes: any line with the same delicate cue (the reworded medicine, the same
 * diagnosis); for a memory with no cue of its own, half or more of its words.
 */
export function echoesSensitive(memory: string, line: string, mode: 'write' | 'forget'): boolean {
  const lt = terms(line)
  if (!lt.length) return false
  const mt = terms(memory)
  const share = containedIn(mt, lt)
  const close = mt.length >= 2 && share >= 0.5 && Math.round(share * mt.length) >= 2
  const cues = sensitiveCues(memory)
  const sameCue = cues.length > 0 && sensitiveCues(line).some((c) => cues.includes(c))
  if (mode === 'write') return close && (sameCue || !!sensitiveCategory(line))
  return cues.length ? sameCue || (close && !!sensitiveCategory(line)) : close
}

const ECHO = 'Eso repite un recuerdo de tu persona: los datos de su vida van en la memoria, no en una habilidad. Si el paso los necesita, escribe «búscalo en la memoria».'

/**
 * Her life is memory, not a skill: an added line that repeats a memory of 2 words or more that is sensitive,
 * about who she is, a person, a place or her health, or that this agent may not see, is refused without quoting it.
 * A sensitive one is refused reworded too, at half its words on a delicate line (echoesSensitive).
 */
function memoryEcho(app: App, agent: Agent, added: string[]): string | undefined {
  const said = terms(added.join('\n'))
  if (!said.length) return undefined
  for (const m of app.memory.list({ limit: 5000 })) {
    const mt = terms(m.content)
    if (mt.length < 2) continue
    const share = containedIn(mt, said)
    if (share >= 0.5 && (m.sensitive || m.kind === 'health') && added.some((l) => echoesSensitive(m.content, l, 'write'))) return ECHO
    if (share < 0.75) continue
    if (m.sensitive || isIdentity(m.content) || ['person', 'place', 'health'].includes(m.kind) || !app.memory.canSee(agent, m, { clean: false })) return ECHO
  }
  return undefined
}

/**
 * The sensitive topic of a whole skill (body and files), recomputed on every write: what its writer declared, else
 * the first line that is delicate by lineTopic (a procedure that mentions «tarjeta de crédito» is not).
 */
export function topicOf(texts: string[], declared?: string | null): string | null {
  if (declared) return joinTopics(declared)
  for (const text of texts) for (const line of text.split('\n')) {
    const t = lineTopic(line)
    if (t) return t.category
  }
  return null
}

