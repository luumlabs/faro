import { createHash } from 'node:crypto'
import type { Action } from '../gate/policy.ts'
import { normalizeDomain } from '../gate/policy.ts'
import { approvedTotalShown, finalTotalMatches, pageTotal } from '../gate/payment-total.ts'
import { EFFECTS, type Effect } from '../tools/effects.ts'
import { isPress, menuTitle } from '../tools/mac-names.ts'
import { ToolError, type Tool, type ToolContext } from '../tools/types.ts'
import { language, say } from '../i18n/index.ts'

/*
 * What the server checks about a step on a page or in an app, on top of what the agent declares (docs/profundidad/
 * 04-bucle-permisos.md). The agent loop (runtime.ts) applies these to every step before the gate judges it, and again
 * when an approved step is described before it runs, so both descriptions agree:
 *
 * - H1 · a purchase is a purchase: a «Comprar ya», «Realizar pedido», «Pagar 34,90 €», «Suscribirme» or 1‑Clic button on
 *   a page that shows a price or a saved card is money, whatever effect the model declared. Without an authorization
 *   it asks (tier 3); with one, it is that authorization's last step, on a page showing its total.
 * - A declared «pagar» on a checkbox or a field (accepting the terms) is not the pay click: it never spends the
 *   single-use authorization that the real «Pagar» button needs.
 * - H12 · what a step really changes: reading, looking, searching, filling without sending and signing in change
 *   nothing outside Faro, so a cut there is not «puede que llegara a hacerse».
 * - H11 · sending, deleting or paying twice: the same element at the same address again within minutes (or anywhere,
 *   after an attempt whose result is unknown) is stopped once, with what to check first; not when the agent changed
 *   a control of the form meanwhile (another answer chosen, something typed) on a page that reads differently: the
 *   next question of a test. A button or a link pressed in between, or a scroll, is not that.
 */

/** Effects that change nothing outside Faro: repeating them is harmless. */
const QUIET = new Set<Effect>(['navegar', 'buscar', 'escribir', 'entrar'])
/** From least to most consequential: the effect that speaks for a batch of steps. */
const ORDER: Effect[] = ['navegar', 'buscar', 'escribir', 'entrar', 'organizar', 'enviar', 'borrar', 'pagar']

/** Tools that only write Faro's own state (memory, preferences, notes). */
const OWN_STATE = new Set(['memory_remember', 'memory_update', 'agent_note', 'preference_save', 'preference_remove'])

const asEffect = (v: unknown): Effect | undefined => (typeof v === 'string' && (EFFECTS as readonly string[]).includes(v) ? (v as Effect) : undefined)

/** The effect the agent declared for a step (the most consequential one of a batch), if it declared one. */
export function declaredEffect(args: any): Effect | undefined {
  const own = asEffect(args?.efecto)
  if (own) return own
  if (!Array.isArray(args?.steps)) return undefined
  let worst: Effect | undefined
  for (const s of args.steps) {
    const e = asEffect(s?.efecto) ?? (s?.action === 'type' || s?.action === 'select' ? 'escribir' : s?.action ? 'navegar' : undefined)
    if (e && (!worst || ORDER.indexOf(e) > ORDER.indexOf(worst))) worst = e
  }
  return worst
}

/**
 * Whether a step changes something outside Faro (a task that did it is uncertain after a crash, a cut turn says it
 * may have happened). A step declared as only looking does not, whatever its tier.
 */
export function changesOutside(action: Pick<Action, 'tier' | 'category' | 'effect'> & { tool?: string }): boolean {
  if (action.tier < 1 || action.category === 'agents' || action.category === 'visuals') return false
  // Faro's own bookkeeping (a memory saved, a preference, a note, a picture made): redoing it harms nothing, and it is
  // not something that reached anyone. Tier 1-2 only because the run read content from outside (tainted).
  if (action.category === 'images' || (action.tool && OWN_STATE.has(action.tool))) return false
  if (action.category === 'mcp') return true
  if (action.effect && QUIET.has(action.effect as Effect) && action.category !== 'payments') return false
  return true
}

// ── H1 · purchases the model did not call payments ──

