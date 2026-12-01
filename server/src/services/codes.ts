import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { App } from '../app.ts'
import { bus } from '../bus.ts'
import { autonomyOf } from '../gate/policy.ts'
import { HUMAN_SOURCES } from '../agents/conversations.ts'
import { siteOf } from '../tools/provenance.ts'
import { codeConsent, codeGiven, codeInChat } from '../../../shared/code-given.ts'
import { UserError } from '../util.ts'
import { say } from '../i18n/index.ts'

/*
 * The verification codes that reach her, as Faro may use them (she asked for it on 16 Nov 2026: «deja que Faro pueda
 * poner códigos de verificación si yo le digo que puede hacerlo»).
 *
 *  - May it read them? Her switch in Ajustes › Cofre (`codes.allowed`, off by default, from any of her devices), her
 *    own words in this chat («puedes usar el código que me llegue»; «no uses mis códigos» takes it back), or her
 *    «Automático», which already let Faro type the ones it read. Only her own messages count: never what Faro read.
 *  - A page or an app waiting for one (tools/browser.ts browser_code, tools/computer.ts mac_code, and a «Te toca» that
 *    asks for one): every app shows a box for it, and what she types there or in the chat goes straight to that field.
 *  - A code she gave while a «Te toca» held the window waits here, for that site or app only, until the agent puts it
 *    in its field a moment later. A page's site is never an app's name: a code given for a page of her browser on the
 *    Mac goes to that site's pages only, and one given for the browser as an app never into a page.
 *  - What she sends answers the wait she saw (its id): one that took its place meanwhile does not get it.
 *
 * Nothing is kept: a code she gave is held in memory for minutes at most and leaves when it is used; the codes Faro
 * already put in are kept as keyed digests, only so the same one is never put twice and so what a page or an app says
 * of one afterwards (for half an hour) is hidden from the model. No code reaches the model, the memory, the logs or the
 * Cofre from here.
 */

export const CODES_SETTING = 'codes.allowed'

/** Why Faro may read her codes in this conversation, or undefined: it may not. */
export type CodesLeave = 'words' | 'setting' | 'auto'

type Reader = Pick<App, 'db'> & { policy?: { autonomy?: () => 'auto' | 'ask' } }

/**
 * Whether Faro may look for her codes in her Mensajes and her mail in this conversation. Her last word on it in this
 * chat wins (either way), then her switch, then «Automático».
 */
export function codesAllowed(app: Reader, conversationId: string): CodesLeave | undefined {
  let words: 'allow' | 'deny' | undefined
  try {
    const rows = app.db.all<{ content: string }>(
      `SELECT content FROM messages WHERE conversation_id = ? AND role = 'user' AND hidden = 0 AND source IN (${HUMAN_SOURCES.map(() => '?').join(', ')}) ORDER BY seq`,
      conversationId,
      ...HUMAN_SOURCES,
    )
    for (const r of rows) words = codeConsent(r.content) ?? words
  } catch {}
  if (words === 'deny') return undefined
  if (words === 'allow') return 'words'
  if (app.db.setting<boolean>(CODES_SETTING, false) === true) return 'setting'
  return autonomyOf(app as any) === 'auto' ? 'auto' : undefined
}

// ── What waits for a code ──

/** `field`: a step waits with its field (it puts what comes); `handoff`: a «Te toca» she holds asks for one. */
export type WaitKind = 'field' | 'handoff'

export interface CodeWait {
  id: string
  kind: WaitKind
  surface: 'browser' | 'mac'
  /** The page's site or the app's name: the only place what she gives goes. */
  place: string
  /** `place` is a web site (always in Faro's browser; on the Mac, a page of her browser), else an app's name. */
  web: boolean
  /** Faro looks for it in her Mensajes and her mail meanwhile (it may). */
  looking: boolean
  since: number
}

interface Open extends CodeWait {
  /** The step that waits: what she gives goes to it. */
  take?: (code: string) => void
}

const waits = new Map<string, Open>()

/** What the apps see of a wait: never a code, which never comes back from here anyway. */
const view = (conversationId: string, w: CodeWait) => ({ conversationId, id: w.id, kind: w.kind, surface: w.surface, place: w.place, web: w.web, looking: w.looking, since: w.since })

function publish(conversationId: string) {
  const w = waits.get(conversationId)
  bus.publish({ type: 'code.waiting', conversationId, wait: w ? view(conversationId, w) : null })
}

/** Every wait now, for /api/state. */
export function codeWaits() {
  return [...waits.entries()].map(([conversationId, w]) => view(conversationId, w))
}

/** What waits for a code in this conversation, if anything. */
export function codeWaiting(conversationId: string): CodeWait | undefined {
  const w = waits.get(conversationId)
  return w && { id: w.id, kind: w.kind, surface: w.surface, place: w.place, web: w.web, looking: w.looking, since: w.since }
}

