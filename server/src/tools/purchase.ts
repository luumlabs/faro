import { normalizeDomain, PURCHASE_MAX_DAYS, type Action } from '../gate/policy.ts'
import { language, say } from '../i18n/index.ts'
import { defineTool, num, obj, str, ToolError, type ToolContext } from './types.ts'

/*
 * A purchase authorized ahead: «búscame esto y, si vale hasta 60, cómpralo».
 *
 * She should be asked about money once, when she gives the errand, not when the agent is already at the checkout and
 * she has moved on. The agent calls this in the turn she asks; she sees one card with what will be bought, the most
 * it may cost, the currency, where (a site she named, or whichever store has it) and until when. Her yes creates a
 * rule for that agent that lets `payment_authorize` through exactly once, under that amount, before that date
 * (gate/policy.ts `purchase`). Everything after that — searching, comparing, paying — needs no further question.
 *
 * What bounds it is on the card and in the rule, not in the model's good sense: one payment, a ceiling, a currency,
 * an expiry. The checkout still has to show that total (browser.ts assertTotalShown), the card is still filled by
 * the Cofre without the model seeing it, and a «Nunca» on payments still wins.
 */

interface Args {
  what: string
  max_amount: number
  currency: string
  site?: string
  days?: number
}

const DEFAULT_DAYS = 7
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/

const money = (cents: number, currency: string) => {
  try {
    return new Intl.NumberFormat(language().locale, { style: 'currency', currency }).format(cents / 100)
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency}`
  }
}
const day = (iso: string) => new Date(iso).toLocaleDateString(language().locale, { day: 'numeric', month: 'long' })

/** The end of the day `days` from now: the same instant however many times the request is described that day. */
function expiry(days: number, from = new Date()): string {
  const d = new Date(from)
  d.setDate(d.getDate() + days)
  d.setHours(23, 59, 0, 0)
  return d.toISOString()
}

/** What she is asked, from what the agent says she wants: read here, so the card and the rule are the same thing. */
export function purchaseTerms(a: Args): NonNullable<Action['purchase']> {
  const what = String(a.what ?? '').replace(/\s+/g, ' ').trim()
  if (!what) throw new ToolError('Di qué se va a comprar, como lo dijo tu persona.')
  if (what.length > 300) throw new ToolError('Describe la compra en una frase corta.')
  const maxAmountCents = Math.round(Number(a.max_amount) * 100)
  const currency = String(a.currency ?? '').trim().toUpperCase()
  if (!Number.isSafeInteger(maxAmountCents) || maxAmountCents <= 0) throw new ToolError('Hace falta el importe máximo que ella autoriza, mayor que cero. Si no dijo cuánto, pregúntaselo en el chat.')
  if (!/^[A-Z]{3}$/.test(currency)) throw new ToolError('Hace falta la moneda como código ISO de tres letras (USD, EUR…). Si no está clara, pregúntasela en el chat.')
  const days = a.days === undefined || a.days === null ? DEFAULT_DAYS : Math.round(Number(a.days))
  if (!Number.isFinite(days) || days < 1 || days > PURCHASE_MAX_DAYS) throw new ToolError(`La autorización vale entre 1 y ${PURCHASE_MAX_DAYS} días.`)
  let domain: string | undefined
  if (a.site !== undefined && a.site !== null && String(a.site).trim()) {
    let host = String(a.site).trim().toLowerCase()
    try {
      host = new URL(/^https?:\/\//.test(host) ? host : `https://${host}`).hostname
    } catch {}
    domain = normalizeDomain(host)
    if (!domain || !HOST.test(domain)) throw new ToolError('El sitio tiene que ser un dominio exacto, como amazon.com. Si ella no nombró una tienda, omítelo.')
  }
  return { what, maxAmountCents, currency, ...(domain ? { domain } : {}), expiresAt: expiry(days) }
}

