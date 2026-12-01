import { currentLocale, t as tx } from './i18n/index.ts'

/*
 * The words of a rule, in her language, for the prompts she signs (strong-actions.ts: the Touch ID reason for «always
 * allow» and for removing a rule). No Electron here: the desktop tests drive it.
 */

function money(cents: unknown, currency?: string) {
  const n = Number(cents)
  return Number.isFinite(n) ? `${(n / 100).toLocaleString(currentLocale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency ?? ''}`.trim() : ''
}

/** Plain words for what a rule lets agents do, shown in the Touch ID prompt so the person knows what they sign. */
export function describeRule(rule: any, fallbackCurrency?: string): string {
  const c = rule?.conditions ?? {}
  const what: Record<string, string> = {
    '*': tx('main.cualquierAccion'),
    payments: tx('main.pagos'),
    credentials: tx('main.usarTusContrasenas'),
    browser: tx('main.usarElNavegador'),
    browser_submit: tx('main.enviarFormularios'),
    mac_sensitive: tx('main.controlarAppsSensibles'),
    shell: tx('main.ejecutarComandos'),
    messages: tx('main.enviarMensajes'),
    plugins: tx('main.instalarPlugins'),
  }
  const parts = [what[rule?.category] ?? String(rule?.category ?? tx('main.acciones'))]
  if (c.domain) parts.push(tx('main.enDomain', { domain: String(c.domain) }))
  if (c.merchant) parts.push(tx('main.conMerchant', { merchant: String(c.merchant) }))
  if (c.app) parts.push(tx('main.enApp', { app: String(c.app) }))
  if (c.maxAmountCents) parts.push(tx('main.hastaMoneyCadaVez', { money: money(c.maxAmountCents, c.currency ?? fallbackCurrency) }))
  if (c.budget?.amountCents) parts.push(tx('main.yMoneyPorV', { money: money(c.budget.amountCents, c.currency ?? fallbackCurrency), v: ({ day: tx('main.dia'), week: tx('main.semana'), month: tx('main.mes') } as any)[c.budget.period] ?? tx('main.mes') }))
  if (!c.domain && !c.merchant && !c.app) parts.push(tx('main.enCualquierSitio'))
  return parts.join(' ')
}
