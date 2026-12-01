/**
 * What the page gets from `faro:bootstrap`. The admin token goes only while the server Faro started is up: a restart
 * rotates every token the moment it begins, but the new child listens seconds later, and in that gap anything can
 * hold the port. A page loaded then gets no token (it shows its waiting state) and is reloaded by
 * `server.onRestart` once the new server is ready.
 */
export function bootstrapPayload(o: { url: string; token: string; up: boolean; strongProof: 'touchid' | 'password'; locale: string }) {
  return { serverUrl: o.url, token: o.up ? o.token : '', strongProof: o.strongProof, locale: o.locale }
}

/** The part of a BrowserWindow `reloadPages` needs. */
interface ReloadablePage {
  isDestroyed(): boolean
  webContents: { reload(): void }
}

/**
 * Pages that loaded without the server's token get it by loading again: the ones open when a server comes back
 * (`server.onRestart`) and the ones the person opened while the first start was still going (menu-bar icon, Dock,
 * ⌥Space), whose preload froze an empty token. `afterLoad` is the caller's wait for the files check; a page closed
 * meanwhile is left alone.
 */
export function reloadPages(pages: Array<ReloadablePage | undefined>, afterLoad: (load: () => void) => void) {
  for (const page of pages)
    if (page && !page.isDestroyed())
      afterLoad(() => {
        if (!page.isDestroyed()) page.webContents.reload()
      })
}
