import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { App } from '../app.ts'
import type { Principal } from '../api/auth.ts'
import { ToolError, type ToolContext } from '../tools/types.ts'
import type { VaultCreateRequest, VaultSiteNotes } from '../../../shared/vault-create.ts'
import { directHuman, currentHumanInstruction } from './payment-trust.ts'
import { parseSites, writtenHosts } from './sites.ts'
import { knownSite, nameFitsEnding } from '../tools/provenance.ts'
import { detectSecret } from '../memory/memory.ts'
import { bus } from '../bus.ts'
import { id, now, UserError } from '../util.ts'
import { say } from '../i18n/index.ts'

const text = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\u0000-\u001f\u007f]+$/)
const draftSchema = z.object({ label: text(120).optional(), domain: text(4000).optional(), username: text(1000).optional(), authMethod: z.enum(['password', 'email_code']).default('password') }).strict()
const saveSchema = z.object({ token: z.string(), fields: draftSchema.extend({ domain: text(4000), username: text(1000), authMethod: z.enum(['password', 'email_code']), password: z.string().max(10000).optional() }) }).strict()
type Payload = { request: VaultCreateRequest; installId: string; humanMessageId: string; humanHash: string; reservedItemId: string; tainted: boolean; delivered?: boolean; actor?: string }
type Row = { id: string; payload: string }
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const fail = (key: 'accountInvalid' | 'accountChanged' | 'accountPrivateForm', code = 409): never => { throw new UserError(say(`vault.${key}`), code) }
function principal(app: App, who: Principal | undefined): Principal {
  if (!who || !['desktop', 'device'].includes(who.kind)) fail('accountPrivateForm', 403)
  if (who!.kind === 'device' && !app.db.get('SELECT 1 FROM devices WHERE id = ? AND revoked = 0', who!.deviceId)) fail('accountPrivateForm', 403)
  return who!
}
function read(app: App, requestId: string): Payload {
  const row = app.db.get<Row>('SELECT id, payload FROM vault_create_requests WHERE id = ?', requestId)
  if (!row) throw new UserError(say('vault.accountChanged'), 404)
  return JSON.parse(row.payload)
}
function write(app: App, p: Payload) { app.db.run('UPDATE vault_create_requests SET payload = ? WHERE id = ?', JSON.stringify(p), p.request.id) }
function current(app: App, p: Payload): boolean {
  try {
    const c = app.conversations.get(p.request.conversationId), a = app.agents.get(p.request.agentId)
    const human = app.conversations.messages(c.id, { includeHidden: true }).filter(directHuman).at(-1)
    return p.installId === app.installId && c.kind === 'chat' && !c.incognito && c.agentId === a.id && human?.id === p.humanMessageId && digest(human.content) === p.humanHash
  } catch { return false }
}
function view(app: App, p: Payload): VaultCreateRequest {
  const r = p.request
  return r.status === 'pending' && (Date.parse(r.expiresAt) <= Date.now() || !current(app, p)) ? { ...r, status: 'expired' } : r
}
function publish(app: App, p: Payload) { bus.publish({ type: 'vault.create.updated', request: view(app, p) }) }
export function listVaultCreates(app: App, conversationId?: string): VaultCreateRequest[] {
  if (conversationId) app.conversations.get(conversationId)
  return app.db.all<Row>(`SELECT id, payload FROM vault_create_requests ${conversationId ? 'WHERE conversation_id = ?' : ''} ORDER BY rowid DESC LIMIT 100`, ...(conversationId ? [conversationId] : [])).map(row => view(app, JSON.parse(row.payload)))
}
function usable(app: App, requestId: string, token: string): Payload {
  const p = read(app, requestId)
  if (p.request.token !== token || view(app, p).status !== 'pending') fail('accountChanged')
  return p
}

/**
 * Whether her own words name this site: a web address as a complete host (never a piece of a longer host or of an
 * email address; the full stop that ends a sentence is not part of it), or an app's name as whole words.
 */
