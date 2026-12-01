import type { Db } from '../db.ts'
import { bus } from '../bus.ts'
import { id, now, parseJson, sha256, UserError, log } from '../util.ts'
import { cosine, fromBlob, toBlob, type Embedder } from './embeddings.ts'
import { embedPause } from '../providers/embed-pause.ts'
import { asksToForget, CATEGORY_LABEL, identityKey, isCategory, relationsIn, sensitiveCategory, sensitiveCues, sensitiveTopics, type SensitiveTopic } from './sensitive.ts'
import { dropMetaReasoning, emptyReport, forgetEpisodeRows, forgetSummary, forgotNote, forgetTopic, mergeReports, sayer, scrubMemory, scrubTaskProgress, topicSayer, type ForgetReport, type ScrubHooks, type Topic } from './forget.ts'
import { isMemoryCategory, type MemoryCategory } from '../../../shared/memory-categories.ts'
import { KEY_SHAPE, accessKeyShapeIn, accessTokenIn, providerKeyIn } from '../../../shared/provider-key.ts'
import { entityKind, memoryClaimKey, organizedProfile } from './organization.ts'
import { memoryText, toSecondPerson } from './view.ts'
import { authenticationAnswerIn, withoutAuthenticationAnswers } from './authentication.ts'
import { bankAccess, bankCarried, bankLevel, sourceConversation } from '../services/bank-context.ts'

export const MEMORY_KINDS = ['fact', 'preference', 'person', 'place', 'goal', 'routine', 'instruction', 'event', 'health', 'work'] as const
export type MemoryKind = (typeof MEMORY_KINDS)[number]
export type Origin = 'stated' | 'observed' | 'inferred' | 'user_ui'
export type Volatility = 'stable' | 'slow' | 'volatile'

export interface Memory {
  id: string
  agentId: string | null
  kind: MemoryKind
  content: string
  importance: number
  pinned: boolean
  source: string | null
  useCount: number
  lastUsedAt: string | null
  createdAt: string
  updatedAt: string
  /** How Faro knows it: said by the person (stated), seen (observed), guessed (inferred) or written in the app. */
  origin: Origin
  confidence: number
  evidenceCount: number
  usefulCount: number
  validFrom: string | null
  validTo: string | null
  volatility: Volatility
  lastConfirmedAt: string | null
  supersededBy: string | null
  sensitive: boolean
  subjectId: string | null
  /** Literal supporting words, human or observed as indicated by origin; never an invented quotation. */
  evidence: string | null
  /** Conversation it was learned in, if any. */
  conversationId: string | null
  /**
   * For an agent's own memory, the second key of sharing: `shared` (other agents may read it through the broker
   * if a grant also says so), `private` (never leaves its owner) or null (unlabelled). Meaningless for the person's.
   */
  visibility: Visibility
  /** With `shared`: only these agents (ids); empty = any agent with a grant. */
  shareWith: string[]
  /**
   * Who knows one of hers (agentId null): null = all her agents (Compartido; Sensible when sensitive), or exactly
   * these agents (she chose «Solo Faro», «Faro y Compras»…). Always null for an agent's own memory.
   */
  audience: string[] | null
  /** The agent that learned it (null: she wrote it in the app). */
  learnedBy: string | null
  /** With `sensitive`: its topic (health, money…), which decides the agents she lets know it. */
  sensitiveCategory: SensitiveTopic | null
  /**
   * Her bank data it carries (services/bank-context.ts): what the conversation it was learned or last rewritten in
   * carried; 0 nothing, 1 balances, 2 movements. Only an agent she gave that much in Finanzas knows it (mayKnowBank),
   * besides its learner.
   */
  bank: number
  /**
   * Set by recall on a delicate memory that is always kept in view in a clean chat (recall's essentials, M5): the
   * context says «ten presente», not «relacionado».
   */
  essential?: boolean
}

export type Visibility = 'private' | 'shared' | null

/** What decides whether an agent knows a memory: its role, what it sees of hers, the sensitive topics it may know. */
export interface Reader {
  id: string
  role?: string
  memoryAccess?: string | null
  sensitiveOk?: readonly string[]
}

export interface Episode {
  id: string
  conversationId: string
  agentId: string
  title: string
  summary: string
  openLoops: string[]
  fromSeq: number
  toSeq: number
  startedAt: string
  endedAt: string
  createdAt: string
  /** Like a memory: an episode that touches a delicate topic reaches only the agents that may know that topic. */
  sensitive: boolean
  sensitiveCategory: SensitiveTopic | null
  /** The memories learned from its stretch: forgetting one rewrites the episode. */
  memoryIds: string[]
}

export interface Entity {
  id: string
  kind: string
  name: string
  aliases: string[]
  relation: string | null
  card: string
  createdAt: string
  updatedAt: string
}

export interface RememberInput {
  content: string
  kind?: string
  importance?: number
  agentId?: string | null
  source?: string
  pinned?: boolean
  origin?: Origin
  confidence?: number
  evidence?: string | null
  validTo?: string | null
  volatility?: string
  sensitive?: boolean
  subject?: { name?: string; relation?: string; kind?: string; aliases?: string[] } | null
  sourceMessageId?: string | null
  /** Only for an agent's own memory (agentId set): its sharing label. */
  visibility?: Visibility
  shareWith?: string[]
  /** Only for one of hers (no agentId): the agents it is kept for; none = all. */
  audience?: string[] | null
  /** Internal: a tool already validated a fresh human request to change the audience of a known fact. */
  mergeAudience?: boolean
  /** The agent that learned it (defaults to agentId). */
  learnedBy?: string | null
  /** With `sensitive`: its topic. */
  sensitiveCategory?: string | null
  /** Her bank data it carries beyond its conversation's (it replaces a marked one): services/bank-context.ts. */
  bank?: number
  /**
   * When she said it (the message behind it). Something forgotten after she said it is not written back (a reflection
   * already running); said again after forgetting, it is kept: she said it again.
   */
  saidAt?: string | null
}

export interface RecallOptions {
  limit?: number
  /** Memory ids already in the prompt (frozen snapshot, earlier turns in the window). */
  exclude?: Iterable<string>
  /** Text already in the system prompt; a memory it already says is not repeated. */
  snapshotText?: string
  /**
   * This run may know sensitive memories: a chat with the person that read nothing untrusted. Which ones depends on
   * the agent: the main agent all of them, another only the topics she lets it know.
   */
  sensitive?: boolean
  signal?: AbortSignal
  budgetTokens?: number
  /**
   * false: this text stays on the Mac (an incognito chat, an agent on a local model): a remote embedder never sees
   * it (services/side-providers.ts), so it is searched by words, or by meaning with the Mac's own model.
   */
  remote?: boolean
  /**
   * The most of her bank data the turn may take in on its own (services/bank-context.ts): a memory that carries more
   * stays out before the places are filled and is not counted as used; the related ones go to `held`, most related
   * first, so the turn can name how many there are.
   */
  bank?: number
  held?: Memory[]
}

type EvidenceSource = Pick<RememberInput, 'evidence' | 'sourceMessageId' | 'source' | 'saidAt' | 'origin'>
type MemoryPatch = { content?: string; kind?: string; importance?: number; pinned?: boolean; validTo?: string | null; expectedUpdatedAt?: string }

/** The same assertion can be learned by a tool, reflection and a retry; those are one source, not three. */
function evidenceKey(input: EvidenceSource): string | undefined {
  const source = input.source?.replace(/^reflection:/, '') ?? ''
  const identity = input.sourceMessageId ? ['message', input.sourceMessageId]
    // Thinking the same claim again is not a second witness, even in another chat or with a different rationale.
    : input.origin === 'inferred' ? ['inference']
    : input.saidAt ? ['at', source, input.saidAt]
    : input.evidence?.trim() ? ['quote', source, input.evidence.normalize('NFC').trim().replace(/\s+/g, ' ')]
    : undefined
  return identity ? sha256(JSON.stringify(['faro-memory-evidence-v1', ...identity])) : undefined
}

/** How long a memory whose embedding request failed is left alone before it is tried again. */
const EMBED_RETRY_MS = 10 * 60_000
/** A question's vector comes within this, or it is searched by words: a slow embedder never holds a turn back. */
const QUERY_MS = 1200
/**
 * What an embedder that has to start first may take besides, counted from when its start began: the Mac's model loads
 * in a second or two once Metal has its programs ready; slower than this (Metal preparing them the very first time),
 * that question goes by words and the start goes on for the next one.
 */
const STARTING_MS = 3000

const STOPWORDS = new Set(
  (
    'el la los las un una unos unas de del al a en y o u que qué es son ser fue por para con sin sobre mi mis tu tus su sus me te se lo le les ' +
    'como cómo cuando cuándo donde dónde este esta esto estos estas ese esa eso hay muy más mas ya no si sí pero también tambien hola gracias ' +
    'the a an and or of to in on for with is are was be it this that what how when where you your me my i we our they them please thanks hey'
  ).split(/\s+/),
)

/** Messages that carry no question worth a memory lookup ("ok", "listo", "gracias", "responde: listo"). */
const TRIVIAL = new Set(
  (
    'ok okay okey oki vale listo lista listos gracias muchas mil si no dale perfecto perfecta genial bien muy va claro entendido entendida hecho ' +
    'sigue seguir continua continuar adelante responde responder contesta hola buenas buenos dias tardes noches chao adios bye thanks thank you ' +
    'yes yep nope cool great nice good sure de acuerdo jaja jajaja exacto eso correcto bueno ya super estupendo vamos porfa por favor solo palabra'
  ).split(/\s+/),
)

const ORIGIN_LABEL: Record<Origin, string> = { stated: 'te lo dijo', observed: 'lo vio', inferred: 'lo dedujo', user_ui: 'lo escribió en Faro' }

function toMemory(r: any): Memory {
  const source: string | null = r.source
  return {
    id: r.id,
    agentId: r.agent_id,
    kind: r.kind,
    content: r.content,
    importance: r.importance,
    pinned: !!r.pinned,
    source,
    useCount: r.use_count,
    lastUsedAt: r.last_used_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    origin: r.origin ?? 'inferred',
    confidence: r.confidence ?? 0.5,
    evidenceCount: r.evidence_count ?? 1,
    usefulCount: r.useful_count ?? 0,
    validFrom: r.valid_from ?? null,
    validTo: r.valid_to ?? null,
    volatility: r.volatility ?? 'stable',
    lastConfirmedAt: r.last_confirmed_at ?? null,
    supersededBy: r.superseded_by ?? null,
    sensitive: r.sensitivity === 'sensitive',
    subjectId: r.subject_id ?? null,
    evidence: r.evidence ?? null,
    conversationId: source?.match(/cnv_[a-z0-9]+/)?.[0] ?? null,
    visibility: r.visibility === 'private' || r.visibility === 'shared' ? r.visibility : null,
    shareWith: parseJson(r.share_with, []),
    audience: r.agent_id ? null : audienceOf(r.audience),
    learnedBy: r.learned_by ?? r.agent_id ?? null,
    bank: Number(r.bank ?? 0) || 0,
    sensitiveCategory: r.sensitivity === 'sensitive' ? (isCategory(r.sensitive_category) ? r.sensitive_category : r.kind === 'health' ? 'salud' : 'otro') : null,
  }
}

function audienceOf(raw: unknown): string[] | null {
  const list = parseJson<unknown>(typeof raw === 'string' ? raw : null, null)
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : null
}

function toEpisode(r: any, forModel = true): Episode {
  const secret = forModel ? detectStoredSecret : storedAccessSecret
  return {
    id: r.id,
    conversationId: r.conversation_id,
    agentId: r.agent_id,
    title: secret(r.title ?? '') ? 'Conversación' : r.title,
    summary: (forModel ? withoutAuthenticationAnswers(String(r.summary ?? '')) : String(r.summary ?? '')).split('\n').filter((line) => !secret(line)).join('\n'),
    openLoops: parseJson<unknown[]>(r.open_loops, []).filter((line): line is string => typeof line === 'string' && !secret(line) && !sensitiveCategory(line)),
    fromSeq: r.from_seq,
    toSeq: r.to_seq,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    createdAt: r.created_at,
    sensitive: r.sensitivity === 'sensitive',
    sensitiveCategory: r.sensitivity === 'sensitive' ? (isCategory(r.sensitive_category) ? r.sensitive_category : 'otro') : null,
    memoryIds: parseJson<string[]>(r.memory_ids, []),
  }
}

function toEntity(r: any): Entity {
  return { id: r.id, kind: r.kind, name: r.name, aliases: parseJson(r.aliases, []), relation: r.relation, card: r.card, createdAt: r.created_at, updatedAt: r.updated_at }
}

const TERM_STOPWORDS = new Set('el la los las un una unos unas de del al a y o u e en con por para que se su sus mi mis tu tus le les lo es son fue ser esta este esto estos estas ese esa eso muy mas más ya no si sí como pero cuando donde quien tiene tenía hay sobre entre también le gusta llama llamada'.split(' '))

/** Key words of a memory, each hashed: enough to recognise a rewording, without keeping what was said. */
export function hashedTerms(text: string): string[] {
  const words = normalize(text)
    .split(/[^a-z0-9ñ]+/)
    .filter((w) => w.length >= 3 && !TERM_STOPWORDS.has(w))
  return [...new Set(words)].map((w) => sha256(`faro-term:${w}`).slice(0, 16))
}

/**
 * The delicate cues of a memory with the people it is about, each hashed («alergi|» is hers, «alergi|hermana» her
 * sister's): enough to recognise the same delicate thing reworded, without keeping the word.
 */
export function hashedCues(text: string): string[] {
  const people = relationsIn(text).sort().join(',')
  return sensitiveCues(text).map((c) => sha256(`faro-cue:${c}|${people}`).slice(0, 16))
}

export function normalize(text: string) {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Distinctive words of a text: normalized, no stopwords, at least 3 characters. */
export function terms(text: string): string[] {
  return termsOfNormalized(normalize(text))
}

/** `terms` of a text that is already normalized (one that needs both does not normalize it twice). */
export function termsOfNormalized(normalized: string): string[] {
  return [...new Set(normalized.split(' ').filter((w) => w.length >= 3 && !STOPWORDS.has(w)))]
}

const termMatch = (q: string, m: string) => m.startsWith(q) || (m.length >= 4 && q.startsWith(m))

/**
 * How much of what the query asks about this memory covers. Matching is by prefix, like FTS5, and the
 * denominator is capped so a long message can still fully match a short memory ("Ana" in a paragraph).
 * With `known` (how many query words occur in any memory at all), words no memory could ever match
 * ("una línea, sin herramientas") stop diluting the ones that can.
 */
export function lexicalCoverage(query: string[], memory: string[], known?: number): number {
  if (!query.length || !memory.length) return 0
  const matched = query.filter((q) => memory.some((m) => termMatch(q, m))).length
  const asked = known === undefined ? query.length : Math.max(known, Math.ceil(query.length / 3))
  return Math.min(1, matched / Math.max(1, Math.min(asked, memory.length, 3)))
}

/** Share of a memory's words already present in a text: 1 means the text already says it. */
export function containedIn(memory: string[], text: string[]): number {
  if (!memory.length) return 0
  const set = new Set(text)
  return memory.filter((m) => set.has(m) || text.some((t) => termMatch(m, t))).length / memory.length
}

/** Is the quote the person's literal words? Quotes elided with "…" must match piece by piece. */
export function quotedFrom(evidence: unknown, texts: string[]): boolean {
  if (typeof evidence !== 'string') return false
  const pieces = evidence.split(/…|\.\.\./).map(normalize).filter((p) => p.length >= 4)
  if (!pieces.length || pieces.join(' ').length < 6) return false
  const haystack = texts.map(normalize)
  return pieces.every((p) => haystack.some((h) => h.includes(p)))
}

function jaccard(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0
  const sb = new Set(b)
  const inter = a.filter((x) => sb.has(x)).length
  return inter / (a.length + b.length - inter)
}

export function isTrivial(text: string): boolean {
  const words = normalize(text).split(' ').filter(Boolean)
  if (!words.length) return true
  if (words.length > 6) return false
  return words.every((w) => TRIVIAL.has(w) || /^\d+$/.test(w))
}

/** Turns free text into an FTS5 OR-query of prefix terms, ignoring stopwords. */
export function ftsQuery(text: string): string | undefined {
  const t = terms(text).slice(0, 16)
  if (!t.length) return undefined
  return t.map((x) => `"${x}"*`).join(' OR ')
}

// ── Secrets: one detector for every memory write ─────────────────────────────────────────────────────────

function luhn(digits: string): boolean {
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i])
    if (i % 2 === 1) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
  }
  return sum % 10 === 0
}

