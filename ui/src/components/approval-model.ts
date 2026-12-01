/*
 * What a permission card must show and when its keys answer, decided without React or the catalog so the rules can
 * be tested as they are (ui/test/approval-card.test.ts) and carried to another interface. ApprovalCard.tsx only
 * draws what this file returns.
 *
 * The rules (audit of 10 Nov 2026, A4 · A5 · M4):
 *  - No row is ever dropped because its words also appear in the title: a model writes the title's subject, so «CC»
 *    could hide behind it. Only what the money header already shows (the figure, the store, the site) is not repeated.
 *  - Who a message goes to, its subject and its words, and what a command is, where it runs and whether it has
 *    network — and what a stop will end or a replace will end (the job, by its command) — are on the card itself:
 *    never behind «Details», never cut without saying so.
 *  - An approval the server marks `tainted` always says so: with the source's name when a known tool read it since
 *    she last spoke, in general words otherwise. Never silent.
 *  - Esc / ⌘↩ answer only a card that has been on screen a moment, never a held key, and always the request that
 *    has waited longest.
 */

import { herWord } from '../../../shared/her-words.ts'

export type Row = readonly [key: string, value: string]

/**
 * A request's details as words. The model writes the arguments a card shows, and nothing checks their types: a list
 * or a number where a text was expected must not crash the card (and with it every screen) for the hours the request
 * waits. Anything that is not text becomes its text; no details at all become none.
 */
export function plainDetails(details: unknown): Record<string, string> {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(details as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v
    else if (v === undefined || v === null) out[k] = ''
    else if (typeof v === 'object') {
      try {
        out[k] = JSON.stringify(v) ?? ''
      } catch {
        out[k] = String(v)
      }
    } else out[k] = String(v)
  }
  return out
}

/** Detail rows that say why it asks: a plain sentence at the foot of «Details». */
export const WHY = new Set(['Por qué', 'Por qué te pregunto', 'Motivo', 'Razón'])

/** Detail rows that are a message's words: shown as the letter itself, under Para and Asunto. */
export const BODY = /^(Mensaje|Cuerpo|Texto|Contenido)$/

/** The envelope: everyone it goes to and its subject. Always on the card, all of them, whole. */
export const ENVELOPE = new Set(['Para', 'CC', 'CCO', 'BCC', 'Asunto'])

/**
 * What will run, where, and whether it reaches the network; and, for the terminal's process tools, which job it is
 * (`Proceso`, `Sesión`, `Alcance`) and which one a replace ends (`Sustituye`). Always on the card, before any answer.
 */
export const RUN = new Set(['Comando', 'Carpeta', 'Red', 'Internet', 'Proceso', 'Sesión', 'Alcance', 'Sustituye'])

/**
 * The terms of a standing trust for a store (payment_trust: «pay there without asking me again») and of a purchase
 * authorized ahead (purchase_authorize: «find it and buy it if it costs up to 60»). Her yes to them lasts beyond
 * this card, so every one of them is on it, none behind «Details». `Tope por compra` is always sent for such a
 * request and marks it.
 */
export const TRUST_TERMS = new Set(['Compra', 'Sitio', 'Tope por compra', 'Presupuesto', 'Pagos', 'Moneda', 'Caduca', 'Vale para', 'Sustituye', 'Tu orden'])
const TRUST_MARK = 'Tope por compra'

/**
 * What the request is about, in her words, stays on the card: when and where an event is, what a note will say…
 * (after the envelope, up to three rows in all). Everything else (an element of the page, the steps…) is how it
 * will be done: behind «Details».
 */
export const LEAD = new Set(['En respuesta a', 'Cuándo', 'Lugar', 'Título', 'Queda así', 'Recuerdo', 'Atajo', 'Cuenta'])

export interface CardRows {
  /** Envelope first (never trimmed), then what it is about. */
  lead: Row[]
  /** The command, its folder, its network. */
  run: Row[]
  /** The message's own words. */
  body?: Row
  why?: string
  /** Behind «Details». */
  technical: Row[]
}

const same = (a: string, b: string | undefined) => !!b && a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * An approval's details, each in its place on the card. `money`: the card has the money header (amount · site ·
 * store), which is the only thing a row may repeat without being shown again; `noCard`: «Tarjeta» says there is none
 * (the card says so in a sentence instead).
 */
export function cardRows(details: Record<string, unknown>, o: { money?: boolean; site?: string; store?: string; noCard?: boolean } = {}): CardRows {
  const rows: Row[] = Object.entries(details ?? {})
    .map(([k, v]) => [k, v === undefined || v === null ? '' : String(v)] as const)
    .filter(([, v]) => v.trim())
    // In the money header already: the figure («Total»), the store beside the site, and the very same site.
    .filter(([k, v]) => !(o.money && (k === 'Total' || k === 'Tienda' || (k === 'Sitio' && same(v, o.site)))))
    .filter(([k]) => !(k === 'Tarjeta' && o.noCard))
  const why = rows.find(([k]) => WHY.has(k))?.[1]
  const body = rows.find(([k]) => BODY.test(k))
  // What it buys and with which card sit under the amount, as a receipt.
  const rest = rows.filter(([k]) => !WHY.has(k) && k !== body?.[0] && !(o.money && (k === 'Concepto' || k === 'Tarjeta')))
  const trust = rest.some(([k]) => k === TRUST_MARK)
  const envelope = rest.filter(([k]) => ENVELOPE.has(k) || (trust && TRUST_TERMS.has(k)))
  // A row that is already among the terms of a trust («Sustituye») is drawn there, not a second time here.
  const run = rest.filter((r) => RUN.has(r[0]) && !envelope.includes(r))
  const about = rest.filter(([k]) => LEAD.has(k)).slice(0, Math.max(0, 3 - envelope.length))
  const lead = [...envelope, ...about]
  const technical = rest.filter((r) => !lead.includes(r) && !run.includes(r))
  return { lead, run, body, why, technical }
}

