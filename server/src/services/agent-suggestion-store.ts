import type { App } from '../app.ts'
import type { Db } from '../db.ts'
import type { Agent } from '../agents/agents.ts'
import { createSpecialist, MAX_AGENTS } from '../agents/specialist.ts'
import { coveredBy, type Theme } from './agent-themes.ts'
import { isCategory, type SensitiveCategory } from '../memory/sensitive.ts'
import { say } from '../i18n/index.ts'
import { now, parseJson, sha256, UserError } from '../util.ts'

/*
 * A proposal of a new agent, as it is kept (agent_suggestions) and as her answer settles it. A leaf: attention.ts reads
 * it for the card and calls it when she answers, without the detection (services/agent-suggestions.ts) in between.
 *
 * Statuses: `proposed` is an open card. `accepted`, `declined`, `answered` (her own words), `expired` (she saw it and
 * let it go), `withdrawn`, `covered` (an agent of hers takes it now) and `forgotten` close the theme for good.
 * `skipped` (the model saw no agent in it, she never saw the card, or it could not be asked) holds it for a month.
 */

export type SuggestionStatus = 'proposed' | 'accepted' | 'declined' | 'answered' | 'expired' | 'withdrawn' | 'covered' | 'forgotten' | 'skipped'

/** The agent the card shows, exactly as «Crear» makes it. */
export interface SuggestionSpec {
  name: string
  glyph: string
  tagline: string
  purpose: string
  skills: string[]
  tools: string[]
}

export interface SuggestionRow {
  id: string
  signature: string
  hashes: string
  theme: string
  category: string | null
  spec: string | null
  token: string | null
  evidence: string
  ask_id: string | null
  agent_id: string | null
  conversation_id: string | null
  status: SuggestionStatus
  reason: string | null
  created_at: string
  answered_at: string | null
}

/** What the app shows of a proposal (Ask.agentSuggestion). */
export interface SuggestionView {
  id: string
  name: string
  glyph: string
  tagline: string
  purpose: string
  skills: string[]
  tools: string[]
  /** What Faro noticed, in her words («viajes»). */
  theme: string
  /** A delicate topic (memory/sensitive.ts): the card says she decides whether it may know it. */
  delicate: SensitiveCategory | null
  /** «Crear» sends it back: her yes is for exactly this card. */
  token: string
  status: SuggestionStatus
  agentId: string | null
  conversationId: string | null
}

/** The seal of a proposal: «Crear» counts only for the card that showed exactly this agent. */
export const specToken = (spec: SuggestionSpec) => sha256(JSON.stringify(spec)).slice(0, 16)

export const suggestionRow = (db: Db, id: string | null | undefined) => (id ? db.get<SuggestionRow>('SELECT * FROM agent_suggestions WHERE id = ?', id) : undefined)

export function specOf(row: Pick<SuggestionRow, 'spec'>): SuggestionSpec | null {
  const s = parseJson<Partial<SuggestionSpec> | null>(row.spec, null)
  if (!s || typeof s.name !== 'string' || typeof s.purpose !== 'string') return null
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  return { name: s.name, glyph: typeof s.glyph === 'string' ? s.glyph : '', tagline: typeof s.tagline === 'string' ? s.tagline : '', purpose: s.purpose, skills: list(s.skills), tools: list(s.tools) }
}

export function suggestionView(db: Db, id: string | null | undefined): SuggestionView | undefined {
  const row = suggestionRow(db, id)
  const spec = row && specOf(row)
  if (!row || !spec) return undefined
  return {
    id: row.id,
    ...spec,
    theme: row.theme,
    delicate: isCategory(row.category) ? row.category : null,
    token: row.token ?? '',
    status: row.status,
    agentId: row.agent_id,
    conversationId: row.conversation_id,
  }
}

/** The theme a stored proposal is about, from its signature («g:viajes vuelo hotel», «d:salud»). */
export function themeOfRow(row: Pick<SuggestionRow, 'signature' | 'category'>): Pick<Theme, 'key' | 'group' | 'category' | 'words'> {
  const [key = '', ...words] = row.signature.split(' ').filter(Boolean)
  return {
    key,
    ...(key.startsWith('g:') ? { group: key.slice(2) } : {}),
    ...(key.startsWith('d:') && isCategory(key.slice(2)) ? { category: key.slice(2) as SensitiveCategory } : {}),
    words,
  }
}

/**
 * Closes an open proposal (only an open one: what settled it first stays). A forgotten one keeps nothing of what it was
 * about (no words, no topic, no agent): only its hashes, so the same theme is still never proposed again.
 */
