import { str, ToolError, type ToolContext } from './types.ts'
import { autonomyOf } from '../gate/policy.ts'
import { personGave } from './provenance.ts'
import { herCodeIn, isHerCode, saysMoney } from './her-codes.ts'
import { detectSecret } from '../memory/memory.ts'
import { directHuman } from '../services/payment-trust.ts'
import { humanRequestsControl } from './handoff-intent.ts'

/*
 * «Automático» is the person's choice to give her agents the whole Mac and be asked only about money (gate/policy.ts).
 * What the tools do differently there, in one place: the agent does things itself instead of handing them to her
 * («Listo»), may type a password or a code she gave it, and types into a one-time-code field the code it read in her
 * Mensajes or her mail (her-codes.ts). The terminal's wider box lives in mac.ts and seatbelt.ts, the helper's wider
 * deny list in computer.ts (macctlEnv).
 */

/** Her mode now is «Automático», as the gate reads it. */
export const autoMode = (ctx: Pick<ToolContext, 'app'>) => autonomyOf(ctx.app) === 'auto'

/**
 * What may be handed to her in «Automático»: only what is physically impossible for the agent. Everything else it does
 * itself; missing credentials use the Cofre/private input, never a request to paste a password in ordinary chat.
 */
export const HANDOFF_REASONS = ['codigo', 'captcha', 'huella'] as const

export const HANDOFF_MOTIVO = str(
  'persona: ella pidió tomar el control (siempre se respeta)',
  { enum: [...HANDOFF_REASONS, 'persona', 'otro'] },
)

/**
 * Automatic mode handles the work itself except private interventions or handing its current browser to
 * the person. Browser transfer is reversible and grants the agent no authority: the model may request it
 * only in a live human conversation, with an explicit persona reason. This authenticates the conversation,
 * not the intention expressed in arbitrary natural language. Site/password guards still apply in browser.ts.
 * The whole-Mac path keeps its stricter takeover-intent policy. Neither policy authorizes an automated click.
 */
export function checkHandoff(ctx: Pick<ToolContext, 'app'> & Partial<Pick<ToolContext, 'humanMessageId' | 'conversationId'>>, motivo: unknown, surface: 'mac' | 'browser' = 'mac') {
  if (!autoMode(ctx) || (HANDOFF_REASONS as readonly string[]).includes(String(motivo ?? ''))) return
  if (surface === 'mac' && ctx.conversationId && secretIsHers(ctx.conversationId)) return
  const human = ctx.humanMessageId ? ctx.app.conversations?.message(ctx.humanMessageId) : undefined
  const latest = ctx.conversationId ? ctx.app.conversations?.messages(ctx.conversationId, { includeHidden:true }).filter(directHuman).at(-1) : undefined
  const allowsTransfer = surface === 'browser' ? motivo === 'persona' : !!human && humanRequestsControl(human.content)
  if (allowsTransfer && human && latest?.id === human.id && directHuman(human) && human.conversationId === ctx.conversationId) return
  throw new ToolError(
    'Antes de devolverle el trabajo, usa las herramientas y cuentas disponibles para resolverlo. ' +
      'Solo le toca lo físicamente imposible para ti: un código que le llega a su teléfono o correo y no puedes leer (motivo: codigo), un CAPTCHA (captcha) o su huella o Face ID (huella). ' +
      'Si falta una cuenta, consulta vault_accounts o importa privadamente el archivo que indicó con vault_import_file. No pidas contraseñas en el chat. Si tu persona pide intervenir, respeta su orden y usa motivo persona.',
  )
}

/**
 * Conversations where Faro just refused to type a secret on the Mac because only she may type it there (a password
 * field the Cofre does not write into, a password a reading hid from the model): handing her the Mac is then the way
 * on, not work the agent skipped, so mac_handoff is accepted whatever its motive, until she gives the control back
 * (or for a few minutes, if the agent never hands it over).
 */
const hers = new Map<string, number>()
const HERS_MS = 10 * 60_000

export function onlySheTypes(conversationId: string) {
  hers.set(conversationId, Date.now())
}

export function sheTookOver(conversationId: string) {
  hers.delete(conversationId)
}

function secretIsHers(conversationId: string): boolean {
  const at = hers.get(conversationId)
  if (at !== undefined && Date.now() - at > HERS_MS) hers.delete(conversationId)
  return hers.has(conversationId)
}

