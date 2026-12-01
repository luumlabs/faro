import { say } from '../i18n/index.ts'
import { sha256 } from '../util.ts'
import { ToolError, type ToolContext, type ToolResult } from '../tools/types.ts'
import type { Action } from '../gate/policy.ts'
import { humanRequestsControl } from '../tools/handoff-intent.ts'
import { knownChallengeMark, verificationProviderHost, verificationProviderHosts } from '../../../shared/verification-providers.ts'
import type { ToolNext, ToolOutcome } from '../../../shared/tool-outcome.ts'

type Page = { url: string; documentId: string }
/** A page as the desktop read it. `challenge`: its own site said the document is a challenge (it was not read). */
type Reading = { url: string; title?: string; text?: string; elements?: string; diff?: string; unchanged?: boolean; loading?: boolean; challenge?: string }
type VerificationReading = { url: string; blocked: boolean; rejection?: string }
/** `retried`: the one retry a generic rejection allows her (on a reloaded page) is spent for this request and site. */
type Attempt = { document: string; domain: string; instruction?: string; outcome: 'waiting' | 'blocked' | 'clear' | 'unknown' | 'closed'; retried?: boolean }
const attempts = new WeakMap<object, Map<string, Attempt>>()
const readings = new WeakMap<object, Map<string, VerificationReading>>()
const scope = (ctx: Pick<ToolContext, 'agent' | 'conversationId'>) => `${ctx.conversationId}:${ctx.agent.id}`
export const VERIFICATION_CLOSED = 'verification-ended'
export const VERIFICATION_HUMAN = 'Es un CAPTCHA o una verificación humana. Este paso ordinario no ha enviado un clic automático. Es una restricción de Faro para los clics genéricos y permisos anteriores, no un rechazo técnico del sitio. Quien demuestra que es humana es tu persona: usa browser_verification para pasarle la página (en el Mac o desde la vista en vivo del iPhone). Faro no pulsa verificaciones, tampoco con permiso. El sitio puede seguir rechazando la verificación manual; comprueba la página al volver.'

export function verificationElement(d: { frameUrl?: string; frameUrls?: string[]; label?: string }): boolean {
  if ([d.frameUrl, ...(d.frameUrls ?? [])].some((raw) => !!verificationProviderHost(raw))) return true
  return /captcha|no soy un robot|i'?m not a robot|verify you are human|verifica que eres humano/i.test(d.label ?? '')
}

/** Hosts of the challenge provider frames still in the document; its own frames are never challenge frames. */
export function challengeFrameHosts(frameUrls: string[] | undefined): string[] {
  return verificationProviderHosts(frameUrls)
}

/**
 * Cloudflare's 300xxx and 600xxx are its «Generic challenge failure» (Retry: Yes, in its own table of client-side
 * errors): the suffix has no public diagnosis, and the same person on a fresh page may pass. So the first one is not
 * the end: she may try once more on a reloaded page (`retryOpen`); the second one is.
 */
export function verificationRejection(s: Reading): string | undefined {
  if (s.loading) return undefined
  const text = s.text ?? '', title = s.title?.trim() ?? ''
  if (!/^[ \t]*(?:security check failed|turnstile failed(?: despite passing all checks)?|verification failed|fall[oó] la verificaci[oó]n)[ \t]*$/im.test(text)) return undefined
  const codes = new Set(Array.from(text.matchAll(/^[ \t]*(?:error(?:[ \t]+code)?|c[oó]digo de error)(?:[ \t]*:[ \t]*|[ \t]+)(\d{6})(?:[ \t]*\([^\r\n()]{1,80}\))?[ \t]*$/gim), m => m[1]!))
  const code = codes.values().next().value
  if (codes.size !== 1 || !code || !/^(?:300|600)/.test(code)) return undefined
  const statuses = Array.from(text.matchAll(/^[ \t]*turnstile status:[ \t]*(?:\r?\n[ \t]*)?([\w-]+)[ \t]*$/gim), m => m[1]!.toLowerCase())
  if (statuses.some(status => status !== 'failed')) return undefined
  let diagnostic = false
  try { diagnostic = new URL(s.url).origin === 'https://debug.challenges.cloudflare.com' && /^turnstile troubleshooter$/i.test(title) && statuses.length > 0 } catch {}
  const interstitial = /^(?:just a moment|attention required|additional verification required|verification required|un momento|verificaci[oó]n adicional requerida)[.!…]*(?:\s*\|\s*cloudflare)?$/i.test(title) &&
    /\bcloudflare\b/i.test(text) && /\bray id\s*:[ \t]*[\da-f]{16,32}\b/i.test(text)
  return diagnostic || interstitial ? code : undefined
}

