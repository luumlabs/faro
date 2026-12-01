import { readableCollaborationPermission } from '../components/collaboration-model.ts'
import { clock, dayMonth } from '../fmt.ts'
import { lang, t } from '../i18n/index.ts'
import { api, type Approval } from './store.ts'
import { approvalSigningMessage, biometricError, FaroSecure, platform } from './platform.ts'
import { approvable, needsCard, needsStrong, type AlwaysRule, type Decision } from '../components/permission-model.ts'

export * from '../components/permission-model.ts'

/*
 * Deciding a permission: the rules are the server's (server/src/gate/approvals.ts), kept here in one place so no
 * card can get them wrong.
 *
 *  - «No» never needs proof and is always a plain request.
 *  - Money and credentials (tier 3), and «Siempre»/«Hoy» for anything that would then act unasked, need the strong
 *    proof: Touch ID through the Mac app's main process (the window never holds that token), or a Face ID signature
 *    over the exact decision on the iPhone.
 *  - A permission between agents is only approved when it can be read, never «always».
 */

const until = (expiresAt: string) => {
  const d = new Date(expiresAt)
  return d.toDateString() === new Date().toDateString() ? t('approvalCard.hastaHoyALasTime', { time: clock(d) }) : t('approvalCard.hastaElTolocaledatestring', { toLocaleDateString: dayMonth(d) })
}

export async function decideApproval(a: Approval, decision: Decision, rule?: AlwaysRule) {
  // Defence in depth: whatever a card drew, these never leave this function.
  if (decision !== 'deny' && !approvable(a)) throw new Error(needsCard(a) ? t('ui.sinTarjeta') : t('collaboration.invalid'))
  if (decision === 'always' && a.always?.offered !== true) throw new Error(t('ui.noSePuedeSiempre'))
  if (a.tool === 'agent_collaborate' && !readableCollaborationPermission(a.action.collaboration)) throw new Error(t('collaboration.invalid'))
  if (a.action.collaboration && (decision === 'always' || rule)) throw new Error(t('collaboration.invalid'))
  const strong = needsStrong(a, decision)
  if (platform === 'desktop' && strong) return window.faroDesktop!.decideStrong(a.id, decision, rule)
  if (platform === 'linux' && strong) throw new Error(t('approvalCard.pairedApproval'))
  let signature: string | undefined
  if (platform === 'mobile' && strong) {
    const reason = decision === 'always' ? t('approvalCard.permitirVTitle', { v: rule?.expiresAt ? until(rule.expiresAt) : t('approvalCard.siempre2'), title: a.title }) : a.title
    try {
      signature = (await FaroSecure.sign({ message: approvalSigningMessage(a.id, decision, a.actionHash, rule), reason, lang })).signature
    } catch (e) {
      throw biometricError(e)
    }
  }
  return api().post(`/api/approvals/${a.id}/decide`, {
    decision,
    ...(a.action.collaboration ? { fingerprint: a.action.collaboration.fingerprint } : {}),
    signature,
    rule,
  })
}

const YES_TOOL: [RegExp, Parameters<typeof t>[0]][] = [
  [/^mail_send/, 'approvalCard.siEnvialo'],
  [/^mail_draft/, 'approvalCard.siPreparalo'],
  [/^(calendar_create|reminder_create)/, 'approvalCard.siCrealo'],
  [/^plugin_create/, 'approvalCard.siInstalalo'],
  [/^browser_fill_login/, 'approvalCard.siEntra'],
  [/^browser_client_certificate$/, 'approvalCard.permitir'],
  [/^imessage_send/, 'approvalCard.siEnvialo'],
  [/^shell_run/, 'approvalCard.siEjecutalo'],
  [/^shell_stop$/, 'approvalCard.siParalo'],
  // Not payments: her yes sets a trust for a store, or lets the agent buy it once it finds it.
  [/^payment_trust$/, 'approvalCard.siConfia'],
  [/^purchase_authorize$/, 'approvalCard.siCompralo'],
  [/^task_schedule/, 'approvalCard.siProgramalo'],
  [/^image_generate/, 'approvalCard.siDibujala'],
  [/^(memory_remember|memory_update)/, 'approvalCard.siGuardalo'],
]
const YES_CATEGORY: Record<string, Parameters<typeof t>[0]> = {
  payments: 'approvalCard.siPagalo',
  credentials: 'approvalCard.siEntra',
  messages: 'approvalCard.siEnvialo',
  browser_submit: 'approvalCard.siEnvialo',
  shell: 'approvalCard.siEjecutalo',
  plugins: 'approvalCard.siUsalo',
  mcp: 'approvalCard.siUsala',
  memory: 'approvalCard.siGuardalo',
  tasks: 'approvalCard.siProgramalo',
  images: 'approvalCard.siCreala',
}

/** The words of «yes» for this request: what will happen, not a generic «Aprobar». */
export function yesWords(a: Pick<Approval, 'tool' | 'category'>): string {
  return t(YES_TOOL.find(([re]) => re.test(a.tool))?.[1] ?? YES_CATEGORY[a.category] ?? 'approvalCard.siHazlo')
}
