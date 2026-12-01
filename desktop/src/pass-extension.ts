import { app, BrowserWindow, type Session, type WebContents } from 'electron'
import type { ElectronChromeExtensions as ExtensionAdapter } from 'electron-chrome-extensions'
// Bundle its CommonJS entry: the ESM entry uses import.meta.dirname, unavailable in Faro's CJS bundle.
const { ElectronChromeExtensions } = require('electron-chrome-extensions') as typeof import('electron-chrome-extensions')
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { t } from './i18n/index.ts'
import { preparePassPackage, type PassWorkingCopy } from './pass-package.ts'
import { readPlainFile, writeFileReplacing } from './safe-write.ts'

export const PASS_ID = 'ghmbeldphafepmbegfdlkpapadhbakde'
export const PASS_VERSION = '1.43.0'
const ORIGIN = `chrome-extension://${PASS_ID}`
const PROTON_ROOTS = ['proton.me', 'proton.dev', 'proton.black', 'proton.pink', 'protontech.ch']
type Cookie = Electron.Cookie
const proton = (c: Cookie) => PROTON_ROOTS.some(root => c.domain?.replace(/^\./, '') === root || c.domain?.endsWith(`.${root}`))
const cookieKey = (c: Cookie) => `${c.domain ?? ''}\n${c.path ?? '/'}\n${c.name}`
const cookieOrigin = (c: Cookie) => `${c.secure ? 'https' : 'http'}://${c.domain?.replace(/^\./, '')}`

/** A cookie's value as it is kept to be told apart later: its digest, never the value (a session is in it). */
const digest = (value: string) => createHash('sha256').update(value).digest('base64')

/**
 * The Proton cookies an agent's profile holds, as they are told apart later: where each lives, its name and the
 * digest of its value. Taken when the Pass view opens. The profile is also where she may be signed in to Proton's web
 * (her mail, opened like any site), and closing Pass must leave that as it was.
 */
export type ProtonCookies = Map<string, { digest: string; domain: string; hostOnly: boolean }>
export async function protonCookies(s: Session): Promise<ProtonCookies> {
  return new Map((await s.cookies.get({})).filter(proton).map(c => [cookieKey(c), { digest: digest(c.value), domain: (c.domain ?? '').replace(/^\./, ''), hostOnly: c.hostOnly === true }]))
}

/**
 * Where a profile's picture is kept on disk while its Pass view is open (Faro's own folder under runtimes, which no box
 * writes, and only the digests): Faro quitting, an update's restart, a kill or a crash runs no cleanup, and after it the
 * picture in memory is gone. The next start ends what the extension's sign-in left (endLeftoverWebSessions) before any
 * agent uses the profile. Written and read only as a plain file of its own, never through a link.
 */
export interface PictureFile { file: string; partition: string }
/** A folder that is a folder, not a link put where it should be. */
const realFolder = (dir: string) => {
  const st = lstatSync(dir, { throwIfNoEntry: false })
  return !!st && st.isDirectory() && !st.isSymbolicLink()
}
function savePicture(kept: PictureFile, picture: ProtonCookies) {
  // A disk that will not take it does not keep Pass from opening: only a crash's cleanup is lost, as before.
  try {
    mkdirSync(dirname(kept.file), { recursive: true, mode: 0o700 })
    if (!realFolder(dirname(kept.file))) return
    writeFileReplacing(kept.file, JSON.stringify({ partition: kept.partition, cookies: [...picture] }), 0o600)
  } catch {}
}
function readPicture(file: string): { partition: string; picture: ProtonCookies } | undefined {
  try {
    const text = readPlainFile(file)
    if (text === undefined) return undefined
    const raw = JSON.parse(text)
    if (typeof raw?.partition !== 'string' || !Array.isArray(raw.cookies)) return undefined
    const cookies = raw.cookies.filter((e: unknown): e is [string, { digest: string; domain: string; hostOnly: boolean }] =>
      Array.isArray(e) && typeof e[0] === 'string' && typeof e[1]?.digest === 'string' && typeof e[1]?.domain === 'string' && typeof e[1]?.hostOnly === 'boolean')
    return { partition: raw.partition, picture: new Map(cookies) }
  } catch {
    return undefined
  }
}

