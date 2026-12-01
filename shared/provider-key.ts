/*
 * The private form of a conversation where she pastes a model provider's key (server/src/services/provider-key.ts
 * opens it for `provider_connect`; ui/src/chat/Private.tsx draws it), and the card with which she takes or leaves a
 * key Faro fetched itself (`offer`): no field there, only her button.
 *
 * The request itself is no secret: which conversation asked, which provider, and a token that ties her answer to
 * this very form. The key travels once, from the form's own field to its route, and is never part of a request, an
 * event or an answer; a key Faro fetched never leaves the server at all.
 *
 * And what a provider's key looks like, so that one she writes in the chat itself is told before it becomes a message
 * (providerKeyIn).
 *
 * Shared by the server and the apps so the two cannot drift. No imports: it runs the same in Node and in the phone.
 */

/** What each provider's keys look like, where that is known for sure: what they start with, and what follows. */
const KEY_PARTS: Record<string, [prefix: string, rest: string]> = {
  groq: ['gsk_', '[A-Za-z0-9]{20,}'],
  openai: ['sk-', '[A-Za-z0-9_-]{20,}'],
  anthropic: ['sk-ant-', '[A-Za-z0-9_-]{20,}'],
  deepseek: ['sk-', '[A-Za-z0-9]{20,}'],
  openrouter: ['sk-or-', '[A-Za-z0-9_-]{20,}'],
  xai: ['xai-', '[A-Za-z0-9]{20,}'],
  commandcode: ['cmd_', '[A-Za-z0-9_-]{20,}'],
}

/**
 * A key she may paste has one more provider than a key the agent brings (KEY_PARTS): Google's AI Studio keys (Gemini)
 * are AIza and 35 characters, but newer ones can look otherwise, so what the agent brings is never held to that shape.
 */
const PASTE_PARTS: Record<string, [prefix: string, rest: string]> = { ...KEY_PARTS, google: ['AIza', '[A-Za-z0-9_-]{35}'] }

const shapesOf = (parts: Record<string, [string, string]>): Record<string, RegExp> => Object.fromEntries(Object.entries(parts).map(([id, [prefix, rest]]) => [id, new RegExp(`^${prefix}${rest}$`)]))

/** A whole key of that provider, where its shape is known for sure (what the agent brings must fit it). */
export const KEY_SHAPE: Record<string, RegExp> = shapesOf(KEY_PARTS)

/** The same with every shape a pasted key can have. */
export const PASTE_SHAPE: Record<string, RegExp> = shapesOf(PASTE_PARTS)

/**
 * Access keys of no provider Faro connects (Stripe, GitHub, GitLab, Hugging Face, a JWT, a PEM private key, Google's
 * looser AIza), which still must not stay in plain text: a pasted one opens the private form, and memory and its
 * reflection never keep one. A `Bearer` header is not here: as a word it is as common in prose as it is in a header.
 */
const ACCESS_KEY_SHAPES = [
  /\bAIza[\w-]{4,}/,
  /\beyJ[\w-]{8,}\.[\w-]{4,}/,
  /\b[spr]k_(?:live|test)_\w{8,}/,
  /\bgithub_pat_\w{10,}|\bglpat-[\w-]{10,}|\bhf_[A-Za-z0-9]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
]

/** A text with an access key of one of those shapes (ACCESS_KEY_SHAPES). */
export const accessKeyShapeIn = (text: string): boolean => ACCESS_KEY_SHAPES.some((re) => re.test(String(text ?? '')))

/**
 * An access key's token standing as a word of its own: «ghp_…», «sk-…», «xoxb-…», «AKIA…». Never the «sk-» inside a
 * word («risk-assessment», «task-oriented»), which is no key.
 */
const ACCESS_TOKEN = /(?<![\p{L}\p{N}_])(?:sk-|ghp_|gho_|xox[bap]-|AKIA)[\w-]{8,}/u

/** A text with an access key's token of its own (ACCESS_TOKEN). */
export const accessTokenIn = (text: string): boolean => ACCESS_TOKEN.test(String(text ?? ''))

/** A run of the characters keys are made of, long enough to be one. */
const KEY_RUN = /[A-Za-z0-9_-]{23,400}/g

/** A text with every run that reads as some provider's key replaced by what `mask` makes of it. */
export function maskProviderKeys(text: string, mask: (key: string) => string): string {
  return text.replace(KEY_RUN, (run) => (Object.values(PASTE_SHAPE).some((shape) => shape.test(run)) ? mask(run) : run))
}

/**
 * A provider's key inside a text, and whose it is. Where two providers' keys look alike, the longer beginning wins
 * (`sk-ant-` is Anthropic's, not OpenAI's); a bare `sk-` is the one the text names, or nobody's. `shapes` are the
 * ones that count: every shape a pasted key can have unless the caller keeps to KEY_SHAPE's.
 */
export function providerKeyIn(text: string, shapes: Record<string, RegExp> = PASTE_SHAPE): { provider: string; key: string } | undefined {
  for (const key of String(text ?? '').match(KEY_RUN) ?? []) {
    const fits = Object.keys(shapes).filter((id) => shapes[id]!.test(key))
    const longest = Math.max(0, ...fits.map((id) => PASTE_PARTS[id]![0].length))
    const candidates = fits.filter((id) => PASTE_PARTS[id]![0].length === longest)
    const provider = candidates.length === 1 ? candidates[0] : candidates.find((id) => new RegExp(`(?<![A-Za-z0-9])${id}(?![A-Za-z0-9])`, 'i').test(text))
    if (provider) return { provider, key }
  }
  return undefined
}