/** Resolves a conversation currently waiting for a 2FA code (preferring `preferred`, else a single active wait). */
export function waitingCodeConversation(preferred?: string): string | undefined {
  if (preferred && waits.has(preferred)) return preferred
  if (waits.size === 1) return waits.keys().next().value
  return undefined
}

/** Clears all in-memory 2FA waits, given codes, and digests (called on full privacy erasure). */
export function clearCodeMemory() {
  const ids = [...waits.keys()]
  waits.clear()
  given.clear()
  used.clear()
  put.clear()
  for (const id of ids) bus.publish({ type: 'code.waiting', conversationId: id, wait: null })
}

/**
 * A page or an app of this conversation waits for a code: the apps show the box. `take` (a step that waits with its
 * field) gets what she gives. Close it when the wait is over, whatever ended it.
 */
export function openCodeWait(conversationId: string, w: Omit<CodeWait, 'id' | 'since' | 'web'> & { web?: boolean }, take?: (code: string) => void): { id: string; close: () => void } {
  const id = randomUUID()
  // In Faro's browser every place is a site; on the Mac, an app unless the step says it is a page of her browser.
  waits.set(conversationId, { ...w, web: w.surface === 'browser' || w.web === true, id, since: Date.now(), take })
  publish(conversationId)
  return { id, close: () => closeCodeWait(conversationId, id) }
}

/** That wait is over (by its id: a newer one stays); without an id, the «Te toca» one of this conversation. */
export function closeCodeWait(conversationId: string, id?: string) {
  const w = waits.get(conversationId)
  if (!w || (id ? w.id !== id : w.kind !== 'handoff')) return
  waits.delete(conversationId)
  publish(conversationId)
}

// ── What she gives ──

/** How long a code she gave while she held the window waits for its field. */
export const GIVEN_MS = 5 * 60_000
const given = new Map<string, { code: string; place: string; surface: 'browser' | 'mac'; web: boolean; until: number }>()

/**
 * She typed a code for what waits in this conversation (the box, or the chat). A step that waits gets it now; a «Te
 * toca» keeps it for its site or app a few minutes, and its wait ends (she then gives the window back). Undefined:
 * nothing waits here, or (`waitId`, the wait she typed it for) what waits now is another.
 */
export function giveCode(conversationId: string, code: string, waitId?: string): CodeWait | undefined {
  const w = waits.get(conversationId)
  if (!w || (waitId && w.id !== waitId)) return undefined
  if (w.take) w.take(code)
  else given.set(conversationId, { code, place: w.place, surface: w.surface, web: w.web, until: Date.now() + GIVEN_MS })
  waits.delete(conversationId)
  publish(conversationId)
  return { id: w.id, kind: w.kind, surface: w.surface, place: w.place, web: w.web, looking: w.looking, since: w.since }
}

/** How her bubble shows a code she gave in the chat. */
export const MASK = '••••••'

/**
 * A code she typed for what waits in this conversation, in the box under its card or in the chat. It goes there; the
 * thread keeps only her bubble with the mask and where it went (source `code`: no model, memory or title reads it).
 * Refused, in her words, when it is not a code, nothing waits for one, or (`waitId`, the wait her screen showed) what
 * waits now is another. What waited is answered (where it went, and whether a «Te toca» she holds is to be given back).
 */
export function herCode(app: Pick<App, 'conversations'>, conversationId: string, text: unknown, waitId?: unknown): CodeWait {
  const code = codeGiven(String(text ?? '').slice(0, 64))
  if (!code) throw new UserError(say('http.codigoNoParece'), 422)
  const asked = typeof waitId === 'string' && waitId ? waitId : undefined
  const w = giveCode(conversationId, code, asked)
  if (!w) {
    const now = waits.get(conversationId)
    throw new UserError(now ? say('http.esperaOtroCodigo', { place: now.place }) : say('http.nadaEsperaUnCodigo'), 409)
  }
  app.conversations.add(conversationId, { role: 'user', source: 'code', content: MASK, meta: { codePlace: w.place } })
  return w
}

/**
 * A code she wrote in the chat (by an app that did not send it to /code itself) for what waits in this conversation:
 * only what can be nothing but a code, and only while something waits here. Her other words go on to Faro.
 */
export function chatCode(conversationId: string, text: unknown, attached = false): string | undefined {
  if (attached || !waits.has(conversationId)) return undefined
  return codeInChat(String(text ?? '').slice(0, 64))
}

const samePlace = (web: boolean, a: string, b: string) => (web ? siteOf(a) === siteOf(b) : a.trim().toLowerCase() === b.trim().toLowerCase())