export function verificationRejectionNote(code: string): string {
  return `Cloudflare rechazó la verificación (código ${code}). La página sigue bloqueada. Indica a tu persona que puede continuar manualmente en Chrome o Safari con su propia sesión. Termina el turno sin pedir otro permiso ni repetir el intento o la cesión de control.`
}

/** The same rejection while her one retry is still open: what to do, once, and what not to do. */
export function verificationRetryNote(code: string): string {
  return `Cloudflare rechazó la verificación (código ${code}). Es su fallo genérico, que admite un reintento: tu persona puede intentarlo una vez más en la página recargada. Usa browser_verification una sola vez (recarga la página y se la pasa de nuevo). No recargues ni pulses tú. Si vuelve a rechazarla, informa y termina.`
}

/** A terminal read during preflight stops the turn before the tool can ask for approval. */
export class VerificationRejected extends ToolError {}

/** Corroborating interstitial markers, not a normal page merely mentioning Cloudflare. */
export function verificationBlocked(s: Reading): boolean {
  return verificationBarrier(s) || !!verificationRejection(s)
}

export function verificationBarrier(s: Reading): boolean {
  // The site's own answer (`cf-mitigated: challenge`): a challenge in whatever language its page is written.
  if (knownChallengeMark(s.challenge)) return true
  const title = s.title ?? '', text = s.text ?? ''
  const interstitial = /^(?:just a moment|attention required|additional verification required|verification required|un momento|verificaci[oó]n adicional requerida)\b/i.test(title.trim())
  const provider = /cloudflare|\bray id\b/i.test(text)
  const barrier = /additional verification required|verify (?:you are|that you are) human|checking your browser|verifying you are human|verifica que eres humano|verificaci[oó]n adicional|security verification/i.test(text)
  return verificationControl(s) || (interstitial && provider && (barrier || /\bray id\b/i.test(text)))
}

/** A verification control she can already see and use (a checkbox, a widget's frame): nothing left to wait for. */
export function verificationControl(s: Pick<Reading, 'elements'>): boolean {
  return /(?:checkbox|iframe)[^\n]*(?:captcha|no soy un robot|not a robot|verify you are human|challenges\.cloudflare\.com)/i.test(s.elements ?? '')
}

/**
 * The automated «click once» on a verification checkbox is retired: she is the one who proves she is human, and the
 * only path is the handoff where she presses it herself. What that tool left in an existing installation goes at
 * start: its one-use receipts, and any card of it still waiting for an answer (a yes to it would run nothing).
 */
const RETIRED_CLICK_TOOL = 'browser_verification_click_once'
export function retireVerificationClicks(app: { db: Pick<ToolContext['app']['db'], 'run' | 'all'>; approvals: { expire(id: string, by: string): unknown } }): void {
  try {
    app.db.run("DELETE FROM settings WHERE key LIKE 'browser.verificationClick29:%'")
    for (const row of app.db.all<{ id: string }>("SELECT id FROM approvals WHERE tool = ? AND status = 'pending'", RETIRED_CLICK_TOOL)) app.approvals.expire(row.id, VERIFICATION_CLOSED)
  } catch { /* A fresh installation has nothing of it. */ }
}

