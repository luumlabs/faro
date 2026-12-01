import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { App } from '../app.ts'
import type { Db } from '../db.ts'
import type { Principal } from '../api/auth.ts'
import type { ToolContext } from '../tools/types.ts'
import { type VaultEditReview, readVaultEditReview, vaultApplies } from '../../../shared/vault-edit-review.ts'
import { directHuman } from './payment-trust.ts'
import { parseSites } from './sites.ts'
import { PASS_BRAND } from './vault.ts'
import { getAsk } from './attention.ts'
import { bus } from '../bus.ts'
import { id, log, UserError } from '../util.ts'
import { say } from '../i18n/index.ts'
import { recordAuthenticatedAskDecision } from './ask-decisions.ts'

const inputSchema = z.array(z.object({
  id: z.string().min(1).max(100),
  nombre: z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]+$/).optional(),
  sitios: z.array(z.string().min(1).max(253)).min(1).max(20).optional(),
}).strict()).min(1).max(10)
const removeSchema = z.array(z.string().min(1).max(100)).min(1).max(10)

type Snapshot = { id: string; kind: string; label: string; username: string | null; domains: string[]; agents: string[]; expiresAt: string | null }
interface Proposal {
  version: 1
  askId: string
  installId: string
  agentId: string
  conversationId: string
  humanMessageId: string
  tainted: boolean
  revision: number
  review: VaultEditReview
  before: Snapshot[]
  /** The entries the card would delete, as shown (on a card that asks her to pick, every candidate). */
  removals?: Snapshot[]
  card: { question: string; why: string; options: string; expiresAt: string }
  decision?: { option: string; actor: string; at: string; reply: string; delivered?: boolean }
}
const snapshot = (i: ReturnType<App['vault']['get']>): Snapshot => ({ id: i.id, kind: i.kind, label: i.label, username: i.username, domains: i.domains, agents: [...i.agents].sort(), expiresAt: i.expiresAt })
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const proposal = (db: Db, askId: string): Proposal | null => {
  const row = db.get<{ payload: string }>('SELECT payload FROM vault_edit_proposals WHERE ask_id = ?', askId)
  return row ? JSON.parse(row.payload) : null
}
const save = (db: Db, p: Proposal) => db.run('UPDATE vault_edit_proposals SET payload = ? WHERE ask_id = ?', JSON.stringify(p), p.askId)
export const hasVaultEditProposal = (db: Db, askId: string) => !!db.get('SELECT ask_id FROM vault_edit_proposals WHERE ask_id = ?', askId)
export function vaultEditReview(db: Db, askId: string): VaultEditReview | undefined { return readVaultEditReview(proposal(db, askId)?.review) }
const fail = (key: 'proposalChat' | 'proposalInvalid' | 'proposalChanged' | 'proposalReview', status = 409): never => { throw new UserError(say(`vault.${key}`), status) }
/** The entry as it is now; one that is gone is a card that changed. */
const present = (app: App, itemId: string) => { try { return app.vault.get(itemId) } catch { return fail('proposalChanged') } }

/**
 * The entries usable by this agent that the card would show just like this one (same name, account, sites and origin),
 * oldest first, with it among them: only side by side, each with when it was saved, can she tell which is which.
 */
function lookAlikes(app: App, agentId: string, itemId: string): string[] {
  const item = app.vault.get(itemId)
  const shown = (i: typeof item) => JSON.stringify([i.kind, i.label.trim().toLowerCase(), i.username, [...i.domains].sort(), i.brand === PASS_BRAND])
  if (!item.agents.includes(agentId)) return [itemId]
  const others = app.vault.list().filter(i => i.id !== itemId && i.agents.includes(agentId) && shown(i) === shown(item)).slice(0, 9)
  return [item, ...others].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id)).map(i => i.id)
}

/**
 * Preparing is not consent. No secret is read, and only the authenticated answer route can apply this.
 * `remove`: ids of entries the card would delete, with the rest of the changes; with `pick`, the candidates of an order
 * that fits several (she picks one; none is chosen for her). One entry to delete that others look just like is such a
 * card too, with them (lookAlikes).
 */
