import { closeSync, constants, createReadStream, createWriteStream, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, type Stats } from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { pipeline } from 'node:stream/promises'
import { randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { defineTool, obj, str, num, bool, ToolError, type Tool, type ToolContext, type ToolResult } from './types.ts'
import type { Action } from '../gate/policy.ts'
import { normalizeDomain } from '../gate/policy.ts'
import { amountsOn, approvedTotalShown, finalTotalMatches, pageTotal } from '../gate/payment-total.ts'
import { isAppName, sameService, siteCovers } from '../services/sites.ts'
import { sleep, truncate } from '../util.ts'
import { Vault, type CardSecret } from '../services/vault.ts'
import { cardNote, custodyNote, pickCredential } from './cofre-notes.ts'
import { fromIncognito } from './incognito.ts'
import { jarFor } from '../services/profiles.ts'
import { assertPublicUrl } from './netguard.ts'
import { detectSecret } from '../memory/memory.ts'
import { agentWorkDir, faroClosed, protectedPaths, realPath, within, workRoot } from './seatbelt.ts'
import { EFFECT_WEIGHT, effectNote, effectParams, readEffect, readPurpose, withRetryVerification, type Effect } from './effects.ts'
import { checkOutboundUrl, codeHost, knownSite, nameFitsEnding, personGave, rememberHandoff, rememberOpened, siteOf, urlOrigin } from './provenance.ts'
import { autoMode, channelCode, checkHandoff, CODE_REFUSED, givenSecret, HANDOFF_MOTIVO, HIDDEN, secretMayBeTyped, showsMoney } from './whole-mac.ts'
import { assertNotMasked, asTyped, CURSOR, cursorLost, noteTyped, rememberMasked, startsOver, typedByAgent, typedSoFar } from './masked-secrets.ts'
import { codeIsFrom, codeJustWritten, codeSent, herCodeIn, isMoneyCode, noteCodeWritten, noteHerCodes, webChannel } from './her-codes.ts'
import { guardBatchStep } from '../agents/step-guards.ts'
import { clearHandoffNotices, handoffThread } from '../services/handoff.ts'
import { ControlRefusal } from '../services/bridge.ts'
import { language, say } from '../i18n/index.ts'
import { awaitAutomaticChallenge, requireVerification, verificationAction, clearVerification, verificationNote, verificationBlocked, beginVerification, finishVerification, observeVerification, requireVerificationHandoff, retryRejectedVerification, verificationRejection, verificationRejectionNote, VerificationRejected } from '../services/browser-verification.ts'
import { knownChallengeMark } from '../../../shared/verification-providers.ts'
import { vaultHost } from '../../../shared/vault-hosts.ts'
import { challengeOutcomeText, type ChallengeLease } from '../../../shared/challenge-session.ts'
import { UPLOAD_MAX_BYTES, UPLOAD_MAX_WORDS } from '../../../shared/upload.ts'
import { CHAT_MARK, OWNER_MARK, UPLOAD_COPY_KEEP_MS, dropUploadCopies, uploadRoot } from './upload-copies.ts'
import { closeCodeWait, codesAllowed, keepGivenCode, noteCodeUsed, openCodeWait, takeGivenCode, withoutCodesPut } from '../services/codes.ts'
import { awaitCode, CODE_FROM, noCodeYet, waitSeconds } from './code-finder.ts'
import { asksForCode } from '../../../shared/code-given.ts'

/*
 * The internal browser: a Chromium in the desktop app with its own persistent cookie jar (separate from the
 * person's Chrome). Each conversation drives its own window. Pages are untrusted content. What a click, a key
 * or a submit does is what the agent declares (`efecto` and `para_que`, tools/effects.ts): it reads the page and
 * tells an email's subject from a pay button; the card shows its sentence next to the element's real label.
 * Secrets are only written into fields of the right kind on the right site, and are never read back. In «Automático»
 * a password or a code she wrote in the conversation goes into its field the same way (the desktop's `fill`), never
 * one the agent made up; and a one-time code Faro read in her Mensajes or her mail goes into a one-time-code field
 * (her-codes.ts), never into a password's.
 */

const REF_RE = /^(f\d{1,2}:)?e\d+$/
/** Keys that only move around the page. Anything else (Enter, Space…) may press a focused button. */
const NAV_KEYS = new Set(['Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End'])

interface Described {
  ref: string
  role: string
  tag: string
  type?: string
  autocomplete?: string
  passwordField?: boolean
  label: string
  submit: boolean
  formAction?: string
  sensitive: boolean
  /** The field takes a one-time code: a sensitive one that is not a password's or a card's, or a one-line input the page calls a code's (desktop/src/agent-page.ts isCode, codeNamed). */
  code?: boolean
  /** A file input, or a control that stands for one. */
  file?: boolean
  /** The desktop says a click on it chooses something (a checkbox, radio or option, itself or behind its label). */
  choice?: boolean
  /** Every name the desktop read on the control. */
  names?: string[]
  documentId?: string
  url: string
  frameUrl?: string
  frameUrls?: string[]
}

function domainOf(url: string | undefined) {
  try {
    return url ? normalizeDomain(new URL(url).hostname) : undefined
  } catch {
    return undefined
  }
}

function checkRef(ref: unknown): string {
  const r = String(ref ?? '')
  if (!REF_RE.test(r)) throw new ToolError('Referencia inválida: usa una [eN] de la última lectura de la página')
  return r
}

async function currentUrl(ctx: ToolContext): Promise<string> {
  const snap = await ctx.app.bridge.call<{ url: string }>('location', { sessionKey: ctx.conversationId, ...(ctx.browserNoReopen ? { noReopen: true } : {}) })
  return snap.url
}

/**
 * The page a secret may be written into: served over HTTPS, so the password or card does not cross the network
 * in clear text (plain http only for this Mac's own test pages, which agents cannot open anyway).
 */
async function secureUrl(ctx: ToolContext): Promise<string> {
  const url = await currentUrl(ctx)
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new ToolError('No hay una página abierta')
  }
  const loopback = u.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)
  if (u.protocol !== 'https:' && !loopback) throw new ToolError('Esta página no usa una conexión segura (https): no relleno contraseñas ni tarjetas aquí.')
  return url
}

/** The element a ref names. Its label is the page's words: on a password manager it is read like the page (it goes on her card and into what the agent is told). */
async function describeRef(ctx: ToolContext, ref: unknown): Promise<Described> {
  const d = await ctx.app.bridge.call<Described>('describe', { sessionKey: ctx.conversationId, ref: checkRef(ref) }, { signal: ctx.signal })
  return d?.label && vaultHost(d.url) ? { ...d, label: hideLines(d.label, { conversationId: ctx.conversationId, exact: new Set(await captioned(ctx, d.url)) }) } : d
}

/**
 * The agent's own browser profile in the desktop app (services/profiles.ts): cookies, storage and cache no other
 * agent sees. The agent that was main when profiles were split keeps the old shared one as its own, so its sign-ins
 * survive; that binding is stored once and does not follow the role.
 */
function jar(ctx: ToolContext): { agentId: string; legacy: boolean } {
  return jarFor(ctx.app.db, ctx.agent.id, ctx.app.agents.main()?.id)
}
/**
 * What `open` tells the desktop about the profile: whose it is and, in an incognito chat, that what the pages leave in it
 * (cache, cookies and storage of sites the profile did not know) goes when the chat ends (desktop/src/incognito-traces.ts).
 * Only the conversation's own flag: the desktop keeps the traces under the conversation and the server says which are
 * still there (services/profiles.ts forgetIncognito).
 */
export function openJar(ctx: ToolContext): { agentId: string; legacy: boolean; incognito?: true } {
  let incognito = false
  try {
    incognito = !!ctx.app.conversations?.get(ctx.conversationId).incognito
  } catch {}
  return { ...jar(ctx), ...(incognito ? { incognito: true as const } : {}) }
}
/**
 * What a page may put in a line that says where the agent is: its address and its title are the page's own (it sets
 * them, a hash or a pushState can make an address megabytes long) and every step prints that line, so only an absurd
 * size is cut, and the cut says so. The address keeps its start, with its host, and the mark is glued to it so the
 * line still reads as one address (provenance reads the host from it); every decision (a password manager's host, the
 * site) is taken from the whole address, never from this line.
 */
const SHOWN_ADDRESS = 8000
const SHOWN_TITLE = 1000
const cutAddress = (url: string) => (url?.length > SHOWN_ADDRESS ? `${url.slice(0, SHOWN_ADDRESS)}…[cortada: ${url.length} caracteres]` : url)
const cutTitle = (title: string) => (title?.length > SHOWN_TITLE ? `${title.slice(0, SHOWN_TITLE)}…` : title)
/**
 * The site the browser reported in a step (set by page(), read by located()): the page's own words, a title or an
 * option that reads «Ahora en: …», never stand for it.
 */
const stepSite = new AsyncLocalStorage<{ origin?: string }>()
/** The line that says which page a reading is of (a title is hidden where it must be before it is cut: the tail of a secret could be left too short to look like one). */
const page = (r: { url: string; title: string }) => {
  const step = stepSite.getStore()
  if (step) {
    try {
      const u = new URL(r.url)
      if (u.protocol === 'https:' || u.protocol === 'http:') step.origin = u.origin
    } catch {}
  }
  return `Ahora en: ${cutTitle(hideVaultSecrets(r.url, r.title ?? '')) || '(sin título)'} — ${cutAddress(r.url)}`
}
/**
 * A click the browser could only make by script (an element with no reachable point, a frame whose point cannot be
 * mapped): many pages ignore those, so the agent is told, and what to try if nothing moved.
 */
const scriptedNote = (r: { trusted?: boolean }) =>
  r?.trusted === false ? '\n(Ojo: no pude pulsarlo con un clic de verdad y lo pulsé por script; algunas páginas ignoran esos clics. Si nada cambió, haz una captura y pulsa por x/y.)' : ''
/** What was under the point of a click by coordinates (the page's own words, read like the page): did it hit? */
const underNote = (ctx: ToolContext, r: { url: string; under?: string }) => {
  const under = underWords(ctx, r, 80)
  return under ? `\n(Bajo ese punto había: ${under}. Si no es lo que querías pulsar, haz otra captura y apunta de nuevo.)` : ''
}
/** Those words in one line, hidden first and cut after: cut first, the tail of a secret could be left too short to look like one. */
function underWords(ctx: ToolContext, r: { url?: string; under?: string }, max: number): string {
  return hideVaultSecrets(r?.url ?? '', String(r?.under ?? '').replace(/\s+/g, ' ').trim(), ctx.conversationId).slice(0, max)
}

const browserOpen = defineTool<{ url: string }>({
  name: 'browser_open',
  group: 'browser',
  description: 'Abre una URL en tu navegador interno, con las sesiones que tu persona ya abrió, y devuelve la página leída con sus referencias [eN].',
  parameters: obj({ url: str('URL completa') }, ['url']),
  describe: (a, ctx) => {
    // After untrusted content, only an address that came from outside as it is (tools/provenance.ts): one the agent
    // puts together could carry the person's data to that site. Refused with what to do instead, never asked.
    if (!ctx.app.collaboration?.authorizesBrowserUrl(ctx, a.url, true)) checkOutboundUrl(ctx, a.url, 'browser_open')
    return { tool: 'browser_open', category: 'browser', tier: 0, title: say('browserTools.abrirUrl', { url: a.url }), details: {}, domain: domainOf(a.url) }
  },
  async run(a, ctx) {
    // This Mac is never opened.
    await assertPublicUrl(a.url)
    // Opened before anything untrusted was read, or named by the person: a site she knows (browser_handoff).
    const clean = !ctx.tainted || urlOrigin(ctx, a.url) === 'person'
    const r = await ctx.app.bridge.call<{ url: string; title: string }>('open', { sessionKey: ctx.conversationId, url: a.url, ...openJar(ctx) }, { signal: ctx.signal })
    rememberOpened(ctx, a.url, clean)
    const loading = (r as { loading?: boolean })?.loading ? ' (todavía carga algo, pero ya se puede leer)' : ''
    // The first reading comes with it: one step instead of open → read. A page that opened on an automatic challenge
    // («Just a moment…», nothing to press) is given the moment it takes to pass by itself before it is called blocked.
    const read = await readPage(ctx, { full: true })
    const snap = read && (await awaitAutomaticChallenge(ctx, read, () => readPage(ctx, { full: true })))
    if (!snap) return { content: `${page(r)}${loading}`, tainted: true }
    const verification = verificationNote(ctx, snap)
    return { content: `${verification.note}${googleNote(snap)}${snapshotText(snap, false, ctx.conversationId).replace(/^[^\n]*/, (first) => `${first}${loading}`)}`, outcome: verification.outcome, effect: 'none', next: verification.next, tainted: true, ...(verification.endTurn ? { endTurn: true } : {}) }
  },
})

export interface Snapshot {
  url: string
  documentId?: string
  title: string
  text?: string
  elements?: string
  diff?: string
  unchanged?: boolean
  /** The text is the part around the view (the page is longer). */
  textWindow?: boolean
  /** Elements left out because they did not fit, above and below the view. */
  omitted?: { up: number; down: number }
  /** Where the view is on a page taller than the window. */
  scroll?: { y: number; height: number; view: number }
  /** The page still shows nothing (an app loading). */
  loading?: boolean
  /** What the page said in a dialog since the last reading (answered by the desktop: desktop/src/agent-browser.ts). */
  dialogs?: { kind: string; text: string }[]
  /** The window had been closed (for being idle, or by its own page) and was opened again on this page. */
  reopened?: string
  /** With `reopened`: the window had been closed by its own page, not for being idle. */
  closedByPage?: boolean
  /** Its own site says this document is a human-verification challenge: the desktop did not read it. */
  challenge?: string
  /** The verification providers whose frames are in such a page, by host. */
  frameHosts?: string[]
  /** This page is a pop-up (a hidden window of its own) and `opener` is the site whose page opened it, as the desktop says. */
  popup?: { opener?: string }
  /** The pop-up that was in front closed: this is the page that opened it, again. Said once. */
  popupClosed?: boolean
  /** This page asked for a pop-up at an address Faro does not open. Said once. */
  popupRefused?: boolean
  /** On a password manager: what the whole page says under a secret's own caption (`captioned`), for this reading to hide wherever it says it. Never shown. */
  captioned?: string[]
}

/**
 * What happened to the page besides its content: dialogs it showed, a window opened again, a pop-up that came in front
 * or went. Untrusted page words; a pop-up's opener is a host as the browser says it, never the page's own account.
 */
function pageNotes(r: Pick<Snapshot, 'dialogs' | 'reopened' | 'closedByPage' | 'popup' | 'popupClosed' | 'popupRefused'>): string {
  const out: string[] = []
  if (r.popup) {
    const host = typeof r.popup.opener === 'string' && /^[a-z0-9.-]{1,253}$/i.test(r.popup.opener) ? r.popup.opener : ''
    out.push(
      `Esto es una ventana emergente que abrió ${host || 'la página en la que estabas'} (así abren los sitios «Entrar con Google», un pago con otro servicio…): lo que lees y lo que pulsas ahora es esta ventana, no la página que la abrió, y las credenciales que valen aquí son las de este sitio. ` +
        'Cuando termine o se cierre vuelves sola a esa página, que tendrás que leer otra vez; browser_back la cierra si no hay adónde volver dentro de ella.',
    )
  }
  if (r.popupClosed) out.push('La ventana emergente se cerró: estás otra vez en la página que la abrió, que puede haber cambiado (por ejemplo, con la sesión ya iniciada).')
  if (r.popupRefused) out.push('La página quiso abrir una ventana emergente en una dirección que Faro no abre (de este Mac o de su red local) y no se abrió: sigues en la misma página.')
  if (r.reopened) out.push(`Reabrí la página donde estabas (${r.closedByPage === true ? 'la propia página había cerrado tu ventana' : 'tu ventana se había cerrado tras un rato sin usarla'}): lo que no estaba guardado en el sitio se perdió.`)
  for (const d of r.dialogs ?? []) {
    const t = String(d.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
    if (d.kind === 'confirm') out.push(`La página preguntó «${t}» y acepté.`)
    else if (d.kind === 'prompt') out.push(`La página pidió un dato («${t}») y no lo di; si hace falta, escríbelo en un campo de la página.`)
    else out.push(`La página dijo: «${t}».`)
  }
  return out.length ? `\n${out.join('\n')}` : ''
}

/** Where the view is: «pantalla 2 de 7». */
function position(s: NonNullable<Snapshot['scroll']>): string {
  const total = Math.max(1, Math.ceil(s.height / Math.max(1, s.view)))
  const at = s.y + s.view >= s.height - 2 ? total : Math.min(total, Math.floor(s.y / Math.max(1, s.view)) + 1)
  return `Vista: pantalla ${at} de ${total}${at >= total ? ' (el final)' : ''}.`
}

/*
 * Password managers (shared/vault-hosts.ts): a password revealed there is for her eyes, never for the model (nor the
 * chat, nor its provider). Their pages stay open to the agent; what it reads of them goes through two rules.
 *  - By structure: the value of every form field, and whatever follows a word that names a secret, whatever it looks
 *    like (a word, a phrase, four digits): on its line, and, when the line is a caption, every line under it down to
 *    the caption of something that is no secret («Usuario», «Sitio web») or to the next element. A password under a
 *    line that says how strong it is, a history of them under their dates, a phrase a word to a line, a note.
 *  - By shape, for what no caption announces: a run of digits, a token with letters and digits or signs, the path of
 *    a web address.
 * Only a whole e-mail address or a whole host stays readable among those. What was hidden is remembered for the
 * conversation (masked-secrets.ts): the agent may not type it later.
 */

const MASK = '•••••• (oculta: la ve tu persona)'
/** Whole words among `words` (es/en), wherever a text says them. */
const wordsOf = (words: string) => new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${words})(?![\p{L}\p{N}])`, 'giu')
/** Words that name a secret (es/en), in one place. «PIN» only in capitals: «Pin» is also what pins an entry. */
const SECRET_LABEL = wordsOf(
  String.raw`contrase[ñn]as?|passwords?|passphrases?|passcodes?|claves?|llaves?|keys?|pin|cvv2?|cvc2?|c[oó]digos?|codes?|totp|otp|2fa|mfa|secret[oa]?s?|tokens?|` +
    String.raw`recovery|recuperaci[oó]n|backups?|respaldos?|respuestas?|answers?|frases?|phrases?|semillas?|seeds?|mnem[oó]nic[oa]s?|mnemonics?|historial(?:es)?|history|` +
    String.raw`notas?|notes?|wi-?fi|ocult[oa]s?|hidden|privad[oa]s?|private|n[uú]mero de (?:la )?tarjeta|card number`,
)
/** Among them, the ones that announce several lines: a phrase a word to a line, a note, a history, a list of codes. */
const SEVERAL = wordsOf(String.raw`frases?|phrases?|semillas?|seeds?|mnem[oó]nic[oa]s?|mnemonics?|recovery|recuperaci[oó]n|backups?|respaldos?|historial(?:es)?|history|notas?|notes?|c[oó]digos|codes|claves|llaves|keys`)
/** The small words between two of those in a caption («Código de recuperación», «2FA and recovery», «Email or username»). */
const JOINING = wordsOf('de|del|la|el|los|las|y|o|of|the|and|or')
/** Words of the caption of what is no secret (es/en): where what stands under a secret's caption ends. */
const PLAIN_LABEL = wordsOf(
  String.raw`usuari[oa]s?|usernames?|users?|e-?mails?|correos?|electr[oó]nicos?|sitios?|webs?|websites?|urls?|uris?|direcci[oó]n|direcciones|address(?:es)?|t[ií]tulos?|titles?|` +
    String.raw`nombres?|names?|cread[oa]s?|creaci[oó]n|created|modificad[oa]s?|modificaci[oó]n|modified|editad[oa]s?|edited|actualizad[oa]s?|updated|[uú]ltim[oa]s?|last|uso|used|` +
    String.raw`carpetas?|folders?|etiquetas?|tags?|tipos?|types?|categor[ií]as?|category|categories|b[oó]vedas?|vaults?|titular(?:es)?|cardholders?|caducidad|vencimiento|` +
    String.raw`expir(?:y|es|ation)|fechas?|dates?|propietari[oa]s?|owners?|tel[eé]fonos?|phones?|alias|adjuntos?|attachments?`,
)
/** What a button beside a secret says it does (es/en): the page's own word, never a value of hers. */
const BUTTON_WORD = wordsOf('copiar|copiado|copy|copied|mostrar|show|ocultar|hide|ver|view|revelar|reveal|editar|edit|generar|generate|compartir|share|eliminar|borrar|delete|guardar|save|cancelar|cancel|cerrar|close|abrir|open')
/** What may be a revealed password by its shape: 8+ characters with a letter and a digit or a sign. */
const SECRET_SHAPE = /^(?=.*\p{L})(?=.*[\p{N}!#$%&*+=?@^_~-]).{8,}$/u
/** Three digits or more, in groups a space or a hyphen apart: a card, a code, a PIN. */
const DIGIT_RUN = /\d(?:[\s-]?\d){2,}/g
const WORDY = /[\p{L}\p{N}]/u
/** A value the page itself draws hidden («••••••••», «***»). */
const DRAWN_HIDDEN = /[•●*]{3}/

const HOST = String.raw`(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+`
/** A whole e-mail address, and nothing else. */
const WHOLE_EMAIL = new RegExp(String.raw`^[\p{L}\p{N}._%+-]+@${HOST}[a-z]{2,24}$`, 'iu')
/** A host the way sites write theirs (lower case, a common ending, a port if it has one), and what follows it. */
const HOST_AND_REST = new RegExp(String.raw`^(${HOST}(?:com|net|org|me|es|io|co|app|dev|eu|uk|us|de|fr|it|pt|nl|ch|mx|ar|cl|pe|br|ca|ai|tv|info|edu|gov|xyz|cat)(?::\d{1,5})?)([/?#].*)?$`)
/** This Mac or a numbered host, as a web address names them. */
const LOCAL_HOST = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?$/
/** The full stop or comma a sentence puts after a word. */
const SENTENCE_END = /[.,;:]$/
/** A line of a reading that is an element: what comes before its role, the role, the rest. */
const ELEMENT_LINE = /^(\s*(?:[+~-] )?(?:\(marco [^)\s]*\) )?\[(?:f\d{1,2}:)?(?:e\d+|frame)\] )(\S+)(.*)$/
/** A block of text a diff or a search quotes: its lead, the page's words, the closing mark. */
const QUOTED_TEXT = /^(\s*(?:[+~-] )?(?:\(marco [^)\s]*\) )?(?:\[(?:f\d{1,2}:)?e\d+\] )?texto: «)(.*)(»)$/

/** A line of a reading that names a button, a link or another thing to press (not a field, a heading or a region). */
const CONTROL_ROLE = /^(?:button|link|tab|menuitem\w*|option|treeitem|generic-clickable)$/

/** One reading's hiding: whose it is, and the values that stood under a secret's own caption (hidden wherever else the reading says them). */
interface Hiding {
  conversationId?: string
  exact: Set<string>
  /** The names of the things to press this reading lists: a caption that is one of them is the page's own control (a menu's «Contraseñas»). */
  controls?: Set<string>
}

/** The names of the buttons, links and other things to press that the elements of a reading list. */
function controlNames(elements = ''): Set<string> {
  const names = new Set<string>()
  for (const line of elements.split('\n')) {
    const element = line.match(ELEMENT_LINE)
    const name = element && CONTROL_ROLE.test(element[2]!) ? element[3]!.match(/^ "([^"]*)"/)?.[1] : undefined
    if (name) names.add(name)
  }
  return names
}