/**
 * At start, before any agent uses its browser: a profile whose Pass view was open when Faro last ended (a quit, an
 * update, a kill, a crash) gets what the extension's sign-in left there ended, against the picture kept on disk.
 * `sessionFor` gives the profile of a partition, or nothing for one that is not an agent's. A picture that cannot be
 * read or whose profile is unknown goes; one whose cleanup fails stays for the next start. `before`: the folder they were
 * kept in by an older Faro, removed unread.
 */
export async function endLeftoverWebSessions(directory: string, sessionFor: (partition: string) => Session | undefined, before?: string) {
  // Where pictures were kept before (a folder the terminal could write): whatever is there is nobody's to trust.
  if (before) try { rmSync(before, { recursive: true, force: true }) } catch {}
  let files: string[] = []
  try {
    if (!realFolder(directory)) return
    files = readdirSync(directory).filter(f => f.endsWith('.json'))
  } catch {
    return
  }
  for (const name of files) {
    const file = join(directory, name)
    const kept = readPicture(file)
    const s = kept ? sessionFor(kept.partition) : undefined
    try {
      if (kept && s) await clearProtonSessions(s, kept.picture)
      rmSync(file, { force: true })
    } catch {}
  }
}

/**
 * What signing in to the extension left on Proton's web in this profile goes when the Pass view closes: every Proton
 * cookie that was not there when it opened, or whose value is another one now, and the stored data of the Proton
 * origins the profile had nothing for. So a web session the extension's sign-in started (Proton signs the extension
 * in through its account page) does not stay behind for the agent to browse with.
 *
 * What was there before stays: a web session she already had in this profile (cookies untouched since, and the
 * stored data of the origins they cover) is hers and is not ended. It reaches what Proton's web gives a signed-in
 * browser, the Pass web vault included; that is the profile's state before Pass was opened, not something this
 * leaves behind. Whether an origin «had nothing» is judged by its cookies: Chromium does not say which origins hold
 * stored data without loading them.
 */
export async function clearProtonSessions(s: Session, before: ProtonCookies) {
  const had = (host: string) => [...before.values()].some(c => host === c.domain || (!c.hostOnly && host.endsWith(`.${c.domain}`)))
  const origins = new Set(PROTON_ROOTS.flatMap(root => [`https://${root}`, `https://pass.${root}`, `https://account.${root}`, `https://pass-api.${root}`]))
  for (const c of (await s.cookies.get({})).filter(proton)) {
    if (before.get(cookieKey(c))?.digest === digest(c.value)) continue
    origins.add(cookieOrigin(c)); await s.cookies.remove(`${cookieOrigin(c)}${c.path || '/'}`, c.name)
  }
  for (const origin of origins) if (!had(new URL(origin).hostname)) await s.clearStorageData({ origin })
  await s.cookies.flushStore()
}
const directory = () => app.isPackaged ? join(process.resourcesPath, 'proton-pass') : join(app.getAppPath(), 'vendor/proton-pass')
export const passAvailable = () => existsSync(join(directory(), 'manifest.json'))
const allowed = (url: string) => /^https?:\/\//i.test(url) || url === 'about:blank' || url.startsWith(`${ORIGIN}/`)

