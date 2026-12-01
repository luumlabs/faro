/** Optional negative evidence about an operation. Absence is legacy/unspecified, never proof of success. */
export type ToolOutcome = 'blocked' | 'unverified'

export function toolOutcome(value: unknown): ToolOutcome | undefined {
  return value === 'blocked' || value === 'unverified' ? value : undefined
}

/**
 * Evidence about what the operation reached, separate from success: `observed` means a change was seen after it, never
 * that it did what was wanted; `unknown` means it may have been sent and not checked. Absence is legacy/unspecified,
 * never proof of effect.
 */
export type ToolEffect = 'none' | 'sent' | 'observed' | 'unknown'

export function toolEffect(value: unknown): ToolEffect | undefined {
  return value === 'none' || value === 'sent' || value === 'observed' || value === 'unknown' ? value : undefined
}

/** What has to happen next after this receipt. Absence is unspecified, never «nothing to do». */
export type ToolNext = 'none' | 'observe' | 'select_target' | 'fix_request' | 'user_action' | 'report'

export function toolNext(value: unknown): ToolNext | undefined {
  return value === 'none' || value === 'observe' || value === 'select_target' || value === 'fix_request' || value === 'user_action' || value === 'report' ? value : undefined
}

/** Narrow compatibility for Faro's own pre-contract browser receipts, never a search through page text. */
export function legacyBrowserOutcome(name: string, content: string): ToolOutcome | undefined {
  if (!name.startsWith('browser_')) return undefined
  const lead = content.split('\n\n', 1)[0] ?? ''
  if (/^(?:Tu persona te devolvió el control del navegador \(pulsó «Listo, sigue»\)\. )?(?:Cloudflare rechazó la verificación \(código (?:300|600)\d{3}\)\.|La página (?:sigue bloqueada por una|está bloqueada por una) verificación humana)/.test(lead)) return 'blocked'
  if (/^Tu persona te devolvió el control del navegador(?:, pero no pude leer| \(pulsó «Listo, sigue»\)\. Comprueba el resultado)/.test(lead)) return 'unverified'
  return undefined
}