export function closeSuggestion(db: Db, id: string | null | undefined, status: Exclude<SuggestionStatus, 'proposed'>, reason?: string): boolean {
  if (!id) return false
  const r = db.run(
    `UPDATE agent_suggestions SET status = ?, reason = COALESCE(?, reason), answered_at = ?${status === 'forgotten' ? FORGET_ROW : ''} WHERE id = ? AND status = 'proposed'`,
    status,
    reason ?? null,
    now(),
    id,
  )
  return Number(r.changes) > 0
}

/** What a forgotten proposal stops keeping (memory/forget.ts writes the same). */
export const FORGET_ROW = ", category = NULL, theme = '', signature = '', spec = NULL, token = NULL, evidence = '{}'"

/**
 * Her question closed without her answer: withdrawn, or expired. Ignoring it for long is a «no», but only once she saw
 * it (a card in a chat she was in, «Más tarde»): one she never saw holds the theme for a month, no more.
 */
export function suggestionAskClosed(db: Db, ask: { agent_suggestion?: string | null; seen_at: string | null; replied_at: string | null }, how: 'withdrawn' | 'expired' | 'answered') {
  if (!ask.agent_suggestion) return
  if (how === 'expired' && !ask.seen_at && !ask.replied_at) closeSuggestion(db, ask.agent_suggestion, 'skipped', 'no llegó a verla')
  else closeSuggestion(db, ask.agent_suggestion, how)
}

/**
 * Before «Crear» writes anything: the proposal is still open, the card she saw is this one, her team has room, and no
 * agent of hers takes the theme already (she may have made or renamed one since). A theme an agent takes now is closed
 * as covered and its card withdrawn (`withdraw`) before the refusal: nothing to create, nothing left to ask.
 */
export function acceptGuard(app: Pick<App, 'db' | 'agents'>, row: SuggestionRow, token: unknown, withdraw: () => void): { main: Agent; spec: SuggestionSpec } {
  const spec = specOf(row)
  if (row.status !== 'proposed' || !spec) throw new UserError(say('agentSuggest.closed'), 409)
  if (typeof token !== 'string' || !token || token !== row.token) throw new UserError(say('agentSuggest.openIt'), 409)
  const main = app.agents.main()
  if (!main) throw new UserError(say('agentSuggest.closed'), 409)
  const team = app.agents.list()
  if (team.length >= MAX_AGENTS) throw new UserError(say('agentSuggest.teamFull', { n: MAX_AGENTS }), 409)
  const taken = app.agents.findByName(spec.name) ?? coveredBy(themeOfRow(row), team)
  if (taken) {
    closeSuggestion(app.db, row.id, 'covered', `ya lo lleva ${taken.name}`)
    withdraw()
    throw new UserError(say('agentSuggest.already', { name: taken.name }), 409)
  }
  return { main, spec }
}

/**
 * «Crear», inside her answer's transaction: claims the proposal, makes the agent through the one path agent_create
 * takes (never more tools than Faro has now, nothing risky, Faro's «Nunca»), and opens its chat with its hello. Throws
 * (and so writes nothing) if any of it fails.
 */
export function acceptNow(app: Pick<App, 'db' | 'agents' | 'policy' | 'activity' | 'conversations' | 'introduce'>, row: SuggestionRow, main: Agent, spec: SuggestionSpec): { agent: Agent; conversationId: string } {
  const claimed = app.db.run("UPDATE agent_suggestions SET status = 'accepted', answered_at = ? WHERE id = ? AND status = 'proposed'", now(), row.id)
  if (!Number(claimed.changes)) throw new UserError(say('agentSuggest.closed'), 409)
  // She may have taken a tool from Faro since: the agent gets what is left of what the card showed, never more.
  const tools = spec.tools.filter((t) => main.tools.includes(t as never) || t === 'memory' || t === 'notify')
  const made = createSpecialist(app, main, { name: spec.name, purpose: spec.purpose, tagline: spec.tagline, tools, glyph: spec.glyph, skills: spec.skills })
  if (!made.ok) throw new UserError(made.why === 'team-full' ? say('agentSuggest.teamFull', { n: MAX_AGENTS }) : made.why === 'name-taken' ? say('agentSuggest.already', { name: made.name }) : say('agentSuggest.closed'), 409)
  app.introduce(made.agent)
  const conversationId = app.conversations.current(made.agent.id).id
  app.db.run('UPDATE agent_suggestions SET agent_id = ?, conversation_id = ? WHERE id = ?', made.agent.id, conversationId, row.id)
  return { agent: made.agent, conversationId }
}

/** What Faro is told when she answers the card in her own words: the proposal as it was, to act on with its tools. */
export function proposalLine(spec: SuggestionSpec): string {
  return `Le proponías crear a «${spec.name}» (${spec.tagline}); emblema ${spec.glyph}; herramientas ${spec.tools.join(', ')}; habilidades ${spec.skills.join(', ') || 'ninguna'}; propósito: ${spec.purpose}`
}
