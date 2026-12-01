/*
 * The Mac app's own words (menus, the menu-bar icon, dialogs, native notifications, the Touch ID reasons): the same
 * language as the rest of Faro. It starts from the language last seen (or the Mac's) and follows the server's
 * setting (Ajustes › Tú › Idioma); main.ts rebuilds the menu and the tray when it changes.
 */

import es from './es/index.ts'
import en from './en/index.ts'
import { formatLocale, isLang, lookup, pickLang, render, type KeyOf, type Lang, type Msg, type Params } from './core.ts'

export { isLang, pickLang, type Lang, type Params }
export type Key = KeyOf<typeof es>

type Catalog = Record<string, Record<string, Msg> | undefined>
const CATALOGS: Record<Lang, Catalog> = { es: es as Catalog, en: en as Catalog }

let lang: Lang = 'es'
let locale = 'es-ES'

/** The Mac app's language now. */
export const currentLang = (): Lang => lang
export const currentLocale = (): string => locale

/** Sets the language (and the locale for dates and numbers). Returns whether it changed. */
export function setLanguage(next: Lang, nextLocale?: string): boolean {
  const changed = next !== lang
  lang = next
  locale = nextLocale && nextLocale.startsWith(next) ? nextLocale : formatLocale(next, nextLocale)
  return changed
}

const WORDS: Record<Lang, readonly string[]> = {
  es: ['cero', 'una', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez'],
  en: ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'],
}

/** A message of the Mac app, in her language (Spanish when a key has no translation). */
export function t(key: Key, params?: Params): string {
  return render(locale, lookup(CATALOGS[lang], CATALOGS.es, key), params, (n) => (Number.isInteger(n) && n >= 0 ? WORDS[lang][n] : undefined))
}