function purchaseAction(a: Args, ctx: ToolContext): Action {
  const p = purchaseTerms(a)
  const cap = money(p.maxAmountCents, p.currency)
  return {
    tool: 'purchase_authorize',
    category: 'payments',
    tier: 3,
    title: say('browserTools.purchaseTitle', { what: p.what, money: cap }),
    // The same row names as a store trust: the card shows every one of them (ui approval-model TRUST_TERMS).
    details: {
      Compra: p.what,
      'Tope por compra': cap,
      Moneda: p.currency,
      Sitio: p.domain ? say('browserTools.paymentTrustExact', { domain: p.domain }) : say('browserTools.purchaseAnyStore'),
      Pagos: say('browserTools.purchaseOnce'),
      Caduca: day(p.expiresAt),
      'Vale para': ctx.agent.name,
    },
    ...(p.domain ? { domain: p.domain, merchant: p.domain } : {}),
    // Hers alone, every time: no mode and no rule can authorize spending on her behalf.
    askAlways: true,
    purchase: p,
  }
}

export const purchaseAuthorize = defineTool<Args>({
  name: 'purchase_authorize',
  group: 'payments',
  description:
    'Pide a tu persona, UNA vez y ANTES de buscar, en el turno del encargo, permiso para comprar algo concreto cuando lo encuentres («si vale hasta 60, cómpralo»). ' +
    'Con su sí pagas tú con payment_authorize (el total final exacto, dentro del máximo) sin volver a preguntarle: una sola compra. ' +
    'No la uses si quiere ver el artículo antes (enséñaselo y espera), ni con una tienda en la que ya confía (ahí pagas directamente), ni para confiar en una tienda para siempre (payment_trust).',
  parameters: obj(
    {
      what: str('Qué se compra, como lo dijo ella, en una frase corta'),
      max_amount: num('Máximo total que autoriza, con envío e impuestos, p. ej. 60'),
      currency: str('Moneda ISO, p. ej. USD, EUR'),
      site: str('Dominio exacto si nombró una tienda (amazon.com); omítelo si vale cualquiera'),
      days: num(`Días que vale (por defecto ${DEFAULT_DAYS}, máximo ${PURCHASE_MAX_DAYS})`),
    },
    ['what', 'max_amount', 'currency'],
  ),
  describe: (a, ctx) => purchaseAction(a, ctx),
  async run(_a, ctx) {
    const p = ctx.action?.purchase
    // Her yes to this very card: of this chat and this agent, with the strong proof money always takes.
    let approval
    try {
      approval = ctx.grant?.approvalId ? ctx.app.approvals.get(ctx.grant.approvalId) : undefined
    } catch {}
    if (!p || !approval || approval.status !== 'approved' || approval.tool !== 'purchase_authorize' || approval.tier < 3 || approval.agentId !== ctx.agent.id ||
        approval.conversationId !== ctx.conversationId || JSON.stringify(approval.action.purchase) !== JSON.stringify(p)) {
      throw new ToolError('Autorizar una compra por adelantado necesita que tu persona lo apruebe una vez en la tarjeta que Faro le muestra. No autoricé nada.')
    }
    const expiresAtMs = Date.parse(approval.expiresAt)
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
      throw new ToolError('La aprobación de esta compra caducó antes de activarse. No autoricé nada; pídela de nuevo si sigue haciendo falta.')
    }
    if (ctx.signal.aborted) throw new ToolError('Se detuvo el turno. No autoricé nada.')
    ctx.app.policy.addRule({
      agentId: ctx.agent.id,
      category: 'payments',
      tool: 'payment_authorize',
      effect: 'allow',
      conditions: { purchase: { version: 1, what: p.what, conversationId: ctx.conversationId, approvalId: approval.id }, maxAmountCents: p.maxAmountCents, currency: p.currency, ...(p.domain ? { domain: p.domain } : {}) },
      expiresAt: p.expiresAt,
      note: say('browserTools.purchaseNote', { what: p.what }),
    })
    const cap = `${(p.maxAmountCents / 100).toFixed(2)} ${p.currency}`
    return {
      content:
        `Autorizado por tu persona: puedes comprar «${p.what}» por hasta ${cap}${p.domain ? ` en ${p.domain}` : ', en la tienda que lo tenga'}, una sola vez, hasta el ${day(p.expiresAt)}. ` +
        'Búscalo ahora. Cuando estés en la página de pago y el total final (con envío e impuestos) esté dentro del máximo y en esa moneda, llama a payment_authorize con ese total exacto y paga: no se le volverá a preguntar. ' +
        'Si el total supera el máximo, la moneda es otra o no es lo que pidió, no pagues: cuéntale lo que encontraste y que decida.',
    }
  },
})