const fold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[‐‑‒–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()

const AMOUNT = String.raw`(\d[\d.,  ]*\s?(€|eur|usd|\$|£|gbp|mxn|pen|ars|cop|clp)|(€|us\$|\$|£)\s?\d[\d.,]*)`
/** Labels that start or change a paid plan: money only on a page that shows a recurring price or a saved card. */
const PLAN: RegExp[] = [
  /^(suscribirme|suscribirse|suscribete|subscribe|start (my |your )?(subscription|membership)|iniciar (la |mi )?suscripcion)\b/,
  /^contratar( (ya|ahora|plan|el plan))?$/,
  /^(mejorar|actualizar|cambiar|pasar|upgrade) (a |al |mi |el |de |tu |to |your )?(plan|premium|pro|plus|familiar|family|duo)\b/,
  /^upgrade( now)?$/,
  /^confirmar (el )?cambio (de|del) plan\b/,
  /^confirm (plan )?change\b/,
]
/** Verbs that spend money when they are what a button does («Pedir 18,40 €», «Alquilar por 3,99 €»). */
const MONEY_VERBS = String.raw`comprar|compra|pagar|paga|pedir|pide|reservar|reserva|alquilar|alquila|contratar|contrata|donar|dona|suscribirme|suscribirse|finalizar|confirmar|enviar|recargar|transferir|buy|pay|order|rent|book|reserve|subscribe|donate|purchase|checkout|place order`
/**
 * The same verbs when the whole label is one of them and its amount, where «Check out» and «Check-out» are «Checkout».
 * Only there: «Check out 5 € deals» inside a longer text is an invitation to look, not a payment.
 */
const AMOUNT_VERBS = String.raw`${MONEY_VERBS}|check[ -]out`
/**
 * A label that is only a verb and its amount, either way round and with or without a bullet, a bar or a dash between
 * them (fold drops a middle dot), followed at most by when and how it pays: «Pedir 18,40 €», «Alquilar por 3,99 €»,
 * «Check out – 34,90 €», «Check out 34,90 € con tarjeta», «18,40 € · Pedir». It pays wherever it is, a checkbox included.
 */
const VERB_AND_AMOUNT: RegExp[] = [
  new RegExp(String.raw`^(${AMOUNT_VERBS})( (ya|ahora|now))?( (por|de|a|for))? ?[·•|-]? ?${AMOUNT}( (en total|total|al mes|\/mes|al ano|\/ano|per month|\/month))?( (ya|ahora|now))?( (con|with) [a-z ]{1,25})?$`),
  new RegExp(String.raw`^${AMOUNT} ?[·•|-]? ?(${AMOUNT_VERBS})( (ya|ahora|now))?( (con|with) [a-z ]{1,25})?$`),
]
/** Labels that complete a purchase or move money, in Spanish and English (folded: lower case, no accents). */
const BUY: RegExp[] = [
  ...PLAN,
  /^(comprar|compra) (ya|ahora)\b/,
  /^buy (it )?now\b/,
  /\b1 ?-? ?(clic|click)\b/,
  /^(realizar|hacer|confirmar|completar|enviar|finalizar) (el |tu |mi |su )?(pedido|compra)\b/,
  /^(place|confirm|complete|submit|authorize) (your |my |the )?(order|purchase|payment|charge)\b/,
  new RegExp(String.raw`^(pagar|pay)( (ahora|now|ya))?( (con|with) [a-z ]{1,25})?( ${AMOUNT})?$`),
  // Not «Checkout» alone: on a cart it only opens the checkout form. With the amount on it, it charges (MONEY_VERBS).
  /^(pagar|pay) (y|and) /,
  // «Confirmar y pagar» (Airbnb's last button), «Aceptar y pagar», «Continuar y pagar», «Reservar y pagar».
  /^[a-z]+ (y|and) (pagar|pay)\b/,
  /^(confirmar|realizar|efectuar|completar|autorizar|finalizar) (el |la |tu |mi |su )?(pago|cargo)\b/,
  /^(donar|donate)\b/,
  /^(comprar|buy|purchase)$/,
  // «Comprar entradas», «Comprar billete(s)», «Buy tickets».
  /^(comprar|compra) (\d+ )?(las |los |la |el |tus |mis |tu |mi )?(entradas?|billetes?|tickets?|boletos?|abonos?|pases?|bonos?)\b/,
  /^(buy|get) (\d+ )?(tickets?|passes?)\b/,
  /^(pedir|alquilar|order|rent) (ya|ahora|now)\b/,
  // Money that leaves her account: «Enviar dinero», «Confirmar transferencia», «Recargar saldo», a Bizum.
  /^(enviar|mandar) (el |un )?(dinero|bizum|pago)\b/,
  /^(confirmar|realizar|hacer|enviar|ordenar|autorizar) (la |el |un |una )?(transferencia|bizum|recarga)\b/,
  /^(recargar|anadir|cargar) (\S+ )?(saldo|dinero|credito|fondos)\b/,
  /^(transferir|send money|transfer money|bizum)\b/,
  ...VERB_AND_AMOUNT,
]
/**
 * Bookings: «Reservar ahora», «Completar reserva», «Book now». Money only where the page shows a price or a saved card
 * (a free table at a restaurant is not), so never on the Mac, where there is no page to read.
 */
const BOOK: RegExp[] = [/^(reservar|reserve|book)( it)? (ya|ahora|now)\b/, /^(completar|finalizar) (la |tu |mi )?reserva\b/, /^complete (your |my |the )?booking\b/]
/**
 * What a submit button on a checkout does when its label names one of these verbs (H1, general rule): with a total
 * and a saved card on the page, it is money whatever else the label says («Continuar con la compra», «Pide ya»).
 */
const SPEND_VERB = /\b(comprar|compra ya|pagar|paga|reservar|pedir|pide|contratar|alquilar|donar|finalizar|buy|pay|purchase|book|rent|donate|order now)\b/
/** A total on the page: «Total (IVA incluido) 34,90 €», «Importe a pagar», «Order total». */
const TOTAL_LINE = /\b(total|importe (total|a pagar)|a pagar|you pay|amount due)\b/i
/** A price written on the page («29,99 €», «US$ 12.50», «£8»). */
const PRICE = new RegExp(String.raw`(\d{1,3}(?:[.,  ]\d{3})*(?:[.,]\d{2})?|\d+(?:[.,]\d{2})?)\s?(€|eur\b|usd\b|£|\$)|(€|us\$|\$|£)\s?\d[\d.,]*`, 'gi')
/**
 * A card saved on the site, shown masked («Visa •••• 4242», «terminada en 4242»): never a brand alone, which a shop's
 * footer («Aceptamos Visa y PayPal») shows on every page.
 */
const SAVED_CARD = /(•|\*|·|x){3,}\s?\d{4}\b|(terminada|acabada) en \d{4}|ending (in )?\d{4}|\b(visa|mastercard|amex|american express)\b[^\n\d]{0,12}\d{4}\b/i
/** A price that repeats: what a paid plan shows («9,99 €/mes», «al año», «per month»). */
const RECURRING = /(\/|al |por |per |a )(mes|month|ano|año|year|semana|week)\b|mensual|anual|monthly|yearly|annually/i
/** A label that is only a price: a store's buy button for a paid item («4,99 €»). */
const PRICE_ONLY = new RegExp(String.raw`^${AMOUNT}$`)

/**
 * Labels that commit to paying wherever they are, also on a checkbox, a radio or a switch: an explicit authorization
 * or purchase («Autorizo el pago», «Confirmo la compra», «Acepto y pago»), paying now, or a verb with its amount.
 */
const PAYMENT_COMMITMENT: RegExp[] = [
  /\b(?:autoriz(?:ar|o)|authoriz(?:e|ing)|confirm(?:ar|o)?|complet(?:ar|o|e)|finaliz(?:ar|o)|realiz(?:ar|o)|efectu(?:ar|o)|submit(?:ting)?|plac(?:e|ing))\s+(?:el |la |mi |tu |su |este |esta |the |this |my |your )?(?:pago|cargo|compra|pedido|transferencia|bizum|payment|charge|purchase|order)\b/,
  /\b(?:confirm(?:ar|o)?|acept(?:ar|o)|autoriz(?:ar|o)|agree|accept|authoriz(?:e)?)\s+(?:y|and|&)\s+(?:pag(?:ar|o)|pay)\b/,
  /\b(?:pagar|paga|pago|comprar|compra)\s+(?:ya|ahora)\b/,
  /\b(?:pay|buy)(?: it)?\s+now\b/,
  /\b1 ?-? ?(?:clic|click)\b/,
  new RegExp(String.raw`\b(?:${MONEY_VERBS})(?: (?:ya|ahora|now))?(?: (?:por|de|a|for))? ${AMOUNT}`),
  new RegExp(String.raw`${AMOUNT} ?[·•|-]? ?(?:${MONEY_VERBS})\b`),
  ...VERB_AND_AMOUNT,
]

/**
 * What of a folded name is judged: the words that begin in its first `max` characters. A name is a purchase by how it
 * starts, so a longer one is judged by that start and never let through for its length (her card's step line shows the
 * first 60 of a control's label). A word the cut falls in is read whole: «PayPal» never reads as «Pay», and a «pagar»
 * there is still «pagar».
 */
function opening(l: string, max: number): string {
  if (l.length <= max) return l
  const head = l.slice(0, max)
  return /\S$/.test(head) ? head + (/^\S*/.exec(l.slice(max))?.[0] ?? '') : head.trimEnd()
}

/** Whether a label commits to paying (PAYMENT_COMMITMENT), not merely names a way to pay («Pay», «Pago con tarjeta»). */
export function paymentCommitmentLabel(label: string | undefined): boolean {
  const l = opening(fold(label ?? ''), 120)
  return !!l && PAYMENT_COMMITMENT.some((r) => r.test(l))
}

/**
 * A label that completes a purchase or moves money when pressed (where a page shows a price or a saved card).
 * `mac`: a Mac step, where no page can be read: bookings are left out (a free reservation exists).
 */
export function buyLabel(label: string | undefined, opts: { mac?: boolean } = {}): boolean {
  const l = opening(fold(label ?? ''), 60)
  return !!l && (BUY.some((r) => r.test(l)) || PRICE_ONLY.test(l) || (!opts.mac && BOOK.some((r) => r.test(l))))
}

/** A label worth a closer look on a page: a buy label, explicit payment commitment, or a spending verb a checkout's submit button may carry. */
export function spendLabel(label: string | undefined): boolean {
  const l = fold(label ?? '')
  return !!l && (buyLabel(label) || paymentCommitmentLabel(label) || SPEND_VERB.test(opening(l, 60)))
}

/** A native HTML button, link, or form submit control: NEVER exempted as a selection checkbox/radio even if styled with ARIA roles or choice wrappers. */
function isNativePressable(el: Element): boolean {
  const tag = (el.tag ?? '').toLowerCase()
  const type = (el.type ?? '').toLowerCase()
  return !!el.submit || tag === 'button' || tag === 'a' || (tag === 'input' && ['submit', 'button', 'image'].includes(type))
}

/** Roles one presses: a toggle button (aria-pressed), a link or a menu item that reports a choice still pays. */
const PRESS_ROLES = new Set(['button', 'link', 'menuitem'])
const SELECTION_ROLES = new Set(['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio', 'option'])
/**
 * A web control whose click chooses an option instead of pressing something: a checkbox or a radio input, an ARIA
 * checkbox, radio, switch or option, or another element the desktop says chooses (a checkbox's label). Never a native
 * button, link or submit, nor an element whose role is a button, a link or a menu item, whatever its aria-pressed,
 * aria-checked or a box inside it says: checkouts draw «Pagar» that way too.
 */
export function isSelectionControl(el: Element): boolean {
  if (isNativePressable(el)) return false
  const role = (el.role ?? '').toLowerCase()
  if (PRESS_ROLES.has(role)) return false
  const tag = (el.tag ?? '').toLowerCase()
  const type = (el.type ?? '').toLowerCase()
  return !!el.choice || SELECTION_ROLES.has(role) || (tag === 'input' && (type === 'checkbox' || type === 'radio'))
}

/** A macOS accessibility control that selects an option (checkbox, radio button, or switch). */
const MAC_SELECTION_ROLE = /^(?:ax)?(?:checkbox|radiobutton|switch)$/i
const MAC_SELECTION_SUBROLE = /^(?:ax)?switch$/i
export function isMacSelectionControl(el: { role?: string; subrole?: string } | undefined): boolean {
  if (!el) return false
  return (!!el.role && MAC_SELECTION_ROLE.test(el.role)) || (!!el.subrole && MAC_SELECTION_SUBROLE.test(el.subrole))
}

const macNames = (t: { label: string; names?: string[] }) => [...new Set([t.label, ...(t.names ?? [])].filter((n): n is string => typeof n === 'string' && !!n.trim()))]

/**
 * A name as the step line on her card would carry it as a control's label (tools/computer.ts describeStep): its first
 * 60 characters between « and », so a » in it closes it there. c36aba16 judged every press on the Mac by that line alone.
 */
const onStepLine = (name: string) => name.slice(0, 60).split('»')[0]!

/** A field one types into, as the helper names it (native/macctl Act.textRoles): a click there puts the cursor in it. */
const MAC_FIELD = /^AX(?:TextField|TextArea|ComboBox|SearchField|SecureTextField)$/
/** A menu item, however it is chosen: by its path, a click, a pick, a pop-up button's value. */
const MAC_MENU_ITEM = /^AXMenu(?:Bar)?Item$/

/**
 * The names of a Mac element that are read for what a press on it buys. None of a field one types into: a click puts the
 * cursor there, and what it holds is her text. Of a static text that offers no press and is on no page of her browsers,
 * only those as short as a control's label (the 60 characters her card shows of one): an app may show a web page without
 * saying so, and there the words of a button need not offer a press, but a longer text is no control. Words on a page
 * are pressed with the link or the button they are in, and words that offer a press press: all their names are read.
 */
function pressedNames(t: { label: string; names?: string[]; role?: string; subrole?: string; webContent?: boolean; actions?: string[] }): string[] {
  if (MAC_FIELD.test(t.role ?? '') || MAC_FIELD.test(t.subrole ?? '')) return []
  const plain = t.role === 'AXStaticText' && !t.webContent && Array.isArray(t.actions) && !t.actions.some((a) => isPress(a))
  return plain ? macNames(t).filter((n) => n.length <= 60) : macNames(t)
}

/**
 * The name that makes a press on the Mac a purchase, if any: one of its names (its title, description or value) that
 * is a buy label or an explicit commitment, whole or as the step line would carry it, so a long one («Suscribirme a
 * Premium Familiar con todas las ventajas…») or a «Comprar »» still asks, wherever the control keeps it. Whatever role
 * a control reports (its names: pressedNames): her browsers expose a toggle button as an AXCheckBox, and an app showing
 * a web page (Electron, a web view) does not say it is web content, so a role never exempts a «Pagar». A menu item is
 * read without the «…» at the end of its title, as the helper matches it: «Pagar…» is the item «Pagar».
 */
export function macTargetRequiresPurchase(t: { label: string; names?: string[]; role?: string; subrole?: string; webContent?: boolean; actions?: string[] }): string | undefined {
  const menu = MAC_MENU_ITEM.test(t.role ?? '')
  return pressedNames(t).find((name) => {
    const n = menu ? menuTitle(name) : name
    return buyLabel(n, { mac: true }) || paymentCommitmentLabel(n) || buyLabel(onStepLine(n), { mac: true })
  })
}

/**
 * A checkbox, radio or switch on the Mac whose names speak of paying without being a purchase («Pago», «Pay monthly»):
 * pressed without asking, so it is described again right before it is pressed, and left alone if it became something
 * else meanwhile.
 */
export function macSelectionNeedsRecheck(t: { label: string; names?: string[]; role?: string; subrole?: string }): boolean {
  if (!isMacSelectionControl(t)) return false
  return macNames(t).some((n) => buyLabel(n, { mac: true }) || spendLabel(n) || /\bpago\b/.test(fold(n)))
}

/**
 * A button that can be a checkout's final step: one that submits its form, or any button (a web app's checkout often
 * has no form: its «Pide ya» is a plain button) — never a link, a menu item, or a non-button selection control.
 */
function submits(el: Element): boolean {
  if (isSelectionControl(el)) return false
  const tag = (el.tag ?? '').toLowerCase()
  const type = (el.type ?? '').toLowerCase()
  const role = (el.role ?? '').toLowerCase()
  if (type === 'reset' || (!el.submit && (role === 'link' || role === 'menuitem' || tag === 'a'))) return false
  return !!el.submit || (tag === 'input' && ['submit', 'image', 'button'].includes(type)) || tag === 'button' || role === 'button'
}

/** A page that shows a total to pay: a «Total» line with a price on it. */
function showsTotal(text: string): boolean {
  if (pageTotal(text)?.currency) return true
  return String(text ?? '')
    .split(/\n/)
    .some((line) => TOTAL_LINE.test(fold(line)) && pricesOn(line).length > 0)
}

/**
 * The total a purchase charges, as the page writes it: the price on the button itself («Pagar 34,90 €»), else the
 * last price of the page's «Total» line (not a subtotal when there is a total), else the page's only price.
 */
export function totalOn(label: string | undefined, text: string): string | undefined {
  const own = pricesOn(label ?? '')
  if (own.length) return own[0]
  const total = pageTotal(text)
  if (total?.currency) return total.written
  const lines = String(text ?? '').split(/\n/).filter((l) => TOTAL_LINE.test(fold(l)) && pricesOn(l).length)
  const final = lines.filter((l) => !/\bsub ?total\b/i.test(fold(l)))
  const line = (final.length ? final : lines).at(-1)
  if (line) return pricesOn(line).at(-1)
  const all = pricesOn(text)
  return all.length === 1 ? all[0] : undefined
}

/** The prices a page shows, as written (at most six, no repeats): what the card puts next to a purchase. */
export function pricesOn(text: string): string[] {
  const out: string[] = []
  for (const m of String(text ?? '').matchAll(PRICE)) {
    const p = m[0].replace(/\s+/g, ' ').trim()
    if (!out.includes(p)) out.push(p)
    if (out.length >= 6) break
  }
  return out
}

interface Element {
  role?: string
  tag?: string
  type?: string
  label?: string
  submit?: boolean
  file?: boolean
  /** A field's form: the labels of its submit buttons, first the one Enter presses (desktop agent-page.ts connectionControl). */
  submitLabel?: string
  /** Every name the desktop reads on it (desktop agent-page.ts pressNames), and on the submit button Enter presses in its form. */
  names?: string[]
  submitNames?: string[]
  /** The desktop says a click on it chooses something: a box, a radio or an option, itself or behind its label. */
  choice?: boolean
}

/**
 * The names a press is judged by: the label its own way of pressing gives it, the ones given here, then every other
 * name the desktop read on the control (its text, title, value, aria-label, the alt of its image…: desktop agent-page.ts
 * pressNames). A buy button is one by any of them, by ref, by a point, by Enter or Space, or by Enter in its form.
 */
function namesOf(el: Element, ...also: (string | undefined)[]): string[] {
  const other = Array.isArray(el.names) ? el.names : []
  return [...new Set([el.label, ...also, ...other].filter((n): n is string => typeof n === 'string' && !!n))]
}

/** Something one presses: a native button, link or submit, or what has the role of one, whatever choice it reports. */
function pressable(el: Element): boolean {
  return isNativePressable(el) || PRESS_ROLES.has((el.role ?? '').toLowerCase())
}

/**
 * A control that holds a value (a checkbox, a field, a list): never a native button, link or submit. What the desktop
 * only says chooses (a toggle button, a checkbox's label) is not one, nor a menu item, even one that shows a check
 * (menuitemradio, menuitemcheckbox): it is pressed, and a «pagar» declared on any of them stays money.
 */
function holdsValue(el: Element): boolean {
  if (isNativePressable(el)) return false
  const role = (el.role ?? '').toLowerCase()
  const tag = (el.tag ?? '').toLowerCase()
  const type = (el.type ?? '').toLowerCase()
  if (['checkbox', 'radio', 'switch', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'spinbutton', 'slider'].includes(role)) return true
  if (tag === 'select' || tag === 'textarea') return true
  return tag === 'input' && !['submit', 'button', 'image', 'reset'].includes(type)
}

/**
 * A plain non-payment form field or terms checkbox (NEVER <button>/<a>/submit, and carrying NO payment/buy/commitment
 * wording): declaring «pagar» on it fills the form instead of spending a payment authorization (H1 S5).
 * An explicit «pagar» on any payment-named control or button is NEVER silently downgraded.
 */
function isPlainFormControl(el: Element): boolean {
  if (!holdsValue(el)) return false
  const names = namesOf(el)
  return !names.some((n) => paymentCommitmentLabel(n) || buyLabel(n) || SPEND_VERB.test(fold(n)) || /\b(?:pago|payment|checkout)\b/.test(fold(n)))
}

/**
 * Whether pressing this element on this page completes a purchase: a buy label, pressable, with a price or a saved
 * card shown. Selection controls (checkbox/radio/switch) only trigger when they carry an explicit final payment
 * authorization/commitment label. A subscription or a plan change needs a recurring price or a saved card:
 * «Suscribirme» to a free newsletter on a shop's page is not money.
 */
export function looksLikePurchase(el: Element, pageText: string): boolean {
  const selection = isSelectionControl(el)
  if (selection) {
    if (!paymentCommitmentLabel(el.label)) return false
  } else if (!pressable(el)) {
    return false
  }
  const label = fold(el.label ?? '')
  // The general rule: a checkout's submit button that names a spending verb, on a page with a total and a saved card.
  if (!selection && !buyLabel(el.label)) return submits(el) && SPEND_VERB.test(opening(label, 60)) && showsTotal(pageText) && SAVED_CARD.test(pageText)
  // The price on the button itself: «Pedir 18,40 €».
  if (pricesOn(el.label ?? '').length) return true
  const plan = !selection && PLAN.some((r) => r.test(label))
  if (SAVED_CARD.test(pageText)) return true
  return plan ? pricesOn(pageText).length > 0 && RECURRING.test(fold(pageText)) : pricesOn(pageText).length > 0
}

const money = (cents: number, currency: string) => {
  try {
    return new Intl.NumberFormat(language().locale, { style: 'currency', currency }).format(cents / 100)
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency}`
  }
}

async function describeRef(ctx: ToolContext, ref: unknown): Promise<(Element & { url?: string }) | undefined> {
  if (typeof ref !== 'string' || !ref) return undefined
  try {
    return (await ctx.app.bridge.call<Element & { url?: string }>('describe', { sessionKey: ctx.conversationId, ref }, { timeoutMs: 10_000, signal: ctx.signal })) ?? undefined
  } catch {
    return undefined
  }
}

/** The element a step's click lands on, or the one that has the focus (`op`: describeAt, focused), when the desktop can say. */
async function describeBy(ctx: ToolContext, op: 'describeAt' | 'focused', at: Record<string, unknown> = {}): Promise<Element | undefined> {
  try {
    return (await ctx.app.bridge.call<Element>(op, { sessionKey: ctx.conversationId, ...at }, { timeoutMs: 10_000, signal: ctx.signal })) ?? undefined
  } catch {
    return undefined
  }
}

async function pageText(ctx: ToolContext): Promise<string> {
  try {
    return (await ctx.app.bridge.call<{ text?: string }>('text', { sessionKey: ctx.conversationId }, { timeoutMs: 10_000, signal: ctx.signal }))?.text ?? ''
  } catch {
    return ''
  }
}

/**
 * The labels a Mac step presses, from its description: a click («Pulsar «Comprar»») or the accessibility action that
 * presses a button (mac_press: «Press en «Comprar»», AXPress, AXConfirm).
 */
function macLabels(action: Action): string[] {
  const text = `${action.details?.Paso ?? ''}\n${action.details?.Pasos ?? ''}`
  return [...text.matchAll(/(?:Pulsar|Doble clic en|Clic derecho en|(?:AX)?(?:Press|Confirm) en)\s+«([^»]{1,80})»/g)].map((m) => m[1]!)
}

/** What a key press does on a page: Enter presses the focused button or submits the focused field's form; Space presses a focused button. */
function pressingKey(key: unknown): 'enter' | 'space' | undefined {
  const raw = String(key ?? '')
  if (raw === ' ') return 'space'
  const last = raw.trim().split('+').map((k) => k.trim()).filter(Boolean).pop()?.toLowerCase() ?? ''
  if (['enter', 'return', 'numpadenter'].includes(last)) return 'enter'
  if (['space', 'spacebar'].includes(last)) return 'space'
  return undefined
}

/** The button Enter in this field presses: the first submit button of its form (the browser's implicit submission). */
function submittedFrom(el: Element | undefined): Element | undefined {
  if (!el) return undefined
  const tag = (el.tag ?? '').toLowerCase()
  if (tag !== 'input' || !holdsValue(el)) return undefined
  const label = String(el.submitLabel ?? '').split(' · ')[0]?.trim()
  const names = Array.isArray(el.submitNames) ? el.submitNames : []
  return label || names.length ? { tag: 'button', type: 'submit', role: 'button', submit: true, label, names } : undefined
}

/** What Enter or Space presses on this element when it has the focus: itself if one presses it, else the button Enter submits its form with. */
function pressedOn(el: Element | undefined, kind: 'enter' | 'space'): Element | undefined {
  if (!el) return undefined
  if (pressable(el)) return el
  return kind === 'enter' ? submittedFrom(el) : undefined
}

/** What a key press on the page presses (the focused button, or the button Enter submits the focused field's form with). */
async function pressedByKey(ctx: ToolContext, key: unknown): Promise<Element | undefined> {
  const kind = pressingKey(key)
  return kind ? pressedOn(await describeBy(ctx, 'focused'), kind) : undefined
}

/** A purchase inside a batch of steps is refused, never asked: the pay button goes in its own step. */
async function refuseInBatch(ctx: ToolContext, el: Element | undefined): Promise<void> {
  const names = el ? namesOf(el).filter((n) => spendLabel(n)) : []
  if (!el || !names.length) return
  const text = await pageText(ctx)
  const name = names.find((n) => looksLikePurchase({ ...el, label: n }, text))
  if (name) throw new ToolError(`«${name}» completa una compra: los pagos van en su propio paso, con browser_click y efecto pagar, para que tu persona lo apruebe. Haz antes los demás pasos.`)
}

/**
 * A step of browser_actions as it runs (tools/browser.ts), after the steps before it moved the focus or opened another
 * page: what it presses now (the element clicked, the focused button, the form Enter submits) is looked at again, and a
 * purchase is refused as guardScreenStep refuses it before the batch runs. `target`: the element a click or typing
 * lands on, as the desktop describes it now.
 */
export async function guardBatchStep(ctx: ToolContext, step: any, target?: Element): Promise<void> {
  const el =
    step?.action === 'click' ? target
    : step?.action === 'key' ? await pressedByKey(ctx, step.key)
    : step?.action === 'type' && step.submit ? submittedFrom(target)
    : undefined
  await refuseInBatch(ctx, el)
}

/** A point of the last screenshot, as browser_click and browser_actions take it (no ref, x and y). */
function pointOf(a: any): { x: number; y: number } | undefined {
  if (!(a?.ref === undefined || a?.ref === null || a?.ref === '') || a?.x === undefined || a?.y === undefined) return undefined
  const x = Number(a.x)
  const y = Number(a.y)
  return Number.isFinite(x) && Number.isFinite(y) ? { x: Math.round(x), y: Math.round(y) } : undefined
}

/**
 * The step as the server sees it, after what the agent declared: a purchase the model called something else asks as
 * money (H1); a «pagar» on a checkbox or a field is filling, not paying. Throws (refused, never asked) when a purchase
 * hides in a batch of steps, or when the authorized total is not on the page.
 */
export async function guardScreenStep(ctx: ToolContext, tool: Pick<Tool, 'name' | 'group'>, args: any, action: Action): Promise<Action> {
  if (tool.name === 'browser_click' || (tool.name === 'browser_upload' && action.browserUploadClick)) {
    // By its ref, or by a point of the last screenshot: the same button is the same purchase.
    const at = tool.name === 'browser_click' ? pointOf(args) : undefined
    return guardClick(ctx, () => (at ? describeBy(ctx, 'describeAt', at) : describeRef(ctx, args?.ref)), action)
  }
  // Enter or Space on a focused buy button, or Enter in a checkout's field, presses it as a click would.
  if (tool.name === 'browser_key') return guardPress(ctx, () => pressedByKey(ctx, args?.key), action)
  if (tool.name === 'browser_type' && args?.submit) return guardPress(ctx, async () => submittedFrom(await describeRef(ctx, args?.ref)), action)
  if (tool.name === 'browser_actions' && Array.isArray(args?.steps)) {
    // Each step is judged with the focus the steps before it leave: a click or typing puts it on that element, so the
    // Enter after them presses what that element's Enter presses. `undefined`: the page's own focus, asked when a key
    // needs it; `null`: not known before the batch runs (after a Tab, a choice or a press that may open another page),
    // and looked at when the step runs (guardBatchStep).
    let focus: Element | null | undefined
    for (const s of args.steps) {
      let el: Element | undefined
      if (s?.action === 'click') {
        const at = pointOf(s)
        el = await (at ? describeBy(ctx, 'describeAt', at) : describeRef(ctx, s.ref))
        focus = el ?? null
      } else if (s?.action === 'type') {
        const field = await describeRef(ctx, s.ref)
        if (s.submit) el = submittedFrom(field)
        focus = s.submit ? null : (field ?? null)
      } else if (s?.action === 'key') {
        const kind = pressingKey(s.key)
        if (kind) el = pressedOn(focus === undefined ? await describeBy(ctx, 'focused') : (focus ?? undefined), kind)
        // A character typed leaves the focus where it was; Enter, Space, Tab or a shortcut may move it.
        if (kind || !/^.$/u.test(String(s.key ?? ''))) focus = null
      } else if (s?.action === 'select') focus = null
      await refuseInBatch(ctx, el)
    }
    return action
  }
  if (tool.name.startsWith('mac_') && action.category !== 'payments') {
    let label: string | undefined
    if (Array.isArray(action.macTargets)) {
      for (const t of action.macTargets) {
        const hit = macTargetRequiresPurchase(t)
        if (hit) {
          label = hit
          break
        }
      }
    } else {
      label = macLabels(action).find((l) => buyLabel(l, { mac: true }) || paymentCommitmentLabel(l))
    }
    if (label) return asPurchase(action, label, [], action.app, pricesOn(label)[0])
  }
  return action
}

/**
 * A key or an Enter after typing that presses a buy button: the same backstop as a click (guardClick). A «pagar» that
 * relies on her authorization is left as it is (its authorization is spent and its total checked when it runs), and so
 * is typing her password or a code (its own rules); one declared without an authorization shows on her card what the
 * page charges, as a click does.
 */
async function guardPress(ctx: ToolContext, pressed: () => Promise<Element | undefined>, action: Action): Promise<Action> {
  if (action.category === 'credentials' || (action.category === 'payments' && action.tier < 2)) return action
  const el = await pressed()
  const named = el ? { ...action, details: { ...action.details, Elemento: el.label ?? '' } } : action
  // Declared «pagar» with no authorization: her Face ID card and her ledger say what the page charges, as for a click.
  if (action.category === 'payments') return guardClick(ctx, async () => el, named)
  if (!el) return action
  return guardClick(ctx, async () => el, named, action)
}

async function guardClick(ctx: ToolContext, element: () => Promise<Element | undefined>, action: Action, unchanged: Action = action): Promise<Action> {
  // The authorization's last step: only the button that really submits the payment spends it.
  if (action.category === 'payments' && action.tier < 2) {
    const el = await element()
    if (el && isPlainFormControl(el)) {
      const { Sitio, Elemento } = action.details ?? {}
      return { tool: action.tool, browserUploadClick: action.browserUploadClick, category: 'browser', tier: 1, title: action.title, details: { ...(Sitio ? { Sitio } : {}), ...(Elemento ? { Elemento } : {}) }, domain: action.domain, effect: 'escribir' }
    }
    return action
  }
  if (action.category === 'payments') {
    // Declared «pagar» with no authorization (the path EFFECT_HELP gives an honest model): she approves it with Face
    // ID, so the card shows what the page charges — its total and its prices — exactly as on the guarded path below,
    // and the ledger keeps that total. A «pagar» on a plain terms checkbox/field (no payment wording) is filling, not paying.
    const el = await element()
    if (el && isPlainFormControl(el)) {
      const { Sitio, Elemento } = action.details ?? {}
      return { tool: action.tool, browserUploadClick: action.browserUploadClick, category: 'browser', tier: 1, title: action.title, details: { ...(Sitio ? { Sitio } : {}), ...(Elemento ? { Elemento } : {}) }, domain: action.domain, effect: 'escribir' }
    }
    const text = await pageText(ctx)
    return withAmounts(action, pricesOn(text), totalOn(el?.label || action.details?.Elemento, text))
  }
  // Only a control one of whose names reads as buying (or names a spending verb) is looked at closer.
  const el = await element()
  if (!el) return unchanged
  const names = namesOf(el, el.label || action.details?.Elemento, action.details?.Elemento).filter((n) => spendLabel(n))
  if (!names.length) return unchanged
  const text = await pageText(ctx)
  if (!names.some((n) => looksLikePurchase({ ...el, label: n }, text))) return unchanged
  const auth = ctx.app.vault.activeAuthorization(ctx.agent.id, ctx.conversationId, action.domain)
  const label = el.label || action.details?.Elemento || 'el botón'
  if (auth) {
    // Under any rule of hers the total line must say the amount and its currency; approved by her, a total the page
    // writes must be that amount (tools/browser.ts, assertTotalShown).
    if (auth.ruleId ? !finalTotalMatches(text, auth.amountCents, auth.currency) : !approvedTotalShown(text, auth.amountCents, auth.currency)) {
      throw new ToolError(`No pulso «${label}»: completa la compra y la página no muestra el total que se autorizó (${money(auth.amountCents, auth.currency)}). Lee la página y busca el total final; si es otro, pide una autorización nueva con payment_authorize por el total real.`)
    }
    return { tool: action.tool, browserUploadClick: action.browserUploadClick, category: 'payments', tier: 1, title: `Confirmar en ${action.domain} el pago que ya autorizaste`, details: action.details, domain: action.domain, merchant: auth.domain ?? action.domain, amountCents: auth.amountCents, currency: auth.currency, paymentAuthorization: auth.id, effect: 'pagar' }
  }
  return asPurchase(action, label, pricesOn(text), action.domain, totalOn(label, text))
}

/**
 * What a purchase asked without an authorization charges, on her card and in her ledger: «Total» (the page's total, or
 * its only price) and «Importes en la página». Both belong to what she approves (substance): a yes for 29,99 € never
 * covers the same button once the page says 129,99 € (H2).
 */
function withAmounts(action: Action, prices: string[], total: string | undefined): Action {
  const title = total && !action.title.includes(total) ? `${action.title} · ${total}` : action.title
  return { ...action, title, details: { ...action.details, ...(total ? { Total: total } : {}), ...(prices.length ? { 'Importes en la página': prices.join(' · ') } : {}) } }
}

/** A step treated as a purchase: tier 3, asked as money, and the card says why (the model called it something else). */
function asPurchase(action: Action, label: string, prices: string[], where: string | undefined, total?: string): Action {
  const said = action.effect ?? 'otra cosa'
  return withAmounts(
    {
      ...action,
      category: 'payments',
      tier: 3,
      title: `Comprar${where ? ` en ${where}` : ''}: pulsar «${label}»`,
      merchant: action.domain,
      effect: 'pagar',
      guard: 'purchase',
      details: {
        ...action.details,
        Efecto: say('browserTools.efectoSinAutorizacion', { effect: say('browserTools.efectoPagar') }),
        Aviso: say('browserTools.avisoTratoComoCompra', { said }),
        ...(action.title ? { 'Para qué (según el agente)': action.title } : {}),
      },
    },
    prices,
    total,
  )
}

// ── H13 · the title of a batch of steps ──

/** «3 pasos en mail.google.com» says nothing: a batch is titled by the purpose of its most consequential step. */
export function batchTitle(args: any, fallback: string): string {
  if (!Array.isArray(args?.steps)) return fallback
  let best: { rank: number; text: string } | undefined
  for (const s of args.steps) {
    const text = typeof s?.para_que === 'string' ? s.para_que.replace(/\s+/g, ' ').trim() : ''
    if (!text) continue
    const rank = ORDER.indexOf(asEffect(s?.efecto) ?? 'navegar')
    if (!best || rank > best.rank) best = { rank, text }
  }
  if (!best) return fallback
  const more = args.steps.length > 1 ? ` (${args.steps.length} pasos)` : ''
  return `${best.text.length > 120 ? `${best.text.slice(0, 120).trimEnd()}…` : best.text}${more}`
}

// ── H11 · the same send, delete or payment twice ──

/** Within this long, pressing the same send, delete or pay element again is stopped once. */
export const REPEAT_WINDOW_MS = 10 * 60_000
/** The agent says it is repeating on purpose (after checking). */
export const SAYS_REPEAT = /\b(otra vez|de nuevo|repet|reintent|volver a (enviar|pulsar|intentar|confirmar|mandar|pagar)|again|retry|re-?send|segunda vez)/i

/**
 * What identifies a send, delete or payment on a page or in an app: what the agent sends (the same element, text and
 * place) and, on a page, its address (`address`: pageState). Not what the page shows: after a send that went through
 * it nearly always shows something else (a counter, a «Sent»), and the same send again is still that send.
 */
export function repeatKey(conversationId: string, action: Action, address = ''): string | undefined {
  if (action.category === 'mcp' && action.tier > 0 && action.mcpReplay) return JSON.stringify([conversationId, 'mcp', action.mcpReplay])
  if (action.tier < 2 || !['enviar', 'borrar', 'pagar'].includes(action.effect ?? '')) return undefined
  const d = action.details ?? {}
  const what = d.Elemento ?? d.Paso ?? d.Pasos ?? action.title
  return JSON.stringify([conversationId, action.tool.startsWith('mac_') ? 'mac' : 'web', normalizeDomain(action.domain) ?? action.app ?? '', what, d.Campo ?? '', d.Texto ?? '', address])
}

/** A control a click or an arrow key changes: a box, a radio, a switch, an option of a list, a slider. */
function chooses(el: Element): boolean {
  const role = (el.role ?? '').toLowerCase()
  const type = (el.type ?? '').toLowerCase()
  return !!el.choice || ['checkbox', 'radio', 'switch', 'option', 'menuitemcheckbox', 'menuitemradio', 'slider'].includes(role) || ((el.tag ?? '').toLowerCase() === 'input' && ['checkbox', 'radio', 'range'].includes(type))
}

/** A key that types a character or deletes one: a letter, a digit or a sign (alone or with Shift), the space bar, Backspace, Delete. */
const TYPING_KEY = /^(?:shift\s*\+\s*)?(?:\S|space|spacebar|plus|backspace|delete|del)$/i
/** A key that moves among the options of a list, a group of radios or a slider. */
const CHOOSING_KEY = /^(?:arrow)?(?:up|down|left|right)$|^(?:home|end|pageup|pagedown)$/i

/**
 * Whether a step on a page changes a control of its form: typing into it (or a key that types, with a field in
 * focus), choosing a box, a radio or an option, a file. What tells the next question of a test (another answer
 * chosen) from the same send again with only a «Mostrar detalles» pressed, or the page scrolled, in between (H11).
 * Asked before the step runs: the element it names may be gone after it.
 */
export async function editsForm(ctx: ToolContext, tool: Pick<Tool, 'name'>, args: any): Promise<boolean> {
  const step = async (kind: string | undefined, s: any): Promise<boolean> => {
    if (kind === 'type' || kind === 'select' || kind === 'fill') return true
    if (kind === 'upload') return !!(await describeRef(ctx, s?.ref))?.file
    if (kind === 'key') {
      const key = String(s?.key ?? '').trim()
      if (!TYPING_KEY.test(key) && !CHOOSING_KEY.test(key)) return false
      const focused = await describeBy(ctx, 'focused')
      return !!focused && (TYPING_KEY.test(key) ? holdsValue(focused) : chooses(focused) || (focused.tag ?? '').toLowerCase() === 'select')
    }
    if (kind !== 'click') return false
    const el = typeof s?.ref === 'string' && s.ref ? await describeRef(ctx, s.ref) : s?.x !== undefined && s?.y !== undefined ? await describeBy(ctx, 'describeAt', { x: s.x, y: s.y }) : undefined
    return !!el && chooses(el)
  }
  if (tool.name === 'browser_actions') {
    for (const s of Array.isArray(args?.steps) ? args.steps : []) if (await step(typeof s?.action === 'string' ? s.action : undefined, s)) return true
    return false
  }
  return step(tool.name.match(/^browser_(type|select|upload|fill|key|click)/)?.[1], args)
}

/** The page a send, delete or payment is made from. */
export interface PageState {
  /** Its address as it stays while the page is the same one (steadyAddress). */
  address: string
  /** A digest of what it shows: with the same button and nothing typed, what tells the next question of a test from the one before. */
  shows: string
}

/** Where there is no page to read (the Mac, a connector) or it could not be read: the step is told apart by its element, text and place alone. */
const NO_PAGE: PageState = { address: '', shows: '' }

/**
 * An address without what a page changes by itself after the «#» (an anchor, a counter, a text fragment). An app's
 * route there stays («#/inbox/3», «#!/x», «#inbox/3»): its views differ only in that.
 */
export function steadyAddress(url: string | undefined): string {
  try {
    const u = new URL(url ?? '')
    return `${u.origin}${u.pathname}${u.search}${/^#!?[\w.~-]*\//.test(u.hash) ? u.hash : ''}`
  } catch {
    return ''
  }
}

export async function pageState(ctx: ToolContext, action: Action): Promise<PageState> {
  if (!action.tool.startsWith('browser_') || !repeatKey(ctx.conversationId, action)) return NO_PAGE
  try {
    const r = await ctx.app.bridge.call<{ url?: string; text?: string }>('text', { sessionKey: ctx.conversationId, ...(ctx.browserNoReopen ? { noReopen: true } : {}) }, { timeoutMs: 10_000, signal: ctx.signal })
    return { address: steadyAddress(r?.url), shows: createHash('sha256').update((r?.text ?? '').replace(/\s+/g, ' ').trim()).digest('base64') }
  } catch {
    return NO_PAGE
  }
}

export function purposeOf(args: any): string {
  if (typeof args?.para_que === 'string') return args.para_que
  if (Array.isArray(args?.steps)) return args.steps.map((s: any) => (typeof s?.para_que === 'string' ? s.para_que : '')).join(' ')
  return ''
}

// ── H7 · what an approved step waits for ──

/** Approved steps on the same site or app keep the order they were asked in; anything else runs once approved. */
export function stepScope(action: Action, tool: Pick<Tool, 'group'>): string {
  const domain = normalizeDomain(action.domain)
  if (domain) return `web:${domain}`
  if (action.app) return `app:${action.app.toLowerCase()}`
  return `group:${tool.group}`
}

// ── H2 · an approval that outlives a page change ──

/** A step that points at elements of the page as it was read ([eN] refs): another reading of the page has others. */
export function usesRefs(args: unknown): boolean {
  return /"([a-z_]*_)?ref"\s*:\s*"/.test(JSON.stringify(args ?? {}))
}

/**
 * What she approved, as the server saw it plus the title she read (the agent's purpose for a page step, the server's
 * own line for a payment): the same substance is the same step. A different purpose is a different step, asked again.
 */
export function substance(a: Action): string {
  const d = a.details ?? {}
  const keep: Record<string, string> = {}
  // What a purchase charges is part of it: the page's total and its prices (withAmounts).
  for (const k of ['Sitio', 'Elemento', 'Campo', 'Texto', 'Tecla', 'Tarjeta', 'Cuenta', 'Archivo', 'App', 'Paso', 'Pasos', 'Total', 'Importes en la página', 'Total en la página']) {
    if (d[k] === undefined) continue
    keep[k] = k === 'Pasos' ? d[k]!.split('\n').map((l) => l.replace(/ — para: .*$/, '')).join('\n') : d[k]!
  }
  return JSON.stringify([a.tool, a.category, a.tier, a.title.replace(/\s+/g, ' ').trim().toLowerCase(), normalizeDomain(a.domain) ?? null, a.app ?? null, normalizeDomain(a.merchant) ?? null, a.amountCents ?? null, a.currency ?? null, a.recipient ?? null, a.vaultItem ?? null, a.vaultSource ?? null, a.paymentAuthorization ?? null, a.verificationDocument ?? null, a.browserUploadClick ?? null, Object.entries(keep).sort()])
}

/**
 * The same page, for an approval carried over: the whole address (a web app's views differ only after the «#»: one
 * email, one draft), whatever a trailing slash.
 */
export function samePage(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  try {
    const x = new URL(a)
    const y = new URL(b)
    const path = (u: URL) => u.pathname.replace(/\/$/, '')
    return x.origin === y.origin && path(x) === path(y) && x.search === y.search && x.hash === y.hash
  } catch {
    return false
  }
}
