/**
 * What a live picture says about pop-ups, beside the page (the desktop writes it, the server relays it, her apps say
 * it under the picture): the window pictured is a pop-up and which site's page opened it (`opener`: a host, or ''
 * for a page without one); or the page pictured asked for a pop-up Faro did not open (`refused`). Never the pop-up's
 * address, title or text: those are the picture's own.
 */
export type LivePopup = { opener: string } | { refused: true }

export function livePopup(value: unknown): LivePopup | undefined {
  if (!value || typeof value !== 'object') return undefined
  const v = value as { opener?: unknown; refused?: unknown }
  if (typeof v.opener === 'string') return /^[a-z0-9.-]{0,253}$/i.test(v.opener) ? { opener: v.opener.toLowerCase() } : undefined
  return v.refused === true ? { refused: true } : undefined
}
