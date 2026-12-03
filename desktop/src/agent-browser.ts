import { app, BrowserWindow, clipboard, ClipboardItem, session, webFrameMain, type ClipboardBookmark, type NativeImage, type Session as ElectronSession, type WebContents, type WebFrameMain } from 'electron'
import { lookup } from 'node:dns/promises'
import { ProtectedAccessClient } from './protected-access.ts'
import { randomUUID } from 'node:crypto'
import { existsSync, rmSync, statSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import WebSocket from 'ws'
import { dialUrl } from './bridge-socket'
import { opening } from './agent-popup'
import { assertExpectedDomain, belongsTo, cookieUrl, LEGACY_PARTITION, originsFor, partitionDir, partitionFor, secretHostAllowed, secretHosts, SITE_RE, siteOf, sitesFrom } from './agent-profile'
import { startAgentProxy, type AgentProxy, type RefusedWhy } from './agent-proxy'
import { IncognitoTraces } from './incognito-traces'
import { ProfileOrigins } from './profile-origins'
import { BrowserStorage } from './browser-storage'
import { sweepPassPackages } from './pass-package'
import { readPlainFile, writeFileReplacing } from './safe-write'
import { FrameBook, FrameGate, flatBitmap, leavesDocument, pictureFits, CAPTURE_PATIENCE, FLAT_SAMPLE_WIDTH } from './live-frame'
import { Bucket, clampViewport, EDIT_RECTS, focusProbe, keyEvents, looseKeys, pointerEvents, takesText, toPoint, sanitizeInput } from './remote-input'
import { clickProbe, clickSeen, clickWatch, FIND_BLOCK, findText, fitOutline, giveTyped, jsClick, keyChar, looksEmpty, outline, outlineDiff, pageScript, parseKeyCombo, pointProbe, quietProbe, readingChanges, scrollPage, scrollStill, setValue, tapPoint, textShown, typedCheck, typePrep, viewState, wheelTrack, writeSecret, type OutlineLine, type OutlineResult, type ReadingSeen, multiline } from './agent-page'
import { t as tx } from './i18n/index.ts'
import { CertificateAsks, certificateHost, certificateName, type CertificateAsk } from './client-certificate'
import { paintBrowserCursor } from './browser-cursor'
import { acquireBrowserDebugger, checkNativeFocusedTarget, isNativeFocusedTargetCurrent, isNativePointerTargetCurrent, nativeFocusedTarget, pointerFrame, pointerTarget, releaseNativeFocusedTarget, type NativeFocusedTarget, type NativePointerTarget } from './browser-debugger'
import { insertNativeChildText, nativeChildKeyEvents, nativeChildMouseEvent, sendNativeChildInput, sendNativeChildKey } from './browser-native-input'
import { RemotePointer } from './remote-pointer'
import { completeClientHints, observedClientHints, type ClientHints } from './client-hints'
import { liveViewToken, type LiveViewScope } from '../../shared/live-view'
import type { LiveCursor } from '../../shared/live-cursor'
import { challengeMark, verificationProviderHost, verificationProviderHosts, type ChallengeMark } from '../../shared/verification-providers'
import { collaborationBrowserLease, collaborationConnectionControl, collaborationOriginAllowed, type CollaborationBrowserLease } from '../../shared/collaboration-browser'
import { vaultHost } from '../../shared/vault-hosts'
import { UPLOAD_MAX_BYTES, UPLOAD_MAX_WORDS } from '../../shared/upload'
import { sealedCopy } from './upload-copy'
import { insideAddress, usableAnswers } from '../../shared/inside-address'
import { connectionProbe, framePoint, holdsValue, pictureMoved, saysText, withoutValues, type Pictured, type ViewState } from './agent-page'
import { endLeftoverWebSessions, PassExtension, passAvailable, PASS_ID, PASS_VERSION, type PictureFile } from './pass-extension'

export { outlineDiff, parseKeyCombo }

/*
 * The agents browse the public internet only. Every request of their session (pages, redirects, frames,
 * fetches) is resolved and cancelled if it lands on this Mac or the local network, so a page cannot steer the
 * agent into a router, a NAS or Faro's own server. Which addresses are inside is the server's same check
 * (shared/inside-address.ts): the fixed ranges, and the networks this Mac is on, IPv6 included.
 */
const LOCAL_NAME = /(^|\.)(localhost|local|internal|home\.arpa|ts\.net)$/i

/**
 * Chromium connects with its own DNS lookup, so the check below can be answered with a public address and the
 * connection with an inside one (DNS rebinding). The agents' profiles therefore go through agent-proxy.ts, which
 * connects only to the address it checked; the check here stays as a first, quick refusal.
 */
let proxy: Promise<AgentProxy> | undefined

/**
 * The browser harness only (desktop/test/browser), never the app: a stand-in for DNS and where its addresses are
 * really reached, so the real proxy and checks run against test pages on this Mac. Set before any profile opens.
 */
let testNet: { resolve: (host: string) => Promise<string[]>; reach: (ip: string) => string } | undefined
export function useTestNetwork(net: NonNullable<typeof testNet>) {
  if (app.isPackaged || proxy) throw new Error('Solo para el banco de pruebas, antes de abrir ningún perfil')
  testNet = net
}
const resolveHost = (host: string) => (testNet ? testNet.resolve(host) : lookup(host, { all: true, verbatim: true }).then((r) => r.map((x) => x.address)))

/** Why the proxy refused a host lately (a clear error for the agent instead of Chromium's «tunnel failed»). */
const refusals = new Map<string, { why: RefusedWhy; at: number }>()
function refusedLately(host: string, since = Date.now() - 60_000): RefusedWhy | undefined {
  const r = refusals.get(host.replace(/^\[|\]$/g, '').toLowerCase())
  return r && r.at >= since ? r.why : undefined
}

const agentProxy = () =>
  (proxy ??= startAgentProxy({
    isPrivate: insideAddress,
    isLocalName: (h) => LOCAL_NAME.test(h),
    resolve: resolveHost,
    reach: testNet?.reach,
    onRefused: (host, why) => {
      refusals.set(host.toLowerCase(), { why, at: Date.now() })
      if (refusals.size > 500) refusals.delete(refusals.keys().next().value!)
    },
  }))
/** Profiles whose traffic already goes through the proxy; until then (or if it failed) nothing of theirs loads. */
const proxied = new Map<string, Promise<boolean>>()

/**
 * The quick first refusal, per host. Cached a little: every request of a page asks, and the proxy checks every
 * connection anyway (a stale answer here can only refuse early, never let anything through).
 */
const verdicts = new Map<string, { why?: RefusedWhy; at: number }>()
async function outsideVerdict(raw: string): Promise<RefusedWhy | undefined> {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return 'inside'
  }
  if (!/^(https?|wss?):$/.test(u.protocol)) return undefined
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (LOCAL_NAME.test(host)) return 'inside'
  if (isIP(host)) return (await usableAnswers([host])).length ? undefined : 'inside'
  const cached = verdicts.get(host)
  if (cached && Date.now() - cached.at < 30_000) return cached.why
  const addrs = await resolveHost(host).catch(() => [] as string[])
  const why: RefusedWhy | undefined = !addrs.length ? 'unresolved' : !(await usableAnswers(addrs)).length ? 'inside' : undefined
  // A name that did not resolve is asked again next time: a moment without DNS must not read as «no existe» for long.
  if (why !== 'unresolved') verdicts.set(host, { why, at: Date.now() })
  if (verdicts.size > 2000) verdicts.delete(verdicts.keys().next().value!)
  if (why) refusals.set(host, { why, at: Date.now() })
  return why
}

/*
 * Requests in flight per window, so an action waits until the page has finished what it started (Playwright's
 * «network idle»): WebSockets, media streams and beacons never end and do not count, nor does a request older
 * than a few seconds (long polling).
 */
const inflight = new Map<number, { wc: number; at: number; kind: string }>()
const lastNet = new Map<number, number>()
const ENDLESS = new Set(['webSocket', 'media', 'ping', 'cspReport'])
function netBusy(wcId: number): boolean {
  const now = Date.now()
  if (now - (lastNet.get(wcId) ?? 0) < 150) return true
  for (const [id, r] of inflight) {
    if (now - r.at > 120_000) inflight.delete(id)
    else if (r.wc === wcId && !ENDLESS.has(r.kind) && now - r.at < 4000) return true
  }
  return false
}
function netDone(details: { id: number; webContentsId?: number }) {
  inflight.delete(details.id)
  if (details.webContentsId !== undefined) lastNet.set(details.webContentsId, Date.now())
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Cookies reach the disk soon after a page sets them: a quit right after a sign-in must not lose it. */
const flushTimers = new Map<string, NodeJS.Timeout>()
function flushSoon(partition: string) {
  clearTimeout(flushTimers.get(partition))
  flushTimers.set(
    partition,
    setTimeout(() => {
      flushTimers.delete(partition)
      void session.fromPartition(partition).cookies.flushStore().catch(() => undefined)
    }, 1500),
  )
}

/**
 * A site that answers with a challenge page instead of its own says so in the response (shared/verification-providers.ts:
 * Cloudflare's `cf-mitigated: challenge`, in whatever language the page is). Kept per window from the main-frame
 * response until the navigation it belongs to commits (`did-navigate`), when it becomes the document's mark.
 */
const challengeResponses = new Map<number, { url: string; mark: ChallengeMark }>()
const sameDocumentUrl = (a: string, b: string) => a.split('#')[0] === b.split('#')[0]
/** The mark of the document that has just committed in this window, if its response carried one. Read once. */
function takeChallengeResponse(wcId: number, url: string): ChallengeMark | undefined {
  const pending = challengeResponses.get(wcId)
  challengeResponses.delete(wcId)
  return pending && sameDocumentUrl(pending.url, url) ? pending.mark : undefined
}

/** The client hints this Chromium sends by itself, as last seen on one of its own requests (client-hints.ts). */
let clientHints: ClientHints | undefined

/** Development only: the local test shop in server/test/fixtures. */
const ALLOW_LOCAL = !app.isPackaged && process.env.FARO_ALLOW_LOCAL_BROWSING === '1'

/*
 * The agents' browser: a Chromium separate from the person's browsers, with one persistent profile per agent
 * ("persist:agent-<id>"; the agent that was main when profiles were split keeps "persist:faro-agent" and its
 * sign-ins — see agent-profile.ts), so what one agent signs in to, stores or caches another never sees. Every
 * profile gets the same hardening. Each conversation drives its own hidden window. The server sends operations
 * over a local WebSocket; secrets for filling arrive here and go straight into the page, never back out.
 *
 * The windows stay hidden, always: nothing here shows, raises or focuses one, and they are muted. What the agent does
 * in its page is seen in the conversation (frames to her own apps), and that is also where she drives it.
 *
 * Pop-ups. A page that opens another window and keeps its `window.opener` («Sign in with Google», PayPal: the page
 * waits for that window to answer and close) gets a real one, as hidden and as hardened as the first, in the same
 * profile. While it is open it is the conversation's page: what is pictured, what her input and the agent's
 * operations reach, whose site a secret is checked against. When it closes, the page that opened it is in front
 * again, and it must be read again (it may be signed in now). One at a time, one deep (agent-popup.ts).
 *
 * «Tomar el control»: when a page needs a password, a code or a human check (browser_handoff), or when she takes
 * the page herself from its live picture, the agent is paused (every operation on that window is refused) until she
 * gives it back from the conversation. The agent never types a password: password and code fields refuse its typing.
 *
 * Hardening, since page content and the model are both untrusted:
 *  - element refs are validated (`e12`, `f2:e5`) and passed to page scripts only as JSON, never spliced in;
 *  - a secret is written by a script running inside the target frame, which first checks that frame's own
 *    origin (the expected site, or for cards a short list of payment providers' iframes);
 *  - filled fields are tagged and never reported back: no value, no label, and no screenshot of that page
 *    until it navigates away (to another site, or long after: the same site's next pages can show it again,
 *    `carried`). The tag is the page's to remove, so it is not what decides: Faro keeps what the Cofre
 *    wrote (in memory only), takes that value out of everything the agent is given of the page, and pictures the page
 *    again only once no frame says it any more, asked from a world of its own (`secretGone`);
 *  - a password manager's page (shared/vault-hosts.ts) is never pictured for the agent, and nothing is pressed
 *    there by x/y: what she reveals there would reach the model in pixels; and what a step of the agent's makes it
 *    copy does not stay on the Mac's clipboard (`uncopy`);
 *  - only http(s) pages load, in a pop-up too; a new tab or a window without opener replaces the page that asked;
 *  - idle windows are closed.
 */

export { partitionFor }

/**
 * Windows Chromium made for a new tab or a `noopener` link and Faro destroyed at once (the conversation's own window
 * goes there instead): the load Chromium starts in them right after is cancelled, so the address is asked for once.
 */
const stillborn = new Set<number>()

/**
 * What the pages of incognito chats leave in an agent's profile (incognito-traces.ts): every address their windows ask
 * for is noted under the chat (`tracedPages`: contents id → conversation), and when the chat ends the server says so
 * (`forgetIncognito`) and what it added to the profile goes. The notes live in one small file until then.
 */
const tracedPages = new Map<number, string>()
let profileOrigins: ProfileOrigins | undefined
const origins = () => profileOrigins ??= new ProfileOrigins({
  load: () => JSON.parse(readPlainFile(join(app.getPath('userData'), 'profile-origins.json')) ?? '{}'),
  save: all => writeFileReplacing(join(app.getPath('userData'), 'profile-origins.json'), JSON.stringify(all), 0o600),
})
let tracing: IncognitoTraces | undefined
const traces = (): IncognitoTraces =>
  (tracing ??= new IncognitoTraces(
    {
      // In the data folder, where something boxed may put a pipe or a link: read and written as plain files only (safe-write.ts).
      load: () => {
        try {
          return JSON.parse(readPlainFile(join(app.getPath('userData'), 'incognito-traces.json')) ?? '{}')
        } catch {
          return {}
        }
      },
      save: (all) => {
        const file = join(app.getPath('userData'), 'incognito-traces.json')
        if (Object.keys(all).length) writeFileReplacing(file, JSON.stringify(all), 0o600)
        else rmSync(file, { force: true })
      },
    },
    harden,
    partition => origins().sites(partition),
  ))

let storageBaseline: BrowserStorage | undefined
const storage = () => storageBaseline ??= new BrowserStorage({
  checked: (partition, origin) => traces().checked(partition, origin),
  normal: (partition, origin) => { origins().seen(partition, origin); traces().seen(partition, origin) },
  private: (chat, partition, origin, inherited) => {
    if (traces().storage(chat, partition, origin, inherited)) origins().seen(partition, origin)
  },
})

/** The same rules for every agent's profile: public internet only, no permissions, no downloads, no Electron in the UA. */
const hardened = new Set<string>()
/**
 * Profiles that are hers alone for now: Proton Pass (the extension) is open in them, or they are being wiped. No
 * agent operation runs on one (`passBusy`). Proton's web pages are not part of this: they load in an agent's
 * profile like any other site, to be signed in to by her hands or with a login from the Cofre.
 */
const privateProfiles = new Set<string>()
/** Only this task window is constrained; the recipient's ordinary windows and cookies are unchanged. */
const collaborationPages = new Map<number, () => { lease: CollaborationBrowserLease; human: boolean } | undefined>()
/** The sessions of the agents' browser (main.ts: a client certificate is chosen there as Electron does). */
const agentSessions = new WeakSet<ElectronSession>()
export const isAgentSession = (s: ElectronSession | undefined): boolean => !!s && agentSessions.has(s)
function harden(partition: string): ElectronSession {
  const s = session.fromPartition(partition)
  if (hardened.has(partition)) return s
  hardened.add(partition)
  agentSessions.add(s)
  s.registerPreloadScript({ id: 'faro-storage-baseline', type: 'frame', filePath: join(__dirname, 'browser-storage-preload.cjs') })
  s.registerPreloadScript({ id: 'faro-remote-pointer', type: 'frame', filePath: join(__dirname, 'remote-pointer-preload.cjs') })
  s.setPermissionRequestHandler((_wc, _perm, cb) => cb(false))
  s.setPermissionCheckHandler(() => false)
  if (!ALLOW_LOCAL) {
    // One proxy for every scheme (http, https, ws, wss: nothing goes direct), and loopback is not exempt
    // («<-loopback>»): every connection is the proxy's, which refuses inside addresses.
    const ready = agentProxy()
      .then((p) => s.setProxy({ mode: 'fixed_servers', proxyRules: `127.0.0.1:${p.port}`, proxyBypassRules: '<-loopback>' }))
      .then(
        () => true,
        () => false,
      )
    proxied.set(partition, ready)
  }
  const track = (details: { id: number; webContentsId?: number; resourceType?: string }) => {
    if (details.webContentsId === undefined) return
    inflight.set(details.id, { wc: details.webContentsId, at: Date.now(), kind: String(details.resourceType ?? '') })
    lastNet.set(details.webContentsId, Date.now())
  }
  s.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, cb) => {
    // An incognito chat's page asks for an address (a frame, a redirect, a script of another site): noted to be cleared
    // with the chat. Another chat's page of this profile meanwhile: its site is the profile's, not to be cleared.
    if (details.webContentsId !== undefined) {
      const chat = tracedPages.size ? tracedPages.get(details.webContentsId) : undefined
      if (chat) traces().visited(chat, details.url)
      else if (storage().tracked(details.webContentsId)) {
        origins().seen(partition, details.url)
        traces().seen(partition, details.url)
      }
    }
    if (details.webContentsId !== undefined && stillborn.has(details.webContentsId)) return cb({ cancel: true })
    const scoped = details.webContentsId === undefined ? undefined : collaborationPages.get(details.webContentsId)?.()
    if (scoped && !scoped.human && (details.resourceType === 'mainFrame' || details.resourceType === 'subFrame') && !collaborationOriginAllowed(scoped.lease, details.url)) return cb({ cancel: true })
    if (ALLOW_LOCAL) {
      track(details)
      return cb({})
    }
    Promise.all([proxied.get(partition) ?? Promise.resolve(false), outsideVerdict(details.url)]).then(
      ([through, why]) => {
        const cancel = !through || !!why
        if (!cancel) track(details)
        cb({ cancel })
      },
      () => cb({ cancel: true }),
    )
  })
  // Electron leaves document and frame navigations without the client hints every other request of this same browser
  // carries (client-hints.ts): they get the ones Chromium itself sent, so the browser says one thing everywhere.
  s.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, (details, cb) => {
    const headers = details.requestHeaders
    const seen = observedClientHints(headers)
    if (seen) clientHints = seen
    cb(!seen && completeClientHints(headers, clientHints, details.url, String(details.resourceType ?? '')) ? { requestHeaders: headers } : {})
  })
  // The page that is about to commit in a window is a challenge when its own response says so; any other main-frame
  // response (the next page, the same address once the challenge is passed) takes the note away.
  s.webRequest.onHeadersReceived({ urls: ['<all_urls>'] }, (details, cb) => {
    if (details.resourceType === 'mainFrame' && details.webContentsId !== undefined) {
      const mark = challengeMark(details.responseHeaders)
      challengeResponses.delete(details.webContentsId)
      if (mark) challengeResponses.set(details.webContentsId, { url: details.url, mark })
      // A window destroyed before its page committed leaves its note behind: bounded, oldest first.
      if (challengeResponses.size > 64) challengeResponses.delete(challengeResponses.keys().next().value!)
    }
    cb({})
  })
  s.webRequest.onCompleted({ urls: ['<all_urls>'] }, netDone)
  s.webRequest.onErrorOccurred({ urls: ['<all_urls>'] }, netDone)
  s.on('will-download', (e) => e.preventDefault())
  s.setUserAgent(s.getUserAgent().replace(/\s?Electron\/\S+/, '').replace(/\s?faro-desktop\/\S+/i, ''))
  return s
}

const REF_RE = /^(f(\d{1,2}):)?e\d+$/
const IDLE_MS = 30 * 60_000
/** While there is room for more windows, an idle one waits this long (her answer to a question can take hours). */
const ROOMY_IDLE_MS = 2 * 3_600_000
/**
 * JavaScript dialogs in a hidden window would hold the page (a bank's «Fecha inválida» alert) until the bridge times
 * out (docs/auditoria-ui/05 M3). In every frame: an alert is noted, a confirm is accepted (the step already passed the
 * gate with its declared effect), a prompt is declined; the next reading says what the page said. Dialogs this does
 * not reach are switched off (`disableDialogs`), so none ever shows on her screen.
 */
const DIALOGS = `(() => { if (window.__faroDialogs) return; const said = (window.__faroDialogs = []); const note = (kind, m) => { if (said.length < 10) said.push([kind, String(m ?? '').slice(0, 300)]) };
  window.alert = function (m) { note('alert', m) }; window.confirm = function (m) { note('confirm', m); return true }; window.prompt = function (m) { note('prompt', m); return null } })()`
const DIALOGS_SAID = `(() => (window.__faroDialogs || []).splice(0))()`
/**
 * A page a person opened cannot close its own tab in a browser («Scripts may close only the windows that were opened
 * by them»); Electron lets any page do it, and a sandboxed page's `window.close()` destroys its window without the
 * 'close' event Faro could refuse. So the conversation's own window answers it with nothing. Not a wall: `top.close()`
 * from another site's frame, `opener.close()` from a pop-up, `close` borrowed from a frame or a script that runs before
 * this one still destroy the window, and nothing in the main process can veto that for a sandboxed page. What those
 * leave is put right afterwards: the window is opened again where it was (AgentBrowser.closedByPage). A pop-up keeps
 * the real one: closing itself is how it ends.
 */
const STAYS = `(() => { if (window.__faroStays) return; window.__faroStays = true; window.close = function close() {} })()`
/** Ops that need the page: a window closed for being idle comes back on its last page first (M6). */
const NEEDS_PAGE = new Set(['snapshot', 'describe', 'focused', 'click', 'describeAt', 'clickAt', 'hover', 'type', 'select', 'key', 'scroll', 'back', 'screenshot', 'text', 'location', 'wait', 'find'])
const MAX_WINDOWS = 6

/** Element budget of one reading, in characters (the server cuts at 12 000): the part on screen goes first. */
const OUTLINE_BUDGET = 10_000

/**
 * A human is resolving a verification challenge in this window (audit 2026-11-08 §B.3(3.a)). The page's geometry is
 * frozen for as long as the server-issued lease lives: the phone letterboxes its stream instead of re-laying out the
 * page, so a tap taken from one frame is always applied to the same geometry. Issued by the server
 * (shared/challenge-session.ts), never inferred here.
 */
export interface ChallengeHold {
  /** The server's lease id. */
  id: string
  /** The document the challenge was offered on; frames of another one are not this hold's. */
  documentId: string
  since: number
  /** The frozen page geometry (CSS pixels). */
  w: number
  h: number
  /** The phone's last acknowledged display generation while frozen; frames carrying it keep the stream flowing. */
  viewportId?: string
  /** Provider hosts of the challenge frames (from the server), so a tap can be confirmed to land inside the widget. */
  hosts: string[]
  /** Where her last accepted tap landed; never page text, only the frame's host and whether it was the widget. */
  lastHit?: { inside: boolean; frameHost?: string; at: number }
  /** The window's count of committed navigations when the hold began: a later one means the page moved on. */
  navigations: number
}

/**
 * Where the picture of a profile's Proton cookies is kept on disk while its Pass view is open (pass-extension.ts
 * PictureFile): Faro's own folder under runtimes (closed to writes for every box: a picture planted there would end
 * her Proton sessions at the next start), one file per profile, digests only.
 */
const passPictures = () => join(app.getPath('userData'), 'runtimes', 'pass-web')
/** Where they were kept before, in a folder the terminal in «Automático» can write: never read again, removed at start. */
const oldPassPictures = () => join(app.getPath('userData'), 'pass-web')
const passPicture = (partition: string): PictureFile => ({ file: join(passPictures(), `${partition.replace(/^persist:/, '').replace(/[^\w-]/g, '_')}.json`), partition })
/** A partition an agent's browser may be: its own, or the old shared one (agent-profile.ts partitionFor). */
const agentPartition = (partition: string) => partition === LEGACY_PARTITION || /^persist:agent-[A-Za-z0-9_-]{1,64}$/.test(partition)

/** What came with a page's request for another window: its form's body and its referrer (Electron's HandlerDetails). */
type AskedLoad = { referrer?: Electron.Referrer; postBody?: Electron.PostBody }

/**
 * What is known of the document one window holds. The window in front has it in its Session; the page that opened
 * the pop-up in front keeps its own aside (Session.opener) and gets it back when the pop-up closes.
 */
interface PageState {
  win: BrowserWindow
  /** A vault secret was filled into the current page: no screenshots until it navigates away (`carried` says when that is not enough). */
  secretOnPage: boolean
  /**
   * The page changed its own address without loading a document (an app's `#/…` or pushState route) since the secret
   * was written: the next time a picture is asked for, the mark is looked at again (AgentBrowser.secretGone).
   */
  secretMoved: boolean
  /**
   * The secrets the Cofre wrote into this document (a password, a card's number and code; in «Automático», the
   * password she gave): kept in memory only, never on disk nor in a log, and gone with the document (a document of
   * the same site soon after looks for it again: `cofreRecent`). While the page
   * may still say one, it is taken out of whatever the agent is given of it (AgentBrowser.veiled).
   */
  cofre: string[]
  /**
   * What the Cofre wrote lately into this window's pages, the site of the page it went into, and when. It can come
   * back in another document of that site (a history navigation restores a form's fields; a shop answers a sent form
   * with it filled in again): for a while (AgentBrowser.COFRE_CARRY_MS) it is looked for there too before a picture
   * (AgentBrowser.carried). In memory only, like `cofre`.
   */
  cofreRecent?: { values: string[]; site: string; at: number }
  /** She wrote in this document with her own hands (or held it to): what she wrote is not known, so the mark stays until the document leaves. */
  byHand: boolean
  /**
   * The agent filled her card from the Cofre into the current page (number, expiry and code show as written): no
   * live picture of it goes out while the agent drives. She sees it once she takes the window, and pictures come
   * back with the next document.
   */
  cardOnPage: boolean
  /**
   * Faro's own rule refused the page this window was sent to (an address inside this Mac or its network). Chromium leaves an empty error document in its place: while the agent drives, her apps get one
   * line that says so instead of that white picture. Gone with the next document.
   */
  refusedPage: boolean
  /**
   * The document in front is a human-verification page, as its own site says (`cf-mitigated: challenge`). Faro runs no
   * script in it and writes nothing to it; it is described from the outside only. Gone with the next committed page.
   */
  verificationPage?: ChallengeMark
  /** When the document in front committed (or the window was made): a young page's flat picture is not believed. */
  documentAt: number
  /** She typed in this window since its last focus check: the field in focus there is marked as hers (its value never reaches the model). */
  typed: boolean
  /** She wrote in this window's current page during the hold she has now (a code, a username). */
  wrote: boolean
  /** The last http(s) address this window committed: where the conversation comes back to if its page closes the window. */
  address?: string
}

