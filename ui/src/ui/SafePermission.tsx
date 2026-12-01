import { decideApproval } from '../api/approvals.ts'
import { refreshState, type Approval } from '../api/store.ts'
import { t } from '../i18n/index.ts'
import { PermissionCard } from './PermissionCard.tsx'
import { Safe } from './Safe.tsx'

/**
 * A permission card whose drawing broke falls back to its title and a «No» that still answers, so one request with
 * an unexpected shape never takes the rest of the app down with it (and she can always decline it).
 */
export function SafePermission({ approval, keys }: { approval: Approval; keys: boolean }) {
  return (
    <Safe
      reset={approval}
      fallback={
        <article className="ask permit" role="group" aria-label={approval.title}>
          <p className="ask-what selectable">{String(approval.title ?? '')}</p>
          <button type="button" className="btn" onClick={() => void decideApproval(approval, 'deny').then(() => refreshState(), () => undefined)}>
            {t('approvalCard.ahoraNo')}
          </button>
        </article>
      }
    >
      <PermissionCard approval={approval} keys={keys} />
    </Safe>
  )
}
