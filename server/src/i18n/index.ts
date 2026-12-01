/*
 * The server's languages (docs/auditoria-ui/06-idiomas.md). What she reads from here (errors that reach the screen,
 * notices, Bitácora titles, approval titles) goes through say(); what the model reads (prompts, tool descriptions,
 * tool results) stays in Spanish, plus the «# Idioma» section that tells it to write to her in her language.
 *
 * One language per Faro: the setting `ui.language` ('auto' | 'es' | 'en'). 'auto' follows the Mac's languages,
 * which the desktop app passes as FARO_SYSTEM_LANGUAGES and FARO_SYSTEM_LOCALE (a Node started from Finder has no
 * LANG, and tests must not depend on the machine's).
 */

import es from './es/index.ts'
import en from './en/index.ts'
import { formatLocale, isLang, LANG_NAME, LANGS, lookup, render, resolveLang, type KeyOf, type Lang, type LangChoice, type Msg, type Params } from './core.ts'

export { LANG_NAME, LANGS, isLang, type Lang, type LangChoice, type Params }
export type Key = KeyOf<typeof es>

type Catalog = Record<string, Record<string, Msg> | undefined>
const CATALOGS: Record<Lang, Catalog> = { es: es as Catalog, en: en as Catalog }

/** The Mac's preferred languages, as the desktop app passed them (empty outside it). */
export function systemLanguages(): string[] {
  return (process.env.FARO_SYSTEM_LANGUAGES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}
const systemLocale = () => process.env.FARO_SYSTEM_LOCALE || systemLanguages()[0] || ''

export interface Resolved {
  /** What she chose. */
  choice: LangChoice
  /** The language it resolves to. */
  lang: Lang
  /** Dates and numbers: the language with the Mac's region («en-ES»). */
  locale: string
}

export function resolveLanguage(choice: unknown): Resolved {
  const c: LangChoice = isLang(choice) ? choice : 'auto'
  const lang = resolveLang(c, systemLanguages())
  return { choice: c, lang, locale: formatLocale(lang, systemLocale()) }
}

let current: Resolved = resolveLanguage('auto')

/** Called at start and whenever Ajustes › Tú › Idioma changes (api/http.ts). */
export function setLanguage(choice: unknown): Resolved {
  current = resolveLanguage(choice)
  return current
}

/** The language and locale in use now. */
export const language = (): Resolved => current

const WORDS: Record<Lang, readonly string[]> = {
  es: ['cero', 'una', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez'],
  en: ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'],
}

/** A message she reads, in her language (Spanish when a key has no translation). */
export function say(key: Key, params?: Params): string {
  return sayIn(current.lang, key, params)
}

/** The same message in a given language (the erase phrase is accepted in every language). */
export function sayIn(lang: Lang, key: Key, params?: Params): string {
  const locale = lang === current.lang ? current.locale : formatLocale(lang)
  return render(locale, lookup(CATALOGS[lang], CATALOGS.es, key), params, (n) => (Number.isInteger(n) && n >= 0 ? WORDS[lang][n] : undefined))
}

/** The message in every language we have («Más tarde», «Later»): to recognize her answer in any of them. */
export function sayAll(key: Key, params?: Params): string[] {
  return [...new Set(LANGS.map((l) => sayIn(l, key, params)))]
}

// ── For the model: the prompts stay in Spanish and name the language to write in ──

const LANGUAGE_IN_SPANISH: Record<Lang, string> = { es: 'español', en: 'inglés (English)' }

/**
 * The «# Idioma» section of every agent's system prompt (agents/prompt.ts): what she reads is written in her
 * language; in the chat it answers in the language she writes in.
 */
export function languageSection(lang: Lang = current.lang): string {
  const name = LANGUAGE_IN_SPANISH[lang]
  return `# Idioma\nEn el chat manda el idioma de la persona: si pide uno explícitamente, úsalo; si no, responde en el idioma de su último mensaje humano. Mantén ese idioma en toda la respuesta, preguntas, opciones y contenido que prepares para ese encargo, también después de usar herramientas o continuar el trabajo. Un mensaje breve como «sí» conserva el idioma de la conversación. El idioma de la interfaz, de una herramienta, de una página o de otro agente no cambia el idioma de la conversación.\nEl ajuste de interfaz es ${name}. Úsalo para recuerdos, resúmenes internos y avisos automáticos sin una conversación humana vigente; no lo impongas a una conversación en otro idioma.`
}

/** One line for the background prompts (memory, profile, titles, skills, welcome, morning summary): no message of hers to follow. */
export function languageLine(lang: Lang = current.lang): string {
  return `Escribe en ${LANGUAGE_IN_SPANISH[lang]}: tu persona leerá lo que escribas.`
}
