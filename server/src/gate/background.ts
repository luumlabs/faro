import type { Tool, ToolContext } from '../tools/types.ts'
import { boundedAfterExternal, type Action, type Verdict } from './policy.ts'

/*
 * A background pass only looks (docs/profundidad/02-proactividad.md A5; docs/proactividad-v2.md §2, after OpenAI's
 * Dots: «background research is read-only»). The vigía and the checks an agent planned run with nobody in front of
 * them, often right after reading an email or a web page; in automatic mode the gate lets everything but money
 * through, so «solo leyendo» in the prompt was not enough (a pass was seen clicking «borrar» and «organizar» in a
 * webmail's Spam folder, and creating a calendar event on its own).
 *
 * So, in code, a pass may: read and look anywhere (tier 0, and page or app steps whose declared effect is navegar,
 * buscar, escribir or entrar, plus signing in with a saved password to read), and do Faro's own bookkeeping (tell
 * her, ask her, its memory, its checks). Anything else — deleting, sending, paying, organizing her things, creating
 * events, reminders, notes or drafts, scheduling routines, handing work to another agent — is not run, unless a rule
 * of hers allows exactly that. Taking back a one-off follow-up this same agent scheduled (the reminder to call the
 * landlord, now that he answered) is its own bookkeeping; her routines are not. And a pass never puts an approval card
 * in front of her: what would ask is not run either. Nothing new is asked of her here: the agent turns it into a
 * question (ask_person) she answers in her chat, where it then acts with her decision.
 */

/** Declared effects of a page step that only look. */
const LOOKING = new Set(['navegar', 'buscar', 'escribir', 'entrar'])
/** Faro's own bookkeeping. */
const OWN = new Set(['notify', 'memory'])

/** The refusal's first words (services/vigia.ts counts refusals by them). */
export const PASS_REFUSAL = 'En una pasada de fondo'

/** A one-off follow-up this agent scheduled itself (not a routine of hers). */
function ownFollowUp(ctx: Pick<ToolContext, 'app' | 'agent'> | undefined, taskId: unknown): boolean {
  if (!ctx || typeof taskId !== 'string') return false
  const t = ctx.app.db.get<{ agent_id: string; created_by: string; schedule: string }>('SELECT agent_id, created_by, schedule FROM tasks WHERE id = ?', taskId)
  return !!t && t.agent_id === ctx.agent.id && t.created_by === 'agent' && /"type":"once"/.test(t.schedule)
}

/** Why a background pass may not take this step, or null when it may (it still goes through the gate as always). */
export function passRefusal(tool: Pick<Tool, 'name' | 'group'>, args: any, action: Action, verdict: Verdict, ctx?: Pick<ToolContext, 'app' | 'agent'> & Partial<ToolContext>): string | null {
  // A rule of hers lets a pass act — but not a broad one once the pass has read a page or an email: with nobody in
  // front, in any mode, «Siempre» for Mail must not let an injected message go out (audit of the automatic default).
  const stands = !!verdict.rule && !(ctx?.tainted && action.tier >= 2 && !boundedAfterExternal(verdict.rule, action))
  const rule = verdict.rule?.effect === 'allow' && stands ? verdict.rule : undefined
  const own = action.tier === 0 || OWN.has(action.category) || action.category === 'web' || (tool.name === 'task_cancel' && ownFollowUp(ctx, args?.id))
  const looks =
    (action.category === 'browser' && action.tier === 1 && LOOKING.has(typeof args?.efecto === 'string' ? args.efecto : 'navegar')) ||
    (['mac', 'mac_sensitive'].includes(action.category) && action.tier <= 2 && ['navegar', 'buscar', 'entrar'].includes(args?.efecto)) ||
    (tool.name === 'browser_fill_login' && verdict.effect === 'allow' && !!action.vaultItem && !!action.domain)
  if (verdict.effect === 'ask') {
    return `${PASS_REFUSAL} no le pido permisos: no hice «${action.title}». Si hace falta, propónselo con ask_person (en entonces, lo que harás) y lo harás en su chat cuando responda.`
  }
  const financeBookkeeping = ['finance_categorize', 'finance_confirm_categories'].includes(tool.name) && action.category === 'finance' && action.tier === 1 && !!ctx?.app.financeReview?.canBookkeep(ctx)
  if (own || looks || rule || financeBookkeeping) return null
  return `${PASS_REFUSAL} solo miro: no hice «${action.title}». Si conviene hacerlo, propónselo con ask_person (en entonces, lo que harás) y lo harás en su chat cuando responda; si no hace falta que decida, cuéntaselo en el resumen con notify_user.`
}