export function proposeVaultEdit(ctx: ToolContext, raw: unknown, remove?: unknown, pick = false) {
  const { app } = ctx
  const c = app.conversations.get(ctx.conversationId)
  const human = app.conversations.messages(c.id, { includeHidden: true }).filter(directHuman).at(-1)
  if (ctx.depth !== 0 || ctx.background || ctx.pass || ctx.task || ctx.incognito || c.incognito || c.kind !== 'chat' || c.agentId !== ctx.agent.id || !human || ctx.signal.aborted || (ctx.humanMessageId && ctx.humanMessageId !== human.id)) fail('proposalChat', 422)
  const parsed = raw === undefined ? { success: true as const, data: [] } : inputSchema.safeParse(raw)
  const removing = remove === undefined ? { success: true as const, data: [] } : removeSchema.safeParse(remove)
  if (!parsed.success || !removing.success) fail('proposalInvalid', 422)
  const edits = parsed.data!, ids = [...edits.map(e => e.id), ...removing.data!]
  if (!ids.length || new Set(ids).size !== ids.length || (pick && (edits.length || removing.data!.length < 2))) fail('proposalInvalid', 422)
  const before: Snapshot[] = []
  const changes: VaultEditReview['changes'] = []
  for (const e of edits) {
    const item = app.vault.get(e.id)
    if (!item.agents.includes(ctx.agent.id)) fail('proposalChanged')
    if (e.nombre === undefined && e.sitios === undefined) fail('proposalInvalid', 422)
    if (e.sitios !== undefined && (item.kind !== 'login' || new Set(e.sitios).size !== e.sitios.length)) fail('proposalInvalid', 422)
    for (const s of e.sitios ?? []) {
      const p = parseSites(s)
      if (p.bad.length || p.sites.length !== 1 || p.sites[0] !== s) fail('proposalInvalid', 422)
    }
    if (e.sitios !== undefined && JSON.stringify(parseSites(e.sitios).sites) !== JSON.stringify(e.sitios)) fail('proposalInvalid', 422)
    if (!inputSchema.element.shape.nombre.unwrap().safeParse(e.nombre ?? item.label).success) fail('proposalInvalid', 422)
    const newName = e.nombre !== undefined && e.nombre !== item.label ? e.nombre : undefined
    const sites = e.sitios !== undefined && JSON.stringify(e.sitios) !== JSON.stringify(item.domains) ? e.sitios : undefined
    if (newName === undefined && sites === undefined) continue
    before.push(snapshot(item))
    changes.push({ itemId: item.id, name: item.label, username: item.username, currentSites: item.domains, ...(newName !== undefined ? { newName } : {}), ...(sites !== undefined ? { sites } : {}) })
  }
  let going = removing.data!
  if (!pick && !edits.length && going.length === 1) {
    const alike = lookAlikes(app, ctx.agent.id, going[0]!)
    if (alike.length > 1) {
      going = alike
      pick = true
    }
  }
  // What would be deleted is shown as it is: name, account, sites and when it was saved. Never a secret.
  const removals: Snapshot[] = []
  for (const itemId of going) {
    const item = app.vault.get(itemId)
    if (!item.agents.includes(ctx.agent.id)) fail('proposalChanged')
    removals.push(snapshot(item))
    changes.push({ itemId: item.id, name: item.label, username: item.username, currentSites: item.domains, remove: true, ...(item.brand === PASS_BRAND ? { pass: true as const } : {}), savedAt: item.createdAt })
  }
  if (!changes.length) return { content: JSON.stringify({ decision: 'unchanged', reply: say('vault.proposalUnchanged') }) }
  const revision = app.db.setting('vault.revision', 0)
  const key = hash([app.installId, c.id, ctx.agent.id, human!.id, revision, changes, pick])
  const previous = app.db.get<{ ask_id: string }>('SELECT ask_id FROM vault_edit_proposals WHERE intent_key = ?', key)?.ask_id
  if (previous && proposal(app.db, previous)) return { content: JSON.stringify({ askId: previous, decision: getAsk(app.db, previous).status, reply: say('vault.proposalAlready') }), endTurn: true }
  const askId = id('ask'), ts = new Date().toISOString(), expiresAt = new Date(Date.now() + 12 * 3600_000).toISOString()
  const onlyRemoves = !before.length
  const question = pick ? say('vault.pickQuestion') : onlyRemoves ? say('vault.removeQuestion', { n: removals.length }) : say('vault.proposalQuestion')
  const why = pick ? say('vault.pickWhy') : onlyRemoves ? say('vault.removeWhy') : removals.length ? say('vault.changeWhy') : say('vault.proposalWhy')
  // Picking is one button per entry and none recommended: which one is hers to say.
  const short = (name: string) => (name.length > 60 ? `${name.slice(0, 59)}…` : name)
  const options = JSON.stringify(pick
    ? [...changes.map((change, i) => ({ id: `vault-pick-${i}`, label: say('vault.pickRemove', { name: short(change.name) }), then: '', recommended: false })), { id: 'vault-decline', label: say('vault.pickNone'), then: '', recommended: false }]
    : [
      { id: 'vault-apply', label: say(onlyRemoves ? 'vault.removeApply' : 'vault.proposalApply'), then: '', recommended: true },
      { id: 'vault-decline', label: say('vault.proposalDecline'), then: '', recommended: false },
    ])
  const p: Proposal = { version: 1, askId, installId: app.installId, agentId: ctx.agent.id, conversationId: c.id, humanMessageId: human!.id, tainted: !!ctx.tainted || c.tainted, revision, review: { token: randomUUID(), changes, ...(pick ? { pick: true as const } : {}) }, before, ...(removals.length ? { removals } : {}), card: { question, why, options, expiresAt } }
  if (!readVaultEditReview(p.review)) fail('proposalInvalid', 422)
  // This card bypasses generic question clipping and fuzzy subject matching. Its full review is separate data,
  // inserted before publication. The model cannot supply card text, option IDs or an authority receipt.
  app.db.tx(() => {
    app.db.insert('asks', { id: askId, agent_id: ctx.agent.id, conversation_id: c.id, origin_conversation_id: c.id, thread: `vault-edit:${askId}`, question, why, options, nivel: 'ahora', reason: null, status: 'open', notification_id: null, routine: null, tainted: ctx.tainted ? 1 : 0, origin: 'chat', why_now: 'lo_pidio', night: null, seen_at: null, expires_at: expiresAt, created_at: ts, updated_at: ts })
    app.db.insert('vault_edit_proposals', { ask_id: askId, conversation_id: c.id, agent_id: ctx.agent.id, human_message_id: human!.id, intent_key: key, payload: JSON.stringify(p) })
  })
  bus.publish({ type: 'ask.created', ask: getAsk(app.db, askId) })
  return { content: JSON.stringify({ askId, decision: 'proposed', reply: say(pick ? 'vault.pickReady' : removals.length ? 'vault.removeReady' : 'vault.proposalReady') }), endTurn: true }
}