export const CLAMP_LINES = 6
export const CLAMP_CHARS = 480

/**
 * A long command on the card: its beginning (leading blank space cannot push it out of sight), and whether there is
 * more — the card then says so with «Show all».
 */
export function clampText(text: string, lines = CLAMP_LINES, chars = CLAMP_CHARS): { shown: string; more: boolean } {
  const all = text.replace(/^\s+/, '').replace(/\s+$/, '')
  const head = all.split('\n').slice(0, lines).join('\n').slice(0, chars)
  return { shown: head, more: head.length < all.length }
}

// ── «Esta conversación incluye texto de…» ────────────────────────────────────────────────────────────────────

/** Catalog keys (`approvalCard.*`) that name where outside text came from; `deFuera` is the general one. */
export type OutsideKey = 'unaWeb' | 'unCorreo' | 'tusMensajes' | 'tusNotas' | 'unaConexion' | 'tuCalendario' | 'unaAppDeTuMac' | 'unProgramaDeTuMac' | 'tusMovimientos' | 'unaConversacionAnterior' | 'otroAgente' | 'unArchivoAdjunto' | 'deFuera'

/** By family, so a tool added to a family is named without touching this list; anything else is «de fuera». */
const OUTSIDE: [RegExp, OutsideKey][] = [
  [/^(web_|browser_)/, 'unaWeb'],
  [/^mail_(search|read)$/, 'unCorreo'],
  [/^messages_recent$/, 'tusMensajes'],
  [/^notes_(search|read)$/, 'tusNotas'],
  [/^(mcp__|plugin__)/, 'unaConexion'],
  [/^(apple_)?calendar_events$/, 'tuCalendario'],
  [/^mac_/, 'unaAppDeTuMac'],
  [/^(shell_run|shortcuts_run)$/, 'unProgramaDeTuMac'],
  [/^finance_(transactions|review_candidates|merchant_search|consult)$/, 'tusMovimientos'],
  [/^(memory_search|memory_about|conversation_recall|branch_open|branch_search)$/, 'unaConversacionAnterior'],
  [/^(agent_|board_)/, 'otroAgente'],
  [/^attachment_/, 'unArchivoAdjunto'],
]

/** The name for what a tool reads; null when this file does not know the tool. */
export function outsideKey(tool: string): OutsideKey | null {
  return OUTSIDE.find(([re]) => re.test(tool))?.[1] ?? null
}

interface Said {
  role: string
  hidden?: boolean
  source?: string
  toolName?: string
  /** Documents she attached to it: their text is outside text too. */
  files?: readonly unknown[]
}


/**
 * What the card says about outside text. Not tainted: nothing. Tainted: always something — the first known source
 * read since she last spoke, else the general words (also while the conversation has not loaded, when it could not
 * be loaded, and when a tool this file does not know did the reading).
 */
export function outsideSource(tainted: boolean, messages: readonly Said[] | undefined): OutsideKey | null {
  if (!tainted) return null
  let source: OutsideKey | null = null
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const m = messages![i]!
    if (herWord(m)) {
      // Nothing was read since she spoke, but what she sent brought a document: that is the outside text.
      if (!source && m.files?.length) source = 'unArchivoAdjunto'
      break
    }
    if (m.role !== 'tool' || !m.toolName) continue
    source = outsideKey(m.toolName) ?? source
  }
  return source ?? 'deFuera'
}

// ── Esc / ⌘↩ ─────────────────────────────────────────────────────────────────────────────────────────────────

/** A card answers its keys only after this long on screen with them: nobody reads a request in less. */
export const KEYS_ARM_MS = 400

interface KeyLike {
  key: string
  repeat?: boolean
  defaultPrevented?: boolean
  isComposing?: boolean
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
}

/**
 * What a key means to the card that holds the keys: ⌘↩ the yes, Esc the «not now», anything else nothing. A key
 * held down (auto-repeat) and a key that lands before the card has been there `KEYS_ARM_MS` mean nothing: the press
 * that answered the last request can never answer the next one.
 */
export function keyAnswer(e: KeyLike, shownForMs: number): 'yes' | 'no' | null {
  if (e.repeat || e.defaultPrevented || e.isComposing || !(shownForMs >= KEYS_ARM_MS)) return null
  if (e.key === 'Escape' && !e.metaKey && !e.altKey && !e.ctrlKey) return 'no'
  if (e.key === 'Enter' && e.metaKey && !e.shiftKey && !e.altKey) return 'yes'
  return null
}

/**
 * Which pending request the keys answer: the one that has waited longest. Deliberately not the newest: a request
 * that arrives while she reads another must never take the keys from under her hand; it gets them only after the
 * older one is answered (and then waits `KEYS_ARM_MS`).
 */
export function keyedApproval<T extends { id: string; createdAt: string }>(pending: readonly T[]): T | undefined {
  let oldest: T | undefined
  for (const a of pending) if (!oldest || a.createdAt < oldest.createdAt) oldest = a
  return oldest
}
