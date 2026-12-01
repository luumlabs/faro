import { randomUUID } from 'node:crypto'
import type { App } from '../app.ts'
import { bus } from '../bus.ts'
import { PROVIDERS } from '../providers/catalog.ts'
import type { Provider } from '../providers/types.ts'
import { say } from '../i18n/index.ts'
import { id, log, now, UserError } from '../util.ts'
import { maskSecret } from '../tools/secret-args.ts'
import { KEY_SHAPE, maskProviderKeys, providerKeyIn, textBesideKeys, type ProviderKeyProblem, type ProviderKeyRequest } from '../../../shared/provider-key.ts'
import { detectSecret } from '../memory/memory.ts'
import { isOneTimeCodeText, isVaultSecretText } from '../../../shared/vault-chat.ts'

/*
 * A model provider connected by talking (tools/provider-connect.ts): the two ways its key reaches Faro, neither of
 * them through the chat's text.
 *
 *  - She has the key: a private form in the conversation (ui/src/chat/Private.tsx). The key goes from the form's own
 *    field to its route, and from there to the provider's check and the Keychain; no request, event, message or log
 *    line carries it. From a phone the save carries her proof, as POST /api/providers/:id/connect does.
 *  - Faro fetched the key because she asked (it created it in the provider's console, in its own browser): the key is
 *    checked and then waits here, in memory only, for her button on a card written by code (the same request, with
 *    an `offer` and no field). No message of hers and no call of the model takes it: only that button, through the
 *    same route and the same proof as the form. Nothing is saved before it, and a restart forgets the key.
 *
 * A key she writes in the chat itself is neither: her words are kept with its mask, and the form opens for it
 * (keyWrittenInChat).
 *
 * Only the catalog's providers that take a key, and always at their own address: where a provider's requests go is
 * chosen at the Mac (api/http.ts), never from a conversation.
 */

/** The providers a conversation can connect: the ones that take a key. A sign-in or a server on this Mac is set up in Ajustes. */
export const keyProviders = (): Provider[] => PROVIDERS.filter((p) => p.auth === 'api-key')
export const keyProvider = (providerId: unknown): Provider | undefined => keyProviders().find((p) => p.id === providerId)

/** A key at all: one run of visible characters, long enough to be one. */
const ANY_KEY = /^[\x21-\x7e]{20,400}$/

/** Whether a key the agent brought reads as one of this provider's. What she pastes herself only has to be a key. */
export function keyFits(providerId: string, key: string): boolean {
  return ANY_KEY.test(key) && (KEY_SHAPE[providerId]?.test(key) ?? true)
}

/** What connecting a provider moves by itself: what was left on automatic and would run on it from then on. */
export function connectChanges(app: App, providerId: string): ('stt' | 'tts' | 'image')[] {
  const before = app.media.engines()
  const after = app.media.engines(providerId)
  return (['stt', 'tts', 'image'] as const).filter((k) => after[k] === providerId && before[k] !== providerId)
}

const CHANGE_WORDS = { stt: 'el dictado', tts: 'la voz', image: 'las imágenes' } as const

/** The same, as the agent reads it once the provider is connected. */
function changesNote(label: string, changes: ('stt' | 'tts' | 'image')[]): string {
  const moved = changes.length ? `Desde ahora ${changes.map((c) => CHANGE_WORDS[c]).join(' y ')} ${changes.length > 1 || changes[0] === 'image' ? 'van' : 'va'} por ${label} (estaba en automático). ` : ''
  return `${moved}El modelo con el que piensas no cambia solo: es el ajuste «model» de faro_configure.`
}

/** Checks a key with its provider and keeps it, at the provider's own address; a fixed word when it is not kept. */
async function connect(app: App, p: Provider, key: string): Promise<{ ok: true; note: string } | { ok: false; problem: ProviderKeyProblem }> {
  const verdict = await app.providers.probe(p.id, key, p.defaultBaseUrl)
  if (verdict !== 'ok') return { ok: false, problem: verdict === 'rejected' ? 'rejected' : 'failed' }
  const changes = connectChanges(app, p.id)
  // What was checked is what is kept: the provider's own address, never one left in its row.
  await app.providers.configure(p.id, { apiKey: key, baseUrl: null, enabled: true })
  return { ok: true, note: changesNote(p.label, changes) }
}