/** A line that is only words among `labels` and the small words between them, with a capital or a digit in it: a caption. All in lower case it may as well be a word of a phrase. */
const captionOf = (line: string, labels: RegExp) => /[\p{Lu}\p{N}]/u.test(line) && WORDY.test(line.replace(JOINING, '')) && !WORDY.test(line.replace(labels, '').replace(JOINING, ''))
/** A line that is only what a button says («Copiar», «Mostrar contraseña»). */
const buttonLine = (line: string) => WORDY.test(line.replace(SECRET_LABEL, '').replace(JOINING, '')) && !WORDY.test(line.replace(BUTTON_WORD, '').replace(SECRET_LABEL, '').replace(JOINING, ''))

/** The first word of `line` that names a secret, and where it ends. The mask's own «oculta» is Faro's word, not the page's. */
function secretLabel(line: string): { start: number; end: number } | undefined {
  for (const m of line.matchAll(SECRET_LABEL)) {
    if ((m[0].toLowerCase() === 'pin' && m[0] !== 'PIN') || line.startsWith(MASK, m.index - MASK.indexOf('oculta'))) continue
    return { start: m.index, end: m.index + m[0].length }
  }
  return undefined
}

/** A token as it stands without the quotes or brackets around it and the sentence's full stop. */
const bare = (token: string) => token.replace(/^[("'«[{<¿¡]+/, '').replace(/[)"'»\]}>.,;:]+$/, '')
/** Closed allowlist of hyphenated UI terms (never an open regex that could exempt diceware passphrases like horse-staple). */
const UI_HYPHEN_TERMS = new Set([
  'two-factor', 'multi-factor', 'single-sign', 'sign-in', 'sign-out', 'sign-up',
  'log-in', 'log-out', 'auto-fill', 'auto-save', 'auto-lock', 'pass-key', 'one-time',
  'read-only', 'built-in', 'end-to-end', 'in-app', 'up-to-date', 'co-owner', 'sub-domain',
])
const isUiHyphenTerm = (s: string) => UI_HYPHEN_TERMS.has(s.toLowerCase())
/** Password-manager UI badges, dates and chrome words that may appear under/beside a caption without being a secret value. */
const VAULT_UI_DATE = /^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{4}|\d{1,2}:\d{2}(?::\d{2})?)$/
const VAULT_UI_CHROME = /^(?:(?:very\s+)?(?:weak|fair|medium|good|strong|vulnerable|compromised|reused|excellent)|(?:muy\s+)?(?:d[eé]bil|media|buena|fuerte|segura|vulnerable|comprometida|reutilizada)|enabled|disabled|active|inactive|optional|none|empty|copied|saved|hidden|shown|manager|strength|generator|health|settings|login|signin|sign-?in|sign-?out|log-?out|auto-?fill|two-?factor|activad[oa]|desactivad[oa]|opcional|ningun[oa]|vac[ií][oa]|copiad[oa]|guardad[oa]|hoy|ayer|today|yesterday|just now|hace \d+ \w+|\d+ \w+ ago)$/i
/** Plain field captions whose ordinary values (search queries, titles, folder names) must not poison masked-secret detection unless they look like a secret. */
const PLAIN_FIELD_NAME = /^(?:buscar|search|filtrar|filter|t[ií]tulo|title|nombre|name|carpeta|folder|etiqueta|tag)$/i

function isVaultUiNoise(value: string, told = false): boolean {
  const clean = bare(value).replace(/\s+/g, ' ').trim()
  if (!clean) return true
  if (buttonLine(clean)) return true
  if (!told && (VAULT_UI_DATE.test(clean) || VAULT_UI_CHROME.test(clean))) return true
  return false
}

/** A value hidden from the model: kept for its conversation in the forms it may be typed in. */
function hidden(value: string, h: Hiding, exact = false, told = false) {
  if (value.includes('••••••')) return
  const uiNoise = isVaultUiNoise(value, told)
  if (exact && !uiNoise && value.length >= 3 && !secretLabel(value)) h.exact.add(value)
  if (!h.conversationId || uiNoise) return
  const forms = new Set([value, value.replace(SENTENCE_END, ''), bare(value)])
  // A code or a card written in groups is typed with or without what parts them.
  for (const form of [...forms]) if (/^\d[\d\s-]*\d$/.test(form)) forms.add(form.replace(/[\s-]/g, ''))
  for (const form of forms) if (form && !isVaultUiNoise(form, told)) rememberMasked(h.conversationId, form)
}

/**
 * A whole e-mail address or a whole host (with its scheme and port, never a path or a query): what says where things
 * are, not what they are. The token has to be one of those from end to end (a full stop or a comma after it is the
 * sentence's): a password that merely has an «@» or a «.com» inside is still a password.
 */
function namesAPlace(token: string): boolean {
  const t = token.replace(SENTENCE_END, '')
  if (WHOLE_EMAIL.test(t)) return true
  const host = t.replace(/^https?:\/\//, '').replace(/\/$/, '')
  const named = host.match(HOST_AND_REST)
  return LOCAL_HOST.test(host) || (!!named && !named[2])
}

/** Whether a URL path/query carries secret-like material (tokens, queries, long/mixed segments) vs banal routes (/login, /settings, /u/0). */
function secretLikePath(pathWithSep: string): boolean {
  const tail = pathWithSep.slice(1)
  if (!tail) return false
  if (/[?=#&]/.test(pathWithSep)) return true
  if (/\d{6,}/.test(tail)) return true
  if (tail.length >= 16) return true
  return tail.split('/').some((seg) => seg.length >= 8 && SECRET_SHAPE.test(seg) && !isUiHyphenTerm(seg))
}

/** A web address with a path or a query: its host stays, the rest may be a link that carries a secret. */
function hidePath(token: string, h: Hiding): string | undefined {
  const m = token.match(/^(https?:\/\/)?(.*)$/)!
  // Without its scheme only a name with a known ending is an address: «127.0.0.1:5006/x» alone is digits.
  const parts = m[2]!.match(HOST_AND_REST) ?? (m[1] ? m[2]!.match(/^((?:localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?)([/?#].*)$/) : null)
  if (!parts?.[2]) return undefined
  if (secretLikePath(parts[2])) {
    hidden(token, h)
    hidden(parts[2].slice(1), h)
  }
  return `${m[1] ?? ''}${parts[1]}${parts[2][0]}${MASK}`
}

/** One token between spaces, by its shape. Never split at a quote or a bracket: hidden whole or not at all. */
function hideToken(token: string, h: Hiding, digits: boolean): string {
  const inner = bare(token)
  if (namesAPlace(token) || namesAPlace(inner)) return token
  const path = hidePath(token, h)
  if (path) return path
  // Explicit hyphenated UI terms («two-factor», «sign-out», «auto-fill») are not secrets by shape; diceware passphrases still are.
  if (!digits && isUiHyphenTerm(inner)) return token
  // «(e-mail)» is a short word in brackets, not eight characters of a password.
  if (!digits && (!SECRET_SHAPE.test(token) || (inner.length < 8 && !/\p{N}/u.test(inner)))) return token
  // A year or a count is hidden like any run of digits, but six digits or more is what a code or a card has.
  if (!digits || /\p{L}/u.test(token) || token.replace(/\D/g, '').length >= 6) hidden(token, h)
  return MASK
}

/** A stretch of text with no caption in it, by shape: runs of digits (with the tokens they are part of), then each token. */
function hideShapes(text: string, h: Hiding): string {
  const spans: [number, number][] = []
  for (const m of text.matchAll(DIGIT_RUN)) {
    let from = m.index
    let to = m.index + m[0].length
    while (from > 0 && !/\s/.test(text[from - 1]!)) from--
    while (to < text.length && !/\s/.test(text[to]!)) to++
    const last = spans.at(-1)
    if (last && from <= last[1]) last[1] = Math.max(last[1], to)
    else spans.push([from, to])
  }
  const tokens = (s: string) => s.split(/(\s+)/).map((t) => (t && !/^\s+$/.test(t) ? hideToken(t, h, false) : t)).join('')
  let out = ''
  let at = 0
  for (const [from, to] of spans) {
    const run = text.slice(from, to)
    out += tokens(text.slice(at, from))
    if (/\s/.test(run)) {
      if (/\p{L}/u.test(run) || run.replace(/\D/g, '').length >= 6) hidden(run, h)
      out += MASK
    } else out += hideToken(run, h, true)
    at = to
  }
  return out + tokens(text.slice(at))
}

/**
 * One line of the page's words. What follows the first word that names a secret is hidden to the end of the line.
 * `caption`: the line announces a value under it, as a field's caption does: 'exact' when it is only words that name
 * a secret («Contraseña», «Código de recuperación», «Password history»), 'near' when it is a few words around one
 * («Código de seguridad», «Copiar contraseña», «Security answer»).
 */
function hideWords(line: string, h: Hiding): { text: string; caption?: 'exact' | 'near' } {
  const label = secretLabel(line)
  if (!label) return { text: hideShapes(line, h) }
  const rest = line.slice(label.end)
  const gap = rest.match(/^[\s:=]*/)![0]
  const value = rest.slice(gap.length).trimEnd()
  const short = line.trim().split(/\s+/).length <= 5
  const told = /[:=]/.test(gap)
  // What a caption says after its first word («Código 2FA», «Clave secreta», «Código de recuperación») names the
  // secret too: it is not its value.
  let after = value
  for (let more = secretLabel(after); more && !WORDY.test(after.slice(0, more.start).replace(JOINING, '')); more = secretLabel(after)) after = after.slice(more.end)
  if (!WORDY.test(value) || (!told && !WORDY.test(after))) {
    const only = !WORDY.test(line.replace(SECRET_LABEL, '').replace(JOINING, ''))
    return { text: hideShapes(line, h), caption: only ? 'exact' : short ? 'near' : undefined }
  }
  hidden(value, h, told, told)
  if (after !== value) hidden(after.replace(/^[^\p{L}\p{N}]+/u, ''), h, false, told)
  return { text: `${hideShapes(line.slice(0, label.end), h)}${gap}${MASK}`, caption: short && !told ? 'near' : undefined }
}

/** A form field's value: always hidden, whatever its shape, unless it is plainly an address or what the agent itself typed there. */
function hideField(value: string, h: Hiding, secret: boolean, plainField = false): string {
  if (!WORDY.test(value) || value.includes('••••••')) return value
  if (!secret && (namesAPlace(value) || (!!h.conversationId && typedByAgent(h.conversationId, value)))) return value
  // Plainly non-secret metadata fields (Title, Search, Folder) still mask visually, but only remember values that look secret-like.
  const looksSecret = SECRET_SHAPE.test(value) && !isUiHyphenTerm(bare(value))
  const hasLongDigits = /\d(?:[\s-]?\d){5,}/.test(value)
  if (secret || (!plainField && value.length >= 4) || looksSecret || hasLongDigits) hidden(value, h, secret, secret)
  return MASK
}

/** An element's line: its ref and role as they are; its name, its value and whatever else of the page it quotes, hidden like the page. */
function hideElement(lead: string, role: string, rest: string, h: Hiding): string {
  // A frame's own line and the hint of a nameless icon are Faro's words (a host as Chromium names it, a class name).
  if (role.startsWith('(marco')) return lead + role + rest
  let secret = false
  let plainField = false
  const parts = rest.split('"')
  return (
    lead +
    role +
    parts
      .map((part, i) => {
        if (i % 2 === 0) {
          const hint = part.match(/^ \(sin nombre(?:; pista: [a-z ]*)?\)/)?.[0] ?? ''
          return hint + hideShapes(part.slice(hint.length), h)
        }
        if (parts[i - 1]!.endsWith(' value=')) return hideField(part, h, secret, plainField)
        // A field named after a secret holds one, whatever its value looks like.
        if (i === 1) {
          secret = !!secretLabel(part)
          plainField = !secret && (captionOf(part, PLAIN_LABEL) || PLAIN_FIELD_NAME.test(part.trim()))
        }
        return hideWords(part, h).text
      })
      .join('"')
  )
}

/** `value` hidden wherever `line` says it as words of its own, not inside a longer word. */
function hideSaid(line: string, value: string): string {
  let out = ''
  let at = 0
  for (let i = line.indexOf(value); i >= 0; i = line.indexOf(value, i + value.length)) {
    if ((WORDY.test(line[i - 1] ?? '') && WORDY.test(value[0]!)) || (WORDY.test(line[i + value.length] ?? '') && WORDY.test(value.at(-1)!))) continue
    out += line.slice(at, i) + MASK
    at = i + value.length
  }
  return out + line.slice(at)
}

/**
 * What stands under a secret's caption, line after line. `first`: its first line is still to come (the one that was
 * always hidden). `whole`: a field's own caption, so every line under it is kept as a secret's value: not typed later,
 * hidden wherever else the reading says it. Under a caption that is only near one, or that is also a button or a link
 * of the page (a menu's «Contraseñas», with the list of her entries under it), that is so for the first line alone:
 * the rest is hidden where it stands, and the entries keep their names in the elements. `several`: the caption
 * announces several lines (SEVERAL): a line of one word under it is one of them («Title» in a phrase, «Usuario» in
 * a note), never the next caption.
 */
interface Under {
  exact: boolean
  whole: boolean
  first: boolean
  several: boolean
}

/** Whether `line` is the caption that ends what stands under another: of a secret of its own, or of something that is none. */
const nextCaption = (line: string, under: Under) => !(under.several && !/\s/.test(line.trim())) && ((!!secretLabel(line) && captionOf(line, SECRET_LABEL)) || captionOf(line, PLAIN_LABEL))

/** Every line of a part of a reading (its text, its elements, a diff, what a search found), as the model may read it. */
function hideLines(text: string, h: Hiding): string {
  // What stood under a secret's caption elsewhere in this reading, said again here (an element whose whole name is the value).
  const also = [...h.exact].sort((a, b) => b.length - a.length)
  let under: Under | undefined
  const lines = text
    .split('\n')
    .map((raw) => {
      const line = also.reduce(hideSaid, raw)
      const quoted = line.match(QUOTED_TEXT)
      const element = !quoted && line.match(ELEMENT_LINE)
      // An element, or a block a search quotes, is a thing of its own: nothing above it is its caption.
      if (element || quoted) under = undefined
      if (quoted) return quoted[1] + hideWords(quoted[2]!, h).text + quoted[3]
      if (element) return hideElement(element[1]!, element[2]!, element[3]!, h)
      if (!WORDY.test(line)) {
        // A value the page draws hidden is the value: what comes after it may be the next caption.
        if (under && DRAWN_HIDDEN.test(line)) under.first = false
        return line
      }
      // Under a caption, down to the next one: of another secret, or of something that is none. The line right under
      // it is its value whatever it says («Password» is a password too).
      if (under && (under.first || !nextCaption(line, under))) {
        if (line.includes('••••••')) {
          under.first = false
          return hideWords(line, h).text
        }
        // What a button says is hidden here like the rest (it could be the value), and is no one's secret anywhere else.
        if (!buttonLine(line)) {
          if (under.first || under.whole) {
            const trimmed = line.trim()
            // The first line is the value whatever it looks like (a date, «segura»); only one after it may be the
            // manager's own badge or date (isVaultUiNoise).
            hidden(trimmed, h, under.exact, under.first)
            if (/\s/.test(trimmed)) hideShapes(trimmed, h)
          }
          under.first = false
        }
        return line.match(/^\s*/)![0] + MASK
      }
      const read = hideWords(line, h)
      under = read.caption && { exact: read.caption === 'exact', whole: read.caption === 'exact' && !h.controls?.has(line.replace(/\s+/g, ' ').trim()), first: true, several: line.search(SEVERAL) >= 0 }
      return read.text
    })
  // And what this very part put under a caption, in its other lines (the same value drawn twice, once without one).
  const learned = [...h.exact].filter((value) => !also.includes(value)).sort((a, b) => b.length - a.length)
  return (learned.length ? lines.map((line) => learned.reduce(hideSaid, line)) : lines).join('\n')
}

/**
 * On a password manager, hides what may be a secret before the model reads the page's words. With a conversation,
 * what was hidden is remembered there: the agent may not type it later (masked-secrets.ts).
 */
export function hideVaultSecrets(url: string, text: string, conversationId?: string): string {
  return vaultHost(url) ? hideLines(text, { conversationId, exact: new Set() }) : text
}

/** Chromium's own error page: the address did not load (no network, a refused connection, a name that does not exist). */
const loadFailed = (r: Pick<Snapshot, 'url'>) => /^chrome-error:/i.test(r.url ?? '')
const LOAD_FAILED = 'La página no cargó: el navegador muestra su página de error (sin conexión, el sitio no responde o la dirección no existe). No está cargando: vuelve a abrir la dirección con browser_open para reintentarlo, o abre otra.'

/**
 * A reading as the model may have it: on a password manager, every part of it that is the page's words (its title,
 * its text, its elements, a diff, what it said in a dialog) with what may be a secret hidden.
 */
function readable(raw: Snapshot, conversationId?: string): Snapshot {
  if (!vaultHost(raw.url)) return raw
  const h: Hiding = { conversationId, exact: new Set(raw.captioned), controls: controlNames(raw.elements) }
  const hide = <T extends string | undefined>(s: T) => (s == null ? s : (hideLines(s, h) as T))
  // The text first: it has each secret under its own caption, and what it hides there is hidden in the rest too.
  const text = hide(raw.text)
  return { ...raw, text, elements: hide(raw.elements), diff: hide(raw.diff), title: hide(raw.title ?? ''), dialogs: raw.dialogs?.map((d) => ({ ...d, text: hide(String(d.text ?? '')) })) }
}

/** The page as the model reads it: changes since the last read when there are few, else the whole outline. */
export function snapshotText(raw: Snapshot, fullText = false, conversationId?: string): string {
  // Her mail as a web page: a code it shows is hers, and with no sender a page could be told by, nobody's to ask for.
  if (conversationId && webChannel(raw.url)) noteHerCodes(conversationId, [raw.text, raw.diff, raw.elements].join('\n'), { mail: undefined })
  const r = readable(raw, conversationId)
  // A verification page is not read: what is known of it from the outside is all there is to say.
  if (knownChallengeMark(r.challenge)) {
    const hosts = (r.frameHosts ?? []).filter((h) => typeof h === 'string' && /^[a-z0-9.-]{1,253}$/i.test(h)).slice(0, 6)
    return `${page(r)}${pageNotes(r)}\n\nEs una página de verificación humana de Cloudflare (lo dice el propio sitio): Faro no la lee ni actúa en ella.${hosts.length ? ` Marcos de verificación: ${hosts.join(', ')}.` : ''}`
  }
  // Nothing to read on the browser's error page, and nothing is on its way: said as what it is, every time.
  if (loadFailed(r)) return `${page(r)}${pageNotes(r)}\n\n${LOAD_FAILED}`
  if (r.unchanged) return `${page(r)}${pageNotes(r)}\n\nSin cambios desde la última lectura.`
  if (r.diff) return `${page(r)}${pageNotes(r)}\n\n## Cambios (+ nuevo, ~ cambió, - ya no está)\n${truncate(r.diff, 9000)}`
  const notes: string[] = []
  if (r.loading) notes.push('La página aún no muestra nada (está cargando). Espera un momento y vuelve a leerla; si sigue vacía, haz browser_screenshot.')
  if (r.scroll) notes.push(position(r.scroll))
  if (r.textWindow) notes.push('El texto es el de la zona visible; full_text: true da todo el de la página.')
  const om = r.omitted
  const more = om && (om.up || om.down) ? `\n… y ${[om.up ? `${om.up} más arriba` : '', om.down ? `${om.down} más abajo` : ''].filter(Boolean).join(' y ')} (fuera de la vista: desplázate con browser_scroll y vuelve a leer para verlos)` : ''
  return `${page(r)}${pageNotes(r)}${notes.length ? `\n${notes.join(' ')}` : ''}\n\n## Texto\n${truncate(r.text ?? '', fullText ? 20_000 : 6000)}\n\n## Elementos\n${truncate(r.elements ?? '', 12_000)}${more}`
}

/**
 * How the desktop ends a refusal that sends the agent to read the page again (desktop/src/agent-browser.ts): a
 * reference that names nothing now, an element the page does not let be pressed yet, a frame or a file field that
 * went away. Not the ones with no page to read (closed, or in her hands).
 */
const READ_AGAIN = / Léela otra vez con browser_snapshot(?: y usa las referencias nuevas)?\.|; vuelve a leer la página/
const NO_PAGE = /No hay una página abierta|tiene el control de este navegador/

/**
 * A step could not be done because the page is no longer as it was read: it re-drew itself, or moved on. The
 * refusal comes with the page as it is now and its new references, instead of sending the agent to read it: one
 * step, not two. (It used to happen often, in batches too: «No encuentro e2076: ya no está
 * en la página… Léela otra vez con browser_snapshot».) `said`: what the step answered. Unchanged when it is about
 * anything else, or when the page cannot be read now.
 */
export async function withPageNow(ctx: ToolContext, said: string): Promise<string> {
  if (!READ_AGAIN.test(said) || NO_PAGE.test(said)) return said
  const snap = await readPage(ctx, { full: true }).catch(() => undefined)
  // A verification page has its own way of being told (it ends the turn): the refusal stays as it was.
  if (!snap || verificationNote(ctx, snap).note) return said
  const refusal = said.replace(READ_AGAIN, (asked) => (asked.startsWith(';') ? '.' : ''))
  return `${refusal}\n\nEsta es la página ahora, con sus referencias nuevas:\n\n${googleNote(snap)}${snapshotText(snap, false, ctx.conversationId)}`
}

/**
 * The page now, as the desktop reads it after an action (a diff on the same page, all of it on a new one). A reading
 * that fails is an unknown result; one turned away because she took the window ends the step saying so, at once.
 */
async function readPage(ctx: ToolContext, opts: { full?: boolean } = {}): Promise<Snapshot | undefined> {
  const snap = await ctx.app.bridge.call<Snapshot>('snapshot', { sessionKey: ctx.conversationId, ...(opts.full ? { full: true } : {}), ...(ctx.browserNoReopen ? { noReopen: true } : {}) }, { signal: ctx.signal }).catch((e) => {
    if (e instanceof ControlRefusal) throw e
    return undefined
  })
  if (!snap?.url) return undefined
  return { ...snap, captioned: await captioned(ctx, snap.url, snap.elements) }
}

/**
 * On a password manager: what the whole page says under a secret's own caption. A reading shows the part of the
 * text near the view, and a search or an element's label quotes the page without its captions: with this, the value
 * of a secret is hidden there too (an element whose whole name is the password). Faro's own look at the page's text
 * (the desktop's `text`): none of it is given to the model. `elements`: the ones the reading at hand lists, for a
 * caption that is one of the page's own controls to be told from a field's (Under).
 */
async function captioned(ctx: ToolContext, url: string | undefined, elements?: string): Promise<string[]> {
  if (!vaultHost(url)) return []
  const h: Hiding = { conversationId: ctx.conversationId, exact: new Set(), controls: controlNames(elements) }
  const shown = await ctx.app.bridge.call<{ url?: string; text?: string }>('text', { sessionKey: ctx.conversationId, ...(ctx.browserNoReopen ? { noReopen: true } : {}) }, { signal: ctx.signal }).catch((e) => {
    if (e instanceof ControlRefusal) throw e
    return undefined
  })
  if (vaultHost(shown?.url)) hideLines(shown!.text ?? '', h)
  return [...h.exact]
}

/**
 * Google's «this browser or app may not be secure»: it does not let anyone sign in from an embedded browser, so a
 * handoff there is a dead end. Said at once, with what does work (docs/auditoria-ui/05 M9).
 */
const GOOGLE_BLOCK = /este navegador o (esta )?(app|aplicaci[oó]n) (pueden?|podr[ií]an?) no ser segur|this browser or app may not be secure|couldn.t sign you in/i
export function googleNote(s: Pick<Snapshot, 'url' | 'text' | 'diff'> | undefined): string {
  if (!s) return ''
  let google = false
  try {
    google = /(^|\.)google\.com$/i.test(new URL(s.url).hostname)
  } catch {}
  if (!google || !(GOOGLE_BLOCK.test(s.text ?? '') || GOOGLE_BLOCK.test(s.diff ?? '') || /\/signin\/rejected/.test(s.url))) return ''
  return 'Google no deja iniciar sesión desde el navegador de Faro. No le pases el control para esto: usa la conexión de Google (correo, calendario) o dile a tu persona que lo haga en su propio navegador.\n\n'
}

/** What the desktop answers to a step on the page: where it is now, and whether it had to undo a copy (copyNote). */
interface ViewReceipt { url: string; documentId?: string; documentChanged?: boolean }

function sameObservedView(receipt: ViewReceipt, reading: Pick<Snapshot, 'url' | 'documentId'>): boolean {
  // Older bridges omit both IDs. A partially identified document cannot corroborate the other observation.
  return !receipt.documentChanged && !!receipt.url && receipt.url === reading.url && receipt.documentId === reading.documentId
}

interface Stepped extends ViewReceipt {
  challenge?: string
  title: string
  copyUndone?: boolean
  /** The Mac's clipboard changed during the step (not on a password manager): the page's doing or hers, never its content. */
  clipboardChanged?: boolean
  /** Typed a key at a time, and the field did not show the text as expected afterwards: not written again. */
  unconfirmed?: boolean
  /** With `unconfirmed`: what the field holds instead (none on a password manager's page). */
  holds?: string
  /** What the page marks on the element it acted on all the same: aria-disabled, or a read-only field. */
  marked?: 'disabled' | 'readonly'
}

/** What the page marks on the element the step acted on all the same: the step was done, the page may not take it. */
const markedNote = (r: Pick<Stepped, 'marked'> | undefined, step: 'click' | 'type') => {
  const mark = r?.marked === 'disabled' ? 'desactivado (aria-disabled)' : r?.marked === 'readonly' ? 'de solo lectura' : ''
  return mark ? `\n(La página marca ${step === 'click' ? 'ese elemento' : 'ese campo'} como ${mark}: se ${step === 'click' ? 'pulsó' : 'escribió'} igualmente, y puede que la página no lo tenga en cuenta.)` : ''
}

/**
 * A step made a password manager's page copy something: the desktop put the Mac's clipboard back as it was
 * (desktop/src/agent-browser.ts uncopy), and the agent is told why what it «copied» is not there to paste.
 */
const copyNote = (r: Pick<Stepped, 'copyUndone' | 'clipboardChanged'> | undefined) =>
  r?.copyUndone
    ? '\n(Ese paso hizo que la página copiara algo al portapapeles. En un gestor de contraseñas la copia no está disponible para ti: el portapapeles quedó como estaba y no hay nada que pegar. Para entrar en un sitio usa la cuenta del Cofre (browser_fill_login); lo que haya que copiar de aquí lo copia tu persona (browser_handoff).)'
    : r?.clipboardChanged
      ? '\n(El portapapeles de la Mac cambió durante ese paso; no sé si fue la página.)'
      : ''

/**
 * What an action did, read right after it (docs/auditoria-ui/05 A3): the changes on the page, the whole new page
 * when it moved to another, or an explicit unknown result. An unchanged view never proves that a write did not happen.
 */
async function afterAction(ctx: ToolContext, r: Stepped, what: string, { prefix = '', suffix: after = '', viewObserved = false } = {}): Promise<ToolResult> {
  const suffix = after + copyNote(r)
  const snap: Snapshot | undefined = r?.challenge ? r : await readPage(ctx)
  const stale = r?.documentChanged || (viewObserved && (!snap || !sameObservedView(r, snap)))
  if (stale) prefix = ''
  // `effect` says what was reached, never success (docs/proactividad-v3.md §2): unknown = it may have been sent and
  // could not be checked, so the next step is to observe the state before repeating a write.
  if (!snap) return { content: `${prefix}${r?.url ? page(r) : ''}${suffix}\n\nNo pude leer el resultado. El input puede haberse enviado: comprueba el estado antes de repetir una escritura o probar otra vía.`, outcome: 'unverified', effect: 'unknown', next: 'observe', tainted: true }
  const verification = verificationNote(ctx, snap)
  if (verification.note) return { content: `${prefix}${verification.note}${snapshotText(snap, false, ctx.conversationId)}${suffix}`, outcome: verification.outcome, effect: verification.outcome === 'blocked' ? 'none' : 'unknown', next: verification.next, tainted: true, ...(verification.endTurn ? { endTurn: true } : {}) }
  if (stale) return { content: `${say('browserTools.observationPageChanged')}\n\n${snapshotText(snap, false, ctx.conversationId)}`, outcome: 'unverified', effect: 'unknown', next: 'observe', tainted: true }
  if (snap.loading) return { content: `${prefix}${googleNote(snap)}${snapshotText(snap, false, ctx.conversationId)}${suffix}${loadFailed(snap) ? '' : '\n\nLa página todavía carga. Espera o consulta el estado antes de repetir una escritura.'}`, outcome: 'unverified', effect: 'unknown', next: 'observe', tainted: true }
  // A measured viewport change or a text match can leave the accessibility outline identical.
  if (snap.unchanged && !snap.dialogs?.length && !viewObserved)
    return { content: `${prefix}${page(snap)}${pageNotes(snap)}${suffix}\n\nLa página no cambió ${what}. Esto no confirma que la acción fallara ni que terminara. Espera o consulta el estado; antes de repetir una escritura, usar otra tecla o cambiar de vía, comprueba si ya se realizó.`, outcome: 'unverified', effect: 'unknown', next: 'observe', tainted: true }
  return { content: `${prefix}${googleNote(snap)}${snapshotText(snap, false, ctx.conversationId)}${suffix}`, effect: 'observed', next: 'none', tainted: true }
}

/** Why a password manager's page is never pictured for the agent, and what it has instead (the desktop refuses the picture itself: agent-browser.ts). */
const NO_VAULT_PICTURE =
  'es la página de un gestor de contraseñas, y una contraseña a la vista llegaría en la imagen. Léela en texto con browser_snapshot o browser_find, donde los secretos van tapados, y pulsa por referencia [eN]: aquí no hay captura de la que tomar x/y. Lo que haya que mirar lo mira tu persona (browser_handoff).'

const browserSnapshot = defineTool<{ full_text?: boolean; full?: boolean; screenshot?: boolean }>({
  name: 'browser_snapshot',
  group: 'browser',
  description:
    'Lee la página como árbol de accesibilidad (texto y cada elemento con rol, nombre, estado y referencia [eN]) cuando la acción no trajo ya la lectura, o para la página entera. Una lectura sin cambios no confirma que una escritura funcionó.',
  parameters: obj({ full_text: bool('Todo el texto de la página (por defecto se resume)'), full: bool('La lectura completa aunque haya pocos cambios'), screenshot: bool('Adjuntar una captura (si el diseño importa)') }),
  describe: () => ({ tool: 'browser_snapshot', category: 'browser', tier: 0, title: say('browserTools.leerLaPagina'), details: {} }),
  async run(a, ctx) {
    const s = await ctx.app.bridge.call<any>('snapshot', { sessionKey: ctx.conversationId, fullText: !!a.full_text, full: !!a.full || !!a.full_text, screenshot: !!a.screenshot, ...(ctx.browserNoReopen ? { noReopen: true } : {}) }, { signal: ctx.signal })
    s.captioned = await captioned(ctx, s.url, s.elements)
    // The desktop takes no picture of a password manager; were one to come, it stops here. By where the picture says
    // it was taken, too: the page may have moved between the reading and the picture.
    const vault = vaultHost(s.url) || vaultHost(s.screenshot?.url)
    const images = s.screenshot && !vault ? [{ mime: s.screenshot.mime, data: s.screenshot.data }] : undefined
    const note = !a.screenshot ? '' : vault ? `\n\n(Sin captura: ${NO_VAULT_PICTURE})` : s.screenshot === null ? '\n\n(Sin captura: la página tiene datos del cofre.)' : s.screenshotError ? `\n\n(Sin captura: ${s.screenshotError})` : ''
    const verification = verificationNote(ctx, s)
    return { content: `${verification.note}${googleNote(s)}${snapshotText(s, !!a.full_text, ctx.conversationId)}${note}`, outcome: verification.outcome, effect: 'none', next: verification.next, images, tainted: true, ...(verification.endTurn ? { endTurn: true } : {}) }
  },
})

/** Amounts written on a page, in cents (gate/payment-total.ts). */
export { amountsOn }

/**
 * The final pay step happens only on a page that shows the total she authorized: a misread or a decoy («el total es
 * 25 USD» written on a 250 USD checkout) is caught by the page itself. Refused, never asked: a new authorization
 * for the real total goes through her rules and limits (and asks her, as money does).
 */
async function assertTotalShown(ctx: ToolContext, auth: { amountCents: number; currency: string; ruleId?: string | null }, domain: string | undefined) {
  let text = ''
  try {
    text = (await ctx.app.bridge.call<{ text?: string }>('text', { sessionKey: ctx.conversationId }, { signal: ctx.signal }))?.text ?? ''
  } catch (e) {
    // She holds the window: that is what the step says, never «the page does not show the total».
    if (e instanceof ControlRefusal) throw e
  }
  // Paid under a rule of hers, nobody looks at the total before it goes: the page's own total line must say that
  // amount in that currency, whatever kind of rule it is (a «Siempre» from before the store trust too: its
  // currency was otherwise only the model's word, and «50,00» in dollars passed a limit of 50 soles). With her
  // approval of this very payment she read the amount on the card (and the page's own total next to it): a page
  // that writes a final total must charge that amount; only a page with no total line (1‑Clic) is looked at for the
  // amount anywhere on it.
  if (auth.ruleId ? finalTotalMatches(text, auth.amountCents, auth.currency) : approvedTotalShown(text, auth.amountCents, auth.currency)) return
  let money = `${(auth.amountCents / 100).toFixed(2)} ${auth.currency}`
  try {
    money = new Intl.NumberFormat(language().locale, { style: 'currency', currency: auth.currency }).format(auth.amountCents / 100)
  } catch {}
  try {
    ctx.app.activity?.add(ctx.agent.id, 'blocked', say('browserTools.noPagueEnVLaPaginaNoMuestra', { v: domain ?? 'la tienda', money }))
  } catch {}
  throw new ToolError(
    `No pulso pagar: la página no muestra el total que se autorizó (${money}). Lee la página con browser_snapshot y busca el total final. ` +
      'Si es otro, pide una autorización nueva con payment_authorize por el total real; si no aparece en ninguna parte, no pagues y cuéntale a tu persona qué ves.',
  )
}

/**
 * The Action for a step on the page, from what the agent declares it does. Paying with an authorization already
 * given (payment_authorize) is that authorization's last step, on a page showing its total; paying without one
 * asks, as money always does.
 */
async function declaredAction(ctx: ToolContext, tool: string, effect: Effect, title: string, domain: string | undefined, details: Record<string, string>): Promise<Action> {
  const w = EFFECT_WEIGHT[effect]
  if (effect === 'pagar') {
    const auth = ctx.app.vault.activeAuthorization(ctx.agent.id, ctx.conversationId, domain)
    if (auth) {
      await assertTotalShown(ctx, auth, domain)
      return { tool, category: 'payments', tier: 1, title: `Confirmar en ${domain} el pago que ya autorizaste`, details, domain, merchant: auth.domain ?? domain, amountCents: auth.amountCents, currency: auth.currency, paymentAuthorization: auth.id }
    }
    return { tool, category: 'payments', tier: 3, title, details: { ...details, Efecto: say('browserTools.efectoSinAutorizacion', { effect: effectNote(effect) }) }, domain, merchant: domain }
  }
  if (w.tier >= 2) return { tool, category: 'browser_submit', tier: 2, title, details: { ...details, Efecto: effectNote(effect)! }, domain }
  return { tool, category: 'browser', tier: 1, title, details, domain }
}

/** A click: what the agent says it does, on the element the page really has under that reference. */
async function clickAction(ctx: ToolContext, ref: unknown, effect: unknown, purpose: unknown, tool = 'browser_click'): Promise<Action> {
  const d = await describeRef(ctx, ref)
  const domain = domainOf(d.url)
  const label = d.label || d.tag
  await requireVerification(ctx, d)
  ctx.app.collaboration?.requireConnectionControl(ctx, d)
  await assertCodeSend(ctx, domain, effect)
  return declaredAction(ctx, tool, readEffect(effect), readPurpose(purpose, `Pulsar «${label}» en ${domain}`), domain, { Sitio: domain ?? d.url, Elemento: label })
}

/** A point of the last screenshot (pixels), checked before it goes to the desktop. */
function checkPoint(x: unknown, y: unknown): { x: number; y: number } {
  const px = Number(x)
  const py = Number(y)
  if (!Number.isFinite(px) || !Number.isFinite(py) || px < 0 || py < 0 || px > 10_000 || py > 10_000) throw new ToolError('x e y son píxeles de la última browser_screenshot (números positivos).')
  return { x: Math.round(px), y: Math.round(py) }
}

/**
 * A click at a point of the last screenshot, for what the reading gives no reference (a canvas, a map, an odd
 * widget): judged like any click, on what the page really has under that point.
 */
async function pointAction(ctx: ToolContext, x: unknown, y: unknown, effect: unknown, purpose: unknown): Promise<Action> {
  const at = checkPoint(x, y)
  const d = await ctx.app.bridge.call<Described>('describeAt', { sessionKey: ctx.conversationId, ...at }, { signal: ctx.signal })
  const domain = domainOf(d.url)
  const label = d.label || d.tag || 'un punto de la página'
  await requireVerification(ctx, d)
  ctx.app.collaboration?.requireConnectionControl(ctx, d)
  if (d.sensitive) throw new ToolError('Ahí hay un campo de contraseña, código o tarjeta: no lo pulses por coordenadas. Usa su referencia [eN] (browser_type, browser_fill_login, browser_fill_card).')
  await assertCodeSend(ctx, domain, effect)
  return declaredAction(ctx, 'browser_click', readEffect(effect), readPurpose(purpose, `Pulsar «${label}» en ${domain}`), domain, { Sitio: domain ?? d.url, Elemento: label, Punto: `${at.x}, ${at.y}` })
}

/** Text as the card shows it: all of it (only absurd sizes are cut, and the row says so). */
function fullText(text: string): string {
  return text.length > 20_000 ? `${text.slice(0, 20_000)}\n… (y ${text.length - 20_000} caracteres más)` : text
}

const SECRET_FIELD = 'Ese campo es una contraseña, un código o una tarjeta: no lo escribes tú. Usa browser_fill_login o browser_fill_card, o pide a tu persona que tome el control con browser_handoff.'
/** «Automático»: what the agent hears when it would type into a password or card field something that is not hers. */
const SECRET_FIELD_AUTO =
  'Ese campo es una contraseña o una tarjeta. Consulta vault_accounts y usa browser_fill_login para la cuenta autorizada del Cofre; para pagar, payment_authorize y browser_fill_card. No inventes ni solicites secretos por chat o ask_person. Si falta la cuenta, tu persona puede añadirla en Ajustes → Cofre. Si solo ella puede completar el acceso en la página, pásale el control con browser_handoff.'

/** A code of her channels in a text the agent would type (her-codes.ts), not one she wrote in this conversation herself. */
function channelText(ctx: ToolContext, text: unknown): boolean {
  const code = herCodeIn(text)
  return !!code && !personGave(ctx, code)
}

/**
 * Why a text may go into this field. A sensitive one: `given`, she wrote it in this conversation (any such field, in
 * «Automático»); `channel`, the field is a one-time code's and Faro read that code in her Mensajes or her mail
 * (her-codes.ts). An ordinary one, when the text carries such a code (channelText): `channel`, the code alone and
 * whole, into a one-line input the page calls a code's and no other (the box a message is written in is how a code is
 * handed to whoever asks for it there). Anything else is refused with what to do instead.
 */
function secretSource(ctx: ToolContext, d: Described, text: unknown): 'given' | 'channel' {
  if (!d.sensitive) {
    if (!channelCode(ctx, text)) throw new ToolError(CODE_REFUSED.hers('browser_handoff'))
    if (!d.code) throw new ToolError(CODE_REFUSED.field('browser_handoff'))
    return 'channel'
  }
  if (!autoMode(ctx)) throw new ToolError(SECRET_FIELD)
  if (givenSecret(ctx, text)) return 'given'
  if (!d.code) throw new ToolError(SECRET_FIELD_AUTO)
  if (!channelCode(ctx, text)) throw new ToolError(CODE_REFUSED.text('browser_handoff'))
  return 'channel'
}

/**
 * A code never confirms money, whatever its message said: not one whose message was about money (`code`: the one being
 * typed), not as a step declared «pagar», not with a payment authorized on this site and not yet made, and not on a
 * page that shows money (an amount, an account, words of a payment or a transfer: Faro's own look at the page's text,
 * none of it given to the model). That one is hers to type.
 */
async function assertNoMoney(ctx: ToolContext, domain: string | undefined, effect: unknown, code?: unknown) {
  const paying = isMoneyCode(ctx.conversationId, code) || effect === 'pagar' || !!ctx.app.vault.activeAuthorization(ctx.agent.id, ctx.conversationId, domain)
  if (paying || showsMoney((await ctx.app.bridge.call<{ text?: string }>('text', { sessionKey: ctx.conversationId }, { signal: ctx.signal }))?.text)) throw new ToolError(CODE_REFUSED.payment('browser_handoff'))
}

/**
 * What sends a code of her channels just written on this site (Enter, a button), when the step that wrote it did not:
 * judged as the code was, once.
 */
async function assertCodeSend(ctx: ToolContext, domain: string | undefined, effect: unknown) {
  if (!codeJustWritten(ctx.conversationId, domain)) return
  await assertNoMoney(ctx, domain, effect)
  codeSent(ctx.conversationId)
}

/**
 * Where a code read in her channels may go. Reading them is reading outside content, and a page reached from a link
 * can ask for the code of another site's sign-in to finish it elsewhere: so only on the site that sent it (her-codes.ts
 * codeIsFrom), and that site by exact host one of hers (provenance.ts codeHost: more strictly when the site is only
 * called as the sender is). And never where money is confirmed (assertNoMoney). Refused, never asked.
 */
async function assertCodePlace(ctx: ToolContext, url: string, text: unknown, effect: unknown) {
  const domain = domainOf(url)
  await assertNoMoney(ctx, domain, effect, text)
  const from = domain && codeIsFrom(ctx.conversationId, text, { site: domain })
  if (domain && ((from && await codeHost(ctx, domain, from)) || ctx.app.collaboration?.authorizesBrowserUrl(ctx, url))) return
  try {
    ctx.app.activity?.add(ctx.agent.id, 'blocked', say('browserTools.noEscribiElCodigoEnDomain', { domain: domain ?? url }))
  } catch {}
  throw new ToolError(CODE_REFUSED.site(domain ?? 'esta página', 'browser_handoff'))
}

/** A modifier as the agent may name it (desktop/src/agent-page.ts parseKeyCombo). */
const MODIFIER: Record<string, 'shift' | 'control' | 'alt' | 'meta'> = { shift: 'shift', ctrl: 'control', control: 'control', alt: 'alt', option: 'alt', meta: 'meta', cmd: 'meta', command: 'meta', super: 'meta' }
/** The keys that move the cursor in a field, by where they take it: to an end of the text, or a step toward it. */
const CURSOR_KEY: Record<string, { to: string; step?: string; word?: string }> = {
  home: { to: CURSOR.start },
  end: { to: CURSOR.end },
  arrowup: { to: CURSOR.start },
  up: { to: CURSOR.start },
  arrowdown: { to: CURSOR.end },
  down: { to: CURSOR.end },
  arrowleft: { to: CURSOR.start, step: CURSOR.left, word: CURSOR.wordLeft },
  left: { to: CURSOR.start, step: CURSOR.left, word: CURSOR.wordLeft },
  arrowright: { to: CURSOR.end, step: CURSOR.right, word: CURSOR.wordRight },
  right: { to: CURSOR.end, step: CURSOR.right, word: CURSOR.wordRight },
}

/**
 * What a key does to the text being typed, as the desktop sends it (desktop/src/agent-page.ts keyChar): the character
 * it types (a letter, a digit or a sign, alone or with Shift), «\b» for the key that deletes the one before, and for
 * the keys that move the cursor in a field, where they take it (masked-secrets.ts CURSOR): a hidden value typed with
 * its pieces out of order is still that value. Alone, a step; with Alt or Control, a word; with Meta, to the end;
 * with Shift, selecting. «Select all» is read as going to the start, which keeps what was typed. Tab takes the focus
 * elsewhere: where the cursor is then is not known (CURSOR.lost). Any other shortcut or named key does nothing to it.
 */
function keyText(key: unknown, repeat?: unknown): string {
  const raw = String(key ?? '').trim()
  const plus = raw === '+' || raw.endsWith('++')
  const names = (plus ? raw.slice(0, -1) : raw).split('+').map((n) => n.trim()).filter(Boolean)
  const last = plus ? '+' : (names.pop() ?? '')
  const held = new Set(names.map((n) => MODIFIER[n.toLowerCase()] ?? n.toLowerCase()))
  const times = Math.min(30, Math.max(1, Number(repeat) || 1))
  const shortcut = [...held].some((m) => m !== 'shift')
  const name = last.toLowerCase()
  if (name === 'tab') return CURSOR.lost
  const move = CURSOR_KEY[name]
  const where = move && (held.has('meta') ? move.to : shortcut ? (move.word ?? move.to) : (move.step ?? move.to))
  if (where) return ((held.has('shift') ? CURSOR.select : '') + where).repeat(times)
  // Deleting with a modifier takes the word, or all there is to that side; alone, a character.
  const erase = name === 'backspace' ? { one: '\b', word: CURSOR.wordLeft, all: CURSOR.start } : name === 'delete' || name === 'del' ? { one: CURSOR.del, word: CURSOR.wordRight, all: CURSOR.end } : undefined
  if (erase) return (shortcut ? CURSOR.select + (held.has('meta') ? erase.all : erase.word) + erase.one : erase.one).repeat(times)
  if (shortcut) return name === 'a' ? CURSOR.start : ''
  const typed = /^(space|spacebar)$/i.test(last) ? ' ' : /^plus$/i.test(last) ? '+' : [...last].length === 1 ? (held.has('shift') ? last.toUpperCase() : last) : ''
  return typed.repeat(times)
}

/**
 * Where a browser_type puts its text, as the key before it, where the desktop puts it (agent-page.ts typePrep and
 * setValue). With `append`, at the end of the field, whatever the cursor the agent moved with keys: read where the
 * cursor was, a value typed as its end, Home and then its start, would look like two harmless pieces here while the
 * field holds it whole. Without it, in place of what the field held (CURSOR.field): the run keeps that before it, but
 * Home goes to the start of the new text, as in the field.
 */
const typedAt = (append: unknown) => (append ? CURSOR.end : CURSOR.field)

/** Where typing lands, for what is typed in a row to be read whole (masked-secrets.ts): the page's site. */
const typingPlace = (url: string | undefined) => domainOf(url) ?? ''

/**
 * A click on the page (on an element, at a point): where it leaves the cursor is not known to the server (a field that
 * keeps its text to the right, a click before what a field holds), so what is typed next is read there and at the
 * start and the end of what was typed (masked-secrets.ts CURSOR.lost). Before the click is sent: one that fails half
 * way may have moved it too.
 */
const clickedOn = (ctx: ToolContext, url: string | undefined) => cursorLost(ctx.conversationId, typingPlace(url))

/**
 * Typing into a field. Secrets are never typed by the agent (in «Automático», only hers); with Enter, the agent says
 * what Enter does. `before`: the keys that come before its text, not yet typed: what the steps before this one in the
 * same batch type, and where this text goes (typedAt).
 */
async function typeAction(ctx: ToolContext, ref: unknown, text: string, submit: boolean, effect: unknown, purpose: unknown, tool = 'browser_type', before = ''): Promise<Action> {
  const secret = detectSecret(text)
  if (!secretMayBeTyped(ctx, text, secret)) {
    throw new ToolError(
      autoMode(ctx)
        ? `Eso parece ${secret}. ${SECRET_FIELD_AUTO}`
        : `Eso parece ${secret}: no lo escribes tú. Para contraseñas usa browser_fill_login, para tarjetas browser_fill_card, y si no están en el cofre, browser_handoff.`,
    )
  }
  const d = await describeRef(ctx, ref)
  const domain = domainOf(d.url)
  // By itself, and joined to what it typed on this page just before: a hidden value is not typed in pieces either.
  assertNotMasked(ctx, asTyped(text), 'browser', typedSoFar(ctx.conversationId, typingPlace(d.url), before))
  await requireVerification(ctx, d)
  // A code of her channels is judged as one whatever the page calls its field: an ordinary «code» box is how a page
  // would have another site's code relayed to it.
  if (d.sensitive || channelText(ctx, text)) {
    const field = d.label || 'el campo'
    const details = { Sitio: domain ?? d.url, Campo: field, Texto: HIDDEN }
    if (secretSource(ctx, d, text) === 'channel') {
      await assertCodePlace(ctx, d.url, text, effect)
      // A code sent to her, into its field: part of a sign-in, and no secret of her Cofre (were she asked, a tap).
      return { tool, category: 'credentials', tier: 2, title: say('browserTools.escribirElCodigoQueTeLlego', { field, domain: domain ?? d.url }), details, domain }
    }
    // Her password into its field: signing in with credentials, as the Cofre's would be. Never shown on the card.
    return { tool, category: 'credentials', tier: 3, title: say('browserTools.escribirLaContrasenaQueTeDio', { field, domain: domain ?? d.url }), details, domain }
  }
  const field = d.label || 'el campo'
  if (submit) await assertCodeSend(ctx, domain, effect)
  const declared = readEffect(effect, submit ? undefined : 'escribir')
  const title = readPurpose(purpose, `Escribir en «${field}» de ${domain}${submit ? ' y pulsar Enter' : ''}`)
  // The whole text, as argumentRows shows a connector's arguments: what is typed after character 200 is typed too.
  return declaredAction(ctx, tool, declared, title, domain, { Sitio: domain ?? d.url, Campo: field, Texto: fullText(text) })
}

/**
 * A key: moving around needs no word; Enter, Space or a shortcut does what the agent says it does. A key that types
 * a character is typing: read with what was typed before it (`typed`: this key's characters; `before`: a batch's).
 */
async function keyAction(ctx: ToolContext, key: string, effect: unknown, purpose: unknown, tool = 'browser_key', typed = keyText(key), before = ''): Promise<Action> {
  const moving = NAV_KEYS.has(key) || /^Shift\+Tab$/i.test(key)
  const url = await currentUrl(ctx).catch(() => undefined)
  const domain = domainOf(url)
  if (typed && typed !== CURSOR.lost) assertNotMasked(ctx, typed, 'browser', typedSoFar(ctx.conversationId, typingPlace(url), before))
  await keyVerification(ctx, key)
  if (!moving) await assertCodeSend(ctx, domain, effect)
  return declaredAction(ctx, tool, readEffect(effect, moving ? 'navegar' : undefined), readPurpose(purpose, `Pulsar ${key} en ${domain ?? 'el navegador'}`), domain, { Tecla: key })
}

/** Allowed non-character keys when focus is inside a password, code or card field (navigation/submit/edit only; never text or copy/cut/paste/select-all shortcuts). */
function sensitiveKeyVerdict(rawKey: string): 'allow' | 'typing' | 'shortcut' {
  const raw = String(rawKey ?? '').trim()
  const plus = raw === '+' || raw.endsWith('++')
  const parts = (plus ? raw.slice(0, -1) : raw).split('+').map((n) => n.trim()).filter(Boolean)
  const last = (plus ? '+' : (parts.pop() ?? '')).toLowerCase()
  const mods = parts.map((p) => MODIFIER[p.toLowerCase()] ?? p.toLowerCase())
  const ALIAS: Record<string, string> = { return: 'enter', esc: 'escape', del: 'delete', up: 'arrowup', down: 'arrowdown', left: 'arrowleft', right: 'arrowright' }
  const k = ALIAS[last] ?? last
  const noMods = mods.length === 0
  const onlyShift = mods.length === 1 && mods[0] === 'shift'
  if ((k === 'enter' && noMods) || (k === 'tab' && (noMods || onlyShift)) || (k === 'escape' && noMods)) return 'allow'
  if (noMods && ['backspace', 'delete', 'arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'home', 'end'].includes(k)) return 'allow'
  if (mods.some((m) => m !== 'shift') || ['insert', 'copy', 'cut', 'paste'].includes(k)) return 'shortcut'
  return 'typing'
}

/**
 * What a key is pressed on: the field that has the focus. On a password's, a code's or a card's field only safe
 * non-character navigation/submit keys (Enter, Tab, Shift+Tab, Escape, bare cursor/delete) are allowed; typing text
 * or copy/cut/paste/select-all shortcuts are always refused.
 */
async function keyVerification(ctx: ToolContext, key: string, consume = false) {
  const d = await ctx.app.bridge.call<Described>('focused', { sessionKey: ctx.conversationId }, { signal: ctx.signal })
  if (/^(?:Enter|Return|Space|Spacebar)$/i.test(key)) ctx.app.collaboration?.requireConnectionControl(ctx, d)
  if (d?.sensitive) {
    const verdict = sensitiveKeyVerdict(key)
    if (verdict === 'shortcut') {
      throw new ToolError('No puedes copiar, cortar, pegar ni usar ese atajo con el foco en un campo de contraseña o secreto (solo se permiten teclas de navegación o envío como Enter, Tab, Shift+Tab o Escape).')
    }
    if (verdict === 'typing') {
      throw new ToolError(!autoMode(ctx) ? SECRET_FIELD : d.code ? CODE_REFUSED.text('browser_handoff') : SECRET_FIELD_AUTO)
    }
  }
  return requireVerification(ctx, d, consume)
}

/**
 * Single use: a pay step that relied on an authorization (a click, Enter in a field, a key) spends it, so a second
 * «pagar» needs a new one (asked, or within her limits). Counted in her budgets from now on.
 */
async function spendAuthorization(ctx: ToolContext, domain: string | undefined) {
  if (ctx.action?.category !== 'payments' || ctx.action.tier >= 2) return
  const initial = ctx.app.vault.activeAuthorization(ctx.agent.id, ctx.conversationId, domain)
  if (!initial || initial.id !== ctx.action.paymentAuthorization) throw new ToolError('El permiso de ese pago ya no está vigente. No se envió el pago.')
  await assertTotalShown(ctx, initial, domain)
  const auth = ctx.app.vault.activeAuthorization(ctx.agent.id, ctx.conversationId, domain)
  if (ctx.signal.aborted || !auth || auth.id !== initial.id) throw new ToolError('El permiso del pago cambió. No se envió el pago.')
  // Consume BEFORE dispatch: a timeout/disconnect may mean the charge succeeded. Never replay that lease.
  ctx.app.vault.mark(auth.id, 'submitted')
  // What was paid and where rides with the row, so «He hecho» says it in whatever language she reads (services/today.ts).
  const paid = { ledgerId: auth.id, status: 'submitted', amountCents: auth.amountCents, currency: auth.currency, merchant: auth.merchant, domain: auth.domain, conversationId: ctx.conversationId }
  ctx.app.activity.add(ctx.agent.id, 'payment', say('browserTools.pagoTofixedCurrencyEn', { toFixed: (auth.amountCents / 100).toFixed(2), currency: auth.currency, merchant: auth.merchant }), paid)
}

const browserClick = defineTool<{ ref?: string; x?: number; y?: number; efecto: Effect; para_que: string; double?: boolean; button?: 'left' | 'right' }>({
  name: 'browser_click',
  group: 'browser',
  description:
    'Clic real en un elemento [eN] de la última lectura o, sin referencia (un mapa, un lienzo), en x/y de la última browser_screenshot. Con efecto y para_que decide Faro si preguntarle a tu persona.',
  parameters: obj(
    {
      ref: str('Referencia, p. ej. e12'),
      x: num('Sin ref: píxeles desde la izquierda de la última captura'),
      y: num('Sin ref: píxeles desde arriba'),
      ...effectParams(),
      double: bool('Doble clic'),
      button: str('Botón', { enum: ['left', 'right'] }),
    },
    ['efecto', 'para_que'],
  ),
  describe: (a, ctx) => (a.ref === undefined && a.x !== undefined && a.y !== undefined ? pointAction(ctx, a.x, a.y, a.efecto, a.para_que) : clickAction(ctx, a.ref, a.efecto, a.para_que)),
  async run(a, ctx) {
    const count = a.double ? 2 : 1
    if (ctx.action?.category === 'payments' && count !== 1) throw new ToolError('Un pago se envía una sola vez, sin doble clic.')
    const button = a.button === 'right' ? 'right' : 'left'
    if (a.ref === undefined && a.x !== undefined && a.y !== undefined) {
      const at = checkPoint(a.x, a.y)
      const url = await currentUrl(ctx).catch(() => undefined)
      const here = domainOf(url)
      if (ctx.action?.domain && here !== ctx.action.domain) throw new ToolError('La página cambió desde que se aprobó; vuelve a mirarla')
      const described = await ctx.app.bridge.call<Described>('describeAt', { sessionKey: ctx.conversationId, ...at }, { signal: ctx.signal })
      const verificationDocumentId = await requireVerification(ctx, described, true)
      ctx.app.collaboration?.requireConnectionControl(ctx, described)
      await spendAuthorization(ctx, here)
      clickedOn(ctx, url)
      const r = await ctx.app.bridge.call<{ url: string; title: string; under?: string }>('clickAt', { sessionKey: ctx.conversationId, ...at, count, button, expectedDocumentId: verificationDocumentId, expectedDomain: ctx.action?.domain }, { signal: ctx.signal })
      return afterAction(ctx, r, 'tras el clic', { suffix: underNote(ctx, r) })
    }
    const before = await describeRef(ctx, a.ref)
    const domain = domainOf(before.url)
    if (ctx.action?.domain && domain !== ctx.action.domain) throw new ToolError('La página cambió desde que se aprobó; vuelve a leerla')
    if (before.file) return { content: `Ese botón abre el selector de archivos del sistema, que no puedo usar. Usa browser_upload con ${a.ref} y la ruta de los archivos.` }
    const verificationDocumentId = await requireVerification(ctx, before, true)
    ctx.app.collaboration?.requireConnectionControl(ctx, before)
    await spendAuthorization(ctx, domain)
    clickedOn(ctx, before.url)
    const r = await ctx.app.bridge.call<{ url: string; title: string; trusted?: boolean; marked?: 'disabled' | 'readonly' }>('click', { sessionKey: ctx.conversationId, ref: checkRef(a.ref), count, button, expectedDocumentId: verificationDocumentId, expectedDomain: ctx.action?.domain }, { signal: ctx.signal })
    return afterAction(ctx, r, 'tras el clic', { suffix: scriptedNote(r) + markedNote(r, 'click') })
  },
})

/**
 * «Automático»: her password or her code into its field, as the Cofre's is written: by the desktop's `fill`, on the
 * page's own site, over https (or plain http on this Mac's own address), tagged so that it is never read back nor captured.
 * Whose it is is looked at again here (secretSource): a step approved a while ago, a code that expired meanwhile.
 * `channel`: it was a code read in her Mensajes or her mail.
 */
async function typeSecret(ctx: ToolContext, d: Described, ref: unknown, text: string, submit: boolean, effect: unknown): Promise<{ at: { url: string; title: string }; channel: boolean }> {
  const channel = secretSource(ctx, d, text) === 'channel'
  const url = await secureUrl(ctx)
  const domain = domainOf(url)
  if (!domain) throw new ToolError('No hay una página abierta')
  if (ctx.action?.domain && domain !== ctx.action.domain) throw new ToolError('La página cambió desde que se aprobó; no escribo la contraseña aquí')
  // The site the code is written on (the desktop checks it is still this one) is the one judged, whatever page the field was read on.
  if (channel) await assertCodePlace(ctx, url, text, effect)
  await ctx.app.bridge.call('fill', { sessionKey: ctx.conversationId, ref: checkRef(ref), value: text, expectedDomain: domain, kind: 'login' }, { signal: ctx.signal })
  // Written and not sent: what sends it next is looked at as this step was (assertCodeSend).
  if (channel && !submit) noteCodeWritten(ctx.conversationId, domain)
  const at = submit
    ? await ctx.app.bridge.call<{ url: string; title: string }>('key', { sessionKey: ctx.conversationId, key: 'Enter' }, { signal: ctx.signal })
    : await ctx.app.bridge.call<{ url: string; title: string }>('location', { sessionKey: ctx.conversationId })
  return { at, channel }
}

/**
 * Types into a field that is not a secret's, and keeps what was typed as part of the run on that page: checked
 * again here, with what the run is by now (a step approved a while ago, a batch's earlier steps already typed).
 */
async function typeText(ctx: ToolContext, d: Described, p: { ref: string; text: string; submit: boolean; append: boolean; expectedDocumentId?: string; expectedDomain?: string }): Promise<Stepped> {
  const place = typingPlace(d.url)
  assertNotMasked(ctx, asTyped(p.text), 'browser', typedSoFar(ctx.conversationId, place, typedAt(p.append)))
  // Typed a key at a time (desktop agent-browser typeKeys): a long text takes its time, and a stop stops it there.
  const stop = () => void ctx.app.bridge.call('type_stop', { sessionKey: ctx.conversationId }, 5000).catch(() => undefined)
  // Stopped already (a step's last round trip ended just as she pressed Stop): an abort listener added now never fires.
  ctx.signal?.throwIfAborted()
  ctx.signal?.addEventListener('abort', stop, { once: true })
  const r = await ctx.app.bridge.call<Stepped>('type', { sessionKey: ctx.conversationId, ...p }, { signal: ctx.signal, timeoutMs: 45_000 + Array.from(p.text).length * 40 }).finally(() => ctx.signal?.removeEventListener('abort', stop))
  noteTyped(ctx.conversationId, place, typedAt(p.append) + asTyped(p.text))
  // Typed, and the field does not show it as expected (a chat may have taken part of it, a field may have read an
  // amount or a date its own way): not written again, so it never goes twice; the steps after it wait for a new
  // reading. What the field holds is said as the page shows it (never a password manager's, nor a code Faro put).
  if (r?.unconfirmed) {
    const holds = typeof r.holds === 'string' && !vaultHost(d.url) ? ` El campo muestra ahora: «${withoutCodesPut(ctx.conversationId, r.holds, HIDDEN)}».` : ''
    throw new ToolError(`Escribí el texto, pero el campo no lo muestra como esperaba (puede que la página se llevara una parte o lo leyera a su manera).${holds} No lo volví a escribir para no duplicarlo: vuelve a leer la página antes de seguir y no lo repitas a ciegas.`)
  }
  return r
}

/**
 * A key goes to the page, with the characters it types kept as part of the run there (typeText). Tab only moves the
 * focus: whatever is being typed, its cursor is no longer known (keyText), with no question to the page for it.
 */
async function pressKey(ctx: ToolContext, p: { key: string; repeat?: number; expectedDocumentId?: string; expectedDomain?: string }): Promise<Stepped> {
  const typed = keyText(p.key, p.repeat)
  if (typed === CURSOR.lost) cursorLost(ctx.conversationId)
  const place = typed && typed !== CURSOR.lost ? typingPlace(await currentUrl(ctx).catch(() => undefined)) : undefined
  if (place !== undefined) assertNotMasked(ctx, typed, 'browser', typedSoFar(ctx.conversationId, place))
  const r = await ctx.app.bridge.call<Stepped>('key', { sessionKey: ctx.conversationId, ...p }, { signal: ctx.signal })
  if (place !== undefined) noteTyped(ctx.conversationId, place, typed)
  return r
}

const browserType = defineTool<{ ref: string; text: string; submit?: boolean; append?: boolean; efecto?: Effect; para_que?: string }>({
  name: 'browser_type',
  group: 'browser',
  description:
    'Escribe en un campo [eN] (reemplaza su contenido, salvo append). Con submit di qué hace Enter ahí (efecto) y para qué. Usuario y contraseña: browser_fill_login; tarjetas: browser_fill_card. Nunca pidas contraseñas ni códigos por chat.',
  parameters: obj({ ref: str('Referencia del campo'), text: str('Texto a escribir'), submit: bool('Pulsar Enter después'), append: bool('Añadir al final en vez de reemplazar'), ...effectParams() }, ['ref', 'text']),
  describe: (a, ctx) => typeAction(ctx, a.ref, a.text, !!a.submit, a.efecto, a.para_que, 'browser_type', typedAt(a.append)),
  async run(a, ctx) {
    const d = await describeRef(ctx, a.ref)
    const verificationDocumentId = await requireVerification(ctx, d, true)
    if (d.sensitive || channelText(ctx, a.text)) {
      const wrote = await typeSecret(ctx, d, a.ref, a.text, !!a.submit, a.efecto)
      return afterAction(ctx, wrote.at, a.submit ? 'al pulsar Enter' : 'al escribir', { prefix: `${wrote.channel ? 'Escribí el código en su campo' : 'Escribí en el campo la contraseña que te dio tu persona'} (no se lee de vuelta).\n` })
    }
    // Enter that pays (declared «pagar») spends the authorization like the pay button would.
    if (a.submit) await spendAuthorization(ctx, domainOf(d.url))
    const r = await typeText(ctx, d, { ref: checkRef(a.ref), text: a.text, submit: !!a.submit, append: !!a.append, expectedDocumentId: verificationDocumentId, expectedDomain: ctx.action?.domain })
    return afterAction(ctx, r, a.submit ? 'al pulsar Enter' : 'al escribir', { suffix: markedNote(r, 'type') })
  },
})

const browserKey = defineTool<{ key: string; repeat?: number; efecto?: Effect; para_que?: string }>({
  name: 'browser_key',
  group: 'browser',
  description:
    'Pulsa una tecla o combinación en la página: Tab, Escape, PageDown, Enter, "Control+A", "Meta+Enter"… Con Enter, Espacio o un atajo di efecto y para_que; para moverte no hace falta.',
  parameters: obj({ key: str('Tecla o combinación'), repeat: num('Veces (por defecto 1)'), ...effectParams() }, ['key']),
  describe: (a, ctx) => keyAction(ctx, a.key, a.efecto, a.para_que, 'browser_key', keyText(a.key, a.repeat)),
  async run(a, ctx) {
    if (ctx.action?.category === 'payments' && a.repeat !== undefined && a.repeat !== 1) throw new ToolError('Un pago se envía una sola vez, sin repetir teclas.')
    if (ctx.action?.category === 'payments' && domainOf(await secureUrl(ctx)) !== ctx.action.domain) throw new ToolError('La página cambió antes de enviar la tecla de pago.')
    const verificationDocumentId = await keyVerification(ctx, a.key, true)
    await spendAuthorization(ctx, ctx.action?.domain)
    const r = await pressKey(ctx, { key: a.key, repeat: a.repeat, expectedDocumentId: verificationDocumentId, expectedDomain: ctx.action?.domain })
    return afterAction(ctx, r, `tras pulsar ${String(a.key).slice(0, 30)}`)
  },
})

const browserScroll = defineTool<{ direction: 'up' | 'down' | 'left' | 'right'; ref?: string; pages?: number }>({
  name: 'browser_scroll',
  group: 'browser',
  description: 'Desplaza la página (o la lista o panel de un elemento [eN]) una o varias pantallas.',
  parameters: obj({ direction: str('Dirección', { enum: ['up', 'down', 'left', 'right'] }), ref: str('Elemento dentro de la zona a desplazar'), pages: num('Pantallas (por defecto 1)') }, ['direction']),
  describe: () => ({ tool: 'browser_scroll', category: 'browser', tier: 0, title: say('browserTools.desplazarLaPagina'), details: {} }),
  async run(a, ctx) {
    const direction = ['up', 'down', 'left', 'right'].includes(a.direction) ? a.direction : 'down'
    const r = await ctx.app.bridge.call<Stepped & { moved?: boolean }>('scroll', { sessionKey: ctx.conversationId, direction, ref: a.ref ? checkRef(a.ref) : undefined, pages: a.pages }, { signal: ctx.signal })
    // Scrolling again where nothing moves is a loop: say so.
    if (r?.moved === false && !r.documentChanged && !r.challenge) return { content: `${page(r)}\nNo se movió: ya estás al ${direction === 'up' || direction === 'left' ? 'principio' : 'final'} de esa zona (o no se desplaza). No sigas desplazando hacia ahí.`, tainted: true }
    return afterAction(ctx, r, 'al desplazarla', { viewObserved: r?.moved === true, prefix: r?.moved === true ? say('browserTools.viewScrolled') + '\n\n' : '' })
  },
})

const browserSelect = defineTool<{ ref: string; option: string }>({
  name: 'browser_select',
  group: 'browser',
  description: 'Elige una opción de una lista desplegable [eN] por su texto (o su valor).',
  parameters: obj({ ref: str('Referencia de la lista'), option: str('Texto de la opción') }, ['ref', 'option']),
  async describe(a, ctx): Promise<Action> {
    const d = await describeRef(ctx, a.ref)
    const domain = domainOf(d.url)
    await requireVerification(ctx, d)
    return { tool: 'browser_select', category: 'browser', tier: 1, title: say('browserTools.elegirOptionEnLabelDeDomain', { option: a.option, label: d.label, domain }), details: {}, domain }
  },
  async run(a, ctx) {
    const d = await describeRef(ctx, a.ref)
    const expectedDocumentId = await requireVerification(ctx, d, true)
    const r = await ctx.app.bridge.call<any>('select', { sessionKey: ctx.conversationId, ref: checkRef(a.ref), option: a.option, expectedDocumentId, expectedDomain: ctx.action?.domain }, { signal: ctx.signal })
    return afterAction(ctx, r, 'al elegirlo', { prefix: `Elegido «${hideVaultSecrets(r.url, String(r.selected ?? ''), ctx.conversationId)}». ` })
  },
})

/**
 * A file the agent may hand on (to a page, or to her in the chat: tools/visual-media.ts): one in its own work folder,
 * or one of the person's outside Faro's data and the secret folders (keys, mail, browsers…). The path is resolved
 * through links before checking; a relative one is inside the work folder.
 */
export function agentFile(agentId: string, dataDir: string, file: unknown): { path: string } | { refused: 'missing' | 'private' | 'library'; path: string } {
  const work = agentWorkDir(agentId)
  const home = homedir()
  const raw = String(file ?? '').trim().replace(/^~(?=$|\/)/, home)
  const path = realPath(isAbsolute(raw) ? raw : resolve(work, raw))
  // Looked at once (a check and then a second look could see it go in between, and throw).
  let found: Stats | undefined
  try {
    found = statSync(path)
  } catch {}
  if (!found?.isFile()) return { refused: 'missing', path }
  const inWork = within(path, realPath(work))
  if (!inWork) {
    if (protectedPaths(dataDir, home, [workRoot()], true).some((p) => within(path, p))) return { refused: 'private', path }
    const realHome = realPath(home)
    if (within(path, realPath(join(home, 'Library')))) return { refused: 'library', path }
    const inHome = within(path, realHome)
    const inTmp = within(path, realPath(tmpdir()))
    if (!inHome && !inTmp) return { refused: 'private', path }
    if (inHome && relative(realHome, path).split('/').some((seg) => seg.startsWith('.'))) return { refused: 'private', path }
  }
  return { path }
}

/** Files the agent may upload (agentFile), at most ten, each within what a page may be handed (shared/upload.ts). */
export function uploadable(agentId: string, dataDir: string, files: string[]): string[] {
  if (!Array.isArray(files) || !files.length) throw new ToolError('Indica al menos un archivo')
  if (files.length > 10) throw new ToolError('Como mucho 10 archivos a la vez')
  return files.map((f) => {
    const found = agentFile(agentId, dataDir, f)
    if ('refused' in found) throw new ToolError(found.refused === 'missing' ? `No encuentro el archivo ${f}` : `${basename(found.path)} está en una carpeta privada (claves, correo, datos de Faro): no lo subo.`)
    if (statSync(found.path).size > UPLOAD_MAX_BYTES) throw new ToolError(`${basename(found.path)} pesa más de ${UPLOAD_MAX_WORDS}`)
    return found.path
  })
}

export { uploadRoot }

/** A folder of Faro's own: made when missing, refused when it is a link or another user's. */
function ownFolder(path: string, mode: number) {
  try {
    mkdirSync(path, { mode })
  } catch (e: any) {
    if (e?.code !== 'EEXIST') throw e
  }
  const st = lstatSync(path)
  if (!st.isDirectory() || st.isSymbolicLink() || (process.getuid && st.uid !== process.getuid())) throw new Error(`${path} no es una carpeta de Faro`)
}

/**
 * A file with more than one name is one of Faro's closed files under another name (faro.db and the copies next to it,
 * its secret stores). A box cannot make such a name (the sandbox refuses a link to what it cannot read); this is the
 * last check before the copy.
 */
function closedTwin(dataDir: string, st: Stats): boolean {
  const closed = faroClosed(dataDir)
  const files = [...closed.files]
  for (const prefix of closed.prefixes) {
    try {
      for (const name of readdirSync(dirname(prefix))) if (name.startsWith(basename(prefix))) files.push(join(dirname(prefix), name))
    } catch {}
  }
  return files.some((f) => {
    const other = lstatSync(f, { throwIfNoEntry: false })
    return !!other && other.ino === st.ino && other.dev === st.dev
  })
}

/**
 * What goes to the desktop to upload: a copy of each file in a folder of its own under Faro's runtimes (closed to
 * writes for every box, so nothing there can be swapped for a link before Chromium reads it), made from the file as
 * it is opened here (never through a link put there since, nor a second name of a file somewhere closed). Chromium
 * opens the path later by name, from outside the box. The page reads the copy when it sends the form, which can be
 * well after the step, so a folder stays for a while (a failed step drops its own at once; older ones go with the
 * next upload and when Faro starts, never through a link; upload-copies.ts). `chat`: the incognito chat it is for,
 * whose end takes the folder with it. `owner`: the conversation it is for, whose copies stay while it is `busy`.
 */
export async function sealUploads(agentId: string, dataDir: string, files: string[], chat?: string, owner?: { conversationId: string; busy?: (conversationId: string) => boolean }): Promise<{ paths: string[]; drop: () => void }> {
  let root: string
  try {
    ownFolder(join(dataDir, 'runtimes'), 0o755)
    ownFolder(uploadRoot(dataDir), 0o700)
    root = realpathSync(uploadRoot(dataDir))
  } catch {
    throw new ToolError('No pude preparar la subida: la carpeta de Faro para copiarla no está disponible.')
  }
  const folder = join(root, randomUUID())
  dropUploadCopies(dataDir, { olderThanMs: UPLOAD_COPY_KEEP_MS, busy: owner?.busy })
  const drop = () => rmSync(folder, { recursive: true, force: true })
  const paths: string[] = []
  try {
    mkdirSync(folder, { mode: 0o700 })
    if (chat) writeFileSync(join(folder, CHAT_MARK), chat, { flag: 'wx', mode: 0o600 })
    if (owner) writeFileSync(join(folder, OWNER_MARK), owner.conversationId, { flag: 'wx', mode: 0o600 })
    for (const [i, original] of files.entries()) {
      let fd: number | undefined
      try {
        // O_NONBLOCK: a pipe (mkfifo) put there since would hold the open until someone writes to it, and with it the
        // whole server. A normal file reads the same; anything else is refused by the check below.
        fd = openSync(original, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        const st = fstatSync(fd)
        // Resolved again once open: a folder swapped for a link since the first check now names the closed place.
        const again = agentFile(agentId, dataDir, original)
        const there = 'refused' in again ? undefined : statSync(again.path)
        if (!st.isFile() || !there || there.ino !== st.ino || there.dev !== st.dev || (st.nlink !== 1 && closedTwin(dataDir, st))) throw new ToolError(`No pude subir ${basename(original)}: cambió mientras lo preparaba (no es un archivo normal).`)
        if (st.size > UPLOAD_MAX_BYTES) throw new ToolError(`${basename(original)} pesa más de ${UPLOAD_MAX_WORDS}`)
        const dir = join(folder, String(i))
        mkdirSync(dir, { mode: 0o700 })
        const copy = join(dir, basename(original))
        await pipeline(createReadStream('', { fd, autoClose: false }), createWriteStream(copy, { flags: 'wx', mode: 0o600 }))
        paths.push(copy)
      } catch (e) {
        if (e instanceof ToolError) throw e
        throw new ToolError(`No pude preparar ${basename(original)} para subirlo.`)
      } finally {
        if (fd !== undefined) closeSync(fd)
      }
    }
    return { paths, drop }
  } catch (e) {
    drop()
    throw e
  }
}

const browserUpload = defineTool<{ ref: string; files: string[]; efecto?: Effect; para_que?: string }>({
  name: 'browser_upload',
  group: 'browser',
  description:
    'Sube archivos (rutas absolutas o relativas a tu carpeta de trabajo) a un campo de archivo [eN] o al botón que lo abre, sin el selector del sistema. Subir es enviar a ese sitio: se confirma como un envío.',
  parameters: obj({ ref: str('Campo o botón de subir archivo'), files: { type: 'array', items: { type: 'string' }, description: 'Rutas de los archivos' }, ...effectParams() }, ['ref', 'files']),
  async describe(a, ctx): Promise<Action> {
    const paths = uploadable(ctx.agent.id, ctx.app.options.dataDir, a.files)
    const d = await describeRef(ctx, a.ref)
    const domain = domainOf(d.url)
    const tier: 2 | 3 = ctx.tainted ? 3 : 2
    if (!d.file) {
      const click = await clickAction(ctx, a.ref, a.efecto, a.para_que, 'browser_upload')
      return { ...click, browserUploadClick: true, tier: click.category === 'payments' ? click.tier : tier, category: click.category === 'payments' ? click.category : 'browser_submit', details: { ...click.details, Archivos: paths.join('\n') } }
    }
    return {
      tool: 'browser_upload',
      category: 'browser_submit',
      tier,
      title: say('browserTools.subirVADomain', { v: paths.length === 1 ? basename(paths[0]!) : `${paths.length} archivos`, domain }),
      details: { Sitio: domain ?? d.url, Elemento: d.label || d.tag, Archivos: paths.join('\n'), Efecto: say('browserTools.efectoSubir') },
      domain,
    }
  },
  async run(a, ctx) {
    const paths = uploadable(ctx.agent.id, ctx.app.options.dataDir, a.files)
    const d = await describeRef(ctx, a.ref)
    if (ctx.action?.domain && domainOf(d.url) !== ctx.action.domain) throw new ToolError('La página cambió desde que se aprobó; vuelve a leerla')
    const expectedDocumentId = d.documentId
    if (!d.file) {
      if (!ctx.action?.browserUploadClick) throw new ToolError('La página cambió desde que se aprobó; vuelve a leerla')
      await requireVerification(ctx, d, true)
      ctx.app.collaboration?.requireConnectionControl(ctx, d)
      await assertCodeSend(ctx, domainOf(d.url), a.efecto)
      readEffect(a.efecto)
      readPurpose(a.para_que, `Pulsar «${d.label || d.tag}»`)
    }
    // From an incognito chat: its copies go when that chat ends.
    let incognito = !!ctx.incognito
    try {
      incognito ||= !!ctx.app.conversations?.get(ctx.conversationId).incognito
    } catch {}
    const busy = (id: string) => typeof ctx.app.uploadsInUse === 'function' && ctx.app.uploadsInUse(id)
    const sealed = await sealUploads(ctx.agent.id, ctx.app.options.dataDir, paths, incognito ? ctx.conversationId : undefined, { conversationId: ctx.conversationId, busy })
    let r: any
    try {
      if (ctx.action?.domain && domainOf(await currentUrl(ctx)) !== ctx.action.domain) throw new ToolError('La página cambió desde que se aprobó; vuelve a leerla')
      if (!d.file) await spendAuthorization(ctx, domainOf(d.url))
      r = await ctx.app.bridge.call('upload', { sessionKey: ctx.conversationId, ref: checkRef(a.ref), files: sealed.paths, allowClick: !d.file && ctx.action?.browserUploadClick === true, expectedDocumentId, expectedDomain: ctx.action?.domain ?? domainOf(d.url) }, { signal: ctx.signal })
    } catch (e) {
      sealed.drop()
      throw e
    }
    return { content: `Subido${paths.length > 1 ? 's' : ''}: ${paths.map((p) => basename(p)).join(', ')}. ${page(r)}`, tainted: true }
  },
})

/** One step of browser_actions. */
interface BrowserStep {
  action: 'click' | 'type' | 'key' | 'select' | 'scroll' | 'hover' | 'wait'
  efecto?: Effect
  para_que?: string
  ref?: string
  x?: number
  y?: number
  text?: string
  submit?: boolean
  append?: boolean
  key?: string
  option?: string
  direction?: string
  pages?: number
  seconds?: number
}

const STEP_RANK = (a: Action) => (a.category === 'payments' ? 4 : a.tier)

/** A click step by x/y of the last screenshot instead of a ref. */
const atPoint = (s: BrowserStep) => (s.ref === undefined || s.ref === null || s.ref === '') && s.x !== undefined && s.y !== undefined

/**
 * One step of browser_actions, every field declared («Falta efecto» came back when the schema
 * only named `action`). Flat properties, which every provider accepts.
 */
export const BROWSER_STEP_SCHEMA = {
  type: 'object',
  properties: {
    action: str('Qué hace el paso', { enum: ['click', 'type', 'key', 'select', 'scroll', 'hover', 'wait'] }),
    ref: str('click, type, select, hover (y scroll en una zona): referencia [eN] de la última lectura'),
    x: num('click sin ref: px desde la izquierda de la última browser_screenshot'),
    y: num('click sin ref: píxeles desde arriba'),
    text: str('type: el texto'),
    submit: bool('type: pulsar Enter después (con su efecto)'),
    append: bool('type: añadir al final en vez de reemplazar'),
    key: str('key: tecla o combinación (Tab, Escape, Enter, "Control+A")'),
    option: str('select: el texto de la opción'),
    direction: str('scroll: dirección', { enum: ['up', 'down', 'left', 'right'] }),
    pages: num('scroll: pantallas (por defecto 1)'),
    seconds: num('wait: segundos (máx. 5; para algo concreto, browser_wait)'),
    ...effectParams(),
  },
  required: ['action'],
}

const browserActions = defineTool<{ steps: BrowserStep[] }>({
  name: 'browser_actions',
  group: 'browser',
  description:
    'Varios pasos seguidos en la página en una sola llamada (más rápido); al final, los cambios. Cada campo del paso dice de qué action es; click, y type con submit o key con Enter o un atajo, llevan efecto y para_que. ' +
      'Agrupa lo que no dependa de ver el resultado (un formulario). Los pagos van aparte (browser_click).',
  parameters: obj({ steps: { type: 'array', description: 'Pasos en orden (máx. 20)', items: BROWSER_STEP_SCHEMA } }, ['steps']),
  async describe(a, ctx): Promise<Action> {
    if (!Array.isArray(a.steps) || !a.steps.length) throw new ToolError('steps debe ser una lista con al menos un paso')
    if (a.steps.length > 20) throw new ToolError('Como mucho 20 pasos por llamada')
    const judged: Action[] = []
    // Each line says what the step really is on the page (the element's label, the field and the whole text) and,
    // next to it, what the agent says it is for: the person sees «Pulsar «Enviar»» even if the agent wrote «Guardar».
    const lines: string[] = []
    const purpose = (p: unknown) => {
      const said = readPurpose(p, '')
      return said ? ` — para: ${said}` : ''
    }
    // What the steps before each one type: a hidden value split among the steps of a batch is read whole. A click among
    // them leaves the cursor where the server cannot tell (CURSOR.lost).
    let typing = ''
    const typed = (text: string) => (typing = startsOver(ctx.conversationId, text) ? '' : typing + text)
    for (const s of a.steps) {
      if (s.action === 'click' && atPoint(s)) {
        // What has no ref (a map, a canvas, an odd control): x/y of the last screenshot, as browser_click takes them.
        const j = await pointAction(ctx, s.x, s.y, s.efecto, s.para_que)
        typed(CURSOR.lost)
        judged.push({ ...j, tool: 'browser_actions' })
        lines.push(`Pulsar «${j.details.Elemento ?? `${s.x}, ${s.y}`}»${purpose(s.para_que)}`)
      } else if (s.action === 'click') {
        const j = await clickAction(ctx, s.ref, s.efecto, s.para_que, 'browser_actions')
        typed(CURSOR.lost)
        judged.push(j)
        lines.push(`Pulsar «${j.details.Elemento ?? s.ref}»${purpose(s.para_que)}`)
      } else if (s.action === 'type') {
        const j = await typeAction(ctx, s.ref, String(s.text ?? ''), !!s.submit, s.efecto, s.para_que, 'browser_actions', typing + typedAt(s.append))
        typed(typedAt(s.append) + asTyped(s.text))
        judged.push(j)
        lines.push(`Escribir en «${j.details.Campo ?? s.ref}»: «${j.details.Texto ?? ''}»${s.submit ? ' y pulsar Enter' : ''}${purpose(s.para_que)}`)
      } else if (s.action === 'key') {
        const j = await keyAction(ctx, String(s.key ?? ''), s.efecto, s.para_que, 'browser_actions', keyText(s.key), typing)
        typed(keyText(s.key))
        judged.push(j)
        lines.push(`Pulsar ${s.key}${purpose(s.para_que)}`)
      } else if (s.action === 'select') {
        const d = await describeRef(ctx, s.ref)
        await requireVerification(ctx, d)
        judged.push({ tool: 'browser_actions', category: 'browser', tier: 1, title: say('browserTools.elegirOption', { option: s.option }), details: {}, domain: domainOf(d.url) })
        lines.push(`Elegir «${s.option}» en «${d.label || s.ref}»`)
      } else if (['scroll', 'hover', 'wait'].includes(s.action)) {
        judged.push({ tool: 'browser_actions', category: 'browser', tier: 0, title: s.action, details: {} })
        lines.push(s.action === 'scroll' ? 'Desplazar la página' : s.action === 'hover' ? `Pasar el ratón por ${s.ref ?? 'un elemento'}` : 'Esperar')
      } else throw new ToolError(`Paso desconocido «${s.action}»`)
    }
    if (judged.some((j) => j.category === 'payments')) throw new ToolError('Los pagos van en su propio paso: usa browser_click para el botón de pagar.')
    const worst = judged.reduce((x, y) => (STEP_RANK(y) > STEP_RANK(x) ? y : x))
    const domain = judged.find((j) => j.domain)?.domain
    return {
      ...worst,
      tool: 'browser_actions',
      title: say('browserTools.nPasosEnV', { n: a.steps.length, v: domain ?? 'la página' }),
      details: { ...(domain ? { Sitio: domain } : {}), Pasos: lines.map((l, i) => `${i + 1}. ${l}`).join('\n'), ...(worst.details.Efecto ? { Efecto: worst.details.Efecto } : {}) },
      domain,
    }
  },
  async run(a, ctx) {
    const key = ctx.conversationId
    const done: string[] = []
    const measuredScrolls: ViewReceipt[] = []
    let scrollPageChanged = false
    let scrollChallenge: Snapshot | undefined
    let copied = ''
    for (const [i, s] of a.steps.entries()) {
      // Stop ends the batch: the body of a tool goes on after its run was cut, and the steps left must not be sent.
      ctx.signal?.throwIfAborted()
      let note = ''
      try {
        const target = ['click', 'type', 'select'].includes(s.action)
          ? (s.action === 'click' && atPoint(s) ? await ctx.app.bridge.call<Described>('describeAt', { sessionKey: key, ...checkPoint(s.x, s.y) }, { signal: ctx.signal }) : await describeRef(ctx, s.ref)) : undefined
        const expectedDocumentId = target ? await requireVerification(ctx, target, true) : s.action === 'key' ? await keyVerification(ctx, String(s.key ?? ''), true) : undefined
        const expected = { expectedDocumentId, expectedDomain: ctx.action?.domain }
        // What this step presses now, after what the steps before it did to the focus and the page: a purchase is
        // refused here as it is before the batch runs (step-guards.ts guardBatchStep).
        await guardBatchStep(ctx, s, target)
        if (s.action === 'click' && atPoint(s)) {
          const at = checkPoint(s.x, s.y)
          const url = await currentUrl(ctx).catch(() => undefined)
          const here = domainOf(url)
          if (ctx.action?.domain && here !== ctx.action.domain) throw new ToolError('La página cambió desde que se aprobó; vuelve a mirarla')
          clickedOn(ctx, url)
          const r = await ctx.app.bridge.call<{ url: string; under?: string; copyUndone?: boolean }>('clickAt', { sessionKey: key, ...at, count: 1, button: 'left', ...expected }, { signal: ctx.signal })
          copied ||= copyNote(r)
          const under = underWords(ctx, r, 60)
          note = ` en ${at.x}, ${at.y}${under ? ` (había: ${under})` : ''}`
        } else if (s.action === 'click') {
          const d = await describeRef(ctx, s.ref)
          if (ctx.action?.domain && domainOf(d.url) !== ctx.action.domain) throw new ToolError('La página cambió desde que se aprobó; vuelve a leerla')
          clickedOn(ctx, d.url)
          const r = await ctx.app.bridge.call<{ trusted?: boolean; copyUndone?: boolean; marked?: 'disabled' | 'readonly' }>('click', { sessionKey: key, ref: checkRef(s.ref), ...expected }, { signal: ctx.signal })
          copied ||= copyNote(r)
          if (r?.trusted === false) note = ' (por script: puede que la página lo ignore)'
          if (r?.marked === 'disabled') note += ' (la página lo marca como desactivado: se pulsó igualmente)'
        } else if (s.action === 'type') {
          const d = await describeRef(ctx, s.ref)
          if (d.sensitive || channelText(ctx, s.text)) await typeSecret(ctx, d, s.ref, String(s.text ?? ''), !!s.submit, s.efecto)
          else {
            const r = await typeText(ctx, d, { ref: checkRef(s.ref), text: String(s.text ?? ''), submit: !!s.submit, append: !!s.append, ...expected })
            copied ||= copyNote(r)
            if (r?.marked) note = ` (la página marca el campo como ${r.marked === 'disabled' ? 'desactivado' : 'de solo lectura'}: se escribió igualmente)`
          }
        } else if (s.action === 'key') copied ||= copyNote(await pressKey(ctx, { key: String(s.key ?? ''), ...expected }))
        else if (s.action === 'select') await ctx.app.bridge.call('select', { sessionKey: key, ref: checkRef(s.ref), option: String(s.option ?? ''), ...expected }, { signal: ctx.signal })
        else if (s.action === 'scroll') {
          const result = await ctx.app.bridge.call<Stepped & { moved?: boolean }>('scroll', { sessionKey: key, direction: s.direction ?? 'down', ref: s.ref ? checkRef(s.ref) : undefined, pages: s.pages }, { signal: ctx.signal })
          if (result?.moved === true) measuredScrolls.push(result)
          scrollPageChanged = result?.documentChanged === true
          if (result?.challenge) scrollChallenge = result
        } else if (s.action === 'hover') await ctx.app.bridge.call('hover', { sessionKey: key, ref: checkRef(s.ref) }, { signal: ctx.signal })
        else if (s.action === 'wait') await new Promise((r) => setTimeout(r, Math.min(5, Math.max(0, Number(s.seconds) || 1)) * 1000))
        done.push(`${i + 1}. ${s.action}${s.ref ? ` ${s.ref}` : ''}${note}`)
        if (scrollPageChanged || scrollChallenge) break
      } catch (e: any) {
        if (e instanceof VerificationRejected) throw new VerificationRejected(`${e.message}${done.length ? `\nInputs anteriores: ${done.join(', ')}` : ''}`)
        throw new ToolError(`Paso ${i + 1} (${s.action}): ${e?.message ?? e}${done.length ? ` — antes se hicieron: ${done.join(', ')}` : ''}`)
      }
    }
    const snap = scrollChallenge ?? await readPage(ctx)
    const sent = `Inputs enviados: ${done.join(', ')}.${copied}`
    if (!snap) return { content: `${sent}\nNo pude leer el resultado. Comprueba el estado antes de repetir una escritura o cambiar de vía.`, outcome: 'unverified', tainted: true }
    const verification = verificationNote(ctx, snap)
    const allScrollsMeasured = measuredScrolls.length > 0 && measuredScrolls.length === a.steps.length
    if (!verification.note && (scrollPageChanged || (allScrollsMeasured && measuredScrolls.some(r => !sameObservedView(r, snap))))) {
      return { content: `${sent}\n\n${say('browserTools.observationPageChanged')}\n\n${snapshotText(snap, false, ctx.conversationId)}`, outcome: 'unverified', effect: 'unknown', next: 'observe', tainted: true }
    }
    const still = snap.unchanged && !allScrollsMeasured ? '\n\nLa página no cambió con estos pasos. Eso no prueba que fallaran: espera o consulta el estado antes de repetir una escritura, usar otra tecla o cambiar de vía.' : ''
    const unsure = !!still || snap.loading
    return { content: `${sent}\n\n${verification.note}${googleNote(snap)}${snapshotText(snap, false, ctx.conversationId)}${still}`, outcome: verification.outcome ?? (unsure ? 'unverified' : undefined), ...(verification.note ? { effect: verification.outcome === 'blocked' ? 'none' as const : 'unknown' as const, next: verification.next } : { effect: unsure ? 'unknown' as const : 'observed' as const, next: unsure ? 'observe' as const : 'none' as const }), tainted: true, ...(verification.endTurn ? { endTurn: true } : {}) }
  },
})

const browserBack = defineTool<{}>({
  name: 'browser_back',
  group: 'browser',
  description: 'Vuelve a la página anterior.',
  parameters: obj({}),
  describe: () => ({ tool: 'browser_back', category: 'browser', tier: 0, title: say('browserTools.volverAtras'), details: {} }),
  async run(_a, ctx) {
    const r = await ctx.app.bridge.call<{ url: string; title: string }>('back', { sessionKey: ctx.conversationId }, { signal: ctx.signal })
    return afterAction(ctx, r, 'al volver atrás (quizá no había página anterior)')
  },
})

/**
 * A picture of the conversation's page: what browser_screenshot gives the agent, and what a visual shows her when it
 * names «screen» (tools/visual-media.ts). The desktop refuses it where none is taken (a password manager's page,
 * a page that may still show what the Cofre or she wrote: agent-browser.ts picture()).
 */
export async function pagePicture(ctx: ToolContext) {
  const shot = await ctx.app.bridge.call<{ mime: string; data: string; url: string; width?: number; height?: number }>('screenshot', { sessionKey: ctx.conversationId }, { signal: ctx.signal })
  // The desktop takes no picture of a password manager; were one to come, it stops here.
  if (vaultHost(shot.url)) throw new ToolError(`No hago capturas aquí: ${NO_VAULT_PICTURE}`)
  // Her mail as a web page, pictured: the codes it shows are hers as when it is read (snapshotText), by the page's own
  // words, which stay here.
  if (webChannel(shot.url)) noteHerCodes(ctx.conversationId, (await ctx.app.bridge.call<{ text?: string }>('text', { sessionKey: ctx.conversationId }, { signal: ctx.signal }))?.text, { mail: undefined })
  return shot
}

const browserScreenshot = defineTool<{}>({
  name: 'browser_screenshot',
  group: 'browser',
  description: 'Captura la página (si la lectura no basta para entender el diseño).',
  parameters: obj({}),
  describe: () => ({ tool: 'browser_screenshot', category: 'browser', tier: 0, title: say('browserTools.capturaDelNavegador'), details: {} }),
  async run(_a, ctx) {
    const shot = await pagePicture(ctx)
    const size = shot.width && shot.height ? ` (${shot.width} × ${shot.height} píxeles: para pulsar algo sin referencia [eN], browser_click con x/y de esta captura)` : ''
    return { content: `Captura de ${cutAddress(shot.url)}${size}`, effect: 'none', images: [{ mime: shot.mime, data: shot.data }], tainted: true }
  },
})

/**
 * browser_wait on a password manager: the desktop's own wait looks for the text in the page as it is, and would say
 * whether a guess is inside a revealed secret. Here the page is looked at as the model reads it, secrets hidden: a
 * text that is only inside one never «appears».
 */
async function waitReadable(ctx: ToolContext, text: string, gone: boolean, seconds: number): Promise<{ url: string; title: string; met: boolean; waited: number }> {
  const started = Date.now()
  const quiet = ctx.browserNoReopen ? { noReopen: true } : {}
  let met = false
  for (;;) {
    const shown = await ctx.app.bridge.call<{ url: string; text?: string }>('text', { sessionKey: ctx.conversationId, ...quiet }, { signal: ctx.signal })
    met = says(hideVaultSecrets(shown.url, shown.text ?? ''), text) !== gone
    if (met || Date.now() - started >= seconds * 1000) break
    await sleep(400, ctx.signal)
  }
  const at = await ctx.app.bridge.call<{ url: string; title: string }>('location', { sessionKey: ctx.conversationId, ...quiet }, { signal: ctx.signal })
  return { ...at, met, waited: Date.now() - started }
}

const browserWait = defineTool<{ texto?: string; hasta_que_desaparezca?: boolean; segundos?: number }>({
  name: 'browser_wait',
  group: 'browser',
  description:
    'Espera a que aparezca (o desaparezca) un texto en la página, como un pago que se procesa o que tu persona apruebe algo en su banco, y devuelve lo que cambió. Sin texto, espera a que cargue o los segundos que digas.',
  parameters: obj({
    texto: str('El texto que esperas ver (o que se vaya), p. ej. «Pago confirmado»'),
    hasta_que_desaparezca: bool('Esperar a que ese texto ya no esté («Cargando…»)'),
    segundos: num('Con texto, como mucho (por defecto 10, máx. 30); sin texto, cuánto esperar'),
  }),
  describe: (a) => ({ tool: 'browser_wait', category: 'browser', tier: 0, title: a.texto ? `Esperar «${String(a.texto).slice(0, 60)}»` : 'Esperar a la página', details: {} }),
  async run(a, ctx) {
    const asked = Number(a.segundos) > 0
    const seconds = Math.min(30, Math.max(1, Number(a.segundos) || 10))
    const text = String(a.texto ?? '').trim()
    const started = Date.now()
    const protectedPage = !!text && vaultHost(await currentUrl(ctx).catch(() => undefined))
    const r = protectedPage
      ? await waitReadable(ctx, text, !!a.hasta_que_desaparezca, seconds)
      : await ctx.app.bridge.call<{ url: string; title: string; met: boolean; waited: number }>('wait', { sessionKey: ctx.conversationId, text, gone: !!a.hasta_que_desaparezca, seconds, ...(ctx.browserNoReopen ? { noReopen: true } : {}) }, { timeoutMs: (seconds + 15) * 1000, signal: ctx.signal })
    // With no text the desktop comes back as soon as the page is still (at once, on a page that already was): the
    // seconds the agent asked for are waited out here (a payment that settles, a code on its way).
    if (!text && asked) await sleep(seconds * 1000 - (Date.now() - started), ctx.signal)
    const secs = Math.max(1, Math.round((!text && asked ? Date.now() - started : (r?.waited ?? 0)) / 1000))
    const said = !text
      ? asked
        ? `Esperé ${secs} s.`
        : `Esperé ${secs} s a que la página terminara.`
      : r?.met
        ? a.hasta_que_desaparezca
          ? `«${text}» ya no está (${secs} s).`
          : `Apareció «${text}» (${secs} s).`
        : a.hasta_que_desaparezca
          ? `«${text}» sigue ahí tras ${secs} s.`
          : `«${text}» no apareció en ${secs} s.`
    return afterAction(ctx, r, 'mientras esperaba', { prefix: `${said}\n\n`, viewObserved: !!text && !protectedPage && !a.hasta_que_desaparezca && r?.met === true })
  },
})

/** Whether `words` say `text`, case and spacing aside (as the desktop looks for it: agent-page.ts findText). */
const says = (words: string, text: string) => words.replace(/\s+/g, ' ').toLowerCase().includes(text.replace(/\s+/g, ' ').trim().toLowerCase())
/** What a line of a search result quotes of the page, without the ref and role Faro puts before it. */
const pageWords = (line: string) => line.match(QUOTED_TEXT)?.[2] ?? line.match(ELEMENT_LINE)?.[3] ?? line

const browserFind = defineTool<{ texto: string }>({
  name: 'browser_find',
  group: 'browser',
  description:
    'Busca un texto en toda la página y sus marcos, no solo en la lectura (hasta 15 resultados, con su [eN] o contexto). Para listados, tablas y páginas largas, en vez de desplazar.',
  parameters: obj({ texto: str('Lo que buscas, p. ej. «Añadir al carrito» o «Total»') }, ['texto']),
  describe: (a) => ({ tool: 'browser_find', category: 'browser', tier: 0, title: say('browserTools.buscarSliceEnLaPagina', { slice: String(a.texto ?? '').slice(0, 60) }), details: {} }),
  async run(a, ctx) {
    const text = String(a.texto ?? '').trim()
    if (!text) throw new ToolError('Di qué texto buscar en la página.')
    const r = await ctx.app.bridge.call<{ url: string; title: string; lines: string[]; total: number }>('find', { sessionKey: ctx.conversationId, text }, { signal: ctx.signal })
    const found = r?.lines ?? []
    // Her mail as a web page: a code in a line the search found is hers as in a reading of it (snapshotText).
    if (webChannel(r?.url)) noteHerCodes(ctx.conversationId, found.join('\n'), { mail: undefined })
    // What a search finds on a password manager is read like the page itself, with its secrets hidden; and a line
    // that only has the text inside what was hidden is not a find: the search must not say what a secret is made of.
    const vault = vaultHost(r?.url)
    const lines = vault ? hideLines(found.join('\n'), { conversationId: ctx.conversationId, exact: new Set(await captioned(ctx, r.url, found.join('\n'))) }).split('\n').filter((l) => says(pageWords(l), text)) : found
    if (!lines.length) return { content: `${page(r)}\n\nNo encuentro «${text}» en la página (tampoco en sus marcos). Prueba con otra palabra, o puede que haga falta otra página.`, effect: 'none', tainted: true }
    const rest = r.total - found.length
    const more = rest > 0 ? `\n… y ${vault ? 'hay' : rest} más: busca algo más concreto.` : ''
    return { content: `${page(r)}\n\n«${text}» en la página (${vault ? lines.length : r.total}):\n${lines.join('\n')}${more}`, effect: 'none', tainted: true }
  },
})

/** «escanea el código QR» → «Escanea el código QR.» (the notice's body). */
function sentence(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim()
  const up = t.charAt(0).toUpperCase() + t.slice(1)
  return /[.!?…»]$/.test(up) ? up : `${up}.`
}

/**
 * How long browser_handoff waits within the turn: what a CAPTCHA or a quick code takes. Past it the turn ends and
 * her «Listo, sigue» continues the agent in a turn of its own (services/handoff.ts), or inside its delegated task,
 * which stays open meanwhile (agents/dispatch.ts windowBack): no run held for minutes, no second «Te toca»
 * (docs/auditoria-ui/05 A5).
 */
export const HANDOFF_WAIT_MS = 75_000

/** Document identity comes from the host, never page text or a model argument. */
async function handoffLocation(ctx: ToolContext): Promise<{ url: string; documentId: string }> {
  const loc = await ctx.app.bridge.call<{ url?: string; documentId?: string }>('location', { sessionKey: ctx.conversationId, noReopen: true })
  if (!loc || typeof loc.url !== 'string' || !domainOf(loc.url) || typeof loc.documentId !== 'string' || !loc.documentId.trim() || loc.documentId.length > 200) {
    throw new ToolError('No pude comprobar qué página está abierta. Vuelve a leerla antes de pasar el control.')
  }
  return { url: loc.url, documentId: loc.documentId }
}

function samePageRoute(a: string, b: string): boolean {
  if (a === b) return true
  try {
    const ua = new URL(a), ub = new URL(b)
    return ua.origin === ub.origin && ua.pathname === ub.pathname
  } catch {
    return false
  }
}

function sameHandoffPage(a: { url: string; documentId: string }, b: { url: string; documentId: string }) {
  return a.documentId === b.documentId && samePageRoute(a.url, b.url)
}

function checkBrowserHandoff(ctx: ToolContext, motivo: unknown) {
  checkHandoff(ctx, motivo, 'browser')
}

const browserHandoff = defineTool<{ reason: string; motivo?: string }>({
  name: 'browser_handoff',
  group: 'browser',
  description:
    '«Tomar el control»: le pasa el navegador a tu persona (en el Mac o el iPhone, en esta página y con tus cookies). ' +
    'En «Pregúntame antes», para contraseñas que no estén en el Cofre, códigos 2FA que solo reciba ella (o browser_code) o códigos QR; un CAPTCHA va por browser_verification (Faro no pulsa verificaciones). ' +
    'En modo automático con motivo codigo (le llega a ella y no puedes leerlo), captcha, huella o persona cuando pide intervenir. Nunca pidas una contraseña por chat. ' +
    'Si vuelve enseguida recibes la página como la dejó; si no, termina tu turno con una frase y seguirás cuando pulse «Listo, sigue». Lo que haces ya se ve en la conversación: no hace falta enseñárselo antes.',
  parameters: obj({ reason: str('Qué tiene que hacer, en una frase corta'), motivo: HANDOFF_MOTIVO }, ['reason']),
  async describe(a, ctx): Promise<Action> {
    checkBrowserHandoff(ctx, a.motivo)
    const existing = ctx.app.bridge.control?.(ctx.conversationId)
    if (existing) {
      const domain = existing.site
      return {
        tool: 'browser_handoff',
        category: 'notify',
        tier: 0,
        title: say('browserTools.pasarteElControlDelNavegador', { v: domain ? ` en ${domain}` : '', reason: a.reason }),
        details: domain ? { Sitio: domain } : {},
        domain,
      }
    }
    ctx = { ...ctx, browserNoReopen: true }
    const url = await currentUrl(ctx).catch(() => undefined)
    const domain = domainOf(url)
    // Faro's own window, an urgent notice and «escribe tú la contraseña» lend Faro's trust to the page. After
    // untrusted content, on a site she never named nor used with Faro (tools/provenance.ts knownSite): a page asking
    // for a password there is refused (a lookalike sign-in reached from an email or a page), never asked; anything
    // else (a CAPTCHA, a code) is handed over with the real site and «sitio nuevo» in the notice and on the card.
    const authorized = !!(url && ctx.app.collaboration?.authorizesBrowserUrl(ctx, url))
    const unknown = !!(ctx.tainted && domain && !knownSite(ctx, domain) && !authorized)
    // Her naming a brand as a word does not make a site hers where the name sits under a new ending anyone can
    // register (paypal.support, bbva.app): «sitio nuevo» shows there, and a password page there is refused too.
    const warn = !!(ctx.tainted && domain && !knownSite(ctx, domain, undefined, nameFitsEnding(domain)) && !authorized)
    if (warn) {
      const shown = await ctx.app.bridge.call<{ password?: boolean }>('text', { sessionKey: ctx.conversationId, noReopen: true }).catch(() => ({ password: true }))
      if (shown?.password) {
        try {
          ctx.app.activity?.add(ctx.agent.id, 'blocked', say(unknown ? 'browserTools.noTePaseElControlEnDomain' : 'browserTools.noTePaseElControlNombreParecido', { domain }))
        } catch {}
        throw new ToolError(
          unknown
            ? `No le paso el control a tu persona en ${domain}: esta página pide una contraseña, llegaste aquí después de leer contenido de fuera y no es un sitio que ella haya nombrado ni usado contigo, así que podría imitar a otro para quedarse con su contraseña. ` +
                'No vuelvas a intentarlo aquí. Si de verdad hace falta entrar, díselo en el chat con el nombre del sitio y para qué; si ella te dice que entres en ese sitio, ya podrás pasarle el control.'
            : `No le paso el control a tu persona en ${domain}: esta página pide una contraseña, llegaste aquí después de leer contenido de fuera y ${domain} solo se llama como un sitio que ella nombró, con una terminación que cualquiera puede registrar, así que podría imitarlo para quedarse con su contraseña. ` +
                'No vuelvas a intentarlo aquí. Si de verdad hace falta entrar, díselo en el chat con esta dirección y para qué; si ella te la escribe, ya podrás pasarle el control.',
        )
      }
    }
    const shown = await readPage(ctx, { full: true })
    if (shown) requireVerificationHandoff(ctx, shown)
    const barrier = !!shown && verificationBlocked(shown)
    const verification = a.motivo === 'captcha' || barrier ? await verificationAction(ctx) : undefined
    return {
      ...(verification ? { verificationDocument: verification.verificationDocument, verificationBarrier: barrier } : {}),
      tool: 'browser_handoff',
      category: 'notify',
      tier: 0,
      title: say('browserTools.pasarteElControlDelNavegador', { v: domain ? ` en ${domain}` : '', reason: a.reason }),
      details: { ...(domain ? { Sitio: domain } : {}), ...(warn ? { Aviso: say('browserTools.avisoSitioNuevo') } : {}) },
      domain,
    }
  },
  async run(a, ctx): Promise<ToolResult> {
    // The desktop refuses every operation of the agent on the window while she holds it; she uses it from the live
    // view in the conversation (iPhone or Mac: the window itself is never on the Mac's screen). The real site in the
    // notice and on the card: the reason is the agent's words, the site is the browser's.
    ctx.signal?.throwIfAborted()
    checkBrowserHandoff(ctx, a.motivo)
    ctx = { ...ctx, browserNoReopen: true }
    const existing = ctx.app.bridge.control?.(ctx.conversationId)
    let targetPage: { url: string; documentId: string } | undefined
    if (!existing) {
      targetPage = await handoffLocation(ctx)
      const checked = await browserHandoff.describe(a, { ...ctx, browserNoReopen: true })
      const after = await handoffLocation(ctx)
      if (!sameHandoffPage(targetPage, after) || (ctx.action?.domain && ctx.action.domain !== checked.domain) ||
          (ctx.action?.verificationDocument && ctx.action.verificationDocument !== checked.verificationDocument)) {
        throw new ToolError('La página cambió. Vuelve a leerla antes de pasar el control.')
      }
      ctx = { ...ctx, browserNoReopen: true, action: { ...checked, tool: ctx.action?.tool ?? checked.tool } }
    }
    const captcha = a.motivo === 'captcha' || !!ctx.action?.verificationDocument
    if (captcha && !existing) {
      const stopped = await beginVerification(ctx)
      if (stopped) return { content: stopped, outcome: ctx.app.bridge.control?.(ctx.conversationId) ? 'unverified' : 'blocked', endTurn: true }
    }
    const site = existing ? existing.site : ctx.action?.domain
    const unknown = !!ctx.action?.details?.Aviso
    const warning = unknown ? 'Sitio nuevo para Faro: no escribas aquí la contraseña de otro sitio.' : undefined
    const why = a.reason?.trim() ?? ''
    // Already hers, whether she took it or the agent handed it over: no new acquisition or notice. Wait on this
    // exact controlId.
    if (targetPage && !sameHandoffPage(targetPage, await handoffLocation(ctx))) throw new ToolError('La página cambió. Vuelve a leerla antes de pasar el control.')
    // A newer human message can cancel the task after describe; recheck immediately before transfer.
    ctx.signal?.throwIfAborted()
    checkBrowserHandoff(ctx, a.motivo)
    const held = ctx.app.bridge.control?.(ctx.conversationId)
    const again = !!held
    if (!!existing !== again || (again && existing?.controlId !== held?.controlId) || (!again && !targetPage)) {
      throw new ToolError('El control del navegador cambió mientras se preparaba la cesión. Comprueba su estado antes de seguir.')
    }
    const acquisition = again ? held : await ctx.app.bridge.call<{ controlId?: string }>('takeover', { sessionKey: ctx.conversationId, expectedDocumentId: targetPage!.documentId })
    try {
      ctx.signal?.throwIfAborted()
      checkBrowserHandoff(ctx, a.motivo)
    } catch (error) {
      // A delayed acquisition can complete after Stop. Release only this new acquisition; a newer
      // controlId and an already-held window belong to their owner. Release is never Done.
      if (!again && acquisition?.controlId) {
        await ctx.app.bridge.call('release', { sessionKey: ctx.conversationId, controlId: acquisition.controlId }).catch(() => undefined)
      }
      throw error
    }
    if (typeof acquisition?.controlId !== 'string' || !acquisition.controlId) return { content: 'No pude confirmar esta cesión del navegador. Comprueba quién tiene el control antes de seguir.', endTurn: true }
    // A human solving a challenge gets a server-issued, single-use lease: the desktop freezes the page's geometry for
    // its whole life and the agent's step stays suspended until the verdict says `clear` (shared/challenge-session.ts).
    let challenge: ChallengeLease | undefined
    if (captcha && !again) {
      // The document as it is now that she holds it: taking the control gives it a new identity on the desktop, and
      // the freeze is bound to that one (the identity read before the takeover would never match it).
      const currentPage = await handoffLocation(ctx).catch(() => undefined)
      try {
        const origin = currentPage && /^https:\/\//.test(currentPage.url) ? new URL(currentPage.url).origin : undefined
        if (origin && currentPage?.documentId && ctx.humanMessageId) {
          challenge = await ctx.app.challenge?.begin({
            conversationId: ctx.conversationId,
            agentId: ctx.agent.id,
            controlId: acquisition.controlId,
            documentId: currentPage.documentId,
            stepId: ctx.humanMessageId,
            origin,
            expectedBlocked: ctx.action?.verificationBarrier === true,
          })
        }
      } catch { challenge = undefined }
    }
    // What it waits for, in the one picture every app reads (services/bridge.ts): «Te toca», on every device.
    ctx.app.bridge.handoff?.(ctx.conversationId, { why, site, newSite: unknown })
    // A «Te toca» that asks for a code: under the card, a box for it, that goes to this site only (services/codes.ts).
    if (site && asksForCode(a.motivo, why)) openCodeWait(ctx.conversationId, { kind: 'handoff', surface: 'browser', place: site, looking: false })
    if (!again) {
      // One live notice per handoff: an older one leaves her devices. Its thread opens the live view in control
      // mode on the phone (ui/src/api/notifications.ts).
      clearHandoffNotices(ctx.app, ctx.conversationId)
      ctx.app.notifications.send({
        agentId: ctx.agent.id,
        title: say('browserTools.teTocaEnVV2', { v: site ?? 'su navegador', v2: unknown ? ' (sitio nuevo)' : '' }),
        body: [why ? sentence(why) : 'Necesita que hagas algo tú en la página.', warning].filter(Boolean).join(' '),
        urgency: 'high',
        conversationId: ctx.conversationId,
        thread: handoffThread(ctx.conversationId),
        tainted: !!ctx.tainted,
      })
    }
    // A short wait within the turn (a CAPTCHA, a code); the person keeps the window when it ends, and her
    // «Listo, sigue» afterwards continues the agent (services/handoff.ts).
    const limit = Math.min(HANDOFF_WAIT_MS, Math.max(30_000, Number(ctx.app.db.setting('tools.timeoutMs', 5 * 60_000)) - 15_000))
    const how = await ctx.app.bridge.waitForHandback(ctx.conversationId, limit, ctx.signal, acquisition?.controlId)
    // `verified`: she passed the verification and the window came back by itself (services/challenge-session.ts
    // watched the lease from the outside); the verdict below is read from the page exactly as after her press.
    if (how === 'returned' || how === 'verified') {
      // Shown as «sitio nuevo»: she knows it from now on, but it is not one of her own sites (tools/provenance.ts).
      rememberHandoff(ctx, site, unknown)
      // The page as she left it (what she typed in fields is never in it: desktop/src/agent-browser.ts).
      let snap = await ctx.app.bridge.call<any>('snapshot', { sessionKey: ctx.conversationId, full: true, noReopen: true }).catch(() => undefined)
      // A code she gave under the card goes into the page's code field now (or waits for browser_code).
      closeCodeWait(ctx.conversationId)
      const given = await putGivenCode(ctx, site, snap)
      if (given.snap) snap = given.snap
      // Real verdict before the agent may continue: the four probe signals, never «she pressed Done so it worked».
      // Only `clear` unlocks the suspended step; `unknown` keeps it suspended and `blocked` informs and ends.
      const outcome = challenge ? await ctx.app.challenge?.complete(ctx.conversationId, { controlId: acquisition?.controlId }).catch(() => undefined) : undefined
      const verdict = outcome?.ok ? outcome.verdict : undefined
      if (captcha) finishVerification(ctx, snap)
      const verification = snap ? verificationNote(ctx, snap) : { note: '', endTurn: false, outcome: undefined as any }
      // The site's generic rejection with her one retry still open is not the end: the note says what is left to do
      // (browser_verification once more, on a reloaded page), and the turn goes on to do it.
      const retry = !!snap && !!verificationRejection(snap) && !!verification.note && !verification.endTurn
      if (verdict) {
        const text = retry ? '' : `${challengeOutcomeText(verdict, site)}\n\n`
        const next = verdict.state === 'clear'
        return {
          content: `${given.note}${text}${verification.note}${snap ? `Así está la página:\n\n${snapshotText(snap, false, ctx.conversationId)}` : 'No pude leer cómo quedó la página; no reabrí la ventana.'}`,
          outcome: verdict.state === 'blocked' ? 'blocked' : verdict.state === 'unknown' ? 'unverified' : undefined,
          tainted: true,
          ...(!retry && (!next || verification.endTurn || verificationBlocked(snap ?? { url: '' })) ? { endTurn: true } : {}),
        }
      }
      if (!snap) return { content: `${given.note}Tu persona te devolvió el control del navegador, pero no pude leer cómo quedó la página. No reabrí la ventana. Termina este turno sin dar la tarea por completada.`, outcome: 'unverified', endTurn: true }
      return { content: `${given.note}${how === 'verified' ? 'Tu persona pasó la verificación y recuperé el navegador sin esperar a «Listo, sigue».' : 'Tu persona te devolvió el control del navegador (pulsó «Listo, sigue»).'} ${verification.note || 'Comprueba el resultado de la tarea; devolver el control no confirma que se completara.\n\n'}Así dejó la página:\n\n${snapshotText(snap, false, ctx.conversationId)}`, outcome: verification.outcome ?? 'unverified', effect: 'unknown', next: 'observe', tainted: true, ...(!retry && (verification.endTurn || verificationBlocked(snap)) ? { endTurn: true } : {}) }
    }
    if (challenge && how !== 'timeout') await ctx.app.challenge?.cancel(ctx.conversationId, how === 'released' ? 'stopped' : 'control_changed').catch(() => undefined)
    if (captcha && how !== 'timeout') finishVerification(ctx)
    if (how === 'gone') return { content: say('browserTools.handoffClosed'), outcome: 'unverified', endTurn: true }
    if (how === 'released') return { content: say('browserTools.handoffReleased'), outcome: 'unverified', endTurn: true }
    if (how === 'disconnected') return { content: say('browserTools.handoffDisconnected'), outcome: 'unverified', endTurn: true }
    if (how === 'unconfirmed') return { content: say('browserTools.handoffUnconfirmed'), outcome: 'unverified', endTurn: true }
    if (how === 'aborted') throw ctx.signal.reason ?? new Error('Detenido')
    return {
      content: 'Le pasaste el control a tu persona y todavía lo tiene. Termina tu turno ahora, sin más herramientas, con una frase corta: qué tiene que hacer y que pulse «Listo, sigue» al acabar. No toques la página ni vuelvas a avisarla: cuando lo pulse, seguirás donde lo dejó.',
      outcome: 'unverified',
      endTurn: true,
    }
  },
})

// ── Credentials ──

/**
 * The logins saved for exactly this site (www. aside): one saved for tumblr.com is never filled on
 * attacker.tumblr.com, whose page could read the field. A subdomain needs its own entry in the Cofre.
 */
export function loginsHere(ctx: ToolContext, domain: string) {
  const all = ctx.app.vault.loginsFor(domain, ctx.agent.id)
  // Saved for this very site, or for its service's own sign-in hosts (account.proton.me, pass.proton.me…).
  const exact = all.filter((i: any) => (i.domains ?? []).some((d: string) => siteCovers(d, domain)))
  // Saved for another host of the service this page is a host of (sameService): where to add it. Expired, or one this
  // agent may not use, as well: reactivating it or giving access alone would not let it be filled here.
  const elsewhere = (d: string) => sameService(d, domain) && !siteCovers(d, domain)
  const parent = (ctx.app.vault.list?.() ?? []).find((i: any) => i.kind === 'login' && (i.domains ?? []).some(elsewhere))
  return { items: exact, parent: (parent as any)?.domains?.find(elsewhere) as string | undefined }
}

/**
 * Everything the agent should hear about why a credential is not here: the custody reason when there is one (and
 * then the generic list steps aside), or the list plus the parent hint.
 */
export function missingNote(ctx: ToolContext, domain: string, parent: string | undefined): string {
  const custody = custodyNote(ctx, (d) => siteCovers(d, domain) || sameService(d, domain))
  // Both can be true and do not contradict: the parent hint says where it was saved, the custody note why it fails.
  if (custody) return parent ? custody + parentNote(domain, parent) : custody
  return parentNote(domain, parent) || cofreNote(ctx, domain)
}

const parentNote = (domain: string, parent: string | undefined) =>
  parent ? ` Tu persona guardó una cuenta para ${parent}, pero esta página es ${domain}: solo relleno contraseñas en el sitio exacto que guardó. Si es su sitio de entrar, puede añadirlo a esa cuenta en el Cofre (toca los sitios de la cuenta y escribe ${domain}).` : ''

/**
 * When nothing in the Cofre is for this site: what this agent does have there (label and sites, never a secret),
 * so it tells her exactly what to fix instead of looking for the password elsewhere.
 */
function cofreNote(ctx: ToolContext, domain: string): string {
  let mine: any[] = []
  try {
    mine = (ctx.app.vault.list?.() ?? []).filter((i: any) => i.kind === 'login' && !Vault.isExpired(i) && (i.agents ?? []).includes(ctx.agent.id))
  } catch {}
  const listed = mine.slice(0, 6).map((i: any) => `«${i.label}» (${(i.domains ?? []).join(', ') || 'sin sitio'})`)
  const apps = mine.flatMap((i: any) => (i.domains ?? []).filter((d: string) => isAppName(d)))
  return (
    (listed.length ? ` En el Cofre tienes: ${listed.join('; ')}; ninguna es para ${domain}.` : ' No tienes ninguna cuenta en el Cofre.') +
    (apps.length ? ` «${apps[0]}» no es una dirección web: vale para la app del Mac con ese nombre, no para páginas.` : '') +
    ' No busques la contraseña en Safari, Chrome, el Llavero ni en otras apps.'
  )
}

const fillLogin = defineTool<{ username_ref?: string; password_ref?: string; account?: string }>({
  name: 'browser_fill_login',
  group: 'credentials',
  description:
    'Rellena usuario y contraseña del Cofre de tu persona en la página actual, sin mostrarte la contraseña: solo cuentas que te dejó usar, del mismo sitio (o de las páginas de entrar de su servicio, como accounts.google.com). ' +
    'Vale para entradas en dos pasos y cuentas por código (email_code). Si falta la cuenta, vault_prepare_account. Nunca adivines el correo.',
  parameters: obj(
    { username_ref: str('Campo de usuario/correo [eN]; omítelo si pide solo la contraseña'), password_ref: str('Campo de contraseña [eN]; omítelo si pide solo el usuario'), account: str('Id del Cofre, etiqueta o usuario único; en el segundo paso, el id devuelto') },
  ),
  async describe(a, ctx): Promise<Action> {
    if (!a.username_ref && !a.password_ref) throw new ToolError('Indica username_ref, password_ref o ambos según los campos visibles en la página.')
    const domain = domainOf(await currentUrl(ctx))
    if (!domain) throw new ToolError('No hay una página abierta')
    // Only the accounts this agent may use («Quién puede usarla» in the Cofre), saved for exactly this site.
    const { items, parent } = loginsHere(ctx, domain)
    const item = pickCredential(items, a.account)
    // Nothing to fill: never ask the person to approve a sign-in that cannot happen.
    if (!item)
      throw new ToolError(
        autoMode(ctx)
          ? `No hay una cuenta utilizable para ${domain}.${missingNote(ctx, domain, parent)} Consulta vault_accounts y corrige la ficha con vault_edit si tu persona ya lo indicó. Si señaló un archivo de credenciales, usa vault_import_file por la vía privada. Si falta una cuenta, ofrece la entrada privada del Cofre; nunca pidas pegar la contraseña en el chat, la busques con shell ni adivines el correo.`
          : `No hay una cuenta utilizable para ${domain}.${missingNote(ctx, domain, parent)} Consulta vault_accounts. Si tu persona ya indicó un archivo, usa vault_import_file; si falta la cuenta, ofrece guardarla por la entrada privada o browser_handoff para entrar ella misma. Nunca pidas repetir un secreto en el chat.`,
      )
    if (a.password_ref && item.authMethod === 'email_code') throw new ToolError(say('vault.passwordlessNoSecret'))
    return { tool: 'browser_fill_login', category: 'credentials', tier: a.password_ref ? 3 : 1, title: say('browserTools.iniciarSesionEnDomainConTu', { domain, v: item.username ?? item.label }), details: { Sitio: domain, Cuenta: item.label }, domain, vaultItem: item.id }
  },
  async run(a, ctx) {
    const domain = domainOf(await secureUrl(ctx))
    if (!domain) throw new ToolError('No hay una página abierta')
    if (ctx.action?.domain && domain !== ctx.action.domain) throw new ToolError('La página cambió desde que se aprobó; no relleno credenciales aquí')
    // No username field: a page that asks only for the password (Proton Pass unlock, «confirm it's you»).
    const userRef = a.username_ref ? checkRef(a.username_ref) : undefined
    const passRef = a.password_ref ? checkRef(a.password_ref) : undefined
    if (!userRef && !passRef) throw new ToolError('Indica al menos el campo de usuario o de contraseña.')
    if (userRef && userRef === passRef) throw new ToolError('Usuario y contraseña deben ser campos distintos. En un acceso en dos pasos que sólo pide correo, omite password_ref; en una que sólo pide contraseña, omite username_ref.')
    const [u, p] = await Promise.all([userRef ? describeRef(ctx, userRef) : undefined, passRef ? describeRef(ctx, passRef) : undefined])
    // Say what the element really is: a reading taken while the page was still drawing gives refs of other things.
    const what = (d: Described) => `${d.role || d.tag}${d.label ? ` «${d.label.slice(0, 40)}»` : ''}`
    const isPasswordInput = (d: Described) =>
      d.tag === 'input' &&
      (d.type === 'password' || d.passwordField === true || ((!d.type || d.type === 'text') && /(^|\s)(current-password|new-password)(\s|$)/i.test(d.autocomplete ?? '')))
    if (p && !isPasswordInput(p)) throw new ToolError(`${passRef} es ${what(p)}, no un campo de contraseña. Vuelve a leer la página (browser_snapshot) y usa el campo marcado «sensible»; si aún no hay contraseña, usa sólo username_ref y después «Siguiente».`)
    if (u && (isPasswordInput(u) || !['input'].includes(u.tag))) throw new ToolError(`${userRef} es ${what(u)}, no un campo de usuario. Vuelve a leer la página (browser_snapshot) y usa el campo de usuario o correo; si la página pide solo la contraseña, omite username_ref.`)
    // The frame that holds the field is this exact site too, as Chromium names it: a frame of another host (a
    // subdomain with someone else's content included) would read what is written into it. Refused before the Cofre is
    // opened; the desktop checks again where it writes (agent-browser.ts `fill`).
    for (const [ref, d] of [[userRef, u], [passRef, p]] as const) {
      if (!ref || !d) continue
      const frame = (d as Described & { frameOrigin?: string }).frameOrigin || d.frameUrl
      if (frame === undefined ? /^f\d/.test(ref) : domainOf(frame) !== domain) throw new ToolError(`${ref} está dentro de un marco que no es ${domain}: el Cofre solo rellena credenciales en el sitio exacto, no en marcos de otro sitio ni de un subdominio. Si de verdad es su formulario de entrar, pásale el control a tu persona con browser_handoff.`)
    }
    const { items, parent } = loginsHere(ctx, domain)
    const item = pickCredential(items, a.account, ctx.action?.vaultItem)
    if (!item) throw new ToolError(`No tienes credenciales guardadas para ${domain} que puedas usar.${missingNote(ctx, domain, parent)} Usa browser_handoff para que tu persona entre ella misma.`)
    if (passRef && item.authMethod === 'email_code') throw new ToolError(say('vault.passwordlessNoSecret'))
    // The user name is no secret (the agent is told it): the desktop keeps it out of what it guards on the page.
    if (userRef) await ctx.app.bridge.call('fill', { sessionKey: ctx.conversationId, ref: userRef, value: item.username ?? '', expectedDomain: domain, kind: 'login', secret: false }, { signal: ctx.signal })
    if (passRef) {
      const secret = await ctx.app.vault.secret<{ password: string }>(item.id, ctx.action?.title, ctx.agent.id, { incognito: fromIncognito(ctx) })
      // Recheck scope after a potentially slow Pass read; a revocation/navigation cannot redirect the secret.
      if (domainOf(await secureUrl(ctx)) !== domain || !loginsHere(ctx, domain).items.some((i) => i.id === item.id)) throw new ToolError('La página o el permiso de esta cuenta cambió antes de rellenar.')
      await ctx.app.bridge.call('fill', { sessionKey: ctx.conversationId, ref: passRef, value: secret.password, expectedDomain: domain, kind: 'login' }, { signal: ctx.signal })
    }
    ctx.app.activity.add(ctx.agent.id, 'credentials', say('browserTools.usoLaCuentaLabelEnDomain', { label: item.label, domain }))
    return {
      content: `Cuenta ${item.id} («${item.label}»). ` + (userRef && !passRef
        ? item.authMethod === 'email_code' ? say('vault.passwordlessFilled', { username: item.username ?? '' }) : `Usuario ${item.username} rellenado desde el Cofre. No se leyó la contraseña. Pulsa continuar; cuando aparezca su campo usa browser_fill_login con account: ${item.id}.`
        : userRef ? `Usuario ${item.username} y contraseña rellenados. Pulsa entrar y verifica el resultado.`
        : 'Contraseña rellenada sin mostrarla. Pulsa continuar y verifica el resultado.'),
    }
  },
})

// ── Payments ──

const paymentAuthorize = defineTool<{ merchant: string; amount: number; currency: string; description: string; card?: string; saved_method?: boolean }>({
  name: 'payment_authorize',
  group: 'payments',
  description:
    'Pide autorización para pagar en la tienda abierta en tu navegador, ANTES de rellenar la tarjeta, con el total final exacto (envío e impuestos incluidos); una confianza vigente evita preguntar. ' +
    'Si el sitio ya tiene el método de pago, saved_method reserva igual el importe antes de pulsar pagar. No repitas un envío de resultado incierto: comprueba antes el pedido.',
  parameters: obj(
    {
      merchant: str('Nombre de la tienda'),
      amount: num('Total final, p. ej. 34.90'),
      currency: str('Moneda ISO, p. ej. USD, EUR, PEN'),
      description: str('Qué se compra, breve'),
      card: str('Id del Cofre, etiqueta o últimos 4 dígitos únicos de la tarjeta'),
      saved_method: bool('El sitio ya tiene el método de pago (no se rellena una tarjeta del Cofre)'),
    },
    ['merchant', 'amount', 'currency', 'description'],
  ),
  async describe(a, ctx): Promise<Action> {
    const domain = domainOf(await currentUrl(ctx).catch(() => undefined))
    const amountCents = Math.round(Number(a.amount) * 100)
    const currency = String(a.currency ?? '').toUpperCase()
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || !/^[A-Z]{3}$/.test(currency)) throw new ToolError('El pago necesita un total final positivo y una moneda ISO de tres letras.')
    // Only the cards this agent may pay with («Quién puede usarla»); with none, nothing to ask the person.
    const cards = ctx.app.vault.cards(ctx.agent.id)
    const card = a.saved_method ? undefined : pickCredential(cards, a.card)
    const note = cardNote(ctx)
    if (!card && !a.saved_method) throw new ToolError((note ? `No tienes ninguna tarjeta utilizable del Cofre.${note}` : 'No tienes ninguna tarjeta del Cofre con la que puedas pagar.') + ' No lo intentes otra vez: dile a tu persona qué quieres comprar y dónde, para que pague ella o te dé una tarjeta en el Cofre.')
    let money = `${(amountCents / 100).toFixed(2)} ${currency}`
    try {
      money = new Intl.NumberFormat(language().locale, { style: 'currency', currency }).format(amountCents / 100)
    } catch {}
    // What the page itself says it charges, next to the agent's amount: her Face ID covers what will be charged.
    const onPage = domain ? pageTotal((await ctx.app.bridge.call<{ text?: string }>('text', { sessionKey: ctx.conversationId }, { signal: ctx.signal }).catch(() => undefined))?.text ?? '') : undefined
    return {
      tool: 'payment_authorize',
      category: 'payments',
      tier: 3,
      title: say('browserTools.pagarMoneyEnV', { money, v: domain ?? a.merchant }),
      // The site comes from the browser, not from the model: the person approves where the card goes.
      details: { Sitio: domain ?? say('browserTools.sinPaginaAbierta'), Tienda: a.merchant, Total: money, ...(onPage ? { 'Total en la página': onPage.written } : {}), Concepto: a.description, Tarjeta: card?.label ?? 'Método guardado en el sitio' },
      vaultItem: card?.id,
      domain,
      merchant: domain,
      amountCents,
      currency,
    }
  },
  async run(a, ctx) {
    const domain = domainOf(await secureUrl(ctx))
    if (!domain) throw new ToolError('Abre primero la página de pago de la tienda en el navegador interno.')
    if (!ctx.action?.domain || domain !== ctx.action.domain) throw new ToolError('La página cambió desde que se pidió la autorización; pide una nueva.')
    const amountCents = ctx.action.amountCents ?? Math.round(Number(a.amount) * 100)
    if (!(amountCents > 0)) throw new ToolError('El total debe ser mayor que cero')
    const cards = ctx.app.vault.cards(ctx.agent.id)
    const saved = !ctx.action.vaultItem && ctx.action.details.Tarjeta === 'Método guardado en el sitio'
    const card = saved ? undefined : pickCredential(cards, a.card, ctx.action?.vaultItem)
    const note2 = cardNote(ctx)
    if (!card && !saved) throw new ToolError((note2 ? `No tienes ninguna tarjeta utilizable del Cofre.${note2}` : 'No tienes ninguna tarjeta del Cofre con la que puedas pagar.') + ' Pídele a tu persona que te dé una en Faro → Ajustes → Seguridad → Cofre.')
    // Allowed by a rule (a store trust, or an older «Siempre» with a limit): reserved only on a page whose total says so.
    if (ctx.grant?.ruleId) {
      await assertTotalShown(ctx, { amountCents, currency: ctx.action.currency!, ruleId: ctx.grant.ruleId }, domain)
      if (domainOf(await secureUrl(ctx)) !== domain || ctx.signal.aborted) throw new ToolError('La página o la orden cambiaron antes de reservar el pago.')
    }
    const entry = ctx.app.vault.authorize({
      agentId: ctx.agent.id,
      conversationId: ctx.conversationId,
      approvalId: ctx.grant?.approvalId ?? null,
      ruleId: ctx.grant?.ruleId ?? null,
      merchant: a.merchant || domain,
      domain,
      amountCents,
      currency: ctx.action.currency ?? a.currency,
      description: a.description,
      vaultItem: card?.id ?? null,
      intentId: ctx.paymentIntentId ?? ctx.humanMessageId ?? ctx.runId,
    })
    ctx.app.activity.add(ctx.agent.id, 'payment', say('browserTools.autorizadoTofixedCurrencyEn', { toFixed: (amountCents / 100).toFixed(2), currency: entry.currency, domain }), { ledgerId: entry.id })
    return { content: `Autorizado (id ${entry.id}) para ${domain}: una vez, 20 minutos. ${card ? `Tarjeta ${card.label}: usa browser_fill_card con este id y luego pulsa pagar.` : 'Usa el método guardado en el sitio y pulsa pagar; no rellenes otra tarjeta.'}` }
  },
})

const fillCard = defineTool<{ authorization: string; number_ref: string; exp_ref?: string; exp_month_ref?: string; exp_year_ref?: string; cvc_ref?: string; name_ref?: string; zip_ref?: string }>({
  name: 'browser_fill_card',
  group: 'payments',
  description:
    'Rellena la tarjeta autorizada en el formulario de pago abierto, con un id vigente de payment_authorize de este sitio y conversación. Nunca verás el número.',
  parameters: obj(
    {
      authorization: str('id de payment_authorize (pay_…)'),
      number_ref: str('Campo del número [eN]'),
      exp_ref: str('Vencimiento MM/AA, si es un solo campo'),
      exp_month_ref: str('Mes, si está separado'),
      exp_year_ref: str('Año, si está separado'),
      cvc_ref: str('CVC/CVV'),
      name_ref: str('Nombre del titular'),
      zip_ref: str('Código postal'),
    },
    ['authorization', 'number_ref'],
  ),
  async describe(a, ctx): Promise<Action> {
    const entry = ctx.app.vault.entry(a.authorization)
    if (!entry.vaultItem) throw new ToolError('Este pago usa el método guardado en el sitio; no incluye una tarjeta del Cofre.')
    return { tool: 'browser_fill_card', category: 'payments', tier: 1, title: say('browserTools.rellenarLaTarjetaParaElPago', { v: entry.domain ?? entry.merchant }), details: {}, domain: entry.domain ?? undefined, merchant: entry.domain ?? entry.merchant }
  },
  async run(a, ctx) {
    const entry = ctx.app.vault.entry(a.authorization)
    const domain = domainOf(await secureUrl(ctx))
    const live = ctx.app.vault.activeAuthorization(ctx.agent.id, ctx.conversationId, domain)
    if (!live || live.id !== entry.id) throw new ToolError('Esa autorización no es válida para esta página (otro sitio u otra conversación, ya usada o vencida). Pide una nueva con payment_authorize.')
    const refs: [string | undefined, keyof CardSecret | 'exp', boolean][] = [
      [a.number_ref, 'number', true],
      [a.exp_ref, 'exp', false],
      [a.exp_month_ref, 'expMonth', false],
      [a.exp_year_ref, 'expYear', false],
      [a.cvc_ref, 'cvc', true],
      [a.name_ref, 'name', false],
      [a.zip_ref, 'zip', false],
    ]
    const used = new Set<string>()
    for (const [ref, , mustBeSensitive] of refs) {
      if (!ref) continue
      const r = checkRef(ref)
      if (used.has(r)) throw new ToolError('Cada dato de la tarjeta va en un campo distinto')
      used.add(r)
      if (mustBeSensitive) {
        const d = await describeRef(ctx, r)
        if (!d.sensitive) throw new ToolError(`${r} no parece un campo de tarjeta; vuelve a leer la página`)
      }
    }
    // The card must still be this agent's to use (the person may have taken it away since the authorization).
    if (!ctx.app.vault.canUse(entry.vaultItem!, ctx.agent.id)) throw new ToolError('Ya no puedes pagar con esa tarjeta del Cofre. Pregúntale a tu persona cómo seguir.')
    const card = await ctx.app.vault.secret<CardSecret>(entry.vaultItem!, undefined, ctx.agent.id, { incognito: fromIncognito(ctx) })
    if (ctx.signal.aborted || ctx.app.vault.activeAuthorization(ctx.agent.id, ctx.conversationId, domain)?.id !== entry.id) throw new ToolError('El permiso del pago cambió antes de rellenar la tarjeta.')
    const value = (k: keyof CardSecret | 'exp') => (k === 'exp' ? `${card.expMonth}/${card.expYear.slice(-2)}` : String(card[k] ?? ''))
    // The first fill can trigger a site's auto-submit: preserve an uncertain charge if filling is interrupted.
    ctx.app.vault.mark(entry.id, 'filled')
    for (const [ref, k, secret] of refs) if (ref && value(k)) {
      if (ctx.signal.aborted || ctx.app.vault.activeAuthorization(ctx.agent.id, ctx.conversationId, domain)?.id !== entry.id) throw new ToolError('El permiso del pago cambió al rellenar la tarjeta.')
      // The number and its code are what the desktop guards on the page afterwards; a name or a month is not told from the page's own words.
      await ctx.app.bridge.call('fill', { sessionKey: ctx.conversationId, ref: checkRef(ref), value: value(k), expectedDomain: domain, kind: 'card', secret }, { signal: ctx.signal })
    }
    return { content: 'Tarjeta rellenada (no se te muestra). Revisa con browser_snapshot que el total coincida con lo autorizado y pulsa el botón de pago.' }
  },
})

const VERIFY_REASON = 'Revisa esta verificación humana y pulsa «Listo, sigue» al terminar.'
const RETRY_REASON = 'El sitio rechazó la verificación y recargué la página. Inténtalo una vez más y pulsa «Listo, sigue» al terminar.'

const browserVerification = defineTool<{ done?: boolean }>({
  name: 'browser_verification',
  group: 'browser',
  description:
    'Pasa a tu persona la verificación humana (CAPTCHA) de la página, en el Mac o en la vista en vivo del iPhone: la demuestra ella; Faro no la pulsa, ni con su permiso. Si la supera, sigues sin esperar a «Listo, sigue». ' +
    'Una vez por solicitud: si al volver la barrera sigue, informa y termina (salvo el reintento que indique el resultado).',
  parameters: obj({ done: bool('Cerrar el intento sin afirmar éxito ni rechazo') }),
  async describe(a, ctx): Promise<Action> {
    if (a.done === true) return { tool: 'browser_verification', category: 'browser', tier: 0, title: say('browserTools.verificationDone'), details: {} }
    const existing = ctx.app.bridge.control?.(ctx.conversationId)
    if (existing) {
      const domain = existing.site
      return { tool: 'browser_verification', category: 'notify', tier: 0, title: say('browserTools.verificationTitle', { domain: domain ?? '' }), details: domain ? { Sitio: domain } : {}, domain }
    }
    const handoff = await browserHandoff.describe({ reason: VERIFY_REASON, motivo: 'captcha' }, { ...ctx, browserNoReopen: true })
    return {
      ...handoff,
      tool: 'browser_verification',
      title: say('browserTools.verificationTitle', { domain: handoff.domain ?? '' }),
    }
  },
  async run(a, ctx): Promise<ToolResult> {
    if (a.done === true) return clearVerification(ctx)
    const existing = ctx.app.bridge.control?.(ctx.conversationId)
    if (existing) {
      const action = ctx.action ?? (await browserVerification.describe({}, ctx))
      return browserHandoff.run({ reason: VERIFY_REASON, motivo: 'captcha' }, { ...ctx, action })
    }
    // Her one retry of a generic rejection (Cloudflare's 300xxx/600xxx, «Retry: Yes»): the same address is asked again
    // and the fresh page is hers to solve. Nothing is pressed for her, and a second rejection ends it.
    const retry = await retryRejectedVerification(ctx)
    if (retry) {
      ctx = { ...ctx, action: undefined, verificationRetry: true }
      const quiet = { ...ctx, browserNoReopen: true }
      const read = await readPage(quiet, { full: true })
      const snap = read && (await awaitAutomaticChallenge(quiet, read, () => readPage(quiet, { full: true }), true))
      if (!snap) return { content: 'Recargué la página para el reintento, pero no pude leerla y no la reabrí. Termina sin dar la verificación por superada.', outcome: 'unverified', endTurn: true }
      const blocked = observeVerification(ctx, snap), rejection = verificationRejection(snap)
      if (rejection) return { content: `Recargué la página para el reintento y el sitio volvió a rechazarla. ${verificationRejectionNote(rejection)}`, outcome: 'blocked', tainted: true, endTurn: true }
      if (!blocked) return { content: `Recargué la página y ya no muestra la verificación. Comprueba el resultado de la tarea antes de darlo por hecho.\n\n${snapshotText(snap, false, ctx.conversationId)}`, outcome: 'unverified', effect: 'unknown', next: 'observe', tainted: true }
    }
    // Recheck provenance/password guards at execution, including delayed approval continuations.
    const action = await browserVerification.describe({}, ctx)
    if (ctx.action?.verificationDocument && action.verificationDocument !== ctx.action.verificationDocument) throw new ToolError('La página cambió desde la solicitud de verificación. Vuelve a leerla antes de seguir.')
    return browserHandoff.run({ reason: retry ? RETRY_REASON : VERIFY_REASON, motivo: 'captcha' }, { ...ctx, action })
  },
})

// ── Her verification codes, put without the model seeing them (services/codes.ts) ──

/** The field a code goes into: one the page calls a code's (never a password's, nor a card's), on an open page. */
async function codeTarget(ctx: ToolContext, ref: unknown): Promise<{ d: Described; domain: string }> {
  const d = await describeRef(ctx, ref)
  const domain = domainOf(d.url)
  if (!domain) throw new ToolError('No hay una página abierta')
  if (!d.code) throw new ToolError(d.sensitive ? 'Ese campo es de contraseña o de tarjeta: ahí no va un código. Busca el del código con browser_snapshot.' : 'Ese campo no es de código: busca el del código con browser_snapshot.')
  return { d, domain }
}

/** Where a code of her channels is never read for: money on this site (a payment authorized and not yet made, or a page that shows money). */
async function moneyHere(ctx: ToolContext, domain: string): Promise<boolean> {
  if (ctx.app.vault?.activeAuthorization?.(ctx.agent.id, ctx.conversationId, domain)) return true
  return showsMoney((await ctx.app.bridge.call<{ text?: string }>('text', { sessionKey: ctx.conversationId }, { signal: ctx.signal }).catch(() => undefined))?.text)
}

/** A code into its field as her secrets go (the desktop's fill: this site, https, never read back nor pictured). */
async function putCode(ctx: ToolContext, ref: unknown, code: string, domain: string, expectedDocumentId?: string): Promise<{ url: string; title: string }> {
  const url = await secureUrl(ctx)
  if (domainOf(url) !== domain) throw new ToolError('La página cambió; no pongo el código aquí. Vuelve a leerla.')
  await ctx.app.bridge.call('fill', { sessionKey: ctx.conversationId, ref: checkRef(ref), value: code, expectedDomain: domain, ...(expectedDocumentId ? { expectedDocumentId } : {}), kind: 'login' }, { signal: ctx.signal })
  // Hers from now on: what the page says of it never reaches the model, and the agent never types it anywhere.
  noteCodeUsed(ctx.conversationId, code)
  rememberMasked(ctx.conversationId, code)
  return ctx.app.bridge.call<{ url: string; title: string }>('location', { sessionKey: ctx.conversationId })
}

const browserCode = defineTool<{ ref: string; esperar?: number }>({
  name: 'browser_code',
  group: 'browser',
  description:
    'Pone en el campo [eN] el código de verificación que le llega a tu persona, sin que lo veas: el que ella escriba o, si te deja, el de este sitio en sus Mensajes o su correo. Espera a que llegue.',
  parameters: obj({ ref: str('El campo del código'), esperar: num('Segundos (por defecto 60)') }, ['ref']),
  async describe(a, ctx) {
    const { d, domain } = await codeTarget(ctx, a.ref)
    await requireVerification(ctx, d)
    const reads = !!codesAllowed(ctx.app, ctx.conversationId)
    return {
      tool: 'browser_code',
      category: 'browser',
      tier: 1,
      title: say('browserTools.ponerElCodigoEn', { domain }),
      details: { Sitio: domain, Campo: d.label || say('browserTools.campoDelCodigo'), De: say(reads ? 'browserTools.codigoDeSusMensajes' : 'browserTools.codigoQueEscribaElla') },
      domain,
    }
  },
  async run(a, ctx) {
    const { d, domain } = await codeTarget(ctx, a.ref)
    if (ctx.action?.domain && domain !== ctx.action.domain) throw new ToolError('La página cambió desde que se aprobó; vuelve a leerla')
    await requireVerification(ctx, d, true)
    await secureUrl(ctx)
    const seconds = waitSeconds(a.esperar)
    const got = await awaitCode(ctx, { surface: 'browser', place: domain, web: true, finder: { site: domain }, money: () => moneyHere(ctx, domain) }, seconds)
    ctx.signal?.throwIfAborted()
    if (!got.code || !got.source) return { content: noCodeYet(domain, seconds, got.read, got.closed, got.money, 'browser_code'), outcome: 'unverified', effect: 'none' }
    // A code Faro read goes only to a site that is hers by the strict rule, as one the model read would (assertCodePlace).
    if (got.how && !(await codeHost(ctx, domain, got.how))) {
      try {
        ctx.app.activity?.add(ctx.agent.id, 'blocked', say('browserTools.noEscribiElCodigoEnDomain', { domain }))
      } catch {}
      return { content: `Llegó un código, pero no puedo comprobar que ${domain} sea quien se lo envió a tu persona: no lo puse. Puede escribirlo ella en el chat (browser_code otra vez) o en la página (browser_handoff, motivo codigo).`, outcome: 'blocked', effect: 'none' }
    }
    // Re-validate target after waiting (prevents 120s TOCTOU navigation/redirect to another site or document).
    const live = await codeTarget(ctx, a.ref)
    if (live.domain !== domain || (d.documentId && live.d.documentId && live.d.documentId !== d.documentId)) {
      throw new ToolError('La página cambió mientras llegaba el código; vuelve a leerla antes de ponerlo.')
    }
    const at = await putCode(ctx, a.ref, got.code, domain, live.d.documentId ?? d.documentId)
    // What sends a code Faro read is looked at as it was (assertCodeSend: never where money is confirmed).
    if (got.source !== 'person') noteCodeWritten(ctx.conversationId, domain)
    try {
      ctx.app.activity?.add(ctx.agent.id, 'credentials', say(got.source === 'person' ? 'browserTools.puseElCodigoQueEscribiste' : got.source === 'mail' ? 'browserTools.puseElCodigoDeTuCorreo' : 'browserTools.puseElCodigoDeTusMensajes', { domain }))
    } catch {}
    return afterAction(ctx, at, 'al poner el código', { prefix: `Puse el código ${CODE_FROM[got.source]} en su campo (no lo ves, ni hace falta).\n` })
  },
})

/** A one-time code's field, as a reading marks it (desktop/src/agent-page.ts): the first box when a code goes one to a box. */
const CODE_LINE = /\[((?:f\d{1,2}:)?e\d+)\][^\n]*\(sensible: código de un solo uso(?:, casilla 1 de \d+)?\)/
/** An ordinary line that may be one: a one-line input the page calls a code's (checked with describe). */
const CODE_NAMED_LINE = /\[((?:f\d{1,2}:)?e\d+)\] (?:textbox|spinbutton)[^\n]*(?:c[oó]digo|code|otp|pin)/gi

/**
 * She gave the code under «Te toca» and gave the window back: it goes into the page's code field now, if the page
 * shows one; else it waits a few minutes for browser_code. What the agent is told, and the page after it.
 */
async function putGivenCode(ctx: ToolContext, site: string | undefined, snap: Snapshot | undefined): Promise<{ note: string; snap?: Snapshot }> {
  const code = site ? takeGivenCode(ctx.conversationId, 'browser', site) : undefined
  if (!code || !site) return { note: '' }
  const domain = domainOf(snap?.url)
  let ref = snap?.elements && CODE_LINE.exec(snap.elements)?.[1]
  if (!ref && snap?.elements && domain) {
    for (const m of [...snap.elements.matchAll(CODE_NAMED_LINE)].slice(0, 4)) {
      const d = await describeRef(ctx, m[1]).catch(() => undefined)
      if (d?.code) {
        ref = m[1]
        break
      }
    }
  }
  try {
    if (!ref || !domain || siteOf(domain) !== siteOf(site)) throw new Error('no field')
    await putCode(ctx, ref, code, domain)
    try {
      ctx.app.activity?.add(ctx.agent.id, 'credentials', say('browserTools.puseElCodigoQueEscribiste', { domain }))
    } catch {}
    return { note: `Tu persona te dio el código y lo puse en su campo [${ref}] (no lo ves, ni hace falta).\n`, snap: (await readPage(ctx, { full: true })) ?? snap }
  } catch {
    keepGivenCode(ctx.conversationId, code, 'browser', site)
    return { note: 'Tu persona te dio el código (no lo ves): ponlo con browser_code en el campo del código.\n' }
  }
}

/**
 * Every browser_* tool, without the codes Faro put in this conversation lately however a page says them back (grouped,
 * spaced out, in small letters: services/codes.ts withoutCodesPut; the desktop takes out only what it filled as it is),
 * and with the site its browser reported in the step (ToolResult.page).
 */
function located<A>(tool: Tool<A>): Tool<A> {
  return {
    ...tool,
    async run(args, ctx) {
      const step: { origin?: string } = {}
      const r = await stepSite.run(step, () => tool.run(args, ctx))
      if (typeof r?.content !== 'string') return r
      return { ...r, content: withoutCodesPut(ctx.conversationId, r.content, HIDDEN), ...(step.origin ? { page: step.origin } : {}) }
    },
  }
}

export const browserTools = [browserOpen, browserVerification, browserSnapshot, browserClick, browserType, browserKey, browserScroll, browserSelect, browserUpload, browserActions, browserBack, browserScreenshot, browserWait, browserFind, browserHandoff, browserCode, fillLogin, paymentAuthorize, fillCard].map((tool) => withRetryVerification<any>(located<any>(tool)))