/**
 * Canonical origin + pathname of a page URL, stripping in-place query/hash mutations (e.g., rotating WAF/CAPTCHA
 * checkpoint tokens via history.replaceState) while still detecting any origin or route change. Document identity is
 * separately enforced by `p.documentId`, which increments on every committed navigation.
 */
function canonicalPageUrl(raw: string): string {
  try {
    const u = new URL(raw)
    return `${u.origin}${u.pathname}`
  } catch {
    return raw.split(/[?#]/)[0] ?? raw
  }
}

const pageKey = (p: Page) => sha256(`${p.documentId}\n${canonicalPageUrl(p.url)}`)
async function page(ctx: ToolContext): Promise<Page> {
  if (ctx.signal.aborted) throw ctx.signal.reason ?? new ToolError('Detenido')
  const p = await ctx.app.bridge.call<Page>('location', { sessionKey: ctx.conversationId, ...(ctx.browserNoReopen ? { noReopen: true } : {}) })
  if (!p.documentId || !/^https?:\/\//.test(p.url)) throw new ToolError('Vuelve a abrir la página para identificar esta verificación.')
  return p
}
const attemptSetting = (key: string) => `browser.verificationAttempt:${key}`
function privateConversation(ctx: ToolContext) {
  if (ctx.incognito) return true
  try { return !!ctx.app.conversations?.get(ctx.conversationId).incognito } catch { return false }
}
function attempt(ctx: ToolContext): Attempt | undefined {
  return attempts.get(ctx.app)?.get(scope(ctx)) ?? (privateConversation(ctx) ? undefined : ctx.app.db?.setting?.<Attempt | undefined>(attemptSetting(scope(ctx)), undefined))
}
function save(ctx: ToolContext, value: Attempt) {
  const map = attempts.get(ctx.app) ?? new Map<string, Attempt>()
  map.set(scope(ctx), value); attempts.set(ctx.app, map)
  // This one flow survives a restart; no page text, cookies or secrets are stored. Incognito stays in memory.
  if (!privateConversation(ctx)) ctx.app.db?.setSetting?.(attemptSetting(scope(ctx)), value)
}

function freshHumanInstruction(ctx: ToolContext, previous?: Attempt): string | undefined {
  if (!ctx.humanMessageId || ctx.humanMessageId === previous?.instruction) return undefined
  const m = ctx.app.db.get<{ id: string; content: string }>("SELECT id, content FROM messages WHERE conversation_id = ? AND role = 'user' AND hidden = 0 AND source IN ('mac', 'iphone') ORDER BY seq DESC LIMIT 1", ctx.conversationId)
  return m?.id === ctx.humanMessageId ? m.content : undefined
}

function requestsControl(text: string): boolean {
  return humanRequestsControl(text.replace(/\s+(?:de nuevo|otra vez|again)(?=[.!?]*$)/i, ''))
}

/** Only a new, authenticated instruction to retry can reopen this blocked request. */
function askedAgain(ctx: ToolContext, previous: Attempt): boolean {
  const message = freshHumanInstruction(ctx, previous)
  if (!message) return false
  const text = message.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase()
  return requestsControl(message) || /^(?:por favor[, ]+|please[, ]+)?(?:intentalo(?: de nuevo| otra vez)?|prueba (?:de nuevo|otra vez)|reintenta|vuelve a intentar(?:lo)?|retry|try again|try once more)[.!?]*$/i.test(text)
}

export async function verificationAction(ctx: ToolContext): Promise<Action> {
  const p = await page(ctx), domain = new URL(p.url).hostname
  return { tool: 'browser_verification', category: 'notify', tier: 0, verificationDocument: pageKey(p), domain,
    title: say('browserTools.verificationTitle', { domain }), details: { Sitio: domain } }
}

/** Version-26 approvals never re-enable automated CAPTCHA input. */
export async function grantVerification(_ctx: ToolContext): Promise<never> { throw new ToolError(VERIFICATION_HUMAN) }

function sameAttemptSite(prior: Attempt, url: string): boolean {
  try { return prior.domain === new URL(url).hostname } catch { return false }
}

/**
 * A generic rejection leaves her one more try on a reloaded page, once per request and site. Never after Stop or an
 * explicit close, and never a second time: that one is the end, as before.
 */
export function retryOpen(ctx: Pick<ToolContext, 'app' | 'agent' | 'conversationId'> & { incognito?: boolean }, url: string): boolean {
  const prior = attempt(ctx as ToolContext)
  if (!prior || !sameAttemptSite(prior, url)) return true
  return !prior.retried && prior.outcome !== 'closed'
}

export function observeVerification(ctx: ToolContext, s: Reading): boolean {
  const map = readings.get(ctx.app) ?? new Map<string, VerificationReading>()
  const previous = map.get(scope(ctx))
  // A diff/unchanged reading cannot prove that a previously observed barrier disappeared.
  const incremental = !!(s.diff || s.unchanged) && previous?.url === s.url
  const rejection = verificationRejection(s) ?? (incremental ? previous.rejection : undefined)
  const blocked = !!rejection || verificationBarrier(s) || (incremental && previous.blocked)
  map.set(scope(ctx), { url: s.url, blocked, rejection }); readings.set(ctx.app, map)
  const prior = attempt(ctx)
  if (prior?.outcome === 'waiting' && sameAttemptSite(prior, s.url) && !ctx.app.bridge.control?.(ctx.conversationId) && !s.diff && !s.unchanged) {
    save(ctx, { ...prior, outcome: blocked ? 'blocked' : !s.loading && !!(s.text?.trim() || s.elements?.trim()) ? 'clear' : 'unknown' })
  }
  return blocked
}
export function verificationNote(ctx: ToolContext, s: Reading): { note: string; endTurn: boolean; outcome?: ToolOutcome; next?: ToolNext } {
  if (!observeVerification(ctx, s)) return { note: '', endTurn: false }
  const rejection = readings.get(ctx.app)?.get(scope(ctx))?.rejection
  // The first generic rejection is hers to retry once (a reloaded page); she already holds it, or it is offered.
  if (rejection && retryOpen(ctx, s.url)) return { note: `${verificationRetryNote(rejection)}\n\n`, endTurn: false, outcome: 'blocked', next: 'user_action' }
  // After that it is terminal for this request: nothing more can be done here, only reported (docs/proactividad-v3.md §2).
  if (rejection) return { note: `${verificationRejectionNote(rejection)}\n\n`, endTurn: true, outcome: 'blocked', next: 'report' }
  const prior = attempt(ctx)
  const returned = prior && sameAttemptSite(prior, s.url) && prior.outcome !== 'clear' && !askedAgain(ctx, prior) && !ctx.app.bridge.control?.(ctx.conversationId)
  // The handoff already happened and the page is still blocked: report. Not yet handed over: the person may take it.
  return returned
    ? { note: 'La página sigue bloqueada por una verificación humana. No se completó este paso. No repitas el permiso ni el traspaso de control en esta solicitud; explica el bloqueo y termina. Para volver a abrir el control manual, tu persona puede pedir «Pásame el control de nuevo».\n\n', endTurn: true, outcome: 'blocked', next: 'report' }
    : { note: 'La página está bloqueada por una verificación humana; esta lectura no confirma ningún control que el agente pueda usar. Esta lectura no ha intentado un clic automático: Faro no pulsa verificaciones. Usa browser_verification para pasarle la página a tu persona, que es quien la resuelve (en el Mac o desde la vista en vivo del iPhone). El sitio puede seguir rechazando la verificación. No uses clics genéricos ni repitas intentos.\n\n', endTurn: false, outcome: 'blocked', next: 'user_action' }
}

/**
 * A page that rejected the verification is handed over only for her one retry, or when a fresh request of hers asks
 * to look at it; otherwise the rejection is the answer.
 */
export function requireVerificationHandoff(ctx: ToolContext, s: Reading) {
  const rejection = verificationRejection(s)
  if (!rejection) return
  observeVerification(ctx, s)
  if (retryOpen(ctx, s.url)) return
  const previous = attempt(ctx)
  const message = freshHumanInstruction(ctx, previous && sameAttemptSite(previous, s.url) ? previous : undefined)
  if (!message || !requestsControl(message)) throw new VerificationRejected(verificationRejectionNote(rejection))
}

/**
 * Her one retry of a generic rejection: the same address is asked again (never clicked, never typed in) and the retry
 * is spent before the page reloads, so nothing can ask for it twice. Returns whether this call was that retry.
 */
export async function retryRejectedVerification(ctx: ToolContext): Promise<boolean> {
  const before = await ctx.app.bridge.call<Reading>('snapshot', { sessionKey: ctx.conversationId, full: true, noReopen: true }).catch(() => undefined)
  const rejection = before && verificationRejection(before)
  if (!before || !rejection) return false
  observeVerification(ctx, before)
  if (!retryOpen(ctx, before.url)) return false
  if (ctx.signal?.aborted) throw ctx.signal.reason ?? new ToolError('Detenido')
  const p = await page({ ...ctx, browserNoReopen: true }), prior = attempt(ctx)
  save(ctx, { ...(prior && sameAttemptSite(prior, p.url) ? prior : { document: pageKey(p), domain: new URL(p.url).hostname, instruction: ctx.humanMessageId }), outcome: 'blocked', retried: true })
  await ctx.app.bridge.call('reload', { sessionKey: ctx.conversationId, expectedDocumentId: p.documentId, noReopen: true })
  // The old page's reading is not the reloaded page's.
  readings.get(ctx.app)?.delete(scope(ctx))
  return true
}

/** Both element controls and a noninteractive interstitial are human-only, including old approved calls. */
export async function requireVerification(ctx: ToolContext, d: { url?: string; frameUrl?: string; frameUrls?: string[]; label?: string }, consume = false): Promise<undefined> {
  const known = readings.get(ctx.app)?.get(scope(ctx))
  // While her retry is open the rejection is not the end of the turn: the agent is told what is left to do.
  const rejected = (code: string, url: string) => retryOpen(ctx, url) ? new ToolError(verificationRetryNote(code)) : new VerificationRejected(verificationRejectionNote(code))
  if (known?.url === d.url && known?.rejection && !consume) throw rejected(known.rejection, known.url)
  if (verificationElement(d)) throw new ToolError(VERIFICATION_HUMAN)
  // Immediately before input, read the page too: Cloudflare can block the first-party document without an iframe.
  const s = consume ? await ctx.app.bridge.call<Reading>('snapshot', { sessionKey: ctx.conversationId, full: true, ...(ctx.browserNoReopen ? { noReopen: true } : {}) }, { signal: ctx.signal }) : undefined
  const blocked = s ? observeVerification(ctx, s) : known?.url === d.url && known?.blocked
  if (blocked) {
    const rejection = readings.get(ctx.app)?.get(scope(ctx))?.rejection
    if (rejection) throw rejected(rejection, s?.url ?? d.url ?? '')
    throw new ToolError(VERIFICATION_HUMAN)
  }
  if (ctx.signal?.aborted) throw ctx.signal.reason ?? new ToolError('Detenido')
  return undefined
}

/** Expire only this agent/conversation/document/instruction's old permission cards. */
function expirePending(ctx: ToolContext, document: string, instruction?: string) {
  // Missing legacy step provenance is not proof that this close belongs to that card.
  if (!instruction || !ctx.app.db.get("SELECT 1 FROM messages WHERE id = ? AND conversation_id = ? AND role = 'user' AND hidden = 0 AND source IN ('mac', 'iphone')", instruction, ctx.conversationId)) return
  for (const row of ctx.app.db.all<{ id: string; action: string; step: string | null }>("SELECT id, action, step FROM approvals WHERE status = 'pending' AND tool = 'browser_verification' AND agent_id = ? AND conversation_id = ?", ctx.agent.id, ctx.conversationId)) {
    try {
      const action = JSON.parse(row.action), step = row.step ? JSON.parse(row.step) : undefined
      if (action.verificationDocument !== document) continue
      if (step?.humanMessageId !== instruction) continue
      ctx.app.approvals.expire(row.id, VERIFICATION_CLOSED)
    } catch { /* A malformed unrelated card is never withdrawn. */ }
  }
}

export async function beginVerification(ctx: ToolContext): Promise<string | undefined> {
  const p = await page(ctx), document = pageKey(p), domain = new URL(p.url).hostname
  if (ctx.action?.verificationDocument && ctx.action.verificationDocument !== document) throw new ToolError('La página cambió. No le pasé otra página a tu persona; vuelve a leerla antes de seguir.')
  const prior = attempt(ctx)
  // Her one retry (retryRejectedVerification spent it and reloaded the page) is the only way past a blocked attempt
  // without a new instruction of hers.
  const retry = ctx.verificationRetry === true && !!prior && prior.domain === domain && prior.retried === true && prior.outcome !== 'closed'
  if (!retry && prior && prior.domain === domain && prior.outcome !== 'clear' && !askedAgain(ctx, prior)) {
    return prior.outcome === 'waiting' && ctx.app.bridge.control?.(ctx.conversationId)
      ? 'Tu persona ya tiene el control de esta verificación. Termina el turno y espera a que pulse «Listo, sigue», sin repetir el aviso.'
      : 'Este intento de verificación ya terminó o sigue bloqueado. No repitas permisos ni el traspaso de control: informa del bloqueo y termina. Para volver a abrir el control manual, tu persona puede pedir «Pásame el control de nuevo».'
  }
  expirePending(ctx, document, ctx.humanMessageId)
  // A retry spent on this site stays spent: a new instruction of hers reopens the handoff, never a second reload.
  save(ctx, { document, domain, instruction: ctx.humanMessageId, outcome: 'waiting', ...(retry || (prior?.domain === domain && prior.retried) ? { retried: true } : {}) })
  return undefined
}

export function finishVerification(ctx: ToolContext, s?: Reading) {
  const prior = attempt(ctx)
  if (!prior) return
  save(ctx, { ...prior, outcome: s ? (observeVerification(ctx, s) ? 'blocked' : !s.loading && !!(s.text?.trim() || s.elements?.trim()) ? 'clear' : 'unknown') : 'unknown' })
}

export async function clearVerification(ctx: ToolContext): Promise<ToolResult> {
  ctx = { ...ctx, browserNoReopen: true }
  const prior = attempt(ctx), p = await page(ctx).catch(() => undefined)
  const document = prior?.document ?? (p ? pageKey(p) : undefined)
  if (document) expirePending(ctx, document, prior?.instruction ?? ctx.humanMessageId)
  if (prior) save(ctx, { ...prior, outcome: 'closed' })
  else if (p) save(ctx, { document: pageKey(p), domain: new URL(p.url).hostname, instruction: ctx.humanMessageId, outcome: 'closed' })
  const s = await ctx.app.bridge.call<Reading>('snapshot', { sessionKey: ctx.conversationId, full: true, noReopen: true }).catch(() => undefined)
  const blocked = !!s && observeVerification(ctx, s)
  const note = s ? (blocked ? 'La página sigue bloqueada por la verificación humana.' : 'La última lectura no muestra la barrera; comprueba el resultado de la tarea antes de darla por terminada.') : 'No pude comprobar cómo quedó la página.'
  return { content: `Cerré este intento de verificación. ${note} Esto no significa que tu persona haya rechazado el permiso ni que la tarea se haya completado.`, outcome: blocked ? 'blocked' : 'unverified', ...(blocked ? { tainted: true, endTurn: true } : {}) }
}

/** Runtime Stop closes the local attempt without browser I/O or a fabricated human outcome. */
export function stopVerification(ctx: Pick<ToolContext, 'app' | 'conversationId'>) {
  for (const [key, value] of attempts.get(ctx.app) ?? []) if (key.startsWith(`${ctx.conversationId}:`)) {
    const closed: Attempt = { ...value, outcome: 'closed' }
    attempts.get(ctx.app)!.set(key, closed)
    if (ctx.app.db?.setting?.(attemptSetting(key), undefined)) ctx.app.db.setSetting(attemptSetting(key), closed)
  }
}

// ── An automatic challenge finishes by itself: nobody is told «blocked» before it had the time to ─────────────

/** What an ordinary browser gives a non-interactive challenge («Just a moment…») before its person even notices it. */
export const AUTOMATIC_CHALLENGE_WAIT_MS = 20_000

/** The desktop's view of the window from the outside (`challenge_state`): nothing of it is read from the page. */
type Outside = { url?: unknown; challenge?: unknown; navigations?: unknown; cookies?: unknown }
const clearanceIn = (o: Outside, now = Date.now()) => Array.isArray(o.cookies) && o.cookies.some((c: any) => c?.name === 'cf_clearance' && !(typeof c.expires === 'number' && c.expires * 1000 <= now))

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

/**
 * A page that opened on an interstitial with nothing for a person to press may be an automatic challenge: it is given
 * a moment to pass by itself, as it does in anybody's browser, before the agent is told it is blocked. Only watched:
 * no reload, no click, no key, and nothing asked of a page its site marked as a challenge. It ends at once when the
 * page moves on, the site's clearance cookie appears or the barrier is gone; and it does not start when there is a
 * control she can already use, a rejection, an earlier attempt on this site, or a desktop that cannot watch.
 * The turn's Stop and Faro's pause end it.
 */
export async function awaitAutomaticChallenge<T extends Reading>(ctx: ToolContext, first: T, read: () => Promise<T | undefined>, reloaded = false): Promise<T> {
  if (!verificationBarrier(first) || verificationRejection(first) || verificationControl(first)) return first
  const prior = attempt(ctx)
  // `reloaded`: the page her one retry has just reloaded is a new page, whatever happened on the old one.
  if ((!reloaded && prior && sameAttemptSite(prior, first.url) && prior.outcome !== 'clear') || ctx.app.bridge.control?.(ctx.conversationId)) return first
  const limit = Math.min(30_000, Math.max(0, Number(ctx.app.db?.setting?.('browser.automaticChallengeWaitMs', AUTOMATIC_CHALLENGE_WAIT_MS) ?? AUTOMATIC_CHALLENGE_WAIT_MS) || 0))
  const paused = () => ctx.app.db?.setting?.<boolean>('paused', false) === true
  const outside = () => ctx.app.bridge.call<Outside>('challenge_state', { sessionKey: ctx.conversationId, noReopen: true }, 10_000).catch(() => undefined)
  let seen = await outside()
  // A desktop that cannot say what the window is doing cannot be waited on: the reading stands as it is.
  if (!limit || typeof seen?.navigations !== 'number') return first
  const deadline = Date.now() + limit
  // About once a second for the real wait; a shorter wait is looked at in proportion.
  const every = Math.min(1000, Math.max(25, Math.round(limit / 20)))
  let last = first, polls = 0
  while (Date.now() < deadline) {
    if (ctx.signal?.aborted) throw ctx.signal.reason ?? new ToolError('Detenido')
    if (paused()) break
    await pause(Math.min(every, Math.max(0, deadline - Date.now())), ctx.signal)
    if (ctx.signal?.aborted) throw ctx.signal.reason ?? new ToolError('Detenido')
    const now = await outside()
    if (typeof now?.navigations !== 'number') break
    const marked = !!knownChallengeMark(now.challenge)
    const moved = now.navigations !== seen!.navigations || now.url !== seen!.url || (clearanceIn(now) && !clearanceIn(seen!)) || (!!knownChallengeMark(seen!.challenge) && !marked)
    seen = now
    // A page that is still its site's challenge is not read at all; one known only by its words is read now and then.
    if (!moved && (marked || ++polls % 3)) continue
    const again = await read()
    if (!again) break
    last = again
    if (!verificationBarrier(again) || verificationRejection(again) || verificationControl(again)) break
  }
  return last
}
