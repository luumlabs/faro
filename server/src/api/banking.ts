import type { App } from '../app.ts'
import { bankProvider, financeAgent } from '../services/banking.ts'
import { BANK_ACCESS_RANK, bankAccessRaised } from '../../../shared/widening.ts'

/** `prove()`: the Mac app passes; a paired phone must have signed this request with Face ID (api/proof.ts). */
type Ctx = { body: any; prove: () => void }

/** These routes run behind the same authenticated local / paired-device boundary as the rest of Faro. */
export function bankingRoutes(app: App) {
  return [
    { method: 'GET', path: '/api/banking', handler: async () => ({ ...await app.banking.view(), review: await app.financeReview.status() }) },
    { method: 'POST', path: '/api/banking/review', handler: () => app.financeReview.request() },
    { method: 'PUT', path: '/api/banking/review', handler: ({ body }: { body: any }) => app.financeReview.configure(body.enabled) },
    // Seeing less of her money is free from anywhere. Giving Faro an agent for it, connecting a bank or letting an
    // agent see more (none < balances < transactions) is hers to prove.
    { method: 'POST', path: '/api/banking/agent', handler: ({ prove }: Ctx) => { prove(); return financeAgent(app) } },
    { method: 'POST', path: '/api/banking/connect', handler: ({ body, prove }: Ctx) => { prove(); return app.banking.connect(bankProvider(body.provider), body.credentials) } },
    { method: 'POST', path: '/api/banking/sync', handler: async ({ body }: { body: any }) => {
      const { view, outcome } = await app.banking.syncWithOutcome(body.provider ? bankProvider(body.provider) : undefined)
      // Only this authenticated UI action gets one retry after a successful read.
      // Agent tools and scheduled syncs keep their ordinary review backoff.
      if (outcome.downloaded > 0) await app.financeReview.requestAfterRefresh().catch(() => undefined)
      return view
    } },
    { method: 'POST', path: '/api/banking/disconnect', handler: ({ body }: { body: any }) => app.banking.disconnect(bankProvider(body.provider)) },
    { method: 'PUT', path: '/api/banking/schedule', handler: ({ body }: { body: any }) => { app.banking.schedule(body.hours); return app.banking.view() } },
    { method: 'PUT', path: '/api/banking/category', handler: ({ body }: { body: any }) => app.banking.categorize(body.transactionId, body.category) },
    // One agent's access, or several under one proof (`changes`): «Puedo ver: …» is one decision of hers for the
    // finance agent and the main one, signed once. Nothing is written unless every change is valid and, when any of
    // them lets an agent see more, proven.
    { method: 'PUT', path: '/api/banking/access', handler: ({ body, prove }: Ctx) => {
      const asked: any[] = Array.isArray(body.changes) ? body.changes.slice(0, 50) : [body]
      const changes = asked.map((c) => ({ agentId: app.agents.get(String(c?.agentId)).id, access: c?.access as unknown }))
      const invalid = changes.find((c) => typeof c.access !== 'string' || !Object.hasOwn(BANK_ACCESS_RANK, c.access))
      // Its own sentence, before anything changes.
      if (invalid) app.banking.setAccess(invalid.agentId, invalid.access)
      if (changes.some((c) => bankAccessRaised(app.banking.access(c.agentId), c.access))) prove()
      for (const c of changes) app.banking.setAccess(c.agentId, c.access)
      return app.banking.view()
    } },
  ]
}