// ── The key Faro fetched, waiting for her button ─────────────────────────────────────────────────────────────

/** The key that waits, by the request whose card shows it. In memory only: before her button it is nowhere on disk. One at a time. */
const held = new WeakMap<App, { requestId: string; key: string }>()

const OFFER_KEEP_MS = 60 * 60_000

/**
 * The question as the conversation keeps it, in Faro's fixed words and her language: which provider, the key's last
 * four characters, where Faro's browser says it read it, and what her yes really changes: a key that takes the place
 * of one already connected moves everything that goes through that provider to its account.
 */
function question(app: App, p: Provider, offer: NonNullable<ProviderKeyRequest['offer']>): string {
  const words = { label: p.label, fin: offer.fin, site: offer.from ?? '' }
  const moves = connectChanges(app, p.id).map((c) => say(`selfTools.cambia_${c}`, words))
  return [
    say(offer.replaces ? 'selfTools.preguntaCambiar' : 'selfTools.preguntaConectar', words),
    say(offer.from ? 'selfTools.llaveLeidaEn' : 'selfTools.llaveSinOrigen', words),
    ...(offer.replaces ? [say('selfTools.llaveSustituye', words)] : []),
    ...(moves.length || offer.replaces ? moves : [say('selfTools.nadaCambia')]),
    say('selfTools.decideConElBoton', words),
  ].join(' ')
}

/**
 * A key the agent brought, in the shape of that provider's (keyFits): a fixed word when the provider does not take
 * it; else it is held, its card is put before her, and the question to end the turn on comes back. `from`: the site
 * of the page Faro's browser shows it on.
 */
export async function offerProviderKey(app: App, p: Provider, key: string, o: { conversationId: string; humanMessageId?: string; from?: string }): Promise<{ ok: false; problem: ProviderKeyProblem } | { ok: true; question: string }> {
  const verdict = await app.providers.probe(p.id, key, p.defaultBaseUrl)
  if (verdict !== 'ok') return { ok: false, problem: verdict === 'rejected' ? 'rejected' : 'failed' }
  const offer = { fin: key.slice(-4), ...(o.from ? { from: o.from } : {}), replaces: app.providers.status(p).configured }
  open(app, { conversationId: o.conversationId, humanMessageId: o.humanMessageId, provider: p, offer }, key)
  return { ok: true, question: question(app, p, offer) }
}

// ── The private form ─────────────────────────────────────────────────────────────────────────────────────────

/** The form's request and what only the server knows of it. The key is never here. */
interface FormPayload {
  request: ProviderKeyRequest
  /** Her message behind the turn that opened it: the conversation goes on from it once she saves. */
  humanMessageId?: string
}

const FORM = 'provider.key.request'
const FORM_KEEP_MS = 12 * 3600_000

const formPayload = (app: App) => app.db.setting<FormPayload | null>(FORM, null)
/** A request as it stands now: past its time it is expired, and so is an offer whose key is no longer held (a restart). */
function formView(app: App, p: FormPayload): ProviderKeyRequest {
  const over = Date.parse(p.request.expiresAt) <= Date.now() || (!!p.request.offer && held.get(app)?.requestId !== p.request.id)
  return p.request.status === 'pending' && over ? { ...p.request, status: 'expired' } : p.request
}

function writeForm(app: App, p: FormPayload) {
  app.db.setSetting(FORM, p)
  // A request that is no longer pending holds no key.
  if (p.request.status !== 'pending' && held.get(app)?.requestId === p.request.id) held.delete(app)
  bus.publish({ type: 'provider.key.updated', request: formView(app, p) })
}

/** The form, or the offer, waiting in a conversation, if there is one. */
export function providerKeyRequest(app: App, conversationId: string): ProviderKeyRequest | null {
  const p = formPayload(app)
  return p && p.request.conversationId === conversationId && formView(app, p).status === 'pending' ? p.request : null
}

