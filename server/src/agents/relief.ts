import type { App } from '../app.ts'
import type { Agent } from './agents.ts'
import { health } from '../services/health.ts'
import { say } from '../i18n/index.ts'

export { outOfQuota, runsOut } from '../providers/types.ts'

/*
 * When the model she chose runs out (no balance left, the plan's limit for now), Faro goes on with another one she
 * has connected — the one that last answered her — and tells her so in one line, instead of ending the turn in an
 * error until she opens Ajustes, picks another and asks again.
 *
 * Her choice stays hers. Faro asks her own model again later, by itself (an hour; ten minutes when it was only
 * saturated), and stays with it if it answers; a model she picks meanwhile is simply the one in use. Her spending
 * caps apply to the stand-in as to any model. A private chat, and work born in one, keeps thinking with her own
 * model while another stands in: its words do not go to another service because hers ran out (runtime.ts).
 *
 * One model for the whole team (agents.ts teamFollowsMain), so the stand-in is the main agent's. Several turns can
 * be running when it happens: each one finds out by itself, and the ones that come later follow where the team
 * already went instead of moving it again.
 *
 * Why: when a provider runs out of balance or reaches its plan's limit, the turn used to stop, and the person had to
 * change the model by hand and ask for the answer again.
 */

export interface Choice {
  provider: string
  model: string
}

/** Her own model, kept while another stands in for it. */
interface Relief {
  from: Choice
  to: Choice
  at: string
  /** When her own model is asked again. */
  backAt: string
  /** No balance or the plan's limit ('out'), or still «too many requests» after the adapter's retries ('busy'). */
  why: 'out' | 'busy'
  /** She has read the line about it (or read it for this same provider not long ago). */
  told: boolean
}

const RELIEF = 'model.relief'
/** When she was last told that a provider ran out: not repeated while it stays out, said again once it has answered. */
const TOLD = 'model.reliefTold'
/** A provider that just failed is not asked again for this long. */
export const COOL_OFF_MS = 30 * 60_000
/** Her own model is asked again this long after it ran out… */
export const RETURN_MS = 60 * 60_000
/** …or this long after it was only saturated. */
export const RETURN_BUSY_MS = 10 * 60_000
const TOLD_AGAIN_MS = 12 * 3_600_000
const USED_WITHIN_MS = 30 * 86_400_000

const same = (a: Choice, b: Choice) => a.provider === b.provider && a.model === b.model
/** Only the choice: what is passed may be a whole agent. */
const choice = (c: Choice): Choice => ({ provider: c.provider, model: c.model })
const kept = (app: App) => app.db.setting<Relief | null>(RELIEF, null)
const usable = (app: App, provider: string) => app.providers.list().some((p) => p.id === provider && p.enabled && p.configured)

/**
 * The model to go on with when `out` cannot answer: the latest one that answered in a chat, of another provider she
 * still has connected, that this kind of turn may use, and that is not itself in trouble (a refused key until it
 * works again; anything else for half an hour). Undefined when there is none: the turn then ends as before.
 */
export async function reliefFor(app: App, out: Choice, tried: ReadonlySet<string>, turn: { background: boolean }): Promise<Choice | undefined> {
  const board = health(app.db)
  const rested = (provider: string) => {
    const t = board.trouble(`provider:${provider}`)
    return !t || (t.key !== 'health.providerAuth' && Date.now() - Date.parse(t.at) >= COOL_OFF_MS)
  }
  const used = app.db.all<Choice>(
    "SELECT provider, model FROM model_spend WHERE purpose = 'chat' AND state = 'settled' AND created_at >= ? GROUP BY provider, model ORDER BY MAX(created_at) DESC",
    new Date(Date.now() - USED_WITHIN_MS).toISOString(),
  )
  for (const u of used) {
    if (u.provider === out.provider || tried.has(u.provider) || !usable(app, u.provider) || !rested(u.provider)) continue
    // A routine does not use a plan she has not allowed routines to use (providers/service.ts).
    if (turn.background && app.providers.backgroundUseBlocked(u.provider)) continue
    // Still there, and one that uses tools (a list that cannot be read now says nothing: the next one is looked at).
    const info = await app.providers.modelInfo(u.provider, u.model)
    if (info && info.tools !== false) return { provider: u.provider, model: u.model }
  }
  return undefined
}

/**
 * `to` takes over from `out` for the whole team, and her own choice is remembered. Only while `out` is still what
 * the team thinks with: a turn that started before the team moved (to a stand-in, or to a model she picked) writes
 * nothing. False when nothing was written.
 */
