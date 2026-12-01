import { contextBridge, ipcRenderer } from 'electron'
import type { ProtectedSetupAction } from '../../shared/protected-access.ts'

/*
 * The renderer gets the local server address and the admin token, plus a few actions that run in the main
 * process. The token comes over IPC (not argv, which any process can list); Touch ID–backed decisions never
 * expose the strong token to the page. The same bridge serves the window and the ⌥Space quick panel; the main
 * process checks which one is asking.
 */
const boot: { serverUrl: string; token: string; strongProof?: 'touchid' | 'password'; locale?: string } = ipcRenderer.sendSync('faro:bootstrap') ?? { serverUrl: '', token: '' }

/** Subscribes to a main-process message; returns the unsubscribe. */
function listen<T>(channel: string, cb: (value: T) => void) {
  const listener = (_e: unknown, value: T) => cb(value)
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

contextBridge.exposeInMainWorld('faroDesktop', {
  platform: 'desktop',
  serverUrl: boot.serverUrl,
  token: boot.token,
  /** How this Mac confirms sensitive actions: 'touchid', or 'password' (macOS owner authentication, no Touch ID). */
  strongProof: boot.strongProof,
  /** The Mac's region (i18n: «Idioma: Como tu Mac»). */
  locale: boot.locale ?? '',
  decideStrong: (approvalId: string, decision: string, rule?: unknown) => ipcRenderer.invoke('faro:decideStrong', approvalId, decision, rule),
  deleteRulesStrong: (ids: string[]) => ipcRenderer.invoke('faro:deleteRulesStrong', ids),
  setAutonomyStrong: (mode: 'auto' | 'ask') => ipcRenderer.invoke('faro:setAutonomyStrong', mode),
  // Notifications: the main process shows the server's notices itself (notifications.ts); the page posts its own
  // (an update, an answer that must wait) with `notify`. A click comes back as the `notification` command.
  notify: (title: string, body: string, opts?: { id?: string; tap?: unknown; force?: boolean; actions?: string[]; reply?: string }) => ipcRenderer.send('faro:notify', title, body, opts),
  notifyStatus: () => ipcRenderer.invoke('faro:notifyStatus'),
  /** What the page shows (view, chats, on screen): a notice about the conversation she is reading stays quiet. */
  noticeContext: (ctx: unknown) => ipcRenderer.send('faro:noticeContext', ctx),
  setBadge: (count: number) => ipcRenderer.send('faro:badge', count),
  claudeLogin: () => navigator.userActivation.isActive ? ipcRenderer.invoke('faro:claudeLogin') : Promise.resolve(false),
  openExternal: (url: string) => ipcRenderer.send('faro:openExternal', url),
  /** The system's own context menu over a card or selected words: it answers the id of the line she chose, or null. */
  menu: (items: unknown) => ipcRenderer.invoke('faro:menu', items),
  tailnet: () => ipcRenderer.invoke('faro:tailnet'),
  tailnetLogin: () => ipcRenderer.invoke('faro:tailnetLogin'),
  /** Signs this Mac's node out of Tailscale; resolves once it is out (status `logged_out`, then `needs_login`). */
  tailnetLogout: () => ipcRenderer.invoke('faro:tailnetLogout'),
  askMicrophone: () => ipcRenderer.invoke('faro:askMicrophone'),
  /** «Dar acceso a tu Mac»: Accessibility and Screen Recording for Faro, read live, and whose row decides; never prompts. */
  macAccess: () => ipcRenderer.invoke('faro:macAccess'),
  protectedSetup: (action: ProtectedSetupAction) => ipcRenderer.invoke('faro:protectedSetup', action),
  /** Opens System Settings at that permission's list (and only then asks macOS to put Faro on it). */
  openPrivacyPane: (which: 'accessibility' | 'screen') => ipcRenderer.invoke('faro:openPrivacyPane', which),
  /** «Reparar»: takes Faro's old row out of that list, adds Faro again and opens it ({ reset, fix? }). */
  repairPrivacyPane: (which: 'accessibility' | 'screen') => ipcRenderer.invoke('faro:repairPrivacyPane', which),
  onTailnet: (cb: (s: unknown) => void) => listen('faro:tailnet', cb),
  confirm: (o: { title: string; message?: string; action: string }) => ipcRenderer.invoke('faro:confirm', o),
  getLoginItem: () => ipcRenderer.invoke('faro:getLoginItem'),
  setLoginItem: (open: boolean) => ipcRenderer.invoke('faro:setLoginItem', open),
  setTheme: (pref: 'system' | 'light' | 'dark') => ipcRenderer.send('faro:setTheme', pref),
  // Updates from GitHub Releases (desktop/src/updater.ts): the state, «Buscar actualizaciones», «Actualizar ahora».
  updates: {
    state: () => ipcRenderer.invoke('faro:updates:state'),
    check: () => ipcRenderer.invoke('faro:updates:check'),
    install: () => ipcRenderer.invoke('faro:updates:install'),
    rollback: () => ipcRenderer.invoke('faro:updates:rollback'),
    onState: (cb: (s: unknown) => void) => listen('faro:updates', cb),
  },

  // ── Mac shell ──
  /** Menu bar, tray and quick-panel commands. Subscribing tells the main process the page is listening. */
  onCommand: (cb: (c: { command: string; arg?: unknown }) => void) => {
    const off = listen('faro:command', cb)
    ipcRenderer.send('faro:shellReady')
    return off
  },
  setShellState: (state: unknown) => ipcRenderer.send('faro:shellState', state),
  setPaused: (paused: boolean) => ipcRenderer.invoke('faro:setPaused', paused),
  quickHide: () => ipcRenderer.send('faro:quickHide'),
  quickResize: (height: number) => ipcRenderer.send('faro:quickResize', height),
  openMain: (target?: unknown) => ipcRenderer.send('faro:openMain', target),
  onQuickShown: (cb: () => void) => listen('faro:quickShown', () => cb()),
})