/**
 * Opens a request in a conversation: the private form, or, with an `offer` and the key Faro holds for it, that key's
 * card. One at a time: the one that waited leaves, and a key it held with it. A held key does not outlive its card's hour.
 */
function open(app: App, input: { conversationId: string; humanMessageId?: string; provider: Provider; offer?: ProviderKeyRequest['offer'] }, key?: string): ProviderKeyRequest {
  const prior = formPayload(app)
  const ts = now()
  if (prior && formView(app, prior).status === 'pending') writeForm(app, { ...prior, request: { ...prior.request, status: 'cancelled', updatedAt: ts } })
  held.delete(app)
  const request: ProviderKeyRequest = { id: id('kyr'), conversationId: input.conversationId, status: 'pending', provider: input.provider.id, label: input.provider.label, token: randomUUID(), createdAt: ts, updatedAt: ts, expiresAt: new Date(Date.now() + (input.offer ? OFFER_KEEP_MS : FORM_KEEP_MS)).toISOString(), ...(input.offer ? { offer: input.offer } : {}) }
  if (key) {
    held.set(app, { requestId: request.id, key })
    setTimeout(() => held.get(app)?.requestId === request.id && held.delete(app), OFFER_KEEP_MS).unref()
  }
  writeForm(app, { request, humanMessageId: input.humanMessageId })
  return request
}

/** Opens the private form in a conversation (the tool calls it: nothing secret comes in). */
export function openProviderKey(app: App, input: { conversationId: string; humanMessageId?: string; provider: Provider }): ProviderKeyRequest {
  return open(app, input)
}

function usableForm(app: App, requestId: string, token: unknown): FormPayload {
  const p = formPayload(app)
  if (!p || p.request.id !== requestId) throw new UserError(say('selfTools.formularioYaNo'), 404)
  if (p.request.token !== token || formView(app, p).status !== 'pending') throw new UserError(say('selfTools.formularioYaNo'), 409)
  return p
}

/** What the conversation hears of how a form or an offer ended, in a turn of its own, as the continuation of what she asked. */
function tell(app: App, p: FormPayload, text: string, requestId: string) {
  try {
    app.runtime.resume(p.request.conversationId, `[${text}]`, 'provider-key', false, false, p.humanMessageId, `provider-key:${requestId}`)
  } catch (e: any) {
    // The conversation is gone: what was connected stays connected, and faro_status says so the next time.
    log.warn('providers: the conversation could not be told how the form ended:', e?.message ?? e)
  }
}

const saves = new WeakMap<App, Map<string, Promise<{ saved: true; request: ProviderKeyRequest } | { saved: false; problem: ProviderKeyProblem }>>>()

/**
 * Her answer to the form: the key goes from this body to the provider's check and the Keychain, and nowhere else.
 * Her button on an offer: the key Faro held for it, and no other (a body that brings one is refused); spent either
 * way. The answer is «saved» or one fixed word for why not; the conversation hears how it ended, in a turn of its own,
 * as the continuation of what she asked.
 */