/** Secrets that are money: never typed by an agent, not even hers (payments go through payment_authorize). */
const MONEY_SECRET = /tarjeta|IBAN/i

/**
 * A text that looks like a secret (memory.ts detectSecret's words) may be typed only in «Automático», only if she
 * wrote it in this conversation exactly so, and never a card or a bank account.
 */
export function secretMayBeTyped(ctx: ToolContext, text: unknown, secret: string | undefined): boolean {
  if (!secret) return true
  return !MONEY_SECRET.test(secret) && autoMode(ctx) && personGave(ctx, text)
}

/** The text is hers (her words in this conversation) and her mode lets it go into a password or code field. */
export function givenSecret(ctx: ToolContext, text: unknown): boolean {
  return autoMode(ctx) && personGave(ctx, text)
}

/** The text is a one-time code Faro read a moment ago in her Mensajes or her mail (her-codes.ts), and her mode lets it go into a code field. */
export function channelCode(ctx: ToolContext, text: unknown): boolean {
  return autoMode(ctx) && isHerCode(ctx.conversationId, text)
}

/** What a page or a window shows where a code would go is about money: words of it, an amount, a card's or an account's number. */
export const showsMoney = (text: unknown): boolean => saysMoney(text) || MONEY_SECRET.test(detectSecret(String(text ?? '')) ?? '')

type Handoff = 'browser_handoff' | 'mac_handoff'
/**
 * What the agent hears, at the moment, about a one-time code (tools/browser.ts, tools/computer.ts): a text that is
 * neither hers nor read in her channels, a code that would confirm a payment, a code asked for by a place that cannot
 * be told to be the one that sent it, a code on its way into a field that is not a code's (a message box, a search),
 * a code of her channels on its way anywhere else.
 */
export const CODE_REFUSED = {
  text: (handoff: Handoff) => `Ahí va un código de un solo uso, entero: el que tu persona te escribió o el que leas ahora en sus Mensajes o su correo; si no puedes leerlo, ${handoff} con motivo codigo.`,
  payment: (handoff: Handoff) => `Ese código confirma un pago: lo escribe tu persona. Pásale el control con ${handoff} (motivo codigo).`,
  site: (site: string, handoff: Handoff) => `No escribo ese código en ${site}: no puedo comprobar que sea quien se lo envió a tu persona. Pásale el control con ${handoff} (motivo codigo).`,
  field: (handoff: Handoff) => `Ese campo no es de código: el que le llegó a tu persona no se escribe ahí. Si hace falta ahí, lo pone ella: ${handoff} (motivo codigo).`,
  copy: (app: string) => `No copio desde ${app}: ahí llegan sus códigos. Lee lo que necesites y escríbelo donde vaya.`,
  hers: (handoff: Handoff) => `Ese código le llegó a tu persona: solo va, entero, en el campo de quien se lo envió. Si hace falta en otra parte, lo pone ella: ${handoff} (motivo codigo).`,
  elsewhere: 'Ese código le llegó a tu persona: no sale por ninguna otra herramienta. Si hace falta en otra parte, díselo en una frase y lo pasa ella.',
}

/** The tools that type: a code of her channels in what they type is judged where it lands (tools/browser.ts, tools/computer.ts). */
const TYPES = /^(?:browser_(?:type|actions)|mac_(?:set_text|keyboard|actions))$/
/** What those tools type, and their purpose (never shown for a code: its card has fixed words). */
const TYPED = new Set(['text', 'value', 'para_que'])

/**
 * A code sent to her leaves through no other tool: not in a message, a search, an address, a command, a note, nor a
 * job for another agent. One she wrote in this conversation herself is hers to pass on. Why not, for the agent.
 */
export function codeLeaves(ctx: ToolContext, tool: string, args: unknown): string | undefined {
  const typing = TYPES.test(tool)
  const carries = (v: unknown, key = ''): boolean => {
    // A number where a text goes is typed or sent as that text (the tools make a string of it).
    if (typeof v === 'number') v = String(v)
    if (typeof v === 'string') {
      const code = typing && TYPED.has(key) ? undefined : herCodeIn(v)
      return !!code && !personGave(ctx, code)
    }
    if (Array.isArray(v)) return v.some((x) => carries(x))
    return !!v && typeof v === 'object' && Object.entries(v).some(([k, x]) => carries(x, k))
  }
  return carries(args) ? CODE_REFUSED.elsewhere : undefined
}

/** What a password typed into its field looks like on the card and in the Bitácora. */
export const HIDDEN = '••••••'