/** Explicit POST authentication + exact displayed contract, never an `asks.status` or model-written `then`. */
export function answerVaultEdit(app: App, askId: string, body: unknown, who: Principal | undefined, at: Date) {
  const input = body as Record<string, unknown> | null
  const p = proposal(app.db, askId)
  if (!p || p.version !== 1 || p.askId !== askId || !readVaultEditReview(p.review)) fail('proposalChanged')
  if (!who || (who.kind !== 'desktop' && who.kind !== 'device')) fail('proposalReview', 403)
  // Only a button of this very card: «Aplicar» or «Dejar como está», or on a card that asks her to pick, one entry or none.
  const offered = JSON.parse(p!.card.options) as { id: string; label: string }[]
  if (!input || Object.keys(input).some(k => k !== 'option' && k !== 'vaultEditToken') || input.vaultEditToken !== p!.review.token || typeof input.option !== 'string' || !offered.some(o => o.id === input.option)) fail('proposalReview', 422)
  // The option is read as the route read it (a string): the proof the route asks for (vaultApplies) and the effect here see one value.
  const option = input!.option as string, ts = at.toISOString()
  const picked = /^vault-pick-(\d{1,2})$/.exec(option)
  let removed: Snapshot[] = []
  app.db.tx(() => {
    const fresh = proposal(app.db, askId)!
    const row = app.db.get<any>('SELECT * FROM asks WHERE id = ?', askId)
    if (!row || fresh.decision || row.status !== 'open' || row.expires_at <= ts || fresh.installId !== app.installId || row.agent_id !== fresh.agentId || row.conversation_id !== fresh.conversationId || row.origin_conversation_id !== fresh.conversationId || row.routine || row.question !== fresh.card.question || row.why !== fresh.card.why || row.options !== fresh.card.options || row.expires_at !== fresh.card.expiresAt || hash(fresh.review) !== hash(p!.review)) fail('proposalChanged')
    const c = app.conversations.get(fresh.conversationId)
    const latest = app.conversations.messages(c.id, { includeHidden: true }).filter(directHuman).at(-1)
    if (c.incognito || c.kind !== 'chat' || c.agentId !== fresh.agentId || latest?.id !== fresh.humanMessageId) fail('proposalChanged')
    let edited = false
    if (vaultApplies(option)) {
      if (app.db.setting('vault.revision', 0) !== fresh.revision) fail('proposalChanged')
      for (const old of fresh.before) {
        const current = present(app, old.id)
        if (!current.agents.includes(fresh.agentId) || hash(snapshot(current)) !== hash(old)) fail('proposalChanged')
      }
      // What goes is what the card showed: every entry it would delete, or the one she picked.
      const going = picked ? [fresh.review.changes[Number(picked[1])]] : fresh.review.changes.filter(change => change.remove)
      removed = going.map(change => fresh.removals?.find(s => s.id === change?.itemId && change?.remove) ?? fail('proposalChanged'))
      for (const old of removed) {
        const current = present(app, old.id)
        if (!current.agents.includes(fresh.agentId) || hash(snapshot(current)) !== hash(old)) fail('proposalChanged')
      }
      for (const change of picked ? [] : fresh.review.changes.filter(change => !change.remove)) {
        const applied = app.vault.setMetadata(change.itemId, { label: change.newName, sites: change.sites })
        if (applied.label !== (change.newName ?? change.name) || JSON.stringify(applied.domains) !== JSON.stringify(change.sites ?? change.currentSites)) fail('proposalChanged')
        edited = true
      }
    }
    const names = removed.map(s => `«${s.label}»`).join(', ')
    const reply = !vaultApplies(option) ? say('vault.proposalDeclined')
      : [edited ? say('vault.proposalApplied') : '', removed.length ? say('vault.removeApplied', { n: removed.length, names }) : '', removed.some(s => fresh.review.changes.find(c => c.itemId === s.id)?.pass) ? say('vault.removePassKept') : ''].filter(Boolean).join(' ')
    fresh.decision = { option, actor: who!.kind === 'desktop' ? 'desktop' : `device:${who!.deviceId}`, at: ts, reply }
    const answer = { option, label: offered.find(o => o.id === option)!.label, text: null, at: ts }
    app.db.run("UPDATE asks SET status = 'answered', answer = ?, outcome = ?, seen_at = COALESCE(seen_at, ?), updated_at = ? WHERE id = ? AND status = 'open'", JSON.stringify(answer), JSON.stringify({ status: 'done', text: reply, at: ts }), ts, ts, askId)
    // Decided before the rows go: the cleanup of cards whose entry is gone (db.ts) keeps this one and its receipt.
    save(app.db, fresh)
    if (removed.length) app.vault.forget(removed.map(s => s.id))
    recordAuthenticatedAskDecision(app.db, askId, who!)
  })
  if (removed.length) {
    app.vault.afterDelete?.()
    void app.vault.purge().catch(() => undefined)
  }
  bus.publish({ type: 'ask.updated', ask: getAsk(app.db, askId) })
  deliver(app, askId)
  return getAsk(app.db, askId)
}

function deliver(app: App, askId: string) {
  const p = proposal(app.db, askId)
  if (!p?.decision || p.decision.delivered) return
  try {
    // Only the original authenticated instruction is carried, not the option or a fabricated human message.
    const queued = app.runtime.resume(p.conversationId, `${p.decision.reply}\n${say('vault.proposalContinue')}`, 'vault-edit-receipt', p.tainted, false, p.humanMessageId, `vault-edit:${askId}`)
    if (queued !== false) save(app.db, { ...p, decision: { ...p.decision, delivered: true } })
    else log.warn('Vault edit continuation was not queued; will retry after restart')
  } catch { log.warn('Vault edit continuation will retry after restart') }
}

/** Durable completion survives a restart between the atomic edit and queue delivery; so does a deleted entry's secret. */
export function recoverVaultEditContinuations(app: App) {
  void app.vault.purge?.().catch(() => undefined)
  for (const row of app.db.all<{ ask_id: string }>('SELECT ask_id FROM vault_edit_proposals')) deliver(app, row.ask_id)
}