/** One conversation's browser. `win` is the window in front: the one the agent opened or, while one is open, a pop-up. */
interface Session extends PageState {
  /** A pop-up is in front (it is `win`): the page that opened it, waiting under it, and that page's site. */
  opener?: PageState & { host: string }
  /**
   * Another window came in front (a pop-up opened, or closed) since the agent last read the page: what it knows is
   * of the other one, so it reads again before it acts.
   */
  unread?: 'opened' | 'closed'
  /** What happened to a pop-up that the agent has not been told yet: its next reading says it, once. */
  popupNews?: 'closed' | 'refused'
  /** The page in front asked for a pop-up Faro refused: her apps say so under its picture until the next thing happens. */
  popupRefused?: boolean
  /** When Chromium was last let make a window for this conversation's pages (agent-popup.ts POPUPS_A_MINUTE). */
  popups?: number[]
  /** When its pages last sent their own window elsewhere by asking for a new tab (agent-popup.ts NEW_TABS_A_MINUTE). */
  newTabs?: number[]
  /**
   * The last window Chromium was let make, as its page asked for it (`opens`): a form's body and the referrer, which
   * `adopt` needs when that window turns out to have no opener (Electron's 'did-create-window' gives the body
   * without its content type).
   */
  asking?: AskedLoad & { url: string }
  /** How many windows of this conversation their own page closed since the agent last opened an address itself. */
  selfClosed?: number
  /** When this window was opened again in place of one its page had closed, until someone acts in it (AgentBrowser.closedByPage). */
  reopenedAt?: number
  /** The agent's cookie jar this window uses. */
  partition: string
  collaboration?: CollaborationBrowserLease
  /** Who drives the window: the agent, or the person after «Tomar el control». */
  control: 'agent' | 'person'
  controlId?: string
  watched: boolean
  frameTimer?: NodeJS.Timeout
  lastUsed: number
  /** What the agent was last given of this page (the lines shown, by ref, its text, where it was scrolled to), for diffs. */
  outline?: ReadingSeen
  /** The next action reading must say that an in-document route has yet to render. */
  unconfirmedKeyRoute?: { documentId: string; url: string }
  /**
   * The last screenshot sent to the agent: its x/y clicks are pixels of it, and only of it. `of` is the page it was
   * taken of (document, address, size and how the page and its frames were scrolled): a click on a picture of another
   * page, or of this one before it scrolled, is refused. Without it (a page Faro runs nothing in) no x/y is taken.
   */
  shot?: { w: number; h: number; of?: Pictured }
  /** Opened again on its last page after it was closed (for being idle, or `byPage`: its page closed it): the next reading says so. */
  reopened?: { url: string; byPage: boolean }
  /** The highest ref number this window has used: the next page's refs continue from it, never repeat. */
  refN: number
  documentVersion?: number
  documentSession?: string
  /** Committed main-frame navigations in front, a pop-up coming or going included (control changes do not count, unlike `documentVersion`). */
  navigations?: number
  cursor?: LiveCursor & { documentId: string }
  cursorSequence?: number
  /**
   * The frames of the last outline by their number (`f2:` refs): which frame each was, by Chromium's own identity,
   * so a frame inserted later (or a reordering) never takes another's number.
   */
  frameIds?: Map<number, { processId: number; frameToken: string }>
  /** Why the person holds it (reported again to a server that connects). */
  reason?: ControlReason
  /** Someone drives it from the live view in the conversation (her iPhone or her Mac): faster, sharper frames. */
  drive: boolean
  /** The last frame sent, to skip identical ones; `capturing` while one is being taken. */
  lastFrame?: string
  frameRevision?: number
  /** How the page was scrolled in each picture sent while she holds the window (live-frame.ts FrameBook): her tap names the one she saw. */
  frames: FrameBook
  /** When her last wheel was sent to the page: its scrolling may not be in the page's own numbers yet. */
  wheelAt?: number
  liveView?: { id: string; documentId: string; surfaceId?: string; controlId?: string; w: number; h: number }
  observedSurfaces?: WeakSet<BrowserWindow>
  viewportId?: string
  frameSentAt?: number
  streamState?: string
  streamAt?: number
  capturing?: boolean
  captureRetryAt?: number
  /** A frame and a focus check soon after her input. */
  soon?: NodeJS.Timeout
  /** Where the text fields are, for the phone's keyboard (fractions of the page), and when they were read. */
  edit?: number[][]
  editAt: number
  /** The window's own content size while it wears the phone's (restored when she hands it back). */
  restore?: [number, number]
  /** Which pictures are shown and which are held back as «not drawn yet» (live-frame.ts). */
  gate: FrameGate
  /** Captures that failed in a row. */
  captureFailures?: number
  /** A press-and-drag from the phone in progress; `dx`/`dy`: how far its press was moved to land on what she saw (fractions of the view). */
  drag: { on: boolean; dx?: number; dy?: number }
  pointer?: RemotePointer
  nativePointer?: { target: NativePointerTarget; origin: { x: number; y: number }; bounds: Electron.Rectangle; release: () => void }
  cancellingPointer?: Promise<boolean>
  pointerError?: boolean
  viewportRevision?: number
  /** A human is solving a verification challenge: geometry frozen (see ChallengeHold). */
  challenge?: ChallengeHold
  /** The frozen-size guard is putting the window back; its own resize event is not a new geometry. */
  challengeResizing?: boolean
  /** Her live-view input, at a person's pace, applied one message after the other. */
  input: Bucket
  inputs?: Promise<void>
}

type ControlReason = 'handoff' | 'person'
type SendInput = Parameters<WebContents['sendInputEvent']>[0]

/**
 * What the Mac's clipboard holds. `mark`: what tells it from another content (its formats and its text). `items`:
 * all of it, each format with its data, to put it back as it was; empty when some of it could not be read (and when
 * the clipboard is empty).
 */
interface Copied {
  mark: string
  items: Record<string, Blob | ClipboardBookmark>[]
}
/**
 * How a hold ends: she gave it back from the conversation, taken back without her (Stop), destroyed, or `verified`:
 * the verification she was solving is passed (the server's verdict), so the agent goes on by itself.
 */
type HandbackHow = 'done' | 'released' | 'gone' | 'verified'
type HandbackSource = 'live' | 'release' | 'destroyed' | 'verdict' | 'unknown'

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase()
  } catch {
    return ''
  }
}

function within(host: string, domain: string) {
  const d = domain.replace(/^www\./, '').toLowerCase()
  return !!host && !!d && (host === d || host.endsWith(`.${d}`))
}

export class AgentBrowser {
  /** What the agent does in a page (reads a part of it, points, types, scrolls): refused on a human-verification page. */
  private static readonly PAGE_OPS = new Set(['describe', 'focused', 'click', 'describeAt', 'clickAt', 'hover', 'type', 'select', 'key', 'scroll', 'upload', 'fill', 'find'])
  /** The agent's steps on a page: what sends it a click or a key, writes into it or moves it. */
  private static readonly STEPS = new Set(['click', 'clickAt', 'hover', 'type', 'select', 'upload', 'fill', 'key', 'scroll', 'back'])
  /**
   * What every page of the agents' browser runs with, the window the agent opened and a pop-up alike. A pop-up's are
   * given again in full: Electron applies the handler's answer as it is, over what the page asked for in `window.open`.
   */
  private static readonly PAGE = { sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: true, backgroundThrottling: false, webSecurity: true, disableDialogs: true } as const
  private protectedAccess?: ProtectedAccessClient
  private passes = new Map<string, PassExtension>()
  /** The start's cleanup of Proton sessions a Pass view left when Faro ended with it open (connect). */
  private leftovers?: Promise<void>
  private passClosings = new Map<string, Promise<void>>()
  private profileWiping = new Set<string>()
  private profileVersions = new Map<string, number>()
  private passPages = new Map<string, Map<string, { url: string; partition: string }>>()
  private sessions = new Map<string, Session>()
  private collaborationLeases = new Map<string, CollaborationBrowserLease>()
  /** Conversations someone is watching, remembered even before their window exists. */
  private watched = new Set<string>()
  /** …and those driven from a live view. */
  private driven = new Set<string>()
  /** Handbacks said while the server was away, said again once it is back (resync). */
  private unsent: Record<string, unknown>[] = []
  private ws?: WebSocket
  private stopped = false
  private reaper: NodeJS.Timeout
  /**
   * Windows closed for being idle (or to make room), with the page they were on: the agent is told where it was.
   * `closes`: its own page closed it instead (how many did since the agent last opened an address itself), and
   * `stays`: it did so right after being opened again, so it is not opened again (closedByPage).
   */
  /** Conversations whose pages are traced (incognito chats, from their first open). */
  private traced = new Set<string>()
  private privateSync = 0
  private closed = new Map<string, { url: string; partition: string; closes?: number; stays?: boolean }>()
  /** Text budget of one reading, in characters (where the server cuts it): the visible part, or all of it when asked whole. */
  private static readonly TEXT_BUDGET = { window: 6000, full: 20_000 }
  /** How much of each frame's own text goes into a reading, and of all the frames together (a share of the text budget). */
  private static readonly FRAME_TEXT = 2000
  private static readonly FRAMES_TEXT_SHARE = 0.5
  /** After her wheel is sent, the page's scroll numbers can be a drawn frame behind its picture for this long. */
  private static readonly WHEEL_SETTLE_MS = 600
  /** A window opened again that its page closes within this long, untouched, closes itself as it loads: it stays closed. */
  private static readonly SELF_CLOSING_MS = 30_000
  /** Windows Faro itself is destroying: their 'closed' is not a page closing its window. */
  private destroying = new WeakSet<BrowserWindow>()
  /** Conversations whose window is being opened again right now: whoever needs it next waits for the same one. */
  private reopenings = new Map<string, Promise<void>>()

  /** The bridge token as it is now (a restarted server has a new one), and whether Faro's own server is up. */
  private token: () => string
  private ready: () => boolean

  /** The questions about a client certificate a site of the agents' browser asked for, waiting for her card (client-certificate.ts). */
  private certificates?: CertificateAsks
  private certificateAsks(): CertificateAsks {
    return (this.certificates ??= new CertificateAsks((message) => {
      if (this.ws?.readyState !== WebSocket.OPEN) return false
      this.ws.send(JSON.stringify(message))
      return true
    }))
  }

  /** Opens the bridge over a connection that proved it reaches Faro's server (ServerProcess.dial). */
  private dial: (path: string) => Promise<WebSocket>

  constructor(private serverUrl: string, token: string | (() => string), ready: () => boolean = () => true, dial?: (path: string) => Promise<WebSocket>) {
    this.token = typeof token === 'function' ? token : () => token
    this.ready = ready
    this.dial = dial ?? (async (path) => dialUrl(this.serverUrl.replace(/^http/, 'ws') + path))
    harden(LEGACY_PARTITION)
    this.reaper = setInterval(() => this.reap(), 5 * 60_000)
  }