function ibanValid(iban: string): boolean {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false
  const moved = iban.slice(4) + iban.slice(0, 4)
  let rest = 0
  for (const ch of moved) {
    const v = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch
    for (const d of v) rest = (rest * 10 + Number(d)) % 97
  }
  return rest === 1
}

/**
 * Words that start a phrase, not a secret: after «Código:» or «La clave es» they mean a sentence follows («Código:
 * el que da la aerolínea», «**Clave:** compara el precio final»), not a value. So do the words of degree and
 * comparison («¿Qué contraseña es más débil, la de Netflix o la del banco?», «la clave es muy corta»). An article
 * followed by something with a digit or a symbol is still a value («el PIN es el 4821»).
 */
const PHRASE_STARTS = new Set(
  'el la los las un una unos unas lo que su sus tu tus mi mis este esta estos estas ese esa cada cualquier ningun ninguna no si en de del por para con sin al a y o ya siempre nunca solo primero antes despues buscalo pidelo preguntalo pregunta pregunte preguntale pide busca consulta compara comprueba mira revisa usa utiliza ver lo el que te le se mas menos muy tan tanto bastante demasiado poco mucho mejor peor mayor menor'.split(' '),
)
const ARTICLES = new Set(['el', 'la', 'los', 'las', 'un', 'una'])
const plainWord = (w: string) => w.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]/gu, '')

/** «contraseña: Gato2024», «el PIN es 4821», «clave = xyz»: a secret named and given, not a label for a sentence. */
function labelledSecret(text: string): boolean {
  for (const m of text.matchAll(/\b(?:contrase[ñn]as?|password|passcode|clave|pin|c[oó]digo)\b[*_`]*\s*(?:es\b|:|=)[*_`]*\s*([^\n]{0,80})/giu)) {
    const words = m[1]!.replace(/^[*_`«"'“\s]+/, '').split(/\s+/).filter(Boolean)
    const first = words[0]
    if (!first) continue
    const plain = plainWord(first)
    if (!PHRASE_STARTS.has(plain)) return true
    if (ARTICLES.has(plain) && words[1] && /[\d!#$%&*@^~+=]/.test(words[1])) return true
  }
  return false
}

/**
 * What kind of secret a text carries, if any: cards (Luhn), IBAN, SSN, API keys, passwords and PINs. The API keys it
 * knows are the ones of the shapes below, which is also what typing into an app or a page, and what passing
 * something to another agent, check: widening them there would change what the agent may do, so they stay as they
 * were. What is kept (memory, notes, reflection, continuity) asks detectStoredSecret.
 */
export function detectSecret(text: string): string | undefined {
  for (const m of text.matchAll(/(?:\d[ -]?){13,19}/g)) {
    const digits = m[0].replace(/\D/g, '')
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return 'un número de tarjeta'
  }
  for (const m of text.toUpperCase().matchAll(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b/g)) if (ibanValid(m[0].replace(/ /g, ''))) return 'un IBAN'
  if (/\b\d{3}-\d{2}-\d{4}\b/.test(text)) return 'un número de seguro social'
  // A token standing as a word of its own: never the «sk-» of «risk-assessment» or «task-oriented» (D7).
  if (accessTokenIn(text) || providerKeyIn(text, KEY_SHAPE)) return 'una clave de acceso'
  if (labelledSecret(text)) return 'una contraseña o código'
  // «La clave del wifi es gato123», «el pin de la tarjeta es 1234»: what follows has a digit (not «la clave del
  // éxito es la constancia», not «su código postal es…», which names no secret).
  if (/(?<![\p{L}\p{N}])(?:contrase[ñn]as?|password|clave|pin|c[oó]digo)\s+(?:de|del|para)\s+(?:[\p{L}\p{N}]{1,40}\s+){0,2}(?:[\p{L}\p{N}]{1,40}\s*)?(?:\bes\b\s*:?|:|=)\s*(?=\S*\d)\S{4,}/iu.test(text)) return 'una contraseña o código'
  return undefined
}

/**
 * detectSecret for what Faro keeps in plain text: it also knows every key a person may paste (Gemini's AIza…, Stripe,
 * GitHub, GitLab, Hugging Face, a JWT, a PEM private key), so none lands in a memory, a note, a reflection or a
 * summary that goes back to the model's context or to a remote embedder.
 */
function storedAccessSecret(text: string): string | undefined {
  return detectSecret(text) ?? (providerKeyIn(text) || accessKeyShapeIn(text) ? 'una clave de acceso' : undefined)
}

export function detectStoredSecret(text: string): string | undefined {
  return storedAccessSecret(text) ?? (authenticationAnswerIn(text) ? 'una respuesta de autenticación' : undefined)
}

/** Model-facing copies only; list/get and the stored rows remain available to the owner. */
export const safeStoredMemory = (m: Pick<Memory, 'content' | 'evidence'>): boolean => !detectStoredSecret(m.content) && !detectStoredSecret(m.evidence ?? '')

function assertNoSecret(text: string) {
  const found = detectStoredSecret(text)
  if (found) throw new UserError(`Eso parece ${found}; los secretos no se guardan en la memoria.`)
}

// ── Profile: Markdown sections; the ones the person wrote are never rewritten by a model ─────────────────

const DEFAULT_PROFILE = `_Aquí irá lo que Faro aprenda de ti: quién eres, tus personas, cómo te gusta que te ayuden, tus metas y rutinas. También puedes escribirlo tú._`

export interface ProfileSection {
  title: string
  body: string
}

export function profileSections(content: string): ProfileSection[] {
  const out: ProfileSection[] = []
  let current: ProfileSection = { title: '', body: '' }
  for (const line of content.split('\n')) {
    const h = line.match(/^#{1,3}\s+(.+?)\s*$/)
    if (h && /^##\s/.test(line)) {
      if (current.title || current.body.trim()) out.push({ ...current, body: current.body.trim() })
      current = { title: h[1]!, body: '' }
    } else if (h && /^#\s/.test(line) && !out.length && !current.body.trim()) {
      // An old-style H1 ("# Sobre mi persona") is dropped.
      continue
    } else current.body += `${line}\n`
  }
  if (current.title || current.body.trim()) out.push({ ...current, body: current.body.trim() })
  return out
}

export function joinSections(sections: ProfileSection[]): string {
  return sections
    .filter((s) => s.title || s.body)
    .map((s) => (s.title ? `## ${s.title}\n${s.body}`.trim() : s.body))
    .join('\n\n')
}

/**
 * Which of a set of lines say a memory, as sayer (forget.ts) decides for each pair, with the memory's own words and with
 * them as the profile says them (memoryText): a line that names it, holds it word for word, or has nearly all its key
 * words (by their start) without being much longer. Each line is read once and looked up by the words of each memory,
 * so the work grows with the memories plus the lines, never with both multiplied: the bank migration puts tens of
 * thousands of memories to every line of the profile and of the frozen prompts at once.
 */
const NONE: number[] = []

export class LinesSaying {
  private lines: { n: string; terms: number }[] = []
  private known = new Map<string, number>()
  private postings = new Map<string, number[]>()
  /** The lines that may name a memory by its id (few: ids never reach what she reads). */
  private named: { line: string; k: number }[] = []
  private sorted: string[] | undefined
  private starts: Set<string> | undefined
  /** The lines each word of a memory is found in (memories share most of their words: each is looked up once). */
  private byWord = new Map<string, number[]>()
  private counts = new Int32Array(0)
  private touched: number[] = []

  /** The line's number, the same for the same words. */
  add(line: string): number {
    const seen = this.known.get(line)
    if (seen !== undefined) return seen
    const k = this.lines.length
    this.known.set(line, k)
    const n = normalize(line)
    const words = termsOfNormalized(n)
    this.lines.push({ n, terms: words.length })
    for (const t of words) (this.postings.get(t) ?? this.postings.set(t, []).get(t)!).push(k)
    if (line.includes('mem_')) this.named.push({ line, k })
    this.sorted = undefined
    this.starts = undefined
    this.byWord.clear()
    return k
  }

  find(line: string): number | undefined {
    return this.known.get(line)
  }

  get size(): number {
    return this.lines.length
  }

  /** The numbers of the lines that say this memory. */
  says(m: { id: string; content: string; subject?: string | null }): number[] {
    const hit = new Set<number>()
    for (const l of this.named) if (l.line.includes(m.id)) hit.add(l.k)
    const own = normalize(m.content)
    this.saying(own, hit)
    // Without a subject or an id in it, what memoryText changes once normalized is what toSecondPerson changes: the
    // quotes it turns into «» and the ids it drops are gone either way.
    const projected = !m.subject && !m.content.includes('_') ? toSecondPerson(m.content.trim()) : memoryText(m.content, m.subject ? { name: m.subject } : undefined)
    if (projected !== m.content) {
      const n = normalize(projected)
      if (n !== own) this.saying(n, hit)
    }
    return hit.size ? [...hit] : NONE
  }

  /** The lines with a word that starts with `u`, or that `u` starts with when it has four letters or more (termMatch). */
  private linesOf(u: string): number[] {
    const known = this.byWord.get(u)
    if (known) return known
    // Either way, a word of four letters or more shares its first four with that line word, and one of three is the start
    // of it: most words of a memory are in no line at all.
    const starts = (this.starts ??= new Set([...this.postings.keys()].flatMap((t) => (t.length >= 4 ? [t.slice(0, 3), t.slice(0, 4)] : [t]))))
    if (!starts.has(u.length === 3 ? u : u.slice(0, 4))) return NONE
    const sorted = (this.sorted ??= [...this.postings.keys()].sort())
    const lines = new Set<number>()
    let lo = 0
    let hi = sorted.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (sorted[mid]! < u) lo = mid + 1
      else hi = mid
    }
    for (let i = lo; i < sorted.length && sorted[i]!.startsWith(u); i++) for (const k of this.postings.get(sorted[i]!)!) lines.add(k)
    for (let len = 4; len < u.length; len++) for (const k of this.postings.get(u.slice(0, len)) ?? []) lines.add(k)
    const found = lines.size ? [...lines] : NONE
    this.byWord.set(u, found)
    return found
  }

  /** `w`: the memory's words, normalized. */
  private saying(w: string, hit: Set<number>) {
    const mine = termsOfNormalized(w)
    // How many of its key words each line has.
    if (this.counts.length < this.lines.length) this.counts = new Int32Array(this.lines.length * 2)
    const counts = this.counts
    const touched = this.touched
    touched.length = 0
    for (const u of mine) for (const k of this.linesOf(u)) if (counts[k]!++ === 0) touched.push(k)
    if (mine.length >= 2) for (const k of touched) if (counts[k]! / mine.length >= 0.8 && this.lines[k]!.terms <= mine.length * 3 + 2) hit.add(k)
    if (w.length >= 8) {
      // Word for word: every key word of it but its first is a word of that line, or starts one; the first may end one.
      const space = w.indexOf(' ')
      const need = mine.length - (space < 0 || mine.includes(w.slice(0, space)) ? 1 : 0)
      if (need <= 0) {
        for (let k = 0; k < this.lines.length; k++) if (this.lines[k]!.n.includes(w)) hit.add(k)
      } else for (const k of touched) if (counts[k]! >= need && this.lines[k]!.n.includes(w)) hit.add(k)
    }
    for (const k of touched) counts[k] = 0
  }
}

/** The profile without the lines `drop` says; the same text when none is. */
export function profileDropping(content: string, drop: (line: string) => boolean): { content: string; removed: number } {
  const sections = profileSections(content)
  let removed = 0
  const kept = sections.map((s) => {
    const lines = s.body.split('\n')
    const left = lines.filter((line) => !drop(line))
    removed += lines.length - left.length
    return { ...s, body: left.length === lines.length ? s.body : left.join('\n').trim() }
  })
  if (!removed) return { content, removed }
  return { content: joinSections(kept.filter((s) => s.body || !s.title)) || DEFAULT_PROFILE, removed }
}

/**
 * The profile without the lines that say any of these memories (MemoryService.leaveShared, for many at once: the bank
 * migration marks thousands at a time). Returns the new text and how many lines left; the same text when none did.
 */
export function profileWithout(content: string, memories: { id: string; content: string; subject?: string | null }[]): { content: string; removed: number } {
  const lines = new LinesSaying()
  for (const s of profileSections(content)) for (const line of s.body.split('\n')) lines.add(line)
  const out = new Set<number>()
  for (const m of memories) for (const k of lines.says(m)) out.add(k)
  return profileDropping(content, (line) => out.has(lines.find(line)!))
}

const ageDays = (iso: string | null | undefined) => (iso ? (Date.now() - Date.parse(iso)) / 86_400_000 : 0)
const clamp = (x: number) => Math.max(0, Math.min(1, x))
const POSSESSIVE = /^(mi|mis|su|sus|tu|tus|el|la|los|las|my)\s+/

function today(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function isoOrNull(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null
  // "hasta el viernes" → 2026-11-06: valid through the end of that day, in the person's time zone.
  const day = v.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (day) return new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]), 23, 59, 59).toISOString()
  const t = Date.parse(v)
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}

export class MemoryService {
  private embedTimer?: NodeJS.Timeout
  /** Memories whose embedding failed in a way that may pass (offline, 5xx, 429, no credit): not tried again until then. */
  private embedBackoff = new Map<string, number>()
  private vectors?: { model: string; map: Map<string, Float32Array> }

  private db: Db
  private embedder: () => Promise<Embedder | undefined>
  /** Whether text searched for this agent may go to a remote embedder (app.ts: services/side-providers.ts); one on the Mac always may. */
  remoteFor?: (agentId: string | null | undefined) => boolean
  /** What of the memory the embedder may receive (app.ts: services/side-providers.ts embedPolicy); `onDevice`: it is on this Mac. */
  embedPolicy?: (embedderModel: string, onDevice?: boolean) => { none: boolean; sensitive: boolean; onDeviceAgents: string[] }
  /** After a memory is forgotten (app.ts refreshes the backups, which still hold it, and stops skill loops). */
  afterForget?: () => void
  /** A turn's owed scrub cleaned something after a forget: the copies made meanwhile still hold it (app.ts refreshes them). */
  afterSettle?: () => void
  /** Questions a forget withdrew, once it is written: every screen is told (app.ts). */
  asksWithdrawn?: (askIds: string[]) => void
  private withdrawn = new Set<string>()
  private noteWithdrawn = (askId: string) => {
    this.withdrawn.add(askId)
  }
  /**
   * What a forget cleaned that an open screen may be showing (rows by table: a chat's messages, chats, notices, the
   * Bitácora), once it is written: the screens are told (app.ts), and do not keep the words until they read again.
   */
  screensChanged?: (rows: Record<string, (string | number)[]>) => void
  private shown = new Map<string, Set<string | number>>()
  private noteShown = (table: string, key: string | number) => {
    const keys = this.shown.get(table) ?? new Set()
    keys.add(key)
    this.shown.set(table, keys)
  }
  /**
   * Forgetting reaches the agents' skills too (app.ts: skills/store.ts scrub), inside the same transaction. `sensitive`:
   * the memory was about a delicate topic, so a skill line that reworded it goes too.
   */
  scrubMore?: (says: (line: string) => boolean, memoryId: string, content: string, o: { sensitive: boolean }) => number
  /** Conversations in a turn right now (app.ts: runtime.running): what a forget finds there is cleaned again at its end. */
  running?: () => string[]
  /** Steps waiting for her yes that still carry what she forgets: marked on their cards (app.ts: runtime.carryForgotten). */
  pendingSteps?: (carries: (raw: string) => boolean) => number
  /** Active turns notified right after forget/forgetAsked scrubs DB so live TaskProgress closures sync in-place. */
  onTurnScrub?: (conversationIds: string[]) => void
  /**
   * What a forget still owes a conversation in a turn (in memory only: it holds what was forgotten for the length of
   * that turn): the same scrub again when the turn ends (the agent may have written it meanwhile, in a tool call or
   * its reasoning) and, for a delicate topic, the cues no follow-up of that turn may carry (forgottenClash).
   */
  private owed = new Map<string, { scrubs: { target: { id: string; content: string; sensitive: boolean }; hooks: ScrubHooks }[]; cues: string[] }>()
  /** Whether forget.pendingReasoning may hold anything (unknown until first read): most turns never touch the setting. */
  private pendingReasoning = true

