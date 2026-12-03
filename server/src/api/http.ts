import { calendarRoutes } from './calendar.ts'
import { mobileOrigins } from './mobile-origins.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { closeSync, createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import type { App } from '../app.ts'
import { isOneTimeCodeText, isVaultSecretText } from '../../../shared/vault-chat.ts'
import { privateAsWritten } from '../../../shared/as-written.ts'
import { vaultApplies } from '../../../shared/vault-edit-review.ts'
import { saveChatLogin, saveChatLoginText } from '../services/vault-chat.ts'
import { REFUSAL_TEXT, hostAllowed, Auth, type Principal } from './auth.ts'
import { macOnly, proverFor, spendProof } from './proof.ts'
import { proofBody } from '../../../shared/proof.ts'
import { PROOF_NONCE_HEADER, PROOF_SIGNATURE_HEADER, proofOf } from '../../../shared/proof.ts'
import { agentPatchWidens, aloneCapRaised } from '../../../shared/widening.ts'
import { ALONE_DAILY_USD } from '../services/budget.ts'
import { publicMark, publicMessage } from '../agents/conversations.ts'
import { approvalMessage, autonomyMessage, ruleDeleteMessage, ruleMessage, STRONG_RULE_CATEGORIES, verifyDeviceSignature, type Decision } from '../gate/approvals.ts'
import { endIncognito, eraseAll, eraseMessage, erasePhrase, erasePhraseOk, exportChunks } from '../gate/privacy.ts'
import { staysOnMac } from '../services/side-providers.ts'
import { isLocalModel, localStt, type LocalModelId, type LocalSttStatus } from '../services/local-stt.ts'
import { localEmbeddings } from '../services/local-embeddings.ts'
import { bus } from '../bus.ts'
import { macAccessStatus, nativeComputerEngine } from '../tools/computer.ts'
import { guestSocket } from '../headless/desktop.ts'
import { guestDesktopRoutes } from './guest-desktop.ts'
import { CATEGORIES } from '../gate/policy.ts'
import { taskView } from '../services/basics.ts'
import { comingView, learnedIn, todayView } from '../services/today.ts'
import { answerAsk, assertSafeAskChatReply, assertSafeTrunkReply, getAsk, laterAsk, listAsks } from '../services/attention.ts'
import { withChoiceState } from '../tools/visuals.ts'
import { rhythmView } from '../services/rhythm.ts'
import { deleteCheck, listChecks, notePresence } from '../services/vigia.ts'
import { noticeSummary, reportNoticePermission } from '../services/notices.ts'
import { detectLocal, firstLook, savePerson } from '../services/onboarding.ts'
import { TOOL_GROUPS } from '../agents/agents.ts'
import { startOpenRouterAuth, finishOpenRouterAuth, pickOpenRouterModel } from '../providers/openrouter-oauth.ts'
import { GOOGLE_AUTH } from '../providers/google-oauth.ts'
import { gemini } from '../providers/gemini.ts'
import { oauthRedirectUrl } from '../services/mcp.ts'
import { MCP_CATALOG, fromCatalog, localizedEntry } from '../services/mcp-catalog.ts'
import { protonRoutes } from '../services/proton-setup.ts'
import { cancelProviderKey, keyHasCredentialBeside, keyWrittenInChat, providerKeyRequest, saveProviderKey } from '../services/provider-key.ts'
import { readerRoutes } from './reader.ts'
import { visibleTaskTitle } from '../memory/branch-evidence.ts'
import { previousTaskInstruction, confirmedTaskLabel, acceptAssignment, resolveTaskAdjustment, sameChoiceScope, storedTaskChoice, unavailableTaskChoice, type TaskReference } from '../services/task-followup.ts'
import { readRefs } from '../services/refs.ts'
import { moneyRoutes } from './money.ts'
import { agentRoutes } from './agents.ts'
import { computerRoutes } from './computer.ts'
import { handoffRoutes } from './handoffs.ts'
import { listActiveHandoffs } from '../services/handoff.ts'
import { nativeControlView, nativeViewState } from '../services/native-view-state.ts'
import { passExtensionRoutes } from './pass-extension.ts'
import { browserRoutes } from './browser.ts'
import { pushRoutes, pushService } from '../services/push.ts'
import { internalCalendar } from '../services/internal-calendar.ts'
import { fitPicture } from '../services/picture-fit.ts'
import { ATTACHED_MAX_BYTES, checkFiles, type StoredFile } from '../services/attachments.ts'
import { extractText } from '../services/attachment-text.ts'
import { chatCode, codeWaits, herCode, waitingCodeConversation } from '../services/codes.ts'
import { providerKeyIn } from '../../../shared/provider-key.ts'

/** A handler result sent as raw bytes (audio) instead of JSON. */
/** A handler result sent as JSON text in pieces, with no length up front (the export of a long history). */
class Streamed {
  chunks: AsyncIterable<string>
  constructor(chunks: AsyncIterable<string>) {
    this.chunks = chunks
  }
}

class Raw {
  data: Buffer
  mime: string
  constructor(data: Buffer, mime: string) {
    this.data = data
    this.mime = mime
  }
}

const CAPABILITIES: { group: string; name: string; description: string; glyph: string }[] = [
  { group: 'web', name: 'cap_web_name', description: 'cap_web_desc', glyph: 'globe' },
  { group: 'browser', name: 'cap_browser_name', description: 'cap_browser_desc', glyph: 'compass' },
  { group: 'mac', name: 'cap_mac_name', description: 'cap_mac_desc', glyph: 'hand' },
  { group: 'apps', name: 'cap_apps_name', description: 'cap_apps_desc', glyph: 'sun' },
  { group: 'mail', name: 'cap_mail_name', description: 'cap_mail_desc', glyph: 'feather' },
  { group: 'contacts', name: 'cap_contacts_name', description: 'cap_contacts_desc', glyph: 'heart' },
  { group: 'notes', name: 'cap_notes_name', description: 'cap_notes_desc', glyph: 'book' },
  { group: 'shortcuts', name: 'cap_shortcuts_name', description: 'cap_shortcuts_desc', glyph: 'house' },
  { group: 'messages', name: 'cap_messages_name', description: 'cap_messages_desc', glyph: 'bird' },
  { group: 'images', name: 'cap_images_name', description: 'cap_images_desc', glyph: 'flower' },
  { group: 'visuals', name: 'cap_visuals_name', description: 'cap_visuals_desc', glyph: 'mountain' },
  { group: 'credentials', name: 'cap_credentials_name', description: 'cap_credentials_desc', glyph: 'key' },
  { group: 'payments', name: 'cap_payments_name', description: 'cap_payments_desc', glyph: 'basket' },
  { group: 'plugins', name: 'cap_plugins_name', description: 'cap_plugins_desc', glyph: 'spark' },
  { group: 'shell', name: 'cap_shell_name', description: 'cap_shell_desc', glyph: 'bolt' },
]
import { UserError, log, now, sha256, token } from '../util.ts'
import { listVaultCreates, saveVaultCreate, cancelVaultCreate } from '../services/vault-create.ts'
import { language, LANGS, say, type Key } from '../i18n/index.ts'
import { applySetting, patchSettings, readSettings } from '../settings/registry.ts'
import { health, healthView, noteTailnet } from '../services/health.ts'
import { forgetRelief } from '../agents/relief.ts'

/**
 * `prove()`: the Mac app passes; a paired phone must have signed exactly this request with Face ID (api/proof.ts).
 * A route calls it only for her money and her Cofre (and for exporting everything): her rule is that Face ID is
 * for those, never for working with Faro.
 */
type TopicRouting = Pick<import('../memory/branch-router.ts').RouteDecision, 'hint' | 'bridgeIds' | 'earlier'>
type Handler = (ctx: { req: IncomingMessage; res?: ServerResponse; params: Record<string, string>; query: URLSearchParams; body: any; who: Principal; prove: () => void }) => unknown | Promise<unknown>

interface Route {
  method: string
  parts: string[]
  handler: Handler
  open?: boolean
  desktopOnly?: boolean
}

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** The small page a browser lands on after signing in somewhere for Faro. */
function resultPage(title: string, body: string, ok: boolean) {
  return new Raw(
    Buffer.from(
      `<!doctype html><html lang="${language().lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Faro</title><style>body{font:16px -apple-system,system-ui;background:#f5f0e8;color:#1f1d1a;display:grid;place-items:center;height:100vh;margin:0}main{text-align:center;max-width:420px;padding:24px}h1{font:600 30px "Iowan Old Style",Georgia,serif;margin:12px 0}p{color:#5d574f}svg{width:72px;height:72px}path{fill:none;stroke:${ok ? '#5b8c5a' : '#c0573e'};stroke-width:6;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:200;stroke-dashoffset:200;animation:d .6s cubic-bezier(.65,.05,.36,1) forwards}@keyframes d{to{stroke-dashoffset:0}}@media(prefers-reduced-motion:reduce){path{animation:none;stroke-dashoffset:0}}@media(prefers-color-scheme:dark){body{background:#171614;color:#efe9df}p{color:#b9b1a5}}</style><main><svg viewBox="0 0 100 100"><path d="${ok ? 'M22 52 L42 72 L80 30' : 'M30 30 L70 70 M70 30 L30 70'}"/></svg><h1>${esc(title)}</h1><p>${esc(body)}</p></main></html>`,
    ),
    'text/html; charset=utf-8',
  )
}

/**
 * The one stretch of a file of `size` bytes a Range header asks for (first and last byte), 'unsatisfiable' when it
 * starts past the end, or undefined for the whole file: no Range, or one this server does not take (several
 * stretches, another unit, a last byte before the first), which by the rules is answered with all of it.
 */
export function byteRange(header: string | undefined, size: number): [number, number] | 'unsatisfiable' | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '')
  if (!m || (!m[1] && !m[2])) return undefined
  if (!m[1]) {
    const last = Number(m[2])
    return last > 0 && size > 0 ? [Math.max(0, size - last), size - 1] : 'unsatisfiable'
  }
  const start = Number(m[1])
  if (start >= size) return 'unsatisfiable'
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
  return end < start ? undefined : [start, end]
}

const MAX_BODY = 30 * 1024 * 1024
/** Routes anyone can call (pairing, health, sign-in callbacks) take small bodies only. */
const MAX_OPEN_BODY = 64 * 1024
/** File-based desktop UI, native mobile WebViews, and the local development server. */
const ALLOWED_ORIGINS = new Set([
  'null',
  ...mobileOrigins,
  ...(process.env.FARO_PACKAGED === '1' || process.env.NODE_ENV === 'production' ? [] : ['http://localhost:5174', 'http://127.0.0.1:5174']),
])
/** A whole number from the query string, within bounds; anything else (`abc`, `-1`) falls back to the default. */
function intParam(value: string | null, fallback: number, min: number, max: number): number {
  const n = value === null || value.trim() === '' ? NaN : Number(value)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback
}

function readBody(req: IncomingMessage, max = MAX_BODY): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0
    let over = false
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      // Discard the remainder without retaining it. Keep the socket readable after the early 413:
      // closing it while a client is still uploading can replace the response with ECONNRESET.
      if (over) return
      if (size > max) {
        over = true
        chunks.length = 0
        reject(new UserError(say('http.cuerpoDemasiadoGrande'), 413))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (over) return
      if (!chunks.length) return resolve({})
      let parsed: unknown
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return reject(new UserError(say('http.jsonInvalido')))
      }
      // Every handler reads fields of an object; `null`, a list or a bare value would crash it with a 500.
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return reject(new UserError(say('http.elCuerpoDebeSerUnObjetoJson')))
      resolve(parsed)
    })
    req.on('error', reject)
  })
}