export interface ProviderKeyRequest {
  id: string
  conversationId: string
  status: 'pending' | 'saved' | 'cancelled' | 'expired'
  /** The provider's id in Faro's catalog, and its name as she reads it. */
  provider: string
  label: string
  token: string
  createdAt: string
  updatedAt: string
  expiresAt: string
  /**
   * A key Faro fetched itself and holds, in memory, for her button: its last four characters, the site of the page
   * Faro read it on as its browser says it (absent when that could not be told), and whether a key of that provider
   * is already connected: then everything that goes through the provider moves to this key's account.
   */
  offer?: { fin: string; from?: string; replaces: boolean }
}

/** The offer of a request, read strictly: four characters of a key, a host, a yes or no. */
function readOffer(value: unknown): ProviderKeyRequest['offer'] | undefined {
  if (!value || typeof value !== 'object') return
  const o = value as NonNullable<ProviderKeyRequest['offer']>
  if (typeof o.fin !== 'string' || !/^[\x21-\x7e]{4}$/.test(o.fin) || typeof o.replaces !== 'boolean') return
  if (o.from !== undefined && (typeof o.from !== 'string' || !/^[\p{L}\p{N}.-]{1,253}$/u.test(o.from))) return
  return { fin: o.fin, ...(o.from ? { from: o.from } : {}), replaces: o.replaces }
}

/**
 * Why a key she sent was not kept, as a fixed word (never the server's or the provider's own text, which could
 * repeat what she typed): the provider said no to it, or the check could not be made.
 */
export const PROVIDER_KEY_PROBLEMS = ['rejected', 'failed'] as const
export type ProviderKeyProblem = (typeof PROVIDER_KEY_PROBLEMS)[number]

export function readProviderKeyRequest(value: unknown): ProviderKeyRequest | undefined {
  if (!value || typeof value !== 'object') return
  const r = value as ProviderKeyRequest
  if (
    typeof r.id !== 'string' ||
    typeof r.conversationId !== 'string' ||
    !['pending', 'saved', 'cancelled', 'expired'].includes(r.status) ||
    typeof r.provider !== 'string' ||
    typeof r.label !== 'string' ||
    typeof r.token !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(r.token) ||
    ![r.createdAt, r.updatedAt, r.expiresAt].every((v) => typeof v === 'string' && Number.isFinite(Date.parse(v)))
  )
    return
  // An offer that does not read as one is not shown as a form to paste into: it is no request at all.
  const offer = readOffer(r.offer)
  if (r.offer !== undefined && !offer) return
  // Field by field: whatever else an answer carried is not kept.
  return { id: r.id, conversationId: r.conversationId, status: r.status, provider: r.provider, label: r.label, token: r.token, createdAt: r.createdAt, updatedAt: r.updatedAt, expiresAt: r.expiresAt, ...(offer ? { offer } : {}) }
}

/** The answer of the form's route, read strictly: saved (with the request it closed) or one fixed problem. */
export function readProviderKeyAnswer(value: unknown, expected: ProviderKeyRequest): { saved: true; request: ProviderKeyRequest } | { saved: false; problem: ProviderKeyProblem } | undefined {
  if (!value || typeof value !== 'object') return
  const a = value as { saved?: unknown; problem?: unknown; request?: unknown }
  if (a.saved === false) return (PROVIDER_KEY_PROBLEMS as readonly unknown[]).includes(a.problem) ? { saved: false, problem: a.problem as ProviderKeyProblem } : undefined
  const request = readProviderKeyRequest(a.request)
  if (a.saved !== true || !request || request.status !== 'saved' || request.id !== expected.id || request.token !== expected.token || request.conversationId !== expected.conversationId) return
  return { saved: true, request }
}

/**
 * What is left of her words with the provider's key, and the words that name it («mi api key de groq es», «token:»),
 * taken out. The one rule both sides use to tell whether a message with a key also carries a credential.
 */
export function textBesideKeys(text: string): string {
  const masked = maskProviderKeys(text, () => '\u0000')
  // Match a label only at its word, not at every quote. Atomic runs (lookahead + backreference) keep the
  // original unbounded language while preventing whitespace/decorations from being rescanned by backtracking.
  const label = /\b(?:api[ _-]?key|llave|clave|token|key)(?:(?=(?<beforeDe>\s+))\k<beforeDe>de(?=(?<afterDe>\s+))\k<afterDe>(?=(?<provider>[\p{L}\p{N}._-]+))\k<provider>)?(?=(?<quotes>["'`*_]*))\k<quotes>(?=(?<space>\s*))\k<space>(?:\bes\b|\bis\b|:|=)?(?=(?<lastSpace>\s*))\k<lastSpace>["'`«“*_]*$/iu
  const out: string[] = []
  let kept = 0
  for (let mask = masked.indexOf('\u0000'); mask >= 0; mask = masked.indexOf('\u0000', kept)) {
    const before = masked.slice(kept, mask)
    const named = label.exec(before)
    let start = named ? kept + named.index : mask
    if (!named) while (start > kept && /["'`«“*_]/u.test(masked[start - 1]!)) start--
    out.push(masked.slice(kept, start))
    kept = mask + 1
    while (kept < masked.length && /["'`»”*_]/u.test(masked[kept]!)) kept++
  }
  out.push(masked.slice(kept))
  return out.join('')
}