  constructor(db: Db, embedder: () => Promise<Embedder | undefined> = async () => undefined) {
    this.db = db
    this.embedder = embedder
    this.canonicalizeObservations()
  }

  private remoteOk(agentId?: string | null): boolean {
    try {
      return this.remoteFor ? this.remoteFor(agentId) : true
    } catch {
      return false
    }
  }

  private changed() {
    this.db.setSetting('memory.profileDirty', true)
    bus.publish({ type: 'memory.updated' })
  }

  /** SQL for "true now": not archived, not replaced and not expired. Needs one parameter: now(). */
  private live(alias = '') {
    const p = alias ? `${alias}.` : ''
    return `${p}archived = 0 AND ${p}superseded_by IS NULL AND (${p}valid_to IS NULL OR ${p}valid_to > ?)`
  }

  /** The agent as memory reads it; an id nobody has (older callers, tests) reads like the main agent. */
  private reader(agent: string | Reader): Required<Reader> & { main: boolean } {
    if (typeof agent !== 'string') {
      const role = agent.role ?? 'main'
      return { id: agent.id, role, memoryAccess: agent.memoryAccess ?? 'shared', sensitiveOk: agent.sensitiveOk ?? [], main: role === 'main' }
    }
    const a = this.db.get<{ role: string; memory_access: string | null; sensitive_ok: string | null }>('SELECT role, memory_access, sensitive_ok FROM agents WHERE id = ?', agent)
    if (!a) return { id: agent, role: 'main', memoryAccess: 'shared', sensitiveOk: [], main: true }
    return { id: agent, role: a.role, memoryAccess: a.memory_access ?? 'shared', sensitiveOk: parseJson<string[]>(a.sensitive_ok, []), main: a.role === 'main' }
  }

  /**
   * What an agent sees of memory on its own (recall, search, pinned, cards), by scope (memory/sensitive.ts): what it
   * learned itself; hers kept for all agents (Compartido), if its memory_access lets it see hers; and hers she kept
   * for a set that names it. Another agent's own memory never: crossing goes through the broker (agents/broker.ts),
   * which checks both keys and audits it. Sensitive memories are filtered on top of this (mayKnowSensitive).
   */
  visibleTo(agentId: string, alias = ''): { sql: string; params: string[] } {
    const p = alias ? `${alias}.` : ''
    const shared = this.seesPersonMemories(agentId) ? '1' : '0'
    // Her bank data a memory carries reaches only an agent with that much access in Finanzas, and its learner.
    const finance = ` AND (${p}bank <= ? OR COALESCE(${p}learned_by, ${p}agent_id) = ?)`
    return {
      sql: `(${p}agent_id = ? OR (${p}agent_id IS NULL AND ((${p}audience IS NULL AND ${shared}) OR (${p}audience IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(${p}audience) aud WHERE aud.value = ?)))))${finance}`,
      params: [agentId, agentId, String(bankAccess(this.db, agentId)), agentId],
    }
  }

  /**
   * Whether an agent may know a memory that carries her bank data (`bank`): its learner, or an agent she gave that much
   * in Finanzas. What it carries follows it, not the agent: a memory learned where nothing of the bank was read carries
   * nothing.
   */
  mayKnowBank(reader: string, m: { bank?: number | null; learnedBy?: string | null; agentId?: string | null }): boolean {
    const level = Number(m.bank ?? 0) || 0
    if (level <= 0) return true
    const learner = m.learnedBy ?? m.agentId
    return (!!learner && learner === reader) || bankAccess(this.db, reader) >= level
  }

  /** Only the memories this reader may know of what they carry of her bank data (mayKnowBank). */
  private bankKnown<T extends { bank?: number | null; learnedBy?: string | null; agentId?: string | null }>(reader: string | undefined, rows: T[]): T[] {
    return reader ? rows.filter((m) => this.mayKnowBank(reader, m)) : rows
  }