export function wroteSite(texts: string[], site: string): boolean {
  if (writtenHosts(texts.map(t => t.replace(/\.+(?![\p{L}\p{N}])/gu, ' '))).has(site)) return true
  const name = site.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const whole = new RegExp(`(?<![\\p{L}\\p{N}_.@-])${name}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, 'u')
  return texts.some(t => whole.test(t.toLowerCase().replace(/\s+/g, ' ')))
}

/**
 * The sites of the form that she did not write in this chat: Faro proposed them («mi cuenta de Netflix» → netflix.com,
 * or one read on a page or in an email). The form opens with them all the same, filled in and hers to change, and says
 * so; for a web address new to her (never named, opened or saved with Faro) or named like one she knows under another
 * ending (paypal.support for «PayPal»), prominently, as the browser does before a page asks for a password there
 * (tools/provenance.ts knownSite). Nothing is saved or usable until she saves: her save is her yes on that very site.
 * Once the conversation has read something from outside, the house she named does not vouch for a site (the email's
 * fixtureflix.co for «Fixtureflix»); nor, ever, a page where she only took the control after it was shown as new.
 */
function siteNotes(ctx: ToolContext, hers: string[], sites: string[]): VaultSiteNotes | undefined {
  const proposed = sites.filter(site => !wroteSite(hers, site))
  if (!proposed.length) return
  const web = proposed.filter(site => site.includes('.') && !/\s/.test(site))
  const known = (site: string, byName: boolean) => knownSite(ctx, site, undefined, byName, false)
  const lookalike = web.filter(site => known(site, true) && !nameFitsEnding(site) && !known(site, false))
  const unfamiliar = web.filter(site => !lookalike.includes(site) && !known(site, !ctx.tainted && nameFitsEnding(site)))
  return { proposed, unfamiliar, lookalike }
}

/**
 * A model prepares only metadata. The private app form supplies and authorizes the actual account. What it refuses
 * is read by the model, so it is said in Spanish whatever her language (i18n/index.ts), with what to do next.
 */
export function prepareVaultAccount(ctx: ToolContext, raw: unknown) {
  const { app } = ctx, human = currentHumanInstruction(ctx)
  app.agents.get(ctx.agent.id)
  const parsed = draftSchema.safeParse(raw)
  if (!parsed.success) throw new ToolError('No preparé la cuenta: los argumentos no valen. Solo admite label, domain, username y authMethod (password o email_code), cada uno un texto de una línea y no vacío; omite el que no tengas. Corrige eso y vuelve a llamarla.')
  const fields = parsed.data!
  if (Object.values(fields).some(v => detectSecret(v))) throw new ToolError('No preparé la cuenta: un argumento parece una contraseña, un código o una tarjeta, y esos no van aquí. Vuelve a llamarla sin ese dato: tu persona lo escribirá en el formulario privado.')
  let notes: VaultSiteNotes | undefined
  if (fields.domain) {
    const sites = parseSites(fields.domain)
    if (sites.bad.length || !sites.sites.length || sites.sites.length > 20) throw new ToolError(`No preparé la cuenta: ${sites.bad.length ? `no entiendo como sitio ${sites.bad.map(b => `«${b}»`).join(', ')}` : 'domain no nombra ningún sitio'}. Escribe cada sitio como su dirección (ejemplo.com) o como el nombre de la app, separados por comas (20 como mucho), o prepárala sin domain para que tu persona lo escriba en el formulario privado.`)
    // The login she saves is usable there by this agent: what she did not write herself is said on the form.
    const hers = app.conversations.messages(ctx.conversationId, { includeHidden: true }).filter(m => directHuman(m) && m.seq <= human.seq).map(m => m.content)
    notes = siteNotes(ctx, hers, sites.sites)
    fields.domain = sites.sites.join(', ')
  }
  // The model cannot invent an identity. A prefill must be written by the person or already usable by this agent.
  if (fields.username && !app.conversations.messages(ctx.conversationId, { includeHidden: true }).filter(directHuman).some(m => m.seq <= human.seq && m.content.includes(fields.username!))
    && !app.vault.usableBy(ctx.agent.id).some(i => i.username === fields.username)) delete fields.username
  const key = digest([app.installId, ctx.agent.id, ctx.conversationId, human.id, fields])
  const prior = app.db.get<Row>('SELECT id, payload FROM vault_create_requests WHERE intent_key = ?', key)
  if (prior) return { content: JSON.stringify({ requestId: prior.id, status: view(app, JSON.parse(prior.payload)).status, reply: say('vault.accountAlreadyPrepared') }), endTurn: true }
  const count = app.db.get<{ n: number }>('SELECT count(*) n FROM vault_create_requests WHERE conversation_id = ? AND human_message_id = ?', ctx.conversationId, human.id)?.n ?? 0
  if (count >= 3) throw new ToolError('No preparé otra cuenta: ya hay tres formularios en el chat para este mismo mensaje de tu persona. Usa uno de esos; no prepares más hasta que te escriba de nuevo.')
  const requestId = id('vcr'), ts = now()
  const request: VaultCreateRequest = { id: requestId, conversationId: ctx.conversationId, agentId: ctx.agent.id, agentName: ctx.agent.name, status: 'pending', fields, token: randomUUID(), createdAt: ts, updatedAt: ts, expiresAt: new Date(Date.now() + 12 * 3600_000).toISOString(), itemId: null, ...(notes ? { siteNotes: notes } : {}) }
  const p: Payload = { request, installId: app.installId, humanMessageId: human.id, humanHash: digest(human.content), reservedItemId: id('vlt'), tainted: !!ctx.tainted }
  app.db.insert('vault_create_requests', { id: requestId, conversation_id: ctx.conversationId, agent_id: ctx.agent.id, human_message_id: human.id, intent_key: key, payload: JSON.stringify(p) })
  publish(app, p)
  return { content: JSON.stringify({ requestId, status: 'pending', reply: say('vault.accountPrepared') }), endTurn: true }
}

const flights = new WeakMap<App, Map<string, { hash: string; promise: Promise<ReturnType<typeof saved>> }>>()
function saved(app: App, p: Payload, alreadySaved = false) { return { vaultSaved: true as const, itemId: p.request.itemId!, request: view(app, p), alreadySaved, ...(alreadySaved ? { notice: say('vault.accountSavedPreviously') } : {}) } }

/** Called only by an authenticated private HTTP form. Password bytes never enter persisted request data. */
export async function saveVaultCreate(app: App, requestId: string, body: unknown, who?: Principal) {
  const actor = principal(app, who), parsed = saveSchema.safeParse(body)
  if (!parsed.success) fail('accountInvalid', 422)
  const input = parsed.data!, original = read(app, requestId)
  if (original.request.token !== input.token) fail('accountChanged')
  if (original.request.status === 'saved') {
    const { password: _password, ...metadata } = input.fields
    if (digest(metadata) !== digest(original.request.fields)) fail('accountChanged')
    deliver(app, original)
    return saved(app, original, true)
  }
  const active = flights.get(app) ?? new Map(); flights.set(app, active)
  const hash = digest(input), previous = active.get(requestId)
  if (previous) { if (previous.hash !== hash) fail('accountChanged'); return previous.promise }
  const operation = (async () => {
    const p = usable(app, requestId, input.token), f = input.fields
    if (f.password && [f.domain, f.username, f.label ?? ''].some(s => s.includes(f.password!))) fail('accountInvalid', 422)
    const item = await app.vault.addLogin({ ...f, agents: [p.request.agentId] }, {
      itemId: p.reservedItemId,
      beforeCommit() { principal(app, actor); usable(app, requestId, input.token) },
      onCommitted(itemId) {
        const fresh = usable(app, requestId, input.token)
        const { password: _password, ...metadata } = f
        fresh.request = { ...fresh.request, fields: metadata, itemId, status: 'saved', updatedAt: now() }
        fresh.actor = actor.kind === 'desktop' ? 'desktop' : `device:${actor.deviceId}`
        write(app, fresh)
      },
    })
    const result = read(app, requestId)
    if (result.request.itemId !== item.id || result.request.status !== 'saved') fail('accountChanged')
    publish(app, result)
    deliver(app, result)
    return saved(app, result)
  })()
  active.set(requestId, { hash, promise: operation })
  try { return await operation } finally { active.delete(requestId) }
}

export function cancelVaultCreate(app: App, requestId: string, body: unknown, who?: Principal) {
  principal(app, who)
  const input = z.object({ token: z.string() }).strict().safeParse(body)
  if (!input.success) fail('accountInvalid', 422)
  const p = read(app, requestId)
  if (p.request.token !== input.data!.token || p.request.status === 'saved') fail('accountChanged')
  if (p.request.status !== 'cancelled') { p.request = { ...p.request, status: 'cancelled', updatedAt: now() }; write(app, p); publish(app, p) }
  return view(app, p)
}

function deliver(app: App, p: Payload) {
  if (p.request.status !== 'saved' || p.delivered) return
  // A newer human message supersedes automatic continuation. The saved account stays as a truthful receipt.
  if (!current(app, p) || !p.request.itemId || !app.vault.canUse(p.request.itemId, p.request.agentId)) { write(app, { ...p, delivered: true }); return }
  try {
    const receipt = say('vault.accountSavedContinue', { item: p.request.itemId! })
    if (app.runtime.resume(p.request.conversationId, receipt, 'vault-create-receipt', p.tainted, false, p.humanMessageId, `vault-create:${p.request.id}`)) write(app, { ...p, delivered: true })
  } catch { /* Durable receipt retries on the next start; no password is retained here. */ }
}
export function recoverVaultCreateContinuations(app: App) {
  for (const row of app.db.all<Row>('SELECT id, payload FROM vault_create_requests')) deliver(app, JSON.parse(row.payload))
}