export async function saveProviderKey(app: App, requestId: string, body: unknown) {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const p = usableForm(app, requestId, b.token)
  const flights = saves.get(app) ?? new Map()
  saves.set(app, flights)
  // A second tap while the first is being checked gets the first one's answer: one save, one turn.
  const running = flights.get(requestId)
  if (running) return running
  const work = (async () => {
    const offered = p.request.offer ? held.get(app)?.key : undefined
    const key = p.request.offer ? (b.apiKey === undefined ? (offered ?? '') : '') : typeof b.apiKey === 'string' ? b.apiKey.trim() : ''
    const provider = keyProvider(p.request.provider)
    if (!provider || !ANY_KEY.test(key)) throw new UserError(say('selfTools.faltaLaLlave'), 422)
    const outcome = await connect(app, provider, key)
    if (!outcome.ok) {
      if (!p.request.offer) return { saved: false as const, problem: outcome.problem }
      // The key that waited is let go: there is nothing left for her to press, and the agent says why.
      writeForm(app, { ...p, request: { ...p.request, status: 'cancelled', updatedAt: now() } })
      tell(app, p, `Tu persona pulsó «Conectar ${provider.label}», pero ${outcome.problem === 'rejected' ? `${provider.label} rechazó la llave` : `no se pudo comprobar la llave con ${provider.label}`}: no se guardó nada y la llave ya no está. Díselo en una frase.`, requestId)
      return { saved: false as const, problem: outcome.problem }
    }
    const request: ProviderKeyRequest = { ...p.request, status: 'saved', updatedAt: now() }
    writeForm(app, { request })
    log.info(`providers: ${provider.id} connected from the conversation, ${p.request.offer ? 'with her button on the key Faro fetched' : 'from its form'}`)
    if (p.request.offer) {
      try {
        app.activity.add(app.conversations.get(p.request.conversationId).agentId, 'settings', say('selfTools.conectoLabel', { label: provider.label }), { conversationId: p.request.conversationId })
      } catch {}
    }
    const how = p.request.offer ? `pulsó «Conectar ${provider.label}»: quedó conectado con la llave que conseguiste` : `pegó la llave de ${provider.label} en el formulario privado: se comprobó con ${provider.label} y quedó conectado (tú no la ves)`
    tell(app, p, `Tu persona ${how}. ${outcome.note} Díselo en una frase.`, requestId)
    return { saved: true as const, request }
  })().finally(() => flights.delete(requestId))
  flights.set(requestId, work)
  return work
}

/** «Ahora no», or «No» to a key Faro fetched: the form leaves, the key that waited is let go; nothing was kept. */
export function cancelProviderKey(app: App, requestId: string, body: unknown): ProviderKeyRequest {
  const p = usableForm(app, requestId, (body as { token?: unknown } | null)?.token)
  const next: FormPayload = { ...p, request: { ...p.request, status: 'cancelled', updatedAt: now() } }
  writeForm(app, next)
  // The agent reads it the next time it works here; her «No» needs no answer.
  if (p.request.offer) app.conversations.add(p.request.conversationId, { role: 'user', source: 'note', hidden: true, content: `[Tu persona pulsó «No»: ${p.request.label} no se conectó con la llave que conseguiste, que ya no está. No se la ofrezcas otra vez si no te lo pide.]` })
  return next.request
}

/**
 * A provider's key she wrote in the chat itself (shared/provider-key.ts providerKeyIn) never becomes a message: her
 * words are kept with its mask, that provider's private form opens for her to paste it where it goes, and a line of
 * Faro's own says so. Nothing is tried or saved with what she wrote.
 *
 * With another secret beside the key (a password in the same message: what is left with the key out of it still
 * says one), her words are not kept either, masked or not: the form opens all the same, and they come back as `rest`,
 * the key's mask in its place, for the Cofre's own way in (api/http.ts), which keeps a receipt and never the text.
 */
/** True when a message with a provider's key also carries a password to save (not a one-time code): it needs her proof. */
export function keyHasCredentialBeside(text: string): boolean {
  if (!providerKeyIn(text)) return false
  const left = textBesideKeys(text)
  return Boolean(detectSecret(left) || isVaultSecretText(left)) && !isOneTimeCodeText(maskProviderKeys(text, maskSecret))
}

export function keyWrittenInChat(app: App, conversationId: string, text: string, source: 'mac' | 'iphone'): { messageId: string; queued: false } | { rest: string } | undefined {
  const provider = keyProvider(providerKeyIn(text)?.provider)
  if (!provider) return undefined
  const kept = maskProviderKeys(text, maskSecret)
  // What is left with the key and the words that name it («mi api key de groq es», «token:») out of it: the Cofre's own
  // rule (the one the route below uses) hears it, not only memory's, which misses «la contraseña de netflix.com es…».
  const left = textBesideKeys(text)
  const message = detectSecret(left) || isVaultSecretText(left) ? undefined : app.conversations.add(conversationId, { role: 'user', source, content: kept })
  openProviderKey(app, { conversationId, humanMessageId: message?.id, provider })
  app.conversations.add(conversationId, { role: 'assistant', source: 'note', content: say('selfTools.llaveFueraDelChat', { label: provider.label }) })
  return message ? { messageId: message.id, queued: false } : { rest: kept }
}
