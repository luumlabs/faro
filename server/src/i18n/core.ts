/*
 * The languages core: one file for ui/, server/ and desktop/ (three identical copies; a test compares them).
 * Spanish is the source; every other language mirrors its keys. No dependencies: plurals, numbers and lists are Intl.
 */

export const LANGS = ['es', 'en'] as const
export type Lang = (typeof LANGS)[number]
/** What she chose in Ajustes › Tú › Idioma: the Mac's language, or one of ours. */
export type LangChoice = 'auto' | Lang
/** CLDR categories; `other` is required. `{n}` is the count. */
export type Plural = { zero?: string; one?: string; two?: string; few?: string; many?: string; other: string }
export type Msg = string | Plural
export type Params = Record<string, string | number | undefined | null>

/** Each language's own name, written in that language (the setting shows them like this, without flags). */
export const LANG_NAME: Record<Lang, string> = { es: 'Español', en: 'English' }

export const isLang = (x: unknown): x is Lang => typeof x === 'string' && (LANGS as readonly string[]).includes(x)

/** The first supported language of a preference list (['en-ES', 'es-ES'] → 'en'); Spanish otherwise. */
export function pickLang(prefs: readonly (string | null | undefined)[]): Lang {
  for (const p of prefs) {
    if (!p) continue
    const base = p.toLowerCase().split(/[-_]/)[0]
    if (isLang(base)) return base
  }
  return 'es'
}

/** The language a choice resolves to: 'auto' follows the Mac's preferred languages. */
export function resolveLang(choice: unknown, system: readonly (string | null | undefined)[]): Lang {
  return isLang(choice) ? choice : pickLang(system)
}

const FALLBACK: Record<Lang, string> = { es: 'es-ES', en: 'en-US' }
/**
 * Language + the system's region for dates and numbers: ('en', 'es_ES') → 'en-ES' (24 h, day before month). When the
 * system says how it writes the hour («en-US-u-hc-h23»: a Mac with «24-hour time» on, which its region alone does not
 * tell), the tag carries it: 'es-US-u-hc-h23' writes «20:41», not «8:41 p. m.».
 */
export function formatLocale(lang: Lang, system?: string | null): string {
  const region = system?.match(/[-_]([A-Z]{2})(?=$|[-_@.])/)?.[1]
  const hour = system?.match(/-u-(?:[a-z0-9]{2,8}-)*?hc-(h11|h12|h23|h24)(?=$|-)/i)?.[1]?.toLowerCase()
  const withHour = (tag: string) => (hour ? `${tag}-u-hc-${hour}` : tag)
  const tag = region ? `${lang}-${region}` : FALLBACK[lang]
  try {
    return withHour(Intl.DateTimeFormat.supportedLocalesOf([tag]).length ? tag : FALLBACK[lang])
  } catch {
    return withHour(FALLBACK[lang])
  }
}

const rules = new Map<string, Intl.PluralRules>()
function pluralOf(locale: string, n: number): keyof Plural {
  let r = rules.get(locale)
  if (!r) rules.set(locale, (r = new Intl.PluralRules(locale)))
  return r.select(n) as keyof Plural
}

/**
 * «Escribe {frase}»: `{x}` takes params.x as written (a number as its digits, the way a template did);
 * `{x:num}` formats it for the locale (1.084 · 1,084); `{x:words}` spells it out when the language has words
 * for it («cinco cosas»), else digits. A plural picks its form by params.n with Intl.PluralRules.
 * An unknown `{x}` stays as it is (a caller may fill it later).
 */
export function render(locale: string, msg: Msg, params: Params = {}, words?: (n: number) => string | undefined): string {
  let text: string
  if (typeof msg === 'string') text = msg
  else text = msg[pluralOf(locale, Number(params.n ?? 0))] ?? msg.other
  return text.replace(/\{(\w+)(?::(words|num))?\}/g, (all, k: string, how?: string) => {
    const v = params[k]
    if (v === undefined || v === null) return all
    if (typeof v !== 'number') return v
    if (how === 'words') return words?.(v) || new Intl.NumberFormat(locale).format(v)
    if (how === 'num') return new Intl.NumberFormat(locale).format(v)
    return String(v)
  })
}

/** The {placeholders} and <tags> of a message, sorted: two languages must have the same. */
export function shape(msg: Msg): string {
  const all = typeof msg === 'string' ? [msg] : Object.values(msg)
  const set = new Set<string>()
  for (const s of all) for (const m of (s ?? '').matchAll(/\{(\w+)(?::(?:words|num))?\}|<\/?(\w+)>/g)) set.add(m[1] ? `{${m[1]}}` : `<${m[2]}>`)
  return [...set].sort().join(' ')
}

/** Pieces of a message with <tags>: text, and tagged runs ({ tag, text }). Never HTML: only names we wrote. */
export function splitTags(text: string): (string | { tag: string; text: string })[] {
  const out: (string | { tag: string; text: string })[] = []
  const re = /<(\w+)>([\s\S]*?)<\/\1>/g
  let last = 0
  for (const m of text.matchAll(re)) {
    if (m.index! > last) out.push(text.slice(last, m.index))
    out.push({ tag: m[1]!, text: m[2]! })
    last = m.index! + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

/** Every key of a two-level catalog as `ns.key`. */
export type KeyOf<C> = { [N in keyof C]: `${N & string}.${keyof C[N] & string}` }[keyof C]

/** Another language's catalog: the same namespaces and keys as Spanish, plurals where Spanish has plurals. */
export type Mirror<T> = { [N in keyof T]: { [K in keyof T[N]]: T[N][K] extends string ? string : Plural } }

/** A catalog during a migration: the same shape, but a key may be missing (it falls back to Spanish). */
export type Partial2<T> = { [N in keyof T]?: { [K in keyof T[N]]?: T[N][K] extends string ? string : Plural } }

/** Looks a `ns.key` up in a catalog, falling back to the source (Spanish), then to the key itself. */
export function lookup(cat: Record<string, Record<string, Msg> | undefined>, source: Record<string, Record<string, Msg> | undefined>, key: string): Msg {
  const dot = key.indexOf('.')
  const ns = key.slice(0, dot)
  const k = key.slice(dot + 1)
  return cat[ns]?.[k] ?? source[ns]?.[k] ?? key
}