export function standIn(app: App, out: Choice, to: Choice, why: Relief['why']): boolean {
  const main = app.agents.main()
  if (!main || !same(main, out)) return false
  const before = kept(app)
  // A stand-in that failed in its turn: her own model is still the one remembered, with what she already read.
  const chained = before && same(before.to, out) ? before : undefined
  const from = chained?.from ?? choice(out)
  to = choice(to)
  app.agents.update(main.id, { provider: to.provider, model: to.model })
  // Back on her own model after all (hers had rested, and the stand-in failed): nothing stands in any more.
  if (same(from, to)) return forgetRelief(app), true
  const now = Date.now()
  const last = Date.parse((app.db.setting<Record<string, string>>(TOLD, {}) ?? {})[from.provider] ?? '')
  const relief: Relief = {
    from,
    to,
    at: new Date(now).toISOString(),
    backAt: new Date(now + ((chained?.why ?? why) === 'busy' ? RETURN_BUSY_MS : RETURN_MS)).toISOString(),
    why: chained?.why ?? why,
    told: chained?.told ?? (Number.isFinite(last) && now - last < TOLD_AGAIN_MS),
  }
  app.db.setSetting(RELIEF, relief)
  return true
}

/**
 * The line she is owed about it, once: said in her own chat, when it happens there or the next time she writes (a
 * routine that found out has nobody to tell). Reading it marks it told.
 */
export function owedLine(app: App): string | undefined {
  const relief = kept(app)
  if (!relief || relief.told) return undefined
  const label = (provider: string) => app.providers.list().find((p) => p.id === provider)?.label ?? provider
  app.db.setSetting(RELIEF, { ...relief, told: true } satisfies Relief)
  app.db.setSetting(TOLD, { ...(app.db.setting<Record<string, string>>(TOLD, {}) ?? {}), [relief.from.provider]: new Date().toISOString() })
  return say(relief.why === 'busy' ? 'runtime.relevoSaturado' : 'runtime.relevo', { label: label(relief.from.provider), next: label(relief.to.provider), model: relief.to.model })
}

/** A provider answered: if she had been told it was out, the next time it runs out she is told again. */
export function answered(app: App, provider: string) {
  const told = app.db.setting<Record<string, string> | null>(TOLD, null)
  if (!told || !(provider in told)) return
  const { [provider]: _, ...rest } = told
  if (Object.keys(rest).length) app.db.setSetting(TOLD, rest)
  else app.db.run('DELETE FROM settings WHERE key = ?', TOLD)
}

/**
 * Before a turn: her own model again once its time has come, or at once when the stand-in is no longer connected.
 * If hers is still out, that turn finds out at its first call and a stand-in takes over again, without telling her
 * twice. A model she chose meanwhile, or her old one disconnected: what is in use is her choice now.
 */
export function backToHers(app: App) {
  const relief = kept(app)
  if (!relief) return
  const main = app.agents.main()
  if (!main || !same(main, relief.to) || !usable(app, relief.from.provider)) return void forgetRelief(app)
  if (usable(app, relief.to.provider) && Date.now() < Date.parse(relief.backAt)) return
  app.agents.update(main.id, { provider: relief.from.provider, model: relief.from.model })
  forgetRelief(app)
}

/**
 * The stand-in `placed` could not be used after all and nothing else could: the team is back on her own model.
 * Only while the team still thinks with that very stand-in: one another turn chained to, or a model she picked
 * meanwhile, is not this turn's to take back. False when nothing was undone.
 */
export function undoRelief(app: App, placed: Choice): boolean {
  const relief = kept(app)
  const main = app.agents.main()
  if (!relief || !main || !same(relief.to, placed) || !same(main, placed)) return false
  app.agents.update(main.id, { provider: relief.from.provider, model: relief.from.model })
  forgetRelief(app)
  return true
}

/**
 * For private words: `agent` thinking with her own model — the one she chose, even while another stands in for it,
 * and whatever a turn that started earlier was still thinking with.
 */
export function withHers(app: App, agent: Agent): Agent {
  const relief = kept(app)
  const now = app.agents.get(agent.id)
  const hers = relief && same(now, relief.to) ? relief.from : choice(now)
  return same(agent, hers) ? agent : { ...agent, provider: hers.provider, model: hers.model }
}

/** She chose a model herself: nothing stands in for anything any more. */
export function forgetRelief(app: App) {
  app.db.run('DELETE FROM settings WHERE key = ?', RELIEF)
}