  /** The most of her bank data these memories carry (what a run that reads them takes in: services/bank-context.ts). */
  bankOf(ids: Iterable<string>): number {
    const list = [...new Set(ids)]
    if (!list.length) return 0
    return Number(this.db.get<{ n: number | null }>('SELECT MAX(bank) AS n FROM memories WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(list))?.n ?? 0) || 0
  }

  /** Whether an agent sees what she shares with all her agents (memory_access `shared`; always the main agent). */
  seesPersonMemories(agent: string | Reader): boolean {
    const r = this.reader(agent)
    return r.main || r.memoryAccess === 'shared'
  }

  /** Whether an agent may see the person's profile (memory_access `shared` or `profile`; always the main agent). */
  seesProfile(agent: string | Reader): boolean {
    const r = this.reader(agent)
    return r.main || r.memoryAccess !== 'own'
  }

  /**
   * A sensitive memory reaches an agent only in a run that may know sensitive things (a chat that read nothing
   * untrusted), and only the main agent, an agent she lets know that topic, one she named for this memory, or the
   * agent she told it to herself, in a chat with her (what it promised to keep in mind, it does: docs/profundidad/03 A4).
   */
  mayKnowSensitive(
    agent: string | Reader,
    m: Pick<Memory, 'sensitive' | 'sensitiveCategory' | 'audience' | 'agentId'> & { learnedBy?: string | null; conversationId?: string | null; bank?: number | null },
    clean: boolean,
  ): boolean {
    if (!this.mayKnowBank(typeof agent === 'string' ? agent : agent.id, m)) return false
    if (!m.sensitive) return true
    if (!clean) return false
    const r = this.reader(agent)
    if (r.main || (!!m.sensitiveCategory && r.sensitiveOk.includes(m.sensitiveCategory)) || (!m.agentId && !!m.audience?.includes(r.id))) return true
    return !m.agentId && !!m.learnedBy && m.learnedBy === r.id && this.learnedInChat(m.conversationId)
  }

  private chatKinds = new Map<string, boolean>()

  /** Whether a memory (or an episode) came from a chat with her, not from a delegation or a routine. */
  private learnedInChat(conversationId: string | null | undefined): boolean {
    if (!conversationId) return false
    const known = this.chatKinds.get(conversationId)
    if (known !== undefined) return known
    const kind = this.db.get<{ kind: string }>('SELECT kind FROM conversations WHERE id = ?', conversationId)?.kind
    if (kind === undefined) return false
    this.chatKinds.set(conversationId, kind === 'chat')
    return kind === 'chat'
  }

  /** The same rule as visibleTo + mayKnowSensitive, for one memory in hand. `clean`: see mayKnowSensitive. */
  canSee(agent: string | Reader, m: Memory, opts: { clean?: boolean } = {}): boolean {
    if (!safeStoredMemory(m)) return false
    const r = this.reader(agent)
    const audience = m.agentId ? m.agentId === r.id : m.audience ? m.audience.includes(r.id) : this.seesPersonMemories(r)
    return audience && this.mayKnowSensitive(r, m, !!opts.clean)
  }

  /**
   * She asked, in her words, that these agents know one of hers (memory_remember share): they are added to who knows
   * it, keeping everyone who knew it already. Only hers; an agent's own is shared through the broker.
   */
  shareWith(memoryId: string, agentIds: string[]): Memory {
    const m = this.get(memoryId)
    if (m.agentId) return m
    const active = this.db.all<{ id: string }>('SELECT id FROM agents WHERE archived = 0').map((a) => a.id)
    const knowers = active.filter((a) => this.canSee(a, m, { clean: true }))
    const next = [...new Set([...knowers, ...agentIds.filter((x) => active.includes(x))])]
    this.db.run('UPDATE memories SET audience = ?, updated_at = ? WHERE id = ?', JSON.stringify(next), now(), memoryId)
    this.changed()
    return this.get(memoryId)
  }

  /**
   * A memory that stopped being for all her agents (kept for some, made sensitive) leaves what all of them read: the
   * lines of the profile that say it (not the sections she wrote herself), and every conversation's frozen prompt that
   * carries it (rebuilt on its next turn; the cache is lost once, privacy first). The profile is rebuilt from what is
   * still shared at the next consolidation (`memory.profileDirty`).
   */
  leaveShared(m: Pick<Memory, 'id' | 'content'>, o: { wasShared?: boolean } = {}): number {
    const raw = sayer(m.content, m.id)
    const subjectId = this.db.get<{ subject_id: string | null }>('SELECT subject_id FROM memories WHERE id = ?', m.id)?.subject_id
    const subject = subjectId ? this.entities().find(e => e.id === subjectId) : undefined
    const projected = sayer(memoryText(m.content, subject), m.id)
    const says = (line: string) => raw(line) || projected(line)
    let n = 0
    const profile = this.profile()
    const locked = new Set(profile.locked)
    const sections = profileSections(profile.content)
    let hit = false
    for (const s of sections) {
      if (s.title && locked.has(s.title)) continue
      const lines = s.body.split('\n')
      const kept = lines.filter((l) => !says(l))
      if (kept.length !== lines.length) (hit = true), (s.body = kept.join('\n').trim())
    }
    if (hit && profile.version) {
      this.db.run('UPDATE profile SET content = ?, version = version + 1, updated_at = ? WHERE id = 1', joinSections(sections.filter((s) => s.body || !s.title)) || DEFAULT_PROFILE, now())
      n++
    }
    for (const r of this.db.all<{ id: string; memory_snapshot: string }>("SELECT id, memory_snapshot FROM conversations WHERE memory_snapshot != ''")) {
      const snap = parseJson<{ text?: string; live?: string; ids?: string[] }>(r.memory_snapshot, {})
      if (snap.ids?.includes(m.id) || `${snap.text ?? ''}\n${snap.live ?? ''}`.split('\n').some(says)) (this.db.run("UPDATE conversations SET memory_snapshot = '' WHERE id = ?", r.id), n++)
    }
    if (hit || o.wasShared) this.db.setSetting('memory.profileDirty', true)
    return n
  }

  // ── Embeddings ──

  /**
   * Batch-embeds memories without a vector for the current model. If a batch fails, items are retried one by
   * one, unless the provider refused as a whole (no credit, a refused key): that pauses the provider instead
   * (providers/embed-pause.ts), because every memory would get the same answer. An item the provider answered for
   * without a vector is marked so it never blocks the queue again; an item whose request failed (offline, 5xx, 429)
   * stays pending and is tried again after a pause. A vector is written only to the row that still says what was embedded.
   */
  async embedPending(limit = 64): Promise<number> {
    const embedder = await this.embedder().catch(() => undefined)
    if (!embedder) return 0
    // «venice/text-embedding-bge-m3» is the provider's model: the pause is the provider's.
    const provider = embedder.model.split('/')[0]!
    const pause = embedPause(this.db)
    if (pause.active(provider)) return 0
    // Her choice of provider holds here too: nothing if the main agent is on the Mac, sensitive memories only to the
    // main agent's own provider, nothing an agent on the Mac learned or keeps. An embedder on the Mac may have it all.
    const policy = this.embedPolicy?.(embedder.model, embedder.onDevice) ?? { none: false, sensitive: true, onDeviceAgents: [] }
    if (policy.none) return 0
    // What carries her bank data stays out of the global embedder, regardless of its generic sensitivity label.
    const onDevice = JSON.stringify(policy.onDeviceAgents)
    const at = Date.now()
    for (const [k, until] of this.embedBackoff) if (until <= at) this.embedBackoff.delete(k)
    let cursor = 0
    const candidates: { id: string; content: string; evidence: string | null }[] = []
    while (candidates.length < limit) {
      if (!this.db.raw.isOpen) return 0
      const page = this.db.all<{ rowid: number; id: string; content: string; evidence: string | null }>(
        `SELECT rowid, id, content, evidence FROM memories WHERE rowid > ? AND ${this.live()} AND (embedding IS NULL OR embedding_model IS NOT ?) AND (embedding_model IS NULL OR embedding_model != ?)
         AND id NOT IN (SELECT value FROM json_each(?))
         AND (? = 1 OR sensitivity != 'sensitive') AND bank = 0
         AND (learned_by IS NULL OR learned_by NOT IN (SELECT value FROM json_each(?)))
         AND (agent_id IS NULL OR agent_id NOT IN (SELECT value FROM json_each(?))) ORDER BY rowid LIMIT ?`,
        cursor,
        now(),
        embedder.model,
        `!${embedder.model}`,
        JSON.stringify([...this.embedBackoff.keys()]),
        policy.sensitive ? 1 : 0,
        onDevice,
        onDevice,
        Math.max(64, limit),
      )
      if (!page.length) break
      cursor = page.at(-1)!.rowid
      for (const row of page) if (safeStoredMemory(row) && candidates.length < limit) candidates.push(row)
      if (candidates.length < limit) await new Promise<void>(resolve => setImmediate(resolve))
    }
    // Scanning past rejected legacy rows can yield. Recheck selected rows and provider/privacy policy after it.
    if (!this.db.raw.isOpen) return 0
    const currentPolicy = this.embedPolicy?.(embedder.model, embedder.onDevice) ?? { none: false, sensitive: true, onDeviceAgents: [] }
    if (currentPolicy.none || !this.db.raw.isOpen) return 0
    const currentOnDevice = new Set(currentPolicy.onDeviceAgents)
    const rows = candidates.filter(row => {
      const live = this.db.get<{ content: string; evidence: string | null; sensitivity: string; agent_id: string | null; learned_by: string | null; bank: number }>(`SELECT content, evidence, sensitivity, agent_id, learned_by, bank FROM memories WHERE id = ? AND ${this.live()}`, row.id, now())
      return live && live.content === row.content && safeStoredMemory(live) && (currentPolicy.sensitive || live.sensitivity !== 'sensitive') && !live.bank && !currentOnDevice.has(live.agent_id ?? '') && !currentOnDevice.has(live.learned_by ?? '')
    })
    if (!rows.length) return 0
    // Only the row that still says what was embedded: one corrected meanwhile stays pending (its vector is of the old words).
    const save = (r: any, v: Float32Array | undefined) => {
      if (v) this.db.run('UPDATE memories SET embedding = ?, embedding_model = ? WHERE id = ? AND content = ?', toBlob(v), embedder.model, r.id, r.content)
      else this.db.run('UPDATE memories SET embedding = NULL, embedding_model = ? WHERE id = ? AND content = ?', `!${embedder.model}`, r.id, r.content)
    }
    // Taken before each request reads the key: a refusal that answers a key she has changed since pauses nothing.
    let version = pause.version(provider)
    let whole = false
    try {
      const vectors = await embedder.embed(rows.map((r) => r.content))
      pause.worked(provider)
      this.db.tx(() => rows.forEach((r, i) => save(r, vectors[i])))
      whole = true
    } catch (e: any) {
      // Out of credit or a refused key (logged once, as it pauses): the one-by-one fallback would only repeat it per memory.
      if (pause.refused(provider, e, version)) return 0
      log.warn('embeddings (batch):', e.message)
      // The Mac's model cannot embed anything now (turned off, not downloaded, its worker does not start): the same for
      // each memory, so they stay pending for the next pass.
      if (e?.whole === true) return 0
      for (const r of rows) {
        let vector: Float32Array | undefined
        try {
          version = pause.version(provider)
          vector = (await embedder.embed([r.content]))[0]
        } catch (err: any) {
          // The provider ran out, or refused the key, in the middle of the loop: the rest would get the same answer.
          if (pause.refused(provider, err, version)) break
          log.warn(`embeddings: ${r.id} not embedded now:`, err.message)
          this.embedBackoff.set(r.id, Date.now() + EMBED_RETRY_MS)
          continue
        }
        save(r, vector)
      }
    }
    this.vectors = undefined
    // An embedder on the Mac costs nothing and sends nothing: what is still pending (all of them, when the model in
    // use changed) goes on right after, batch after batch, instead of 64 every five minutes.
    if (whole && embedder.onDevice && rows.length >= limit) this.embedSoon(50)
    return rows.length
  }

  private embedSoon(ms = 1500) {
    clearTimeout(this.embedTimer)
    // The database may be closed by then (Faro quitting right after a memory was written): nothing left to embed.
    this.embedTimer = setTimeout(() => this.db.raw.isOpen && this.embedPending().catch((e) => log.warn('embeddings:', e.message)), ms)
    this.embedTimer.unref?.()
  }

  /** Vectors kept in memory as Float32Arrays, loaded once per model instead of on every query. */
  private vectorMap(model: string): Map<string, Float32Array> {
    if (this.vectors?.model === model) {
      // Expiry and consolidation may change rows without a MemoryService write. Drop stale cached vectors too.
      const live = new Set(this.db.all<{ id: string }>(`SELECT id FROM memories WHERE ${this.live()} AND embedding_model = ?`, now(), model).map(r => r.id))
      for (const id of this.vectors.map.keys()) if (!live.has(id)) this.vectors.map.delete(id)
      return this.vectors.map
    }
    const map = new Map<string, Float32Array>()
    // Only what is true now: a replaced or expired version would crowd the live ones out of the top and sit in RAM for ever.
    for (const r of this.db.all(`SELECT id, embedding FROM memories WHERE ${this.live()} AND embedding IS NOT NULL AND embedding_model = ?`, now(), model)) map.set(r.id, fromBlob(r.embedding))
    this.vectors = { model, map }
    return map
  }

  /**
   * She may search soon (her app came to the front or is in use, Faro just started): an embedder with something to start
   * before it answers (the Mac's model) starts it now, so her first question after a pause does not wait for it.
   */
  async warm(): Promise<void> {
    const embedder = await this.embedder().catch(() => undefined)
    embedder?.warm?.()
  }

  /**
   * The query vector, or nothing within 1.2 s: a slow embedder never holds a turn back. An embedder that has to start
   * first (the Mac's model after a pause or a restart) is given its start too, a few seconds at most from when that start
   * began: otherwise the question that starts it, the first after every pause, would always be searched by words.
   * `remote`: whether this text may go to an embedder off the Mac; without it, only one on the Mac embeds it.
   */
  private async queryVector(text: string, signal?: AbortSignal, remote = true): Promise<{ model: string; vector: Float32Array } | undefined> {
    if (detectStoredSecret(text)) return undefined
    const embedder = await this.embedder().catch(() => undefined)
    if (!embedder || signal?.aborted || (!remote && !embedder.onDevice)) return undefined
    const started = embedder.starting?.()
    const ms = QUERY_MS + (typeof started === 'number' ? Math.max(0, STARTING_MS - Math.max(0, started)) : 0)
    let timer: NodeJS.Timeout | undefined
    try {
      const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('embedding lento: solo búsqueda por palabras')), ms)))
      const vector = (await Promise.race([embedder.embed([text], { signal, timeoutMs: ms, attempts: 1 }), late]))[0]
      return vector ? { model: embedder.model, vector } : undefined
    } catch (e: any) {
      if (!signal?.aborted) log.warn('embeddings (query):', e.message)
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }

  // ── Profile ──

  profile(opts: { forModel?: boolean } = {}): { content: string; version: number; updatedAt: string; locked: string[] } {
    const r = this.db.get('SELECT * FROM profile WHERE id = 1')
    const locked = this.db.setting<string[]>('memory.profileLocked', [])
    if (!r) return { content: DEFAULT_PROFILE, version: 0, updatedAt: '', locked }
    return { content: opts.forModel ? withoutAuthenticationAnswers(r.content) : r.content, version: r.version, updatedAt: r.updated_at, locked }
  }

  /**
   * Writes the profile. With `expectedVersion`, the write only happens if nobody wrote in between (two
   * reflections can no longer overwrite each other); returns whether it was written. Sections the person
   * wrote themselves are kept as they are when a model writes.
   */
  setProfile(content: string, opts: { expectedVersion?: number; byModel?: boolean } = {}): boolean {
    let text = content.trim()
    assertNoSecret(text)
    if (opts.byModel) text = this.keepLockedSections(text)
    const ts = now()
    if (opts.expectedVersion !== undefined) {
      const res =
        opts.expectedVersion === 0
          ? this.db.run('INSERT OR IGNORE INTO profile (id, content, version, updated_at) VALUES (1, ?, 1, ?)', text, ts)
          : this.db.run('UPDATE profile SET content = ?, version = version + 1, updated_at = ? WHERE id = 1 AND version = ?', text, ts, opts.expectedVersion)
      if (!Number(res.changes)) return false
    } else {
      this.db.run(
        `INSERT INTO profile (id, content, version, updated_at) VALUES (1, ?, 1, ?)
         ON CONFLICT(id) DO UPDATE SET content = excluded.content, version = profile.version + 1, updated_at = excluded.updated_at`,
        text,
        ts,
      )
    }
    this.changed()
    return true
  }

  private keepLockedSections(text: string): string {
    const locked = this.db.setting<string[]>('memory.profileLocked', [])
    if (!locked.length) return text
    const mine = new Map(profileSections(this.profile().content).filter((s) => locked.includes(s.title)).map((s) => [s.title, s.body]))
    const sections = profileSections(text)
    for (const [title, body] of mine) {
      const i = sections.findIndex((s) => s.title === title)
      if (i >= 0) sections[i] = { title, body }
      else sections.push({ title, body })
    }
    return joinSections(sections)
  }

  /** Repair the generated line immediately when its source changes, without rewriting unrelated or human text.
   * Ordinary corrections flow through freezeMemory's delta; only privacy withdrawals invalidate the whole snapshot.
   * Nightly consolidation can still reorganize and compact the profile, but is no longer needed to retire an old fact.
   */
  private replaceProfileFact(before: Memory, next?: Memory) {
    // An agent's own or restricted claim may have identical words to an unrelated shared fact. It never owned the
    // generated profile line, so correcting it must not remove or rewrite that shared fact.
    if (before.agentId || before.audience || before.sensitive) return
    const profile = this.profile()
    if (!profile.version) return
    const entities = this.entities()
    const subject = before.subjectId ? entities.find(e => e.id === before.subjectId) : undefined
    const lineKey = (line: string) => memoryClaimKey(line.replace(/^\s*[-*•]\s+/, '').replace(/\s+/g, ' '))
    const old = new Set([lineKey(before.content), lineKey(memoryText(before.content, subject))])
    if (before.bank) return
    // Legacy duplicates can still have another live source for this exact line. Retiring one does not falsify it.
    const stillTrue = this.list({ owner: null, limit: null }).filter(m => m.id !== before.id && !m.audience && !m.sensitive && m.confidence >= 0.7 && !m.bank)
    const preservedLines = new Set(stillTrue.flatMap(m => profileSections(organizedProfile([m], entities, memoryText, 'es', this.categoryOverrides()))
      .flatMap(section => section.body.split('\n').filter(line => line.trim()).map(lineKey))))
    // The same eligibility as the generated profile: no restricted, financial, sensitive, expired or weak facts.
    const eligible = next && !next.supersededBy && (!next.validTo || next.validTo > now()) && next.confidence >= 0.7 && !next.bank
    const projected = eligible ? organizedProfile([next], entities, memoryText, 'es', this.categoryOverrides()) : ''
    const replacement = profileSections(projected).flatMap(s => s.body.split('\n')).find(line => line.trim())
    let changed = false
    const locked = new Set(profile.locked)
    const sections = profileSections(profile.content).map(section => {
      if (locked.has(section.title)) return section
      const lines = section.body.split('\n').flatMap(line => {
        const key = lineKey(line)
        if (!old.has(key) || preservedLines.has(key)) return [line]
        changed = true
        return replacement ? [replacement] : []
      })
      return { ...section, body: lines.join('\n').trim() }
    })
    if (changed) this.setProfile(joinSections(sections.filter(s => s.body || locked.has(s.title))) || DEFAULT_PROFILE, { expectedVersion: profile.version, byModel: true })
  }

  // ── Reading ──

  /**
   * `agentId`: what that agent sees on its own (visibleTo). `owner`: exactly whose memories (null = the person's,
   * an id = that agent's own).
   */
  list(opts: { agentId?: string; owner?: string | null; kind?: string; limit?: number | null; includeHistory?: boolean; forModel?: boolean } = {}): Memory[] {
    const where = [opts.includeHistory ? 'archived = 0' : this.live()]
    const params: any[] = opts.includeHistory ? [] : [now()]
    if (opts.agentId) {
      const v = this.visibleTo(opts.agentId)
      where.push(v.sql)
      params.push(...v.params)
    }
    if (opts.owner !== undefined) {
      where.push('agent_id IS ?')
      params.push(opts.owner)
    }
    if (opts.kind) {
      where.push('kind = ?')
      params.push(opts.kind)
    }
    return this.db
      .all(`SELECT * FROM memories WHERE ${where.join(' AND ')} ORDER BY pinned DESC, updated_at DESC LIMIT ?`, ...params, opts.limit === null ? -1 : opts.limit ?? 500)
      .map(toMemory).filter(m => !opts.forModel || safeStoredMemory(m))
  }

  get(memoryId: string): Memory {
    const r = this.db.get('SELECT * FROM memories WHERE id = ?', memoryId)
    if (!r) throw new UserError('Recuerdo no encontrado', 404)
    return toMemory(r)
  }

  // ── Writing ──

  /** The reworded-forgetting rows, parsed once: a caller that checks many texts passes it to tombstoned() as `snapshot`. */
  tombstoneSnapshot(): { terms: string[]; cues: string[]; created_at: string }[] {
    return this.db.all<{ terms: string | null; cues: string | null; created_at: string }>('SELECT terms, cues, created_at FROM memory_tombstones WHERE terms IS NOT NULL OR cues IS NOT NULL').map((r) => ({ terms: parseJson<string[]>(r.terms, []), cues: parseJson<string[]>(r.cues, []), created_at: r.created_at }))
  }

  /**
   * Forgotten exactly, or reworded: a new memory that contains nearly all the key words of something forgotten
   * («su hermana es alérgica a los frutos secos» after forgetting «la hermana, alérgica a los frutos secos») is
   * the same thing coming back, often from a reflection that was already running.
   */
  tombstoned(content: string, o: { saidAt?: string | null; snapshot?: ReturnType<MemoryService['tombstoneSnapshot']> } = {}): boolean {
    // Said again after she asked to forget it: she said it again, it is kept (only what she said before stays gone).
    const saidAfter = (forgottenAt: string) => !!o.saidAt && o.saidAt > forgottenAt
    const exact = this.db.get<{ created_at: string }>('SELECT created_at FROM memory_tombstones WHERE hash = ?', sha256(normalize(content)))
    if (exact && !saidAfter(exact.created_at)) return true
    const mine = new Set(hashedTerms(content))
    const cues = new Set(hashedCues(content))
    if (!mine.size && !cues.size) return false
    const month = new Date(Date.now() - 30 * 86_400_000).toISOString()
    for (const row of o.snapshot ?? this.tombstoneSnapshot()) {
      if (saidAfter(row.created_at)) continue
      const gone = row.terms
      if (gone.length >= 3 && gone.filter((t) => mine.has(t)).length / gone.length >= 0.8) return true
      // The same delicate thing about the same people, reworded («Tiene diabetes tipo 2» → «Es diabética»), from
      // words said before she asked to forget it: a reflection that was already running does not bring it back.
      if (row.created_at >= month && row.cues.some((c) => cues.has(c))) return true
    }
    return false
  }

  /** Adds a memory; the same thing said again confirms the existing one instead of duplicating it. */
  remember(input: RememberInput): Memory {
    return this.db.tx(() => this.rememberNow(input))
  }

  private rememberNow(input: RememberInput): Memory {
    const content = input.content?.trim()
    if (!content) throw new UserError('El recuerdo está vacío')
    if (content.length > 600) throw new UserError('El recuerdo es demasiado largo; resúmelo en una oración.')
    assertNoSecret(content)
    if (input.evidence) assertNoSecret(input.evidence)
    const origin: Origin = input.origin ?? (input.source === 'user' ? 'user_ui' : input.source?.startsWith('reflection:') ? 'inferred' : 'stated')
    if (origin === 'user_ui') this.db.run('DELETE FROM memory_tombstones WHERE hash = ?', sha256(normalize(content)))
    else if (this.tombstoned(content, { saidAt: input.saidAt })) throw new UserError('Tu persona pidió olvidar eso; no se vuelve a guardar.')
    const kind = (MEMORY_KINDS as readonly string[]).includes(input.kind ?? '') ? input.kind! : 'fact'
    // Learned where her bank data was read, it carries what that conversation carried, whatever its words say
    // (services/bank-context.ts), and stays its learner's own.
    const bank = Math.max(bankLevel(input.bank), bankCarried(this.db, sourceConversation(input.source)))
    if (bank && input.learnedBy) input = { ...input, agentId: input.learnedBy, audience: null }
    const detected = sensitiveCategory(content, kind)
    const sensitive = input.sensitive === true || kind === 'health' || !!detected
    const category = sensitive ? (isCategory(input.sensitiveCategory) ? input.sensitiveCategory : (detected ?? (kind === 'health' ? 'salud' : 'otro'))) : null
    const importance = Math.max(1, Math.min(5, Math.round(Number(input.importance) || 3)))
    const ts = now()
    // Only the same owner's memory is confirmed: a specialist saying it again never touches the person's (or
    // another agent's) memory, and never learns that it exists.
    const same = this.findSame(content, input.agentId ?? null, input)
    const confirmSame = (row: any) => {
      if (sensitive && row.sensitivity !== 'sensitive') {
        this.db.update('memories', row.id, { sensitivity: 'sensitive', sensitive_category: category })
        this.leaveShared(toMemory(row), { wasShared: !row.agent_id && !row.audience })
      }
      // The same claim word for word: it was written where less of her bank data was read too, so it carries no more
      // than the least of them (services/bank-context.ts).
      if (bank < (Number(row.bank ?? 0) || 0)) this.db.run('UPDATE memories SET bank = ? WHERE id = ?', bank, row.id)
      return this.confirm(row.id, { importance, evidence: input.evidence ?? undefined, origin, sourceMessageId: input.sourceMessageId, source: input.source, saidAt: input.saidAt })
    }
    if (same) return confirmSame(same)
    // The agent that heard it already keeps it as its own (it decided so when it saved it): one fact, one memory, not
    // a shared copy next to it from the reflection.
    const kept = !input.agentId && input.learnedBy ? this.findSame(content, input.learnedBy, input) : undefined
    if (kept && origin !== 'user_ui') return confirmSame(kept)
    // A reflection paraphrasing an agent's own knowledge must not publish it. Similarity may narrow scope,
    // but never merges two claims or broadens access.
    if (!input.agentId && input.learnedBy && input.source?.startsWith('reflection:') && origin !== 'user_ui') {
      const own = this.list({ owner: input.learnedBy }).some(m => jaccard(terms(m.content), terms(content)) >= 0.85)
      if (own) input = { ...input, agentId: input.learnedBy, audience: null }
    }
    const confidence = input.confidence ?? (origin === 'user_ui' ? 1 : origin === 'stated' ? 0.8 : origin === 'observed' ? 0.6 : 0.4)
    const volatility = ['stable', 'slow', 'volatile'].includes(input.volatility ?? '') ? input.volatility! : 'stable'
    // Health, money, beliefs… are sensitive whoever labels them: the caller, the kind, or the words themselves. A
    // caller's «not sensitive» never overrides the words (docs/profundidad/03 M1).
    // Exact sensitive repetitions retain their scope; related diagnoses, amounts and dates remain separate.
    if (sensitive && !input.agentId) {
      const twin = this.sameSensitive(content, category, input)
      if (twin) return this.toldAgain(twin, content, input, { importance, origin })
    }
    // Who she is has one value at a time: a new name, city or partner replaces the old one (M8).
    const identity = !input.agentId && !sensitive && !input.subject ? this.identityTwin(content) : undefined
    if (identity && (identity.origin === 'user_ui' || identity.pinned) && origin !== 'user_ui')
      throw new UserError(`Tu persona escribió otra cosa en Memoria: «${identity.content}». Si cambió, que lo corrija allí, o usa memory_update.`)
    const existingSubject = input.subject && !input.subject.kind ? this.findEntity(input.subject.name ?? input.subject.relation ?? '') : undefined
    const subject = input.subject ? this.linkEntity({ ...input.subject, kind: entityKind({ ...input.subject, kind: input.subject.kind ?? existingSubject?.kind }, [{ kind: kind as MemoryKind, content }]) }) : undefined
    const audience = !input.agentId && Array.isArray(input.audience) && input.audience.length ? [...new Set(input.audience.filter((x) => typeof x === 'string'))] : null
    const memoryId = id('mem')
    this.db.insert('memories', {
      id: memoryId,
      agent_id: input.agentId ?? null,
      kind,
      content,
      importance,
      pinned: input.pinned ? 1 : 0,
      source: input.source ?? null,
      created_at: ts,
      updated_at: ts,
      origin,
      confidence: clamp(confidence),
      valid_from: ts,
      valid_to: isoOrNull(input.validTo),
      volatility,
      last_confirmed_at: ts,
      sensitivity: sensitive ? 'sensitive' : 'normal',
      sensitive_category: category,
      subject_id: subject?.id ?? null,
      evidence: input.evidence?.trim() || null,
      source_message_id: input.sourceMessageId ?? null,
      visibility: input.agentId && (input.visibility === 'private' || input.visibility === 'shared') ? input.visibility : null,
      share_with: JSON.stringify(input.agentId && input.visibility === 'shared' ? (input.shareWith ?? []).filter((x) => typeof x === 'string') : []),
      audience: audience ? JSON.stringify(audience) : null,
      learned_by: input.learnedBy ?? input.agentId ?? null,
      bank,
    })
    this.recordEvidence(memoryId, input)
    // The old value stays as history («se llamaba…»), no longer true.
    if (identity) {
      this.db.update('memories', identity.id, { valid_to: ts, superseded_by: memoryId, pinned: 0, updated_at: ts })
      this.vectors = undefined
      if (identity.subjectId) this.db.update('memories', memoryId, { subject_id: identity.subjectId })
      this.replaceProfileFact(identity, this.get(memoryId))
      this.db.setSetting('memory.profileDirty', true)
    }
    this.embedSoon()
    this.changed()
    return this.get(memoryId)
  }

  /**
   * A delicate thing of hers already kept, said again in other words or to another agent: same topic, about the same
   * people, and either the same delicate cue or one saying nearly all the other does. Never shown to a model: decided
   * here, so a specialist that may not know the first one cannot add a second copy (docs/profundidad/03 M2).
   */
  private sameSensitive(content: string, category: string | null, input: RememberInput): Memory | undefined {
    for (const r of this.db.all(`SELECT * FROM memories WHERE ${this.live()} AND agent_id IS NULL AND sensitivity = 'sensitive' ORDER BY updated_at DESC LIMIT 500`, now())) {
      const m = toMemory(r)
      const linked = input.subject ? this.findEntity(input.subject.name ?? input.subject.relation ?? '', input.subject.kind) : undefined
      if (input.subject ? !linked || m.subjectId !== linked.id : !!m.subjectId) continue
      if ((m.audience ? [...m.audience].sort().join(',') : '') !== (input.audience?.length ? [...input.audience].sort().join(',') : '') && !(input.mergeAudience && input.learnedBy && this.canSee(input.learnedBy, m, { clean: true }))) continue
      if (m.validTo !== isoOrNull(input.validTo)) continue
      if (category && category !== 'otro' && m.sensitiveCategory && m.sensitiveCategory !== 'otro' && m.sensitiveCategory !== category) continue
      if (input.kind && m.kind !== input.kind) continue
      if (memoryClaimKey(content) === memoryClaimKey(m.content)) return m
    }
    return undefined
  }

  /**
   * She told it again: one memory, with more evidence, its wording kept unless the new one says more. Told this time
   * to an agent that may not know it yet, in a chat with her: that agent may know it from now on, and «Quién lo sabe»
   * says so (A4).
   */
  private toldAgain(twin: Memory, content: string, input: RememberInput, o: { importance: number; origin: Origin }): Memory {
    const mt = terms(twin.content)
    const nt = terms(content)
    const newCue = sensitiveCues(content).some((c) => !sensitiveCues(twin.content).includes(c))
    // It says all the old one did and more: its words. It adds a delicate detail the old one lacks: both, one memory.
    const next = nt.length > mt.length && containedIn(mt, nt) >= 0.75 ? content : newCue && containedIn(nt, mt) < 0.75 ? `${twin.content.replace(/[.\s]+$/, '')}. ${content}` : undefined
    if (next && next.length <= 600) {
      this.db.run('UPDATE memories SET content = ?, embedding = NULL, embedding_model = NULL WHERE id = ?', next, twin.id)
      this.vectors = undefined
      this.embedSoon()
    }
    const learner = input.learnedBy ?? null
    const conversationId = input.source?.match(/cnv_[a-z0-9]+/)?.[0]
    if (learner && learner !== twin.learnedBy && this.learnedInChat(conversationId) && !this.mayKnowSensitive(learner, twin, true)) {
      const knowers = this.db
        .all<{ id: string }>('SELECT id FROM agents WHERE archived = 0')
        .map((a) => a.id)
        .filter((a) => this.canSee(a, twin, { clean: true }))
      this.db.run('UPDATE memories SET audience = ? WHERE id = ?', JSON.stringify([...new Set([...knowers, learner])]), twin.id)
    }
    return this.confirm(twin.id, { importance: o.importance, evidence: input.evidence ?? undefined, origin: o.origin, sourceMessageId: input.sourceMessageId, source: input.source, saidAt: input.saidAt })
  }

  /** Another memory of hers with the same identity key (her name, city, partner…) and a different value. */
  private identityTwin(content: string): Memory | undefined {
    const key = identityKey(content)
    if (!key) return undefined
    const wanted = normalize(content)
    for (const r of this.db.all(`SELECT * FROM memories WHERE ${this.live()} AND agent_id IS NULL AND subject_id IS NULL AND sensitivity != 'sensitive' ORDER BY updated_at DESC LIMIT 500`, now())) {
      if (identityKey(r.content) === key && normalize(r.content) !== wanted) return toMemory(r)
    }
    return undefined
  }

  private findSame(content: string, owner: string | null = null, input?: RememberInput): any {
    // Identity is not relevance: an exact claim can be outside FTS's first results, or contain no indexed words.
    // fold only narrows the SQL scan (including canonically equivalent Unicode); the strict claim key below still
    // distinguishes accents, case, punctuation and spacing, as well as the owner, subject, audience and validity.
    const near = this.db.all(
      `SELECT * FROM memories WHERE ${this.live()} AND agent_id IS ? AND fold(content) = fold(?)`,
      now(),
      owner,
      content,
    )
    const subject = input?.subject
    const linked = subject ? this.findEntity(subject.name ?? subject.relation ?? '', subject.kind) : undefined
    const audience = input?.audience?.length ? [...input.audience].sort().join(',') : ''
    return near.find(r => (!input?.kind || r.kind === input.kind) && memoryClaimKey(r.content) === memoryClaimKey(content) && ((audienceOf(r.audience)?.sort().join(',') ?? '') === audience || (input?.mergeAudience && input.learnedBy && this.canSee(input.learnedBy, toMemory(r), { clean: true }))) && (r.valid_to ?? null) === isoOrNull(input?.validTo) && (subject ? !!linked && r.subject_id === linked.id && (!subject.kind || entityKind(linked) === entityKind(subject)) : !r.subject_id))
  }

  /** The result itself identifies an observation; another read/message/chat is not another witness.
   * Only hashes are stored in receipts. The memory keeps its actual source_message_id for tracing/erasure. */
  private observationKey(messageId: string): string | undefined {
    const row = this.db.get<{ tool_name: string; content: string }>("SELECT tool_name, content FROM messages WHERE id=? AND role='tool' AND tool_name IS NOT NULL", messageId)
    return row?.tool_name ? `observation:v1:${sha256(JSON.stringify([row.tool_name, row.content.normalize('NFC').replace(/\r\n/g, '\n').trim()]))}` : undefined
  }

  /** Replace an old message receipt, not an alias. An already present result proves one duplicate was counted. */
  private canonicalObservation(memoryId: string, previous: string, key: string) {
    const inserted = Number(this.db.run('INSERT OR IGNORE INTO memory_evidence (memory_id, source_hash) VALUES (?, ?)', memoryId, key).changes)
    this.db.run('DELETE FROM memory_evidence WHERE memory_id=? AND source_hash=?', memoryId, previous)
    if (!inserted) {
      const m = this.get(memoryId)
      const baseline = { inferred: .4, observed: .6, stated: .8, user_ui: 1 }[m.origin]
      const remaining = Number(this.db.get('SELECT COUNT(*) AS n FROM memory_evidence WHERE memory_id=?', memoryId)?.n ?? 0)
      // An old alias may have been seeded without reinforcement. Never subtract a different, retained receipt.
      const count = Math.min(m.evidenceCount, Math.max(1, remaining, m.evidenceCount - 1))
      this.db.update('memories', memoryId, {
        evidence_count: count,
        // Undo only the demonstrably duplicated reinforcement; never increase a custom confidence or demote UI.
        confidence: count < m.evidenceCount ? Math.min(m.confidence, Math.max(baseline, 1 - (1 - m.confidence) / .7)) : m.confidence,
      })
      this.db.setSetting('memory.profileDirty', true)
    }
  }

  /** Recover old identities once on opening, and before merging legacy copies. Missing source text is not guessed.
   * Read IDs first: large result bodies are loaded only for hashes actually present in the receipt ledger. */
  private canonicalizeObservations(memoryIds?: string[]) {
    if (!memoryIds && this.db.setting<boolean>('memory.observationsCanonicalized', false)) return
    this.db.tx(() => {
      const rows = this.db.all<{ memory_id: string; source_hash: string }>(`SELECT memory_id, source_hash FROM memory_evidence WHERE source_hash NOT LIKE 'observation:%'${memoryIds ? ` AND memory_id IN (${memoryIds.map(() => '?').join(',')})` : ''}`, ...(memoryIds ?? []))
      if (!rows.length) {
        if (!memoryIds) this.db.setSetting('memory.observationsCanonicalized', true)
        return
      }
      const wanted = new Map<string, string[]>()
      for (const row of rows) wanted.set(row.source_hash, [...(wanted.get(row.source_hash) ?? []), row.memory_id])
      for (const row of this.db.all<{ id: string }>("SELECT id FROM messages WHERE role='tool' AND tool_name IS NOT NULL ORDER BY seq")) {
        const previous = evidenceKey({ sourceMessageId: row.id })!
        const memories = wanted.get(previous)
        if (!memories) continue
        const key = this.observationKey(row.id)
        if (key) for (const memoryId of memories) this.canonicalObservation(memoryId, previous, key)
      }
      if (!memoryIds) this.db.setSetting('memory.observationsCanonicalized', true)
    })
  }

  /** Restore the original receipt lazily; an absent source message never invents an alias for an existing receipt. */
  private seedEvidence(memoryId: string) {
    const row = this.db.get<{ source: string | null; evidence: string | null; source_message_id: string | null; created_at: string; origin: Origin }>('SELECT source, evidence, source_message_id, created_at, origin FROM memories WHERE id = ?', memoryId)
    if (!row) return
    let sourceMessageId = row.source_message_id
    // Old reflection kept the quote and conversation but omitted the message ID. Recover that identity only when
    // one actual human message before this memory was created supports it; ambiguous or missing history stays as-is.
    if (!sourceMessageId && row.evidence && row.source?.startsWith('reflection:')) {
      const candidates = this.db.all<{ id: string; content: string; created_at: string }>(
        "SELECT id, content, created_at FROM messages WHERE conversation_id = ? AND role = 'user' AND hidden = 0 AND source IN ('mac', 'iphone', 'desktop', 'web') AND created_at <= ? ORDER BY seq",
        row.source.slice('reflection:'.length), row.created_at,
      ).filter(message => quotedFrom(row.evidence, [message.content]))
      if (candidates.length === 1) {
        const message = candidates[0]!
        sourceMessageId = message.id
        this.db.update('memories', memoryId, { source_message_id: sourceMessageId })
        // Canonicalize, rather than adding aliases: mergeEvidence counts shared receipt hashes as distinct sources.
        for (const key of new Set([
          evidenceKey({ source: row.source, evidence: row.evidence }),
          evidenceKey({ source: row.source, saidAt: message.created_at }),
        ])) if (key) this.db.run('DELETE FROM memory_evidence WHERE memory_id = ? AND source_hash = ?', memoryId, key)
      }
    }
    if (!this.db.get('SELECT 1 FROM memory_evidence WHERE memory_id = ? LIMIT 1', memoryId) || (sourceMessageId && this.db.get('SELECT 1 FROM messages WHERE id=?', sourceMessageId))) {
      this.recordEvidence(memoryId, { source: row.source ?? undefined, evidence: row.evidence, sourceMessageId, origin: row.origin })
    }
  }

  private recordEvidence(memoryId: string, input: EvidenceSource): boolean {
    let canonical = input
    // A caller using the older quote/date shape can still refer to the now-known original message. Reuse its one
    // receipt instead of restoring a second hash for the same assertion; a later dated assertion remains distinct.
    if (!input.sourceMessageId && input.source && input.evidence) {
      const original = this.db.get<{ id: string; content: string; created_at: string; conversation_id: string }>(
        "SELECT m.id, m.content, m.created_at, m.conversation_id FROM memories r JOIN messages m ON m.id = r.source_message_id WHERE r.id = ? AND m.role = 'user' AND m.hidden = 0 AND m.source IN ('mac', 'iphone', 'desktop', 'web')",
        memoryId,
      )
      if (original && input.source.replace(/^reflection:/, '') === original.conversation_id && (!input.saidAt || input.saidAt === original.created_at) && quotedFrom(input.evidence, [original.content])) canonical = { ...input, sourceMessageId: original.id }
    }
    const previous = evidenceKey(canonical)
    const observation = canonical.sourceMessageId ? this.observationKey(canonical.sourceMessageId) : undefined
    if (observation && previous && this.db.get('SELECT 1 FROM memory_evidence WHERE memory_id=? AND source_hash=?', memoryId, previous)) {
      this.canonicalObservation(memoryId, previous, observation)
      return false
    }
    const key = observation ?? previous
    // A legacy explicit confirmation with no source keeps its existing meaning. Known source identities are durable.
    return !key || Number(this.db.run('INSERT OR IGNORE INTO memory_evidence (memory_id, source_hash) VALUES (?, ?)', memoryId, key).changes) > 0
  }

  /** Carry receipts across consolidation; sources counted in both copies must not count twice in the survivor. */
  mergeEvidence(keepId: string, dropId: string): number {
    return this.db.tx(() => {
      this.canonicalizeObservations([keepId, dropId])
      this.seedEvidence(keepId)
      this.seedEvidence(dropId)
      const overlap = Number(this.db.get('SELECT COUNT(*) AS n FROM memory_evidence a JOIN memory_evidence b ON a.source_hash = b.source_hash WHERE a.memory_id = ? AND b.memory_id = ?', keepId, dropId)?.n ?? 0)
      this.db.run('INSERT OR IGNORE INTO memory_evidence (memory_id, source_hash) SELECT ?, source_hash FROM memory_evidence WHERE memory_id = ?', keepId, dropId)
      return overlap
    })
  }

  /** A new human assertion increases confidence (c ← c + 0.3·(1 − c)); reprocessing the same one does not. */
  confirm(memoryId: string, extra: { importance?: number; origin?: Origin } & EvidenceSource = {}): Memory {
    return this.db.tx(() => {
      this.get(memoryId) // Validate before any writes.
      this.seedEvidence(memoryId)
      // Reconsidering a claim without a new source is not corroboration, even after a real source established it.
      const fresh = extra.origin === 'inferred' && !extra.sourceMessageId ? false : this.recordEvidence(memoryId, extra)
      const m = this.get(memoryId) // A legacy duplicate may have been removed while normalizing its receipt.
      const rank: Record<Origin, number> = { inferred: 0, observed: 1, stated: 2, user_ui: 3 }
      const upgrade = extra.origin && rank[extra.origin] > rank[m.origin] ? extra.origin : undefined
      this.db.update('memories', memoryId, {
        importance: Math.max(m.importance, extra.importance ?? 0),
        evidence_count: m.evidenceCount + Number(fresh),
        confidence: fresh ? clamp(Math.max(m.confidence + 0.3 * (1 - m.confidence), upgrade === 'user_ui' ? 1 : upgrade === 'stated' ? .8 : upgrade === 'observed' ? .6 : 0)) : m.confidence,
        last_confirmed_at: fresh ? now() : m.lastConfirmedAt,
        updated_at: now(),
        origin: upgrade,
        evidence: upgrade ? extra.evidence ?? null : !m.evidence && extra.evidence ? extra.evidence : undefined,
        source: upgrade ? extra.source ?? m.source : undefined,
        source_message_id: upgrade ? extra.sourceMessageId ?? null : undefined,
      })
      this.changed()
      return this.get(memoryId)
    })
  }

  /** Something changed ("me mudé a Austin"): the old memory stays as history with an end date. */
  supersede(memoryId: string, input: RememberInput): Memory {
    const old = this.get(memoryId)
    const oldSubject = old.subjectId ? this.entities().find(e => e.id === old.subjectId) : undefined
    return this.db.tx(() => {
      // An agent's memory that changed is private again: sharing was decided for what it said before. Who knows one of
      // hers does not change, and what was sensitive stays sensitive.
      const next = this.remember({
        kind: old.kind,
        importance: old.importance,
        agentId: old.agentId,
        ...input,
        subject: input.subject === undefined && oldSubject ? { name: oldSubject.name, kind: oldSubject.kind, relation: oldSubject.relation ?? undefined } : input.subject,
        visibility: old.agentId ? 'private' : null,
        audience: old.audience,
        learnedBy: old.learnedBy ?? input.learnedBy,
        sensitive: input.sensitive ?? (old.sensitive ? true : undefined),
        sensitiveCategory: input.sensitiveCategory ?? old.sensitiveCategory,
        bank: Math.max(old.bank, bankLevel(input.bank)),
      })
      if (next.id === old.id) return next
      this.db.run('INSERT OR IGNORE INTO memory_categories (memory_id, category, updated_at) SELECT ?, category, ? FROM memory_categories WHERE memory_id = ?', next.id, now(), old.id)
      if (input.subject === undefined && old.subjectId && !next.subjectId) this.db.update('memories', next.id, { subject_id: old.subjectId })
      const ts = now()
      this.db.update('memories', old.id, { valid_to: ts, superseded_by: next.id, pinned: 0, updated_at: ts })
      this.vectors = undefined
      if (old.pinned) this.db.update('memories', next.id, { pinned: 1 })
      if (next.bank > old.bank) this.leaveShared(old, { wasShared: !old.agentId && !old.audience })
      this.replaceProfileFact(old, this.get(next.id))
      this.changed()
      return this.get(next.id)
    })
  }

  /** No longer true, but it was ("estaba de viaje hasta el viernes"). */
  expire(memoryId: string, at = now()) {
    this.db.tx(() => {
      const before = this.get(memoryId)
      this.db.update('memories', memoryId, { valid_to: at, updated_at: now() })
      this.replaceProfileFact(before, this.get(memoryId))
      this.vectors = undefined
      this.changed()
    })
  }

  update(memoryId: string, patch: MemoryPatch, provenance?: Pick<RememberInput, 'origin' | 'source' | 'evidence' | 'sourceMessageId' | 'saidAt'>): Memory {
    return this.db.tx(() => this.updateNow(memoryId, patch, provenance))
  }

  private updateNow(memoryId: string, patch: MemoryPatch, provenance?: Pick<RememberInput, 'origin' | 'source' | 'evidence' | 'sourceMessageId' | 'saidAt'>): Memory {
    const before = this.get(memoryId)
    if (patch.expectedUpdatedAt && patch.expectedUpdatedAt !== before.updatedAt) throw new UserError('El recuerdo cambió. Vuelve a abrirlo antes de guardar.', 409)
    if (patch.content) assertNoSecret(patch.content)
    if (provenance?.evidence) assertNoSecret(provenance.evidence)
    this.db.update('memories', memoryId, {
      content: patch.content?.trim() || undefined,
      kind: patch.kind && (MEMORY_KINDS as readonly string[]).includes(patch.kind) ? patch.kind : undefined,
      importance: Number.isFinite(Number(patch.importance)) ? Math.max(1, Math.min(5, Math.round(Number(patch.importance)))) : undefined,
      pinned: patch.pinned === undefined ? undefined : patch.pinned ? 1 : 0,
      valid_to: patch.validTo === undefined ? undefined : isoOrNull(patch.validTo),
      updated_at: new Date(Math.max(Date.now(), Date.parse(before.updatedAt) + 1)).toISOString(),
    })
    // A validity edit can bring an already embedded memory back after the live-vector cache dropped it.
    if (patch.validTo !== undefined) this.vectors = undefined
    if (patch.content && patch.content.trim() !== before.content) {
      this.embedBackoff.delete(memoryId)
      // The person corrected it in the app: that is now what they said. An agent's corrected memory is private
      // again: sharing was decided for what it said before.
      this.db.run("UPDATE memories SET embedding = NULL, embedding_model = NULL, origin = 'user_ui', confidence = 1, last_confirmed_at = ? WHERE id = ?", now(), memoryId)
      // The memory tool can correct spelling too; it is not the person editing Memoria. The changed claim gets
      // its own source atomically, never the confidence/receipts belonging to the old wording.
      const claimSource = provenance ?? { origin: 'user_ui' as const, source: 'user', saidAt: now() }
      const origin = claimSource.origin ?? 'inferred'
      this.db.update('memories', memoryId, { origin, confidence: origin === 'user_ui' ? 1 : origin === 'stated' ? .8 : origin === 'observed' ? .6 : .4, evidence_count: 1, evidence: claimSource.evidence ?? null, source: claimSource.source ?? null, source_message_id: claimSource.sourceMessageId ?? null })
      this.db.run('DELETE FROM memory_evidence WHERE memory_id=?', memoryId)
      this.recordEvidence(memoryId, { ...claimSource, origin })
      if (before.agentId) this.db.run("UPDATE memories SET visibility = 'private', share_with = '[]' WHERE id = ?", memoryId)
      // Rewritten, it carries what it carried and what the conversation of the rewrite read (services/bank-context.ts):
      // new words never take a mark away. Marked now, one an agent learned stays that agent's own, as a memory first
      // learned there does.
      const bank = Math.max(before.bank, bankCarried(this.db, sourceConversation(claimSource.source)))
      if (bank !== before.bank) this.db.run('UPDATE memories SET bank = ? WHERE id = ?', bank, memoryId)
      if (bank > before.bank && before.learnedBy && before.agentId !== before.learnedBy) this.db.run("UPDATE memories SET agent_id = ?, audience = NULL, visibility = 'private', share_with = '[]' WHERE id = ?", before.learnedBy, memoryId)
      // Corrected into something sensitive («ya no debe nada… debe 3000 al banco»): kept back from then on.
      const topic = before.sensitive ? undefined : sensitiveCategory(patch.content, patch.kind ?? before.kind)
      if (topic) this.db.run("UPDATE memories SET sensitivity = 'sensitive', sensitive_category = ? WHERE id = ?", topic, memoryId)
      // What it said before, and what it says now, leave what every agent reads.
      if (topic || bank > before.bank) (this.leaveShared(before, { wasShared: !before.agentId && !before.audience }), this.leaveShared({ id: memoryId, content: patch.content }))
      this.vectors = undefined
      this.embedSoon()
    }
    if (patch.content !== undefined || patch.kind !== undefined || patch.validTo !== undefined) this.replaceProfileFact(before, this.get(memoryId))
    this.changed()
    return this.get(memoryId)
  }

  /** Reinforcement comes from use that helped (reflection's used_memories), never from mere retrieval. */
  markUseful(ids: string[]) {
    for (const m of ids) if (typeof m === 'string') this.db.run('UPDATE memories SET useful_count = useful_count + 1 WHERE id = ?', m)
  }

  /**
   * Forgetting for real (docs/profundidad/03 A2): the row and its history go, and every place that repeats it is
   * cleaned — per-turn contexts, tool results and tool-call arguments, what agents passed each other (messages,
   * delegated tasks, results, boards, the broker's audit), episodes, summaries, frozen prompts, notebooks, skills,
   * notices, questions, checks, proposals, approvals, the Bitácora, people cards, briefs and the profile (one list:
   * memory/forget.ts). A delicate one also takes the lines that reword it. A tombstone (hashed words and delicate
   * cues) keeps a reflection already running from writing it back. Returns what was removed and what stays (her own
   * messages, which only she deletes): the agent and Memoria tell her exactly that, never more.
   */
  forget(memoryId: string): ForgetReport & { scrubbed: number } {
    const m = this.get(memoryId)
    const running = new Set(this.running?.() ?? [])
    const report = this.db.tx(() => {
      // Its history goes too: what it replaced said the same thing.
      // Every version back to the first one: a fact corrected twice is a chain of three (A -> B -> C), and the oldest
      // one said the same thing too.
      const chain = [m]
      const seen = new Set([memoryId])
      for (let i = 0; i < chain.length; i++) {
        for (const older of this.db.all('SELECT * FROM memories WHERE superseded_by = ?', chain[i].id).map(toMemory)) {
          if (seen.has(older.id)) continue
          seen.add(older.id)
          chain.push(older)
        }
      }
      let total: ForgetReport | undefined
      for (const x of chain) {
        const delicate = x.sensitive || !!sensitiveCategory(x.content, x.kind)
        const subject = x.subjectId ? this.entities().find(e => e.id === x.subjectId) : undefined
        const displayed = memoryText(x.content, subject)
        this.tombstone(x.content, delicate)
        this.db.run('DELETE FROM memories WHERE id = ?', x.id)
        const target = { id: x.id, content: x.content, sensitive: delicate }
        const hooks: ScrubHooks = { scrubMore: this.scrubMore, running: (c) => running.has(c), pending: this.pendingSteps, withdrew: this.noteWithdrawn, shown: this.noteShown }
        let r = scrubMemory(this.db, target, hooks)
        this.owe(running, target, hooks)
        // The deterministic projection changes grammatical person. Scrub that exact form too; word overlap
        // alone does not relate «Nació» to «Naciste», and snapshots may not carry the source memory ID.
        if (normalize(displayed) !== normalize(x.content)) {
          const projected = { ...target, content: displayed }
          this.tombstone(displayed, delicate)
          const derived = scrubMemory(this.db, projected, hooks)
          r = mergeReports(r, { ...derived, memories: 0 })
          this.owe(running, projected, hooks)
        }
        total = total ? mergeReports(total, r) : r
      }
      this.db.run('UPDATE memories SET superseded_by = NULL WHERE superseded_by = ?', memoryId)
      return total!
    })
    this.deferReasoning(report)
    if (report.removed.profile) this.db.setSetting('memory.profileDirty', true)
    this.vectors = undefined
    this.changed()
    this.tellWithdrawn()
    try {
      this.onTurnScrub?.([...running])
    } catch {}
    try {
      this.afterForget?.()
    } catch {}
    return { ...report, scrubbed: report.places }
  }

  /** A tombstone (hashed words, and hashed delicate cues): a reflection already running does not write it back. */
  private tombstone(content: string, delicate: boolean) {
    this.db.run(
      'INSERT INTO memory_tombstones (hash, created_at, terms, cues) VALUES (?, ?, ?, ?) ON CONFLICT(hash) DO UPDATE SET created_at = excluded.created_at, terms = excluded.terms, cues = excluded.cues',
      sha256(normalize(content)),
      now(),
      JSON.stringify(hashedTerms(content)),
      delicate ? JSON.stringify(hashedCues(content)) : null,
    )
  }

  /** The same scrub is owed to every conversation in a turn now: it runs again when that turn ends (settleTurn). */
  private owe(running: Set<string>, target: { id: string; content: string; sensitive: boolean }, hooks: ScrubHooks, cues: string[] = []) {
    for (const c of running) {
      const owed = this.owed.get(c) ?? { scrubs: [], cues: [] }
      owed.scrubs.push({ target, hooks: { ...hooks, running: undefined } })
      owed.cues = [...new Set([...owed.cues, ...cues])]
      this.owed.set(c, owed)
    }
  }

  /** Reasoning blocks of a running turn wait for its end; their messages are noted (numbers only) for a restart too. */
  private deferReasoning(report: ForgetReport) {
    if (!report.deferred?.length) return
    const pending = this.db.setting<{ conversationId: string; seq: number }[]>('forget.pendingReasoning', [])
    const seen = new Set(pending.map((p) => p.seq))
    this.db.setSetting('forget.pendingReasoning', [...pending, ...report.deferred.filter((d) => !seen.has(d.seq))])
    this.pendingReasoning = true
  }

  /** Applies any in-turn owed memory/topic scrubs to serialized `TaskProgress` JSON before persistence or emission. */
  scrubProgress(conversationId: string, progressJson: string): string {
    const owed = this.owed.get(conversationId)
    if (!owed?.scrubs.length || !progressJson) return progressJson
    let cur = progressJson
    for (const s of owed.scrubs) {
      const next = scrubTaskProgress(cur, s.target, s.hooks.topic?.says)
      if (next !== undefined) cur = next
    }
    return cur
  }

  /**
   * A turn ended (app.ts, run.finished): what a forget owed it runs now — the same scrub again (what the agent wrote
   * in that turn after the forget: its tool calls, results, reasoning) and the reasoning blocks it kept for the turn.
   * Without a conversation (Faro starting): the reasoning blocks of turns cut by a restart.
   */
  settleTurn(conversationId?: string): number {
    let n = 0
    const owed = conversationId ? this.owed.get(conversationId) : undefined
    if (conversationId) this.owed.delete(conversationId)
    if (owed?.scrubs.length) {
      this.db.tx(() => {
        for (const { target, hooks } of owed.scrubs) n += scrubMemory(this.db, target, hooks).places
      })
      this.tellWithdrawn()
    }
    if (!this.pendingReasoning) {
      if (n) this.settled()
      return n
    }
    const pending = this.db.setting<{ conversationId: string; seq: number }[]>('forget.pendingReasoning', [])
    const due = pending.filter((p) => !conversationId || p.conversationId === conversationId)
    if (due.length) {
      n += dropMetaReasoning(this.db, due.map((p) => p.seq))
      this.db.setSetting('forget.pendingReasoning', pending.filter((p) => !due.includes(p)))
    }
    this.pendingReasoning = pending.length > due.length
    if (n) {
      this.changed()
      this.settled()
    }
    return n
  }

  /**
   * The questions the last forget withdrew, told as they are now (written, or not if it failed: either way, true); and
   * what it cleaned on the screens.
   */
  private tellWithdrawn() {
    if (this.shown.size) {
      const rows = Object.fromEntries([...this.shown].map(([table, keys]) => [table, [...keys]]))
      this.shown.clear()
      try {
        this.screensChanged?.(rows)
      } catch {}
    }
    if (!this.withdrawn.size) return
    const ids = [...this.withdrawn]
    this.withdrawn.clear()
    try {
      this.asksWithdrawn?.(ids)
    } catch {}
  }

  private settled() {
    try {
      this.afterSettle?.()
    } catch {}
  }

  /**
   * She asks, in her chat, to forget something delicate she told («Olvida lo del tiroides y la medicación. No quiero
   * que quede guardado en ningún sitio»), whether or not it ever became a memory (docs/profundidad, second round):
   * handled here, in code, before the agent reads her message. Every memory that says it is forgotten (any owner: no
   * agent needs to be asked), every derived place is cleaned (episodes and their rewordings, tool calls and results,
   * reasoning, chat titles Faro wrote, notices, checks…), a tombstone keeps a reflection from writing it back, and the
   * same is done again when this turn ends. Returns what the agent is told (forgotNote: the truthful summary, what not
   * to do), or undefined when her words are no such request about a delicate topic.
   */
  forgetAsked(conversationId: string, text: string, opts: { exceptSeq?: number; at?: Date } = {}): { report: ForgetReport; summary: string; note: string[] } | undefined {
    if (!asksToForget(text)) return undefined
    const topic: Topic | undefined = forgetTopic(this.db, conversationId, text, opts)
    if (!topic) return undefined
    const t = topicSayer(topic)
    // Every memory that says it, whoever keeps it.
    const ids = this.db
      .all<{ id: string; content: string }>('SELECT id, content FROM memories WHERE superseded_by IS NULL')
      .filter((m) => t.maybe(m.content) && m.content.split('\n').some(t.says))
      .map((m) => m.id)
    let report = emptyReport()
    for (const memoryId of ids) {
      try {
        report = mergeReports(report, this.forget(memoryId))
      } catch {}
    }
    const running = new Set([...(this.running?.() ?? []), conversationId])
    const target = { id: topic.id, content: topic.sentences.join('\n'), sensitive: true }
    const hooks: ScrubHooks = { scrubMore: this.scrubMore, running: (c) => running.has(c), pending: this.pendingSteps, withdrew: this.noteWithdrawn, shown: this.noteShown, topic: { says: t.says, maybe: t.maybe, episodes: { conversations: topic.conversations, rewords: t.rewords } } }
    const r = this.db.tx(() => {
      for (const sentence of topic.sentences) this.tombstone(sentence, true)
      // And its topic's stand-in («Habló de salud»): an episode a reflection is writing now does not keep even that.
      for (const c of new Set(topic.sentences.flatMap((x) => sensitiveTopics(x)))) this.tombstone(CATEGORY_LABEL[c], true)
      return scrubMemory(this.db, target, hooks)
    })
    report = mergeReports(report, { ...r, memories: 0 })
    this.deferReasoning(r)
    this.owe(running, target, hooks, topic.cues)
    try {
      this.onTurnScrub?.([...running])
    } catch {}
    if (report.removed.profile) this.db.setSetting('memory.profileDirty', true)
    this.vectors = undefined
    this.changed()
    this.tellWithdrawn()
    try {
      this.onTurnScrub?.([...running])
    } catch {}
    try {
      this.afterForget?.()
    } catch {}
    const summary = forgetSummary(report, { topic: true })
    return { report, summary, note: forgotNote(summary) }
  }

  /**
   * In the turn where she asked to forget a delicate topic, nothing of it is written down or passed on again: no check,
   * task, reminder, memory or notice about it, no message or job for another agent (Faro already cleaned theirs), no
   * search for it (it is gone). Returns why, for the agent, or undefined.
   */
  forgottenClash(conversationId: string, toolName: string, args: unknown): string | undefined {
    const owed = this.owed.get(conversationId)
    if (!owed?.cues.length) return undefined
    const text = JSON.stringify(args ?? {})
    const about = sensitiveCues(text).some((c) => owed.cues.includes(c))
    const deleting = /\b(borr|olvid|elimin|suprim|delet|forget)\w*/i.test(text)
    if (/^(memory_search|memory_about)$/.test(toolName) && about) return 'Ya está olvidado: Faro lo quitó en código de la memoria y de todas partes. No lo busques; díselo con lo que te dijo Faro.'
    if (/^(plan_check|task_schedule|reminder_create|calendar_create_event|memory_remember|notify_user|ask_person)$/.test(toolName) && (about || deleting)) return 'No: tu persona acaba de pedir que esto se olvide. No te apuntes revisiones, tareas ni avisos sobre ello; Faro ya lo quitó de todas partes, también de tus otros agentes.'
    if (/^(agent_|board_post)/.test(toolName) && (about || deleting)) return 'No hace falta: Faro ya lo quitó en código de la memoria de todos tus agentes, sin que nadie tenga que repetirlo. No se lo cuentes ni se lo pidas a otro agente.'
    return undefined
  }

  // ── Search and recall ──

  /**
   * `agentId`: what that agent sees on its own; `owner`: exactly whose (null = the person's). `bank`: only what carries
   * at most `upTo` of her bank data, or more than `over` (recall fills its places with the first, and counts the rest).
   */
  search(text: string, opts: { agentId?: string; owner?: string | null; limit?: number; bank?: { upTo?: number; over?: number } } = {}): Memory[] {
    const q = ftsQuery(text)
    if (!q) return []
    const v = opts.agentId ? this.visibleTo(opts.agentId, 'm') : undefined
    const owner = opts.owner !== undefined ? 'AND m.agent_id IS ?' : ''
    const bank = [...(opts.bank?.upTo !== undefined ? [['<=', opts.bank.upTo] as const] : []), ...(opts.bank?.over !== undefined ? [['>', opts.bank.over] as const] : [])]
    const rows = this.db.all(
      `SELECT m.*, bm25(memories_fts) AS score FROM memories_fts f JOIN memories m ON m.rowid = f.rowid
       WHERE memories_fts MATCH ? AND ${this.live('m')} ${v ? `AND ${v.sql}` : ''} ${owner} ${bank.map(([op]) => `AND m.bank ${op} ?`).join(' ')}
       ORDER BY bm25(memories_fts) LIMIT ?`,
      q,
      now(),
      ...(v?.params ?? []),
      ...(opts.owner !== undefined ? [opts.owner] : []),
      ...bank.map(([, n]) => n),
      opts.limit ?? 10,
    )
    return this.bankKnown(opts.agentId, rows.map(toMemory).filter(m => !opts.agentId || safeStoredMemory(m)))
  }

  /** Exact cosine over in-memory vectors (same embedding model only). `remote`: as for queryVector. */
  private async semantic(text: string, limit: number, signal?: AbortSignal, scope: { agentId?: string; owner?: string | null } = {}, remote = true): Promise<Map<string, number>> {
    const q = await this.queryVector(text, signal, remote)
    const out = new Map<string, number>()
    if (!q) return out
    const scored: [string, number][] = []
    for (const [mid, v] of this.vectorMap(q.model)) {
      const c = cosine(q.vector, v)
      if (c >= 0.5) scored.push([mid, c])
    }
    scored.sort((a, b) => b[1] - a[1])
    // The top is taken among what the asking agent may read and is true now: another agent's private memories, or one
    // that expired since the map was loaded, never take a place from the ones that count.
    const v = scope.agentId ? this.visibleTo(scope.agentId) : undefined
    for (let at = 0; at < scored.length && out.size < limit; at += 50) {
      const batch = scored.slice(at, at + 50)
      const ok = new Set(
        this.db
          .all<{ id: string }>(
            `SELECT id FROM memories WHERE id IN (${batch.map(() => '?').join(',')}) AND ${this.live()} ${v ? `AND ${v.sql}` : ''} ${scope.owner !== undefined ? 'AND agent_id IS ?' : ''}`,
            ...batch.map(([mid]) => mid),
            now(),
            ...(v?.params ?? []),
            ...(scope.owner !== undefined ? [scope.owner] : []),
          )
          .map((r) => r.id),
      )
      for (const [mid, c] of batch) if (ok.has(mid) && out.size < limit) out.set(mid, c)
    }
    return out
  }

  /**
   * Recall for a new message. Candidates are FTS top-20 ∪ semantic top-20 (cos ≥ 0.50), minus what is not
   * true now, what the prompt already carries, and what was recalled earlier in the window. Score:
   *   R = max(clamp((cos − 0.50)/0.30), lexical coverage)
   *   S = R · (0.5 + 0.2·I + 0.2·C + 0.1·A) · T
   * A memory enters if R ≥ 0.35 and S ≥ 0.30; MMR (λ = 0.7) picks at most 5 within ~350 tokens.
   */
  async recall(text: string, agentId: string, options: number | RecallOptions = {}): Promise<Memory[]> {
    const opts: RecallOptions = typeof options === 'number' ? { limit: options } : options
    const limit = Math.min(opts.limit ?? 5, 5)
    if (isTrivial(text) || opts.signal?.aborted) return []
    const exclude = new Set(opts.exclude ?? [])
    // Text that stays on the Mac (an incognito chat, an agent on a local model, a conversation that read her bank data)
    // is searched by meaning only with an embedder on the Mac; otherwise by words.
    const semantic = await this.semantic(text.slice(0, 2000), 20, opts.signal, { agentId }, opts.remote !== false && this.remoteOk(agentId))
    if (opts.signal?.aborted) return []
    // The person may have corrected, forgotten or restricted a memory while the embedder answered. Read the
    // lexical candidates and every semantic row now, after the last await, under their current scope and validity.
    const query = terms(text).slice(0, 24)
    const known = query.filter((q) => this.db.get('SELECT 1 FROM memories_fts WHERE memories_fts MATCH ? LIMIT 1', `"${q}"*`)).length
    const snapshotTerms = opts.snapshotText ? terms(opts.snapshotText) : []
    // What carries more of her bank data than this turn may take in never takes a place from what it may: it is looked
    // up apart, only to say how many there were (`held`).
    const cap = opts.bank === undefined ? undefined : bankLevel(opts.bank)
    const lexical = this.search(text, { agentId, limit: 20, ...(cap === undefined ? {} : { bank: { upTo: cap } }) })
    const candidates = new Map<string, Memory>(lexical.map((m) => [m.id, m]))
    if (cap !== undefined && cap < 2 && opts.held) for (const m of this.search(text, { agentId, limit: 20, bank: { over: cap } })) candidates.set(m.id, m)
    const missing = [...semantic.keys()].filter((k) => !candidates.has(k))
    if (missing.length) {
      const v = this.visibleTo(agentId)
      for (const r of this.db.all(`SELECT * FROM memories WHERE id IN (${missing.map(() => '?').join(',')}) AND ${this.live()} AND ${v.sql}`, ...missing, now(), ...v.params)) {
        candidates.set(r.id, toMemory(r))
      }
    }
    const scored: { memory: Memory; r: number; s: number; terms: string[] }[] = []
    const away: typeof scored = []
    for (const m of candidates.values()) {
      if (!safeStoredMemory(m)) continue
      if (exclude.has(m.id)) continue
      const mt = terms(m.content)
      if (snapshotTerms.length && containedIn(mt, snapshotTerms) >= 0.8) continue
      const cos = semantic.get(m.id)
      const semanticR = cos === undefined ? 0 : clamp((cos - 0.5) / 0.3)
      const r = Math.max(semanticR, lexicalCoverage(query, mt, known))
      if (r < 0.35) continue
      // Sensitive memories need a run and an agent that may know them, and strong evidence: the strict lexical
      // measure, or a close meaning.
      if (m.sensitive && (!this.mayKnowSensitive(agentId, m, !!opts.sensitive) || Math.max(semanticR, lexicalCoverage(query, mt)) < 0.6)) continue
      const i = (m.importance - 1) / 4
      const a = Math.min(1, Math.log(1 + m.usefulCount) / Math.log(10))
      const d = ageDays(m.lastConfirmedAt ?? m.updatedAt)
      const t = m.volatility === 'volatile' ? Math.exp(-d / 14) : m.volatility === 'slow' ? Math.exp(-d / 180) : 1
      const s = r * (0.5 + 0.2 * i + 0.2 * m.confidence + 0.1 * a) * t
      if (s >= 0.3) (cap !== undefined && m.bank > cap ? away : scored).push({ memory: m, r, s, terms: mt })
    }
    opts.held?.push(...away.sort((a, b) => b.s - a.s).slice(0, limit).map((x) => x.memory))
    // Maximal marginal relevance: relevant, but not five ways of saying the same thing.
    const vectors = this.vectors?.map
    const sim = (x: (typeof scored)[number], y: (typeof scored)[number]) => {
      const a = vectors?.get(x.memory.id)
      const b = vectors?.get(y.memory.id)
      return a && b ? cosine(a, b) : jaccard(x.terms, y.terms)
    }
    const picked: typeof scored = []
    let tokens = 0
    const budget = opts.budgetTokens ?? 350
    const pool = scored.sort((a, b) => b.s - a.s)
    while (pool.length && picked.length < limit) {
      let best = 0
      let bestScore = -Infinity
      pool.forEach((c, k) => {
        const redundancy = picked.length ? Math.max(...picked.map((p) => sim(c, p))) : 0
        const mmr = 0.7 * c.s - 0.3 * redundancy
        if (mmr > bestScore) (bestScore = mmr), (best = k)
      })
      const [chosen] = pool.splice(best, 1)
      const cost = Math.ceil(chosen!.memory.content.length / 4) + 12
      if (tokens + cost > budget) continue
      tokens += cost
      picked.push(chosen!)
    }
    const ts = now()
    for (const p of picked) this.db.run('UPDATE memories SET use_count = use_count + 1, last_used_at = ? WHERE id = ?', ts, p.memory.id)
    const out = picked.map((p) => p.memory)
    // The few delicate things that decide how to help her are in view in every clean chat, not by lexical luck: a
    // delicate memory has no vector when the main agent's provider does no embeddings (docs/profundidad/03 M5).
    if (opts.sensitive) for (const m of this.essentials(agentId, [...exclude, ...out.map((x) => x.id)], cap)) out.push({ ...m, essential: true })
    return this.bankKnown(agentId, out)
  }

  /**
   * Delicate memories this agent may know that matter in every conversation (importance ≥ 4: a diagnosis, a debt
   * that limits what to buy), at most 3, newest first. Only for a clean chat (recall's `sensitive`), once per window.
   * One that carries her bank data only for an agent she lets receive it, in a turn that may take in that much (`bank`):
   * it enters every turn whatever its topic, so where it may not it is not even named (recall names it when it is related).
   */
  essentials(agentId: string, exclude: Iterable<string> = [], bank = 2): Memory[] {
    const skip = new Set(exclude)
    const v = this.visibleTo(agentId)
    return this.db
      .all(`SELECT * FROM memories WHERE ${this.live()} AND sensitivity = 'sensitive' AND bank <= ? AND importance >= 4 AND ${v.sql} ORDER BY importance DESC, COALESCE(last_confirmed_at, updated_at) DESC LIMIT 20`, now(), Math.min(bankLevel(bank), bankAccess(this.db, agentId)), ...v.params)
      .map(toMemory)
      .filter((m) => safeStoredMemory(m) && !skip.has(m.id) && m.content.length <= 300 && this.mayKnowSensitive(agentId, m, true))
      .slice(0, 3)
  }

  /**
   * An agent's own rules for its work with her («nada de más de 50 € sin preguntarme», «los pedidos, los sábados»):
   * its own instructions, preferences and routines, never delicate, at most 8. They go in its frozen prompt, so they
   * hold in every chat and every task it is given, not only when a recall happens to find them (M4). `bank`: what the
   * conversation carries of her bank data; a rule that carries more, or more than she lets this agent receive, waits
   * for one that does (services/bank-context.ts).
   */
  rules(agentId: string, limit = 8, bank = 0): Memory[] {
    return this.db
      .all(
        `SELECT * FROM memories WHERE ${this.live()} AND agent_id = ? AND pinned = 0 AND sensitivity != 'sensitive' AND bank <= ? AND kind IN ('instruction', 'preference', 'routine') AND importance >= 3
         ORDER BY importance DESC, updated_at DESC LIMIT ?`,
        now(),
        agentId,
        Math.min(bankLevel(bank), bankAccess(this.db, agentId)),
        limit,
      )
      .map(toMemory).filter(safeStoredMemory)
  }

  /**
   * An agent is let go (docs/profundidad/03 M7): what it learned of her is handed to the main agent (`pass`: its own
   * memories become hers for the main agent only, and its conversations' episodes the main agent's) or forgotten
   * (`forget`). Either way nothing stays kept for an agent that no longer exists, and her memories kept for a set that
   * named it no longer name it. Returns how many memories it touched.
   */
  handOver(agentId: string, mode: 'pass' | 'forget', mainId: string | null): number {
    const own = this.db.all<{ id: string }>('SELECT id FROM memories WHERE agent_id = ? AND archived = 0', agentId).map((r) => r.id)
    let n = 0
    if (mode === 'forget') {
      for (const memoryId of own) {
        try {
          this.forget(memoryId)
          n++
        } catch {}
      }
      const episodes = this.db.all<{ id: string }>('SELECT id FROM episodes WHERE agent_id = ?', agentId).map((r) => r.id)
      if (episodes.length) this.db.tx(() => forgetEpisodeRows(this.db, episodes))
    } else if (mainId) {
      this.db.tx(() => {
        n += Number(this.db.run("UPDATE memories SET agent_id = NULL, audience = ?, visibility = NULL, share_with = '[]', updated_at = ? WHERE agent_id = ?", JSON.stringify([mainId]), now(), agentId).changes ?? 0)
        this.db.run('UPDATE episodes SET agent_id = ? WHERE agent_id = ?', mainId, agentId)
      })
    }
    // Hers, kept for a set that named it: the set without it (the main agent when nobody else is left).
    for (const r of this.db.all<{ id: string; audience: string }>('SELECT id, audience FROM memories WHERE audience IS NOT NULL')) {
      const list = parseJson<string[]>(r.audience, [])
      if (!list.includes(agentId)) continue
      const rest = list.filter((x) => x !== agentId)
      this.db.run('UPDATE memories SET audience = ? WHERE id = ?', JSON.stringify(rest.length ? rest : mainId ? [mainId] : []), r.id)
      n++
    }
    this.changed()
    return n
  }

  /**
   * Hybrid search for the memory_search tool and the UI. `remote: false` (an incognito chat) searches by meaning only
   * with an embedder on the Mac, and otherwise by words.
   */
  async find(text: string, agentId?: string, limit = 10, owner?: string | null, opts: { remote?: boolean; forModel?: boolean } = {}): Promise<Memory[]> {
    const semantic = await this.semantic(text, limit, undefined, { agentId, owner }, opts.remote !== false && this.remoteOk(agentId))
    // Search only after the remote work: a result captured before it may no longer exist or belong to this reader.
    const lexical = this.search(text, { agentId, limit, owner })
    const seen = new Set(lexical.map((m) => m.id))
    const extra = [...semantic.keys()].filter((k) => !seen.has(k))
    const v = agentId ? this.visibleTo(agentId) : undefined
    const more = extra.length
      ? this.db
          .all(
            `SELECT * FROM memories WHERE id IN (${extra.map(() => '?').join(',')}) AND ${this.live()} ${v ? `AND ${v.sql}` : ''} ${owner !== undefined ? 'AND agent_id IS ?' : ''}`,
            ...extra,
            now(),
            ...(v?.params ?? []),
            ...(owner !== undefined ? [owner] : []),
          )
          .map(toMemory)
          .sort((a, b) => semantic.get(b.id)! - semantic.get(a.id)!)
      : []
    return this.bankKnown(agentId, [...lexical, ...more].filter(m => !(opts.forModel ?? !!agentId) || safeStoredMemory(m)).slice(0, limit))
  }

  /**
   * Pinned memories: the only ones that belong in the stable part of every prompt. `bank`: as for rules(), one that
   * carries more of her bank data than the conversation, or than she lets this agent receive, waits for one that does.
   */
  core(agentId: string, limit = 20, bank = 0): Memory[] {
    const v = this.visibleTo(agentId)
    return this.db
      .all(`SELECT * FROM memories WHERE ${this.live()} AND pinned = 1 AND sensitivity != 'sensitive' AND bank <= ? AND ${v.sql} ORDER BY updated_at DESC LIMIT ?`, now(), Math.min(bankLevel(bank), bankAccess(this.db, agentId)), ...v.params, limit)
      .map(toMemory).filter(safeStoredMemory)
  }

  // ── Episodes: what happened in each stretch of conversation, searchable by date ──

  /**
   * An episode follows the rule of what it tells (docs/profundidad/03 A1): sensitive when a memory learned from its
   * stretch is, or when its own words touch a delicate topic. Then only the agents that may know that topic, in a run
   * that may know delicate things, ever read it.
   */
  addEpisode(input: {
    conversationId: string
    agentId: string
    title: string
    summary: string
    openLoops?: string[]
    fromSeq: number
    toSeq: number
    startedAt: string
    endedAt: string
    memoryIds?: string[]
    sensitive?: boolean
    sensitiveCategory?: string | null
  }): Episode | undefined {
    // What she asked to forget does not come back through an episode a reflection was already writing: its lines go
    // (a stretch that began after the forget is hers to tell again).
    const gone = (line: string) => this.tombstoned(line, { saidAt: input.startedAt })
    const rawTitle = input.title?.trim().slice(0, 160)
    const title = rawTitle && gone(rawTitle) ? 'Conversación' : rawTitle
    const summary = input.summary
      ?.split('\n')
      .filter((l) => !l.trim() || !gone(l))
      .join('\n')
      .trim()
      .slice(0, 2000)
    if (!title || !summary || detectStoredSecret(`${title}\n${summary}`)) return undefined
    const loops = (input.openLoops ?? []).filter((x) => typeof x === 'string' && x.trim() && !gone(x) && !detectStoredSecret(x) && !sensitiveCategory(x)).slice(0, 8)
    const memoryIds = [...new Set((input.memoryIds ?? []).filter((x) => typeof x === 'string'))]
    const fromFacts = memoryIds.length
      ? this.db.get<{ c: string | null }>(`SELECT COALESCE(sensitive_category, 'otro') AS c FROM memories WHERE sensitivity = 'sensitive' AND id IN (${memoryIds.map(() => '?').join(',')}) LIMIT 1`, ...memoryIds)?.c
      : undefined
    const topic = sensitiveCategory(`${title}\n${summary}\n${loops.join('\n')}`)
    const sensitive = !!input.sensitive || !!fromFacts || !!topic
    const category = sensitive ? (isCategory(input.sensitiveCategory) ? input.sensitiveCategory : isCategory(fromFacts) ? fromFacts : (topic ?? 'otro')) : null
    const episodeId = id('epi')
    this.db.insert('episodes', {
      id: episodeId,
      conversation_id: input.conversationId,
      agent_id: input.agentId,
      title,
      summary,
      open_loops: JSON.stringify(loops),
      from_seq: input.fromSeq,
      to_seq: input.toSeq,
      started_at: input.startedAt,
      ended_at: input.endedAt,
      created_at: now(),
      sensitivity: sensitive ? 'sensitive' : 'normal',
      sensitive_category: category,
      memory_ids: JSON.stringify(memoryIds),
    })
    return toEpisode(this.db.get('SELECT * FROM episodes WHERE id = ?', episodeId))
  }

  /** Whether an agent may read an episode: the same rule as a memory of hers learned by the agent of that conversation. */
  mayKnowEpisode(agent: string | Reader, e: Pick<Episode, 'sensitive' | 'sensitiveCategory' | 'agentId' | 'conversationId'>, clean: boolean): boolean {
    // What it tells carries what its conversation read of her bank data (services/bank-context.ts).
    return this.mayKnowSensitive(agent, { sensitive: e.sensitive, sensitiveCategory: e.sensitiveCategory, audience: null, agentId: null, learnedBy: e.agentId, conversationId: e.conversationId, bank: bankCarried(this.db, e.conversationId) }, clean)
  }

  /**
   * `tainted`: the conversation behind the episode read untrusted content, so its summary may carry an injection.
   * `agentId`: only that agent's own conversations (an agent never reads what the person told another one), and a
   * sensitive one only in a run that may know it (`clean`, this run: a chat with her that read nothing untrusted).
   * Without `agentId` (Memoria, her own app), all of them.
   */
  searchEpisodes(text: string, opts: { limit?: number; excludeConversation?: string; trustedOnly?: boolean; agentId?: string; clean?: boolean } = {}): (Episode & { relevance: number; tainted: boolean })[] {
    const q = ftsQuery(text)
    if (!q) return []
    const query = terms(text)
    const limit = opts.limit ?? 10
    return this.db
      .all(
        `SELECT e.*, c.tainted AS conversation_tainted FROM episodes_fts f JOIN episodes e ON e.rowid = f.rowid JOIN conversations c ON c.id = e.conversation_id
         WHERE episodes_fts MATCH ? AND e.conversation_id IS NOT ? ${opts.trustedOnly ? 'AND c.tainted = 0' : ''} ${opts.agentId ? 'AND e.agent_id = ?' : ''} ORDER BY bm25(episodes_fts) LIMIT ?`,
        q,
        opts.excludeConversation ?? null,
        ...(opts.agentId ? [opts.agentId] : []),
        opts.agentId ? limit * 3 : limit,
      )
      .map((r) => ({ ...toEpisode(r, !!opts.agentId), relevance: lexicalCoverage(query, terms(`${r.title} ${r.summary}`)), tainted: !!r.conversation_tainted }))
      .filter((e) => !opts.agentId || this.mayKnowEpisode(opts.agentId, e, !!opts.clean))
      .slice(0, limit)
  }

  /**
   * At most one past conversation, and only when it clearly matches (R ≥ 0.6). `clean`: this run may know delicate
   * things (by default: the conversation is a chat with her that read nothing untrusted).
   */
  recallEpisode(text: string, conversationId: string, agentId?: string, opts: { clean?: boolean } = {}): Episode | undefined {
    if (isTrivial(text)) return undefined
    const clean = opts.clean ?? !!this.db.get("SELECT 1 FROM conversations WHERE id = ? AND kind = 'chat' AND tainted = 0", conversationId)
    const best = this.searchEpisodes(text, { limit: 5, excludeConversation: conversationId, trustedOnly: true, agentId, clean }).sort((a, b) => b.relevance - a.relevance)[0]
    return best && best.relevance >= 0.6 ? best : undefined
  }

  episodes(limit = 50): Episode[] {
    return this.db.all('SELECT * FROM episodes ORDER BY ended_at DESC LIMIT ?', limit).map(r => toEpisode(r, false))
  }

  /** Open loops from recent episodes, for the morning brief (which shows on a lock screen: nothing delicate or bank-exposed). */
  openLoops(days = 7): { loop: string; episode: Episode }[] {
    const since = new Date(Date.now() - days * 86_400_000).toISOString()
    return this.db
      .all(
        `SELECT e.* FROM episodes e
         JOIN conversations c ON c.id = e.conversation_id
         WHERE e.ended_at >= ? AND e.sensitivity != 'sensitive' AND c.incognito = 0 AND c.bank = 0
         ORDER BY e.ended_at DESC LIMIT 50`,
        since,
      )
      .map(r => toEpisode(r))
      .flatMap((e) => e.openLoops.map((loop) => ({ loop, episode: e })))
  }

  // ── People and places ──

  categoryOverrides(): Record<string, MemoryCategory> {
    return Object.fromEntries(this.db.all<{ memory_id: string; category: string }>('SELECT memory_id, category FROM memory_categories').filter(r => isMemoryCategory(r.category)).map(r => [r.memory_id, r.category as MemoryCategory]))
  }

  private aliasesFor(subject: { name?: string; relation?: string; aliases?: string[] }): string[] {
    const out = new Set<string>()
    for (const raw of [subject.name, subject.relation, ...(subject.aliases ?? [])]) {
      if (typeof raw !== 'string' || !raw.trim()) continue
      const n = normalize(raw).replace(POSSESSIVE, '')
      if (n) out.add(n)
    }
    return [...out]
  }

  findEntity(name: string, kind?: string): Entity | undefined {
    const wanted = normalize(name).replace(POSSESSIVE, '')
    if (!wanted) return undefined
    for (const r of this.db.all('SELECT * FROM entities ORDER BY updated_at DESC')) {
      const e = toEntity(r)
      if (kind && entityKind(e) !== kind) continue
      const names = [normalize(e.name), ...(e.relation ? [normalize(e.relation)] : []), ...e.aliases.map(normalize)]
      if (names.includes(wanted)) return e
    }
    return undefined
  }

  /** Links a subject ("Ana", "mi hermana") to one card; a relation alone joins the card with that relation. */
  linkEntity(subject: { name?: string; relation?: string; kind?: string; aliases?: string[] }): Entity | undefined {
    const names = this.aliasesFor(subject)
    if (!names.length) return undefined
    const name = subject.name?.trim()
    const kind = entityKind(subject)
    let found: Entity | undefined
    if (name) found = this.findEntity(name, subject.kind ? kind : undefined)
    // A company and a person may share a name; an explicit different type does not merge their identities.
    if (found && subject.kind && entityKind(found) !== kind) found = undefined
    if (!found && subject.relation) {
      const byRelation = this.findEntity(subject.relation, subject.kind ? kind : undefined)
      // "mi hermana" may be a second sister: only join a card that has no other proper name.
      if (byRelation && (!subject.kind || entityKind(byRelation) === kind) && (!name || normalize(byRelation.name) === normalize(subject.relation) || byRelation.aliases.map(normalize).includes(normalize(name)))) found = byRelation
    }
    const ts = now()
    if (found) {
      const aliases = [...new Set([...found.aliases, ...names])]
      const betterName = name && normalize(found.name) === normalize(found.relation ?? '') ? name : found.name
      this.db.update('entities', found.id, { aliases: JSON.stringify(aliases), relation: found.relation ?? subject.relation ?? undefined, name: betterName, updated_at: ts })
      return toEntity(this.db.get('SELECT * FROM entities WHERE id = ?', found.id))
    }
    const entityId = id('ent')
    this.db.insert('entities', {
      id: entityId,
      kind,
      name: name || subject.relation || names[0]!,
      aliases: JSON.stringify(names),
      relation: subject.relation?.trim() || null,
      created_at: ts,
      updated_at: ts,
    })
    return toEntity(this.db.get('SELECT * FROM entities WHERE id = ?', entityId))
  }

  entities(): Entity[] {
    return this.db.all('SELECT * FROM entities ORDER BY name').map(toEntity)
  }

  /** A card: who or what it is, facts true now (with date and origin), what was true before, and episodes. */
  /**
   * With `agentId`, the card as that agent may see it: its own memories and, by its memory_access, the person's;
   * only its own conversations; and the person's people cards only with full access. Without it (the app), all.
   * For an agent, the card lists only conversations that read nothing untrusted (a title written from a web page is
   * not something to hand the model as fact: docs/profundidad/03 M3), and a delicate one only when `clean`.
   */
  about(name: string, agentId?: string, opts: { clean?: boolean } = {}): { entity?: Entity; facts: Memory[]; past: Memory[]; episodes: (Episode & { tainted?: boolean })[] } {
    const v = agentId ? this.visibleTo(agentId) : undefined
    const cards = !agentId || this.seesPersonMemories(agentId)
    const entity = cards ? this.findEntity(name) : undefined
    const nowIso = now()
    let facts: Memory[] = []
    let past: Memory[] = []
    if (entity) {
      const rows = this.db.all(`SELECT * FROM memories WHERE subject_id = ? AND archived = 0 ${v ? `AND ${v.sql}` : ''} ORDER BY updated_at DESC`, entity.id, ...(v?.params ?? [])).map(toMemory)
      facts = rows.filter((m) => !m.supersededBy && (!m.validTo || m.validTo > nowIso))
      past = rows.filter((m) => !facts.includes(m))
    }
    const words = entity ? [entity.name, ...entity.aliases].join(' ') : name
    const seen = new Set(facts.map((m) => m.id))
    for (const m of this.search(words, { limit: 10, agentId })) if (!seen.has(m.id) && containedIn(terms(entity?.name ?? name), terms(m.content)) > 0) facts.push(m)
    const episodes = this.searchEpisodes(entity?.name ?? name, { limit: 5, agentId, trustedOnly: !!agentId, clean: opts.clean })
    const visibleEntity = entity && agentId ? { ...entity, name: withoutAuthenticationAnswers(entity.name), relation: entity.relation ? withoutAuthenticationAnswers(entity.relation) : entity.relation, card: withoutAuthenticationAnswers(entity.card), aliases: entity.aliases.filter(x => !detectStoredSecret(x)) } : entity
    return { entity: visibleEntity, facts: this.bankKnown(agentId, facts.filter(m => !agentId || safeStoredMemory(m))), past: this.bankKnown(agentId, past.filter(m => !agentId || safeStoredMemory(m))), episodes }
  }

  // ── Background spend (reflection, consolidation): a hard daily cap ──

  spentToday(): number {
    return Number(this.db.get('SELECT usd FROM memory_spend WHERE day = ?', today())?.usd ?? 0)
  }

  addSpend(usd: number) {
    this.db.run(
      'INSERT INTO memory_spend (day, usd, calls) VALUES (?, ?, 1) ON CONFLICT(day) DO UPDATE SET usd = usd + excluded.usd, calls = calls + 1',
      today(),
      Math.max(0, usd || 0),
    )
  }

  budgetLeft(): number {
    return this.db.setting('memory.dailyBudgetUsd', 0.1) - this.spentToday()
  }

  stats() {
    const r = this.db.get(`SELECT COUNT(*) AS n FROM memories WHERE ${this.live()}`, now())
    const e = this.db.get('SELECT COUNT(*) AS n FROM episodes')
    return { memories: Number(r?.n ?? 0), episodes: Number(e?.n ?? 0), profileVersion: this.profile().version, spentToday: this.spentToday() }
  }
}

export function originLabel(o: Origin): string {
  return ORIGIN_LABEL[o] ?? o
}
