import type { BankAccess, BankingView } from '../../../shared/banking.ts'
import { bankAccessRaised } from '../../../shared/widening.ts'
import { signed } from '../ajustes/acts.ts'
import { getState } from '../api/store.ts'
import { t } from '../i18n/index.ts'
import { accessChanges } from './access-model.ts'

export { shownAccess } from './access-model.ts'

/*
 * «Puedo ver: …» habla de Faro entero, no de uno de sus agentes. El servidor guarda el permiso por agente; aquí se
 * lee y se escribe como uno solo:
 *  - lo que se enseña es lo MÁS que puede ver cualquiera de ellos (si uno ve movimientos, Faro ve movimientos);
 *  - al elegir un nivel, lo reciben el agente de finanzas y el principal, y a nadie le queda más que eso: «nada»
 *    es nada para todos.
 *
 * Ver menos no pide nada. Ver más (y crear el agente de finanzas) es darle más mano a Faro: desde el iPhone lo firma
 * ella con Face ID (ajustes/acts.ts `signed`). Todos los cambios van en una sola petición, con una sola firma, y el
 * servidor los escribe todos o ninguno.
 */

/** Guarda lo que Faro puede ver y devuelve la página como quedó (undefined si no había nada que cambiar). */
export async function setFaroAccess(data: { agentId: string | null; grants: Record<string, unknown> }, next: BankAccess): Promise<BankingView | undefined> {
  // Solo Faro: el permiso bancario se concede directamente al agente principal Faro (sin crear agente aparte).
  const main = getState().agents.find((a) => a.role === 'main')?.id ?? data.agentId
  if (!main && next !== 'none') {
    await signed<{ id: string }>('POST', '/api/banking/agent', {}, t('ajustes.motivoVerDinero'))
  }
  const target = getState().agents.find((a) => a.role === 'main')?.id ?? main
  const changes = accessChanges(data.grants, [target], next)
  if (!changes.length) return undefined
  const raised = changes.some((c) => bankAccessRaised(data.grants[c.agentId], c.access))
  return signed<BankingView>('PUT', '/api/banking/access', changes.length === 1 ? changes[0] : { changes }, t('ajustes.motivoVerDinero'), raised)
}
