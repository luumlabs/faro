/*
 * A page or an app of Faro's waiting for a verification code, as the server says it (server/src/services/codes.ts):
 * the list in /api/state replaces what an app had each time it connects, and `code.waiting` events keep it current.
 * While one waits, the chat shows a box for it (chat/Handoff.tsx) and a code she writes in the chat goes there too
 * (views/Faro.tsx): straight to that field, never to the model, never kept on this screen.
 *
 * Pure helpers, tested in ui/test/codigos.test.ts.
 */

export interface CodeWait {
  id: string
  /** `field`: a step waits with the field; `handoff`: a «Te toca» she holds asks for it. */
  kind: 'field' | 'handoff'
  surface: 'browser' | 'mac'
  /** The page's site, or the app. */
  place: string
  /** `place` is a site: always in Faro's browser; on the Mac, a page of her own browser. */
  web: boolean
  /** Faro is also looking for it in her Mensajes and her mail. */
  looking: boolean
  since: number
}

function entry(w: any): CodeWait | undefined {
  if (!w || typeof w.id !== 'string' || typeof w.place !== 'string') return undefined
  return {
    id: w.id,
    kind: w.kind === 'handoff' ? 'handoff' : 'field',
    surface: w.surface === 'mac' ? 'mac' : 'browser',
    place: w.place,
    web: w.surface !== 'mac' || w.web === true,
    looking: w.looking === true,
    since: typeof w.since === 'number' ? w.since : Date.now(),
  }
}

/** The server's list (/api/state → codes), by conversation. */
export function codesFrom(list: unknown): Record<string, CodeWait> {
  const out: Record<string, CodeWait> = {}
  if (!Array.isArray(list)) return out
  for (const w of list) {
    const e = entry(w)
    if (e && typeof w.conversationId === 'string') out[w.conversationId] = e
  }
  return out
}

/** One `code.waiting` event: a box opens (or replaces the one before), or closes. */
export function applyCodeWait(codes: Record<string, CodeWait>, e: any): Record<string, CodeWait> {
  if (!e || typeof e.conversationId !== 'string') return codes
  const next = { ...codes }
  const w = entry(e.wait)
  if (w) next[e.conversationId] = w
  else delete next[e.conversationId]
  return next
}

/** What a page or an app is called on the box: a site as it is, an app's id by its last part. */
export function codePlace(w: Pick<CodeWait, 'surface' | 'place'> & { web?: boolean }): string {
  if (w.surface === 'browser' || w.web) return w.place
  const last = w.place.split('.').at(-1) ?? w.place
  return /^[a-z0-9-]+(\.[a-z0-9-]+){2,}$/i.test(w.place) ? last : w.place
}
