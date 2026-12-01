import { useSyncExternalStore } from 'react'
import { t } from '../i18n/index.ts'

/*
 * Apariencia: follow the system, or keep Faro light or dark whatever the system says. The choice lives on this
 * device (a phone in dark mode can still show Faro by day) and lands as data-theme on <html>, which every sheet
 * already reads; the Mac's window (its paper behind the page, the quick panel) follows through nativeTheme.
 *
 * Faro is dark unless told otherwise: ink on a matte black page is its first look. Following the system is a choice
 * like the other two, so it is the one that gets saved too.
 */

export type ThemePref = 'system' | 'light' | 'dark'

const KEY = 'faro.theme'
const DEFAULT: ThemePref = 'system'
const listeners = new Set<() => void>()

export function themePref(): ThemePref {
  try {
    const v = localStorage.getItem(KEY)
    return v === 'light' || v === 'dark' || v === 'system' ? v : DEFAULT
  } catch {
    return DEFAULT
  }
}

/** Puts the saved choice on <html>; called once before the first render, so nothing flashes. */
export function applyTheme(pref: ThemePref = themePref()) {
  const root = document.documentElement
  if (pref === 'system') delete root.dataset.theme
  else root.dataset.theme = pref
  window.faroDesktop?.setTheme?.(pref)
}

export function setThemePref(pref: ThemePref) {
  try {
    if (pref === DEFAULT) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, pref)
  } catch {}
  applyTheme(pref)
  for (const l of listeners) l()
}

export function useThemePref(): ThemePref {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    themePref,
    themePref,
  )
}

// On load, before anything is drawn: every window (the quick panel too, which never starts the shell) opens in its
// saved look, dark when nothing is saved.
if (typeof document !== 'undefined') applyTheme()

export const THEME_OPTIONS: { value: ThemePref; label: string }[] = [
  { value: 'system', label: t('theme.automatica') },
  { value: 'light', label: t('theme.clara') },
  { value: 'dark', label: t('theme.oscura') },
]
