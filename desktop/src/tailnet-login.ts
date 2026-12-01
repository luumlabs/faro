/*
 * Signing this Mac in to Tailscale (Ajustes › Tu iPhone o iPad › «Iniciar sesión», and the trouble notice): the node's
 * one-time login link opens in her own browser. Google refuses a sign-in inside an app's window («This browser or app
 * may not be secure»), and passkeys do not work there either: in her browser she uses the account and the passkeys
 * she already has, and nothing of that sign-in is kept by Faro. The Tailscale node finishes the login whichever
 * browser completes it (tailnet.ts); once it is running she is told, once. No Electron here: the desktop tests drive it.
 */

export interface TailnetSignIn {
  /** The node's login link, while it needs one. */
  authURL: () => string | undefined
  /** Hands an address to macOS (shell.openExternal). */
  openExternal: (url: string) => Promise<void> | void
  /** Every change of the node's state (tailnet.ts onChange); returns how to stop listening. */
  onChange: (fn: (s: { state: string }) => void) => () => void
  /** The node is running: «Red privada lista». */
  ready: () => void
}

/** Returns the function behind «Iniciar sesión»: opens the link (https only) and tells her once when the node runs. */
export function tailnetSignIn(d: TailnetSignIn): () => boolean {
  let watching: (() => void) | undefined
  return () => {
    const url = d.authURL()
    if (!url || !/^https:\/\//i.test(url)) return false
    void Promise.resolve(d.openExternal(url)).catch(() => undefined)
    // Pressed again before she finished: the link opens again, the notice still comes once.
    if (!watching) {
      const off = d.onChange((s) => {
        if (s.state !== 'running') return
        off()
        watching = undefined
        d.ready()
      })
      watching = off
    }
    return true
  }
}
