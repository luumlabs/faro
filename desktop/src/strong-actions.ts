/*
 * What happens between her click and the server for the actions that need proof she is at this Mac (approving,
 * «Siempre», «Automático», removing rules, «Borrar todo»). The server takes `x-faro-strong` as proof of that, so the
 * only thing that makes it true is here: the confirmation (Touch ID or her Mac password) resolves first, and only
 * then does the strong token go. main.ts gives it the real confirmation and the server; test/strong-actions.test.ts
 * gives it pretend ones and checks the order.
 */

import { t } from './i18n/index.ts'

export interface StrongDeps {
  /** Resolves when she proved it is her; rejects when she did not (or could not). */
  confirm(reason: string): Promise<void>
  /** The server call: `strong` is the strong token. */
  call(method: string, path: string, body?: unknown, strong?: boolean): Promise<any>
  /** Plain words for what a rule lets agents do. */
  describeRule(rule: any, fallbackCurrency?: string): string
  /** The locale for the dates in the prompt. */
  locale(): string
}

export function strongActions(d: StrongDeps) {
  return {
    async decide(approvalId: string, decision: string, rule?: any) {
      // "Borrar todo" (Tu privacidad) comes through here as well: Touch ID, then the server checks the typed phrase.
      if (decision === 'erase') {
        await d.confirm(t('strongActions.borrarTodo'))
        return d.call('POST', '/api/erase', { confirm: String(rule?.confirm ?? '') }, true)
      }
      if (!['approve', 'always', 'deny'].includes(decision)) throw new Error(t('strongActions.decisionInvalida'))
      const approval = await d.call('GET', `/api/approvals?status=pending`).then((list: any[]) => list.find((a) => a.id === approvalId))
      if (!approval) throw new Error(t('strongActions.yaNoEstaPendiente'))
      // The rule an "always" creates is built by the server from the action itself; only the money limits come
      // from the page, and the prompt states them.
      const a = approval.action ?? {}
      const limits = rule?.conditions ?? {}
      // What she signs is what is created: a budget only as the server keeps one (a day, a week or a month, above zero),
      // and a rule for every agent said as such.
      const b = limits.budget
      const budget = b && ['day', 'week', 'month'].includes(b.period) && Number.isInteger(b.amountCents) && b.amountCents > 0 ? { amountCents: b.amountCents, period: b.period } : undefined
      const everyAgent = rule?.agentWide === false
      const always = decision === 'always' ? d.describeRule({ category: a.category, conditions: { domain: a.domain, app: a.app, currency: a.currency, maxAmountCents: limits.maxAmountCents ?? a.amountCents, budget } }, a.currency) + (everyAgent ? t('strongActions.paraTodosTusAgentes') : '') : ''
      // "Hoy": the rule ends when the person's day does; the server validates the date, the prompt states it.
      const until = decision === 'always' && typeof rule?.expiresAt === 'string' ? rule.expiresAt : undefined
      const span = until ? t('strongActions.hasta', { v: new Date(until).toLocaleString(d.locale(), { dateStyle: 'short', timeStyle: 'short' }) }) : t('strongActions.siempre')
      await d.confirm(decision === 'always' ? t('strongActions.aprobarYPermitir', { title: approval.title, span, always }) : t('strongActions.aprobar', { title: approval.title }))
      const safeRule = decision === 'always' ? { conditions: { maxAmountCents: limits.maxAmountCents, budget }, ...(everyAgent ? { agentWide: false } : {}), expiresAt: until } : undefined
      return d.call('POST', `/api/approvals/${approvalId}/decide`, { decision, rule: safeRule }, true)
    },

    async setAutonomy(mode: unknown) {
      if (mode !== 'auto' && mode !== 'ask') throw new Error(t('strongActions.modoInvalido'))
      // Only turning it on needs Touch ID: going back to asking is always safe.
      if (mode === 'auto') await d.confirm(t('strongActions.actuarSinPreguntar'))
      return d.call('POST', '/api/autonomy', { mode }, mode === 'auto')
    },

    // Removing «Preguntar» or «Nunca» rules lets agents do more: one Touch ID for the rules named, then they go.
    async deleteRules(ids: unknown) {
      if (!Array.isArray(ids) || !ids.length || !ids.every((x) => typeof x === 'string')) throw new Error(t('strongActions.reglasInvalidas'))
      const chosen = ((await d.call('GET', '/api/rules')) as any[]).filter((r) => ids.includes(r.id))
      if (!chosen.length) return { ok: true, deleted: 0 }
      const what = chosen.map((r) => `${t(r.effect === 'deny' ? 'strongActions.nunca' : r.effect === 'ask' ? 'strongActions.preguntar' : 'strongActions.permitir')} ${d.describeRule(r)}`).join('; ')
      await d.confirm(t('strongActions.quitarReglas', { v: chosen.length === 1 ? t('strongActions.estaRegla') : t('strongActions.estasReglas', { n: chosen.length }), what }))
      return d.call('POST', '/api/rules/delete', { ids: chosen.map((r) => r.id) }, true)
    },
  }
}
