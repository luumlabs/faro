import type { BankAccess } from '../../../shared/banking.ts'

/*
 * Lo que Faro puede ver de su dinero, leído y escrito como un solo permiso (finanzas/access.ts dice por qué). Sin
 * pantalla ni red: solo las cuentas.
 */

const RANK: Record<BankAccess, number> = { none: 0, balances: 1, transactions: 2 }
const LEVELS: readonly BankAccess[] = ['none', 'balances', 'transactions']
const level = (v: unknown): BankAccess => (LEVELS.includes(v as BankAccess) ? (v as BankAccess) : 'none')

/** Lo más que ve cualquiera de sus agentes. */
export function shownAccess(grants: Record<string, unknown> | undefined): BankAccess {
  return Object.values(grants ?? {}).reduce<BankAccess>((most, g) => (RANK[level(g)] > RANK[most] ? level(g) : most), 'none')
}

/** Qué hay que escribir para que Faro vea `next`: finanzas y el principal lo reciben; quien veía más, baja. */
export function accessChanges(grants: Record<string, unknown> | undefined, faro: (string | null | undefined)[], next: BankAccess): { agentId: string; access: BankAccess }[] {
  const mine = [...new Set(faro.filter((id): id is string => !!id))]
  const out: { agentId: string; access: BankAccess }[] = []
  // Primero se baja a quien ve de más: si algo falla a medias, nunca queda nadie viendo más de lo que ella eligió.
  for (const [agentId, g] of Object.entries(grants ?? {})) if (!mine.includes(agentId) && RANK[level(g)] > RANK[next]) out.push({ agentId, access: next })
  for (const agentId of mine) if (level(grants?.[agentId]) !== next) out.push({ agentId, access: next })
  return out
}
