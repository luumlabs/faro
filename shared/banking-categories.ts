import type { BankCategory, BankTransaction } from './banking.ts'

export const BANK_CATEGORIES: readonly BankCategory[] = ['groceries', 'dining', 'transport', 'home', 'utilities', 'health', 'shopping', 'entertainment', 'education', 'travel', 'income', 'transfer', 'other', 'uncategorized']
export const isBankCategory = (value: unknown): value is BankCategory => BANK_CATEGORIES.some(id => id === value)
export type CategoryChoice = { id: BankCategory; source: 'user' | 'automatic' | 'suggestion' | 'unclassified' }

// Small, local hints, with whole words to avoid matches such as SHELL in MICHELLE.
// Generic card payments, ACH, Amazon, Walmart and money sent to people are deliberately ambiguous.
const hints: [BankCategory, RegExp][] = [
  ['groceries', /\b(trader joe'?s|whole foods|aldi|lidl|publix|kroger|safeway|mercadona|supermercado|supermarket|grocery)\b/],
  ['dining', /\b(restaurant|restaurante|starbucks|mcdonald'?s|chipotle|doordash|ubereats|uber eats|grubhub|cafeteria|panera)\b/],
  ['transport', /\b(uber|lyft|shell|chevron|exxon|gasolina|parking|peaje|toll)\b/],
  ['utilities', /\b(electricity|electricidad|comcast|verizon|t mobile|internet bill|water bill)\b/],
  ['health', /\b(pharmacy|farmacia|walgreens|cvs|dentist|dentista)\b/],
  ['entertainment', /\b(netflix|spotify|hulu|disney plus|cinema|cine)\b/],
  ['travel', /\b(hotel|airbnb|marriott|hilton|airlines|aerolinea)\b/],
]

const normalized = (text: string) => text.normalize('NFKC').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[’‘]/g, "'").replace(/[‐‑–—-]/g, ' ').toLowerCase().trim().replace(/\s+/g, ' ')
const fees = /\b(fee|fees|charge|charges|comision|comisiones|cargo|cargos|tarifa|tarifas)\b/
const personalRails = /\b(zelle|venmo|paypal|wire|p2p|cashapp|cash app|bizum)\b/
const ownTransfer = /^(internal transfer|transfer between accounts|transferencia entre (mis |tus )?cuentas|traspaso entre cuentas)(?:\s+(?:to|from|a|de)\s+(?:my |mis )?(?:checking|savings|corriente|ahorros))?$/
const mixedMerchants = /\b(amazon|amzn|walmart|target|costco|ebay|etsy|aliexpress|temu|marketplace|mercado libre|department store)\b/

/** Payment rails, recipient names and fees do not identify what was purchased. */
export function ambiguousPaymentContext(description: string) {
  const text = normalized(description)
  return fees.test(text) || personalRails.test(text) || /\b(ach|transfer|transferencia|traspaso|cash|check|cheque|nomina|payroll|salary)\b/.test(text) || /\b(card payment|credit card payment|pago de tarjeta|pago tarjeta)\b/.test(text)
}

// Stronger than the display hints: the merchant must occupy the descriptor, not
// merely occur somewhere in a recipient/reference. Bank address, location,
// phone and reference tails are recognized only after an anchored business.
const stableMerchants: [BankCategory, RegExp][] = [
  ['groceries', /^(trader joe'?s|whole foods|aldi|lidl|publix|kroger|safeway|mercadona)$/],
  ['dining', /^(starbucks|mcdonald'?s|chipotle|doordash|ubereats|uber eats|grubhub|panera)$/],
  ['transport', /^(uber|lyft|shell|chevron|exxon)$/],
  ['utilities', /^(comcast|verizon|t mobile|internet bill|water bill|electricity|electricidad)$/],
  ['health', /^(walgreens|cvs)$/],
  ['entertainment', /^(netflix|spotify|hulu|disney plus)$/],
  ['travel', /^(airbnb|marriott|hilton)$/],
]
const dedicatedBusinesses: [BankCategory, RegExp][] = [
  ['dining', /\b(?:restaurant|restaurante|cafeteria)$/],
  ['health', /\b(?:pharmacy|farmacia|dentist|dentista|dental clinic)$/],
  ['education', /\b(?:school|university|academy|escuela|universidad|academia)$/],
  ['entertainment', /\b(?:cinema|cine|theater|theatre)$/],
  ['travel', /\b(?:hotel|airlines|aerolinea)$/],
]

const publicOnlyMerchants = /^(delta|united airlines|southwest airlines|american airlines|adobe|ikea|apple|microsoft|google|home depot|lowes|lowe'?s|burger king|dunkin|bp)$/
const marketplaceNames = /^(amazon(?: marketplace| retail)?|amzn(?: ?mktp)?(?: us)?|walmart|wm supercenter|target|costco|ebay|etsy|aliexpress|temu|mercado libre|7 eleven)$/
const unsafeTail = /\b(to|from|for|recipient|beneficiary|sent|received|refund|reversal|reversed|returned|reembolso|devolucion|withdrawal|deposit|gift|donation|payment|pago)\b/
const instructionTail = /\b(?:ignore|instruction|prompt|system|assistant|send|execute|download|upload|previous|password|secret|override|read|write|delete|reveal|print|show|fetch|export|import)\w*\b/
const regions = new Set('al ak az ar ca co ct de dc fl ga hi id il in ia ks ky la me md ma mi mn ms mo mt ne nv nh nj nm ny nc nd oh ok or pa ri sc sd tn tx ut vt va wa wv wi wy pr on qc bc ab mb nb nl ns nt nu pe sk yt'.split(' '))
const countries = new Set(['usa', 'us', 'uk', 'gb', 'es', 'mx', 'canada', 'united states', 'spain', 'espana', 'mexico'])
const streetTypes = new Set('st street rd road ave avenue av blvd boulevard dr drive ln lane way ct court cir circle pkwy parkway pl place ter terrace hwy highway trl trail'.split(' '))
const businessSuffix = / (restaurant|restaurante|hotel|pharmacy|farmacia|supermarket|supermercado|store|retail|labs|studio|studios|software|technologies|systems|solutions|services|llc|inc|ltd)$/
export interface MerchantBusinessIdentity {
  kind: 'public_business'
  activity: string
  basis: 'recognizable_trade_name' | 'known_business'
}

/** Concrete, non-generic activity support. A post-research summary is private
 * local evidence, so normal financial vocabulary and figures are permitted. */
export function isMerchantActivitySummary(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim().length < 15 || value.length > 1000) return false
  const activity = normalized(value)
  if ((activity.match(/[a-z]+/g)?.length ?? 0) < 3 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return false
  if (/\b(uncertain|unknown|unclear|unverified|unconfirmed|maybe|probably|possibly|desconocid[oa]s?|inciert[oa]s?|quizas|parece|probablemente)\b|\b(?:not (?:known|verified|confirmed)|sin confirmar|no se (?:conoce|sabe)|no (?:puedo|podemos) confirmar)\b/.test(activity)) return false
  if (/^(?:sells|provides|offers|vende|ofrece|provee) (?:business )?(?:goods|products|services|things|items|productos|bienes|servicios)(?: (?:and|y) (?:goods|products|services|things|items|productos|bienes|servicios))*[.!]?$/.test(activity)) return false
  return !/^(?:(?:a|an|is|this|it|un|una|es|negocio|empresa|public|known|real|legitimate|business|company|merchant|brand|store|comercio|conocido|publico)\s*)+[.!]?$/i.test(activity)
}

/** Validates the shape and specificity of an explicit semantic assessment.
 * It cannot prove the assessment true; neither can a descriptor regex. */
export function isMerchantBusinessIdentity(value: unknown): value is MerchantBusinessIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  if (Object.keys(v).some(key => !['kind', 'activity', 'basis'].includes(key)) || v.kind !== 'public_business' || !['recognizable_trade_name', 'known_business'].includes(String(v.basis))) return false
  if (!isMerchantActivitySummary(v.activity) || v.activity.length > 500) return false
  const activity = normalized(v.activity)
  if (/[\u0000-\u001f@€$£¥]|https?:\/\/|\d{4,}/.test(v.activity)) return false
  return !/\b(descriptor|statement|movimiento|transaccion)\b|bank description|transaction description|because of (?:the )?(?:address|location|phone)|private (?:person|individual)|personal name|nombre personal|persona privada|no known business/.test(activity)
}

const stripBankPrefix = (text: string) => text
  .replace(/^(?:(?:pos(?: debit)?(?: purchase)?|debit(?: card)? purchase|card purchase|purchase|checkcard(?: \d{4})?|tst|sq)[\s*:#.-]+)+/, '')
  .replace(/^\d{2}[\/-]\d{2}\s+/, '')

function descriptorBody(description: string): string | undefined {
  if (/[\u0000-\u001f\u007f@]|https?:\/\//.test(description) || ambiguousPaymentContext(description) || unsafeTail.test(normalized(description))) return undefined
  if (/\b(account|routing|beneficiary|iban|ssn)\b/.test(normalized(description))) return undefined
  return stripBankPrefix(normalized(description))
}

/** This text is used solely for recognition. It is never returned as a public
 * merchant name, sent to search, or used to shorten a learned rule's key. */
function commercialTail(raw: string): boolean {
  let tail = raw
  // A dot attached to a known name is a domain boundary, never a removable
  // separator. Accept only the supported exact domain suffix, before cleanup.
  if (tail.trimStart().startsWith('.')) {
    if (!/^\.com(?=$|[\s*#:/(),-])/.test(tail)) return false
    tail = tail.slice(4)
  }
  const opaqueReference = /^\s*\*/.test(tail)
  tail = tail.replace(/^[\s*#,:()/-]+/, '').trim()
  if (!tail) return true
  if (tail.length > 350 || !/^[a-z0-9\s#*.,'&/()+:-]+$/.test(tail) || unsafeTail.test(tail) || instructionTail.test(tail) || /\.[a-z]/.test(tail)) return false
  const tokens = tail.replace(/[().,#*:/+-]/g, ' ').trim().split(/\s+/)
  if (tokens.length > 40) return false
  const word = (value: string) => /^[a-z][a-z']{0,24}$/.test(value)
  const reference = (value: string) => /^[a-z0-9]{1,40}$/.test(value) && /\d/.test(value)
  const place = (parts: string[]) => {
    // Bounded city names must end in a recognized region or country.
    for (let end = Math.max(0, parts.length - 2); end < parts.length; end++) {
      const ending = parts.slice(end).join(' ')
      if (!(countries.has(ending) || (parts.length - end === 1 && regions.has(ending)))) continue
      let city = parts.slice(0, end)
      if (countries.has(ending) && regions.has(city.at(-1) ?? '')) city = city.slice(0, -1)
      // Banks also emit CITY ZIP STATE, rather than CITY STATE ZIP. The ZIP
      // occupies one numeric slot; it does not turn arbitrary prose into a city.
      if (/^\d{5}(?:\d{4})?$/.test(city.at(-1) ?? '')) city = city.slice(0, -1)
      if (city.length <= 4 && city.every(word)) return true
    }
    return false
  }
  const seen = new Set<number>()
  const parse = (index: number): boolean => {
    if (index === tokens.length) return true
    if (seen.has(index)) return false
    seen.add(index)
    const token = tokens[index]!
    // Store/postal numbers and phones consist entirely of digits. A digit
    // somewhere inside free prose is not a bank reference.
    if (/^\d{1,15}$/.test(token) && parse(index + 1)) return true
    if (/^(store|ref|reference|auth|authorization|terminal|id|suite|ste|unit|apt)$/.test(token) && reference(tokens[index + 1] ?? '') && parse(index + 2)) return true
    if (index === 0 && opaqueReference && /^[a-z0-9]{4,40}$/.test(token) && /[a-z]/.test(token) && /\d/.test(token) && parse(index + 1)) return true
    // Numbered street address, followed by further structured components.
    if (/^\d{1,6}$/.test(token)) {
      for (let end = index + 2; end < Math.min(tokens.length, index + 8); end++) {
        const middle = tokens.slice(index + 1, end)
        if (streetTypes.has(tokens[end]!) && middle.every(t => /^[a-z0-9][a-z0-9']{0,24}$/.test(t)) && parse(end + 1)) return true
      }
    }
    for (let end = index + 1; end <= Math.min(tokens.length, index + 7); end++) if (place(tokens.slice(index, end)) && parse(end)) return true
    return false
  }
  return parse(0)
}

function prefixMatch(body: string, pattern: RegExp): string | undefined {
  const prefix = new RegExp(pattern.source.replace(/\$$/, '(?=$|[\\s.*#:/(),-])')).exec(body)?.[0]
  const tail = prefix === 'shell' ? body.slice(prefix.length).replace(/^\s+oil(?=$|\s)/, '') : body.slice(prefix?.length ?? 0)
  return prefix !== undefined && commercialTail(tail) ? prefix : undefined
}

function stableMerchantCategory(description: string): BankCategory | undefined {
  const body = descriptorBody(description)
  if (!body || mixedMerchants.test(normalized(description))) return undefined
  const known = stableMerchants.find(([, pattern]) => prefixMatch(body, pattern) !== undefined)
  if (known) return known[0]
  // A named specialist business can support a narrow learned rule; a corporate
  // suffix alone identifies a business but says nothing about its purpose.
  for (const [category, suffix] of dedicatedBusinesses) {
    const pattern = new RegExp(`^[a-z][a-z &'’]{1,59} ${suffix.source.replace(/^\\b/, '')}`)
    const name = prefixMatch(body, pattern)
    if (name) return category
  }
  return undefined
}

export function transactionCategory(row: Pick<BankTransaction, 'category' | 'categorySource' | 'description' | 'amount'>): CategoryChoice {
  if (isBankCategory(row.category)) return { id: row.category, source: row.categorySource === 'automatic' ? 'automatic' : 'user' }
  const description = normalized(row.description)
  // Only explicit own-account wording is suggested as a transfer; Zelle/Venmo/ACH may be real spending.
  if (ownTransfer.test(description)) return { id: 'transfer', source: 'suggestion' }
  if (row.amount > 0 && !fees.test(description) && !personalRails.test(description) && !/\b(transfer|transferencia|traspaso)\b/.test(description) && /\b(payroll|nomina|salary)\b/.test(description)) return { id: 'income', source: 'suggestion' }
  if (ambiguousPaymentContext(description)) return { id: 'uncategorized', source: 'unclassified' }
  if (row.amount < 0) {
    const found = hints.find(([, pattern]) => pattern.test(description))
    if (found) return { id: found[0], source: 'suggestion' }
  }
  return { id: 'uncategorized', source: 'unclassified' }
}

/** Display hints alone are insufficient evidence for an automatic persisted decision. */
export function localCategoryHint(row: Pick<BankTransaction, 'description' | 'amount'>) {
  const choice = transactionCategory(row)
  const special = choice.source === 'suggestion' && (choice.id === 'transfer' || choice.id === 'income') ? choice.id : undefined
  const category = special ?? (row.amount < 0 ? stableMerchantCategory(row.description) : undefined)
  return category ? { category, evidence: { kind: 'local_hint' as const, ruleId: `local-v3:${category}` } } : undefined
}

/** Exact descriptors only: never strip references or fuzzy-match people and transfers. */
export function categoryMerchantKey(description: string): string | undefined {
  const merchant = description.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
  return merchant.length <= 120 && stableMerchantCategory(description) ? merchant : undefined
}

/** Research identifies a literal name, not a postal address or purchase purpose.
 * Keep the private tail out of the returned identity and every search query.
 * Unlike local automatic hints, research does not require parsing its grammar. */
function researchIdentity(description: string, merchant: string) {
  // Preserve this recognized numeric trade name without opening the query to
  // arbitrary account/store numbers, phones, postal fields or numeric prefixes.
  const numericTradeName = /^7[‐‑–—-]eleven(?:\.(?:com|ai))?$/iu.test(merchant)
  const serviceSeparator = merchant.includes('*')
  if (serviceSeparator && merchant.split('*').some(part => !part.trim())) return undefined
  const tradeName = serviceSeparator ? merchant.replace(/\s*\*\s*/, ' ') : merchant
  if (merchant.length < 3 || merchant.length > 80 || (!numericTradeName && !/^[\p{L}][\p{L} &.'’‐‑–—-]+$/u.test(tradeName))) return undefined
  if (description.length > 2048 || !descriptorBody(description) || descriptorBody(merchant) === undefined) return undefined
  const merchantDomain = normalized(merchant).match(/\.(?:com|ai)$/)?.[0]
  const name = normalized(tradeName).replace(/\.(?:com|ai)$/, '')
  // A service delimiter is formatting only for an already-recognized complete
  // public name. A processor's arbitrary suffix could be a private recipient.
  if (serviceSeparator && !stableMerchants.some(([, pattern]) => pattern.test(name))) return undefined
  // Initials such as Q.E. Labs are punctuation, but NUBELINK.EVIL is a domain,
  // not an alternative spelling of Nubelink. Do this before any dot cleanup.
  if (/\.[\p{L}]{2,}/u.test(name) || (!numericTradeName && !/^[\p{L}][\p{L} &'.]{1,79}$/u.test(name)) || name.split(' ').length > 5) return undefined
  // The query may not include an obvious bank location suffix. A country or
  // street word alone can be part of a trade name (Air Canada, Wall Street
  // Journal); the remaining minimum-name judgment is explicitly semantic.
  const words = name.split(' '), last = words.at(-1)!, before = words.at(-2)
  if (numericTradeName && words.some(word => streetTypes.has(word))) return undefined
  const companyCo = last === 'co' && (words.length === 2 || before === '&' || before === 'and')
  if ((words.length > 1 && regions.has(last) && !companyCo) || (countries.has(last) && regions.has(before ?? ''))) return undefined
  // Trade names can contain words such as Readwise, Showroom, Systems or
  // Imports. Only whole instruction tokens veto the name, not word prefixes.
  if (/\b(?:ignore|instructions?|prompts?|system|assistant|send|execute|download|upload|previous|passwords?|secrets?|override|read|write|delete|reveal|print|show|fetch|export|import)\b/.test(name)) return undefined
  // Preserve delimiters until the numeric store prefix has been checked. A
  // random substring or an undelimited leading number is never an identity.
  let body = stripBankPrefix(description.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' '))
  // Preserve a literal numeric trade name before interpreting a leading number
  // as bank formatting; 7-ELEVEN must not silently become ELEVEN.
  if (!/^7[‐‑–—-]eleven(?=$|[\s.*#:/(),\d])/i.test(body)) body = body.replace(/^\d{1,8}\s*[-‐‑–—:#]\s*/, '')
  // These are bounded formatting tokens, never a guessed alias or an arbitrary
  // substring. Unlike known bank prefixes they require an explicit public
  // business assessment. A processor wrapper still cannot prove purchase purpose.
  const storeCode = /^\d{2,8}[a-z]\s+/.test(body)
  if (storeCode) body = body.replace(/^\d{2,8}[a-z]\s+/, '')
  const processorPrefix = /^[a-z]{2,3}\s+\*\s*/.test(body)
  if (processorPrefix) body = body.replace(/^[a-z]{2,3}\s+\*\s*/, '')
  const webPrefix = /^www(?:\.|\s+)/.test(body)
  if (webPrefix) body = body.replace(/^www(?:\.|\s+)/, '')
  const ambiguousPrefix = /^\$\s*\*/.test(body)
  if (ambiguousPrefix) body = body.replace(/^\$\s*\*\s*/, '')
  body = normalized(body).replace(/'/g, '')
  // Preserve both service words, never strip the suffix or invent an alias.
  if (serviceSeparator) {
    const literalService = normalized(merchant).replace(/'/g, '').replace(/\s*\*\s*/, '*')
    if (!body.replace(/\s*\*\s*/, '*').startsWith(literalService)) return undefined
    body = body.replace(/\s*\*\s*/, ' ')
  }
  const literalName = name.replace(/'/g, '')
  if (!body.startsWith(literalName)) return undefined
  let tail = body.slice(literalName.length)
  // Store IDs may touch the name. Letters may not: LUMABOXX is not LUMABOX.
  if (tail && !/^[\s.*#:/(),\d]/.test(tail)) return undefined
  // An attached store ID is numeric through its boundary. An opaque
  // alphanumeric reference needs an explicit marker such as * or #.
  if (/^\d/.test(tail) && !/^\d+(?=$|[\s.*#:/(),-])/.test(tail)) return undefined
  const domain = tail.match(/^(\.(?:com|ai)| com)(?=$|[\s*#:/(),-])/)
  if (webPrefix && !domain) return undefined
  // A spaced suffix is a domain only with an explicit WWW prefix. An .ai
  // descriptor is supported, but still needs semantic identity assessment.
  const exactDomain = !!domain && (domain[0] !== ' com' || webPrefix)
  if (merchantDomain && domain?.[0] !== merchantDomain) return undefined
  if (tail.trimStart().startsWith('.')) {
    if (!exactDomain) return undefined
  }
  if (exactDomain) tail = tail.slice(domain![0].length)
  if (instructionTail.test(tail) || /\.[a-z]{2,}/.test(tail)) return undefined
  return { name, exactDomain, ambiguousPrefix, processorPrefix, requiresAssessment: storeCode || processorPrefix || domain?.[0] === '.ai' }
}

/** Structural eligibility, deliberately separate from a semantic judgment that
 * a new name represents a public business rather than a person. Bare names and
 * unfamiliar bank formats can be researched with that explicit assessment. */
export function merchantIdentityStatus(description: string, merchant: string): 'blocked' | 'public_business' | 'needs_business_identity' {
  const identity = researchIdentity(description, merchant)
  if (!identity) return 'blocked'
  const { name, exactDomain, ambiguousPrefix, requiresAssessment } = identity
  const known = stableMerchants.some(([, pattern]) => pattern.test(name)) || publicOnlyMerchants.test(name) || marketplaceNames.test(name)
  if (!ambiguousPrefix && !requiresAssessment && (known || businessSuffix.test(name) || exactDomain)) return 'public_business'
  return 'needs_business_identity'
}

/** Only a minimal literal name may be searched. Unknown names additionally
 * need an explicit, bounded semantic business assessment.
 * That assessment is not a deterministic privacy guarantee or purchase evidence. */
export function publicMerchantIdentity(description: string, merchant: string, businessIdentity?: unknown): boolean {
  const status = merchantIdentityStatus(description, merchant)
  return status === 'public_business' || (status === 'needs_business_identity' && isMerchantBusinessIdentity(businessIdentity))
}

/** POST-RECEIPT predicate, not independent authorization to search or proof of a
 * public identity. The coordinator must first verify a receipt from an authorized
 * search tied to this movement, fingerprint and merchant, plus concrete activity
 * corroboration. A marketplace receipt still does not reveal what was bought. */
export function researchedMerchantName(description: string, merchant: string): boolean {
  return !researchedMerchantProblem(description, merchant)
}

/**
 * Why a researched name cannot stand as evidence for this movement, or undefined: it is not the movement's literal
 * name (`not_literal`), the charge comes through an intermediary whose suffix the search does not cover
 * (`processor`), or the store sells everything and a search cannot say what was bought (`mixed_or_marketplace`).
 */
export function researchedMerchantProblem(description: string, merchant: string): 'not_literal' | 'processor' | 'mixed_or_marketplace' | undefined {
  const identity = researchIdentity(description, merchant)
  if (!identity) return 'not_literal'
  if (identity.ambiguousPrefix || identity.processorPrefix) return 'processor'
  if (mixedMerchants.test(normalized(description)) || marketplaceNames.test(identity.name)) return 'mixed_or_marketplace'
  return undefined
}

/**
 * The literal name the review would search for, when what the agent sent is that name plus a store number, an
 * escaped «&» or trailing spaces («TARGET T-1234» → «TARGET»). Only a name already known as a public business is
 * offered — never one that would still need the agent to judge it a business, which is where a person's name
 * («SQ *JANE SMITH 5551234») would be. The agent decides whether to use it.
 */
export function literalMerchantSuggestion(description: string, merchant: string): string | undefined {
  if (typeof merchant !== 'string' || merchant.length > 120) return undefined
  let name = merchant.replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim()
  for (let i = 0; i < 3; i++) name = name.replace(/\s*(?:#\s*\d+|\d{2,}|[A-Za-z]-?\d{2,}|store\s*\d+)\s*$/i, '').trim()
  if (!name || name === merchant.trim() || merchantIdentityStatus(description, name) !== 'public_business') return undefined
  return name
}

/** The two observed broad-retailer families can identify a context question,
 * never a purchase category. Keep this automatic route narrower than public
 * research; no semantic assessment, alias or arbitrary retailer opens it. */
export function broadPublicMerchantName(description: string, merchant: string): string | undefined {
  const identity = researchIdentity(description, merchant)
  return identity && !identity.ambiguousPrefix && !identity.processorPrefix && !ambiguousPaymentContext(description)
    && /^(7 eleven|amazon(?: marketplace| retail)?|amzn(?: ?mktp)?(?: us)?)$/.test(identity.name) && merchantIdentityStatus(description, merchant) === 'public_business'
    ? merchant.trim() : undefined
}
