/*
 * A tap on the iPhone's clock scrolls what is on screen to its top, as in every iOS app. The native shell takes the
 * tap (iOS would scroll nothing: every pane here is the page's own) and sends `faro:statusTap`; this says which pane
 * that is and scrolls it. Ajustes, when open, covers the rest; else the place on screen: the chat's thread, or the
 * place's own view.
 */

/** The pane the tap scrolls: Ajustes' if it is open, else the visible place's thread or view. */
export function statusTapTarget(root: ParentNode = document): HTMLElement | null {
  return root.querySelector<HTMLElement>('.aj-scroll') ?? root.querySelector<HTMLElement>('.view:not([inert]) .thread') ?? root.querySelector<HTMLElement>('.view:not([inert])')
}

/** Listens for the native shell's tap on the status bar; returns what stops it. */
export function startStatusTap(): () => void {
  const on = () => statusTapTarget()?.scrollTo({ top: 0, behavior: 'smooth' })
  window.addEventListener('faro:statusTap', on)
  return () => window.removeEventListener('faro:statusTap', on)
}