export function createApi(app: App, auth: Auth, network: { get(): unknown; set(v: unknown): void }) {
  function networkStatus(who: Principal) {
    const status = network.get()
    if (who.kind === 'desktop' || !status || typeof status !== 'object' || !('authURL' in status)) return status
    const { authURL: _ownerSignIn, ...visible } = status
    return visible
  }
  const routes: Route[] = []
  const on = (method: string, path: string, handler: Handler, opts: { open?: boolean; desktopOnly?: boolean } = {}) =>
    routes.push({ method, parts: path.split('/').filter(Boolean), handler, ...opts })

  // ── System ──
  // `?challenge=<nonce>`: HMACs of the nonce under the keys this server holds, so a client (faro-tsnet, the Mac
  // app) can tell the real server from a process that grabbed the port while Faro restarted, before it sends one.
  on('GET', '/api/health', ({ query }) => {
    const nonce = query.get('challenge')
    return { ok: true, name: 'Faro', version: '0.1.0', ...(nonce && /^[A-Za-z0-9_-]{16,128}$/.test(nonce) ? { proof: auth.proofs(nonce) } : {}) }
  }, { open: true })

  on('GET', '/api/state', ({ who }) => ({
    me: who.kind === 'desktop' ? { kind: 'desktop' } : { kind: 'device', id: who.deviceId, name: who.name },
    agents: app.agents.list(),
    providers: app.providers.list(),
    approvals: app.approvals.list('pending').map((a) => app.runtime.marked(a)),
    collaborations: app.collaboration.list(),
    vaultCreates: listVaultCreates(app),
    running: app.runtime.running(),
    taskProgress: app.runtime.runningProgress(),
    // Which agent each running conversation belongs to, so a reconnecting app shows who is working, and since when.
    runningAgents: app.runtime.runningAgents(),
    runStarts: app.runtime.runStarts(),
    unread: app.notifications.unread(),
    // Who holds each agent's window: an app that (re)connects replaces what it had (a handback it missed).
    browser: { connected: app.bridge.connected, control: app.bridge.controls() },
    // …and the conversation she holds the Mac in, if any (services/native-live.ts).
    computer: { held: nativeViewState(app).held ?? null, control: nativeControlView(app), ...(guestSocket() ? { guestDesktop: true } : {}) },
    // Unified list of active Browser & Mac holds for UI C6 «Devolver control» banners.
    handoffs: listActiveHandoffs(app),
    // Pages and apps waiting for a verification code (services/codes.ts): where, never a code.
    codes: codeWaits(),
    network: networkStatus(who),
    settings: settings(),
    memory: app.memory.stats(),
    toolGroups: TOOL_GROUPS,
    categories: CATEGORIES,
  }))

  // The settings themselves come from the registry (settings/registry.ts); the rest is what the language resolves to.
  const settings = () => ({
    ...readSettings(app),
    /** Ajustes › Tú › Idioma: `language` is what she chose ('auto' follows the Mac); these, what it resolves to. */
    lang: language().lang,
    locale: language().locale,
    languages: LANGS,
  })

  on('GET', '/api/settings', () => settings())
  // Every key goes through the registry: one rule per setting, whoever changes it, and a row in its history.
  // The Mac's own switches (working while locked, a screen that never sleeps, who reads her memory) are not a
  // phone's to switch on: only the Mac app. The rest is a plain request from any of her apps.
  on('PATCH', '/api/settings', ({ body, who, prove }) => {
    // What Faro spends by itself is money like the other caps: from a phone, raising it or taking it away is hers to prove.
    if (body?.aloneDailyUsd !== undefined && aloneCapRaised(app.db.setting('proactivity.dailyUsd', ALONE_DAILY_USD), body.aloneDailyUsd)) prove()
    patchSettings(app, body, { by: 'api', who })
    return settings()
  })
  // The health board (services/health.ts): each part of Faro with its state, and for what fails, the fix. The open
  // /api/health above only says the server is up. The tailnet's state is the one the Mac app last reported.
  on('GET', '/api/health/parts', () => {
    noteTailnet(app.db, network.get())
    return healthView(app)
  })
  // She puts a trouble aside (or brings it back with aside: false): it leaves her Bitácora and top of Ajustes while it is that same trouble.
  on('POST', '/api/health/aside', ({ body }) => ({
    ok: typeof body?.id === 'string' && (body.aside === false ? health(app.db).restoreAside(body.id) : health(app.db).putAside(body.id)),
  }))

  // The spending cap and «Iniciar sesión con ChatGPT»: api/money.ts.
  for (const r of moneyRoutes(app, Number(process.env.FARO_PORT ?? 47820))) on(r.method, r.path, r.handler as Handler, r)

  for (const r of calendarRoutes(app)) on(r.method, r.path, r.handler)

  // ── Today: everything that needs the person, in one place ──
  on('GET', '/api/today', ({ query }) => todayView(app, { refresh: query.get('refresh') === '1' }))
  // The days after today, read only when she opens «Lo que viene» in the Bitácora.
  on('GET', '/api/today/coming', () => comingView(app))
  // What the reflections behind a line of «Aprendí…» learned: read when she rests on that line or touches it.
  on('GET', '/api/today/learned', ({ query }) => learnedIn(app, (query.get('ids') ?? '').split(',').filter(Boolean)))

  // ── User Dossier & Sleep-Time Daily Research (Faro v2) ──
  on('GET', '/api/dossier', () => app.dossier.view())
  on('POST', '/api/dossier/research', async ({ body }) => {
    const res = await app.research.runNow({ force: body?.force !== false, useModel: body?.useModel !== false })
    return { ok: true, result: res, dossier: app.dossier.view() }
  })
  on('PATCH', '/api/dossier/nodes/:id', ({ params, body }) => {
    const updated = app.dossier.updateByUser(params.id!, {
      title: typeof body?.title === 'string' ? body.title : undefined,
      summary: typeof body?.summary === 'string' ? body.summary : undefined,
      layer: body?.layer === 1 || body?.layer === 2 || body?.layer === 3 || body?.layer === 4 ? body.layer : undefined,
      confirm: body?.confirm === true,
    })
    if (!updated) throw new UserError(say('http.nodoNoEncontrado'), 404)
    return updated
  })
  on('DELETE', '/api/dossier/nodes/:id', ({ params }) => ({ ok: app.dossier.deleteNode(params.id!) }))
  // The person agreed to show their agenda in Hoy (this read is what makes macOS ask once).
  on('POST', '/api/today/calendar', ({ who }) => {
    // A new source of what Faro reads about her: switched on at the Mac, where macOS asks.
    macOnly(who)
    app.db.setSetting('calendar.consent', true)
    return { ok: true }
  })

  // ── Proactivity v2 (docs/proactividad-v2.md, «Contrato de la API (final)») ──
  // A heartbeat: the app came to the front or is in use. Who it is comes from the token.
  on('POST', '/api/presence', ({ body, who }) => {
    const { ok, quiet, wake } = notePresence(app, { device: who.kind === 'desktop' ? 'mac' : who.deviceId, at: body.at, reason: body.reason })
    return { ok, quiet, wake }
  })
  on('GET', '/api/rhythm', () => rhythmView(app.db))
  // A check carries what it follows (source), what would end it (doneWhen), how many times it ran, what it told and
  // whether it is stuck/improductive (docs/proactividad-v3.md §1, §3). Additive fields: old clients ignore them.
  on('GET', '/api/checks', ({ query }) => listChecks(app, { all: query.get('all') === '1' }))
  // Removing a check also stops a pass already looking at it (deleteCheck).
  on('DELETE', '/api/checks/:id', ({ params }) => {
    deleteCheck(app, params.id!)
    return { ok: true }
  })
  on('GET', '/api/asks', ({ query }) => listAsks(app.db, query.get('status') ?? 'open', query.get('conversation') ?? undefined))
  // One question in whatever state (a choice slide opened again after it left the live list).
  on('GET', '/api/asks/:id', ({ params }) => getAsk(app.db, params.id!))
  // Answering is being there: it counts as presence (and may be her waking up).
  on('POST', '/api/asks/:id/answer', ({ params, body, who, prove }) => {
    // Applying what Faro proposed for an account of the Cofre changes where its password may be typed, or deletes it
    // (and a phone can bring that card about by chatting): from a phone, hers to prove. Declining and every other
    // answer are free.
    if (vaultApplies(body?.option)) prove()
    const ask = answerAsk(app, params.id!, proofBody(body), new Date(), who)
    notePresence(app, { device: who.kind === 'desktop' ? 'mac' : who.deviceId })
    return ask
  })
  on('POST', '/api/asks/:id/later', ({ params, who }) => {
    const ask = laterAsk(app, params.id!)
    notePresence(app, { device: who.kind === 'desktop' ? 'mac' : who.deviceId })
    return ask
  })

  // ── First run on the Mac: who you are, a model already here, and the first look at your day ──
  on('POST', '/api/onboarding/person', ({ body }) => savePerson(app, body))
  on('GET', '/api/onboarding/local', () => detectLocal(), { desktopOnly: true })
  on('POST', '/api/onboarding/first-look', ({ body }) => firstLook(app, { calendar: body.calendar !== false }), { desktopOnly: true })

  // ── Voice & images ──
  // `conversationId`: dictating into, or reading aloud from, an incognito chat or an agent on a local model stays on
  // the Mac (services/side-providers.ts).
  const voiceOnDevice = (body: any) => ({ onDevice: typeof body.conversationId === 'string' && !!staysOnMac(app, { conversationId: body.conversationId }) })
  on('POST', '/api/voice/transcribe', async ({ body }) => {
    const audio = Buffer.from(String(body.audio ?? ''), 'base64')
    if (audio.length < 1000) throw new UserError(say('http.noSeEscuchoNada'))
    return { text: await app.media.transcribe(audio, String(body.mime ?? 'audio/wav'), body.language, voiceOnDevice(body)) }
  })
  on('POST', '/api/voice/speak', async ({ body }) => {
    const out = await app.media.speak(String(body.text ?? ''), voiceOnDevice(body))
    return new Raw(out.data, out.mime)
  })
  // Dictation on this Mac with SenseVoice (services/local-stt.ts): how it stands, and installing, cancelling and
  // removing it, from any of her apps like the rest of Ajustes. Installing answers at once; `voice.local` follows it.
  // `model`: which of the two (parakeet: Spanish and English; sensevoice, also when not said: an app from before
  // there were two).
  const localModel = (asked: unknown): LocalModelId => (isLocalModel(asked) ? asked : 'sensevoice')
  // Every answer says which model it speaks of: an app that asked for one and is answered about another (a server
  // from before there were two only knew SenseVoice) shows nothing rather than the wrong model's line.
  const about = (model: LocalModelId, status: LocalSttStatus) => ({ ...status, model })
  on('GET', '/api/voice/local', ({ query }) => {
    const model = localModel(query.get('model'))
    return about(model, localStt(app, undefined, model).status())
  })
  on('POST', '/api/voice/local/install', ({ who, body }) => {
    const model = localModel(body?.model)
    return about(model, localStt(app, undefined, model).install(() => {
      // She installed it to use it: dictation moves to it, through the registry like any change of a setting.
      applySetting(app, 'dictationEngine', model, { by: 'api', who })
      app.activity.add(null, 'settings', say('media.dictadoLocalInstalado', { model: model === 'parakeet' ? 'Parakeet' : 'SenseVoice' }))
      bus.publish({ type: 'settings.updated' })
    }))
  })
  on('POST', '/api/voice/local/cancel', ({ body }) => {
    const model = localModel(body?.model)
    return about(model, localStt(app, undefined, model).cancel())
  })
  on('DELETE', '/api/voice/local', ({ who, query }) => {
    const model = localModel(query.get('model'))
    const local = localStt(app, undefined, model)
    const was = local.status().installed
    const status = local.remove()
    if (was) app.activity.add(null, 'settings', say('media.dictadoLocalQuitado'))
    // Dictation that ran on it goes back to what Faro picks by itself.
    if (app.media.voice().stt.engine === model) {
      applySetting(app, 'dictationEngine', 'auto', { by: 'api', who })
      bus.publish({ type: 'settings.updated' })
    }
    return about(model, status)
  })

  // Search by meaning on this Mac (services/local-embeddings.ts): how it stands, for any of her apps (Ajustes › Modelo
  // de IA). Turning it on or off is the setting `localEmbeddings` (PATCH /api/settings, like the agent's faro_configure),
  // whose change starts or stops the download; `embeddings.local` follows it. Removing takes the model off her Mac and
  // turns it off.
  on('GET', '/api/embeddings/local', () => localEmbeddings(app).status())
  on('DELETE', '/api/embeddings/local', ({ who }) => {
    const local = localEmbeddings(app)
    if (local.status().on) applySetting(app, 'localEmbeddings', false, { by: 'api', who })
    const was = local.status().installed
    const status = local.remove()
    if (was) app.activity.add(null, 'settings', say('memory.busquedaLocalQuitada'))
    bus.publish({ type: 'settings.updated' })
    return status
  })

  // «Acceso a tu Mac» (tools/computer.ts): where Accessibility and Screen Recording stand, read fresh, for every
  // device (the iPhone says it is done on the Mac).
  on('GET', '/api/mac/access', () => macAccessStatus())
  // The full diagnostic (other vendors' authorization plugins, what blocks it, versions, the session) is for the Mac
  // app, which walks her through the setup. A paired phone only says whether it works: that is all it gets.
  on('GET', '/api/mac/protected-access', async ({ who }) => {
    try {
      const status = await nativeComputerEngine(app).call<Record<string, unknown>>('protected_status', {}, 8000)
      return who.kind === 'desktop' ? { ...status, checkedAt: Date.now() } : { available: status.available === true, checkedAt: Date.now() }
    } catch { return who.kind === 'desktop' ? { available: false, stage: 'unavailable', checkedAt: Date.now() } : { available: false, checkedAt: Date.now() } }
  })

  // ── Capabilities (built-in plugins) ──
  on('GET', '/api/capabilities', () => {
    const disabled = new Set(app.db.setting<string[]>('capabilities.disabled', []))
    // Names and lines in her language (the table holds their keys).
    return CAPABILITIES.map((c) => ({ ...c, name: say(`capabilities.${c.name}` as Key), description: say(`capabilities.${c.description}` as Key), enabled: !disabled.has(c.group) }))
  })
  // Switching something off narrows what Faro can do and is hers from anywhere. Switching it back ON widens it
  // (the terminal, paying with her cards): only from the Mac app, never from a paired phone's token.
  on('PATCH', '/api/capabilities', ({ body, who }) => {
    if (!(TOOL_GROUPS as readonly string[]).includes(body.group)) throw new UserError(say('http.capacidadDesconocida'))
    if (body.enabled && who.kind !== 'desktop') throw new UserError(say('http.soloDesdeLaMac'), 403)
    const disabled = new Set(app.db.setting<string[]>('capabilities.disabled', []))
    if (body.enabled) disabled.delete(body.group)
    else disabled.add(body.group)
    app.db.setSetting('capabilities.disabled', [...disabled])
    return { ok: true }
  })

  // ── Plugins ──
  on('GET', '/api/plugins', () => app.plugins.list())
  on('PATCH', '/api/plugins/:slug', ({ params, body, who }) => {
    // Pausing is hers from anywhere; resuming code Faro installed, only from the Mac.
    if (body.enabled && who.kind !== 'desktop') throw new UserError(say('http.soloDesdeLaMac'), 403)
    app.plugins.setEnabled(params.slug!, !!body.enabled)
    return app.plugins.get(params.slug!)
  })
  // The plugins Faro ships that she deleted, and getting one back (code Faro installs: only from the Mac).
  on('GET', '/api/plugins/recoverable', () => app.plugins.recoverable())
  on('POST', '/api/plugins/:slug/restore', ({ params }) => app.plugins.restoreBundled(params.slug!), { desktopOnly: true })
  on('DELETE', '/api/plugins/:slug', ({ params }) => {
    app.plugins.remove(params.slug!)
    return { ok: true }
  }, { desktopOnly: true })

  // ── MCP catalog ──
  on('GET', '/api/mcp/catalog', ({ who }) => {
    const servers = app.mcp.servers()
    return MCP_CATALOG.map((e) => {
      const s = servers.find((x) => x.catalogId === e.id)
      const manual = who.kind === 'desktop' && e.auth === 'oauth-manual' && e.transport !== 'stdio'
      return { ...localizedEntry(e), ...(manual ? { oauthCallback: oauthRedirectUrl() } : {}), installed: s ? { id: s.id, enabled: s.enabled, connected: s.connected, connecting: s.connecting, toolCount: s.toolCount, error: s.error, authUrl: who.kind === 'desktop' ? s.authUrl : null } : null }
    })
  })
  on('POST', '/api/mcp/catalog/:id', async ({ params, body }) => app.mcp.add({ ...fromCatalog(params.id!, body.values ?? {}), catalogId: params.id! }), { desktopOnly: true })

  on('GET', '/api/system/network', () => network.get(), { desktopOnly: true })
  on('PUT', '/api/system/network', ({ body }) => {
    network.set(body)
    // The private network's state reaches the health board as the desktop reports it (services/health.ts).
    noteTailnet(app.db, body)
    return { ok: true }
  }, { desktopOnly: true })

  // ── Agents ──
  on('GET', '/api/agents', () => app.agents.list())
  // Fewer tools, fewer delicate topics, less of her memory, a lower cap: free from anywhere. More tools or topics,
  // more memory, the main role, other standing instructions (its persona, its notebook): only the Mac. A higher cap,
  // or none, is money: the proof. Another model to think with is a plain request.
  on('PATCH', '/api/agents/:id', ({ params, body, who, prove }) => {
    const widens = agentPatchWidens(app.agents.get(params.id!), body)
    if (widens.mac.length) macOnly(who)
    if (widens.proof.length) prove()
    const updated = app.agents.update(params.id!, body)
    // The model she picks is hers: nothing stands in for another one any more (agents/relief.ts).
    if (updated.role === 'main' && (body?.provider !== undefined || body?.model !== undefined)) forgetRelief(app)
    return updated
  })
  on('DELETE', '/api/agents/:id', async ({ params, query, prove }) => {
    // Its grants in the Cofre go with it (its browser profile is wiped by services/profiles.ts). What only it could
    // use leaves the Cofre too when the person says so (?credentials=remove); otherwise it stays, for nobody.
    const removeCreds = query.get('credentials') === 'remove'
    if (removeCreds) prove()
    const only = removeCreds ? app.vault.onlyFor(params.id!) : []
    // What only it knew of her is handed to the main agent (by default) or forgotten (?memories=forget): nothing stays
    // kept for an agent that no longer exists (memory.ts handOver).
    const agent = app.agents.get(params.id!)
    if (agent.role === 'main') throw new UserError(say('http.elAgentePrincipalNoSePuede'))
    const memories = app.memory.handOver(agent.id, query.get('memories') === 'forget' ? 'forget' : 'pass', app.agents.main()?.id ?? null)
    // Archiving also takes back everything that acted for it: its grants in both directions, its collaboration
    // permissions and open requests, its routines and planned checks, and what it is doing now (agent-retirement.ts).
    let failed: unknown
    try {
      app.agents.archive(params.id!)
    } catch (e) {
      // Still on the team (the archive itself failed): nothing was taken back, and nothing more is.
      if (!app.db.get('SELECT 1 FROM agents WHERE id = ? AND archived = 1', params.id!)) throw e
      // Gone, but something failed while its work was taken back: what it could use in the Cofre is released all
      // the same (she cannot ask again for an agent that is no longer there), and the error is still answered.
      failed = e
    }
    app.vault.forgetAgent(params.id!)
    for (const item of only) await app.vault.remove(item.id)
    // The copies of faro.db still hold this agent, its grants and its Cofre access: they are replaced.
    app.backups.refreshSoon()
    if (failed !== undefined) throw failed
    return { ok: true, removed: only.length, memories }
  })
  // Each agent's own browser: where it is signed in, signing it out of one site, wiping it.
  on('GET', '/api/agents/:id/browser', ({ params }) => app.profiles.sites(app.agents.get(params.id!).id))
  on('POST', '/api/agents/:id/browser/sign-out', ({ params, body }) => app.profiles.signOut(app.agents.get(params.id!).id, body.site))
  on('DELETE', '/api/agents/:id/browser', ({ params }) => app.profiles.wipe(app.agents.get(params.id!).id))

  // ── Conversations ──
  // `q`: her sessions with this agent that mention those words, with the bit that does (the sessions sheet's search).
  on('GET', '/api/agents/:id/conversations', async ({ req, res, params, query }) => {
    const q = query.get('q')
    if (!q) return app.conversations.list(params.id!)
    const cancelled = new AbortController()
    const cancel = () => cancelled.abort()
    req.once('aborted', cancel)
    res?.once('close', cancel)
    try {
      if (req.destroyed || res?.destroyed) cancel()
      return await app.conversations.searchAsync(params.id!, q, 30, cancelled.signal)
    } catch (error) {
      if (!cancelled.signal.aborted) throw error
      return null // The caller left; an aborted read is not a server failure.
    } finally {
      req.off('aborted', cancel)
      res?.off('close', cancel)
    }
  })
  on('GET', '/api/agents/:id/current', ({ params }) => {
    const agent = app.agents.get(params.id!)
    return agent.role === 'main' ? app.conversations.get(app.branches.activeBranchId(agent.id)) : app.conversations.current(agent.id)
  })
  on('POST', '/api/agents/:id/conversations', ({ params }) => {
    const agent = app.agents.get(params.id!)
    // Starting another conversation with this agent ends its incognito one: it is not kept (gate/privacy.ts).
    endIncognito(app, { agentId: agent.id })
    if (agent.role === 'main') app.branches.ensureTrunk(agent.id)
    const conversation = app.conversations.create(agent.id)
    if (agent.role === 'main') app.branches.setActiveBranch(conversation.id)
    return conversation
  })
  on('GET', '/api/conversations/:id', ({ params }) => {
    const room = app.conversations.get(params.id!)
    const isTrunk = room.kind === 'chat' && !room.incognito && !!app.db.get("SELECT 1 FROM branch_meta WHERE conversation_id=? AND role='trunk'", room.id)
    return { ...room, isTrunk, running: app.runtime.isRunning(room.id) }
  })
  // Her name for a session, from the Mac or a paired phone: every screen hears it, and Faro never renames it again.
  on('PATCH', '/api/conversations/:id', ({ params, body }) => app.titles.rename(params.id!, body?.title))
  on('DELETE', '/api/conversations/:id', ({ params }) => {
    // What it asked goes with it: a yes from Hoy afterwards runs nothing.
    app.approvals.expireForConversation(params.id!, 'deleted')
    app.runtime.stop(params.id!)
    app.conversations.delete(params.id!)
    return { ok: true }
  })
  on('GET', '/api/conversations/:id/messages', ({ params, query }) => {
    const room = app.conversations.get(params.id!)
    const afterSeq = intParam(query.get('after'), 0, 0, Number.MAX_SAFE_INTEGER)
    const beforeSeq = intParam(query.get('before'), 0, 0, Number.MAX_SAFE_INTEGER) || undefined
    const limit = intParam(query.get('limit'), 200, 1, 1000)
    const rows = app.conversations.messages(room.id, { afterSeq, beforeSeq, limit, marks: query.get('marks') === '1' })
    // The open topic shows the deliverable by reference. Its original conversation still owns actions, files and receipts.
    const results = room.kind === 'chat' ? app.branches.filedResults(room.id, room.agentId, limit, beforeSeq, afterSeq) : []
    return [...rows, ...results].sort((a, b) => a.seq - b.seq).slice(-limit)
      .map(m => m.hidden ? publicMark(m) : withChoiceState(app.db, publicMessage(m)))
  })
  /**
   * Her message, sent again under the key of its first try (`requestId`): the Mac had it, but the answer was lost on
   * the way back (the iPhone suspended, the network changed) and she pressed «Reintentar». It is never stored, queued
   * or answered a second time: the reply says where the first one is. A try still being accepted (its documents being
   * read) is waited for. Credentials, keys and codes keep their own way, and their own `requestId` (vault/chat-login.ts).
   */
  const accepting = new Map<string, Promise<unknown>>()
  /**
   * Whether her words go the Cofre's way instead of the conversation's. `plain: true` («Enviar tal cual», from her own
   * app): she saw them held as a password and chose to send them as she wrote them, so they are not read for one here;
   * what is private by its shape alone still goes that way (shared/as-written.ts). Any other value is no choice of hers.
   */
  const heldAsSecret = (text: string, plain: unknown) => (plain === true ? privateAsWritten(text) : isVaultSecretText(text))
  // ── Unified Single-Chat Stream & Conversational Tree (Faro v2) ──
  const routedAccepting = new Map<string, Promise<Record<string, unknown>>>()
  let previousRoutedSend = Promise.resolve()
  const routedDone = new Map<string, { at: number; res: Record<string, unknown> }>()
  on('GET', '/api/faro/stream', ({ query }) => {
    const main = app.agents.main()
    if (!main) throw new UserError(say('http.faroNoInicializado'), 404)
    const beforeSeq = intParam(query.get('before'), 0, 0, Number.MAX_SAFE_INTEGER) || undefined
    const limit = intParam(query.get('limit'), 80, 1, 200)
    const branchId = query.get('branch') || undefined
    const stream = app.branches.unifiedStream(main.id, {
      beforeSeq,
      limit,
      branchId,
    })
    return {
      ...stream,
      messages: stream.messages.map((m) => ({
        ...(m.hidden ? publicMark(m) : withChoiceState(app.db, publicMessage(m))),
        branchId: m.branchId,
        branchTitle: m.branchTitle,
        branchRole: m.branchRole,
      })),
      branches: app.branches.listBranches(main.id, { includeArchived: false, includeIncognito: false, limit: 40 }),
    }
  })
  on('GET', '/api/branches', ({ query }) => {
    const main = app.agents.main()
    if (!main) return { branches: [], activeBranchId: null, trunkId: null }
    const includeArchived = query.get('archived') === '1'
    return {
      branches: app.branches.listBranches(main.id, { includeArchived, includeIncognito: false, limit: 60 }),
      activeBranchId: app.branches.activeBranchId(main.id),
      trunkId: app.branches.ensureTrunk(main.id),
      // All of them: the list above is the 60 most recent, and the ones asleep are the oldest.
      dormantIds: app.branches.dormantIds(main.id),
    }
  })
  const requireChatBranch = (agentId: string | undefined, id: string) => {
    const c = app.conversations.get(id)
    if (c.agentId !== agentId || c.kind !== 'chat' || c.incognito) throw new UserError(say('http.ramaNoEncontrada'), 404)
  }
  on('PATCH', '/api/branches/:id', ({ params, body }) => {
    requireChatBranch(app.agents.main()?.id, params.id!)
    if (body?.activate === true) app.branches.setActiveBranch(params.id!)
    if (typeof body?.title === 'string' && body.title.trim()) app.titles.rename(params.id!, body.title.trim().slice(0, 80))
    const updated = app.branches.updateBranch(params.id!, {
      status: body?.status === 'active' || body?.status === 'dormant' || body?.status === 'archived' ? body.status : undefined,
      topicSummary: typeof body?.topicSummary === 'string' ? body.topicSummary : undefined,
    })
    if (!updated) throw new UserError(say('http.ramaNoEncontrada'), 404)
    return updated
  })
  on('POST', '/api/faro/fresh', ({ body }) => {
    const main = app.agents.main()
    if (!main) throw new UserError(say('http.faroNoInicializado'), 404)
    // A new page ends the incognito one, as starting any other conversation does (gate/privacy.ts).
    endIncognito(app, { agentId: main.id })
    const branch = app.branches.forkBranch(main.id, {
      title: typeof body?.title === 'string' && body.title.trim() ? body.title.trim() : 'Nuevo tema',
    })
    return { ok: true, branch, conversationId: branch.id }
  })
  const messageContent = (conversationId: string, body: Parameters<Handler>[0]['body'], text: string) => {
    const refs = readRefs(app, conversationId, body.refs)
    // Documents are checked before anything is kept (how many, name, kind, size: services/attachments.ts), then
    // read: their text is what the model gets, and a file that cannot be read is still hers and still sent.
    const documents = checkFiles(body.files)
    const pictures = (Array.isArray(body.images) ? body.images : []).slice(0, 6).map((img: any) => {
      if (!img || typeof img !== 'object' || typeof img.data !== 'string') throw new UserError(say('http.formatoDeImagenNoSoportado'))
      if (!/^image\/(png|jpeg|webp|gif|heic|heif)$/.test(img.mime)) throw new UserError(say('http.formatoDeImagenNoSoportado'))
      return { data: Buffer.from(String(img.data), 'base64'), mime: String(img.mime) }
    })
    // The composer keeps a message's pictures and documents under this together; another client must too.
    const attached = [...pictures, ...documents].reduce((sum, a) => sum + a.data.length, 0)
    if (attached > ATTACHED_MAX_BYTES) throw new UserError(say('http.adjuntosDemasiadoGrandes', { mb: ATTACHED_MAX_BYTES / 1_000_000 }))
    if (!text.trim() && !pictures.length && !documents.length && !refs.length) throw new UserError(say('http.mensajeVacio'))
    return { refs, pictures, documents }
  }
  const sendFaroMessage: Handler = async (ctx) => {
    const main = app.agents.main()
    if (!main) throw new UserError(say('http.faroNoInicializado'), 404)
    const text = String(ctx.body.text ?? '').slice(0, 100_000)
    const requestId = typeof ctx.body.requestId === 'string' ? ctx.body.requestId.slice(0, 100) : ''
    const pinnedBranchId = typeof ctx.body.branchId === 'string' && ctx.body.branchId ? ctx.body.branchId : undefined
    if (pinnedBranchId) requireChatBranch(main.id, pinnedBranchId)
    // Written in the trunk: the server decides which branch she answers (memory/branch-router.ts trunkContext), from
    // what waits for her and what she saw (`seenSeq`), the same for every screen. An older screen names the branch it
    // last sent to instead (`currentBranchId`): one that is gone or closed meanwhile is ignored, never a 404 that its
    // «Reintentar» could not get past.
    const fromTrunk = ctx.body.trunk === true && !pinnedBranchId
    const seenSeq = typeof ctx.body.seenSeq === 'number' && Number.isFinite(ctx.body.seenSeq) ? Math.max(0, Math.floor(ctx.body.seenSeq)) : undefined
    const named = typeof ctx.body.currentBranchId === 'string' && ctx.body.currentBranchId ? ctx.body.currentBranchId : undefined
    const known = named ? app.db.get<{ agent_id: string; kind: string; incognito: number; status: string | null }>(
      'SELECT c.agent_id, c.kind, c.incognito, bm.status FROM conversations c LEFT JOIN branch_meta bm ON bm.conversation_id = c.id WHERE c.id = ?', named) : undefined
    // Words from an incognito chat, or from another agent's, never go on to be routed into her ordinary branches.
    if (known && (known.incognito || known.agent_id !== main.id || known.kind !== 'chat')) throw new UserError(say('http.ramaNoEncontrada'), 404)
    const currentBranchId = !fromTrunk && known && known.status !== 'archived' ? named : undefined
    const answering = () => pinnedBranchId ?? (fromTrunk ? app.branchRouter.trunkContext(main.id, seenSeq) : currentBranchId) ?? app.branches.activeBranchId(main.id)
    const fresh = ctx.body.fresh === true
    const hasAttachments = !!ctx.body.images?.length || !!ctx.body.files?.length
    const isSecret = heldAsSecret(text, ctx.body.plain) || !!providerKeyIn(text) || keyHasCredentialBeside(text)
    const fallbackBranchId = answering()
    const codeConv = waitingCodeConversation(fallbackBranchId)
    const isWaitingCode = !!(codeConv && chatCode(codeConv, text, hasAttachments))

    const choosing = ctx.body.taskChoiceId !== undefined
    const chosen = choosing && typeof ctx.body.taskChoiceId === 'string' ? ctx.body.taskChoiceId : undefined
    if (choosing && (!requestId || !chosen || !/^tsk_[a-z0-9]+$/i.test(chosen))) return unavailableTaskChoice()
    if ((!fromTrunk || fresh || hasAttachments || ctx.body.refs?.length || ctx.body.plain || isSecret || isWaitingCode || isOneTimeCodeText(text)) &&
      (choosing || (requestId && (storedTaskChoice(app, main.id, requestId) ||
        app.db.get('SELECT 1 FROM task_assignment_receipts WHERE agent_id=? AND key_digest=?', main.id, sha256(requestId)))))) return unavailableTaskChoice()

    // Never expose 2FA codes, provider keys, or Cofre secrets to branch titles, embeddings, or micro-LLM routing.
    if (isWaitingCode || isSecret) {
      const targetId = isWaitingCode ? codeConv! : fallbackBranchId
      const decision = { action: 'stay' as const, branchId: targetId, bridgeIds: [] as string[], reason: isWaitingCode ? 'code-direct' : 'secret-direct', tier: 'explicit' as const }
      const routedCtx = { ...ctx, params: { ...ctx.params, id: targetId } }
      const res = await postMessage(routedCtx)
      return { ...(res as object), conversationId: targetId, branch: app.branches.getBranch(targetId), decision }
    }

    // Deduplicate retries BEFORE branchRouter.route() so a transient drop after a fork never creates a duplicate branch.
    const routeKey = requestId ? `${main.id} ${requestId}` : ''
    // A retry answered from what was kept says where her message is now: its topic may have been confirmed since,
    // and its opening exchange moved there (memory/branches.ts rehome).
    const whereNow = (res: Record<string, unknown>) => {
      const stored = requestId ? app.db.get<{ conversation_id: string }>(
        `SELECT m.conversation_id FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE m.role = 'user' AND m.meta IS NOT NULL AND json_valid(m.meta) AND json_extract(m.meta, '$.requestId') = ? AND c.agent_id = ? LIMIT 1`, requestId, main.id) : undefined
      return stored && stored.conversation_id !== res.conversationId ? { ...res, conversationId: stored.conversation_id, branch: app.branches.getBranch(stored.conversation_id) } : res
    }
    if (routeKey) {
      const inflight = routedAccepting.get(routeKey)
      if (inflight) {
        const res = await inflight
        if (!res.task && !res.taskChoice) {
          if (choosing) return unavailableTaskChoice()
          return { ...whereNow(res), duplicate: true }
        }
        // A competing selection must check its own text, choice and permissions against committed state.
      }
      const prior = routedDone.get(routeKey)
      if (prior) {
        if (choosing) return unavailableTaskChoice()
        if (Date.now() - prior.at < 10 * 60_000) return { ...whereNow(prior.res), duplicate: true }
        routedDone.delete(routeKey)
      }
    }

    // Count accepted turns in order, even when two devices send together or a lost response is retried after restart.
    const taskResult = (task: TaskReference, reason = 'task-followup') => ({
      conversationId: task.conversationId, branch: null, task,
      decision: { action: 'stay', branchId: task.conversationId, bridgeIds: [], reason, tier: 'explicit' },
    })
    const accept = async (): Promise<Record<string, unknown>> => {
      if (requestId) {
        const stored = app.db.get<{ conversation_id: string; task_id: string | null; source: string; pickText: string | null; pickOrigin: string | null; pickTaint: number | null; inferred: number | null; queued: number | null; redirected: number | null; redirect: string | null }>(
          `SELECT m.conversation_id, m.source, json_extract(m.meta,'$.taskChoiceText') AS pickText, json_extract(m.meta,'$.taskChoiceOrigin') AS pickOrigin, json_extract(m.meta,'$.taskChoiceTaint') AS pickTaint, json_extract(m.meta,'$.taskImplicit') AS inferred, json_extract(m.meta, '$.taskRedirected') AS redirected, json_extract(m.meta, '$.taskRedirect') AS redirect, json_extract(m.meta, '$.queued') AS queued, COALESCE(json_extract(m.meta, '$.taskFollowup'), json_extract(m.meta, '$.taskAssignment')) AS task_id FROM messages m JOIN conversations c ON c.id=m.conversation_id
           WHERE m.role='user' AND m.meta IS NOT NULL AND json_valid(m.meta) AND json_extract(m.meta, '$.requestId')=?
             AND c.agent_id=? AND c.incognito=0 AND (c.kind='chat' OR (c.kind='task' AND ((m.source='task-followup' AND json_type(m.meta, '$.taskFollowup')='text') OR (m.source='task-assignment' AND json_type(m.meta, '$.taskAssignment')='text')))) LIMIT 1`, requestId, main.id)
        if (stored) {
          const cid = stored.conversation_id
          if (stored.task_id) {
            if ((choosing && (stored.inferred || !stored.pickOrigin || chosen !== stored.task_id)) || (stored.pickOrigin && (!fromTrunk || stored.pickText !== sha256(text)))) return unavailableTaskChoice()
            const current = answering()
            if (stored.inferred && stored.pickOrigin !== current) return unavailableTaskChoice()
            if (stored.pickOrigin && !sameChoiceScope(app, main.id, stored.pickOrigin, current, stored.pickTaint!)) return unavailableTaskChoice()
            const task = app.db.get<{ title: string; created_at: string }>(`SELECT t.title,t.created_at FROM tasks t JOIN conversations c ON c.id=t.conversation_id
              JOIN conversations origin ON origin.id=? AND origin.agent_id=t.agent_id AND origin.incognito=0
              WHERE t.id=? AND t.agent_id=? AND c.agent_id=t.agent_id AND c.id=? AND c.kind='task' AND c.incognito=0 AND t.incognito=0
                AND c.bank<=origin.bank AND t.bank<=origin.bank
                AND (? IS NULL OR (c.bank=0 AND t.bank=0 AND c.tainted=? AND t.tainted=c.tainted))`, current, stored.task_id, main.id, cid, stored.pickOrigin, stored.pickTaint)
            if (!task || !visibleTaskTitle(app,task.title,task.created_at)) return unavailableTaskChoice()
            if (stored.redirected) throw new UserError(say('http.taskNoteMoved'), 409)
            const title = stored.pickOrigin ? confirmedTaskLabel(app, main.id, stored.pickOrigin, stored.task_id, task.title, text) : task.title
            return { ...taskResult({ id: stored.task_id, conversationId: cid, title, ...(stored.redirect === 'moved' || stored.redirect === 'already-received' ? { redirect: stored.redirect } : {}) }, stored.source), ...app.runtime.accepted(cid, requestId), queued: !!stored.queued, duplicate: true }
          }
          if (choosing) return unavailableTaskChoice()
          return { ...app.runtime.accepted(cid, requestId), conversationId: cid, duplicate: true, branch: app.branches.getBranch(cid),
            decision: { action: 'stay', branchId: cid, bridgeIds: [], reason: 'already-accepted', tier: 'explicit' } }
        }
        if (app.db.get('SELECT 1 FROM task_assignment_receipts WHERE agent_id=? AND key_digest=?', main.id, sha256(requestId)))
          throw new UserError(say('http.originalTaskUnavailable'), 410)
      }
      const sourceBranch = answering()
      // The trunk shows every branch: a question there that takes only its buttons refuses her words here too.
      if (fromTrunk) assertSafeTrunkReply(app.db, main.id, text)
      assertSafeAskChatReply(app.db, sourceBranch, text)
      const content = messageContent(sourceBranch, ctx.body, text)
      if (fromTrunk && !fresh && !hasAttachments && !content.refs.length && !ctx.body.plain && !isOneTimeCodeText(text)) {
        let staged: ReturnType<typeof app.runtime.stageTaskCorrection> | undefined
        let finishMove: (() => void) | undefined
        const adjustment = app.db.tx(() => {
          const pending = storedTaskChoice(app, main.id, requestId)
          const result = resolveTaskAdjustment(app, main.id, sourceBranch, text, requestId, chosen, pending)
          if (!result) return
          if ('choice' in result) return { taskChoice: result.choice, conversationId: pending?.origin_id ?? sourceBranch, queued: false }
          // A correction updates this job's input without starting it or transferring this chat's approvals.
          const task = result.task
          const origin = pending?.origin_id ?? sourceBranch
          const prior = requestId ? previousTaskInstruction(app, main.id, origin, task.id, text) : undefined
          const scope = chosen && pending ? { id: pending.origin_id, tainted: pending.origin_tainted } : result.inferredFrom ??
            (prior ? { id: origin, tainted: Number(app.conversations.get(origin).tainted) } : undefined)
          if (prior) task.redirect = prior.message.meta?.queued ? 'moved' : 'already-received'
          const instruction = prior ? text + '\n\n' + say('http.taskPreviousInstruction') + '\n' + prior.note : text
          staged = app.runtime.stageTaskCorrection(task.conversationId, task.id, instruction, { taskFollowup: task.id, taskTrunkOrigin: origin, queued: true,
              ...(prior ? { taskRedirect: task.redirect, taskPreviousLength: prior.note.length } : {}), ...(requestId ? { requestId } : {}),
              ...(scope ? { taskChoiceOrigin: scope.id, taskChoiceTaint: scope.tainted, taskChoiceText: sha256(text) } : {}),
              ...(result.inferredFrom ? { taskImplicit: true } : {}) }, ctx.body.delivery === 'queue')
          const { message } = staged
          if (requestId && scope) app.db.insert('task_assignment_receipts', { agent_id: main.id, key_digest: sha256(requestId), message_id: message.id })
          // Both the copy in the new room and the withdrawal in the previous one commit together.
          // The destination worker is woken only after this transaction succeeds.
          if (prior && task.redirect === 'moved') {
            finishMove = app.runtime.stageTaskNoteMove(prior.message.conversationId, prior.message.id)
            if (typeof prior.message.meta?.requestId === 'string') app.db.run(
              'INSERT OR IGNORE INTO task_assignment_receipts(agent_id,key_digest,message_id) VALUES (?,?,?)',main.id,sha256(prior.message.meta.requestId),prior.message.id)
          }
          return { ...taskResult(task), messageId: message.id, queued: true }
        })
        if (adjustment) {
          finishMove?.()
          if (staged) {
            bus.publish({ type: 'message.created', message: publicMessage(staged.message) })
            if (staged.item) app.runtime.enqueue(staged.message.conversationId, staged.item)
          }
          return adjustment
        }
        const assignment = requestId ? acceptAssignment(app, main.id, sourceBranch, text, requestId) : undefined
        if (assignment) {
          // Commit the task, room and request receipt before a worker or the next scheduler tick can act.
          app.runTaskNow(assignment.task)
          return { ...taskResult(assignment.reference, 'task-assignment'), messageId: assignment.messageId, queued: false }
        }
      }
      const decision = await app.branchRouter.route(main.id, text, {
        fresh,
        // She pointed to something in this conversation. Keep the reply with the original.
        pinnedBranchId: content.refs.length ? sourceBranch : pinnedBranchId,
        currentBranchId: pinnedBranchId ? undefined : sourceBranch,
        useModel: ctx.body.useModel !== false,
        fromTrunk,
      })

      const routedCtx = { ...ctx, params: { ...ctx.params, id: decision.branchId } }
      if (!requestId) {
        const res = await postMessage(routedCtx, decision, content)
        return { ...(res as object), conversationId: decision.branchId, branch: app.branches.getBranch(decision.branchId), decision }
      }
      const key = `${decision.branchId} ${requestId}`
      const first = accepting.get(key)
      if (first) return { ...((await first) as object), duplicate: true, conversationId: decision.branchId, decision }
      const kept = app.runtime.accepted(decision.branchId, requestId)
      if (kept) return { ...kept, duplicate: true, conversationId: decision.branchId, decision }
      const inner = Promise.resolve(postMessage(routedCtx, decision, content))
      accepting.set(key, inner)
      try {
        const res = await inner
        return { ...(res as object), conversationId: decision.branchId, branch: app.branches.getBranch(decision.branchId), decision }
      } finally {
        accepting.delete(key)
      }
    }
    // A send pinned to its branch has nothing to route: it never waits behind another screen's classifier or documents.
    // It is still accepted once under its requestId, as a send straight to a conversation is.
    const work = pinnedBranchId ? accept() : previousRoutedSend.then(accept)
    if (!pinnedBranchId) previousRoutedSend = work.then(() => {}, () => {})

    if (!routeKey) return work
    routedAccepting.set(routeKey, work)
    try {
      const result = await work
      // Task receipts are durable in SQLite. Do not leave their titles and destinations in an
      // HTTP cache after deleting their room or erasing Faro.
      if (!result.task && !result.taskChoice) routedDone.set(routeKey, { at: Date.now(), res: result })
      if (routedDone.size > 200) {
        const cutoff = Date.now() - 10 * 60_000
        for (const [k, v] of routedDone) if (v.at < cutoff) routedDone.delete(k)
        while (routedDone.size > 200) routedDone.delete(routedDone.keys().next().value!)
      }
      return result
    } finally {
      if (routedAccepting.get(routeKey) === work) routedAccepting.delete(routeKey)
    }
  }
  on('POST', '/api/faro/messages', sendFaroMessage)
  // Older servers have no selection endpoint. A mobile retry after a downgrade must never become ordinary chat.
  on('POST', '/api/faro/task-choice', async ctx => {
    const body = ctx.body
    if (typeof body?.taskChoiceId !== 'string' || !/^tsk_[a-z0-9]+$/i.test(body.taskChoiceId) || body.trunk !== true || body.branchId ||
      typeof body.requestId !== 'string' || !body.requestId.trim() || body.requestId.length > 100 ||
      typeof body.text !== 'string' || !body.text.trim() || body.text.length > 900) return unavailableTaskChoice()
    try { return await sendFaroMessage(ctx) }
    catch (e) {
      // A missing agent, erased receipt, closed interaction or stale scope all invalidate this form.
      if (e instanceof UserError && [400,404,410].includes(e.status)) return unavailableTaskChoice()
      throw e
    }
  })

  on('POST', '/api/conversations/:id/messages', async (ctx) => {
    const requestId = typeof ctx.body.requestId === 'string' ? ctx.body.requestId.slice(0, 100) : ''
    if (!requestId || heldAsSecret(String(ctx.body.text ?? '').slice(0, 100_000), ctx.body.plain)) return postMessage(ctx)
    const conversation = app.conversations.get(ctx.params.id!)
    const key = `${conversation.id} ${requestId}`
    const first = accepting.get(key)
    if (first) return { ...((await first) as object), duplicate: true }
    const kept = app.runtime.accepted(conversation.id, requestId)
    if (kept) return { ...kept, duplicate: true }
    const work = Promise.resolve(postMessage(ctx))
    accepting.set(key, work)
    try {
      return await work
    } finally {
      accepting.delete(key)
    }
  })
  const postMessage = async ({ params, body, who, prove }: Parameters<Handler>[0], routing?: TopicRouting, prepared?: ReturnType<typeof messageContent>) => {
    const conversation = app.conversations.get(params.id!)
    const text = String(body.text ?? '').slice(0, 100_000)
    const requestId = typeof body.requestId === 'string' && body.requestId ? body.requestId.slice(0, 100) : undefined
    assertSafeAskChatReply(app.db, conversation.id, text)
    // A page or an app waits for a code and this can be nothing but one: it goes there, not to the model (an app that
    // did not send it to /code itself). Her bubble shows it masked. «ok 15» or «room 101» are her words, and go on.
    const code = chatCode(conversation.id, text, !!body.images?.length || !!body.files?.length)
    if (code) {
      herCode(app, conversation.id, code)
      return { code: true, queued: false }
    }
    // A model provider's key is no message either: her words are kept with its mask, and that provider's private form
    // opens for it (services/provider-key.ts). Nothing is saved from here, so there is nothing to prove. With a
    // password beside the key, what is left of her words (`rest`) goes on below as the credential it is.
    // With a credential beside the key the proof comes first: a refused request leaves no note and no form behind.
    if (keyHasCredentialBeside(text)) prove()
    const key = keyWrittenInChat(app, conversation.id, text, who.kind === 'desktop' ? 'mac' : 'iphone')
    if (key && 'messageId' in key) return key
    // Before images, history, queue or model context: a credential is a Cofre delivery, never a chat message.
    // From a phone it is saved with her proof, like every other way into the Cofre. A one-time code is never
    // saved (it is sent back to its private field): nothing to prove. Words she sends as she wrote them go on below.
    if (key || heldAsSecret(text, body.plain)) {
      const delivered = key?.rest ?? text
      if (!isOneTimeCodeText(delivered)) prove()
      return saveChatLoginText(app, conversation.id, delivered, body.requestId)
    }
    // What she points to (a card, a passage, words of an answer, a source), resolved from what this conversation
    // keeps, before anything is kept: one that is not here, or too many, refuse the message (services/refs.ts).
    const { refs, pictures, documents } = prepared ?? messageContent(conversation.id, body, text)
    // A natural yes/no answers only one fresh verification card in this chat; never money or a standing rule.
    const verificationReply = text.trim().toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '')
    const queuedWhileBusy = body.delivery === 'queue' && app.runtime.isRunning(conversation.id)
    if (!queuedWhileBusy && !body.images?.length && !body.files?.length && !refs.length && /^(?:si|si,? hazlo|si,? adelante|yes|yes,? go ahead|no)[.! ]*$/.test(verificationReply)) {
      // Select this chat first. A global inbox limit must never hide the card a reply belongs to.
      const allPending = app.db.all<{ id: string }>("SELECT id FROM approvals WHERE conversation_id = ? AND status = 'pending' ORDER BY created_at DESC", conversation.id).map(row => app.approvals.get(row.id))
      const pending = allPending.filter((a) => a.tool === 'browser_verification')
      const latest = app.db.get<{ id: string; created_at: string }>("SELECT id, created_at FROM messages WHERE conversation_id = ? AND role = 'user' AND hidden = 0 AND source IN ('mac','iphone') ORDER BY seq DESC LIMIT 1", conversation.id)
      if (pending.length === 1 && (!latest || latest.created_at <= pending[0]!.createdAt)) {
        const decided = app.approvals.decide(pending[0]!.id, verificationReply.startsWith('no') ? 'deny' : 'approve', { by: who.kind === 'desktop' ? 'desktop' : who.deviceId, strong: false })
        const message = app.conversations.add(conversation.id, { role: 'user', source: who.kind === 'desktop' ? 'mac' : 'iphone', content: text, meta: { verificationReply: decided.id, ...(requestId ? { requestId } : {}) } })
        return { messageId: message.id, queued: false }
      }
    }
    // Everything that can refuse the message is asked before a byte of it is kept…
    app.runtime.assertNotRetired(conversation.id)
    const kept: string[] = []
    try {
      // HEIC becomes JPEG and a very large picture is shrunk before it is kept: a provider that refuses it would
      // refuse every later turn of this chat, since the picture stays in the window.
      const images: ReturnType<typeof app.conversations.saveImage>[] = []
      for (const p of pictures) {
        const fitted = await fitPicture(p)
        const image = app.conversations.saveImage(fitted.data, fitted.mime)
        kept.push(image.id)
        images.push(image)
      }
      const files: StoredFile[] = []
      for (const doc of documents) {
        const { read, text: words } = await extractText(doc)
        const file = app.conversations.saveFile(doc.data, { name: doc.name, mime: doc.mime, kind: doc.kind, read }, words)
        kept.push(file.id)
        files.push(file)
      }
      return app.runtime.send(conversation.id, { text, images, files, ...(body.delivery === 'queue' ? { delivery: 'queue' as const } : {}), ...(routing?.hint ? { branchHint: routing.hint } : {}), ...(routing?.bridgeIds.length ? { branchRefs: routing.bridgeIds } : {}), ...(routing?.earlier ? { earlierTopic: routing.earlier } : {}), source: who.kind === 'desktop' ? 'mac' : 'iphone', ...(requestId ? { requestId } : {}), ...(refs.length ? { refs } : {}) })
    } catch (e) {
      // …and if it is refused all the same (her conversation was deleted while a file was read), what was kept for
      // it does not stay in media/ in clear until the next start.
      app.conversations.discardMedia(kept)
      throw e
    }
  }
  // A verification code she typed for a page or an app that waits for one (services/codes.ts), in the box under its
  // card or in the chat: straight to its field, never to the model nor stored (her bubble shows it masked). `wait`: the
  // wait her screen showed, always; if another took its place meanwhile, or none is named, it is refused.
  on('POST', '/api/conversations/:id/code', ({ params, body }) => {
    const conversation = app.conversations.get(params.id!)
    if (typeof body?.wait !== 'string' || !body.wait) throw new UserError(say('http.codigoSinEspera'), 422)
    const w = herCode(app, conversation.id, body.code, body.wait)
    return { id: w.id, kind: w.kind, surface: w.surface, place: w.place, web: w.web }
  })
  // Saved from a phone it is a login Faro can then use: her proof, as in the Cofre (POST /api/vault/logins).
  on('POST', '/api/conversations/:id/credentials', ({ params, body, prove }) => {
    prove()
    return saveChatLogin(app, params.id!, { domain: body.domain, username: body.username, password: body.password, label: body.label, authMethod: body.authMethod }, body.requestId)
  })
  // «Quitar»: a message of hers still waiting for the agent leaves the queue and the chat (false once it was read).
  on('POST', '/api/conversations/:id/queue/:messageId/steer', ({ params }) => app.runtime.steer(params.id!, params.messageId!))
  on('DELETE', '/api/conversations/:id/queue/:messageId', ({ params }) => ({ removed: app.runtime.unqueue(params.id!, params.messageId!) }))
  // «Rehacer» (CH-M5): her last request is answered again, without a second copy of her words in the chat. The new
  // answer follows a hidden «retry» entry, which the chat reads as «this replaces the one before».
  on('POST', '/api/conversations/:id/retry', ({ params }) => {
    const conversation = app.conversations.get(params.id!)
    if (app.runtime.isRunning(conversation.id)) throw new UserError(say('http.esperaAQueTermine'), 409)
    const asked = [...app.conversations.messages(conversation.id, { limit: 200 })].reverse().find((m) => m.role === 'user' && (m.source === 'mac' || m.source === 'iphone'))
    if (!asked) throw new UserError(say('http.noHayNadaQueRehacer'), 404)
    const text = `(Tu persona pidió rehacer tu última respuesta: vuelve a responder a esto, mejor.)\n\n${asked.content}`
    return app.runtime.send(conversation.id, { text, images: asked.images, source: 'retry', hidden: true })
  })
  on('POST', '/api/conversations/:id/stop', ({ params }) => {
    const stopped = app.runtime.stop(params.id!)
    // A browser window the agent handed over goes back with the run (one she took herself stays hers).
    app.bridge.stopHandoff(params.id!)
    return { stopped }
  })
  on('GET', '/api/media/:id', () => undefined) // handled as a raw response below
  // A file Faro handed her in the chat (served below, from the disk, whole or by the stretch a player asks for).
  on('GET', '/api/files/:id', () => undefined)
  on('HEAD', '/api/files/:id', () => undefined)
  // The address her phone's player opens a video or a sound with (Auth.mediaToken): asked with her token, for one file.
  on('GET', '/api/files/:id/link', ({ params, who }) => {
    const file = app.conversations.sharedFile(params.id!)
    if (file) closeSync(file.fd)
    if (!file?.media) throw new UserError(say('http.archivoYaNoEsta'), 404)
    const { token: mt, expiresAt } = auth.mediaToken(who, params.id!)
    return { path: `/api/files/${params.id}?mt=${encodeURIComponent(mt)}`, expiresAt }
  })

  // ── Approvals ──
  // An approved step still waiting behind an earlier ask on the same site says what it waits for (stepState, waitsFor).
  // One whose step still carries something she asked to forget says so (carriesForgotten).
  on('GET', '/api/approvals', ({ query }) => app.approvals.list(query.get('status') ?? undefined, 100).map((a) => app.runtime.marked(a.stepState === 'queued' && app.runtime.waitsFor(a.id) ? { ...a, waitsFor: app.runtime.waitsFor(a.id) } : a)))
  on('POST', '/api/approvals/:id/decide', ({ params, body, who }) => {
    const decision = body.decision as Decision
    if (!['approve', 'always', 'deny'].includes(decision)) throw new UserError(say('http.decisionInvalida'))
    const approval = app.approvals.get(params.id!)
    if (approval.action.collaboration) app.collaboration.validateDecision(approval.id, body.fingerprint, decision)
    let strong = false
    let by = 'desktop'
    if (who.kind === 'desktop') strong = who.strong
    else {
      by = who.deviceId
      if (body.signature) {
        if (typeof body.signature !== 'string' || !who.publicKey || !verifyDeviceSignature(who.publicKey, approvalMessage(approval, decision, body.rule), body.signature)) throw new UserError(say('http.firmaDeFaceIdInvalida'), 403)
        strong = true
      }
    }
    if (decision === 'always' && STRONG_RULE_CATEGORIES.has(approval.action.category) && !strong) throw new UserError(say('http.permitirEstoVRequiereFaceId', { v: body.rule?.expiresAt ? 'hoy' : 'siempre' }), 403)
    return app.approvals.decide(params.id!, decision, { by, strong }, body.rule)
  })

  // ── Rules ──
  on('POST', '/api/collaborations/:id/cancel', ({ params }) => app.collaboration.cancel(params.id!))
  on('GET', '/api/collaboration-grants', () => app.collaboration.grants())
  on('POST', '/api/collaboration-grants/:id/revoke', ({ params }) => { app.collaboration.revoke(params.id!); return { ok: true } })

  on('GET', '/api/rules', () => app.policy.rules())
  // A phone signs a new rule together with a one-time nonce, so a captured signature cannot be replayed.
  // Automatic mode: agents act without asking except for money. Turning it on is as strong as an allow-everything
  // rule, so it needs Touch ID on the Mac or a Face ID signature from a paired phone; turning it off never does.
  on('POST', '/api/autonomy', ({ body, who }) => {
    const mode = body.mode === 'auto' ? 'auto' : body.mode === 'ask' ? 'ask' : null
    if (!mode) throw new UserError(say('http.modoInvalido'))
    if (mode === 'auto' && !(who.kind === 'desktop' && who.strong)) {
      const nonce = typeof body.nonce === 'string' ? body.nonce : ''
      const fresh = nonce && app.db.get('SELECT nonce FROM nonces WHERE nonce = ? AND expires_at > ?', nonce, now())
      if (fresh) app.db.run('DELETE FROM nonces WHERE nonce = ?', nonce)
      if (who.kind !== 'device' || !fresh || typeof body.signature !== 'string' || !who.publicKey || !verifyDeviceSignature(who.publicKey, autonomyMessage(nonce, mode), body.signature)) {
        throw new UserError(say('http.activarElModoAutomatico'), 403)
      }
    }
    app.db.setSetting('autonomy', mode)
    app.activity.add(app.agents.list().find((a) => a.role === 'main')?.id ?? '', 'settings', mode === 'auto' ? say('http.activasteElAutomatico') : say('http.volvisteAPreguntar'), {})
    bus.publish({ type: 'settings.updated' } as any)
    return settings()
  })
  const nonceHits = new Map<string, { n: number; at: number }>()
  on('POST', '/api/rules/nonce', ({ who }) => {
    const key = who.kind === 'device' ? who.deviceId : 'desktop'
    const ts = Date.now()
    const bucket = nonceHits.get(key)
    if (bucket && ts - bucket.at < 60_000) {
      if (bucket.n >= 30) throw new UserError(say('http.demasiadosIntentos'), 429)
      bucket.n++
    } else {
      nonceHits.set(key, { n: 1, at: ts })
    }
    const nonce = token(18)
    app.db.run('DELETE FROM nonces WHERE expires_at < ?', now())
    app.db.insert('nonces', { nonce, expires_at: new Date(ts + 5 * 60_000).toISOString() })
    return { nonce }
  })
  on('POST', '/api/rules', ({ body, who, req, prove }) => {
    if (!['allow', 'ask', 'deny'].includes(body.effect)) throw new UserError(say('http.efectoInvalido'))
    // `replaces`: moving a row of the Escalera. The new rule is created first and the old one goes in the same
    // step, under one proof: nothing is lost if Touch ID is cancelled, and nothing is left half-done.
    const replaced = typeof body.replaces === 'string' ? app.policy.rule(body.replaces) : undefined
    if (body.replaces && !replaced) throw new UserError(say('http.esaReglaYaNoExiste'), 409)
    // From a paired phone every «allow» is proven, whatever its category: a rule that lets Faro act unasked is never
    // made with the phone's token alone. The Mac is as it was: Touch ID for the strong categories, nothing for the rest.
    const widens = (body.effect === 'allow' && (STRONG_RULE_CATEGORIES.has(body.category ?? '*') || who.kind !== 'desktop')) || (!!replaced && app.policy.removingWidens(replaced))
    // The phone proves it with the rule's own signed message (below), or with the request's proof (api/proof.ts).
    if (widens && who.kind === 'device' && proofOf(body, req.headers).signature) prove()
    else if (widens && !(who.kind === 'desktop' && who.strong)) {
      const nonce = typeof body.nonce === 'string' ? body.nonce : ''
      const fresh = nonce && app.db.get('SELECT nonce FROM nonces WHERE nonce = ? AND expires_at > ?', nonce, now())
      if (fresh) app.db.run('DELETE FROM nonces WHERE nonce = ?', nonce)
      if (who.kind !== 'device' || !fresh || typeof body.signature !== 'string' || !who.publicKey || !verifyDeviceSignature(who.publicKey, ruleMessage(nonce, body), body.signature)) {
        throw new UserError(body.effect === 'allow' ? 'Permitir esto sin preguntar requiere Face ID / Touch ID' : 'Quitar una regla de «Preguntar» o «Nunca» requiere Face ID / Touch ID', 403)
      }
    }
    return app.db.tx(() => {
      const rule = app.policy.addRule({ agentId: body.agentId ?? null, category: body.category ?? '*', tool: body.tool ?? '*', conditions: body.conditions ?? {}, effect: body.effect, note: body.note ?? '', expiresAt: body.expiresAt ?? null })
      if (replaced && replaced.id !== rule.id) app.policy.deleteRule(replaced.id)
      return rule
    })
  })
  // Removing a «Preguntar» or «Nunca» lets agents do more: Touch ID on the Mac (the main process sends the strong
  // token) or a Face ID signature over a one-time nonce and the rule ids from a paired phone (POST /api/rules/delete).
  const deleteRules = (ids: string[], who: Principal, proof: { nonce?: unknown; signature?: unknown } = {}) => {
    const rules = ids.map((ruleId) => app.policy.rule(ruleId)).filter((r) => !!r)
    if (rules.some((r) => app.policy.removingWidens(r)) && !(who.kind === 'desktop' && who.strong)) {
      const nonce = typeof proof.nonce === 'string' ? proof.nonce : ''
      const fresh = nonce && app.db.get('SELECT nonce FROM nonces WHERE nonce = ? AND expires_at > ?', nonce, now())
      if (fresh) app.db.run('DELETE FROM nonces WHERE nonce = ?', nonce)
      if (who.kind !== 'device' || !fresh || typeof proof.signature !== 'string' || !who.publicKey || !verifyDeviceSignature(who.publicKey, ruleDeleteMessage(nonce, ids), proof.signature)) {
        throw new UserError(say('http.quitarUnaReglaDePreguntarO'), 403)
      }
    }
    for (const r of rules) app.policy.deleteRule(r.id)
    return { ok: true, deleted: rules.length }
  }
  on('DELETE', '/api/rules/:id', ({ params, who }) => deleteRules([params.id!], who))
  // Her standing instructions («a mi mamá sin preguntar», «los correos de trabajo enséñamelos siempre»): what the
  // agents read in «Cómo lo quiere tu persona», for her to see and remove (gate/preferences.ts).
  on('GET', '/api/preferences', () => app.preferences.all())
  // Removing one is hers from anywhere, as it is when she says it in the chat.
  on('DELETE', '/api/preferences/:id', ({ params }) => {
    return { ok: true, removed: !!app.preferences.remove(params.id!) }
  })
  on('POST', '/api/rules/delete', ({ body, who }) => {
    const ids = Array.isArray(body.ids) ? body.ids.filter((x: unknown) => typeof x === 'string').slice(0, 200) : []
    if (!ids.length) throw new UserError(say('http.indicaQueReglasQuitar'))
    return deleteRules(ids, who, body)
  })

  // ── Pause & privacy (trust) ──
  // Pausing stops what is running now; while paused nothing new starts (see Runtime.isPaused).
  // Pausing and resuming are hers from anywhere, as plain requests.
  on('POST', '/api/pause', ({ body }) => {
    const paused = !!body.paused
    if (paused !== app.runtime.isPaused()) {
      app.db.setSetting('paused', paused)
      if (paused) for (const c of app.runtime.running()) app.runtime.stop(c)
      // A routine the pause cut after it had acted goes on now where it was, before anything due could start it over.
      else app.runtime.resumeHeld()
      // The activity event also tells every other screen (Mac, iPhone) to refresh the pause state.
      app.activity.add(null, 'pause', paused ? say('http.pusisteEnPausa') : say('http.volvioATrabajar'), { paused })
    }
    return { paused }
  })
  // Everything Faro keeps of her, in one file: a phone proves it is her (the proof travels in two headers).
  on('GET', '/api/export', ({ prove }) => {
    prove()
    return new Streamed(exportChunks(app))
  })
  // Erasing needs the typed phrase and the strongest proof each device has: Touch ID in the Mac app (through
  // the main process), or a Face ID signature over a one-time nonce from /api/rules/nonce on the phone.
  on('POST', '/api/erase', async ({ body, who }) => {
    if (!erasePhraseOk(body.confirm)) throw new UserError(say('http.escribeErasePhrasePara', { ERASE_PHRASE: erasePhrase() }))
    if (who.kind === 'desktop') {
      if (!who.strong) throw new UserError(say('http.borrarTodoRequiereTouchId'), 403)
    } else {
      const nonce = typeof body.nonce === 'string' ? body.nonce : ''
      const fresh = nonce && app.db.get('SELECT nonce FROM nonces WHERE nonce = ? AND expires_at > ?', nonce, now())
      if (fresh) app.db.run('DELETE FROM nonces WHERE nonce = ?', nonce)
      if (!fresh || typeof body.signature !== 'string' || !who.publicKey || !verifyDeviceSignature(who.publicKey, eraseMessage(nonce), body.signature)) {
        throw new UserError(say('http.borrarTodoRequiereFaceId'), 403)
      }
    }
    // One complete list (gate/privacy.ts): tables, files, logs, backups, the agents' work folder and browsers.
    const erased = await eraseAll(app)
    return { ok: true, erased }
  })

  // ── Incognito ──
  // Nothing from this conversation is learned.
  // Once something was said in it, it stays that way for whoever asks: switching it off would keep, and let Faro
  // learn from, what she said believing it would not be kept.
  on('PUT', '/api/conversations/:id/incognito', async ({ params, body }) => {
    const conversation = app.conversations.get(params.id!)
    if (conversation.incognito && !body.on && app.db.get('SELECT 1 FROM messages WHERE conversation_id = ? LIMIT 1', conversation.id)) throw new UserError(say('http.incognitoSeQueda'), 409)
    app.conversations.update(params.id!, { incognito: !!body.on })
    // Existing browser windows must switch before another click or page navigation, not only at the next open.
    const browserPrivacy = await app.profiles.privateChanged(params.id!)
    return { ...app.conversations.get(params.id!), browserPrivacy }
  })

  // ── Tasks ──
  // (What a watch has seen is its own bookkeeping: her apps get whether it can look, not that.)
  on('GET', '/api/tasks', () => app.tasks.list().map(taskView))
  on('GET', '/api/tasks/:id', ({ params }) => taskView(app.tasks.get(params.id!)))
  // Removing a routine really stops it: a run of it in flight is stopped too and one waiting its turn never starts
  // (the row goes first, so the stopped run writes no next run and reports no failure).
  on('DELETE', '/api/tasks/:id', ({ params }) => {
    app.tasks.delete(params.id!)
    app.runtime.dropScheduled(params.id!)
    return { ok: true }
  })

  // ── Providers ──
  on('GET', '/api/providers', () => app.providers.list())
  // OpenRouter signs in through the browser: its own route, registered before the generic one below (the first
  // route registered wins, and «:id/connect» used to answer for it with «Introduce la clave…»).
  on('POST', '/api/providers/openrouter/connect', () => startOpenRouterAuth(Number(process.env.FARO_PORT ?? 47820)), { desktopOnly: true })
  // Where a provider's requests go (`baseUrl`) is where her conversations go: only the Mac points it elsewhere.
  // A key decides whose account her conversations run under, and switching a provider back on sends them there
  // again: from a phone, hers to prove. Disconnecting (`apiKey: null`) and switching one off stay free from anywhere.
  on('POST', '/api/providers/:id/connect', async ({ params, body, who, prove }) => {
    if (body.baseUrl !== undefined) macOnly(who)
    prove()
    return app.providers.connect(params.id!, proofBody(body))
  })
  on('PUT', '/api/providers/:id', async ({ params, body, who, prove }) => {
    if (body.baseUrl !== undefined) macOnly(who)
    // Switching it on is read as configure() reads it (any value but false), not only as `true`: 1 or 'yes' too.
    if (typeof body.apiKey === 'string' || (body.enabled !== undefined && body.enabled !== false)) prove()
    return app.providers.configure(params.id!, proofBody(body))
  })
  on('GET', '/api/providers/:id/models', async ({ params, query }) => app.providers.models(params.id!, query.get('refresh') === '1'))
  // The private form of a conversation for a provider's key (tools/provider-connect.ts opens it), or her button on a
  // key Faro fetched itself. Saving either is connecting with a key: from a phone, the same proof as «:id/connect» above.
  on('GET', '/api/provider-key', ({ query }) => ({ request: providerKeyRequest(app, query.get('conversation') ?? '') }))
  on('POST', '/api/provider-key/:id/save', ({ params, body, prove }) => {
    prove()
    return saveProviderKey(app, params.id!, proofBody(body))
  })
  on('POST', '/api/provider-key/:id/cancel', ({ params, body }) => cancelProviderKey(app, params.id!, body))

  // ── Vault & payments ──
  on('GET', '/api/vault', () => app.vault.list())
  on('GET', '/api/vault/create-requests', ({ query }) => listVaultCreates(app, query.get('conversation') ?? undefined))
  // The private form in the chat saves what POST /api/vault/logins saves: from a phone, with the same proof.
  on('POST', '/api/vault/create-requests/:id/save', ({ params, body, who, prove }) => {
    prove()
    // Without the proof: the form's own check takes exactly its fields and nothing else.
    return saveVaultCreate(app, params.id!, proofBody(body), who)
  })
  on('POST', '/api/vault/create-requests/:id/cancel', ({ params, body, who }) => cancelVaultCreate(app, params.id!, body, who))
  // A password or a card saved from a phone is something Faro can then use: the proof (the signature covers a hash
  // of the body, never the secret), and from a phone it is saved for the main agent only, whatever the body names.
  on('POST', '/api/vault/logins', async ({ body, who, prove }) => {
    prove()
    return app.vault.addLogin(who.kind === 'desktop' ? body : { ...body, agents: undefined })
  })
  on('POST', '/api/vault/cards', async ({ body, who, prove }) => {
    prove()
    return app.vault.addCard(who.kind === 'desktop' ? body : { ...body, agents: undefined })
  })
  // Editing a saved account (sites, username, authMethod, optional password rotation) requires Face ID proof on iPhone.
  // Like POST /api/vault/logins, a phone cannot grant access to additional agents (only the Mac widens agent grants).
  on('PATCH', '/api/vault/:id', async ({ params, body, who, prove }) => {
    prove()
    const clean = proofBody(body) as Record<string, unknown>
    if (who.kind !== 'desktop' && clean && typeof clean === 'object' && !Array.isArray(clean) && clean.agents !== undefined) {
      if (!Array.isArray(clean.agents) || clean.agents.some((a) => typeof a !== 'string')) throw new UserError(say('http.peticionNoValida'))
      const current = app.vault.get(params.id!)
      const existing = new Set(current.agents)
      if (clean.agents.some((a) => !existing.has(a))) throw new UserError(say('http.soloDesdeLaMac'), 403)
    }
    return app.vault.updateLogin(params.id!, clean)
  })
  // Quién usó qué y cuándo (services/vault.ts, recordUse): sin valores, solo el rastro.
  on('GET', '/api/vault/uses', ({ query }) => app.vault.uses(query.get('item') ?? undefined, intParam(query.get('limit'), 50, 1, 200)))
  on('DELETE', '/api/vault/:id', async ({ params, prove }) => {
    prove()
    await app.vault.remove(params.id!)
    return { ok: true }
  })
  on('GET', '/api/ledger', () => app.vault.ledger())

  // ── Notifications ──
  // Notices reach every device the same way (see services/notices.ts and ui/src/api/notifications.ts).
  const noticeIds = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length < 100).slice(0, 200) : [])
  // A notice about her devices and connections («Nuevo dispositivo…», «…se conectó desde otro equipo»: kind
  // `connector`, no agent) is how she learns that a phone she does not know was paired. A phone never marks it read
  // or seen (the new phone itself could, before she looks): it leaves her Mac only when the Mac says so.
  const SYSTEM_NOTICE = "kind = 'connector' AND agent_id IS NULL"
  const markable = (ids: string[], who: Principal) => (who.kind === 'desktop' ? ids : ids.filter((n) => !app.db.get(`SELECT 1 FROM notifications WHERE id = ? AND ${SYSTEM_NOTICE}`, n)))
  // Shown in the app on one device (or opened there): the others drop it and do not show it again.
  on('POST', '/api/notifications/seen', ({ body, who }) => {
    // A notice that arrived while she was away from the Mac was not seen there, whatever its window shows (Faro left in
    // front, a conversation left open): her phone keeps it until she opens it somewhere. Opening it (`read`) always counts.
    const away = who.kind === 'desktop' && body.read !== true && !pushService(app).macInUse()
    const ids = away ? [] : markable(noticeIds(body.ids), who)
    app.notifications.markSeen(ids)
    if (body.read === true && ids.length) app.notifications.markRead(ids)
    return { ok: true }
  })
  on('GET', '/api/notifications/summary', () => noticeSummary(app))
  on('PUT', '/api/notifications/device', ({ body, who }) => {
    const entry = reportNoticePermission(app, who, body.permission)
    if (!entry) throw new UserError(say('http.estadoDePermisoInvalido'))
    return entry
  })

  // ── Devices & pairing ──
  on('GET', '/api/devices', () => auth.devices())
  // This device as the server sees it: a phone asks before it forgets its pairing after a refused socket.
  on('GET', '/api/devices/me', ({ who }) => (who.kind === 'device' ? { kind: 'device', ...auth.devices().find((d) => d.id === who.deviceId) } : { kind: 'desktop' }))
  on('DELETE', '/api/devices/:id', ({ params }) => {
    auth.revoke(params.id!)
    // The copies of faro.db still trust this phone: they are replaced, so a restore does not let it back in.
    app.backups.refreshSoon()
    return { ok: true }
  }, { desktopOnly: true })
  // A phone that disconnects itself also stops being trusted, so no forgotten token stays valid.
  on('POST', '/api/devices/me/forget', ({ who }) => {
    if (who.kind === 'device') {
      auth.revoke(who.deviceId)
      app.backups.refreshSoon()
    }
    return { ok: true }
  })
  // The Mac says which code it shows: 'tailscale' (the default) is redeemed only through faro-tsnet, 'direct' (the
  // Simulator on this Mac) locally.
  on('POST', '/api/pair/start', ({ body }) => ({ ...auth.startPairing(body.mode === 'direct' ? 'direct' : 'tailscale'), network: network.get() }), { desktopOnly: true })
  // Over the tailnet every request arrives from the local proxy; faro-tsnet names the real peer, and only its proxy
  // key makes that name trustworthy (auth.pairingPeer), so a local process cannot dodge the limiter by varying it.
  // A new device is announced on the Mac, with the way to remove it (Ajustes › Conexiones): no extra step to pair.
  on('POST', '/api/pair/complete', ({ body, req }) => {
    const paired = auth.completePairing(body, auth.pairingCaller(req))
    const d = paired.device
    app.notifications.send({
      agentId: null,
      kind: 'connector',
      // Always rings: a device she did not pair is the one notice that must not wait for the day's budget.
      urgency: 'high',
      title: say('http.nuevoDispositivoName', { name: d.name }),
      body: say('http.vSiNoFuisteTuRevocaloEn', { v: d.node ? say('http.emparejadoRedPrivada', { node: d.node }) : say('http.emparejadoMac') }),
    })
    return { ...paired, calendarStoreId: internalCalendar(app).changes().storeId }
  }, { open: true })

  // ── MCP ──
  // Phones see what is connected, not how: arguments and URLs can carry tokens.
  // `tools`: each action with the name the chat sees (`qualified`), so steps say «Usó Exa», never a slug.
  const mcpActions = (serverId: string) =>
    app.mcp
      .tools()
      .filter((t) => t.serverId === serverId)
      .map((t) => ({ qualified: t.qualified, name: t.name, readOnly: t.readOnly && t.name !== 'proton_mail_read' }))
  // …and never the sign-in address: it carries the one-time `state` that ties the provider's answer to this Mac,
  // and signing in to a connection is done at the Mac.
  const mcpServers = (who: Principal) =>
    who.kind === 'desktop'
      ? app.mcp.servers()
      : app.mcp.servers().map((s) => {
          let url = s.url
          try {
            url = s.url ? new URL(s.url).origin : null
          } catch {
            url = null
          }
          return { ...s, url, args: [], command: s.command ? s.command.split('/').pop() ?? null : null, authUrl: null }
        })
  on('GET', '/api/mcp', ({ who }) => mcpServers(who).map((s) => ({ ...s, tools: mcpActions(s.id) })))
  // The provider's sign-in page sends the browser here. No token: the one-time state ties it to the request.
  on(
    'GET',
    '/api/mcp/oauth/callback',
    async ({ query }) => {
      const error = query.get('error')
      if (error) return resultPage(say('http.pageNoSeConecto'), query.get('error_description') ?? error, false)
      try {
        const name = await app.mcp.finishOAuth(query.get('state') ?? '', query.get('code') ?? '')
        return resultPage(say('http.pageNameConectado', { name }), say('http.pageCierraEstaPestana'), true)
      } catch (e: any) {
        return resultPage(say('http.pageNoSeConecto'), e.message ?? 'Error', false)
      }
    },
    { open: true },
  )
  on('GET', '/api/providers/openrouter/model', () => app.db.setting('openrouter.model', { model: 'deepseek/deepseek-chat', free: false }))
  on(
    'GET',
    '/api/providers/openrouter/callback',
    async ({ query }) => {
      try {
        const key = await finishOpenRouterAuth(query.get('s') ?? '', query.get('code') ?? '')
        await app.providers.configure('openrouter', { apiKey: key, enabled: true })
        const pick = await pickOpenRouterModel(key)
        app.db.setSetting('openrouter.model', pick)
        return resultPage(say('http.pageNameConectado', { name: 'OpenRouter' }), pick.free ? say('http.pageOpenrouterGratis') : say('http.pageFaroYaPuedePensar'), true)
      } catch (e: any) {
        return resultPage(say('http.pageNoSeConecto'), e.message ?? 'Error', false)
      }
    },
    { open: true },
  )
  // «Entrar con Google» for Gemini (providers/google-oauth.ts): her own OAuth client, typed on the Mac only. The
  // client secret travels in the body of this one request and goes to the Keychain when the sign-in completes.
  on('POST', '/api/providers/google/signin', ({ body }) => app.providers.google.start(Number(process.env.FARO_PORT ?? 47820), { clientId: body.clientId, clientSecret: body.clientSecret }), { desktopOnly: true })
  on('GET', '/api/providers/google/session', () => app.providers.google.session())
  on(
    'GET',
    GOOGLE_AUTH.callbackPath,
    async ({ query }) => {
      try {
        await app.providers.google.finish(query, async (accessToken, project) => {
          // Before the session is kept: can this account really use Gemini in that project?
          try {
            const list = await gemini.models({ baseUrl: gemini.defaultBaseUrl, extra: { accessToken, project } })
            if (!list.length) throw new UserError(say('googleOauth.sinAcceso', { why: 'sin modelos' }), 412)
          } catch (e: any) {
            if (e instanceof UserError) throw e
            const text = String(e?.message ?? '')
            if (/SERVICE_DISABLED|has not been used in project|is disabled/i.test(text)) throw new UserError(say('googleOauth.apiApagada'), 412)
            throw new UserError(say('googleOauth.sinAcceso', { why: e?.status ? `HTTP ${e.status}` : 'sin respuesta' }), 412)
          }
        })
        return resultPage(say('http.pageNameConectado', { name: 'Gemini' }), say('googleOauth.pageGemini'), true)
      } catch (e: any) {
        return resultPage(say('http.pageNoSeConecto'), e.message ?? 'Error', false)
      }
    },
    { open: true },
  )
  // «Iniciar sesión con ChatGPT» comes back here: the program requires exactly http://127.0.0.1:<port>/auth/callback.
  // No token: the one-time state ties it to the request that started it (providers/chatgpt-oauth.ts).
  on(
    'GET',
    '/auth/callback',
    async ({ query }) => {
      try {
        const r = await app.providers.chatgpt.finish(query)
        return r.planUsage
          ? resultPage(say('http.pageNameConectado', { name: 'ChatGPT' }), say('http.pageChatgptPlan'), true)
          : resultPage(say('http.pageFaltaUnPermiso'), say('http.pageChatgptSinPlan'), false)
      } catch (e: any) {
        return resultPage(say('http.pageNoSeConecto'), e.message ?? 'Error', false)
      }
    },
    { open: true },
  )
  on('POST', '/api/mcp/:id/connect', async ({ params, who }) => {
    await app.mcp.connect(params.id!)
    return mcpServers(who).find((s) => s.id === params.id)
  }, { desktopOnly: true })
  on('POST', '/api/mcp', async ({ body }) => {
    if (typeof body.name !== 'string') throw new UserError(say('http.ponleUnNombreALaConexion'))
    return app.mcp.add(body)
  }, { desktopOnly: true })
  on('PATCH', '/api/mcp/:id', async ({ params, body, who }) => {
    // Pausing is hers from anywhere; resuming a connection, only from the Mac (like connecting it).
    if (body.enabled && who.kind !== 'desktop') throw new UserError(say('http.soloDesdeLaMac'), 403)
    await app.mcp.setEnabled(params.id!, !!body.enabled)
    return mcpServers(who)
  })
  on('DELETE', '/api/mcp/:id', async ({ params }) => {
    await app.mcp.remove(params.id!)
    return { ok: true }
  }, { desktopOnly: true })

  for (const r of protonRoutes(app)) on(r.method, r.path, r.handler, r) // Proton setup sheet: /api/connectors/proton/*

  for (const r of readerRoutes(app)) on(r.method, r.path, r.handler as Handler) // Faro's reader: /api/reader/…
  for (const r of agentRoutes(app)) on(r.method, r.path, r.handler as Handler) // Grants between agents: /api/grants
  for (const r of computerRoutes(app)) on(r.method, r.path, r.handler as Handler)
  if (guestSocket()) for (const r of guestDesktopRoutes(app)) on(r.method, r.path, r.handler as Handler)
  for (const r of passExtensionRoutes(app)) on(r.method, r.path, r.handler as Handler)
  for (const r of browserRoutes(app)) on(r.method, r.path, r.handler as Handler) // The live view: /api/browser/…
  for (const r of handoffRoutes(app)) on(r.method, r.path, r.handler as Handler) // Active handoffs: /api/handoffs/*
  for (const r of pushRoutes(app, auth)) on(r.method, r.path, r.handler as Handler, r) // Notices outside the app: /api/push/… (services/push.ts)

  function match(method: string, path: string): { route: Route; params: Record<string, string> } | undefined {
    const parts = path.split('/').filter(Boolean)
    for (const route of routes) {
      if (route.method !== method || route.parts.length !== parts.length) continue
      const params: Record<string, string> = {}
      let ok = true
      for (let i = 0; i < parts.length; i++) {
        const p = route.parts[i]!
        if (p.startsWith(':')) {
          try {
            params[p.slice(1)] = decodeURIComponent(parts[i]!)
          } catch {
            throw new UserError(say('http.rutaInvalida'))
          }
        } else if (p !== parts[i]) {
          ok = false
          break
        }
      }
      if (ok) return { route, params }
    }
    return undefined
  }

  auth.onNotice = (title, body) => void app.notifications.send({ agentId: null, kind: 'connector', urgency: 'high', title, body })

  /**
   * Writes JSON text as it is produced, waiting for the client to take what was sent. When the text fails half way the
   * connection is cut, never closed as if it were complete: a half-written file must not read as the whole one.
   */
  async function sendStreamed(res: ServerResponse, streamed: Streamed) {
    const chunks = streamed.chunks[Symbol.asyncIterator]()
    // The first piece is read before the answer starts: a failure there is a plain error answer, not a cut connection.
    let next = await chunks.next()
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    try {
      for (; !next.done; next = await chunks.next()) {
        if (res.destroyed) return void (await chunks.return?.())
        if (!res.write(next.value)) {
          await new Promise<void>((resolve) => {
            // Whichever comes first, the other listener goes: one more of them per page would pile up on the response.
            const done = () => { res.off('drain', done); res.off('close', done); resolve() }
            res.once('drain', done)
            res.once('close', done)
          })
        }
      }
      res.end()
    } catch (e: any) {
      log.error('streamed answer failed:', e?.message ?? e)
      res.destroy()
    }
  }

  /**
   * A file Faro handed her, from the disk a piece at a time: whole (200), or the one stretch a player asks for (Range:
   * 206, or 416 past its end), which is how a video plays and is scrubbed without coming down whole. A video or a
   * sound goes with its own type, so it plays in the chat; anything else as bytes no page would render. Opened as a
   * page of its own, nothing in it runs or loads; never kept in a disk cache (deleting the chat takes it away).
   */
  async function serveFile(req: IncomingMessage, res: ServerResponse, file: { fd: number; size: number; media?: string }) {
    let stream: ReturnType<typeof createReadStream> | undefined
    try {
      const headers = { 'content-type': file.media ?? 'application/octet-stream', 'accept-ranges': 'bytes', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" }
      const range = byteRange(req.headers.range, file.size)
      if (range === 'unsatisfiable') return void res.writeHead(416, { ...headers, 'content-range': `bytes */${file.size}` }).end()
      const [start, end] = range ?? [0, file.size - 1]
      res.writeHead(range ? 206 : 200, { ...headers, 'content-length': Math.max(0, end - start + 1), ...(range ? { 'content-range': `bytes ${start}-${end}/${file.size}` } : {}) })
      if (req.method === 'HEAD' || end < start) return void res.end()
      // From the descriptor opened and checked (never the name again), which the stream closes when it ends. A player
      // that moves elsewhere drops the connection: the read stops with it.
      stream = createReadStream('', { fd: file.fd, start, end, autoClose: true })
      await pipeline(stream, res).catch(() => res.destroy())
    } finally {
      if (!stream) closeSync(file.fd)
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body ?? null))
    }
    // A request target that is not a URL («//», «http://[») is answered, like any other bad request: thrown from
    // here it would reject this handler, and the socket would wait for an answer that never comes.
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://faro.local')
    } catch {
      return send(400, { error: say('http.rutaInvalida') })
    }
    // A Host other than this machine's loopback is a web page that rebound its name to 127.0.0.1.
    if (!hostAllowed(req.headers.host)) return send(421, { error: 'Host no permitido' })
    // Only Faro's own apps may read responses from a browser context; the token is still what authorizes.
    const origin = req.headers.origin
    const allowedOrigin = origin && (ALLOWED_ORIGINS.has(origin) || auth.isWindowOrigin(req))
    if (allowedOrigin) {
      res.setHeader('access-control-allow-origin', origin)
      res.setHeader('vary', 'origin')
      res.setHeader('access-control-allow-headers', `authorization, content-type, x-faro-strong, ${PROOF_NONCE_HEADER}, ${PROOF_SIGNATURE_HEADER}`)
      res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
      // Every call of the apps carries Authorization, so each is preflighted; the browsers' default of 5 s makes most of
      // them pay a second round trip (over the tailnet on the phone). WebKit honours up to 10 minutes.
      res.setHeader('access-control-max-age', '600')
    }
    if (req.method === 'OPTIONS') return res.writeHead(allowedOrigin ? 204 : 403).end()
    try {
      // X-Faro-Tailnet-* headers without faro-tsnet's proxy key: a local process posing as a tailnet peer.
      if (auth.via(req).kind === 'forged') return send(403, { error: 'Petición de la red privada no válida' })
      const found = match(req.method ?? 'GET', url.pathname)
      if (!found) return send(404, { error: 'No encontrado' })
      // Any web page the person visits can send a "simple" cross-origin POST to 127.0.0.1 (text/plain, no
      // preflight). Open routes that take a body only accept JSON, which needs a preflight that CORS refuses.
      if (found.route.open && req.method !== 'GET' && !/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) return send(415, { error: 'Solo JSON' })
      // …and a sandboxed iframe (Origin "null") does pass that preflight: only the iPhone app redeems codes.
      if (found.route.open && req.method !== 'GET' && origin !== undefined && !mobileOrigins.has(origin)) return send(403, { error: 'Origen no permitido' })
      // A video or a sound played in the chat comes with the address made for it instead of the header (Auth.mediaToken).
      const fileRoute = (req.method === 'GET' || req.method === 'HEAD') && found.route.parts.join('/') === 'api/files/:id'
      const checked = found.route.open
        ? { who: { kind: 'desktop', strong: false } as Principal }
        : fileRoute && !Auth.bearer(req) && url.searchParams.has('mt')
          ? auth.checkMediaToken(url.searchParams.get('mt'), found.params.id!, auth.via(req))
          : auth.authenticate(req)
      const who = checked.who
      // `code` tells a phone whether to forget its pairing ('revoked', 'expired') or just try again later.
      if (!who) return send(401, { error: REFUSAL_TEXT[checked.why ?? 'unknown'], code: checked.why ?? 'unknown' })
      if (found.route.desktopOnly && who.kind !== 'desktop') return send(403, { error: 'Solo desde la app de la Mac' })
      if (url.pathname.startsWith('/api/media/')) {
        const file = app.conversations.readImage(found.params.id!)
        if (!file) return send(404, { error: 'No encontrado' })
        // Bytes of a picture and nothing else: never read as another kind than the one kept with it, and, opened as a
        // page of its own, nothing in it runs or loads. Never kept in the window's disk cache: deleting the chat, the
        // end of an incognito chat and «Borrar todo» take the picture away for good (the app holds it in memory).
        res.writeHead(200, { 'content-type': file.mime, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" })
        return res.end(file.data)
      }
      if (fileRoute) {
        const file = app.conversations.sharedFile(found.params.id!)
        if (!file) return send(404, { error: say('http.archivoYaNoEsta') })
        return await serveFile(req, res, file)
      }
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method ?? '') ? await readBody(req, found.route.open ? MAX_OPEN_BODY : MAX_BODY) : {}
      // One proof per request, bound to this method, this path and this body (api/proof.ts).
      const prove = proverFor(app.db, who, { method: req.method ?? 'GET', path: url.pathname, body, headers: req.headers })
      let result: unknown
      try {
        result = await found.route.handler({ req, res, params: found.params, query: url.searchParams, body, who, prove })
      } finally {
        // A number that was presented is gone, whether or not this route asked for it: a signed request that
        // needed no proof when it was sent cannot be kept and sent again later, when it would.
        spendProof(app.db, body, req.headers)
      }
      if (result instanceof Streamed) return await sendStreamed(res, result)
      if (result instanceof Raw) {
        res.writeHead(200, { 'content-type': result.mime, 'content-length': result.data.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        return res.end(result.data)
      }
      send(200, result ?? { ok: true })
    } catch (e: any) {
      const status = e instanceof UserError ? e.status : e?.name === 'ProviderError' || e?.retryable !== undefined ? 502 : 500
      if (status >= 500) log.error(req.method, url.pathname, e)
      // Validation errors belong to the client. An unexpected exception remains a server failure, with its
      // details in the local log rather than an internal property name (or secret) sent back to the app.
      send(status, { error: status === 500 ? say('http.errorInterno') : (e?.message ?? 'Error'),
        ...(e instanceof UserError && e.code ? { code: e.code } : {}) })
    }
  }

  // The routes as declared, for the test that checks the Mac-only ones refuse a phone.
  return Object.assign(handle, { routes: () => routes.map((r) => ({ method: r.method, path: `/${r.parts.join('/')}`, open: !!r.open, desktopOnly: !!r.desktopOnly })) })
}
