import { useEffect } from 'react'
import type { Place } from '../App.tsx'
import type { Level } from '../views/Ajustes.tsx'
import { followServerLanguage } from '../i18n/index.ts'
import { startKeyboard } from './keyboard.ts'
import { openTap } from './notifications.ts'
import { hapticIfQuiet, mobileLayout, openExternal, platform, warmHaptics } from './platform.ts'
import { startPresence } from './presence.ts'
import { startStatusTap } from './status-tap.ts'
import { api, requestConversation, setState, useStore } from './store.ts'
import { applyTheme } from './theme.ts'
import { H24 } from '../fmt.ts'

/*
 * Where the page meets what it runs in: the Mac app (its menu, its commands, what it wants to know to stay quiet),
 * the iPhone (its keyboard, its status bar, its links) and a browser tab while developing. Nothing here draws.
 */

/** Once, before the first render: the theme, and what each host needs from the page. */
export function startShell() {
  const root = document.documentElement
  root.dataset.host = platform
  // Where the hour is written the 12-hour way («8:41 p. m.») it is twice as wide: the sheets that keep a column for it know.
  if (!H24) root.dataset.clock = '12'
  if (mobileLayout) root.dataset.phone = ''
  applyTheme()

  if (platform === 'mobile') {
    // WebKit shows pressed states on touch only when a touch listener exists; the same touch wakes the haptics.
    document.addEventListener('touchstart', warmHaptics, { passive: true })
    // Subtle, native Taptic feedback across controls on iPhone when the handler did not already fire its own haptic.
    document.addEventListener('click', (e) => {
      const target = e.target as Element | null
      const el = target?.closest?.('button:not(:disabled), [role="switch"], input[type="checkbox"], summary')
      if (!el) return
      if (
        el.matches(
          '.work-line, .bt-jump, .fz-also-btn, .fz-chip, .seg button, .words button, .sheet-item, .set-go, .set-back, [role="switch"], input[type="checkbox"], summary',
        )
      ) {
        hapticIfQuiet('selection')
      } else if (el.matches('.bt-ask-go, .bt-more, .answer-act, .idea, .to-end, .btn, .corner, .who, .mu-trigger, .mu-act, .mu-again, .sheet-ren, .sheet-del')) {
        hapticIfQuiet('soft')
      }
    })
    // The status bar follows the paper: dark text by day, light at night.
    void import('@capacitor/status-bar')
      .then(({ StatusBar, Style }) => {
        const dark = matchMedia('(prefers-color-scheme: dark)')
        const apply = () => {
          const theme = root.dataset.theme
          StatusBar.setStyle({ style: (theme ? theme === 'dark' : dark.matches) ? Style.Dark : Style.Light }).catch(() => undefined)
        }
        apply()
        dark.addEventListener('change', apply)
        new MutationObserver(apply).observe(root, { attributes: true, attributeFilter: ['data-theme'] })
      })
      .catch(() => undefined)
  }
  if (mobileLayout) {
    // The keyboard never shrinks the web view: the native shell says how much it covers, and what floats rides it.
    startKeyboard({ native: platform === 'mobile', simulate: import.meta.env.DEV && /[?&]kb\b/.test(location.search) })
    // A link opens in the in-app Safari sheet, never by throwing her out of Faro.
    document.addEventListener('click', (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      const link = (e.target as Element | null)?.closest?.('a[href]')
      if (!(link instanceof HTMLAnchorElement) || link.hasAttribute('download')) return
      let url: URL
      try {
        url = new URL(link.href)
      } catch {
        return
      }
      if (!/^https?:$/.test(url.protocol) || url.origin === location.origin || /^(127\.0\.0\.1|localhost|\[::1\])$/.test(url.hostname)) return
      e.preventDefault()
      openExternal(url.href)
    })
  }
  // A file dropped outside the chat must not replace the app with that file.
  for (const type of ['dragover', 'drop'] as const) window.addEventListener(type, (e) => e.preventDefault())
}

/** Where a destination of the Mac's menu (or a tapped notice) lands: one of the three places, or Ajustes. */
function placeOf(target: string): Place | 'settings' {
  if (target === 'faro' || target.startsWith('agent:')) return 'faro'
  if (target === 'finanzas') return 'finanzas'
  if (target === 'settings' || target.startsWith('settings:')) return 'settings'
  return 'bitacora'
}

/** Which page of Ajustes a `settings:…` menu command opens (`settings:actualizaciones` → «Esta Mac»). */
export function settingsLevelOf(target: string): Level | undefined {
  if (target === 'settings:actualizaciones' || target === 'settings:mac') return 'mac'
  if (target === 'settings:modelo') return 'modelo'
  if (target === 'settings:conexiones') return 'conexiones'
  if (target === 'settings:iphone') return 'iphone'
  if (target === 'settings:cofre') return 'cofre'
  return undefined
}

/**
 * While the app is on screen: presence, the server's language, the Mac's menu commands and what the Mac's menus
 * show (her agents, how many permissions wait). What the window shows, for the Mac's notices, and the number on the
 * icon are told by api/notifications.ts.
 */
export function useShell(place: Place, go: (p: Place) => void, openSettings: (level?: Level) => void) {
  const lang = useStore((s) => s.settings?.lang)
  const locale = useStore((s) => s.settings?.locale)
  const agents = useStore((s) => s.agents)
  const attention = useStore((s) => s.approvals.length)

  useEffect(() => startPresence(), [])
  // A tap on the iPhone's clock scrolls the place on screen to its top.
  useEffect(() => (platform === 'mobile' ? startStatusTap() : undefined), [])
  useEffect(() => followServerLanguage({ lang, locale }), [lang, locale])

  useEffect(() => {
    const desktop = window.faroDesktop
    if (!desktop?.onCommand) return
    return desktop.onCommand((c) => {
      const arg = c.arg as any
      switch (c.command) {
        case 'go': {
          const raw = String(arg ?? '')
          const to = placeOf(raw)
          if (to === 'settings') openSettings(settingsLevelOf(raw))
          else go(to)
          if (typeof arg === 'string' && arg.startsWith('agent:')) requestConversation(arg.slice(6), '')
          break
        }
        case 'open':
          if (arg?.agentId) requestConversation(arg.agentId, arg.conversationId ?? '')
          go('faro')
          break
        case 'newConversation':
          go('faro')
          window.dispatchEvent(new CustomEvent('faro:new-conversation'))
          break
        case 'newIncognito':
          // «Nueva de incógnito» is what it says: the page that opens is not kept and nothing is learned from it.
          go('faro')
          window.dispatchEvent(new CustomEvent('faro:new-conversation', { detail: { incognito: true } }))
          break
        case 'notification':
          openTap(arg) // a clicked system notification: seen and read everywhere, then where it points (api/notifications.ts)
          break
        case 'stop':
          window.dispatchEvent(new CustomEvent('faro:stop'))
          break
        case 'history':
          // «Conversaciones» (⌘Y): the sheet of agents and sessions, in the conversation.
          go('faro')
          window.dispatchEvent(new CustomEvent('faro:sessions'))
          break
        case 'paused':
          // Paused or resumed from the Mac's menu bar: what Ajustes and the Bitácora say follows.
          void api().get('/api/settings').then((settings) => setState({ settings })).catch(() => undefined)
          break
      }
    })
  }, [])

  useEffect(() => {
    window.faroDesktop?.setShellState?.({ agents: agents.map((a) => ({ id: a.id, name: a.name })), inChat: place === 'faro', attention })
  }, [agents, place, attention])
}
