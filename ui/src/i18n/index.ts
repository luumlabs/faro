/*
 * The interface's languages (docs/auditoria-ui/06-idiomas.md). One language per Faro, chosen in Ajustes › Tú ›
 * Idioma and kept by the server (`ui.language`); the language is fixed before any screen module runs, so tables
 * written at import time read it too, and a change reloads the window (with a fade, keeping the place).
 *
 * Before the server answers (welcome, pairing the iPhone, the first frame): the language last seen, then this
 * Mac's languages (the desktop bridge), then the browser's, then Spanish.
 */

import { Capacitor } from '@capacitor/core'
import { deviceName, type DeviceName } from '../api/device.ts'
import es from './es/index.ts'
import en from './en/index.ts'
import { formatLocale, isLang, LANG_NAME, LANGS, lookup, pickLang, render, type Lang, type LangChoice, type KeyOf, type Msg, type Params } from './core.ts'

export { LANG_NAME, LANGS, type Lang, type LangChoice, type Params }
export type Key = KeyOf<typeof es>

type Catalog = Record<string, Record<string, Msg> | undefined>
const CATALOGS: Record<Lang, Catalog> = { es: es as Catalog, en: en as Catalog }

const LANG_KEY = 'faro.lang'
const LOCALE_KEY = 'faro.locale'

const hasWindow = typeof window !== 'undefined' && typeof document !== 'undefined'

function read(key: string): string | null {
  try {
    return hasWindow ? window.localStorage.getItem(key) : null
  } catch {
    return null
  }
}
function write(key: string, value: string) {
  try {
    if (hasWindow) window.localStorage.setItem(key, value)
  } catch {
    /* private mode: the next start asks the server again */
  }
}

/** `?lang=en` (or `xx`, the pseudo-language) while developing: shows a screen in a language without the setting. */
function devOverride(): string | null {
  if (!hasWindow) return null
  const dev = (import.meta as { env?: { DEV?: boolean } }).env?.DEV
  if (!dev) return null
  return new URLSearchParams(window.location.search).get('lang')
}

interface DesktopLangs {
  languages?: string[]
  locale?: string
}
const desktop = (): DesktopLangs | undefined => (hasWindow ? (window as { faroDesktop?: DesktopLangs }).faroDesktop : undefined)
const browserLangs = (): readonly string[] => (typeof navigator !== 'undefined' && navigator.languages ? navigator.languages : [])
const nodeLang = (): string | undefined => (typeof process !== 'undefined' ? process.env?.FARO_LANG : undefined)

const override = devOverride()
/** The pseudo-language: Spanish with accents on every letter and 30 % longer, to see what stayed fixed or gets cut. */
export const pseudo = override === 'xx'

/** The interface's language, fixed for this page's life. */
export const lang: Lang = isLang(override)
  ? override
  : hasWindow
    ? pickLang([read(LANG_KEY), ...(desktop()?.languages ?? []), ...browserLangs()])
    : pickLang([nodeLang()])

/** The locale for dates and numbers: the language with the Mac's region (en-ES: 24 h, day before month). */
export const locale: string = (isLang(override) ? null : read(LOCALE_KEY)?.startsWith(lang) ? read(LOCALE_KEY) : null) ?? formatLocale(lang, desktop()?.locale || (hasWindow ? browserLangs()[0] : undefined))

if (hasWindow) document.documentElement.lang = lang

const PSEUDO: Record<string, string> = { a: 'á', e: 'ë', i: 'î', o: 'ô', u: 'ü', n: 'ñ', c: 'ç', s: 'š', A: 'Å', E: 'É', I: 'Î', O: 'Ö', U: 'Û' }
function pseudoize(s: string): string {
  let out = ''
  let depth = 0
  for (const ch of s) {
    if (ch === '{' || ch === '<') depth++
    if (ch === '}' || ch === '>') depth--
    out += depth > 0 ? ch : (PSEUDO[ch] ?? ch)
  }
  return `⟦${out}${'·'.repeat(Math.ceil(s.length * 0.3))}⟧`
}

/** Numbers spelled out, for `{n:words}`: «cinco cosas» · «five things». Feminine «una» (cosa, búsqueda…). */
const WORDS: Record<Lang, readonly string[]> = {
  es: ['cero', 'una', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez'],
  en: ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'],
}
export const numberWord = (n: number): string | undefined => (Number.isInteger(n) && n >= 0 ? WORDS[lang][n] : undefined)

/**
 * The iPhone or iPad the iOS app runs on. Every message has it as `{device}` without being handed it, so the app's
 * words about itself say «este iPad» on an iPad. Read here and not from api/platform.ts, which imports this module.
 */
export const device: DeviceName = deviceName({
  native: Capacitor.isNativePlatform(),
  userAgent: hasWindow ? navigator.userAgent : '',
  maxTouchPoints: hasWindow ? navigator.maxTouchPoints : 0,
})

/** A message of the interface, in her language (Spanish when a key has no translation yet). */
export function t(key: Key, params?: Params): string {
  const msg = lookup(CATALOGS[lang], CATALOGS.es, key)
  const text = render(locale, msg, { device, ...params }, numberWord)
  return pseudo ? pseudoize(text) : text
}

/** The raw message (string or plural forms), for the few places that assemble their own sentence. */
export function msg(key: Key): Msg {
  return lookup(CATALOGS[lang], CATALOGS.es, key)
}

/** The same key in another language (the erase phrase is accepted in both; the language row names each in its own). */
export function tIn(l: Lang, key: Key, params?: Params): string {
  return render(formatLocale(l), lookup(CATALOGS[l], CATALOGS.es, key), { device, ...params }, (n) => (Number.isInteger(n) && n >= 0 ? WORDS[l][n] : undefined))
}

// ── Following the server's setting ──

let reloading = false
const beforeReload = new Set<() => unknown>()

/**
 * The server's answer (`/api/settings` → `lang`, `locale`): remembered for the next start, and when it is not
 * the language on screen the page fades to the background and reloads in it, at the same place.
 */
export function followServerLanguage(s: { lang?: unknown; locale?: unknown } | null | undefined) {
  if (!s || !isLang(s.lang) || override) return
  write(LANG_KEY, s.lang)
  if (typeof s.locale === 'string' && s.locale) write(LOCALE_KEY, s.locale)
  if (s.lang === lang || reloading || !hasWindow) return
  reloading = true
  for (const fn of beforeReload) {
    try {
      fn()
    } catch {
      /* the reload still happens */
    }
  }
  const root = document.documentElement
  root.classList.add('lang-switching')
  const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  window.setTimeout(() => window.location.reload(), reduce ? 0 : 180)
}

