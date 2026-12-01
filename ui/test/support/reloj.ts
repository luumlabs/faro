/*
 * Her locale as the app keeps it (`faro.lang`, `faro.locale` in the window's storage), set before any module of the app
 * is loaded: i18n/index.ts reads it once, at import, as the app does when it starts. A test of one clock per file (node
 * runs each file on its own).
 */
export function withLocale(locale: string): void {
  const kept: Record<string, string> = { 'faro.lang': locale.slice(0, 2), 'faro.locale': locale }
  const g = globalThis as Record<string, unknown>
  g.window = { localStorage: { getItem: (k: string) => kept[k] ?? null, setItem: () => {} }, addEventListener() {}, removeEventListener() {} }
  g.document = { documentElement: { lang: '', dataset: {}, classList: { add() {}, remove() {} } } }
}