/** One session's extension. Only the person can access it; the host locks the whole agent profile first. */
export class PassExtension {
  phase: 'idle' | 'opening' | 'active' | 'closing' = 'idle'
  conversationId = ''
  private shim: ExtensionAdapter
  private windows = new Set<BrowserWindow>()
  private selected?: BrowserWindow
  private remote = true
  private generation = 0
  private surfaceRevision = 0
  private pending?: Promise<void>
  private stopping?: Promise<void>
  private workingCopy?: PassWorkingCopy
  /** The profile's Proton cookies as they were before this view opened; kept until what the view added is gone. */
  private webBefore?: ProtonCookies
  /** `kept`: where that picture is also kept on disk while it stands (PictureFile). */
  constructor(private session: Session, private kept?: PictureFile) {
    this.shim = new ElectronChromeExtensions({ session,
      createTab: async details => { const win = await this.create(String(details.url ?? 'about:blank')); return [win.webContents, win] },
      selectTab: wc => { const win = [...this.windows].find(w => !w.isDestroyed() && w.webContents === wc); if (win) this.select(win.webContents.id) },
      removeTab: wc => { if (!wc.isDestroyed()) wc.close() },
      createWindow: async details => this.create(String(Array.isArray(details.url) ? details.url[0] : details.url ?? 'about:blank')),
      removeWindow: win => { if (!win.isDestroyed()) win.close() },
      requestPermissions: async () => false,
    })
    // Preserve the adapter's original main-frame scope when the isolated pointer guard runs in subframes.
    session.unregisterPreloadScript('crx-mv2-preload')
    session.registerPreloadScript({ id: 'crx-mv2-preload', type: 'frame', filePath: join(__dirname, 'chrome-extension-api.frame-preload.js') })
    for (const type of ['frame', 'service-worker'] as const) session.registerPreloadScript({ id: `faro-pass-${type}`, type, filePath: join(__dirname, type === 'frame' ? 'pass-frame-preload.cjs' : 'pass-preload.cjs') })
  }
  get active() { return this.phase !== 'idle' }
  get window() { return this.selected && !this.selected.isDestroyed() ? this.selected : [...this.windows].find(w => !w.isDestroyed()) }
  get surfaceId() { return `pass:${this.generation}:${this.window?.webContents.id ?? 0}:${this.surfaceRevision}` }
  status() {
    const selected = this.window
    return { available: passAvailable(), active: this.phase === 'active', busy: this.phase === 'opening' || this.phase === 'closing', conversationId: this.active ? this.conversationId : undefined, version: PASS_VERSION,
      tabs: this.active ? [...this.windows].filter(w => !w.isDestroyed()).map(w => {
        let url = ''; try { const u = new URL(w.webContents.getURL()); url = `${u.protocol}//${u.host}${u.pathname}` } catch {}
        return { id: w.webContents.id, title: w.webContents.getTitle().slice(0, 200), url, active: w === selected }
      }) : [] }
  }
  async start(conversation: string, remote: boolean) {
    if (this.active) { if (this.conversationId !== conversation) throw new Error(t('agentBrowser.passBusy')); return this.pending }
    this.phase = 'opening'; this.conversationId = conversation; this.remote = remote
    const generation = ++this.generation
    this.pending = (async () => {
      // Before anything of the extension loads. A view whose cleanup failed left its own cookies behind: they are
      // not taken for hers by the next view (the first picture stands until a cleanup succeeds, also across a
      // restart: the one on disk).
      this.webBefore ??= (this.kept && readPicture(this.kept.file)?.picture) || (await protonCookies(this.session))
      if (this.kept) savePicture(this.kept, this.webBefore)
      if (generation !== this.generation) return
      const copy = await preparePassPackage(directory(), app.getPath('userData'), { id: PASS_ID, version: PASS_VERSION })
      if (generation !== this.generation) { await copy.dispose(); return }
      this.workingCopy = copy
      const extension = await this.session.extensions.loadExtension(copy.directory)
      if (generation !== this.generation) { this.session.extensions.removeExtension(PASS_ID); return }
      if (extension.id !== PASS_ID) { this.session.extensions.removeExtension(extension.id); throw new Error(t('agentBrowser.passPackage')) }
      this.phase = 'active'
      await this.create(`${ORIGIN}/popup.html`)
    })()
    try { await this.pending } catch { await this.stop(); throw new Error(t('agentBrowser.passUnavailable')) }
  }
  private async create(url: string) {
    if ((this.phase !== 'active' && this.phase !== 'opening') || !allowed(url) || this.windows.size >= 8) throw new Error(t('agentBrowser.passBusy'))
    const generation = this.generation
    const win = new BrowserWindow({ show: false, width: 780, height: 820, title: 'Proton Pass', paintWhenInitiallyHidden: true,
      webPreferences: { session: this.session, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: true, backgroundThrottling: false, webSecurity: true } })
    this.windows.add(win); this.selected = win
    this.surfaceRevision++
    const wc = win.webContents
    this.shim.addTab(wc, win); this.shim.selectTab(wc)
    wc.setWindowOpenHandler(({ url }) => { if (allowed(url)) void this.create(url).catch(() => undefined); return { action: 'deny' } })
    wc.on('will-navigate', (e, url) => { if (!allowed(url)) e.preventDefault() })
    wc.on('will-redirect', (e, url) => { if (!allowed(url)) e.preventDefault() })
    wc.on('will-frame-navigate', e => { if (!allowed(e.url)) e.preventDefault() })
    wc.on('will-prevent-unload', e => e.preventDefault())
    wc.on('did-navigate', () => { this.surfaceRevision++ })
    wc.on('did-navigate-in-page', () => { this.surfaceRevision++ })
    win.on('focus', () => { if (this.phase === 'active' && this.selected !== win) { this.selected = win; this.surfaceRevision++ } })
    win.on('closed', () => { this.windows.delete(win); if (this.selected === win) { this.selected = undefined; this.surfaceRevision++ } })
    if (!this.remote) win.show()
    await win.loadURL(url).catch(() => undefined)
    if (generation !== this.generation) { if (!win.isDestroyed()) win.destroy(); throw new Error(t('agentBrowser.passBusy')) }
    return win
  }
  select(id: number) {
    const win = [...this.windows].find(w => !w.isDestroyed() && w.webContents.id === id)
    if (!win || this.phase !== 'active') throw new Error(t('agentBrowser.passBusy'))
    this.selected = win
    this.surfaceRevision++
    if (!this.remote) { win.show(); win.focus() }
  }
  async popup() { await this.create(`${ORIGIN}/popup.html`) }
  async clear() {
    // chrome.storage.local is not the page's localStorage. Clear the extension API itself before unload.
    if (this.phase !== 'active') throw new Error(t('agentBrowser.passOpenToClear'))
    const win = await this.create(`${ORIGIN}/popup.html`)
    const ok = await win.webContents.executeJavaScript(`(async () => { const s = Object.getOwnPropertyDescriptor(globalThis.chrome, 'storage')?.value || globalThis.chrome?.storage; if (!s?.local) return false; await s.local.clear(); await s.session?.clear(); await s.sync?.clear(); return true })()`).catch(() => false)
    if (!ok) throw new Error(t('agentBrowser.passClearFailed'))
    await this.stop()
    await this.session.clearStorageData({ origin: ORIGIN })
  }
  /**
   * After `stop`: the Proton web sessions this view started in the profile are ended, the ones that were there are
   * left alone (clearProtonSessions). A view that never got as far as opening made none.
   */
  async endWebSessions() {
    if (!this.webBefore) return
    await clearProtonSessions(this.session, this.webBefore)
    this.webBefore = undefined
    if (this.kept) rmSync(this.kept.file, { force: true })
  }
  /** The whole profile was wiped («Borrar todo su navegador»): nothing of hers nor of the extension's is left to tell apart. */
  wiped() {
    this.webBefore = undefined
    if (this.kept) rmSync(this.kept.file, { force: true })
  }
  async stop() {
    if (this.stopping) return this.stopping
    this.phase = 'closing'; ++this.generation
    this.stopping = (async () => {
      for (const win of this.windows) if (!win.isDestroyed()) win.destroy()
      this.windows.clear(); this.selected = undefined
      this.session.extensions.removeExtension(PASS_ID)
      // A load already dispatched can complete after removeExtension; all closers join it before cleanup.
      const pending = this.pending; this.pending = undefined
      if (pending) await pending.catch(() => undefined)
      this.session.extensions.removeExtension(PASS_ID)
      const copy = this.workingCopy; this.workingCopy = undefined
      // A cleanup failure may leave disposable assets, but must not retain an active profile lock.
      await copy?.dispose().catch(() => undefined)
      this.phase = 'idle'
    })()
    try { await this.stopping } finally { this.stopping = undefined }
  }
}