  async connect() {
    if (this.stopped) return
    // Before the first operation can arrive: what a Pass view open when Faro last ended left in a profile is ended.
    await (this.leftovers ??= Promise.resolve()
      .then(() => sweepPassPackages(app.getPath('userData')).catch(() => undefined))
      .then(() => endLeftoverWebSessions(passPictures(), (partition) => (agentPartition(partition) ? harden(partition) : undefined), oldPassPictures()))
      .catch(() => undefined))
    if (this.stopped) return
    // The token goes only to Faro's own server, over a connection that proved it is that server; otherwise later.
    const ws = this.ready() ? await this.dial('/api/bridge').catch(() => undefined) : undefined
    if (this.stopped) {
      // Terminating a socket still connecting emits an error on the next tick, before its usual listeners exist.
      ws?.on('error', () => undefined)
      return ws?.terminate()
    }
    if (!ws) {
      setTimeout(() => this.connect(), 1500)
      return
    }
    this.ws = ws
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'auth', token: this.token() }))
    })
    ws.on('message', async (raw) => {
      if (this.ws !== ws) return
      let msg: any
      try {
        msg = JSON.parse(String(raw))
      } catch {
        return
      }
      // Connected (again): the first control snapshot carries held windows and pending terminal receipts.
      if (msg.type === 'ready') return this.resync()
      if (msg.type === 'watch') return this.watch(String(msg.sessionKey), !!msg.on, msg.drive === true)
      if (msg.type === 'input') return this.input(String(msg.sessionKey), msg.events, msg)
      if (msg.type === 'viewport') return this.viewport(String(msg.sessionKey), clampViewport(msg.width, msg.height), msg)
      if (!msg.id) return
      try {
        const result = await this.handle(String(msg.op), msg.params ?? {})
        ws.send(JSON.stringify({ id: msg.id, result }))
      } catch (e: any) {
        ws.send(JSON.stringify({ id: msg.id, error: e?.message ?? String(e) }))
      }
    })
    ws.on('close', () => {
      if (this.ws !== ws) return
      this.protectedAccess?.close()
      this.ws = undefined
      // A new server may have different viewers. It replays current subscriptions after reconnecting.
      for (const key of [...this.watched]) this.watch(key, false)
      for (const [partition, pass] of this.passes) if (pass.active) void this.closePass(partition, 'released').catch(() => undefined)
      setTimeout(() => this.connect(), 1500)
    })
    ws.on('error', () => undefined)
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.protectedAccess?.close()
    clearInterval(this.reaper)
    this.ws?.close()
    // Its Proton web session ends too if quitting leaves time; if not, the picture on disk lets the next start end it.
    const passStops = [...this.passes.values()].map((pass) => pass.stop().then(() => pass.endWebSessions()).catch(() => undefined))
    for (const s of this.sessions.values()) this.destroy(s)
    let proxyClose: Promise<unknown> = Promise.resolve()
    try {
      if (proxy) {
        const p = proxy
        proxy = undefined
        proxyClose = p.then((inst) => inst.close()).catch(() => undefined)
      }
    } catch {}
    await Promise.race([Promise.allSettled([...passStops, proxyClose]), new Promise((r) => setTimeout(r, 2500))])
  }

  private reap() {
    const now = Date.now()
    for (const [key, s] of this.sessions) {
      if (s.win.isDestroyed()) this.sessions.delete(key)
      else if (!s.watched && s.control === 'agent' && now - s.lastUsed > (this.sessions.size < MAX_WINDOWS ? ROOMY_IDLE_MS : IDLE_MS)) {
        clearInterval(s.frameTimer)
        this.rememberClosed(key, s)
        this.destroy(s)
        this.sessions.delete(key)
      }
    }
  }

  /** Faro closes a conversation's browser: its own window and, with it, a pop-up in front of it. */
  private destroy(s: Session) {
    for (const win of [s.opener?.win, s.win]) {
      if (!win || win.isDestroyed()) continue
      this.destroying.add(win)
      win.destroy()
    }
  }

  /**
   * A hidden window whose page was pictured once (her live view, a screenshot) does not draw the next document it
   * loads: Chromium goes on making its frames, nobody draws them, and from the page's first change on it gets two a
   * second. An animated scroll (End, PageDown) then never ends, and requestAnimationFrame, and what waits on it,
   * almost stops. One pixel of the new document's picture, asked for once it has drawn and thrown away, has it drawn
   * again for as long as it lasts; asked for before its first frame (at 'did-navigate', at 'dom-ready') it does
   * nothing. Measured in the browser harness (Electron 45): two frames a second without it, the display's rate with
   * it. The page sees nothing of it.
   */
  private keepDrawn(wc: WebContents, after: number) {
    setTimeout(() => {
      if (!wc.isDestroyed()) void wc.capturePage({ x: 0, y: 0, width: 1, height: 1 }).catch(() => undefined)
    }, after).unref()
  }

  /** The windows of a conversation: the one in front and, under a pop-up, the page that opened it. */
  private windows(s: Session): BrowserWindow[] {
    return [s.win, ...(s.opener ? [s.opener.win] : [])].filter((win) => !win.isDestroyed())
  }

  /**
   * The request a page made for another window, as it goes to the window that asked instead: a form's fields (a
   * POST with target="_blank": «Continuar al pago», a bank's or a gateway's hand-off) and who sent it (Referer), not
   * a bare GET of its address, which such a site answers with an error.
   */
  private static asked(request: AskedLoad): Electron.LoadURLOptions {
    const options: Electron.LoadURLOptions = {}
    if (request.referrer?.url) options.httpReferrer = request.referrer
    const body = request.postBody
    if (body?.data?.length) {
      options.postData = body.data as unknown as Electron.LoadURLOptions['postData']
      options.extraHeaders = `Content-Type: ${body.contentType}${body.boundary ? `; boundary=${body.boundary}` : ''}`
    }
    return options
  }

  /** How long what the Cofre wrote into a page is still looked for in the next documents of that site (`carried`). */
  static readonly COFRE_CARRY_MS = 15 * 60_000

  /**
   * What the Cofre wrote into a window's pages that a new document there may show again: one of the site it was
   * written on, while COFRE_CARRY_MS have not passed since. Another site's document starts with nothing; past that
   * time nothing is kept.
   */
  private carried(at: PageState, url: string): string[] {
    const recent = at.cofreRecent
    if (recent && Date.now() - recent.at > AgentBrowser.COFRE_CARRY_MS) at.cofreRecent = undefined
    if (!at.cofreRecent) return []
    try {
      return siteOf(new URL(url).hostname) === at.cofreRecent.site ? [...at.cofreRecent.values] : []
    } catch {
      return []
    }
  }

  /** A window that has just been made: nothing is known of its document yet. */
  private static blank(win: BrowserWindow): PageState {
    return { win, secretOnPage: false, secretMoved: false, cofre: [], cofreRecent: undefined, byHand: false, cardOnPage: false, refusedPage: false, verificationPage: undefined, documentAt: Date.now(), typed: false, wrote: false, address: undefined }
  }

  /** What is known of one window's document, on its own: copied out of the session as its window goes under a pop-up, and back in when it is in front again. */
  private static page(of: PageState): PageState {
    return { win: of.win, secretOnPage: of.secretOnPage, secretMoved: of.secretMoved, cofre: of.cofre, cofreRecent: of.cofreRecent, byHand: of.byHand, cardOnPage: of.cardOnPage, refusedPage: of.refusedPage, verificationPage: of.verificationPage, documentAt: of.documentAt, typed: of.typed, wrote: of.wrote, address: of.address }
  }

  /** What is known of the document each window of the conversation holds: the one in front and the one under a pop-up. */
  private pages(s: Session): PageState[] {
    return s.opener ? [s, s.opener] : [s]
  }

  /**
   * What is known of the document `win` holds, wherever that window is now: in front (the session itself) or under a
   * pop-up. A step that awaits the page can find another window in front when it comes back (the page opened a pop-up
   * as it was written to, or closed one): a mark is put on the window the step acted on, found again through here,
   * never on «the page in front» as it is by then. Undefined once the window is not the conversation's any more.
   */
  private pageOf(s: Session, win: BrowserWindow): PageState | undefined {
    return s.win === win ? s : s.opener?.win === win ? s.opener : undefined
  }

  /** The field in focus in this window is marked as hers if she typed there since its last focus check (never read back). */
  private markTyped(page: PageState): Promise<unknown> | undefined {
    if (!page.typed || page.win.isDestroyed()) return
    page.typed = false
    const wc = page.win.webContents
    const frame = wc.focusedFrame ?? wc.mainFrame
    // Nothing she typed in a human-verification page is marked: it is hers alone, and Faro writes nothing there.
    if (this.untouchable(frame)) return
    return frame.executeJavaScript(focusProbe(true)).catch(() => undefined)
  }

  /**
   * Her «Listo, sigue»: what she typed by hand in the pages of this window (in front and under a pop-up, in every frame)
   * is given to the agent, once the field she was last typing in is marked (`marked`). Each field stays given until she
   * types in it again in a later hold (remote-input.ts). A page that does not answer within a second keeps it hidden.
   */
  private async giveHers(s: Session, marked: (Promise<unknown> | undefined)[]) {
    const give = (async () => {
      await Promise.all(marked)
      for (const page of this.pages(s)) {
        if (page.win.isDestroyed()) continue
        for (const frame of this.frames(page.win.webContents)) await this.exec(frame, pageScript(giveTyped, {})).catch(() => undefined)
      }
    })().catch(() => undefined)
    let timer: NodeJS.Timeout | undefined
    await Promise.race([give, new Promise((resolve) => (timer = setTimeout(resolve, 1000)))])
    clearTimeout(timer)
  }

  /** She wrote in `win` (text, or a deletion): known of that window's page, wherever the window is by now. */
  private wroteIn(s: Session, win: BrowserWindow) {
    const page = this.pageOf(s, win)
    if (!page) return
    page.typed = page.wrote = true
    // Her input opened a pop-up over it meanwhile: no focus check is coming for a page that is under, so its field is marked now.
    if (page !== s) this.markTyped(page)
  }

  private rememberClosed(key: string, s: Session) {
    // Where the conversation was is the page the agent opened: a pop-up alone, without its opener, is nobody's page.
    const win = s.opener?.win ?? s.win
    const url = win.isDestroyed() ? '' : win.webContents.getURL()
    if (/^https?:/i.test(url)) this.closed.set(key, { url, partition: s.partition })
    if (this.closed.size > 200) this.closed.delete(this.closed.keys().next().value!)
  }

  /**
   * A page closed the conversation's window (STAYS says how it still can). The window cannot be kept, so it is put
   * back: the next operation that needs the page opens the last address the window had committed, in the same
   * profile, and the agent's next reading says so. One reopening per operation (dispatch), and never in a loop: a
   * window that its page closes again right after being opened again, before the agent or she did anything in it,
   * is a page that closes itself as it loads, and the conversation then stays without a page (the agent is told
   * plainly, `live`) until the agent opens one itself.
   *
   * Her live view gets the page back by itself too, so she is not left looking at nothing; only for the first window
   * closed since the agent last opened an address: with nobody acting, a page that keeps closing its window is not
   * opened again and again.
   *
   * A pop-up that was in front of the window is gone with it (the 'closed' handler above): what comes back is the
   * page the agent had opened.
   */
  private closedByPage(key: string, s: Session, address: string | undefined) {
    this.sessions.delete(key)
    if (!address) return
    const closes = (s.selfClosed ?? 0) + 1
    const stays = s.reopenedAt !== undefined && Date.now() - s.reopenedAt < AgentBrowser.SELF_CLOSING_MS
    this.closed.set(key, { url: address, partition: s.partition, closes, ...(stays ? { stays } : {}) })
    if (this.closed.size > 200) this.closed.delete(this.closed.keys().next().value!)
    // Not from inside the window's own 'closed'.
    if (closes === 1 && this.watched.has(key)) setTimeout(() => void this.reopen(key).catch(() => undefined), 0)
  }

  /** What the agent is told when a page closed its window: where it was, and whether Faro will open it again. */
  private closedByPageError(key: string): Error | undefined {
    const was = this.closed.get(key)
    if (!was?.closes) return undefined
    return new Error(tx(was.stays ? 'agentBrowser.pageClosedAgain' : 'agentBrowser.pageClosed', { url: was.url.slice(0, 300) }))
  }

  /**
   * The agent's text, typed into the focused field a key at a time at a typing pace, as she sees it in the live view:
   * a key down, its character and a key up for what a keyboard has a key for; a composed character (an accent, ñ) as
   * the character it types; a line break as Enter only where Enter makes a new line. The page must stay the same one
   * while it types (checked every few characters).
   */
  private async typeKeys(key: string, s: Session, wc: WebContents, text: string, expectedDocumentId: unknown, multiline: boolean, startedAt: number) {
    const chars = Array.from(text.replace(/\r\n?/g, '\n'))
    const pace = chars.length > 400 ? AgentBrowser.TYPE_LONG_MS : AgentBrowser.TYPE_MS
    for (let i = 0; i < chars.length; i++) {
      if (this.stopped || wc.isDestroyed()) throw new Error(tx('agentBrowser.documentChanged'))
      // Her stop, or her taking the page: not one character more.
      if (this.typeStopped(key, startedAt) || this.sessions.get(key) !== s || s.control !== 'agent') throw new Error(tx('agentBrowser.typingStopped', { i, n: chars.length }))
      if (i % 8 === 0) this.assertDocument(wc, expectedDocumentId)
      const ch = chars[i]!
      if (ch === '\n') {
        // A line break is never Enter (a chat would send what is written so far): it goes in as text, where the field
        // takes one, else as a space.
        if (multiline) await wc.insertText('\n')
        else wc.sendInputEvent({ type: 'char', keyCode: ' ' })
      } else if (ch === '\t') {
        // Tab would move the focus to another field: inserted as text.
        await wc.insertText('\t')
      } else if (/^[a-z0-9 ]$/i.test(ch)) {
        const key = ch === ' ' ? 'Space' : ch.toLowerCase()
        const modifiers: ('shift')[] = /[A-Z]/.test(ch) ? ['shift'] : []
        wc.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers })
        wc.sendInputEvent({ type: 'char', keyCode: ch, modifiers })
        wc.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers })
      } else if (ch.length > 1) {
        // Beyond one UTF-16 unit (an emoji): inserted as one character.
        await wc.insertText(ch)
      } else {
        wc.sendInputEvent({ type: 'char', keyCode: ch })
      }
      await new Promise((done) => setTimeout(done, pace))
    }
  }

  /** Milliseconds between characters typed by the agent (a long text goes faster, still a key at a time). */
  static TYPE_MS = 30
  static TYPE_LONG_MS = 12
  /** Typings begun so far, and for each conversation the last one a `type_stop` reached (the server's). */
  private typeSeq = 0
  private typeStops = new Map<string, number>()
  /** Was typing number `n` stopped? A stop that came before it began was for an earlier one; one that came during its first steps counts. */
  private typeStopped(key: string, n: number) {
    return (this.typeStops.get(key) ?? 0) >= n
  }

  private session(key: string, partition: string): Session {
    this.closed.delete(key)
    let s = this.sessions.get(key)
    if (s && !s.win.isDestroyed() && s.partition === partition) {
      s.lastUsed = Date.now()
      return s
    }
    if (s) {
      // The conversation now belongs to another agent's jar: its old window must not carry the old cookies over.
      clearInterval(s.frameTimer)
      this.destroy(s)
      this.sessions.delete(key)
    }
    if (this.sessions.size >= MAX_WINDOWS) {
      const oldest = [...this.sessions.entries()].filter(([, x]) => !x.watched && x.control === 'agent').sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0]
      if (oldest) {
        clearInterval(oldest[1].frameTimer)
        this.rememberClosed(oldest[0], oldest[1])
        this.destroy(oldest[1])
        this.sessions.delete(oldest[0])
      }
    }
    const win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 900,
      title: tx('agentBrowser.navegadorDeFaro'),
      paintWhenInitiallyHidden: true,
      webPreferences: { session: harden(partition), ...AgentBrowser.PAGE },
    })
    s = { ...AgentBrowser.blank(win), partition, control: 'agent', watched: false, lastUsed: Date.now(), refN: 0, drive: false, editAt: 0, gate: new FrameGate(), frames: new FrameBook(), drag: { on: false }, input: new Bucket() }
    const created = s
    created.collaboration = this.collaborationLeases.get(key)
    this.wire(key, created, win)
    // Its page's own `window.close()` does nothing to the conversation's window (STAYS). As early as the document
    // commits, and again once it is parsed; never in a human-verification page: nothing of Faro's is put there.
    const stays = () => {
      if (!win.isDestroyed() && !this.untouchable(win.webContents.mainFrame)) void win.webContents.mainFrame.executeJavaScript(STAYS).catch(() => undefined)
    }
    win.webContents.on('did-navigate', stays)
    win.webContents.on('dom-ready', stays)
    // The window is never on her screen (she sees and drives its page from the conversation), so nothing of hers
    // closes it: only Faro does, by destroying it. A close that comes anyway (the system, quitting) is not obeyed
    // while Faro runs: the agent keeps its page.
    win.on('close', (e) => {
      if (!this.stopped) e.preventDefault()
    })
    // Destroyed while she held it (the agent deleted, Faro quitting, its jar changed, its own page closing it): the
    // hold ends, said so.
    win.on('closed', () => {
      const address = this.pageOf(created, win)?.address
      // A pop-up in front of this page goes with it, whoever closed the page (the pop-up itself, with
      // `opener.close()`, included): there is no page left for it to answer to, and a pop-up alone is nobody's page.
      const popup = created.opener?.win === win ? created.win : undefined
      created.opener = undefined
      created.win = win
      if (popup && !popup.isDestroyed()) popup.destroy()
      clearInterval(created.frameTimer)
      clearTimeout(created.soon)
      // Not Faro's doing, and Faro is not stopping: the window's own page closed it (see STAYS for the ways it can).
      const byPage = !this.stopped && !this.destroying.has(win) && this.sessions.get(key) === created
      if (this.sessions.get(key) === created) this.stream(key, created, 'unavailable', byPage ? 'page_closed' : 'no_session', true)
      if (byPage) this.closedByPage(key, created, address)
      if (created.control !== 'person') return
      created.control = 'agent'
      if (this.sessions.get(key) === created || !this.sessions.has(key)) this.notify({ type: 'control', sessionKey: key, controlId: created.controlId, holder: 'agent', how: 'gone', source: 'destroyed', reason: created.reason })
    })
    this.sessions.set(key, s)
    if (this.watched.has(key)) this.watch(key, true, this.driven.has(key))
    return s
  }

  /** A collaboration's lease lets this conversation's page go to `url` (always, without one or while she drives). */
  private scoped(key: string, url: string): boolean {
    const current = this.sessions.get(key)
    return !current?.collaboration || current.control === 'person' || collaborationOriginAllowed(current.collaboration, url)
  }

  /**
   * The rules every window of a conversation lives by, the one the agent opened and a pop-up of its page alike: only
   * http(s), inside a collaboration's lease, no dialog left open, what is known of its document kept true as it
   * navigates. `s.win` is whichever is in front; a page under a pop-up keeps what is known of it in `s.opener`.
   */
  private trackStorage(key: string, s: Session, win: BrowserWindow) {
    const wc = win.webContents
    storage().track(wc, s.partition, this.traced.has(key) ? key : undefined)
    if (this.traced.has(key) && !tracedPages.has(wc.id)) {
      const id = wc.id
      tracedPages.set(id, key)
      wc.once('destroyed', () => tracedPages.delete(id))
    }
  }

  /** Turning an existing chat private also changes its already-open windows, including the opener below a popup. */
  private async traceIncognito(key: string, partition: string, unconfirmed = false) {
    const ready = traces().begin(key, partition)
    if (unconfirmed) traces().unconfirmed(key, partition)
    storage().prepare(partition, harden(partition))
    if (!this.traced.has(key)) {
      this.traced.add(key)
      const existing = this.sessions.get(key)
      if (existing?.partition === partition) for (const win of this.windows(existing)) this.trackStorage(key, existing, win)
    }
    await ready
  }

  private wire(key: string, s: Session, win: BrowserWindow) {
    const wc = win.webContents
    const contentsId = wc.id
    const httpOnly = (url: string) => /^https?:\/\//i.test(url) || url === 'about:blank'
    const refuse = (url: string) => !httpOnly(url) || !this.scoped(key, url)
    const front = () => s.win === win
    /** What is known of this window's own document: the session's while it is in front, set aside under a pop-up. */
    const page = () => this.pageOf(s, win)
    // A browser nobody sees is never heard either: no page of the agents' plays sound on her Mac.
    wc.setAudioMuted(true)
    this.trackStorage(key, s, win)
    wc.setWindowOpenHandler((details) => this.opens(key, s, win, details))
    wc.on('did-create-window', (child, details) => this.adopt(key, s, win, child, details.url))
    wc.on('will-navigate', (e, url) => refuse(url) && e.preventDefault())
    // «Leave this page?» never holds a hidden window; alert/confirm/prompt are answered in the page itself (DIALOGS).
    wc.on('will-prevent-unload', (e) => e.preventDefault())
    const quietDialogs = () => {
      if (win.isDestroyed()) return
      // Never in a human-verification page nor in a provider's frame: nothing of Faro's is put there.
      for (const f of this.frames(wc).slice(0, 12)) if (!this.untouchable(f)) void f.executeJavaScript(DIALOGS).catch(() => undefined)
    }
    wc.on('dom-ready', quietDialogs)
    wc.on('did-frame-finish-load', quietDialogs)
    wc.on('will-redirect', (e, url) => refuse(url) && e.preventDefault())
    wc.on('will-frame-navigate', (e: any) => refuse(e.url) && e.preventDefault())
    collaborationPages.set(contentsId, () => s.collaboration ? { lease: s.collaboration, human: s.control === 'person' } : undefined)
    wc.once('destroyed', () => collaborationPages.delete(contentsId))
    // A page whose renderer died is a dead picture for her and nothing to read for the agent: it is loaded again,
    // once per death and not in a loop (a page that dies on loading stays as it is, and the stream says so).
    let revived = 0
    wc.on('render-process-gone', (_e, gone) => {
      if (gone.reason === 'clean-exit' || gone.reason === 'killed' || wc.isDestroyed() || Date.now() - revived < 10_000) return
      revived = Date.now()
      this.invalidateView(s)
      wc.reload()
    })
    // Each new document is drawn even if an earlier one was pictured (keepDrawn): once it has had time to draw its
    // first frames, and again when it has finished loading.
    wc.on('did-navigate', () => this.keepDrawn(wc, 1000))
    wc.on('did-stop-loading', () => this.keepDrawn(wc, 100))
    // Any navigation drops what was known of the page (the pointer in flight, the field being edited, the last
    // picture). Only one that leaves the document she is looking at also ends the view she is typing or tapping on:
    // a frame inside the page loading something (an ad, a sign-in widget, analytics) or the page changing its own
    // address is the same document, and ending the view there took the keyboard away from her in the middle of a word.
    wc.on('did-start-navigation', (e: { isMainFrame?: boolean; isSameDocument?: boolean }, _url: string, inPlace?: boolean, mainFrame?: boolean) => {
      if (front()) this.invalidateView(s, !leavesDocument({ mainFrame: e?.isMainFrame ?? mainFrame, sameDocument: e?.isSameDocument ?? inPlace }))
    })
    // A main-frame load that fails leaves an empty error document (and no 'did-navigate'): the window is blank from
    // here. Whether Faro refused it or the site failed is told apart now; a later failure of the site's is not Faro's.
    wc.on('did-fail-load', (_e, errno, desc, url, isMain) => {
      if (!isMain) return
      const refused = this.refusedByFaro({ code: desc || String(errno), url })
      // A pop-up Faro refused has nothing to show and nobody to close it: the page that opened it is in front again.
      if (refused && front() && s.opener) return this.closePopup(key, s, 'refused')
      const at = page()
      if (at) at.refusedPage = refused
    })
    wc.on('did-navigate', (_e, url) => {
      // What this document is was said by its own response, before any of it ran; the previous document's mark goes.
      const mark = takeChallengeResponse(contentsId, url)
      const at = page()
      if (at) {
        // What the Cofre wrote may be on the new document too: then it is asked for before the first picture (secretGone).
        const carried = this.carried(at, url)
        at.verificationPage = mark
        at.secretOnPage = carried.length > 0
        at.secretMoved = carried.length > 0
        at.cofre = carried
        at.byHand = false
        at.cardOnPage = false
        at.refusedPage = false
        at.documentAt = Date.now()
        // What she wrote was in the document that has just gone, in this window: another window's page keeps its own.
        at.wrote = false
        if (/^https?:\/\//i.test(url)) at.address = url
      }
      flushSoon(s.partition)
      // The page under a pop-up moved on by itself: what the conversation shows is still the pop-up.
      if (!front()) return
      this.invalidateView(s)
      s.documentVersion = (s.documentVersion ?? 0) + 1
      s.navigations = (s.navigations ?? 0) + 1
      s.cursor = undefined
      s.outline = undefined
      s.frameIds = undefined
      s.popupRefused = undefined
    })
    // An app that changes its own address without loading a document (history.pushState) is still somewhere else.
    wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
      const at = page()
      if (!at || !isMainFrame) return
      if (/^https?:\/\//i.test(url)) at.address = url
      // What the Cofre wrote may be gone with the route (an app's `#/…`): looked at when a picture is next asked for.
      if (at.secretOnPage) at.secretMoved = true
    })
    win.on('resize', () => {
      if (!front()) return
      // A challenge freezes the page's geometry (audit 2026-11-08 §B.3(3.a)): a native resize while she solves it is
      // put back at once, so the page never re-lays out under her finger and the frame she is looking at stays valid.
      const hold = s.challenge
      if (hold) {
        const [w, h] = win.getContentSize()
        if ((w !== hold.w || h !== hold.h) && !s.challengeResizing) {
          s.challengeResizing = true
          try { win.setContentSize(hold.w, hold.h) } catch {}
          s.challengeResizing = false
        }
        return
      }
      this.invalidateView(s)
      this.soon(key, s)
    })
  }

  /**
   * A page asks for another window (agent-popup.ts says what it gets). A pop-up is made by Chromium itself, so that
   * `window.opener` is real in both directions; it is given this profile's own hardening again, hidden, at the size
   * of the window that asked (the phone's, while she drives from it). Never shown: `adopt` puts it in front of the
   * conversation, not of her screen.
   *
   * A request that says itself it keeps no opener (`noopener`, `noreferrer`, a ⌘-click) gets no window at all: the
   * window that asked goes there. Chromium making one only for Faro to destroy it was a window per call, without
   * limit, for any page that asked in a loop.
   */
  private opens(key: string, s: Session, from: BrowserWindow, details: Electron.HandlerDetails): Electron.WindowOpenHandlerResponse {
    const deny = { action: 'deny' as const }
    if (this.sessions.get(key) !== s || from.isDestroyed() || !this.windows(s).includes(from)) return deny
    const url = details.url
    const now = Date.now()
    s.popups = (s.popups ?? []).filter((at) => now - at < 60_000)
    s.newTabs = (s.newTabs ?? []).filter((at) => now - at < 60_000)
    const how = opening({ url, features: details.features, disposition: details.disposition, named: !!details.frameName, fromPopup: !!s.opener && s.win === from, frozen: !!s.challenge, allowed: this.scoped(key, url), recent: s.popups.length, tabs: s.newTabs.length })
    if (how === 'same') {
      s.newTabs.push(now)
      void from.webContents.loadURL(url, AgentBrowser.asked(details)).catch(() => undefined)
    }
    if (how !== 'popup') return deny
    // Counted where Chromium is let make it, kept or not: one `adopt` throws away (it had no opener after all) was
    // made all the same.
    s.popups.push(now)
    s.asking = { url, referrer: details.referrer, postBody: details.postBody }
    const [width, height] = from.getContentSize()
    return {
      action: 'allow',
      // Faro ends it, with the page that opened it or its conversation; Electron would also end it when that page
      // changes process (a navigation to another site), which a browser does not do.
      outlivesOpener: true,
      overrideBrowserWindowOptions: { show: false, width, height, useContentSize: true, title: tx('agentBrowser.navegadorDeFaro'), paintWhenInitiallyHidden: true, webPreferences: { ...AgentBrowser.PAGE } },
    }
  }

  /**
   * The window Chromium made for it. Only one that has its opener (`window.open`, `rel="opener"`) is a pop-up: it
   * goes in front, and the page that opened it waits under it with what was known of its document. One without is a
   * tab of its own in a browser and, here, the window that asked going there as it always did: the one made for it
   * is destroyed before it loads anything. That is a plain link with target="_blank", which cannot be told from
   * `window.open(url)` until its window exists; a request that says itself it keeps no opener never gets this far
   * (`opens`).
   */
  private adopt(key: string, s: Session, from: BrowserWindow, child: BrowserWindow, url: string) {
    const wc = child.webContents
    const request = s.asking?.url === url ? s.asking : {}
    s.asking = undefined
    const mine = this.sessions.get(key) === s && !from.isDestroyed() && this.windows(s).includes(from)
    // What came out is checked, not assumed: this profile, sandboxed, isolated, without Node. Anything else is not
    // kept. (Electron says a page's effective preferences only through this method, which its typings leave out; the
    // browser harness reads the same answer on a real pop-up, so a release that drops it fails there.)
    // A child whose preferences cannot be read is not known to be hardened: it is not kept either.
    const prefs = (wc as WebContents & { getLastWebPreferences?: () => Electron.WebPreferences | null }).getLastWebPreferences?.()
    const sound = wc.session === from.webContents.session && !!prefs && prefs.sandbox === true && prefs.contextIsolation === true && prefs.nodeIntegration === false
    if (!mine || !sound || !wc.opener || from !== (s.opener?.win ?? s.win)) {
      // Chromium starts the address in it right after this returns, destroyed or not: cancelled (harden).
      const id = wc.id
      stillborn.add(id)
      setTimeout(() => stillborn.delete(id), 30_000).unref()
      child.destroy()
      if (mine && sound && !wc.opener && /^https?:\/\//i.test(url) && this.scoped(key, url)) void from.webContents.loadURL(url, AgentBrowser.asked(request)).catch(() => undefined)
      return
    }
    // Hidden windows are throttled unless told otherwise, and this is not among the preferences a child inherits.
    wc.setBackgroundThrottling(false)
    // One pop-up at a time: a newer one takes the place of the one in front (its page sees that one closed).
    this.closePopup(key, s)
    this.wire(key, s, child)
    // It ends as a browser's does: its page closes it, or the page that opened it does. Nobody refuses that.
    child.on('closed', () => this.backToOpener(key, s, child))
    // The page goes under with everything known of it. What she typed there just before (the Enter that opened this
    // pop-up) is marked as hers now: the focus check that would have done it will find the pop-up in front.
    this.markTyped(s)
    s.opener = { ...AgentBrowser.page(s), host: hostOf(from.webContents.getURL()) }
    Object.assign(s, AgentBrowser.blank(child))
    this.frontChanged(key, s, 'opened')
    // A pop-up this one replaced is not news any more: what the agent reads next is this one.
    s.popupNews = undefined
  }

  /**
   * Another window is in front of the conversation (a pop-up opened, or closed): everything known of «the page» was
   * of the other one. As after a navigation: pictures already on the wire, her input drawn on them, the agent's
   * references, outline, pointer and screenshot are void, and the agent reads before it acts again.
   */
  private frontChanged(key: string, s: Session, how: 'opened' | 'closed') {
    this.invalidateView(s)
    s.documentVersion = (s.documentVersion ?? 0) + 1
    s.navigations = (s.navigations ?? 0) + 1
    s.outline = undefined
    s.frameIds = undefined
    s.cursor = undefined
    s.shot = undefined
    s.popupRefused = undefined
    s.unread = how
    s.gate.reset()
    s.captureRetryAt = undefined
    s.lastUsed = Date.now()
    if (s.watched) this.soon(key, s)
  }

  /**
   * The pop-up is gone (its page closed it, the page that opened it did, Faro did): that page is in front again,
   * without her or the agent doing anything, with what was known of its document. It may not be as it was left
   * (signed in now, or elsewhere): the agent reads it again, and its next reading says why it is back here.
   */
  private backToOpener(key: string, s: Session, popup: BrowserWindow, said: 'closed' | 'refused' = 'closed') {
    const under = s.opener
    if (!under || s.win !== popup) return
    s.opener = undefined
    Object.assign(s, AgentBrowser.page(under))
    this.frontChanged(key, s, 'closed')
    s.popupNews = said
    s.popupRefused = said === 'refused'
  }

  /** Faro closes the pop-up in front, if there is one: the agent leaves for another address, a newer pop-up, a refused one. */
  private closePopup(key: string, s: Session, said: 'closed' | 'refused' = 'closed') {
    if (!s.opener) return
    const popup = s.win
    this.backToOpener(key, s, popup, said)
    if (!popup.isDestroyed()) popup.destroy()
  }

  private live(key: string): Session {
    const s = this.sessions.get(key)
    if (!s || s.win.isDestroyed()) {
      const was = this.closed.get(key)
      const byPage = this.closedByPageError(key)
      if (byPage) throw byPage
      if (was) throw new Error(`No hay una página abierta: tu ventana del navegador se cerró tras un rato sin usarla. Estabas en ${was.url.slice(0, 300)} — ábrela otra vez con browser_open y vuelve a leerla.`)
      throw new Error('No hay una página abierta (o Faro se reinició y la ventana se cerró). Usa browser_open primero.')
    }
    if (s.control === 'person') throw new Error('Tu persona tiene el control de este navegador. Espera a que te lo devuelva (browser_handoff espera por ti) y vuelve a leer la página.')
    if (s.collaboration && !collaborationOriginAllowed(s.collaboration, s.win.webContents.getURL())) throw new Error(tx('agentBrowser.collaborationChanged'))
    s.lastUsed = Date.now()
    if (s.pointerError || s.cancellingPointer) throw new Error(tx('agentBrowser.documentChanged'))
    return s
  }

  /**
   * The question for a site that asks a web view of this browser for a client certificate (main.ts: select-client-certificate),
   * or nothing when the view is not one of its windows. Her card answers it; the window it came from names the conversation.
   */
  certificateAsker(contents: unknown): CertificateAsk | undefined {
    const wc = contents as WebContents | undefined
    if (!wc || !isAgentSession(wc.session)) return undefined
    return async (url, list) => {
      for (const [key, s] of this.sessions) {
        if (s.win.isDestroyed() || (s.win.webContents !== wc && s.opener?.win.webContents !== wc)) continue
        return this.certificateAsks().ask(s.partition, key, certificateHost(url), certificateName(list[0]))
      }
      return false
    }
  }

  private notify(msg: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN) return this.ws.send(JSON.stringify(msg))
    // A handback while the server is away (restarting): kept, and said first once it is back (resync), so the
    // agent still goes on and no app keeps showing «te toca».
    if (msg.type === 'control' && msg.holder === 'agent') {
      this.unsent = [...this.unsent.filter((m) => m.sessionKey !== msg.sessionKey), msg].slice(-20)
    }
  }

  /** First authoritative snapshot: current holds plus explicit offline receipts for recovery after a restart. */
  private resync() {
    const unsent = this.unsent
    this.unsent = []
    const completed = unsent.filter(m => {
      const s = this.sessions.get(String(m.sessionKey))
      // Taken again since: the list below says so instead.
      return !(s && !s.win.isDestroyed() && s.control === 'person')
    })
    const sessions = [...this.sessions].filter(([, s]) => !s.win.isDestroyed() && s.control === 'person').map(([sessionKey, s]) => ({ sessionKey, controlId: s.controlId, reason: s.reason ?? 'person' }))
    this.notify({ type: 'controls', sessions, completed })
  }

  /**
   * «Tomar el control»: she holds the window and the agent is paused on it until she gives it back. Started by the
   * agent (browser_handoff) or by her (the live picture in the conversation). The window itself stays hidden, always:
   * she sees its page and drives it from the conversation, on the Mac exactly as on the iPhone.
   */
  takeControl(key: string, reason: ControlReason = 'person'): boolean {
    const s = this.sessions.get(key)
    if (!s || s.win.isDestroyed()) return false
    s.lastUsed = Date.now()
    if (s.control !== 'person') {
      s.documentVersion = (s.documentVersion ?? 0) + 1
      s.control = 'person'
      s.controlId = randomUUID()
      s.reason = reason
      for (const page of this.pages(s)) page.typed = page.wrote = false
      s.drag = { on: false }
      // A new acquisition is not covered by an old challenge lease (its geometry hold never survives it).
      s.challenge = undefined
      this.notify({ type: 'control', sessionKey: key, controlId: s.controlId, holder: 'person', reason })
      // Watched from a live view: its frames speed up now that she drives.
      if (s.watched) this.frameLoop(key, s)
    } else if (reason === 'handoff') s.reason = 'handoff'
    return true
  }

  /** The person gives the window back: the waiting agent continues. */
  async handBack(key: string, how: HandbackHow = 'done', expected?: string, source: HandbackSource = 'unknown'): Promise<boolean> {
    const s = this.sessions.get(key)
    if (!s || s.control !== 'person' || (expected && expected !== s.controlId)) return false
    if (how === 'done' && (!expected || source !== 'live')) return false
    // Only the verdict of the challenge this window holds, for this exact acquisition, returns it without her.
    if (how === 'verified' && (!expected || source !== 'verdict' || !s.challenge)) return false
    const controlId = s.controlId
    if (this.passes.get(s.partition)?.active) { await this.closePass(s.partition, how, controlId, source); return true }
    // A field she was typing in, marked as hers before the agent reads the page again: in the page in front and in
    // the one waiting under a pop-up.
    const marked = this.pages(s).map((page) => this.markTyped(page))
    clearTimeout(s.soon)
    if (!await this.endPointer(s)) throw new Error(tx('agentBrowser.documentChanged'))
    // Her «Listo, sigue», or the verdict that counts as it: what she typed by hand is the agent's to read from here on.
    // A hold that ends without her (Stop) gives nothing; what she gave before stays given.
    if (how === 'done' || how === 'verified') await this.giveHers(s, marked)
    if (this.sessions.get(key) !== s || s.control !== 'person' || s.controlId !== controlId) return false
    // The challenge hold ends with the control: the frozen geometry is released before the window gets its own size.
    s.challenge = undefined
    const reason = s.reason
    s.documentVersion = (s.documentVersion ?? 0) + 1
    s.control = 'agent'
    s.reason = undefined
    s.drag = { on: false }
    s.lastUsed = Date.now()
    this.restoreViewport(s)
    // What she wrote (a code, a username) may still be on the page, and a window the agent handed over was for her
    // to sign in or enter something: no screenshots until it navigates away. One she only looked at keeps them.
    // Every page of the conversation she wrote in, not only the one in front now: what she typed before a pop-up
    // opened is in the page under it, which is back in front as soon as the pop-up closes.
    for (const page of this.pages(s)) {
      if (page.wrote || reason === 'handoff') {
        page.secretOnPage = true
        page.secretMoved = false
        page.byHand = true
      }
      page.wrote = false
    }
    s.outline = undefined
    this.notify({ type: 'control', sessionKey: key, controlId, holder: 'agent', how, source, reason })
    if (s.watched) this.frameLoop(key, s)
    return true
  }

  /**
   * «Borrar todo su navegador», or the agent was deleted: its windows close and its whole profile (cookies, storage,
   * service workers, cache, HTTP auth) is wiped. `legacy` is the agent that owns the old shared profile.
   */
  private async forget(agentId: unknown, legacy: unknown) {
    const partition = partitionFor(agentId, legacy)
    if (this.profileWiping.has(partition)) throw new Error(tx('agentBrowser.passBusy'))
    this.profileWiping.add(partition)
    // What she allowed there is asked again.
    this.certificates?.forget(partition)
    try {
    let pass = this.passes.get(partition)
    privateProfiles.add(partition)
    this.profileVersions.set(partition, (this.profileVersions.get(partition) ?? 0) + 1)
    for (const [key, s] of this.sessions) {
      if (s.partition !== partition) continue
      clearInterval(s.frameTimer)
      this.destroy(s)
      this.sessions.delete(key)
    }
    const ses = harden(partition)
    // clearStorageData does not erase chrome.storage.local. This also covers a closed extension or a restart.
    const passSettings = join(app.getPath('userData'), partitionDir(partition), 'Local Extension Settings', PASS_ID)
    let passFailed: unknown
    if (pass || existsSync(passSettings)) {
      try {
        pass ??= new PassExtension(ses, passPicture(partition)); this.passes.set(partition, pass)
        if (!pass.active) await pass.start(`pass_clear_${randomUUID()}`, true)
        await pass.clear()
        await this.closePass(partition, 'released')
      } catch (error) {
        // Pass would not open or clear itself: unloaded, its storage goes from the disk, and the rest is wiped anyway.
        passFailed = error
        await this.closePass(partition, 'released').catch(() => pass?.stop().catch(() => undefined))
        rmSync(passSettings, { recursive: true, force: true })
      }
      privateProfiles.add(partition)
    }
    await ses.clearStorageData()
    origins().forget(partition)
    traces().wiped(partition)
    await ses.clearCache()
    await ses.clearAuthCache()
    await ses.clearCodeCaches({}).catch(() => undefined)
    await ses.cookies.flushStore().catch(() => undefined)
    // Nothing is left in the profile to tell apart: a picture kept from a Pass view (in memory or on disk) goes too,
    // or a later cleanup would take a Proton session she starts after this for the extension's.
    pass?.wiped()
    rmSync(passPicture(partition).file, { force: true })
    for (const [key, page] of this.closed) if (page.partition === partition) this.closed.delete(key)
    this.passPages.delete(partition)
    if (passFailed) throw passFailed
    } finally {
      // Never left locked: the profile is usable again (wiped) whether or not every step went through.
      if (!this.passes.get(partition)?.active) privateProfiles.delete(partition)
      this.profileWiping.delete(partition)
    }
  }

  /** A profile that was never opened has nothing to list; reading it must not create it on disk. */
  private existing(partition: string): ElectronSession | undefined {
    if (!hardened.has(partition) && !existsSync(join(app.getPath('userData'), partitionDir(partition)))) return undefined
    return harden(partition)
  }

  /** «Su navegador»: the sites the agent's profile keeps cookies for (domains and counts only, never a value). */
  private async sites(agentId: unknown, legacy: unknown) {
    const ses = this.existing(partitionFor(agentId, legacy))
    return { sites: ses ? sitesFrom(await ses.cookies.get({})) : [], storageCoverage: 'known-origins' }
  }

  /** «Cerrar sesión en este sitio»: its cookies and the storage of its origins go; pages of it reload signed out. */
  private async signOut(agentId: unknown, legacy: unknown, site: string) {
    if (!SITE_RE.test(site)) throw new Error('Sitio inválido')
    const partition = partitionFor(agentId, legacy)
    const ses = this.existing(partition)
    if (!ses) return { ok: true, cookies: 0, storageCoverage: 'known-origins' }
    const cookies = (await ses.cookies.get({})).filter((c) => belongsTo(c.domain ?? '', site))
    for (const c of cookies) await ses.cookies.remove(cookieUrl(c), c.name)
    const knownOrigins = originsFor(site, cookies, [...origins().origins(partition), ...traces().origins(partition)])
    await ses.clearData({ origins: knownOrigins, originMatchingMode: 'origin-in-all-contexts', dataTypes: ['localStorage', 'indexedDB', 'serviceWorkers', 'fileSystems', 'backgroundFetch', 'cache'] })
    await ses.cookies.flushStore()
    for (const s of this.sessions.values()) {
      if (s.partition !== partition || s.control !== 'agent') continue
      for (const win of this.windows(s)) if (within(hostOf(win.webContents.getURL()), site)) win.webContents.reload()
    }
    return { ok: true, cookies: cookies.length, storageCoverage: 'known-origins' }
  }

  private wc(key: string): WebContents {
    return this.live(key).win.webContents
  }

  /**
   * Lets the page react to an action, up to `cap` ms: a navigation finishes loading, the requests it started end
   * (network idle, as Playwright waits for it) and its DOM stops changing for a moment (an app rendering after its
   * scripts and data arrive). A page that never settles (a ticker, a clock) just takes the whole cap.
   */
  private async settle(wc: WebContents, cap = 4000) {
    const start = Date.now()
    await sleep(120)
    while (Date.now() - start < cap && !wc.isDestroyed()) {
      // Not the load event: one slow image or ad must not hold the agent. The document parsed, nothing recent in
      // flight, the DOM still.
      if (!wc.isWaitingForResponse() && !netBusy(wc.id)) {
        // A human-verification page is not asked anything (the probe leaves an observer in the page): its network
        // being quiet for a moment is all Faro knows of it.
        if (this.untouchable(wc.mainFrame)) {
          if (!wc.isLoading() && Date.now() - start >= 600) return
        } else {
          // A document replaced during the probe can disappear without answering.
          const remaining = Math.max(1, cap - (Date.now() - start))
          const probe = wc.mainFrame.executeJavaScript(pageScript(quietProbe, null))
          const q = (await this.liveDeadline(probe, remaining).catch(() => null)) as { still: number; ready: string } | null
          if (q && q.ready !== 'loading' && q.still >= 250) return
        }
      }
      await sleep(100)
    }
  }

  /** Settles the window currently in front, and again if a pop-up opened or closed in front during that wait. */
  private async settleFront(s: Session, cap = 4000) {
    let seen = s.win.webContents
    await this.settle(seen, cap)
    for (let i = 0; i < 2 && s.win.webContents !== seen && !s.win.isDestroyed(); i++) {
      seen = s.win.webContents
      await this.settle(seen, cap)
    }
  }

  /**
   * After a key: the scroll it started is waited out (agent-page.ts scrollStill), in the page and in the frame the key
   * went to, up to `cap` ms. The DOM of a page being scrolled does not change, so `settle` alone returns while the
   * page is on its way: on a slow machine the reading after End was of a point short of the end.
   *
   * A script whose document goes away never answers: a frame's wait ends as soon as that document starts to leave (the
   * key made the page or the frame navigate, a navigation already on its way commits or fails into an error page) or
   * is gone (the frame was removed, the window closed, its renderer died). Otherwise a key that navigates a moment
   * later would wait out the whole deadline on the page it left. Returns whether a navigation started or committed
   * while waiting, so the caller can let the new document settle before reading it. For Enter or
   * Escape, observeFor starts with dispatch and follows a provisional navigation through commit.
   */
  private async scrollStill(wc: WebContents, cap = 1500, command?: { from: Map<WebFrameMain, string>; settling: Promise<void>; unconfirmed: () => void }): Promise<boolean> {
    const observeFor = command ? 500 : 0
    if (wc.isDestroyed()) return false
    if (wc.isWaitingForResponse()) return true
    const liveFrame = (f: WebFrameMain) => {
      try {
        return !f.isDestroyed() && !f.detached
      } catch {
        return false
      }
    }
    const focused = wc.focusedFrame
    const frames = [wc.mainFrame, ...(focused && focused !== wc.mainFrame ? [focused] : [])].filter((f) => !this.untouchable(f) && liveFrame(f))
    if (!frames.length) return false
    let navigated = false
    // A frame by its node in the frame tree, the same for every document it holds; any ancestor (or main frame) leaving ends it too.
    const node = (f: () => WebFrameMain | null | undefined) => {
      try {
        return f()?.frameTreeNodeId
      } catch {
        return undefined
      }
    }
    const ids = (f: WebFrameMain) => {
      const out = new Set<number>()
      try {
        for (let cur: WebFrameMain | null = f; cur; cur = cur.parent) out.add(cur.frameTreeNodeId)
      } catch {}
      return out
    }
    const waits = frames.map((f) => ({ f, id: node(() => f), url: command?.from.get(f) ?? f.url, ids: ids(f), quit: () => {} }))
    const routes = new Map<number, string>()
    const rendered = new Map<number, string>()
    const anchors = new Map<number, string>()
    // A command can start changing renderer before the new document is available to read.
    const pending = new Set<number | 'main'>()
    const observeUntil = Date.now() + observeFor
    let idleSince: number | undefined
    let settled = () => {}
    const affected = (id: number | undefined, main: boolean) => waits.filter((w) => main || (id !== undefined && w.ids.has(id)))
    const started = (e: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
      if (e.isSameDocument) return
      const id = node(() => e.frame)
      const leaving = affected(id, e.isMainFrame)
      if (!leaving.length) return
      navigated = true
      idleSince = undefined
      const target = e.isMainFrame ? 'main' : id
      if (observeFor && target !== undefined) pending.add(target)
      for (const w of leaving) w.quit()
    }
    const ended = (main: boolean, pid: number, rid: number) => {
      const id = main ? undefined : node(() => webFrameMain.fromId(pid, rid))
      if (main) pending.clear()
      else if (id !== undefined) pending.delete(id)
      if (!pending.size) settled()
      for (const w of affected(id, main)) {
        navigated = true
        w.quit()
      }
    }
    const committed = (_e: unknown, _url: string, _code: number, _status: string, main: boolean, pid: number, rid: number) => {
      if (main) routes.clear()
      else {
        const id = node(() => webFrameMain.fromId(pid, rid))
        if (id !== undefined) routes.delete(id)
      }
      ended(main, pid, rid)
    }
    const inPage = (_e: unknown, url: string, main: boolean, pid: number, rid: number) => {
      const id = main ? waits[0]?.id : node(() => webFrameMain.fromId(pid, rid))
      if (id === undefined || !affected(id, main).length) return
      navigated = true
      // This frame still exists: its scroll probe can observe the new section as it renders.
      if (waits.find((w) => w.id === id)?.url !== url) routes.set(id, url)
      else routes.delete(id)
    }
    const failed = (_e: unknown, code: number, _desc: string, _url: string, main: boolean, pid: number, rid: number) => {
      // Chromium also aborts an older request when another navigation supersedes it in the same frame.
      if (code !== -3) ended(main, pid, rid)
    }
    const gone = () => {
      pending.clear()
      settled()
      for (const w of waits) w.quit()
    }
    wc.on('did-start-navigation', started)
    wc.on('did-frame-navigate', committed)
    if (observeFor) wc.on('did-navigate-in-page', inPage)
    wc.on('did-fail-load', failed)
    wc.on('render-process-gone', gone)
    wc.once('destroyed', gone)
    void command?.settling.catch(gone)
    const capTimer = setTimeout(gone, cap + 500)
    capTimer.unref()
    // A removed frame says nothing: it is looked at every few frames.
    const removed = setInterval(() => {
      for (const w of waits) if (!liveFrame(w.f)) w.quit()
      // A focused iframe can be removed after it has begun navigating. Its renderer changing is
      // normal during a site swap; its stable node disappearing from the frame tree is removal.
      if (!pending.size || wc.isDestroyed()) return
      if (pending.size > Number(pending.has('main'))) {
        try {
          const attached = new Set(wc.mainFrame.framesInSubtree.map((f) => node(() => f)))
          for (const id of pending) if (id !== 'main' && !attached.has(id)) pending.delete(id)
        } catch { /* The renderer is being replaced; check the next frame tree. */ }
      }
      // Chromium can report a fully idle interval between aborting A and starting its replacement B.
      // Give that queued start the same reaction window. A cancellation with no replacement also ends.
      if (wc.isLoading() || wc.isWaitingForResponse()) idleSince = undefined
      else {
        const now = Date.now()
        idleSince ??= now
        if (now >= observeUntil && now - idleSince >= 100) pending.clear()
      }
      if (!pending.size) settled()
    }, 50)
    removed.unref()
    try {
      await Promise.all(
        waits.map((w) =>
          Promise.race([
            Promise.resolve()
              .then(() => w.f.executeJavaScript(pageScript(scrollStill, { cap, still: 100, observeFor })))
              .then((view) => {
                if (w.id === undefined || !view || typeof view !== 'object') return
                if ('confirmedRoute' in view && typeof view.confirmedRoute === 'string') rendered.set(w.id, view.confirmedRoute)
                if ('anchorRoute' in view && typeof view.anchorRoute === 'string' && w.url.split('#')[0] === view.anchorRoute.split('#')[0])
                  anchors.set(w.id, view.anchorRoute)
              })
              .catch(() => undefined),
            new Promise<void>((done) => (w.quit = done)),
          ]),
        ),
      )
      if (pending.size) await new Promise<void>((done) => (settled = done))
    } finally {
      clearTimeout(capTimer)
      clearInterval(removed)
      wc.off('did-start-navigation', started)
      wc.off('did-frame-navigate', committed)
      if (observeFor) wc.off('did-navigate-in-page', inPage)
      wc.off('did-fail-load', failed)
      wc.off('render-process-gone', gone)
      wc.off('destroyed', gone)
    }
    if ([...routes].some(([id, url]) => rendered.get(id) !== url && anchors.get(id) !== url)) command?.unconfirmed()
    return navigated
  }

  /**
   * Loads a page, waiting at most `cap` for it (a slow ad or font must not hold the agent: what has arrived by then
   * is read). Says why it failed, if it did; a load replaced by a redirect or by the page's own navigation is not a
   * failure.
   */
  private async load(wc: WebContents, url: string, cap = 20_000): Promise<{ code: string; url: string } | undefined> {
    let failed: { code: string; url: string } | undefined
    let ready = false
    let ended = false
    const onFail = (_e: unknown, errno: number, desc: string, validated: string, isMain: boolean) => {
      if (isMain && errno !== -3) failed = { code: desc || String(errno), url: validated || url }
    }
    const onReady = () => (ready = true)
    // Its page can close the window as it loads: nothing more is coming, and the wait ends there.
    let onGone!: () => void
    const gone = new Promise<void>((done) => (onGone = done))
    wc.on('did-fail-load', onFail)
    wc.on('dom-ready', onReady)
    wc.once('destroyed', onGone)
    try {
      await Promise.race([
        wc.loadURL(url).then(
          () => undefined,
          (e: any) => {
            if (e?.code && e.code !== 'ERR_ABORTED') failed ??= { code: String(e.code), url: String(e.url || url) }
          },
        ),
        // Parsed and settled: enough to read it, even if a slow image still holds the load event.
        (async () => {
          while (!ready && !ended) await sleep(100)
          if (!ended) await this.settle(wc, cap)
        })(),
        gone,
        sleep(cap),
      ])
      await sleep(50)
    } finally {
      ended = true
      wc.off('did-fail-load', onFail)
      wc.off('dom-ready', onReady)
      wc.off('destroyed', onGone)
    }
    return failed
  }

  /** Why the proxy refused this address lately, if it did. */
  private refusedWhy(url: string): RefusedWhy | undefined {
    try {
      return refusedLately(new URL(url).hostname)
    } catch {
      return refusedLately(hostOf(url) || url.slice(0, 80))
    }
  }

  /**
   * Faro's own rule cancelled this load, not the site: an address inside this Mac or its network (the proxy's
   * verdict, or the request cancelled before it left: Faro's own services from another site's page, a page outside a
   * collaboration's lease). A name that does not exist is not a refusal.
   */
  private refusedByFaro(f: { code: string; url: string }): boolean {
    const why = this.refusedWhy(f.url)
    return why === 'inside' || (f.code === 'ERR_BLOCKED_BY_CLIENT' && why !== 'unresolved')
  }

  /** Chromium's reason, in words the agent can act on. */
  private loadError(f: { code: string; url: string }): string {
    const host = hostOf(f.url) || f.url.slice(0, 80)
    const why = this.refusedWhy(f.url)
    if (this.refusedByFaro(f))
      return `No abro ${host}: es una dirección de este Mac o de la red local, y tu navegador solo sale a internet.`
    if (why === 'unresolved' || f.code === 'ERR_NAME_NOT_RESOLVED') return `No existe el sitio ${host} (su nombre no se encuentra). Revisa que la dirección esté bien escrita, o búscalo con web_search.`
    if (/^ERR_CERT_|^ERR_SSL_|ERR_BAD_SSL/.test(f.code)) return `No abro ${host}: su conexión segura no es válida (${f.code}).`
    if (f.code === 'ERR_TOO_MANY_REDIRECTS') return `${host} redirige en bucle y no termina de cargar.`
    if (f.code === 'ERR_INTERNET_DISCONNECTED') return 'Este Mac no tiene conexión a internet ahora mismo.'
    if (/ERR_(CONNECTION_(REFUSED|RESET|CLOSED|TIMED_OUT|FAILED)|TIMED_OUT|ADDRESS_UNREACHABLE|TUNNEL_CONNECTION_FAILED|EMPTY_RESPONSE|PROXY_CONNECTION_FAILED)/.test(f.code))
      return `No pude conectar con ${host} (${f.code}): el sitio no responde. Prueba otra vez en un momento o busca otra página.`
    return `No pude abrir ${f.url.slice(0, 200)} (${f.code}).`
  }

  /** A ref that names nothing now: why (the page changed address, or re-drew itself), and what to do. */
  private gone(s: Session | undefined, ref: string): Error {
    const wc = s?.win.webContents
    const moved = !s?.outline && !!wc
    return new Error(
      moved
        ? `No encuentro ${ref}: la página cambió (ahora en ${wc!.getURL().slice(0, 200)}) desde tu última lectura. Léela otra vez con browser_snapshot y usa las referencias nuevas.`
        : `No encuentro ${ref}: ya no está en la página (cambió desde tu última lectura). Léela otra vez con browser_snapshot y usa las referencias nuevas.`,
    )
  }

  private where(wc: WebContents) {
    const s = [...this.sessions.values()].find((x) => x.win.webContents === wc)
    if (s && !s.documentSession) s.documentSession = randomUUID()
    return { url: wc.getURL(), title: wc.getTitle(), documentId: `${s?.documentSession ?? wc.id}:${s?.documentVersion ?? 0}`, ...(s?.verificationPage ? { challenge: s.verificationPage } : {}) }
  }

  /** A local observation belongs to the document that was measured, including reloads of the same URL. */
  private afterObservation(s: Session, at: { url: string; documentId: string }) {
    const current = this.here(s)
    return { ...current, ...(current.documentId !== at.documentId || current.url !== at.url ? { documentChanged: true } : {}) }
  }

  /** Where the conversation is now: the window in front, which is another one once a pop-up opened or closed during a step. */
  private here(s: Session) {
    return this.where(s.win.webContents)
  }

  /**
   * What Faro never touches: a human-verification provider's frame (and anything inside it) and every frame of a
   * document its own site marked as a challenge. No script runs there and nothing is written there: no replaced
   * `alert`, no `data-faro-ref`, no observer, no cursor. The person proves she is human on a page that is exactly the
   * one her browser was given.
   */
  private untouchable(frame: WebFrameMain | null | undefined): boolean {
    if (!frame) return false
    if (this.providerOf(frame)) return true
    try {
      const top = frame.top ?? frame
      for (const s of this.sessions.values()) for (const page of [s, s.opener]) if (page?.verificationPage && !page.win.isDestroyed() && page.win.webContents.mainFrame === top) return true
    } catch {}
    return false
  }

  /**
   * The verification provider whose frame this is, or is inside of (by host). A widget is a frame in someone's page;
   * a document opened on a provider's own site (its diagnostics page) is a page like any other, not a widget.
   */
  private providerOf(frame: WebFrameMain | null | undefined): string | undefined {
    try {
      for (let f: WebFrameMain | null | undefined = frame; f?.parent; f = f.parent) {
        const host = verificationProviderHost(f.url)
        if (host) return host
      }
    } catch {}
    return undefined
  }

  /** The verification providers whose frames are in the page, by host: Chromium's own frame list, nothing read. */
  private providerHosts(wc: WebContents): string[] {
    try {
      return verificationProviderHosts(this.frames(wc).filter((f) => f.parent).map((f) => f.url)).slice(0, 12)
    } catch {
      return []
    }
  }

  /**
   * A human-verification page as it is known from the outside: where it is, that its site says it is a challenge, and
   * the providers' frames in it. The model needs no more than that, and the page is not read for it.
   */
  private outside(s: Session) {
    s.outline = undefined
    s.frameIds = undefined
    s.cursor = undefined
    const wc = s.win.webContents
    return { ...this.where(wc), text: '', elements: '', frameHosts: this.providerHosts(wc), ...this.popupSaid(s) }
  }

  /**
   * What a reading says about pop-ups, beside the page: that this is one and which site opened it, and what happened
   * to the last one (said once). With it the agent has read what is in front: its hands are free again.
   */
  private popupSaid(s: Session) {
    const news = s.popupNews
    s.popupNews = undefined
    s.unread = undefined
    return { ...(s.opener ? { popup: { opener: s.opener.host } } : {}), ...(news === 'closed' ? { popupClosed: true } : news === 'refused' ? { popupRefused: true } : {}) }
  }

  /**
   * A point of a frame (its own CSS pixels) as a point of the page's view, frame by frame up to the top (agent-page.ts
   * framePoint). `cover`: something of a page above is drawn over the frame there. Undefined when it cannot be told,
   * or when that point of the frame is not on screen.
   */
  private async topPoint(frame: WebFrameMain, x: number, y: number): Promise<{ x: number; y: number; cover: string } | undefined> {
    let current = frame
    let point: { x: number; y: number; out?: boolean; cover?: string } | null | undefined = { x, y }
    let cover = ''
    while (current.parent && point) {
      const parent: WebFrameMain = current.parent
      const nonce = randomUUID()
      const slot = '__faro_point_' + nonce.replaceAll('-', '')
      await this.exec(parent, pageScript(framePoint, { nonce, slot })).catch(() => undefined)
      await this.exec(current, `parent.postMessage({faroCursor:${JSON.stringify(nonce)},x:${point.x},y:${point.y},w:innerWidth,h:innerHeight}, '*')`).catch(() => undefined)
      point = await this.exec<typeof point>(parent, `Promise.resolve(window[${JSON.stringify(slot)}]).then(value => { delete window[${JSON.stringify(slot)}]; return value })`).catch(() => undefined)
      if (point?.out) return undefined
      cover ||= String(point?.cover ?? '')
      current = parent
    }
    return point && Number.isFinite(point.x) && Number.isFinite(point.y) ? { x: point.x, y: point.y, cover } : undefined
  }

  /** A cursor is an observation of an action point, independent of the DOM node destroyed on navigation. */
  private async pointCursor(s: Session, frame: WebFrameMain, x: number, y: number, pressed: boolean) {
    const wc = s.win.webContents
    // No cursor is drawn in a human-verification page, and none is carried into it from another one.
    if (this.untouchable(frame) || this.untouchable(wc.mainFrame)) {
      s.cursor = undefined
      return
    }
    const documentId = this.where(wc).documentId
    const point = await this.topPoint(frame, x, y)
    const [width, height] = await this.exec<number[]>(wc.mainFrame, '[innerWidth,innerHeight]').catch(() => [0, 0])
    if (point && width! > 0 && height! > 0 && this.where(wc).documentId === documentId) {
      s.cursor = { x: Math.max(0, Math.min(1, point.x / width!)), y: Math.max(0, Math.min(1, point.y / height!)), pressed, sequence: s.cursorSequence = (s.cursorSequence ?? 0) + 1, documentId }
      await this.exec(wc.mainFrame, `(${paintBrowserCursor.toString()})(${point.x},${point.y},${pressed},${s.watched})`).catch(() => undefined)
    } else s.cursor = undefined
    // Capture before a navigation can erase the clicked element. Observers see the point actually used.
    if (s.watched) await this.sendFrame([...this.sessions].find(([, value]) => value === s)?.[0] ?? '', s)
  }

  /**
   * A real press (trusted input) at a point of the page's view. The window's own input reaches the page's own
   * process; `routed`: the point is over a frame of another process (another site's: a payment provider's, an embedded
   * widget), and the press goes through DevTools, which finds the frame under the point the way a mouse does.
   */
  private async press(wc: WebContents, at: { x: number; y: number }, o: { button: 'left' | 'right' | 'middle'; count: number; modifiers?: ('shift' | 'control' | 'alt' | 'meta')[]; routed: boolean }) {
    const z = wc.getZoomFactor()
    const x = Math.round(at.x * z)
    const y = Math.round(at.y * z)
    const modifiers = o.modifiers ?? []
    const events: SendInput[] = [{ type: 'mouseMove', x, y, modifiers }]
    for (let i = 1; i <= o.count; i++) events.push({ type: 'mouseDown', x, y, button: o.button, clickCount: i, modifiers }, { type: 'mouseUp', x, y, button: o.button, clickCount: i, modifiers })
    if (!o.routed) {
      for (const e of events) wc.sendInputEvent(e)
      return
    }
    const release = acquireBrowserDebugger(wc)
    try {
      // The browser finds the frame under a point from what it last drew, and a hidden window may not have drawn
      // since the frame loaded (measured: the press then lands on the frame's own box in the page, not inside it).
      // Taking a picture makes it draw.
      await wc.capturePage().catch(() => undefined)
      for (const e of events) await wc.debugger.sendCommand('Input.dispatchMouseEvent', nativeChildMouseEvent(e))
    } finally {
      release()
    }
  }

  /** A frame whose input is not the page's own: it, or a frame it is inside of, runs in another process than its parent. */
  private apart(frame: WebFrameMain): boolean {
    for (let f: WebFrameMain | null = frame; f?.parent; f = f.parent) if (f.processId !== f.parent.processId) return true
    return false
  }

  /** Whether the trusted press just sent to a frame arrived in its document (agent-page.ts clickWatch). A document that is gone by now took it: it navigated. */
  private async pressSeen(frame: WebFrameMain, id: string): Promise<boolean> {
    for (let i = 0; i < 8; i++) {
      await sleep(40)
      const seen = await this.exec<boolean | undefined>(frame, pageScript(clickSeen, { id })).catch(() => undefined)
      if (seen !== false) return true
    }
    return false
  }

  /**
   * What a picture of the page taken now would be of: its document and address, and how the page and each frame in
   * it are scrolled and sized (agent-page.ts Pictured). Undefined for a page Faro runs nothing in.
   */
  private async pictured(wc: WebContents): Promise<Pictured | undefined> {
    if (this.untouchable(wc.mainFrame)) return undefined
    const view = await this.exec<ViewState>(wc.mainFrame, pageScript(viewState, null))
    const frames: Record<string, string> = {}
    for (const f of this.frames(wc).slice(1, 12)) {
      if (this.untouchable(f)) continue
      const v = await this.exec<ViewState>(f, pageScript(viewState, null)).catch(() => undefined)
      if (v) frames[f.frameToken] = `${v.x},${v.y}`
    }
    return { doc: this.where(wc).documentId, url: wc.getURL(), view, frames }
  }

  /** The picture the agent's x/y are pixels of is still a picture of the page as it is: else it is told to take another. */
  private async assertPictured(s: Session, wc: WebContents): Promise<ViewState> {
    const shot = s.shot?.of
    const now = shot && (await this.pictured(wc).catch(() => undefined))
    if (!shot || !now) throw new Error(tx('agentBrowser.shotMissing'))
    const moved = pictureMoved(shot, now)
    if (moved) throw new Error(tx(moved === 'page' ? 'agentBrowser.shotOtherPage' : 'agentBrowser.shotScrolled'))
    return now.view
  }

  /**
   * A secret was written into this page and the page then changed its own address without loading a document (an
   * app's `#/…` route after signing in), or a new document of the same site came soon after (`carried`). The mark goes only when no frame of the page says what the Cofre wrote any
   * more (agent-page.ts holdsValue): decided here, from what Faro wrote, never from a tag or a field's type, which
   * are the page's to change. What she wrote with her own hands is not known: that mark stays until the document
   * leaves. True: the page may be pictured.
   */
  private async secretGone(page: PageState): Promise<boolean> {
    if (!page.secretOnPage) return true
    if (page.byHand || !page.secretMoved || page.win.isDestroyed()) return false
    const values = page.cofre
    if (values.length) {
      const says = await this.inOwnWorld<boolean>(page.win.webContents, pageScript(holdsValue, { values }))
      if (!says || says.some((held) => held !== false)) return false
    }
    // Written again, or the document left, while the frames were asked: the mark is whatever those made it.
    if (!page.secretMoved || page.win.isDestroyed()) return !page.secretOnPage
    page.secretOnPage = false
    page.secretMoved = false
    page.cofre = []
    return true
  }

  /**
   * Runs a page script in every frame of the window, each in a world of its own (DevTools' Page.createIsolatedWorld):
   * it reads the same document, and the page's scripts cannot answer in its place (a patched `value`, a
   * `querySelectorAll` that lies). Undefined when some frame cannot be asked that way (one in another process, a
   * human-verification frame, a document that left meanwhile): nothing is known then.
   */
  private async inOwnWorld<T>(wc: WebContents, code: string): Promise<T[] | undefined> {
    const frames = this.frames(wc)
    if (frames.length > 40 || frames.some((f) => this.untouchable(f))) return undefined
    const release = acquireBrowserDebugger(wc)
    try {
      const ids: string[] = []
      const walk = (node: { frame: { id: string }; childFrames?: unknown[] }) => {
        ids.push(node.frame.id)
        for (const child of node.childFrames ?? []) walk(child as Parameters<typeof walk>[0])
      }
      walk((await wc.debugger.sendCommand('Page.getFrameTree')).frameTree)
      // A frame in another process is not in this tree: it has no world here to be asked in.
      if (ids.length !== frames.length) return undefined
      const out: T[] = []
      for (const frameId of ids) {
        const world = await wc.debugger.sendCommand('Page.createIsolatedWorld', { frameId, worldName: 'faro' })
        const r = await wc.debugger.sendCommand('Runtime.evaluate', { contextId: world.executionContextId, expression: code, returnByValue: true, silent: true, timeout: 3000 })
        if (r.exceptionDetails) return undefined
        out.push(r.result?.value as T)
      }
      return out
    } catch {
      return undefined
    } finally {
      release()
    }
  }

  /**
   * Whether a page Faro does not script shows a password field, from Chromium's own DOM through the debugger: no script
   * runs in the page and nothing is written to it (the same way a picture of it is taken). A field is counted when it
   * has a box (the page's own check: something that is there to be typed in). Where it cannot be told (the DOM does not
   * answer in time, it is too big, or a frame of the page lives in another process and is not the verification
   * provider's own) the answer is yes: the caller refuses a page that may ask for a password, never lets one through
   * because it could not look.
   */
  private async passwordShownAside(wc: WebContents): Promise<boolean> {
    const expected = this.frames(wc).filter((f) => !this.providerOf(f)).length
    const release = acquireBrowserDebugger(wc)
    try {
      const read = (async () => {
        const { root } = await wc.debugger.sendCommand('DOM.getDocument', { depth: -1, pierce: true })
        type Node = { backendNodeId?: number; nodeName?: string; attributes?: string[]; children?: Node[]; contentDocument?: Node; shadowRoots?: Node[]; templateContent?: Node }
        const fields: number[] = []
        let documents = 0
        let seen = 0
        const stack: Node[] = [root as Node]
        while (stack.length) {
          const node = stack.pop()!
          if (++seen > 200_000) return true
          if (node.nodeName === '#document') documents++
          if (node.nodeName === 'INPUT' && node.attributes && node.backendNodeId) {
            let inputType = ''
            let ac = ''
            for (let i = 0; i + 1 < node.attributes.length; i += 2) {
              const attr = node.attributes[i]!.toLowerCase()
              const val = node.attributes[i + 1]!.trim().toLowerCase()
              if (attr === 'type') inputType = val
              else if (attr === 'autocomplete') ac = val
            }
            if (inputType === 'password' || ((!inputType || inputType === 'text') && /(^|\s)(current-password|new-password)(\s|$)/i.test(ac))) fields.push(node.backendNodeId)
          }
          for (const next of [...(node.children ?? []), node.contentDocument, node.templateContent, ...(node.shadowRoots ?? [])]) if (next) stack.push(next)
        }
        if (documents < expected || fields.length > 20) return true
        for (const backendNodeId of fields) {
          try {
            const { model } = await wc.debugger.sendCommand('DOM.getBoxModel', { backendNodeId })
            if (model?.width > 1 && model?.height > 1) return true
          } catch {}
        }
        return false
      })()
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(true), 4000)))
      return await Promise.race([read, late]).finally(() => clearTimeout(timer))
    } catch {
      return true
    } finally {
      release()
    }
  }

  /** What the Cofre wrote into the pages of a conversation (the one in front and the one under a pop-up) that may still be there. */
  private cofre(key: string): string[] {
    const s = this.sessions.get(key)
    return s ? this.pages(s).flatMap((page) => page.cofre) : []
  }

  /**
   * What an operation gives the agent, without the secrets the Cofre wrote into the page: wherever the page says one
   * (a field that lost its tag, a copy of it in the text, a title, what covers an element), whatever it calls it.
   * Every string of the answer but a picture's bytes.
   */
  private veiled<T>(key: string, out: T): T {
    const values = this.cofre(key)
    if (!values.length) return out
    const mark = tx('agentBrowser.cofreValue')
    const walk = (v: unknown, name = ''): unknown => {
      if (typeof v === 'string') {
        if (name === 'data') return v
        // An address keeps its site (the server checks it, and a password can be a word of it); only what follows can be the page's doing.
        const site = /url/i.test(name) ? (v.match(/^https?:\/\/[^/?#]+/)?.[0] ?? '') : ''
        return site + withoutValues(v.slice(site.length), values, mark)
      }
      if (Array.isArray(v)) return v.map((x) => walk(x, name))
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]))
      return v
    }
    return walk(out) as T
  }

  private assertDocument(wc: WebContents, expected: unknown) {
    const s = [...this.sessions.values()].find((x) => !x.win.isDestroyed() && x.win.webContents === wc)
    // The step was for a window that is no longer the conversation's page: a pop-up that closed while it was on its
    // way, or the page a pop-up has just come in front of.
    if (!s && (wc.isDestroyed() || [...this.sessions.values()].some((x) => x.opener?.win.webContents === wc))) throw new Error(tx('agentBrowser.documentChanged'))
    if (!s || s.control !== 'agent') throw new Error(tx('agentBrowser.personControls'))
    if (s.collaboration && !collaborationOriginAllowed(s.collaboration, wc.getURL())) throw new Error(tx('agentBrowser.collaborationChanged'))
    if (expected !== undefined && this.where(wc).documentId !== expected) throw new Error(tx('agentBrowser.documentChanged'))
  }

  private async requireConnectionControl(s: Session, frame: WebFrameMain, target: { ref?: string; x?: number; y?: number }) {
    if (!s.collaboration) return
    if (!collaborationOriginAllowed(s.collaboration, frame.url)) throw new Error(tx('agentBrowser.collaborationOrigin'))
    const actual = await this.exec<any>(frame, pageScript(connectionProbe, target))
    if (!actual || !collaborationConnectionControl(actual)) throw new Error(tx('agentBrowser.collaborationControl'))
  }

  private frames(wc: WebContents): WebFrameMain[] {
    return [wc.mainFrame, ...wc.mainFrame.framesInSubtree.filter((f) => f !== wc.mainFrame)].filter((f) => !f.isDestroyed?.())
  }

  private frameUrls(frame: WebFrameMain): string[] {
    const urls: string[] = []
    for (let f: WebFrameMain | null = frame; f; f = f.parent) urls.push(f.url)
    return urls
  }

  /**
   * Validates a ref and resolves "f2:e5" to (frame 2, ref f2:e5); plain refs are in the main frame. Frame 2 is the
   * frame that was number 2 when the page was last read (its process and frame token), never whatever frame is at
   * that position now: a frame inserted since cannot take its number.
   */
  private target(wc: WebContents, ref: unknown): { frame: WebFrameMain; ref: string } {
    const r = String(ref ?? '')
    const m = r.match(REF_RE)
    if (!m) throw new Error('Referencia inválida; usa una [eN] de la última lectura')
    if (!m[2]) return { frame: wc.mainFrame, ref: r }
    const id = [...this.sessions.values()].find((x) => x.win.webContents === wc)?.frameIds?.get(Number(m[2]))
    const frame = id ? this.frames(wc).find((f) => f.processId === id.processId && f.frameToken === id.frameToken) : undefined
    if (!frame) throw new Error(`El marco de ${r} ya no existe; vuelve a leer la página`)
    return { frame, ref: r }
  }

  /**
   * A picture of the page. A hidden window sometimes has no frame to copy (Chromium's «UnknownVizError»): it is
   * tried again, then drawn by DevTools (Page.captureScreenshot), which renders one on demand.
   */
  private async captureImage(wc: WebContents): Promise<NativeImage> {
    let img: NativeImage | undefined
    for (let i = 0; i < 2 && !img; i++) {
      try {
        const shot = await wc.capturePage()
        if (!shot.isEmpty()) img = shot
      } catch {}
      if (!img) await sleep(200)
    }
    if (!img) {
      const dbg = wc.debugger
      const release = acquireBrowserDebugger(wc)
      try {
        const r = await dbg.sendCommand('Page.captureScreenshot', { format: 'jpeg', quality: 72 })
        if (r?.data) {
          const { nativeImage } = await import('electron')
          img = nativeImage.createFromBuffer(Buffer.from(r.data, 'base64'))
        }
      } catch {
      } finally {
        release()
      }
    }
    if (!img || img.isEmpty()) throw new Error('No pude hacer la captura de esta página ahora; usa browser_snapshot para leerla.')
    return img
  }

  /**
   * A picture of the page for the agent, or null where none is taken: a password manager's page (what she reveals
   * there would reach the model in pixels, where nothing can hide it) and a page that may still show what the Cofre
   * or her own hands wrote. Asked before the picture is taken and again after: a page that became one of those
   * meanwhile (it moved to a password manager, the Cofre wrote into it) is not given, and nothing is pressed by its
   * pixels. Her own live view of those pages is another thing, and is not decided here.
   */
  private async picture(s: Session) {
    const withheld = async () => vaultHost(s.win.webContents.getURL()) || !(await this.secretGone(s))
    if (await withheld()) return null
    const shot = await this.capture(s)
    if (!vaultHost(shot.url) && !(await withheld())) return shot
    s.shot = undefined
    return null
  }

  private async capture(s: Session) {
    const wc = s.win.webContents
    // What the picture is of, asked before it is taken and after: a page that moved meanwhile is pictured again, so
    // the picture and what it is tied to are of the same moment.
    let of = await this.pictured(wc).catch(() => undefined)
    let img = await this.captureImage(wc)
    for (let i = 0; of && i < 2; i++) {
      const after = await this.pictured(wc).catch(() => undefined)
      if (!after || !pictureMoved(of, after)) break
      of = after
      img = await this.captureImage(wc)
    }
    if (img.getSize().width > 1280) img = img.resize({ width: 1280 })
    const { width, height } = img.getSize()
    s.shot = { w: width, h: height, of }
    return { mime: 'image/jpeg', data: img.toJPEG(72).toString('base64'), url: wc.getURL(), width, height }
  }

  private async exec<T>(frame: WebFrameMain, code: string): Promise<T> {
    // The one door for page scripts: closed for a human-verification page, checked at the moment of running it.
    if (this.untouchable(frame)) throw new Error(tx('agentBrowser.verificationPage'))
    return (await frame.executeJavaScript(code)) as T
  }

  /** The outline of the page and its frames (`fN:` refs), numbering refs after the ones this window already used. */
  private async readOutline(s: Session, fullText: boolean): Promise<{ main: OutlineResult; lines: OutlineLine[] }> {
    const wc = s.win.webContents
    const frames = this.frames(wc)
    const main = await this.exec<OutlineResult>(wc.mainFrame, pageScript(outline, { prefix: '', fullText, base: s.refN }))
    s.refN = Math.max(s.refN, Number(main.n) || 0)
    const lines: OutlineLine[] = [...(main.lines ?? [])]
    s.frameIds = new Map(frames.slice(0, 12).map((f, i) => [i, { processId: f.processId, frameToken: f.frameToken }]))
    const said = new Set<string>()
    const texts: string[] = []
    for (let i = 1; i < frames.length && i < 12; i++) {
      // A provider's frame is not read: it is named once, from the outside, so the agent knows it is there and not its.
      const provider = this.providerOf(frames[i])
      if (provider) {
        if (!said.has(provider)) lines.push({ ref: `f${i}:frame`, depth: 0, line: tx('agentBrowser.verificationFrame', { host: provider }), dist: 0, dir: '' })
        said.add(provider)
        continue
      }
      try {
        const r = await this.exec<OutlineResult>(frames[i]!, pageScript(outline, { prefix: `f${i}:`, fullText: false, base: s.refN }))
        s.refN = Math.max(s.refN, Number(r.n) || 0)
        const named = `(marco ${hostOf(r.url)})`
        // What the frame says, as the frame's own reading gives it (the same rules as the page's text: no field
        // values, nothing she typed by hand), under the frame's name.
        const words = String(r.text ?? '').trim().slice(0, AgentBrowser.FRAME_TEXT)
        if (words) texts.push(`${named}\n${words}`)
        if (!r.lines?.length) continue
        const near = Math.min(...r.lines.map((l) => l.dist))
        lines.push({ ref: `f${i}:frame`, depth: 0, line: named, dist: near, dir: r.lines.find((l) => l.dist === near)?.dir ?? '' })
        for (const l of r.lines) lines.push({ ...l, depth: l.depth + 1 })
      } catch {}
    }
    if (texts.length) {
      // After the page's own text and within the same budget: the page's text gives up the room the frames' takes.
      const budget = fullText ? AgentBrowser.TEXT_BUDGET.full : AgentBrowser.TEXT_BUDGET.window
      const extra = texts.join('\n\n').slice(0, Math.round(budget * AgentBrowser.FRAMES_TEXT_SHARE))
      const room = budget - extra.length - 2
      if (main.text.length > room) {
        main.text = main.text.slice(0, room)
        // Said as what it is: not all of the page's text is here (asked whole, the server's own cut says so).
        if (!fullText) main.textWindow = true
      }
      main.text = `${main.text}\n\n${extra}`
    }
    return { main, lines }
  }

  /**
   * A window closed for being idle, or by its own page, opened again on the page it was on (same profile), for the
   * op that needs it or for her live view. One reopening at a time per conversation: whoever asks meanwhile waits
   * for the same one.
   */
  private reopen(key: string): Promise<void> {
    const pending = this.reopenings.get(key)
    if (pending) return pending
    const work = this.reopenClosed(key).finally(() => {
      if (this.reopenings.get(key) === work) this.reopenings.delete(key)
    })
    this.reopenings.set(key, work)
    return work
  }

  private async reopenClosed(key: string) {
    const was = this.closed.get(key)
    const s = this.sessions.get(key)
    if (!was || (s && !s.win.isDestroyed())) return
    // A page that closes itself as it loads stays closed (closedByPage); and nothing opens while Faro stops or the
    // profile is hers alone (Proton Pass).
    if (was.stays || this.stopped || privateProfiles.has(was.partition)) return
    // The same hardened profile as any window (its proxy first: nothing of it loads before that).
    const fresh = this.session(key, was.partition)
    fresh.selfClosed = was.closes
    // From before it loads: a page that closes the window while loading has closed it «right after».
    if (was.closes) fresh.reopenedAt = Date.now()
    if (!ALLOW_LOCAL && !(await (proxied.get(was.partition) ?? Promise.resolve(false)))) return
    const failed = await this.load(fresh.win.webContents, was.url)
    if (was.closes) fresh.reopenedAt = Date.now()
    if (!failed) fresh.reopened = { url: was.url, byPage: !!was.closes }
  }

  private passFor(key: string) {
    const partition = this.sessions.get(key)?.partition ?? this.closed.get(key)?.partition
    const pass = partition ? this.passes.get(partition) : undefined
    return pass?.active && pass.conversationId === key ? pass : undefined
  }
  private matchesSurface(key: string, scope: LiveViewScope = {}) {
    const pass = this.passFor(key)
    return !!pass === (scope.private === true) && (!pass || (typeof scope.surfaceId === 'string' && scope.surfaceId === pass.surfaceId))
  }

  private closePass(partition: string, how: HandbackHow = 'released', controlId?: string, source: HandbackSource = 'release'): Promise<void> {
    const pending = this.passClosings.get(partition)
    if (pending) return pending
    const work = Promise.resolve().then(() => this.finishPass(partition, how, controlId, source)).finally(() => { if (this.passClosings.get(partition) === work) this.passClosings.delete(partition) })
    this.passClosings.set(partition, work)
    return work
  }

  private async finishPass(partition: string, how: HandbackHow, controlId?: string, source: HandbackSource = 'release') {
    const pass = this.passes.get(partition)
    const key = pass?.conversationId
    if (!pass) return
    controlId ??= key ? this.sessions.get(key)?.controlId : undefined
    const held = key ? this.sessions.get(key) : undefined
    const endingHold = key && held?.control === 'person' && held.controlId === controlId ? { sessionKey: key, controlId, reason: held.reason } : undefined
    // A private surface must keep its human owner when its native gesture cannot yet be ended.
    for (const s of this.sessions.values()) if (s.partition === partition && !await this.endPointer(s)) throw new Error(tx('agentBrowser.documentChanged'))
    if (endingHold && (this.sessions.get(endingHold.sessionKey) !== held || held!.control !== 'person' || held!.controlId !== endingHold.controlId)) throw new Error(tx('agentBrowser.documentChanged'))
    // Stay locked until extension workers and every content script-bearing page have gone.
    this.profileVersions.set(partition, (this.profileVersions.get(partition) ?? 0) + 1)
    for (const [sessionKey, s] of this.sessions) if (s.partition === partition) {
      if (sessionKey === key && s.controlId === controlId) s.control = 'agent'
      clearInterval(s.frameTimer); clearTimeout(s.soon)
      this.destroy(s)
      this.sessions.delete(sessionKey)
    }
    try {
      await pass.stop()
      // Signing in to the extension goes through Proton's account page, in this same profile: the web session that
      // started there is ended, so the agent does not browse Proton with it once the extension is unloaded. A web
      // session she already had here before opening Pass is not touched (pass-extension.ts clearProtonSessions);
      // Proton's pages are open to the agent's browser like any site, the Pass web vault among them.
      await pass.endWebSessions()
    } catch (error) {
      // The window is already gone even when private cleanup fails. End only its captured acquisition, never
      // certify Done, and leave the private profile/pages locked for a later cleanup attempt.
      try {
        if (endingHold) this.notify({ type: 'control', ...endingHold, holder: 'agent', how: 'gone', source: 'destroyed' })
      } finally { throw error }
    }
    for (const [sessionKey, page] of this.passPages.get(partition) ?? []) this.closed.set(sessionKey, page)
    this.passPages.delete(partition)
    privateProfiles.delete(partition)
    if (endingHold) this.notify({ type: 'control', ...endingHold, holder: 'agent', how, source })
  }

  private async passOperation(op: string, p: any) {
    const partition = partitionFor(p.agentId, p.legacy)
    let pass = this.passes.get(partition)
    if (op === 'pass_status') return pass?.status() ?? { available: passAvailable(), active: false, version: PASS_VERSION, tabs: [] }
    if (op === 'pass_open') {
      if (this.passClosings.has(partition) || this.profileWiping.has(partition)) throw new Error(tx('agentBrowser.passBusy'))
      const key = String(p.sessionKey)
      if (pass?.active) {
        if (pass.conversationId !== key) throw new Error(tx('agentBrowser.passBusy'))
        return pass.status()
      }
      if (!passAvailable()) throw new Error(tx('agentBrowser.passUnavailable'))
      privateProfiles.add(partition)
      this.profileVersions.set(partition, (this.profileVersions.get(partition) ?? 0) + 1)
      const pages = new Map<string, { url: string; partition: string }>()
      for (const [sessionKey, s] of this.sessions) if (s.partition === partition) {
        this.rememberClosed(sessionKey, s)
        const page = this.closed.get(sessionKey); if (page) pages.set(sessionKey, page)
        clearInterval(s.frameTimer); clearTimeout(s.soon)
        this.destroy(s)
        this.sessions.delete(sessionKey)
      }
      this.passPages.set(partition, pages)
      const holder = this.session(key, partition)
      holder.secretOnPage = true
      holder.byHand = true
      this.takeControl(key, 'person')
      pass ??= new PassExtension(harden(partition), passPicture(partition)); this.passes.set(partition, pass)
      try { await pass.start(key, p.remote !== false) }
      catch (error) { await this.closePass(partition, 'released'); throw error }
      return pass.status()
    }
    if (!pass) return { available: passAvailable(), active: false, version: PASS_VERSION, tabs: [] }
    if (op === 'pass_close') await this.closePass(partition)
    else if (op === 'pass_clear') { await pass.clear(); await this.closePass(partition, 'released') }
    else if (op === 'pass_popup') await pass.popup()
    else if (op === 'pass_tab') pass.select(Number(p.tabId))
    else throw new Error(tx('agentBrowser.passBusy'))
    return pass.status()
  }

  /**
   * Files for a page that asks for them through the system's picker (a button that makes its file input when
   * pressed, or keeps it where the reading cannot reach). The picker is held back while the button is pressed
   * (it never shows on her screen), and the files go to the input the page opened it for. The caller holds the
   * debugger.
   */
  private async throughChooser(wc: WebContents, files: string[], press: () => Promise<unknown>, expected?: { documentId?: unknown; domain?: unknown }): Promise<void> {
    const dbg = wc.debugger
    let opened: { backendNodeId?: number; mode?: string } | undefined
    let heard: (() => void) | undefined
    const listen = (_event: unknown, method: string, params: any) => {
      if (method !== 'Page.fileChooserOpened') return
      opened ??= params
      heard?.()
    }
    dbg.on('message', listen)
    try {
      await dbg.sendCommand('Page.enable')
      await dbg.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true })
      await press()
      // Some pages open it a moment after the press (they load their uploader first).
      if (!opened) await new Promise<void>((resolve) => ((heard = resolve), setTimeout(resolve, 3000)))
      if (!opened?.backendNodeId) throw new Error('Ahí no hay un campo de archivo, y al pulsarlo no se abrió ningún selector: usa el botón de subir de la página.')
      if (opened.mode !== 'selectMultiple' && files.length > 1) throw new Error('Ese campo acepta un solo archivo')
      this.assertDocument(wc, expected?.documentId)
      assertExpectedDomain(wc.getURL(), expected?.domain)
      await dbg.sendCommand('DOM.setFileInputFiles', { backendNodeId: opened.backendNodeId, files })
    } finally {
      dbg.removeListener('message', listen)
      await dbg.sendCommand('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => undefined)
      await dbg.sendCommand('Page.disable').catch(() => undefined)
    }
  }

  private async handle(op: string, p: any): Promise<any> {
    if (op === 'protected_scope') return (this.protectedAccess ??= new ProtectedAccessClient()).grant(p)
    if (op === 'protected_revoke') return (this.protectedAccess ??= new ProtectedAccessClient()).revoke(p)
    if (op.startsWith('pass_')) return this.passOperation(op, p)
    // Her answer to the card of a site that asked for a client certificate.
    if (op === 'certificate_answer') return this.certificateAsks().answer(p)
    // The run that was typing stopped: the typing stops at the next character (typeKeys), and nothing is submitted.
    if (op === 'type_stop') {
      if (this.typeStops.size > 200) this.typeStops.clear()
      this.typeStops.set(String(p.sessionKey), this.typeSeq)
      return { ok: true }
    }
    const key = String(p.sessionKey)
    if (p.collaboration !== undefined) {
      const lease = collaborationBrowserLease(p.collaboration)
      if (!lease || lease.expiresAt > Date.now() + 60_000) throw new Error(tx('agentBrowser.collaborationLease'))
      const old = this.collaborationLeases.get(key)
      if (old && (old.requestId !== lease.requestId || old.origin !== lease.origin)) throw new Error(tx('agentBrowser.collaborationChanged'))
      this.collaborationLeases.set(key, lease)
      const active = this.sessions.get(key)
      if (active) active.collaboration = lease
    }
    if (op === 'collaboration_revoke') {
      const active = this.sessions.get(key)
      if (active) active.documentVersion = (active.documentVersion ?? 0) + 1
      return { ok: true }
    }
    const partition = p.agentId ? partitionFor(p.agentId, p.legacy) : this.sessions.get(key)?.partition ?? this.closed.get(key)?.partition
    const human = ['control', 'handback', 'release', 'take', 'forget', 'profile'].includes(op)
    if (!human && partition && privateProfiles.has(partition)) throw new Error(tx('agentBrowser.passBusy'))
    const version = partition ? this.profileVersions.get(partition) ?? 0 : 0
    const closedBefore = this.closed.get(key)
    // A step of the agent's on a password manager: what the Mac's clipboard holds before it, to put it back after (uncopy).
    const front = AgentBrowser.STEPS.has(op) ? this.sessions.get(key) : undefined
    const onVault = !!front && front.control === 'agent' && !front.win.isDestroyed() && vaultHost(front.win.webContents.getURL())
    const held = onVault ? await AgentBrowser.copied(true) : undefined
    // On any other page a step can make the page write to the Mac's clipboard (a command to paste into Terminal, an
    // address): it stays, and the agent is told only that it changed. Whose change it was is unknown (she may have
    // copied a password in another app meanwhile), so what it holds is never read for the agent.
    const before = front && front.control === 'agent' && !front.win.isDestroyed() && !onVault ? (await AgentBrowser.copied(false)).mark : undefined
    const result = await this.dispatch(op, p).catch(async (error) => {
      await this.uncopy(key, held)
      // The page closed its window under this step: the agent is told that, not whatever the step tripped on.
      // A step's own failure can quote the page (what covers an element): read like the rest of what the agent is given.
      throw (this.closed.get(key) !== closedBefore && this.closedByPageError(key)) || (error instanceof Error ? Object.assign(error, { message: this.veiled(key, error.message) }) : error)
    })
    const uncopied = await this.uncopy(key, held)
    const pageCopied = before !== undefined && this.sessions.get(key)?.control !== 'person' && (await AgentBrowser.copied(false)).mark !== before
    // A read begun before opening Pass cannot return its page after the profile changed ownership.
    if (!human && partition && version !== (this.profileVersions.get(partition) ?? 0)) throw new Error(tx('agentBrowser.documentChanged'))
    // `text` is Faro's own look at the page (the total before a payment), never what the model reads.
    if (op === 'text') return result
    return this.veiled(key, { ...result, ...(uncopied ? { copyUndone: true } : {}), ...(pageCopied ? { clipboardChanged: true } : {}) })
  }

  /** The Mac's clipboard now (Copied). `whole`: with all its data, to put it back later; else only what tells it apart. */
  private static async copied(whole: boolean): Promise<Copied> {
    const read = await clipboard.read().catch(() => [])
    const mark = JSON.stringify([read.map((item) => item.types), await clipboard.readText().catch(() => '')])
    const items: Copied['items'] = []
    for (const item of whole ? read : []) {
      // An empty clipboard can read as one item with no format: nothing to put back (and no ClipboardItem can be made of it).
      if (!item.types.length) continue
      const data: Copied['items'][number] = {}
      for (const type of item.types) {
        const value = await item.getType(type).catch(() => undefined)
        if (value === undefined) return { mark, items: [] }
        data[type] = value
      }
      items.push(data)
    }
    return { mark, items }
  }

  /**
   * On a password manager a click or a key of the agent's can press «copy»: the password would leave the page on the
   * Mac's clipboard, where no reading hides it and from where it is pasted into any page or app. If the step changed
   * the clipboard, what it held before (`held`) is put back, every format of it; it is emptied when that cannot be
   * done. Not once she holds the window: what she copies there is hers. True: a copy was undone (the agent is told).
   */
  private async uncopy(key: string, held: Copied | undefined): Promise<boolean> {
    if (!held || this.sessions.get(key)?.control === 'person') return false
    if ((await AgentBrowser.copied(false)).mark === held.mark) return false
    // Emptied first: writing back formats that are not text (all an «empty» clipboard has) leaves a copied text where it is.
    clipboard.clear()
    if (held.items.length) await clipboard.write(held.items.map((data) => new ClipboardItem(data))).catch(() => clipboard.clear())
    return true
  }

  private async dispatch(op: string, p: any): Promise<any> {
    // At most one reopening per operation: here, before it starts. One already on its way (her live view asked) is waited for.
    if (NEEDS_PAGE.has(op) && !p.noReopen && (this.closed.has(String(p.sessionKey)) || this.reopenings.has(String(p.sessionKey)))) await this.reopen(String(p.sessionKey)).catch(() => undefined)
    // Bind every agent mutation, including ordinary clicks, across actionability waits and async probes.
    // Taking and returning control invalidates the old operation just like a navigation does.
    if (AgentBrowser.STEPS.has(op)) {
      const s = this.live(String(p.sessionKey))
      p = { ...p, expectedDocumentId: p.expectedDocumentId ?? this.where(s.win.webContents).documentId }
      s.popupRefused = undefined
      // A window that closes after something was done in it did not close itself as it loaded (closedByPage).
      s.reopenedAt = undefined
    }
    // Another window came in front since the agent last read (a pop-up opened, or closed): its hands wait until it
    // has read what is there now. While she holds the window the step says that instead (live()).
    const facing = AgentBrowser.PAGE_OPS.has(op) || op === 'back' ? this.sessions.get(String(p.sessionKey)) : undefined
    if (facing?.unread && facing.control === 'agent') throw new Error(tx(facing.unread === 'opened' ? 'agentBrowser.popupOpened' : 'agentBrowser.popupClosed'))
    // The agent does nothing in a human-verification page: it is not read, pointed at, typed in or scrolled.
    if (AgentBrowser.PAGE_OPS.has(op) && this.sessions.get(String(p.sessionKey))?.verificationPage) throw new Error(tx('agentBrowser.verificationPage'))
    switch (op) {
      case 'challenge_begin':
        return this.beginChallenge(String(p.sessionKey), p)
      case 'challenge_end':
        return this.endChallenge(String(p.sessionKey), p)
      case 'verification_probe':
        return this.verificationProbe(String(p.sessionKey), p)
      case 'challenge_state':
        return this.challengeState(String(p.sessionKey))
      case 'open': {
        const url = String(p.url ?? '')
        if (!/^https?:\/\//i.test(url)) throw new Error('Solo páginas http(s)')
        const scope = this.collaborationLeases.get(String(p.sessionKey))
        if (scope && !collaborationOriginAllowed(scope, url)) throw new Error(tx('agentBrowser.collaborationOrigin'))
        const existing = this.sessions.get(String(p.sessionKey))
        if (existing?.control === 'person') this.live(String(p.sessionKey))
        const partition = partitionFor(p.agentId, p.legacy)
        // An incognito chat: what its pages leave in this profile is noted from the first one, to be cleared when it ends.
        if (p.incognito === true) {
          await this.traceIncognito(String(p.sessionKey), partition)
        }
        const s = this.session(String(p.sessionKey), partition)
        // The agent leaves for another address: a pop-up goes with the page that opened it, and what follows is read anew.
        this.closePopup(String(p.sessionKey), s)
        s.unread = undefined
        s.popupNews = undefined
        // An address the agent asks for itself: what a page did to the window before is not held against this one.
        s.selfClosed = undefined
        s.reopenedAt = undefined
        const wc = s.win.webContents
        if (!ALLOW_LOCAL && !(await proxied.get(partition))) throw new Error('El navegador de los agentes no pudo protegerse; no abro páginas así')
        const started = Date.now()
        const failed = await this.load(wc, url)
        if (failed) throw new Error(this.loadError(failed))
        await this.settle(wc, 6000)
        // A plain-http page the proxy refused shows as its short answer, not as a failure.
        const why = refusedLately(new URL(wc.getURL() || url).hostname, started)
        if (why && hostOf(wc.getURL()) === hostOf(url)) throw new Error(this.loadError({ code: why === 'inside' ? 'ERR_BLOCKED_BY_CLIENT' : 'ERR_NAME_NOT_RESOLVED', url }))
        return { ...this.where(wc), ...(wc.isLoading() ? { loading: true } : {}) }
      }
      case 'reload': {
        // The same address asked again: the one retry a rejected verification leaves her starts on a fresh page (the
        // server's browser_verification). A navigation like `open`: nothing is pressed and nothing is typed.
        const s = this.live(String(p.sessionKey))
        const wc = s.win.webContents
        this.assertDocument(wc, p.expectedDocumentId)
        const url = wc.getURL()
        if (!/^https?:\/\//i.test(url)) throw new Error('Solo páginas http(s)')
        const failed = await this.load(wc, url)
        if (failed) throw new Error(this.loadError(failed))
        await this.settle(wc, 6000)
        return { ...this.where(wc), ...(wc.isLoading() ? { loading: true } : {}) }
      }
      case 'location':
        return this.where(this.wc(p.sessionKey))
      case 'focused': {
        const wc = this.wc(p.sessionKey)
        // hasFocus() is false in Faro's hidden window, even when Chromium will deliver keys to activeElement.
        // Chromium supplies the focused frame and its real URL; include its parents' labels for iframe widgets.
        let frame: WebFrameMain | null = wc.focusedFrame ?? wc.mainFrame
        const labels: string[] = []
        const frameUrl = frame.url
        const frameUrls = this.frameUrls(frame)
        const control = await this.exec<any>(frame, pageScript(connectionProbe, {})).catch(() => null)
        while (frame) {
          const label = await this.exec<string>(frame, `(() => { let el = document.activeElement; while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement; if (!el || ['BODY','HTML'].includes(el.tagName)) return ''; return el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent?.slice(0, 100) || ''; })()`).catch(() => '')
          if (label) labels.push(label)
          frame = frame.parent
        }
        return { ...control, frameUrl, frameUrls, label: labels.join(' · ') || control?.label || '', ...this.where(wc) }
      }
      case 'text': {
        // What the page shows (main page and its frames), for checks the server makes (the total before paying,
        // a password field before handing the window over). Never sent to the model; filled values are not text.
        const wc = this.wc(p.sessionKey)
        const parts: string[] = []
        let password = false
        for (const f of this.frames(wc).slice(0, 12)) {
          try {
            const r = await this.exec<{ text: string; password: boolean }>(f, `(() => ({ text: (document.body?.innerText || '').slice(0, 40000), password: [...document.querySelectorAll('input')].some((el) => { const t = (el.getAttribute('type') || el.type || '').toLowerCase(); const ac = (el.getAttribute('autocomplete') || '').toLowerCase(); if (t !== 'password' && !((!t || t === 'text') && /(^|\\s)(current-password|new-password)(\\s|$)/.test(ac))) return false; const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1 }) }))()`)
            parts.push(String(r?.text ?? ''))
            password ||= !!r?.password
          } catch {}
        }
        // A page its own response called a challenge is not scripted (untouchable), and any site can send that header:
        // it must not be a way to hide a password field from the check that stops a lookalike sign-in page being handed
        // over. It is read from Chromium's DOM instead, which runs nothing in the page.
        if (this.untouchable(wc.mainFrame)) password = await this.passwordShownAside(wc)
        return { url: wc.getURL(), text: parts.join('\n').slice(0, 200_000), password }
      }
      case 'snapshot': {
        const s = this.live(String(p.sessionKey))
        const wc = s.win.webContents
        // A reading right after an action or an open: let what the page started finish first.
        await this.settle(wc, 1500)
        // A human-verification page is not read: what is known of it from the outside is the whole reading.
        const unread = async () => {
          const out: any = this.outside(s)
          if (p.screenshot) await this.picture(s).then((shot) => (out.screenshot = shot), (e) => (out.screenshotError = String(e?.message ?? e)))
          return out
        }
        if (s.verificationPage) return unread()
        const pending = s.unconfirmedKeyRoute
        if (pending) {
          s.unconfirmedKeyRoute = undefined
          const current = this.where(wc)
          if (pending.documentId === current.documentId && pending.url === current.url)
            return { ...current, title: tx('agentBrowser.routeAwaitingView'), loading: true }
        }
        // A pop-up opened or closed while the page was being read: what was read is not what is in front any more.
        const moved = () => s.win.webContents !== wc
        let documentId = this.where(wc).documentId
        const documentChanged = () => moved() || documentId !== this.where(wc).documentId
        let read: { main: OutlineResult; lines: OutlineLine[] }
        try {
          read = await this.readOutline(s, !!p.fullText)
        } catch (e) {
          if (moved()) throw new Error(tx('agentBrowser.documentChanged'))
          // It became one while this reading started (the page moved to its site's challenge).
          if (s.verificationPage) return unread()
          throw e
        }
        // An app's empty shell (its scripts and data still on the way): wait for it to draw, a few seconds at most,
        // and not at all once nothing is moving (a page that is simply empty).
        for (let i = 0; i < 8 && looksEmpty(read.lines, read.main.text); i++) {
          if (i >= 2) {
            const q = (await wc.mainFrame.executeJavaScript(pageScript(quietProbe, null)).catch(() => null)) as { still: number } | null
            if (!wc.isLoading() && !netBusy(wc.id) && q && q.still > 1500) break
          }
          await sleep(500)
          await this.settle(wc, 1000)
          if (moved()) throw new Error(tx('agentBrowser.documentChanged'))
          if (s.verificationPage) return unread()
          documentId = this.where(wc).documentId
          read = await this.readOutline(s, !!p.fullText)
        }
        if (documentChanged()) throw new Error(tx('agentBrowser.documentChanged'))
        const { main, lines } = read
        const fit = fitOutline(lines, OUTLINE_BUDGET)
        const out: any = { url: main.url, documentId, title: main.title, text: main.text, elements: fit.shown.map((l) => '  '.repeat(l.depth) + l.line).join('\n'), ...this.popupSaid(s) }
        if (main.textWindow) out.textWindow = true
        if (fit.up || fit.down) out.omitted = { up: fit.up, down: fit.down }
        if (main.scroll.height > main.scroll.view * 1.2) out.scroll = main.scroll
        if (looksEmpty(lines, main.text)) out.loading = true
        // What the page said in a dialog since the last reading, and a page opened again after it was closed.
        const dialogs: [string, string][] = []
        for (const f of this.frames(wc).slice(0, 12)) if (!this.untouchable(f)) dialogs.push(...(((await f.executeJavaScript(DIALOGS_SAID).catch(() => [])) as [string, string][]) ?? []))
        if (dialogs.length) out.dialogs = dialogs.slice(0, 10).map(([kind, text]) => ({ kind, text }))
        if (s.reopened) {
          out.reopened = s.reopened.url
          if (s.reopened.byPage) out.closedByPage = true
          s.reopened = undefined
        }
        // After an action, only what changed on the same page (Codex's AX diff); full: true for everything. A reading
        // that did not fit whole is compared too while the page stays scrolled where it was: the lines shown are then
        // the same part of it, and neither they nor an identical text are sent again (agent-page.ts readingChanges).
        const prev = s.outline
        const now = { doc: String(main.doc), shown: fit.shown, all: lines, partial: !!(fit.up || fit.down), scrollY: main.scroll.y, text: main.text }
        const d = p.full ? undefined : readingChanges(prev, now)
        if (d?.unchanged) out.unchanged = true
        // A password manager is always read whole: the lines that changed come without the captions that say which
        // of them is a secret (the server hides by them: server/src/tools/browser.ts).
        else if (d?.few && !vaultHost(main.url)) out.diff = [...d.added.map((l) => `+ ${l}`), ...d.changed.map((l) => `~ ${l}`), ...d.removed.map((l) => `- ${l}`), ...d.text.added.map((l) => `+ texto: «${l}»`), ...(d.text.removed ? [`- ${d.text.removed} línea(s) de texto ya no están`] : [])].join('\n')
        if (p.screenshot) await this.picture(s).then((shot) => (out.screenshot = shot), (e) => (out.screenshotError = String(e?.message ?? e)))
        if (s.verificationPage) return this.outside(s)
        if (documentChanged()) throw new Error(tx('agentBrowser.documentChanged'))
        s.outline = { doc: now.doc, lines: new Map(fit.shown.map((l) => [l.ref, l.line])), partial: now.partial, scrollY: now.scrollY, text: now.text }
        return out
      }
      case 'describe': {
        const s = this.live(String(p.sessionKey))
        const wc = s.win.webContents
        const documentId = this.where(wc).documentId
        const t = this.target(wc, p.ref)
        const d = await this.exec<any>(
          t.frame,
          pageScript(
            (L, a: { ref: string }) => {
              const el = L.findRef(a.ref) as HTMLInputElement | null
              if (!el) return null
              const tag = el.tagName.toLowerCase()
              const type = (el.getAttribute('type') || '').toLowerCase()
              const field = tag === 'input' || tag === 'textarea' || tag === 'select'
              const form = el.form || el.closest('form')
              const buttonValue = tag === 'input' && ['submit', 'button'].includes(type) ? el.value : ''
              // A rich text field she typed in by hand (live view) and has not given is named by its own label, never by what she wrote.
              const mine = (el as HTMLElement).isContentEditable && !!el.closest(L.HERS)
              const label = L.norm(el.getAttribute('aria-label') || (field || mine ? el.getAttribute('placeholder') || el.getAttribute('name') || '' : (el as HTMLElement).innerText || buttonValue || el.getAttribute('title') || '')).slice(0, 90)
              const control = (el as unknown as HTMLLabelElement).control as HTMLInputElement | null
              return {
                ...L.connectionControl(el),
                tag,
                type,
                role: el.getAttribute('role') || tag,
                label,
                submit: type === 'submit' || (tag === 'button' && (!type || type === 'submit') && !!form),
                formAction: form ? form.action : undefined,
                sensitive: L.isSecret(el) || L.isPasswordField(el),
                passwordField: L.isPasswordField(el),
                autocomplete: (el.getAttribute('autocomplete') || '').trim().toLowerCase(),
                // The field a one-time code goes into: among the secret ones, and an ordinary one-line input the page
                // calls a code's (the server lets a code sent to her into these and no other: tools/browser.ts).
                code: L.isCode(el) || L.codeNamed(el),
                file: type === 'file' || !!(control && control.type === 'file') || !!el.querySelector?.('input[type=file]'),
                // A click on it chooses something: a box, a radio or an option, itself, behind its label or inside it
                // (what the server tells from a button between two identical sends: step-guards.ts editsForm).
                choice: [el, control, el.querySelector?.('input[type=checkbox],input[type=radio]')].some((x) => !!x && ((x.tagName === 'INPUT' && ['checkbox', 'radio', 'range'].includes((x.getAttribute('type') || '').toLowerCase())) || x.tagName === 'OPTION' || x.hasAttribute('aria-checked') || x.hasAttribute('aria-pressed'))),
                frameUrl: location.href,
              }
            },
            { ref: t.ref },
          ),
        )
        if (!d) throw this.gone(s, t.ref)
        // frameOrigin: the frame's site as Chromium knows it (an about:srcdoc frame has its parent's), for the server's
        // own check before a login is filled.
        this.assertDocument(wc, documentId)
        return { ...d, documentId, ref: t.ref, url: wc.getURL(), frameUrl: t.frame.url, frameOrigin: t.frame.origin, frameUrls: this.frameUrls(t.frame) }
      }
      case 'click': {
        const s = this.live(String(p.sessionKey))
        const wc = s.win.webContents
        const t = this.target(wc, p.ref)
        const button: 'left' | 'right' | 'middle' = p.button === 'right' ? 'right' : p.button === 'middle' ? 'middle' : 'left'
        const count = Math.min(3, Math.max(1, Number(p.count) || 1))
        const modifiers = (Array.isArray(p.modifiers) ? p.modifiers : []).filter((m: unknown): m is 'shift' | 'control' | 'alt' | 'meta' => ['shift', 'control', 'alt', 'meta'].includes(String(m)))
        // Like Playwright's actionability wait: a button the page enables in a moment (a form validating) is waited for.
        type ClickProbeResult = { x: number; y: number; hit: boolean; cover: string; coverKind?: 'verification' | 'loading' | 'overlay'; disabled: boolean; marked?: 'disabled' | 'readonly'; label?: string; value?: string }
        const probe = () => this.exec<ClickProbeResult | null>(t.frame, pageScript(clickProbe, { ref: t.ref }))
        const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))
        const safeLabel = (label?: string) => (label && !vaultHost(wc.getURL()) ? ` (${label.slice(0, 60)})` : '')
        const disabled = (label?: string) => {
          const ref = `${t.ref}${safeLabel(label)}`
          return new Error(`${ref} está desactivado: la página aún no deja pulsarlo (quizá falta rellenar o elegir algo antes). Léela otra vez con browser_snapshot.`)
        }
        let at = await probe()
        for (let i = 0; at?.disabled && i < 8; i++) {
          await pause(250)
          at = await probe()
        }
        if (!at) throw this.gone(s, t.ref)
        if (at.disabled) throw disabled(at.label)
        await this.pointCursor(s, t.frame, at.x, at.y, true)
        await this.requireConnectionControl(s, t.frame, { ref: t.ref })
        if (s.collaboration && (button !== 'left' || count !== 1 || modifiers.length)) throw new Error(tx('agentBrowser.collaborationClick'))
        // Measured again, right before pressing: showing the pointer and the checks above take a moment, and a page
        // that draws something meanwhile (a banner, a late image) has moved the element from where it was first seen.
        at = await probe()
        if (!at) throw this.gone(s, t.ref)
        if (at.disabled) throw disabled(at.label)
        // Transient loading spinner/overlay (NEVER verification/CAPTCHA): give it a brief moment to clear on its own.
        for (let i = 0; at && !at.hit && at.cover && at.coverKind === 'loading' && i < 6; i++) {
          await pause(250)
          at = await probe()
        }
        if (!at) throw this.gone(s, t.ref)
        if (at.disabled) throw disabled(at.label)
        const framed = t.frame !== wc.mainFrame
        // In a frame, the same point as the page's own view sees it: that is where a real click goes.
        const top = !at.hit ? undefined : framed ? await this.topPoint(t.frame, at.x, at.y) : { x: at.x, y: at.y, cover: '' }
        const cover = at.hit ? (top?.cover ?? '') : at.cover
        const coverKind = at.hit ? 'overlay' : (at.coverKind ?? 'overlay')
        const watch = randomUUID()
        if (top && !cover && framed) await this.exec(t.frame, pageScript(clickWatch, { id: watch }))
        assertExpectedDomain(wc.getURL(), p.expectedDomain)
        this.assertDocument(wc, p.expectedDocumentId)
        // Something else is over it (a dialog, a cookie banner, a spinner, or a challenge): it is not clicked through.
        // What covers it is named in the page's own words: not on a password manager, where they may be a secret.
        if (cover) {
          const shown = vaultHost(wc.getURL()) ? tx('agentBrowser.somethingOver') : cover.slice(0, 80)
          const key = coverKind === 'verification' ? 'agentBrowser.clickCoveredVerification' : coverKind === 'loading' ? 'agentBrowser.clickCoveredLoading' : 'agentBrowser.clickCovered'
          throw new Error(tx(key, { ref: t.ref, cover: shown }))
        }
        let trusted = false
        if (top) {
          // A real click (trusted input), so pages that ignore script clicks still react.
          await this.press(wc, top, { button, count, modifiers, routed: this.apart(t.frame) })
          trusted = !framed || (await this.pressSeen(t.frame, watch))
        }
        if (!trusted) {
          // The last resort, said in the result: no pointer reaches it (it has no place on screen, its frame's place
          // cannot be told, or the press sent to its frame never arrived), so the element's own click is called.
          const how = count > 1 ? 'dblclick' : button === 'right' ? 'contextmenu' : 'click'
          assertExpectedDomain(wc.getURL(), p.expectedDomain)
          this.assertDocument(wc, p.expectedDocumentId)
          const ok = await this.exec<boolean>(t.frame, pageScript(jsClick, { ref: t.ref, how }))
          if (!ok) throw this.gone(s, t.ref)
        }
        await this.settleFront(s)
        // Pressed though the page marks it disabled (aria-disabled): the agent is told, the page may not have acted.
        return { ...this.here(s), trusted, ...(at.marked === 'disabled' ? { marked: 'disabled' } : {}) }
      }
      case 'describeAt':
      case 'clickAt': {
        // A point of the last screenshot (its pixels), for what the reading gives no ref: what is there, or a real
        // click on it (docs/auditoria-ui/05 A4, the way out when the tree has no handle). Only while that screenshot
        // is still a picture of the page: the same document and address, scrolled as it was.
        const s = this.live(String(p.sessionKey))
        const wc = s.win.webContents
        // No picture is taken of a password manager's page: there are no pixels of it to point at.
        if (vaultHost(wc.getURL())) throw new Error(tx('agentBrowser.vaultPoint'))
        if (!s.shot) throw new Error('x e y son píxeles de una captura: primero mira la página con browser_screenshot.')
        const shot = s.shot
        const at = async () => {
          const view = await this.assertPictured(s, wc)
          const x = (Number(p.x) * view.w) / shot.w
          const y = (Number(p.y) * view.h) / shot.h
          if (!(x >= 0 && y >= 0 && x < view.w && y < view.h)) throw new Error(`Ese punto queda fuera de la captura (${shot.w} × ${shot.h} píxeles).`)
          const d = await this.exec<any>(wc.mainFrame, pageScript(pointProbe, { x, y, since: shot.of!.view.n }))
          // A list or a panel under the point scrolled by itself since the picture, though the page did not.
          if (d?.moved) throw new Error(tx('agentBrowser.shotScrolled'))
          return { x, y, d }
        }
        const { x, y, d } = await at()
        if (op === 'describeAt') {
          if (!d) throw new Error('No hay nada en ese punto de la página; vuelve a mirarla con browser_screenshot.')
          // A pixel hitting an iframe can reach any nested document; use Chromium's URLs, not only its src attribute.
          const frameUrls = d.frameUrl !== wc.getURL() || d.tag === 'iframe' ? this.frames(wc).map((f) => f.url) : [wc.mainFrame.url]
          return { ...d, ref: '', url: wc.getURL(), frameUrls }
        }
        const button: 'left' | 'right' = p.button === 'right' ? 'right' : 'left'
        const count = Math.min(3, Math.max(1, Number(p.count) || 1))
        await this.pointCursor(s, wc.mainFrame, x, y, true)
        await this.requireConnectionControl(s, wc.mainFrame, { x, y })
        if (s.collaboration && (button !== 'left' || count !== 1)) throw new Error(tx('agentBrowser.collaborationClick'))
        // Looked at again right before pressing (showing the pointer takes a moment): still that picture's page, and
        // what is under the point now is what the agent is told it pressed.
        const pressed = await at()
        assertExpectedDomain(wc.getURL(), p.expectedDomain)
        this.assertDocument(wc, p.expectedDocumentId)
        await this.press(wc, pressed, { button, count, routed: !!pressed.d?.framed && this.frames(wc).some((f) => this.apart(f)) })
        await this.settleFront(s)
        return { ...this.here(s), under: String(pressed.d?.under ?? '') }
      }
      case 'wait': {
        // browser_wait: until a text shows (or goes), polling the page and its frames, at most 30 s; with no text, the
        // page settling (a batch may hold nothing but a `wait`).
        const s = this.live(String(p.sessionKey))
        const wc = s.win.webContents
        const text = String(p.text ?? '').trim().slice(0, 200)
        const gone = !!p.gone
        const cap = Math.min(30, Math.max(1, Number(p.seconds) || 10)) * 1000
        const start = Date.now()
        if (!text) {
          await this.settle(wc, cap)
          return { ...this.here(s), met: true, waited: Date.now() - start }
        }
        let met = false
        let measured = this.where(wc)
        // A text that is only inside what the Cofre wrote never «shows»: the wait must not say what a secret is made of.
        const kept = this.cofre(String(p.sessionKey))
        const shows = async (f: WebFrameMain) => (kept.length ? saysText(withoutValues(await this.exec<string>(f, `document.body?.innerText || ''`), kept, ' '), text) : this.exec<boolean>(f, pageScript(textShown, { text })))
        while (!wc.isDestroyed()) {
          measured = this.where(wc)
          let shown = false
          for (const f of this.frames(wc).slice(0, 12)) {
            if (await shows(f).catch(() => false)) {
              shown = true
              break
            }
          }
          if (shown !== gone) {
            met = true
            break
          }
          if (Date.now() - start >= cap) break
          await sleep(250)
          s.lastUsed = Date.now()
        }
        if (met) await this.settle(wc, 1500)
        return { ...this.afterObservation(s, measured), met, waited: Date.now() - start }
      }
      case 'find': {
        // browser_find: the text anywhere on the page and its frames, with refs for what can be acted on.
        const s = this.live(String(p.sessionKey))
        const wc = s.win.webContents
        const text = String(p.text ?? '').trim().slice(0, 200)
        if (!text) throw new Error('Di qué texto buscar.')
        const frames = this.frames(wc).slice(0, 12)
        // The frames keep the numbers of the last reading (f2: is the same frame); a frame not read yet gets one now.
        if (!s.frameIds) s.frameIds = new Map(frames.map((f, i) => [i, { processId: f.processId, frameToken: f.frameToken }]))
        let lines: string[] = []
        let total = 0
        // Where a search could say what a secret is made of (a password manager, a page the Cofre wrote into), the
        // page is not moved to what it found, and a line that only has the text inside the Cofre's value is not a find.
        const kept = this.cofre(String(p.sessionKey))
        const guarded = kept.length > 0 || vaultHost(wc.getURL())
        for (const [i, f] of frames.entries()) {
          let num = f === wc.mainFrame ? 0 : -1
          if (num === 0) s.frameIds.set(0, { processId: f.processId, frameToken: f.frameToken })
          else for (const [k, v] of s.frameIds) if (k && v.processId === f.processId && v.frameToken === f.frameToken) num = k
          if (num < 0) {
            // Never another frame's number: the next free one.
            num = s.frameIds.has(i) || !i ? Math.max(0, ...s.frameIds.keys()) + 1 : i
            if (num > 99) continue
            s.frameIds.set(num, { processId: f.processId, frameToken: f.frameToken })
          }
          const prefix = num === 0 ? '' : `f${num}:`
          const r = await this.exec<{ lines: string[]; n: number; total: number }>(f, pageScript(findText, { text, prefix, base: s.refN, max: Math.max(0, 15 - lines.length), scroll: !lines.length && !guarded, block: FIND_BLOCK })).catch(() => undefined)
          if (!r) continue
          s.refN = Math.max(s.refN, Number(r.n) || 0)
          total += r.total
          for (const l of r.lines) lines.push(num === 0 ? l : `(marco ${hostOf(f.url)}) ${l}`)
        }
        await sleep(150)
        if (kept.length) {
          const found = lines.length
          // Without the ref and role Faro writes before what it quotes: only the page's words are looked at.
          lines = lines.filter((l) => saysText(withoutValues(l.replace(/^(?:\(marco [^)]*\) )?\[[^\]]+\] \S+ /, ''), kept, ' '), text))
          total -= found - lines.length
        }
        return { ...this.here(s), lines, total }
      }
      case 'hover': {
        const s = this.live(String(p.sessionKey))
        const wc = s.win.webContents
        const t = this.target(wc, p.ref)
        if (t.frame !== wc.mainFrame) throw new Error('Solo puedo pasar el ratón por elementos de la página principal')
        const at = await this.exec<any>(t.frame, pageScript(clickProbe, { ref: t.ref }))
        if (!at) throw this.gone(s, t.ref)
        this.assertDocument(wc, p.expectedDocumentId)
        await this.pointCursor(s, t.frame, Number(at.x), Number(at.y), false)
        const z = wc.getZoomFactor()
        this.assertDocument(wc, p.expectedDocumentId)
        wc.sendInputEvent({ type: 'mouseMove', x: Math.round(at.x * z), y: Math.round(at.y * z) })
        await sleep(300)
        return this.here(s)
      }
      case 'type': {
        const startedAt = ++this.typeSeq
        const s = this.live(String(p.sessionKey))
        const wc = s.win.webContents
        const t = this.target(wc, p.ref)
        const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))
        const probeType = () => this.exec<{ x: number; y: number; hit: boolean; cover: string; coverKind?: 'verification' | 'loading' | 'overlay'; disabled?: boolean; marked?: 'disabled' | 'readonly'; label?: string; value?: string } | null>(t.frame, pageScript(clickProbe, { ref: t.ref }))
        const safeLabel = (label?: string) => (label && !vaultHost(wc.getURL()) ? ` (${label.slice(0, 60)})` : '')
        let pointer = await probeType()
        for (let i = 0; pointer?.disabled && i < 6; i++) {
          await pause(250)
          pointer = await probeType()
        }
        if (pointer?.disabled) throw new Error(tx('agentBrowser.typeDisabled', { ref: t.ref, what: safeLabel(pointer.label) }))
        for (let i = 0; pointer && pointer.hit === false && pointer.cover && pointer.coverKind === 'loading' && i < 6; i++) {
          await pause(250)
          pointer = await probeType()
        }
        if (pointer && pointer.hit === false && pointer.cover) {
          const shown = vaultHost(wc.getURL()) ? tx('agentBrowser.somethingOver') : pointer.cover.slice(0, 80)
          const key = pointer.coverKind === 'verification' ? 'agentBrowser.typeCoveredVerification' : pointer.coverKind === 'loading' ? 'agentBrowser.typeCoveredLoading' : 'agentBrowser.typeCovered'
          throw new Error(tx(key, { ref: t.ref, cover: shown }))
        }
        if (pointer) await this.pointCursor(s, t.frame, Number(pointer.x), Number(pointer.y), false)
        const text = String(p.text ?? '')
        const append = !!p.append
        const before = pointer?.value
        const checkSample = text.slice(0, 200)
        assertExpectedDomain(wc.getURL(), p.expectedDomain)
        this.assertDocument(wc, p.expectedDocumentId)
        const prep = await this.exec<string>(t.frame, pageScript(typePrep, { ref: t.ref, append, main: t.frame === wc.mainFrame }))
        if (prep === 'missing') throw this.gone(s, t.ref)
        if (prep === 'secret') throw new Error('Ese campo es secreto: usa el cofre, o pide a tu persona que tome el control con browser_handoff')
        if (prep === 'disabled') throw new Error(tx('agentBrowser.typeDisabled', { ref: t.ref, what: safeLabel(pointer?.label) }))
        // Typed though the page marks the field read-only or disabled (readonly, aria-readonly, aria-disabled): the
        // answer says so, as the page may ignore what was typed or put its own value back.
        const marked = pointer?.marked ? { marked: pointer.marked } : {}
        // Not what was typed: what the field holds instead goes with the answer (never a password manager's page).
        const unconfirmed = (holds?: string) => ({ ...this.here(s), ...marked, unconfirmed: true, ...(holds !== undefined && !vaultHost(wc.getURL()) ? { holds } : {}) })
        const readCheck = async () => {
          const raw = await this.exec<boolean | { ok: boolean; empty?: boolean; unchanged?: boolean; holds?: string } | null>(t.frame, pageScript(typedCheck, { ref: t.ref, text: checkSample, before, append }))
          if (raw === true) return { ok: true, empty: false, unchanged: false, detailed: false }
          if (raw && typeof raw === 'object') return { ok: !!raw.ok, empty: !!raw.empty, unchanged: !!raw.unchanged, detailed: true, holds: typeof raw.holds === 'string' ? raw.holds : undefined }
          return { ok: false, empty: false, unchanged: false, detailed: false }
        }
        const applyControlled = async () => {
          if (this.typeStopped(String(p.sessionKey), startedAt)) throw new Error(tx('agentBrowser.typingStopped', { i: 0, n: Array.from(text).length }))
          this.assertDocument(wc, p.expectedDocumentId)
          const result = await this.exec<string>(t.frame, pageScript(setValue, { ref: t.ref, text, append }))
          if (result === 'missing') throw this.gone(s, t.ref)
        }
        let typed = false
        let keysSent = false
        let holds: string | undefined
        if (prep === 'focused' && text) {
          this.assertDocument(wc, p.expectedDocumentId)
          // A key at a time, at a typing pace (text that appears at once reads as pasted).
          const lines = await this.exec<boolean>(t.frame, pageScript(multiline, { ref: t.ref })).catch(() => false)
          keysSent = true
          await this.typeKeys(String(p.sessionKey), s, wc, text, p.expectedDocumentId, !!lines, startedAt)
          let check = await readCheck()
          typed = check.ok
          holds = check.holds
          // Safe single controlled retry ONLY when keystrokes left the field completely empty or untouched
          // (React/Vue controlled inputs or contenteditable that ignore raw events). Never duplicates partial input.
          if (!typed && check.detailed && (check.empty || check.unchanged)) {
            await applyControlled()
            await pause(50)
            check = await readCheck()
            typed = check.ok
            if (!typed) {
              if (check.empty || check.unchanged) throw new Error(tx('agentBrowser.typeRejected', { ref: t.ref }))
              return unconfirmed(check.holds)
            }
          }
        }
        // Keys went in and the field changed to something unexpected: written again it could go twice.
        if (!typed && keysSent) return unconfirmed(holds)
        if (!typed) {
          await applyControlled()
          if (text) {
            await pause(50)
            let check = await readCheck()
            if (!check.ok && check.detailed && (check.empty || check.unchanged)) {
              await applyControlled()
              await pause(50)
              check = await readCheck()
            }
            if (!check.ok && check.detailed) {
              if (check.empty || check.unchanged) throw new Error(tx('agentBrowser.typeRejected', { ref: t.ref }))
              return unconfirmed(check.holds)
            }
          }
        }
        if (p.submit) {
          // Stopped after the last character: nothing is sent.
          if (this.typeStopped(String(p.sessionKey), startedAt)) throw new Error(tx('agentBrowser.typingStopped', { i: Array.from(text).length, n: Array.from(text).length }))
          this.assertDocument(wc, p.expectedDocumentId)
          assertExpectedDomain(wc.getURL(), p.expectedDomain)
          wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
          wc.sendInputEvent({ type: 'char', keyCode: '\r' })
          wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
          await this.settle(wc)
        }
        return { ...this.here(s), ...marked }
      }
      case 'select': {
        const s = this.live(String(p.sessionKey))
        const wc = s.win.webContents
        const t = this.target(wc, p.ref)
        const pointer = await this.exec<any>(t.frame, pageScript(clickProbe, { ref: t.ref }))
        if (pointer) await this.pointCursor(s, t.frame, Number(pointer.x), Number(pointer.y), false)
        assertExpectedDomain(wc.getURL(), p.expectedDomain)
        this.assertDocument(wc, p.expectedDocumentId)
        const r = await this.exec<any>(
          t.frame,
          pageScript(
            (L, a: { ref: string; option: string }) => {
              const el = L.findRef(a.ref) as HTMLSelectElement | null
              if (!el) return { e: 'missing' }
              if (el.tagName !== 'SELECT') return { e: 'notselect' }
              const want = a.option.trim().toLowerCase()
              const opts = [...el.options]
              const opt = opts.find((o) => o.text.trim().toLowerCase() === want || o.value.toLowerCase() === want) || opts.find((o) => o.text.trim().toLowerCase().includes(want))
              if (!opt) return { e: 'none', options: opts.slice(0, 30).map((o) => o.text.trim()) }
              el.focus()
              el.value = opt.value
              el.dispatchEvent(new Event('input', { bubbles: true }))
              el.dispatchEvent(new Event('change', { bubbles: true }))
              return { ok: opt.text.trim() }
            },
            { ref: t.ref, option: String(p.option ?? '') },
          ),
        )
        if (r?.e === 'missing') throw this.gone(s, t.ref)
        if (r?.e === 'notselect') throw new Error('No es una lista desplegable nativa: ábrela con un clic y elige la opción con otro clic')
        if (r?.e === 'none') throw new Error(vaultHost(wc.getURL()) ? tx('agentBrowser.noSuchOption') : `No hay esa opción. Opciones: ${(r.options ?? []).join(' | ')}`)
        await this.settle(wc, 2000)
        return { ...this.here(s), selected: r.ok }
      }
      case 'upload': {
        // Files go into the page's file input through DevTools (DOM.setFileInputFiles): no native picker opens.
        // Where the element has no input of its own (a «Subir» button that makes one when pressed), it is pressed
        // with the picker held back, and the files go to the input the page opened it for.
        const s = this.live(String(p.sessionKey))
        const wc = s.win.webContents
        const t = this.target(wc, p.ref)
        if (t.frame !== wc.mainFrame) throw new Error('Ese campo de archivo está dentro de un marco: pide a tu persona que tome el control para subirlo')
        const files = (Array.isArray(p.files) ? p.files : []).map(String)
        if (!files.length || files.length > 10) throw new Error('Entre 1 y 10 archivos')
        for (const f of files) {
          // Only the copies the server made in Faro's closed folder: nothing there can be swapped before Chromium reads it.
          if (!sealedCopy(f)) throw new Error(`No encuentro el archivo ${f}`)
          if (statSync(f).size > UPLOAD_MAX_BYTES) throw new Error(`${f} pesa más de ${UPLOAD_MAX_WORDS}`)
        }
        // The input itself (behind a «Subir» button or label, or inside a web component), found in the page.
        const pick = pageScript(
          (L, a: { ref: string; many: boolean }) => {
            const el = L.findRef(a.ref) as any
            if (!el) return 'missing'
            const isFile = (x: any) => x && x.tagName === 'INPUT' && x.type === 'file'
            const near = (x: any) => x?.querySelector?.('input[type=file]') || x?.shadowRoot?.querySelector?.('input[type=file]')
            const input = isFile(el) ? el : isFile(el.control) ? el.control : near(el) || near(el.closest('form,section,div'))
            if (!input) return 'none'
            if (!input.multiple && a.many) return 'single'
            return input
          },
          { ref: t.ref, many: files.length > 1 },
        )
        const dbg = wc.debugger
        const release = acquireBrowserDebugger(wc)
        try {
          const r = await dbg.sendCommand('Runtime.evaluate', { expression: pick, returnByValue: false })
          if (r?.result?.type === 'string') {
            if (r.result.value === 'missing') throw this.gone(s, t.ref)
            if (r.result.value === 'single') throw new Error('Ese campo acepta un solo archivo')
            if (!p.allowClick) throw new Error(tx('agentProfile.siteChanged'))
            assertExpectedDomain(wc.getURL(), p.expectedDomain)
            await this.throughChooser(wc, files, () => this.handle('click', { sessionKey: p.sessionKey, ref: p.ref, expectedDocumentId: p.expectedDocumentId, expectedDomain: p.expectedDomain }), { documentId: p.expectedDocumentId, domain: p.expectedDomain })
          } else {
            if (!r?.result?.objectId) throw new Error('El campo de archivo desapareció; vuelve a leer la página')
            this.assertDocument(wc, p.expectedDocumentId)
            assertExpectedDomain(wc.getURL(), p.expectedDomain)
            await dbg.sendCommand('DOM.setFileInputFiles', { objectId: r.result.objectId, files })
          }
        } finally {
          release()
        }
        await this.settle(wc, 2500)
        return { ...this.here(s), files: files.length }
      }
      case 'fill': {
        // Secrets: the page's site must be the expected one, and the target frame must belong to it (or, for
        // cards, to a known payment provider). The check and the write happen in one script in that frame.
        const s = this.live(String(p.sessionKey))
        const win = s.win
        const wc = win.webContents
        const expected = String(p.expectedDomain ?? '')
        // A login: the page and the frame that gets it are exactly the site she approved, never a subdomain of it.
        // A card: the site (its subdomains too) or a payment provider's frame (agent-profile.ts secretHosts).
        const rule = secretHosts(p.kind, expected)
        if (!(rule.exact ? secretHostAllowed(hostOf(wc.getURL()), rule) : within(hostOf(wc.getURL()), expected))) throw new Error('El sitio cambió; no relleno secretos aquí')
        // Over plain http the secret would cross the network in clear text (only the dev test shop is exempt).
        if (!ALLOW_LOCAL && !wc.getURL().startsWith('https://')) throw new Error('La página no usa https; no relleno secretos aquí')
        const t = this.target(wc, p.ref)
        // The frame's site as Chromium knows it, checked here: the check inside the frame below runs in the frame's
        // own JavaScript, which a hostile frame can rewrite.
        const frameOrigin = t.frame.origin || t.frame.url || ''
        if (!secretHostAllowed(hostOf(frameOrigin), rule)) throw new Error('Ese campo pertenece a otro sitio; no relleno secretos ahí')
        if (!ALLOW_LOCAL && !frameOrigin.startsWith('https://')) throw new Error('Ese campo no usa https; no relleno secretos ahí')
        this.assertDocument(wc, p.expectedDocumentId)
        const pointer = await this.exec<any>(t.frame, pageScript(clickProbe, { ref: t.ref }))
        if (pointer) await this.pointCursor(s, t.frame, Number(pointer.x), Number(pointer.y), false)
        // Showing the pointer can wait seconds for a live picture: she may have taken the window meanwhile, or the
        // page may have left. The secret goes only into the document that was checked, still in the agent's hands.
        this.assertDocument(wc, p.expectedDocumentId)
        // Before the write: a picture being taken right now must not go out with her card in it.
        const card = p.kind === 'card' && !s.cardOnPage
        if (card) s.cardOnPage = true
        const result = await this.exec<string>(
          t.frame,
          `(() => { const host = location.hostname.replace(/^www\\./, '').toLowerCase(); const ok = ${rule.exact} ? ${JSON.stringify(rule.allowed)}.includes(host) : ${JSON.stringify(rule.allowed)}.some((d) => host === d || host.endsWith('.' + d));
            if (!ok || (${!ALLOW_LOCAL} && location.protocol !== 'https:')) return 'origin';
            return ${pageScript(writeSecret, { ref: t.ref, value: String(p.value ?? '') })} })()`,
        )
        // The write can put another window in front before it returns (a field whose `oninput` opens a pop-up, or
        // closes one): what is known of the secret belongs to the window that got it, found again here, and not to
        // whichever page is in front by now.
        const page = this.pageOf(s, win)
        if (result !== 'ok' && card && page) page.cardOnPage = false
        if (result === 'origin') throw new Error('Ese campo pertenece a otro sitio; no relleno secretos ahí')
        if (result === 'missing') throw new Error(`No encuentro ${t.ref}; vuelve a leer la página`)
        if (result === 'boxes') throw new Error('Ese código no cabe en las casillas que quedan: escríbelo entero en la primera')
        if (page) {
          page.secretOnPage = true
          page.secretMoved = false
          // A user name or a card holder's name is no secret (the server says which is); the rest is kept, in memory, to be looked for.
          if (p.secret !== false && p.value) {
            const value = String(p.value)
            page.cofre.push(value)
            let site = ''
            try {
              site = siteOf(new URL(page.address ?? win.webContents.getURL()).hostname)
            } catch {}
            const before = page.cofreRecent?.site === site ? page.cofreRecent.values.filter((v) => v !== value) : []
            page.cofreRecent = { values: [...before, value].slice(-8), site, at: Date.now() }
          }
        }
        return { ok: true }
      }
      case 'key': {
        const s = this.live(String(p.sessionKey))
        const wc = s.win.webContents
        const { key, modifiers } = parseKeyCombo(String(p.key ?? ''))
        const times = Math.min(30, Math.max(1, Number(p.repeat) || 1))
        if (s.collaboration && (times !== 1 || modifiers.length || !['Enter', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(key))) throw new Error(tx('agentBrowser.collaborationKey'))
        const focusedFrame = wc.focusedFrame ?? wc.mainFrame
        const focused = await this.exec<{ sensitive?: boolean } | null>(focusedFrame, pageScript(connectionProbe, {})).catch(() => null)
        if (focused?.sensitive) {
          const k = key.toLowerCase()
          const noMods = modifiers.length === 0
          const onlyShift = modifiers.length === 1 && modifiers[0] === 'shift'
          const allowed = (k === 'enter' && noMods) || (k === 'tab' && (noMods || onlyShift)) || (k === 'escape' && noMods) || (noMods && ['backspace', 'delete', 'arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'home', 'end'].includes(k))
          if (!allowed) throw new Error(tx('agentBrowser.secretFieldKey'))
        }
        if (key === 'Enter') await this.requireConnectionControl(s, focusedFrame, {})
        assertExpectedDomain(wc.getURL(), p.expectedDomain)
        this.assertDocument(wc, p.expectedDocumentId)
        const command = key === 'Enter' || key === 'Escape'
        const from = command ? new Map([wc.mainFrame, focusedFrame].map((frame) => [frame, frame.url])) : undefined
        for (let i = 0; i < times; i++) {
          wc.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers })
          if (!modifiers.some((m) => m !== 'shift')) {
            if (key === 'Enter') wc.sendInputEvent({ type: 'char', keyCode: '\r' })
            else {
              const ch = keyChar(key, modifiers.includes('shift'))
              if (ch) wc.sendInputEvent({ type: 'char', keyCode: ch })
            }
          }
          wc.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers })
        }
        // Submitting a form or dismissing a dialog can navigate after its animation. Observe the
        // receiving frame from dispatch, in parallel with the normal settle, even when its DOM was
        // already quiet. Text editing and cursor keys keep their shorter, scroll-only path.
        const settling = this.settleFront(s, 3000)
        let routeUnconfirmed = false
        const observation = from
          ? this.scrollStill(wc, 1500, { from, settling, unconfirmed: () => { routeUnconfirmed = true } })
          : settling.then(() => this.scrollStill(s.win.webContents))
        const doc = this.where(wc).documentId
        const [navigated] = await Promise.all([observation, settling])
        if (navigated || s.win.webContents !== wc) await this.settleFront(s, 3000)
        const current = this.here(s)
        if (routeUnconfirmed && s.win.webContents === wc && current.documentId === doc) s.unconfirmedKeyRoute = { documentId: doc, url: current.url }
        return current
      }
      case 'scroll': {
        const s = this.live(String(p.sessionKey))
        const wc = s.win.webContents
        const sign = p.direction === 'up' || p.direction === 'left' ? -1 : 1
        const horizontal = p.direction === 'left' || p.direction === 'right'
        const pages = Math.min(20, Math.max(0.1, Number(p.pages) || 1))
        const t = p.ref ? this.target(wc, p.ref) : undefined
        const point = t ? await this.exec<any>(t.frame, pageScript(clickProbe, { ref: t.ref })) : await this.exec<any>(wc.mainFrame, '({x:innerWidth/2,y:innerHeight/2})')
        if (point) await this.pointCursor(s, t?.frame ?? wc.mainFrame, Number(point.x), Number(point.y), false)
        const measured = this.where(wc)
        const r = await this.exec<any>(t?.frame ?? wc.mainFrame, pageScript(scrollPage, { ref: t?.ref, horizontal, amount: sign * pages }))
        if (r?.missing) throw this.gone(s, t!.ref)
        await sleep(250)
        return { ...this.afterObservation(s, measured), moved: !!r?.moved }
      }
      case 'back': {
        const s = this.live(String(p.sessionKey))
        if (s.win.webContents.navigationHistory.canGoBack()) s.win.webContents.navigationHistory.goBack()
        // Nowhere to go back to inside a pop-up: back is out of it, to the page that opened it.
        else this.closePopup(String(p.sessionKey), s)
        await this.settle(s.win.webContents)
        return this.here(s)
      }
      case 'screenshot': {
        const s = this.live(String(p.sessionKey))
        const shot = await this.picture(s)
        if (!shot) throw new Error(vaultHost(s.win.webContents.getURL()) ? tx('agentBrowser.vaultPicture') : 'No hago capturas de una página con datos del cofre; usa browser_snapshot')
        return shot
      }
      case 'takeover': {
        // browser_handoff: the agent hands the window over and waits until she gives it back («Te toca»).
        const held = this.sessions.get(String(p.sessionKey))
        if (p.expectedDocumentId !== undefined) {
          if (!held || held.win.isDestroyed() || held.control !== 'agent') throw new Error('verification_target_changed')
          this.assertDocument(held.win.webContents, p.expectedDocumentId)
        }
        if (!this.takeControl(String(p.sessionKey), 'handoff')) throw new Error('No hay una página abierta. Usa browser_open primero.')
        return { ok: true, holder: 'person', controlId: held!.controlId }
      }
      case 'take': {
        // «Tomar el control» on the live picture in the conversation: hers until she gives it back from there.
        if (!this.takeControl(String(p.sessionKey), 'person')) throw new Error('No hay una página abierta. Usa browser_open primero.')
        return { ok: true, holder: 'person', controlId: this.sessions.get(String(p.sessionKey))?.controlId }
      }
      case 'handback':
      case 'release': {
        // She gave it back from the conversation, or the handoff ended without her (Stop).
        // `verified`: the server's verdict says the verification she was solving is passed (services/challenge-session.ts).
        // Believed only for the lease this window holds, and never while the page in front still says it is a challenge.
        const verified = op === 'handback' && p.verified !== undefined
        if (verified) {
          const held = this.sessions.get(String(p.sessionKey))
          if (!held || held.win.isDestroyed() || typeof p.verified !== 'string' || held.challenge?.id !== p.verified || held.verificationPage) return { ok: false, holder: held?.control ?? 'agent', controlId: p.controlId }
        }
        const returned = await this.handBack(String(p.sessionKey), verified ? 'verified' : op === 'handback' ? 'done' : 'released', typeof p.controlId === 'string' ? p.controlId : undefined, verified ? 'verdict' : op === 'handback' ? 'live' : 'release')
        return { ok: returned, holder: this.sessions.get(String(p.sessionKey))?.control ?? 'agent', controlId: p.controlId }
      }
      case 'control': {
        const s = this.sessions.get(String(p.sessionKey))
        return { holder: s && !s.win.isDestroyed() ? s.control : 'agent' }
      }
      case 'forget': {
        await this.forget(p.agentId, p.legacy)
        return { ok: true }
      }
      case 'forgetIncognito': {
        // The incognito chats that ended (every traced one the server no longer lists): their windows close, then
        // what their pages left in the profile goes.
        const keep = new Set<string>(Array.isArray(p.keep) ? (p.keep as unknown[]).filter((k): k is string => typeof k === 'string') : [])
        const sync = ++this.privateSync
        const uncertain = Array.isArray(p.uncertain) ? p.uncertain as { sessionKey: string; agentId: string; legacy: boolean }[] : []
        const pending = uncertain.map(item => this.traceIncognito(String(item.sessionKey), partitionFor(item.agentId, item.legacy), true))
        // The server also sends this list when an open chat changes to private or the bridge reconnects.
        for (const key of keep) {
          const s = this.sessions.get(key)
          if (s) pending.push(this.traceIncognito(key, s.partition))
        }
        await Promise.all(pending)
        if (sync !== this.privateSync) return { ok: true, cleared: 0, superseded: true }
        for (const [key, s] of this.sessions) {
          if (!this.traced.has(key) || keep.has(key)) continue
          clearInterval(s.frameTimer)
          this.destroy(s)
          this.sessions.delete(key)
          this.closed.delete(key)
        }
        const cleared = await traces().forget(keep, () => sync === this.privateSync)
        for (const key of cleared) this.traced.delete(key)
        if (sync !== this.privateSync) return { ok: true, cleared: cleared.length, superseded: true }
        return { ok: true, cleared: cleared.length, storagePreserved: traces().cleanupIncomplete, privateSynced: [...new Set([...keep, ...uncertain.map(x => String(x.sessionKey))])] }
      }
      case 'profile':
        return this.sites(p.agentId, p.legacy)
      case 'signout':
        return this.signOut(p.agentId, p.legacy, String(p.site ?? '').toLowerCase())
      default:
        throw new Error(`Operación desconocida: ${op}`)
    }
  }

  // ── The live view: frames to her own devices, and her taps and keys back (from the iPhone or Faro's window) ──

  /**
   * Live view: frames of the window to the person's own devices (the Mac or the iPhone). About one a second while
   * the agent works; while she holds it and drives it from a live view, several a second, sharper, and right after
   * each of her taps. Identical frames are skipped. Frames go to the server for her apps only, never to a model.
   */
  private watch(key: string, on: boolean, drive = false) {
    if (on) this.watched.add(key)
    else this.watched.delete(key)
    if (on && drive) this.driven.add(key)
    else this.driven.delete(key)
    const s = this.sessions.get(key)
    if (!s) {
      if (!on) return
      // Its page closed the window: said so, and opened again for her to see (the first one only: closedByPage).
      const byPage = this.closed.get(key)?.closes
      this.stream(key, undefined, 'unavailable', byPage ? 'page_closed' : 'no_session', true)
      if (byPage === 1) void this.reopen(key).catch(() => undefined)
      return
    }
    s.watched = on
    if (on && !s.pointer) s.pointerError = false
    s.drive = on && drive
    if (!s.drive && s.restore) this.restoreViewport(s)
    this.frameLoop(key, s)
  }

  private fast(s: Session) {
    return s.drive && s.control === 'person'
  }

  private stream(key: string, s: Session | undefined, state: 'opening' | 'ready' | 'loading' | 'withheld' | 'unavailable' | 'error' | 'private', code?: 'no_session' | 'page_closed' | 'capture_failed' | 'private_surface' | 'input_unavailable' | 'card_data' | 'private_page', force = false, privateSurface = false) {
    if (!this.watched.has(key) || this.ws?.readyState !== WebSocket.OPEN) return
    const at = Date.now()
    if (!force && s?.streamState === state && at - (s.streamAt ?? 0) < 2000) return
    if (s) { s.streamState = state; s.streamAt = at; if (state !== 'ready' && state !== 'private') s.lastFrame = undefined }
    // 'loading': the page has not drawn yet (or one picture could not be made); her apps keep the last good one.
    // 'withheld': no picture goes out, and her apps say why in its place: the page holds her card as the agent
    // filled it ('card_data'), or Faro refused the page and the window is empty ('private_page').
    // 'unavailable': there is no window to picture; 'page_closed' when its own page closed it, said as that.
    this.ws.send(JSON.stringify({ type: 'stream', sessionKey: key, state, code, at, ...(state === 'private' || privateSurface ? { private: true } : {}) }))
  }

  private frameLoop(key: string, s: Session) {
    clearInterval(s.frameTimer)
    s.frameTimer = undefined
    this.invalidateView(s)
    if (!s.watched) return
    if (s.win.isDestroyed()) { this.stream(key, s, 'unavailable', 'no_session', true); return }
    s.lastFrame = undefined
    s.captureRetryAt = undefined
    s.captureFailures = 0
    s.gate.reset()
    this.stream(key, s, 'opening', undefined, true)
    s.frameTimer = setInterval(() => void this.sendFrame(key, s), this.fast(s) ? 160 : 400)
    void this.sendFrame(key, s)
  }

  private async sendFrame(key: string, s: Session) {
    if (!s.watched || !this.watched.has(key) || this.sessions.get(key) !== s || s.cancellingPointer || s.pointerError || s.capturing || s.win.isDestroyed() || this.ws?.readyState !== WebSocket.OPEN) return
    if ((s.captureRetryAt ?? 0) > Date.now()) return
    s.capturing = true
    let current = () => s.watched && !s.win.isDestroyed()
    let privateSurface = false
    try {
      const socket = this.ws
      const pass = this.passFor(key)
      privateSurface = !!pass
      const surfaceId = pass?.surfaceId
      const surface = pass?.window ?? s.win
      const wc = surface.webContents
      // Her card is on the page as the agent filled it: nobody watching gets its picture. Hers to see once she drives.
      // A page Faro refused is an empty document, a white picture: said in words instead.
      const withheld = () => (pass || s.control !== 'agent' ? undefined : s.cardOnPage ? ('card_data' as const) : s.refusedPage ? ('private_page' as const) : undefined)
      const why = withheld()
      if (why) {
        this.stream(key, s, 'withheld', why)
        return
      }
      if (pass && !(s.observedSurfaces ??= new WeakSet()).has(surface)) {
        s.observedSurfaces.add(surface)
        const changed = () => { if (this.sessions.get(key) === s) { this.invalidateView(s); this.soon(key, s) } }
        surface.on('resize', changed)
        wc.on('did-start-navigation', changed)
        wc.on('did-navigate', changed)
      }
      const [w, h] = surface.getContentSize()
      const documentId = this.where(wc).documentId
      const controlId = (s as Session & { controlId?: string }).controlId
      if (!s.liveView || s.liveView.documentId !== documentId || s.liveView.surfaceId !== surfaceId || s.liveView.controlId !== controlId || s.liveView.w !== w || s.liveView.h !== h) {
        this.invalidateView(s)
        s.liveView = { id: randomUUID(), documentId, surfaceId, controlId, w: w!, h: h! }
      }
      const view = s.liveView
      const revision = s.frameRevision
      current = () => this.matchesView(key, s, { viewId: view.id, controlId }) && s.watched && this.watched.has(key) && this.sessions.get(key) === s && revision === s.frameRevision && this.ws === socket && socket.readyState === WebSocket.OPEN && !s.win.isDestroyed() && !surface.isDestroyed() && this.passFor(key) === pass && (!pass || (pass.window === surface && pass.surfaceId === surfaceId))
      const fast = this.fast(s)
      // While she holds the window: how the page is scrolled, asked right before the picture is taken and right
      // after. Her tap names the picture she saw, and lands on the same content if the page has scrolled since.
      const hers = s.control === 'person' && !pass && !this.untouchable(wc.mainFrame)
      const scrolled = async () => ((await this.liveDeadline(wc.mainFrame.executeJavaScript(pageScript(viewState, { settle: Date.now() - (s.wheelAt ?? 0) < AgentBrowser.WHEEL_SETTLE_MS })), 1000).catch(() => undefined)) as ViewState | undefined)?.n
      const before = hers ? await scrolled() : undefined
      let img = await this.liveDeadline(this.captureImage(wc), 4000)
      const after = hers ? await scrolled() : undefined
      if (!current() || this.where(wc).documentId !== documentId) return
      s.captureFailures = 0
      // The first picture after the window changes size can still be one drawn at the old size: it is not this view's.
      if (!pictureFits(img.getSize(), { w: w!, h: h! })) {
        s.captureRetryAt = Date.now() + 80
        return
      }
      // The card was filled (or the page refused) while this picture was being taken: it is dropped.
      const since = withheld()
      if (since) {
        this.stream(key, s, 'withheld', since)
        return
      }
      // A page that has not drawn yet gives a flat (white) picture: it does not replace the good one she has; she is
      // told the page is loading instead. A page that stays flat is shown as it is (live-frame.ts).
      if (!pass && s.gate.verdict({ flat: flatBitmap(img.resize({ width: FLAT_SAMPLE_WIDTH, quality: 'good' }).toBitmap()), loading: wc.isLoading(), documentAge: Date.now() - s.documentAt, now: Date.now() }) === 'hold') {
        this.stream(key, s, 'loading')
        return
      }
      // Sharp enough for a phone's screen (up to 2× the page) while she drives; the width of the conversation's
      // column while she only watches.
      const width = fast ? Math.min(img.getSize().width, Math.round(w! * 2), 1440) : Math.min(img.getSize().width, 1100)
      if (img.getSize().width > width) img = img.resize({ width, quality: fast ? 'good' : 'better' })
      const data = img.toJPEG(fast ? 74 : 60).toString('base64')
      const cursor = !pass && s.control === 'agent' && s.cursor?.documentId === this.where(wc).documentId ? s.cursor : undefined
      // Under the picture, in her apps: this is a pop-up and which site opened it; or the page asked for one Faro refused.
      const popup = pass ? undefined : s.opener ? { opener: s.opener.host } : s.popupRefused ? { refused: true } : undefined
      // A picture taken while the page scrolled shows no one position (her tap on it is placed only where that does
      // not matter): the same pixels, taken again once the page is still, go out anew as a picture of one position.
      const steady = before !== undefined && before === after
      const identity = `${view.id}:${s.viewportId ?? ''}:${cursor?.sequence ?? ''}:${cursor?.pressed ?? ''}:${popup?.opener ?? ''}:${popup?.refused ?? ''}:${steady}:${data}`
      if (identity === s.lastFrame && Date.now() - (s.frameSentAt ?? 0) < 2000) { this.stream(key, s, pass ? 'private' : 'ready', pass ? 'private_surface' : undefined); return }
      // Where the text fields are, now and then (a tap there raises her keyboard at once).
      if (fast && Date.now() - s.editAt > 700) {
        s.editAt = Date.now()
        // Not asked of a human-verification page: where its fields are is the page's own business.
        s.edit = this.untouchable(wc.mainFrame) ? undefined : (await this.liveDeadline(wc.mainFrame.executeJavaScript(EDIT_RECTS), 1000).catch(() => undefined)) as number[][] | undefined
      }
      if (!current() || this.where(wc).documentId !== documentId) return
      this.stream(key, s, pass ? 'private' : 'ready', pass ? 'private_surface' : undefined)
      const frameId = before !== undefined && after !== undefined ? s.frames.add({ view: view.id, n: before, to: after }) : undefined
      socket.send(JSON.stringify({ type: 'frame', sessionKey: key, url: wc.getURL(), title: wc.getTitle(), mime: 'image/jpeg', data, at: Date.now(), w, h, viewId: view.id, viewportId: s.viewportId, controlId, frameId, imageW: img.getSize().width, imageH: img.getSize().height, cursor, ...(popup ? { popup } : {}), ...(pass ? { private: true, surfaceId } : {}), ...(fast && s.edit ? { edit: s.edit } : {}) }))
      s.lastFrame = identity
      s.frameSentAt = Date.now()
    } catch {
      if (current()) {
        s.lastFrame = undefined
        // One picture that could not be made is not news: she keeps the last one while it is tried again, soon.
        s.captureFailures = (s.captureFailures ?? 0) + 1
        const patient = s.captureFailures < CAPTURE_PATIENCE
        s.captureRetryAt = Date.now() + (patient ? 600 : 2000)
        this.stream(key, s, patient ? 'loading' : 'error', patient ? undefined : 'capture_failed', false, privateSurface)
      }
    } finally {
      s.capturing = false
    }
  }

  /** Changing geometry revokes images already on the wire, including A → B → A. */
  /** `sameView`: what was known of the page goes, but the view keeps its identity (the document did not change). */
  private invalidateView(s: Session, sameView = false) {
    void this.endPointer(s)
    s.frameRevision = (s.frameRevision ?? 0) + 1
    if (!sameView) s.liveView = undefined
    s.lastFrame = undefined
    s.edit = undefined
    s.editAt = 0
    if (!s.pointer) s.drag = { on: false }
  }

  /** Do not revive input until Chromium and the original preload document acknowledge cancellation. */
  private endPointer(s: Session): Promise<boolean> {
    if (s.cancellingPointer) return s.cancellingPointer
    if (!s.pointer) return Promise.resolve(!s.pointerError)
    const pointer = s.pointer
    s.cancellingPointer = pointer.cancel().then(() => {
      if (s.pointer === pointer) { s.pointer = undefined; s.nativePointer?.release(); s.nativePointer = undefined }
      s.pointerError = false
      s.drag = { on: false }
      return true
    }).catch(() => {
      // Its window was destroyed while it was being cancelled (a pop-up closing under her finger): the gesture went
      // with it, and nothing of it can reach another page.
      if (pointer.gone) {
        if (s.pointer === pointer) { s.pointer = undefined; s.nativePointer?.release(); s.nativePointer = undefined }
        s.pointerError = false
        s.drag = { on: false }
        return true
      }
      s.pointerError = true
      const key = [...this.sessions].find(([, value]) => value === s)?.[0]
      if (key) this.stream(key, s, 'error', 'input_unavailable', true, !!this.passFor(key))
      return false
    }).finally(() => {
      s.cancellingPointer = undefined
      if (!s.pointerError) {
        const key = [...this.sessions].find(([, value]) => value === s)?.[0]
        if (key) this.soon(key, s)
      }
    })
    return s.cancellingPointer
  }

  private matchesView(key: string, s: Session, scope: LiveViewScope) {
    const view = s.liveView, pass = this.passFor(key), surface = pass?.window ?? s.win
    if (s.cancellingPointer || s.pointerError || !view || !liveViewToken(scope.viewId) || scope.viewId !== view.id || surface.isDestroyed()) return false
    // A tap drawn for one display generation is never applied to another one: the phone's frames carry the
    // viewportId it was acked with, and an input naming a different one is stale by construction (no re-mapping).
    if (scope.viewportId !== undefined && (!liveViewToken(scope.viewportId) || scope.viewportId !== s.viewportId)) return false
    const [w, h] = surface.getContentSize()
    const controlId = (s as Session & { controlId?: string }).controlId
    return view.documentId === this.where(surface.webContents).documentId && view.surfaceId === pass?.surfaceId
      && view.w === w && view.h === h && view.controlId === controlId
      && (!scope.controlId || scope.controlId === controlId)
  }

  /**
   * Confirms, immediately before native input, that the frame tree it was accepted for is still intact (documents
   * unchanged, no frame destroyed). It is a confirmation, not a re-mapping: when it cannot be confirmed the gesture
   * is discarded (the phone asks her to tap again) instead of being applied to another geometry or frame. Pages with
   * out-of-process frames never come here: the native route below re-hits the exact node before dispatching.
   */
  private async confirmPointerHit(wc: WebContents): Promise<{ frameUrl?: string } | undefined> {
    try {
      const frames = wc.mainFrame.framesInSubtree ?? [wc.mainFrame]
      if (!frames.length || !frames.includes(wc.mainFrame)) return undefined
      if (frames.some(frame => frame.isDestroyed?.())) return undefined
      // A single document needs no debugger at all; its point is the page's own.
      return frames.length === 1 ? { frameUrl: String(wc.mainFrame.url ?? '') } : {}
    } catch {
      return undefined
    }
  }

  /**
   * Evidence of where her tap landed (the feature's own host only): inside the challenge widget or not, so a failed
   * solve is never left silently unexplained («no toqué la casilla»). Sent to the server, never to a model as page text.
   */
  private challengeHit(key: string, s: Session, frameUrl: string) {
    const hold = s.challenge
    if (!hold) return
    const host = hostOf(frameUrl)
    const inside = !!host && hold.hosts.some((h) => host === h || host.endsWith(`.${h}`))
    hold.lastHit = { inside, ...(host ? { frameHost: host } : {}), at: Date.now() }
    if (host || !inside) this.notify({ type: 'challenge-hit', sessionKey: key, challengeId: hold.id, inside, ...(host ? { frameHost: host } : {}) })
  }

  /** An unresponsive renderer cannot hold the stream latch forever; late results have no side effects. */
  private liveDeadline<T>(work: Promise<T>, milliseconds: number): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Live capture timed out')), milliseconds)
      timer.unref()
      work.then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
    })
  }

  /**
   * Where her press goes: the point of the picture she was looking at, as a point of the page as it is now
   * (agent-page.ts tapPoint). Undefined when it must not be sent: the picture is not one of this view any more, or
   * the content she pressed cannot be told, or found, where the page is now.
   */
  private async seenPoint(s: Session, wc: WebContents, ev: { x: number; y: number }, scope: LiveViewScope): Promise<{ x: number; y: number } | undefined> {
    const seen = s.frames.get(scope.frameId, s.liveView?.id)
    if (!seen || this.untouchable(wc.mainFrame)) return undefined
    const settle = Date.now() - (s.wheelAt ?? 0) < AgentBrowser.WHEEL_SETTLE_MS
    const at = (await this.liveDeadline(wc.mainFrame.executeJavaScript(pageScript(tapPoint, { x: ev.x, y: ev.y, n: seen.n, to: seen.to, settle })), 1500).catch(() => null)) as { x: number; y: number } | null
    return at && Number.isFinite(at.x) && Number.isFinite(at.y) && at.x >= 0 && at.y >= 0 && at.x <= 1 && at.y <= 1 ? at : undefined
  }

  /** Right after her input: a frame (what her tap did) and the focus (is it a text field now, which kind). */
  private soon(key: string, s: Session) {
    clearTimeout(s.soon)
    s.soon = setTimeout(() => {
      void this.sendFrame(key, s)
      void this.probe(key, s)
    }, 90)
  }

  /** Is the focused element a text field, of which kind; if she typed, it is marked as hers (never read back). */
  private async probe(key: string, s: Session) {
    if (s.win.isDestroyed()) return
    const tag = s.typed
    s.typed = false
    const pass = this.passFor(key)
    const wc = pass?.window?.webContents ?? s.win.webContents
    const frame = wc.focusedFrame ?? wc.mainFrame
    // The focus of a human-verification page is not read, and nothing she typed there is marked: it is hers alone.
    if (this.untouchable(frame)) return
    const r = (await frame.executeJavaScript(focusProbe(tag)).catch(() => undefined)) as { editable?: boolean; kind?: string } | undefined
    if (r && s.control === 'person' && this.passFor(key) === pass) this.notify({ type: 'focus', sessionKey: key, editable: !!r.editable, kind: String(r.kind ?? 'text'), ...(pass ? { private: true } : {}) })
  }

  /**
   * Her taps, presses, pans and keys from a live view, as real input on the window. Only while she holds it; at a
   * person's pace. What she types goes into the page and nowhere else: never logged, never sent back.
   */
  private input(key: string, raw: unknown, scope: LiveViewScope = {}) {
    const s = this.sessions.get(key)
    if (!s || s.win.isDestroyed() || s.control !== 'person' || !this.matchesSurface(key, scope) || !this.matchesView(key, s, scope)) return
    const events = sanitizeInput(raw)
    if (!events.length || !s.input.take(events.length)) return
    s.lastUsed = Date.now()
    // In order, one message after the other (a tap's focus lands before the text typed after it).
    s.inputs = (s.inputs ?? Promise.resolve()).then(() => { if (this.matchesSurface(key, scope) && this.matchesView(key, s, scope)) return this.apply(key, s, events, scope) }).catch(() => undefined)
  }

  /** OOPIF input keeps one original CDP session and document until its native terminal is acknowledged. */
  private async applyNativeFrameInput(key: string, s: Session, surface: BrowserWindow, ev: ReturnType<typeof sanitizeInput>[number], view: { width: number; height: number }, scope: LiveViewScope): Promise<boolean | undefined> {
    const wc = surface.webContents, pass = this.passFor(key), controlId = s.controlId
    if (s.pointer && !s.nativePointer) return false
    let route = s.nativePointer
    const current = () => this.sessions.get(key) === s && !s.win.isDestroyed() && !surface.isDestroyed() && !wc.isDestroyed()
      && s.control === 'person' && s.controlId === controlId && this.matchesSurface(key, scope) && this.matchesView(key, s, scope)
      && this.passFor(key) === pass && (pass?.window ?? s.win) === surface
    const assertCurrent = () => { if (!current()) throw new Error('native_frame_view_changed') }
    const assertRoute = () => {
      assertCurrent()
      if (!route || !isNativePointerTargetCurrent(wc, route.target)) throw new Error('native_frame_target_changed')
      const now = surface.getContentBounds(), before = route.bounds
      if (now.x !== before.x || now.y !== before.y || now.width !== before.width || now.height !== before.height) throw new Error('native_frame_geometry_changed')
    }
    const sameFrame = async () => {
      assertRoute()
      const before = route!.target, hit = await pointerTarget(wc, route!.origin)
      assertRoute()
      if (hit.frame !== before.frame || hit.documentId !== before.documentId || hit.contextId !== before.contextId || hit.sessionId !== before.sessionId
        || hit.framePoint.x !== before.framePoint.x || hit.framePoint.y !== before.framePoint.y
        || hit.sessionPoint.x !== before.sessionPoint.x || hit.sessionPoint.y !== before.sessionPoint.y) throw new Error('native_frame_geometry_changed')
    }
    try {
      if (!('x' in ev)) return false
      if (!route) {
        if (!(wc.mainFrame.framesInSubtree ?? [wc.mainFrame]).some(frame => frame.processId !== wc.mainFrame.processId)) return false
        const release = acquireBrowserDebugger(wc), origin = toPoint(ev.x, ev.y, view), bounds = surface.getContentBounds()
        let target: NativePointerTarget
        try { target = await pointerTarget(wc, origin); assertCurrent() }
        catch (error) { release(); throw error }
        if (!target.sessionId) { release(); return false }
        route = { target, origin, bounds, release }
      }
      assertRoute()
      // A right-button owner is not covered by RemotePointer's left-button cancellation protocol.
      if (ev.t === 'context') throw new Error('native_frame_context_unavailable')
      // One RemotePointer tracks one press/release, not a second pair after the first release acknowledgement.
      if (ev.t === 'tap' && ev.n === 2) throw new Error('native_frame_double_click_unavailable')
      if (s.pointer && ev.t !== 'move' && ev.t !== 'up') throw new Error('native_frame_pointer_busy')
      if (ev.t === 'up' && !s.pointer) return true
      // The target was just re-hit and its document/geometry verified: this is where her tap is going.
      if (ev.t === 'tap' || ev.t === 'down') this.challengeHit(key, s, String(route?.target.frame?.url ?? ''))
      const captured = route
      const terminal = (event: SendInput) => sendNativeChildInput(wc, captured.target.sessionId!, event, () => {
        if (!isNativePointerTargetCurrent(wc, captured.target)) throw new Error('native_frame_target_changed')
      })
      const send = (event: SendInput) => {
        assertRoute()
        if (!('x' in event)) throw new Error('native_frame_input_invalid')
        const point = { x: event.x - captured.origin.x + captured.target.sessionPoint.x, y: event.y - captured.origin.y + captured.target.sessionPoint.y }
        return sendNativeChildInput(wc, captured.target.sessionId!, { ...event, ...point }, assertRoute)
      }
      if (ev.t === 'down' || ev.t === 'tap') {
        if (s.pointer) throw new Error('native_frame_pointer_busy')
        const pointer = await RemotePointer.prepare(wc, { screenX: route.bounds.x + route.origin.x, screenY: route.bounds.y + route.origin.y }, route.target, { coordinates: 'client', send: terminal })
        if (!current()) { await pointer.finish(); throw new Error('native_frame_view_changed') }
        s.pointer = pointer; s.nativePointer = route
      }
      // Re-hit the initial position. A moved/reloaded iframe never receives an old gesture's Up.
      await sameFrame(); assertRoute()
      const nativeEvents = (pointerEvents(ev, view, s.drag) ?? []) as SendInput[]
      if (s.pointer) {
        const pointer = s.pointer
        if (!await pointer.clickCommands(nativeEvents, send)) { await this.endPointer(s); return undefined }
        assertRoute()
        if (ev.t === 'down' || ev.t === 'tap') { await pointer.pressed(); assertRoute() }
        if (ev.t === 'up' || ev.t === 'tap') {
          await pointer.released(); assertRoute()
          await pointer.finish(); assertCurrent()
          if (s.pointer === pointer) { s.pointer = undefined; s.nativePointer = undefined; route.release() }
        }
      } else {
        // Wheel/move carry no press. Every event is sent synchronously before awaiting its own acknowledgement.
        const acknowledgements = nativeEvents.map(send)
        await Promise.all(acknowledgements); assertRoute()
      }
      return true
    } catch {
      if (s.pointer && s.nativePointer) await this.endPointer(s)
      this.notify({ type: 'input-rejected', sessionKey: key, code: 'input_unavailable', ...(pass ? { private: true } : {}) })
      return undefined
    } finally {
      if (route && s.nativePointer !== route) route.release()
    }
  }

  /** Keyboard input follows native focus, never the coordinates or document of a previous pointer gesture. */
  private async applyNativeFocusedInput(key: string, s: Session, surface: BrowserWindow, ev: ReturnType<typeof sanitizeInput>[number], scope: LiveViewScope): Promise<boolean | undefined> {
    if (ev.t !== 'text' && ev.t !== 'key') return false
    const wc = surface.webContents, focused = wc.focusedFrame, pass = this.passFor(key), controlId = s.controlId
    if (!focused) { this.notify({ type: 'input-rejected', sessionKey: key, code: 'input_unavailable', ...(pass ? { private: true } : {}) }); return undefined }
    let release = () => {}
    let target: NativeFocusedTarget | undefined
    const assertCurrent = (requireFocus = true) => {
      if (this.sessions.get(key) !== s || s.win.isDestroyed() || surface.isDestroyed() || wc.isDestroyed() || s.control !== 'person' || s.controlId !== controlId
        || !this.matchesSurface(key, scope) || !this.matchesView(key, s, scope) || this.passFor(key) !== pass || (pass?.window ?? s.win) !== surface
        || (requireFocus && wc.focusedFrame !== focused) || (target && !isNativeFocusedTargetCurrent(wc, target, requireFocus))) throw new Error('native_focus_changed')
    }
    try {
      release = acquireBrowserDebugger(wc)
      assertCurrent()
      target = await nativeFocusedTarget(wc, focused); assertCurrent()
      if (!target.sessionId) return false
      if (!await this.liveDeadline(checkNativeFocusedTarget(wc, target, ev.t === 'text'), 1500)) throw new Error('native_focus_changed')
      assertCurrent()
      if (ev.t === 'text') {
        await insertNativeChildText(wc, target.sessionId, ev.text, assertCurrent); assertCurrent()
      } else {
        const pending: Promise<unknown>[] = []
        let failure: unknown
        try {
          // Tab's own Down may move focus. Only its paired Up may finish in the original live context.
          for (const event of nativeChildKeyEvents(ev.key, !!ev.shift, !!ev.meta)) pending.push(sendNativeChildKey(wc, target.sessionId, event, () => assertCurrent(event.type !== 'keyUp')))
        } catch (error) { failure = error }
        const replies = await Promise.allSettled(pending)
        assertCurrent(false)
        if (failure || replies.some(reply => reply.status === 'rejected')) throw new Error('native_key_delivery_unknown')
      }
      return true
    } catch {
      // A transport acknowledgement is not a claim that the site accepted or acted on the input; never retry.
      this.notify({ type: 'input-rejected', sessionKey: key, code: 'input_unavailable', ...(pass ? { private: true } : {}) })
      return undefined
    } finally { if (target) releaseNativeFocusedTarget(wc, target); release() }
  }

  private async apply(key: string, s: Session, events: ReturnType<typeof sanitizeInput>, scope: LiveViewScope = {}) {
    if (s.win.isDestroyed() || s.control !== 'person' || !this.matchesView(key, s, scope)) return
    const pass = this.passFor(key)
    const surface = pass?.window ?? s.win
    const wc = surface.webContents
    const [width, height] = surface.getContentSize()
    const view = { width: width!, height: height! }
    // The window of the conversation her writing is known of: the one in front as this input starts (the
    // conversation's own while Proton Pass is the surface). Her own keys can put another one in front before they
    // are all in (an Enter that opens a pop-up): what she wrote stays known of this one.
    const written = s.win
    s.lastUsed = Date.now()
    s.popupRefused = undefined
    s.reopenedAt = undefined
    let pointed = false
    for (const sent of events) {
      let ev = sent
      if (s.win.isDestroyed() || wc.isDestroyed() || s.control !== 'person' || !this.matchesSurface(key, scope) || !this.matchesView(key, s, scope) || this.passFor(key) !== pass || (pass && pass.window !== surface)) return
      if ((ev.t === 'text' || ev.t === 'key') && pointed) {
        pointed = false
        await sleep(40)
        if (!this.matchesView(key, s, scope) || !this.matchesSurface(key, scope) || s.control !== 'person') return
      }
      if ((ev.t === 'text' || ev.t === 'key') && (wc.mainFrame.framesInSubtree ?? [wc.mainFrame]).some(frame => frame.processId !== wc.mainFrame.processId)) {
        const focused = wc.focusedFrame
        // The field in the frame her text reaches is marked as hers before it does (a focus check later may find another one).
        if (ev.t === 'text' && focused && !this.untouchable(focused)) await this.liveDeadline(Promise.resolve().then(() => focused.executeJavaScript(focusProbe(true))), 800).catch(() => undefined)
        const handled = await this.applyNativeFocusedInput(key, s, surface, ev, scope)
        if (handled === undefined) return
        if (!this.matchesView(key, s, scope) || !this.matchesSurface(key, scope) || s.control !== 'person') return
        if (handled) { if (ev.t === 'text' || ev.key === 'Backspace' || ev.key === 'Delete') this.wroteIn(s, written); continue }
        if (wc.focusedFrame !== focused) { this.notify({ type: 'input-rejected', sessionKey: key, code: 'input_unavailable', ...(pass ? { private: true } : {}) }); return }
      }
      if (ev.t === 'cancel') {
        await this.endPointer(s)
        return
      } else if (ev.t === 'text') {
        // Text is inserted only where something takes it; typed at the page itself it goes as keys (remote-input.ts).
        const frame = wc.focusedFrame ?? wc.mainFrame
        const takes = !this.untouchable(frame) && (await this.liveDeadline(frame.executeJavaScript(takesText(true)), 800).catch(() => false)) === true
        if (s.win.isDestroyed() || wc.isDestroyed() || s.control !== 'person' || !this.matchesView(key, s, scope) || !this.matchesSurface(key, scope)) return
        if (takes) {
          await wc.insertText(ev.text).catch(() => undefined)
          this.wroteIn(s, written)
        } else for (const e of looseKeys(ev.text)) wc.sendInputEvent(e as SendInput)
      } else if (ev.t === 'key') {
        for (const e of keyEvents(ev.key, !!ev.shift, !!ev.meta)) wc.sendInputEvent(e as SendInput)
        if (ev.key === 'Backspace' || ev.key === 'Delete') this.wroteIn(s, written)
      } else if (ev.t === 'nav') {
        if (ev.action === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
        // «Atrás» with nowhere to go back to inside a pop-up is her way out of it, to the page that opened it.
        else if (ev.action === 'back' && !pass && s.opener) return this.closePopup(key, s)
        else if (ev.action === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
        else if (ev.action === 'reload') wc.reload()
      } else {
        if (ev.t === 'down') s.drag.dx = s.drag.dy = undefined
        // Her input names the picture she was looking at (shared/live-view.ts frameId): a press is put where that
        // picture's content is now, or not sent at all when that cannot be told.
        if (scope.frameId !== undefined && !pass) {
          if (ev.t === 'wheel') {
            // The first wheel after a pause: where each scroller under it is, noted before it moves.
            if (Date.now() - (s.wheelAt ?? 0) > AgentBrowser.WHEEL_SETTLE_MS && !this.untouchable(wc.mainFrame)) await this.liveDeadline(wc.mainFrame.executeJavaScript(pageScript(wheelTrack, { x: ev.x, y: ev.y })), 800).catch(() => undefined)
            s.wheelAt = Date.now()
          } else if (ev.t === 'tap' || ev.t === 'context' || ev.t === 'down') {
            const at = await this.seenPoint(s, wc, ev, scope)
            if (!this.matchesView(key, s, scope) || !this.matchesSurface(key, scope) || s.control !== 'person') return
            if (!at) {
              this.notify({ type: 'input-rejected', sessionKey: key, code: 'input_unavailable' })
              return
            }
            // The rest of a press-and-drag moves with its press.
            if (ev.t === 'down') {
              s.drag.dx = at.x - ev.x
              s.drag.dy = at.y - ev.y
            }
            ev = { ...ev, ...at }
          } else if ((ev.t === 'move' || ev.t === 'up') && s.drag.on && s.drag.dx !== undefined && s.drag.dy !== undefined) {
            ev = { ...ev, x: Math.min(1, Math.max(0, ev.x + s.drag.dx)), y: Math.min(1, Math.max(0, ev.y + s.drag.dy)) }
          }
          if (!this.matchesView(key, s, scope) || !this.matchesSurface(key, scope) || s.control !== 'person') return
        }
        // Confirm, before any native event, that the same page is still in front and where the point lands. With an
        // out-of-process frame the native route below does its own stricter hit-test (pointerTarget + sameFrame); a
        // same-process page gets this cheap confirmation (single frame: no debugger is attached).
        if ((ev.t === 'tap' || ev.t === 'down' || ev.t === 'context') && !s.nativePointer) {
          const crossProcess = (wc.mainFrame.framesInSubtree ?? [wc.mainFrame]).some(frame => frame.processId !== wc.mainFrame.processId)
          if (!crossProcess) {
            const hit = await this.confirmPointerHit(wc)
            if (!hit || !this.matchesView(key, s, scope) || !this.matchesSurface(key, scope) || s.control !== 'person') {
              this.notify({ type: 'input-rejected', sessionKey: key, code: 'input_unavailable', ...(pass ? { private: true } : {}) })
              return
            }
            if (hit.frameUrl) this.challengeHit(key, s, hit.frameUrl)
          }
        }
        if (s.nativePointer || (wc.mainFrame.framesInSubtree ?? [wc.mainFrame]).some(frame => frame.processId !== wc.mainFrame.processId)) {
          const handled = await this.applyNativeFrameInput(key, s, surface, ev, view, scope)
          if (handled === undefined) return
          if (!this.matchesView(key, s, scope) || !this.matchesSurface(key, scope) || s.control !== 'person') return
          if (handled) { pointed = true; continue }
        }
        if (ev.t === 'down') {
          if (s.pointer) return
          let pointer: RemotePointer
          try {
            const point = toPoint(ev.x, ev.y, view), bounds = surface.getContentBounds()
            const selected = await pointerFrame(wc, point)
            if (!this.matchesView(key, s, scope) || !this.matchesSurface(key, scope)) return
            pointer = await RemotePointer.prepare(wc, { screenX: bounds.x + point.x, screenY: bounds.y + point.y }, selected)
            const now = surface.getContentBounds()
            if (bounds.x !== now.x || bounds.y !== now.y) { await pointer.finish(); return }
          }
          catch { this.notify({ type: 'input-rejected', sessionKey: key, code: 'drag_unavailable', ...(pass ? { private: true } : {}) }); return }
          if (!this.matchesView(key, s, scope) || !this.matchesSurface(key, scope)) { await pointer.finish(); return }
          s.pointer = pointer
        }
        const released = ev.t === 'up' ? s.pointer?.released() : undefined
        const bounds = surface.getContentBounds()
        const nativeEvents = (pointerEvents(ev, view, s.drag) ?? []).map(e => 'x' in e ? { ...e, globalX: bounds.x + e.x, globalY: bounds.y + e.y } : e) as SendInput[]
        if (ev.t === 'down') {
          if (!s.pointer!.down(nativeEvents)) { await s.pointer!.finish(); s.pointer = undefined; s.drag.on = false; return }
        } else for (const e of nativeEvents) wc.sendInputEvent(e)
        if (ev.t === 'down') {
          try { await s.pointer!.pressed() }
          catch { void this.endPointer(s); return }
        }
        if (ev.t === 'up') {
          try { await released; await s.pointer?.finish(); s.pointer = undefined }
          catch { void this.endPointer(s); return }
        }
        pointed = true
      }
    }
    this.soon(key, s)
  }

  /**
   * The phone's page size while it drives the window: the page lays out for a phone (and reads at full size there).
   * Its own size comes back when she hands it back or stops driving from the phone.
   */
  private async viewport(key: string, size: { width: number; height: number } | null, scope: LiveViewScope = {}) {
    const s = this.sessions.get(key)
    if (!s || s.win.isDestroyed() || !this.matchesSurface(key, scope) || (size && !liveViewToken(scope.viewportId))) return
    const controlId = (s as Session & { controlId?: string }).controlId
    if (scope.controlId && scope.controlId !== (s as Session & { controlId?: string }).controlId) return
    // Frozen by a human challenge (audit 2026-11-08 §B.3(3.a)): the page keeps its geometry. The phone's display
    // generation IS acknowledged so its stream keeps flowing (letterboxed on the phone), but the real window is not
    // resized, the captured view is not invalidated and a gesture in progress is not cancelled.
    const hold = s.challenge
    if (hold) {
      if (size) {
        const id = liveViewToken(scope.viewportId)!
        hold.viewportId = id
        s.viewportId = id
        this.soon(key, s)
        return { ignored: true, reason: 'challenge', viewportId: id, w: hold.w, h: hold.h }
      }
      // Asking for the window's own size while the challenge is held would re-lay out the page: ignored, not queued.
      return { ignored: true, reason: 'challenge', ...(hold.viewportId ? { viewportId: hold.viewportId } : {}), w: hold.w, h: hold.h }
    }
    const request = s.viewportRevision = (s.viewportRevision ?? 0) + 1
    this.invalidateView(s)
    if (!await this.endPointer(s) || request !== s.viewportRevision || this.sessions.get(key) !== s || (s as Session & { controlId?: string }).controlId !== controlId || !this.matchesSurface(key, scope)) return
    const pass = this.passFor(key)
    if (pass) {
      if (size && s.control === 'person' && s.drive) {
        this.invalidateView(s)
        s.viewportId = liveViewToken(scope.viewportId)
        pass.window?.setContentSize(size.width, size.height)
        this.soon(key, s)
      }
      return
    }
    if (!size) return this.restoreViewport(s)
    if (s.control !== 'person' || !s.drive) return
    this.invalidateView(s)
    s.viewportId = liveViewToken(scope.viewportId)
    if (!s.restore) s.restore = s.win.getContentSize() as [number, number]
    // The page under a pop-up wears the same size: it is what she is back on when the pop-up closes.
    for (const win of this.windows(s)) win.setContentSize(size.width, size.height)
    s.editAt = 0
    this.soon(key, s)
  }

  private async restoreViewport(s: Session) {
    // A challenge holds the page's geometry until the server closes its lease (or the control comes back).
    if (s.challenge) return
    const was = s.restore, key = [...this.sessions].find(([, value]) => value === s)?.[0]
    const controlId = (s as Session & { controlId?: string }).controlId
    if (!was || !key || s.win.isDestroyed()) return
    const request = s.viewportRevision = (s.viewportRevision ?? 0) + 1
    this.invalidateView(s)
    if (!await this.endPointer(s) || request !== s.viewportRevision || this.sessions.get(key) !== s || (s as Session & { controlId?: string }).controlId !== controlId || s.win.isDestroyed()) return
    s.restore = undefined
    for (const win of this.windows(s)) win.setContentSize(was[0], was[1])
  }

  // ── The human verification challenge: a server-issued lease freezes the page (shared/challenge-session.ts) ──────

  /**
   * The server opened a challenge lease: freeze this window's geometry until it ends. No `setContentSize`, no view
   * invalidation and no pointer cancellation while she works on it; the phone letterboxes its stream instead of
   * re-laying out the page (audit 2026-11-08 §B.3(3.a)).
   */
  private beginChallenge(key: string, p: any): { ok: true; challengeId: string; w: number; h: number; viewportId?: string } {
    const s = this.sessions.get(key)
    if (!s || s.win.isDestroyed()) throw new Error('No hay una página abierta. Usa browser_open primero.')
    if (typeof p.challengeId !== 'string' || !/^[A-Za-z0-9_-]{12,160}$/.test(p.challengeId)) throw new Error('challenge_invalid')
    if (s.control !== 'person') throw new Error('browser_control_changed')
    if (s.collaboration) throw new Error(tx('agentBrowser.collaborationChanged'))
    const current = this.where(s.win.webContents).documentId
    if (typeof p.documentId !== 'string' || p.documentId !== current) throw new Error('verification_document_changed')
    if (s.challenge && s.challenge.id !== p.challengeId) throw new Error('challenge_changed')
    const [w, h] = s.win.getContentSize()
    const hosts = (Array.isArray(p.hosts) ? p.hosts : []).slice(0, 12).filter((x: unknown) => typeof x === 'string' && /^[A-Za-z0-9.-]{1,253}$/.test(x))
    s.challenge = { id: p.challengeId, documentId: p.documentId, since: Date.now(), w: w!, h: h!, viewportId: s.viewportId, hosts, navigations: s.challenge?.navigations ?? s.navigations ?? 0 }
    // A frame under the frozen geometry and the current display generation: a phone resized mid-challenge must not
    // stay on «sincronizando» waiting for a viewport this hold will never apply.
    this.soon(key, s)
    return { ok: true, challengeId: p.challengeId, w: w!, h: h!, ...(s.viewportId ? { viewportId: s.viewportId } : {}) }
  }

  /** The lease closed (verified, blocked, expired, Stop): the frozen geometry is released. */
  private endChallenge(key: string, p: any): { ok: boolean; challengeId?: string } {
    const s = this.sessions.get(key)
    if (!s || s.win.isDestroyed() || !s.challenge) return { ok: false }
    if (p?.challengeId !== undefined && p.challengeId !== s.challenge.id) return { ok: false }
    const id = s.challenge.id
    s.challenge = undefined
    // Only a window the agent has again gets the Mac's own size back; one she still holds keeps what she sees.
    if (s.control === 'agent') void this.restoreViewport(s)
    this.soon(key, s)
    return { ok: true, challengeId: id }
  }

  /**
   * A verification as it looks from the outside, for the server's wait and its verdict (challenge-verdict.ts): where
   * the window is, whether its document says it is a challenge, the providers' frames, whether the page moved on since
   * the hold began, and the site's clearance cookie (presence and expiry, never its value). Nothing is read from the
   * page and nothing runs in it, so it can be asked while she is solving it.
   */
  private async challengeState(key: string) {
    // Not `live()`: this is asked precisely while she holds the window.
    const s = this.sessions.get(key)
    if (!s || s.win.isDestroyed()) throw new Error('challenge_state_unavailable')
    if (this.passFor(key)) throw new Error(tx('agentBrowser.passBusy'))
    const wc = s.win.webContents
    const at = this.where(wc)
    const cookies: { name: string; expires?: number }[] = []
    try {
      for (const c of await harden(s.partition).cookies.get({ url: new URL(at.url).origin, name: 'cf_clearance' })) cookies.push({ name: c.name, ...(c.expirationDate !== undefined ? { expires: c.expirationDate } : {}) })
    } catch {}
    const navigations = s.navigations ?? 0
    return { ...at, loading: wc.isLoading(), holder: s.control, frameHosts: this.providerHosts(wc), navigations, cookies, ...(s.challenge ? { challengeId: s.challenge.id, navigated: navigations !== s.challenge.navigations } : {}) }
  }

  /**
   * Observations for the server's verdict, never a conclusion (browser-verification.ts + challenge-verdict.ts): the
   * clearance cookie's presence and expiry (never its value), the page's title/text markers, the frame URLs, and
   * optionally the same URL asked again. Reads through the window without reopening it.
   */
  private async verificationProbe(key: string, p: any) {
    const s = this.sessions.get(key)
    if (!s || s.win.isDestroyed()) throw new Error('No hay una página abierta. Usa browser_open primero.')
    if (s.challenge) throw new Error('challenge_in_progress')
    if (this.passFor(key)) throw new Error(tx('agentBrowser.passBusy'))
    const wc = s.win.webContents
    const read = async () => {
      await this.settle(wc, 1500)
      // Still (or again) a human-verification page: its mark and its frames are the observation; it is not read.
      if (s.verificationPage) return { ...this.where(wc), text: '', elements: '', frameUrls: this.frames(wc).slice(0, 12).map((f) => f.url).filter(Boolean) }
      const { main, lines } = await this.readOutline(s, false)
      const fit = fitOutline(lines, OUTLINE_BUDGET)
      const frameUrls: string[] = []
      for (const f of this.frames(wc).slice(0, 12)) if (f.url) frameUrls.push(f.url)
      return {
        url: main.url,
        title: main.title,
        text: main.text,
        elements: fit.shown.map((l) => '  '.repeat(l.depth) + l.line).join('\n'),
        documentId: this.where(wc).documentId,
        frameUrls,
      }
    }
    const first = await read()
    let cookies: { name: string; expires?: number }[] = []
    try {
      const origin = new URL(first.url).origin
      cookies = (await harden(s.partition).cookies.get({ url: origin })).map((c) => ({ name: c.name, ...(c.expirationDate !== undefined ? { expires: c.expirationDate } : {}) }))
    } catch {}
    const out: any = { ...first, cookies }
    if (p?.reload === true && /^https?:/i.test(first.url)) {
      // The same URL is asked again: a challenge that comes back is evidence that the page is still behind it.
      const failed = await this.load(wc, first.url).catch(() => ({ code: 'reload_failed', url: first.url }))
      if (!failed) out.reload = await read()
      else out.reloadError = true
    }
    return out
  }
}