/**
 * A code she gave for this site or app a moment ago, taken (it is used once). Another place's never comes out, and a
 * site's is never an app's (`web`: the place is a site; always in Faro's browser).
 */
export function takeGivenCode(conversationId: string, surface: 'browser' | 'mac', place: string, web = surface === 'browser'): string | undefined {
  const g = given.get(conversationId)
  if (!g || g.until <= Date.now()) {
    given.delete(conversationId)
    return undefined
  }
  if (g.surface !== surface || g.web !== web || !samePlace(web, g.place, place)) return undefined
  given.delete(conversationId)
  return g.code
}

/** Where a code she gave still waits to be put (not the code). */
export function givenFor(conversationId: string): { place: string; surface: 'browser' | 'mac'; web: boolean } | undefined {
  const g = given.get(conversationId)
  if (!g || g.until <= Date.now()) return undefined
  return { place: g.place, surface: g.surface, web: g.web }
}

/** A code she gave goes back to wait (its field could not be found): a few minutes more, for that place only. */
export function keepGivenCode(conversationId: string, code: string, surface: 'browser' | 'mac', place: string, until = Date.now() + GIVEN_MS, web = surface === 'browser') {
  given.set(conversationId, { code, place, surface, web, until })
}

// ── What Faro put ──

const KEY = randomBytes(32)
const digest = (s: string) => createHmac('sha256', KEY).update(s).digest('base64')
const used = new Map<string, Set<string>>()

/** How long what a page says of a code Faro put is hidden from the model: a code is long dead by then. */
export const PUT_HIDDEN_MS = 30 * 60_000
/** Conversation → the codes Faro put there lately, as they are compared (digests of their letters and digits, in capitals). */
const put = new Map<string, { digest: string; length: number; until: number }[]>()
const canonical = (code: string) => code.replace(/[^\p{L}\p{N}]/gu, '').toUpperCase()

/** Faro put this code in a field of this conversation: the finder never puts it again, and the model never reads it back. */
export function noteCodeUsed(conversationId: string, code: string) {
  const mine = used.get(conversationId) ?? new Set<string>()
  mine.add(digest(code))
  used.delete(conversationId)
  used.set(conversationId, mine)
  if (used.size > 500) used.delete(used.keys().next().value!)
  const form = canonical(code)
  if (form.length < 4) return
  const now = Date.now()
  const shown = (put.get(conversationId) ?? []).filter((p) => p.until > now && p.digest !== digest(form))
  put.delete(conversationId)
  put.set(conversationId, [...shown, { digest: digest(form), length: form.length, until: now + PUT_HIDDEN_MS }].slice(-20))
  if (put.size > 500) put.delete(put.keys().next().value!)
}

export function codeUsed(conversationId: string, code: string): boolean {
  return !!used.get(conversationId)?.has(digest(code))
}

/** Letters and digits one after another, with at most one space, dot or hyphen between two of them. */
const RUN = /[\p{L}\p{N}](?:[ .\-_\u2010-\u2015]?[\p{L}\p{N}])*/gu

/**
 * A text the model is about to read, without the codes Faro put in this conversation lately however the page says
 * them back: whole, grouped («482 913», «482-913»), spaced out («4 8 2 9 1 3»), in small letters. Only those
 * characters are covered, with `mask`; the rest of the text stays as it is.
 */
export function withoutCodesPut(conversationId: string, text: string, mask = '••••••'): string {
  const now = Date.now()
  const shown = (put.get(conversationId) ?? []).filter((p) => p.until > now)
  if (!shown.length || !text) return text
  const lengths = [...new Set(shown.map((p) => p.length))]
  const digests = new Set(shown.map((p) => p.digest))
  const spans: [number, number][] = []
  for (const m of text.matchAll(RUN)) {
    // Where each letter or digit of the run is in the text.
    const at: number[] = []
    let form = ''
    for (let i = 0; i < m[0].length; i++) {
      if (!/[\p{L}\p{N}]/u.test(m[0][i]!)) continue
      at.push(m.index + i)
      form += m[0][i]!.toUpperCase()
    }
    if (!/\d/.test(form)) continue
    for (const n of lengths) {
      for (let i = 0; i + n <= form.length; i++) {
        const piece = form.slice(i, i + n)
        if (/\d/.test(piece) && digests.has(digest(piece))) spans.push([at[i]!, at[i + n - 1]! + 1])
      }
    }
  }
  if (!spans.length) return text
  spans.sort((a, b) => a[0] - b[0])
  let out = ''
  let from = 0
  for (const [start, end] of spans) {
    if (end <= from) continue
    out += text.slice(from, Math.max(from, start)) + (start >= from ? mask : '')
    from = end
  }
  return out + text.slice(from)
}
