import { MARK_BOX, ROOF, TOWER, LIGHT, GALLERY, SHORE } from '../../shared/faro-mark.ts'
// SPDX-License-Identifier: AGPL-3.0-only
// With the additional terms under section 7 of the license in NOTICE.md, at the root of the repository.
import { app, BaseWindow, BrowserWindow, crashReporter, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, safeStorage, screen, session, shell, systemPreferences, Tray, WebContentsView, type MenuItemConstructorOptions, type WebContents, type WebFrameMain } from 'electron'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeSync, type WriteStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import * as originalFs from 'original-fs'
import { pathToFileURL } from 'node:url'
import { ServerProcess, systemLanguages, systemLocale } from './server'
import { configureAppProfile } from './app-profile'
import { LegacyKeychain, SecretVault } from './secret-vault'
import { strongActions } from './strong-actions'
import { CrashBackoff, ownerAuthOutcome, trustedSender, unsafeLaunchArgs } from './launch-guard'
import { agentPartitionDirs, reencryptCookies } from './cookie-crypt'
import { Tailnet } from './tailnet'
import { tailnetSignIn } from './tailnet-login'
import { AgentBrowser } from './agent-browser'
import { KeepAwake, startAtLoginByDefault } from './awake'
import { macAccess, openPane, repairPane } from './mac-access'
import { closeProtectedSetup, protectedSetup } from './protected-setup'
import { paths } from './paths'
import { bootstrapPayload, reloadPages } from './bootstrap'
import { rememberNotNow, shouldAskToMove } from './move-prompt'
import { opensOutside } from './external-link'
import { pageMenu } from './page-menu'
import { watchPlaceForLaunches } from './place-guard'
import { describeRule } from './rule-text'
import { clearStayRunning, inodeOf, isStayRunning, markRefused, markStayRunning, QuitIntent, startupChoice } from './stay-running'
import { checkForUpdates, confirmStarted, displayDuringUpdates, rollBack, rollbackOffer, failedUpdateOffer, recoverFailedUpdate, startUpdater, updateNow, updateState, type UpdateState } from './updater'
import { appBundleOf, leftWhereItLanded } from './update-core'
import { RENDERER_LOG_MAX, RotatingLog } from './server-files'
import { appendFileNoFollow, readPlainFile, writeFileReplacing } from './safe-write'
import { MacNotices } from './notifications'
import { ActualView } from './actual-view'
import { fitOutline, outline, pageScript } from './agent-page'
import { currentLocale, isLang, pickLang, setLanguage, t as tx } from './i18n/index.ts'
import { clientCertificateHandler } from './client-certificate'
import { appLeft, FilesWatch, isSelfCheck, MANIFEST_NAME, recordPlace, verifyManifest, verifyManifestSync, type IntegrityResult } from './integrity'

/** The list of the app's files built into app.asar (integrity.ts); read through Electron's asar support. */
const manifestFile = join(__dirname, MANIFEST_NAME)

/*
 * `Faro --faro-self-check`, with nothing else on the command line: checks the built app's files against that list,
 * prints {ok, mismatches} and exits 0 or 1. First, and synchronously: once this script returns, Electron goes on
 * starting and writes its own state into the data folder (measured). For testing a built copy.
 */
if (app.isPackaged && isSelfCheck(process.argv)) {
  let text: string | undefined
  try {
    text = readFileSync(manifestFile, 'utf8')
  } catch {}
  const r = verifyManifestSync(process.resourcesPath, text, originalFs)
  try {
    writeSync(1, `${JSON.stringify(r)}\n`)
  } catch {}
  process.exit(r.ok ? 0 : 1)
}

// Her language before anything is said (menus, dialogs): the one last seen, else the Mac's (followLanguage below).
configureAppProfile(app)
try {
  // Local-only native crash dumps for post-mortem diagnosis; never uploaded anywhere.
  crashReporter.start({ submitURL: '', uploadToServer: false, compress: true })
} catch {}
const LANG_FILE = join(app.getPath('userData'), 'language.json')
/** The language last seen, so the first menu is already right; else the Mac's own. */
function startLanguage() {
  try {
    const saved = JSON.parse(readPlainFile(LANG_FILE) ?? '') as { lang?: unknown; locale?: string }
    if (isLang(saved.lang)) return void setLanguage(saved.lang, saved.locale)
  } catch {
    /* first start */
  }
  setLanguage(pickLang(systemLanguages()), systemLocale())
}
startLanguage()

/*
 * Faro for macOS. The app owns three long-lived pieces:
 *   - the Faro server (agents, memory, gate), restarted if it ever dies;
 *   - the embedded Tailscale node, so the iPhone reaches this Mac privately from anywhere;
 *   - the agents' browser.
 * Closing the window keeps Faro alive in the menu bar; agents keep working. Quit from the menu bar.
 *
 * It behaves like a Mac app: a Spanish menu bar whose commands reach the page over one channel
 * (`faro:command`), a menu-bar icon that counts what needs the person, a Spotlight-like panel on ⌥Space,
 * native context menus, and a window that remembers where it was.
 */


/*
 * The packaged app starts the way Finder, the Dock, login and its own updater start it: with no switches. A switch
 * here (--remote-debugging-port, --inspect, --renderer-cmd-prefix, --proxy-server…) can only come from something
 * else on the Mac trying to drive Faro, read its tokens or run code with its permissions: Faro says so and does not
 * start. (The fuses in assemble-mac.sh already turn off ELECTRON_RUN_AS_NODE, NODE_OPTIONS and --inspect.)
 */
const refusedArgs = app.isPackaged ? unsafeLaunchArgs(process.argv) : []
if (refusedArgs.length) {
  try {
    mkdirSync(join(app.getPath('userData'), 'logs'), { recursive: true })
    new RotatingLog(join(app.getPath('userData'), 'logs', 'launch.log'), RENDERER_LOG_MAX).write(
      `${new Date().toISOString()} refused to start with: ${refusedArgs.map((a) => a.split('=')[0]).join(' ')}\n`,
    )
  } catch {}
  dialog.showErrorBox(tx('main.faroNoSeAbrio'), tx('main.alguienIntentoAbrirFaroCon'))
  app.exit(1)
}
const primary = refusedArgs.length === 0 && app.requestSingleInstanceLock()
if (!primary) app.quit()

/*
 * Faro's secrets live in the main process: one file encrypted with Faro's Keychain key (safeStorage, whose key only
 * Faro's signed code reads without a prompt). The server asks for them over its IPC channel. The old items that
 * /usr/bin/security created (readable by any program) move in once and are deleted (secret-vault.ts).
 */
const vault = new SecretVault({
  file: join(app.getPath('userData'), 'secrets.enc'),
  plaintextFile: app.isPackaged ? join(app.getPath('userData'), 'secrets.dev.json') : undefined,
  onPlaintextPending: () => notices.show(tx('main.secretosDesarrolloTitulo'), tx('main.secretosDesarrolloCuerpo'), { id: 'secrets-development' }),
  cipher: {
    available: () => safeStorage.isAsyncEncryptionAvailable(),
    encrypt: (plain) => safeStorage.encryptStringAsync(plain),
    decrypt: async (data) => {
      const r = await safeStorage.decryptStringAsync(data)
      return { text: r.result, stale: r.shouldReEncrypt }
    },
  },
  legacy: process.platform === 'darwin' ? new LegacyKeychain() : undefined,
  log: (m) => serverLog(m),
  // Her keys and Cofre are out of Faro's reach until the store opens again: she is told, not left to find empty fields.
  onUnreadable: () => notices.show(tx('main.secretosApartadosTitulo'), tx('main.secretosApartadosCuerpo'), { id: 'secrets-unreadable' }),
})
/** Secrets only for the packaged app; in development the server keeps a plain file (FARO_SECRETS=file). */
const server = new ServerProcess(app.isPackaged ? vault : undefined)

/** A line in the server's log, from the desktop (secrets, cookies): never a value. */
function serverLog(m: string) {
  try {
    mkdirSync(join(paths.data(), 'logs'), { recursive: true })
    appendFileNoFollow(join(paths.data(), 'logs', 'server.log'), `[desktop] ${new Date().toISOString()} ${m}\n`, 0o600)
  } catch {}
}
/** Which folders were the bundle when Faro opened (integrity.ts, recordPlace): every helper is launched from there. */
const place = app.isPackaged ? recordPlace(process.resourcesPath, originalFs) : { same: () => true, record: () => undefined }
/** The executable's inode as Faro opened, before any check can see a swap: the refusal record names this copy, not whatever is at the path later (stay-running.ts, markRefused). */
const launchedExec = (app.isPackaged ? inodeOf(process.execPath) : undefined) ?? null
// What main launches from the bundle itself (macctl, the lock setup's helpers) asks the same question first (place-guard.ts).
watchPlaceForLaunches(() => place.same(), () => files.changedNow())
const tailnet = new Tailnet(server.port, server.proxyKey, () => place.same())
let browser: AgentBrowser | undefined
/** Holds off system sleep while an agent works (awake.ts). */
let keepAwake: KeepAwake | undefined
let win: BrowserWindow | undefined
let quick: BrowserWindow | undefined
let tray: Tray | undefined
let quitting = false
/** Until the app's files are known to be the ones it was built with (whenReady, `files`), no window opens. */
let filesIntact = !app.isPackaged
/** The list as app.asar held it when Electron opened it (checked against Info.plist then): read once. */
let manifestText: Promise<string | undefined> | undefined
/**
 * The packaged app's files against that list (integrity.ts): checked before the server starts or the page loads,
 * then watched while Faro runs, and checked again before a server that died starts again. Development checks nothing.
 * The app moved or deleted as a whole is not a change (integrity.ts, appLeft): it is written down and Faro goes on.
 */
const files = new FilesWatch(
  async () => {
    if (!app.isPackaged) return { ok: true, mismatches: [] }
    const r = await verifyManifest(process.resourcesPath, await (manifestText ??= readFile(manifestFile, 'utf8').catch(() => undefined)), originalFs)
    // The same files in another copy of the bundle (swapped by renames, which the watch does not see) are not Faro's.
    return r.ok && !place.same() ? { ok: false, mismatches: ['Faro.app'] } : r
  },
  refuseChangedFiles,
  undefined,
  {
    test: (r) => appLeft({ resources: process.resourcesPath, exec: process.execPath }, r, originalFs),
    seen: () => serverLog(`la app ya no está donde se abrió (${appBundleOf(process.execPath) ?? process.resourcesPath}): se movió o se borró; Faro sigue con lo que ya tiene en marcha`),
  },
)

/**
 * Faro's page loads from those files: at once when nothing changed under them since the last check, else after it.
 * If the app left its place meanwhile nothing can load, and Faro says why (appMoved) instead of a blank window.
 */
function afterFilesChecked(load: () => void) {
  files.afterSettled(load, appMoved)
}

/** What the menus show; the page reports agents and sidebar state, the server the rest. */
const shellState = { agents: [] as { id: string; name: string }[], inChat: false }
/** Pending approvals: things that need the person. */
let attention = 0
let paused = false
/** A newer Faro on offer (updater.ts): the menu-bar icon's menu says so. */
let updateOffer: string | undefined

// ── Main window ──────────────────────────────────────────────────────────────

const windowFile = () => join(paths.data(), 'window.json')

/** Last size and place of the window, if a display still shows its title bar (a monitor may be gone). */
function savedBounds(): { x: number; y: number; width: number; height: number; maximized: boolean } | undefined {
  try {
    const b = JSON.parse(readPlainFile(windowFile()) ?? '')
    if (![b.x, b.y, b.width, b.height].every((n) => Number.isFinite(n))) return undefined
    const onScreen = screen.getAllDisplays().some(({ workArea: a }) => b.x < a.x + a.width - 80 && b.x + b.width > a.x + 80 && b.y >= a.y - 8 && b.y < a.y + a.height - 40)
    if (!onScreen) return undefined
    return { x: Math.round(b.x), y: Math.round(b.y), width: Math.max(760, Math.round(b.width)), height: Math.max(560, Math.round(b.height)), maximized: !!b.maximized }
  } catch {
    return undefined
  }
}

let saveTimer: NodeJS.Timeout | undefined
function saveBounds(now = false) {
  clearTimeout(saveTimer)
  const write = () => {
    if (!win || win.isDestroyed() || win.isFullScreen() || win.isMinimized()) return
    try {
      // While Actual's view sits beside it, Faro is moved and narrowed for a moment: its own place is kept instead.
      const resting = actualView.restingBounds()
      writeFileReplacing(windowFile(), JSON.stringify(resting ? { ...resting, maximized: false } : { ...win.getNormalBounds(), maximized: win.isMaximized() }))
    } catch {}
  }
  if (now) write()
  else saveTimer = setTimeout(write, 400)
}

let rlog: RotatingLog | undefined
function logRenderer(wc: WebContents, name: string) {
  // Capped and rotated like the server's (server-files.ts); «Borrar todo» empties it.
  rlog ??= new RotatingLog(join(paths.data(), 'logs', 'renderer.log'), RENDERER_LOG_MAX)
  wc.on('console-message', (e: any) => {
    if (e.level === 'error' || e.level === 'warning') rlog?.write(`[${new Date().toISOString()}] ${name} ${e.level}: ${e.message}\n`)
  })
  wc.on('render-process-gone', (_e, d) => rlog?.write(`[${new Date().toISOString()}] ${name} renderer gone: ${d.reason}\n`))
}

/**
 * When a window's page dies (out of memory, a GPU crash) it is reloaded, soon and then more slowly; if it keeps
 * dying the window is let go, and the next «Abrir Faro» (or ⌥Space) builds a fresh one. Without this the window
 * stayed blank until Faro was quit.
 */
function recoverRenderer(w: BrowserWindow) {
  const backoff = new CrashBackoff()
  w.webContents.on('render-process-gone', (_e, d) => {
    if (d.reason === 'clean-exit' || quitting || w.isDestroyed()) return
    const wait = backoff.next()
    if (wait === null) return w.destroy()
    // The page is read from disk again: its files are checked during the wait. If the app left its place, it cannot
    // be, and Faro says so (appMoved) instead of leaving the window blank.
    const checked = files.checkNow()
    setTimeout(() => {
      void checked.then((ok) =>
        files.follow(
          ok,
          () =>
            afterFilesChecked(() => {
              if (!w.isDestroyed() && !quitting) w.webContents.reload()
            }),
          appMoved,
        ),
      )
    }, wait)
  })
}

/**
 * A Faro window only ever shows Faro's own page (and, when `hash` is given, only that view of it): a dropped
 * file or a link cannot replace it. Links open in the person's browser, never inside the app.
 */
function lockToUi(wc: WebContents, hash?: string) {
  const allowed = (url: string) => {
    const [base, h = ''] = url.split('#')
    return base === uiUrl().split('#')[0] && (hash === undefined || h === hash)
  }
  wc.setWindowOpenHandler(({ url }) => {
    if (opensOutside(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  wc.on('will-navigate', (e, url) => {
    if (allowed(url)) return
    e.preventDefault()
    if (opensOutside(url)) void shell.openExternal(url)
  })
  wc.on('will-redirect', (e, url) => {
    if (!allowed(url)) e.preventDefault()
  })
}

/** Behind the page, before it paints and while it loads: the page's own paper (`--paper` in ui/src/styles/tokens.css), light or dark. */
function paperColor() {
  return nativeTheme.shouldUseDarkColors ? '#0B0C0D' : '#FAF9F6'
}

/** Apariencia (Ajustes › Tú): the page sends it; it is kept here too so the window opens in it, with no flash. */
const appearanceFile = () => join(paths.data(), 'appearance.json')
function savedAppearance(): 'system' | 'light' | 'dark' {
  try {
    const v = JSON.parse(readPlainFile(appearanceFile()) ?? '')?.theme
    return v === 'light' || v === 'dark' || v === 'system' ? v : 'dark'
  } catch {
    return 'dark'
  }
}

let paperFollows = false

function createWindow() {
  if (!paperFollows) {
    paperFollows = true
    nativeTheme.on('updated', () => {
      if (win && !win.isDestroyed()) win.setBackgroundColor(paperColor())
    })
  }
  const saved = savedBounds()
  win = new BrowserWindow({
    width: saved?.width ?? 1240,
    height: saved?.height ?? 820,
    ...(saved ? { x: saved.x, y: saved.y } : {}),
    minWidth: 760,
    minHeight: 560,
    title: 'Faro',
    titleBarStyle: 'hiddenInset',
    // The traffic lights on the middle line of the page's top bar.
    trafficLightPosition: { x: 22, y: 22 },
    backgroundColor: paperColor(),
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
    },
  })
  shellReady = false
  win.once('ready-to-show', () => {
    if (saved?.maximized) win?.maximize()
    win?.show()
  })
  // The window may use the microphone (push-to-talk) and nothing else. Same session as the quick panel.
  win.webContents.session.setPermissionRequestHandler((_wc, permission, cb, details: any) => cb(permission === 'media' && (details?.mediaTypes ?? ['audio']).every((t: string) => t === 'audio')))
  win.webContents.session.setPermissionCheckHandler((_wc, permission, _origin, details: any) => permission === 'media' && (!details?.mediaType || details.mediaType === 'audio'))
  logRenderer(win.webContents, 'main')
  recoverRenderer(win)
  lockToUi(win.webContents)
  // A reload loses the page's command listener until it subscribes again.
  win.webContents.on('did-start-loading', () => (shellReady = false))
  const w = win
  afterFilesChecked(() => {
    if (!w.isDestroyed()) void w.loadURL(uiUrl())
  })
  win.on('resize', () => saveBounds())
  win.on('move', () => saveBounds())
  // ⌥Space belongs to push-to-talk while Faro's window is in front; the quick panel gets it everywhere else.
  win.on('focus', unregisterQuickShortcut)
  win.on('blur', registerQuickShortcut)
  win.on('hide', registerQuickShortcut)
  win.on('close', (e) => {
    saveBounds(true)
    if (!quitting) {
      e.preventDefault()
      win?.hide()
      if (process.platform === 'darwin') app.dock?.hide()
    }
  })
}

/** Faro's own page. FARO_UI_DEV (a Vite dev server) is for development only: the app never loads another page. */
function uiUrl() {
  const own = pathToFileURL(paths.ui()).href
  if (app.isPackaged || !process.env.FARO_UI_DEV) return own
  // As the page itself has it («http://localhost:5174» is «http://localhost:5174/» once loaded): lockToUi compares
  // addresses, and with the bare origin the page's own reload (a change of language) was taken for another page.
  try {
    return new URL(process.env.FARO_UI_DEV).href
  } catch {
    return own
  }
}

type IpcEvent = { sender: WebContents; senderFrame: WebFrameMain | null }
const live = (w?: BrowserWindow) => (w && !w.isDestroyed() ? w.webContents : undefined)

/** Only Faro's own window (its top frame) may ask for sensitive things (Touch ID decisions, rules, menus). */
function isAppWindow(e: IpcEvent) {
  return trustedSender(e.sender, e.senderFrame, [live(win)])
}

function isQuickPanel(e: IpcEvent) {
  return trustedSender(e.sender, e.senderFrame, [live(quick)])
}

/** Faro's page in either of its windows (the main window or the ⌥Space panel). */
function isFaroPage(e: IpcEvent) {
  return trustedSender(e.sender, e.senderFrame, [live(win), live(quick)])
}

function revealWindow() {
  if (!filesIntact) return
  if (process.platform === 'darwin') void app.dock?.show().then(refreshTray)
  if (!win || win.isDestroyed()) createWindow()
  else {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }
}

/** Opens the window; when something needs the person, it opens on Hoy. */
function showWindow() {
  revealWindow()
  void refreshAttention().then((n) => {
    if (n > 0) sendCommand('go', 'today')
  })
}

// ── Commands to the page ─────────────────────────────────────────────────────

type Command = { command: string; arg?: unknown }
/** Set once the page listens; commands sent before that (a menu click while it loads) wait here. */
let shellReady = false
let queued: Command[] = []

function sendCommand(command: string, arg?: unknown) {
  const c: Command = { command, arg }
  if (win && !win.isDestroyed() && shellReady) win.webContents.send('faro:command', c)
  else queued = [...queued.slice(-9), c]
}

/** A menu or tray action for the page: the window comes forward and the page does it. */
function toMain(command: string, arg?: unknown) {
  revealWindow()
  sendCommand(command, arg)
}

// ── Menu bar ─────────────────────────────────────────────────────────────────

function buildMenu() {
  const go = (where: string) => () => toMain('go', where)
  const agents: MenuItemConstructorOptions[] = shellState.agents.length > 1
    ? shellState.agents.slice(0, 9).map((a, i) => ({ label: a.name, accelerator: `Alt+CmdOrCtrl+${i + 1}`, click: () => toMain('go', `agent:${a.id}`) }))
    : []
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'Faro',
      submenu: [
        { role: 'about', label: tx('main.acercaDeFaro') },
        { label: tx('main.buscarActualizaciones'), click: () => openUpdates(true) },
        { type: 'separator' },
        { label: tx('main.ajustes'), accelerator: 'CmdOrCtrl+,', click: go('settings') },
        { type: 'separator' },
        { label: paused ? tx('main.reanudarFaro') : tx('main.pausarFaro'), accelerator: 'Alt+Shift+P', click: () => void togglePause() },
        { type: 'separator' },
        { role: 'services', label: tx('main.servicios') },
        { type: 'separator' },
        { role: 'hide', label: tx('main.ocultarFaro') },
        { role: 'hideOthers', label: tx('main.ocultarOtros') },
        { role: 'unhide', label: tx('main.mostrarTodo') },
        { type: 'separator' },
        // Not role 'quit': a deliberate quit must remove the «stay-running» marker before the app goes (stay-running.ts).
        { label: tx('main.salirDeFaro'), accelerator: 'CmdOrCtrl+Q', click: quitDeliberately },
      ],
    },
    {
      label: tx('main.archivo'),
      submenu: [
        { label: tx('main.nuevaConversacion'), accelerator: 'CmdOrCtrl+N', click: () => toMain('newConversation') },
        { label: tx('main.nuevaDeIncognito'), accelerator: 'Shift+CmdOrCtrl+N', click: () => toMain('newIncognito') },
        { type: 'separator' },
        { label: tx('main.preguntarAFaro'), accelerator: quickPreferred ?? undefined, registerAccelerator: false, click: showQuick },
        { type: 'separator' },
        { role: 'close', label: tx('main.cerrarVentana') },
      ],
    },
    {
      label: tx('main.edicion'),
      submenu: [
        { role: 'undo', label: tx('main.deshacer') },
        { role: 'redo', label: tx('main.rehacer') },
        { type: 'separator' },
        { role: 'cut', label: tx('main.cortar') },
        { role: 'copy', label: tx('main.copiar') },
        { role: 'paste', label: tx('main.pegar') },
        { role: 'pasteAndMatchStyle', label: tx('main.pegarConElMismoEstilo') },
        { role: 'selectAll', label: tx('main.seleccionarTodo') },
      ],
    },
    {
      label: tx('main.ver'),
      submenu: [
        // The three places of the interface, in its own order.
        { label: tx('main.bitacora'), accelerator: 'CmdOrCtrl+1', click: go('bitacora') },
        { label: 'Faro', accelerator: 'CmdOrCtrl+2', click: go('faro') },
        { label: tx('main.finanzas'), accelerator: 'CmdOrCtrl+3', click: go('finanzas') },
        ...(agents.length ? [{ type: 'separator' } as const, ...agents] : []),
        { type: 'separator' },
        { role: 'togglefullscreen', label: tx('main.pantallaCompleta') },
        ...(paths.dev ? [{ type: 'separator' } as const, { role: 'reload', label: tx('main.recargar') } as const, { role: 'toggleDevTools', label: tx('main.herramientasDeDesarrollo') } as const] : []),
      ],
    },
    {
      label: tx('main.agente'),
      submenu: [
        { label: tx('main.detener'), accelerator: 'CmdOrCtrl+.', enabled: shellState.inChat, click: () => toMain('stop') },
        { label: tx('main.conversaciones'), accelerator: 'CmdOrCtrl+Y', enabled: shellState.inChat, click: () => toMain('history') },
      ],
    },
    {
      label: tx('main.ventana'),
      role: 'windowMenu',
      submenu: [{ role: 'minimize', label: tx('main.minimizar') }, { role: 'zoom', label: 'Zoom' }, { type: 'separator' }, { role: 'front', label: tx('main.traerTodoAlFrente') }],
    },
    {
      label: tx('main.ayuda'),
      role: 'help',
      submenu: [
        { label: tx('main.mostrarLosRegistrosDeFaro'), click: () => void shell.openPath(join(paths.data(), 'logs')) },
      ],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

// ── Menu-bar icon ────────────────────────────────────────────────────────────

/** Monochrome template at the menu bar's two backing scales. */
async function trayIcon() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${MARK_BOX}" width="36" height="36"><path d="${ROOF} ${TOWER} ${GALLERY} ${SHORE} ${LIGHT}"/></svg>`
  const raster = (px: number) =>
    `new Promise(r => { const i = new Image(); i.onload = () => { const c = document.createElement('canvas'); c.width = ${px}; c.height = ${px}; c.getContext('2d').drawImage(i, 0, 0, ${px}, ${px}); r(c.toDataURL('image/png')) }; i.src = 'data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}' })`
  const helper = new BrowserWindow({ show: false, width: 64, height: 64, webPreferences: { offscreen: true } })
  const urls: string[] = await helper.webContents
    .loadURL('about:blank')
    .then(async () => [await helper.webContents.executeJavaScript(raster(18)), await helper.webContents.executeJavaScript(raster(36))])
    .catch(() => [])
  helper.destroy()
  const img = nativeImage.createEmpty()
  if (urls.length === 2) {
    img.addRepresentation({ scaleFactor: 1, dataURL: urls[0] })
    img.addRepresentation({ scaleFactor: 2, dataURL: urls[1] })
  }
  img.setTemplateImage(true)
  return img
}

const needsYou = (n: number) => tx('main.nCosasTeNecesitan', { n })
const unseenText = (n: number) => tx('main.nAvisosSinVer', { n })

function refreshTray() {
  // The same number as the iPhone's icon: pending approvals plus notices nobody has seen (see Notifications).
  const count = Math.max(attention, unseen)
  const notices = count - attention
  if (process.platform === 'darwin') app.setBadgeCount(count)
  if (!tray) return
  tray.setTitle(count > 0 ? String(count) : '', { fontType: 'monospacedDigit' })
  tray.setToolTip(paused ? tx('main.faroEnPausa') : attention > 0 ? tx('main.faroNeedsyou', { needsYou: needsYou(attention) }) : notices > 0 ? tx('main.faroUnseentext', { unseenText: unseenText(notices) }) : 'Faro')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      ...(attention > 0 ? [{ label: needsYou(attention), click: () => toMain('go', 'today') }, { type: 'separator' } as const] : []),
      ...(attention === 0 && notices > 0 ? [{ label: unseenText(notices), click: () => toMain('go', 'today') }, { type: 'separator' } as const] : []),
      ...(paused ? [{ label: tx('main.faroEstaEnPausa'), enabled: false }] : []),
      ...(updateOffer ? [{ label: tx('main.actualizarFaroALaUpdateoffer', { updateOffer }), click: () => openUpdates(false) }, { type: 'separator' } as const] : []),
      { label: tx('main.abrirFaro'), click: () => showWindow() },
      { label: tx('main.preguntarAFaro'), accelerator: quickPreferred ?? undefined, registerAccelerator: false, click: showQuick },
      { type: 'separator' },
      { label: paused ? tx('main.reanudarFaro') : tx('main.pausarFaro'), click: () => void togglePause() },
      { label: tx('main.abrirAlIniciarSesion'), type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: () => { app.setLoginItemSettings({ openAtLogin: !app.getLoginItemSettings().openAtLogin }); refreshTray() } },
      { type: 'separator' },
      { label: tx('main.salirDeFaroLosAgentesSe'), click: quitDeliberately },
    ]),
  )
}

async function createTray() {
  tray = new Tray(await trayIcon())
  refreshTray()
  tray.on('click', () => showWindow())
}

let attentionPoll = 0
let attentionTimer: NodeJS.Timeout | undefined

/** A window can wake with old counts. Read the base once per burst of changes. */
function refreshAttentionSoon() {
  if (attentionTimer) return
  attentionPoll++
  attentionTimer = setTimeout(() => {
    attentionTimer = undefined
    void refreshAttention()
  }, 120)
}

/** Refresh the Dock and menu bar even when the renderer is asleep or the window is closed. */
async function refreshAttention(): Promise<number> {
  const poll = ++attentionPoll
  try {
    const summary = await server.call('GET', '/api/notifications/summary')
    if (poll === attentionPoll && Array.isArray(summary?.approvals) && Number.isSafeInteger(summary.badge) && summary.badge >= 0) {
      const pending = summary.approvals.length
      if (attention !== pending || unseen !== summary.badge) {
        attention = pending
        unseen = summary.badge
        refreshTray()
      }
    }
  } catch {}
  return attention
}

async function refreshPaused() {
  try {
    const s = await server.call('GET', '/api/state')
    setPausedState(!!s?.settings?.paused)
  } catch {}
}

function setPausedState(p: boolean) {
  if (p === paused) return
  paused = p
  refreshTray()
  buildMenu()
}

/** Pause or resume every agent. Throws when the server cannot (an older server answers 404). */
async function setPaused(next: boolean) {
  await server.call('POST', '/api/pause', { paused: next })
  setPausedState(next)
}

/** From the menu bar or the tray: the page hears about it too, so it can say so. */
async function togglePause() {
  const next = !paused
  try {
    await setPaused(next)
    sendCommand('paused', next)
  } catch (e: any) {
    new Notification({ title: next ? tx('main.noPudePausarFaro') : tx('main.noPudeReanudarFaro'), body: /no encontrado|404/i.test(e?.message ?? '') ? tx('main.estaVersionDeFaroTodaviaNo') : (e?.message ?? '') }).show()
  }
}

let pollTimer: NodeJS.Timeout | undefined
function startPolling() {
  let n = 0
  void refreshAttention()
  void refreshPaused()
  pollTimer = setInterval(() => {
    void refreshAttention()
    if (++n % 4 === 0) void refreshPaused()
  }, 15_000)
}

// ── Notifications ────────────────────────────────────────────────────────────

/*
 * Faro's notices on the Mac are decided here, in the main process (notifications.ts): it follows the server's events
 * itself, so a notice arrives with the window open, behind, on another Space or closed to the menu bar, and even
 * while the page reloads. The page shows its own banner when the window is in front, tells this process what it
 * shows (so a notice about the conversation she is reading stays quiet), and can still post its own notices (an
 * update, «Tu respuesta va en camino»). Server events refresh the Dock and menu bar even with the window closed.
 */
const notices = new MacNotices({
  electron: { Notification, powerMonitor },
  dial: (path) => server.dial(path),
  call: (method, path, body) => server.call(method, path, body),
  ready: () => server.isUp,
  token: () => server.adminToken,
  window: () => win,
  pageReady: () => shellReady,
  reveal: () => revealWindow(),
  command: (name, arg) => sendCommand(name, arg),
  proof: () => (process.platform === 'darwin' && systemPreferences.canPromptTouchID() ? 'Touch ID' : tx('main.tuContrasenaDelMac')),
  dataDir: paths.data(),
  addon: paths.noticesAddon(),
  log: (m) => serverLog(m),
  settingsChanged: () => void followLanguage(),
  attentionChanged: refreshAttentionSoon,
})

// ── Her language (Ajustes › Tú › Idioma): the menu, the menu-bar icon, dialogs and notices say it too ──


/** The server's answer: remembered, and when it changes the menu and the tray are rebuilt in it. */
async function followLanguage() {
  const s = await server.call('GET', '/api/settings').catch(() => undefined)
  if (!s || !isLang(s.lang)) return
  const changed = setLanguage(s.lang, s.locale)
  try {
    writeFileReplacing(LANG_FILE, JSON.stringify({ lang: s.lang, locale: s.locale }))
  } catch {
    /* only a cache */
  }
  if (changed) {
    buildMenu()
    refreshTray()
  }
}

/** Pending approvals plus unseen notices in the last accepted server summary. */
let unseen = 0

// ── Quick panel (⌥Space) ─────────────────────────────────────────────────────

const QUICK_W = 640
const QUICK_H = 88
const QUICK_TALL = 420
const QUICK_KEYS = ['Alt+Space', 'Control+Alt+Space']
/** The shortcut the person knows (the first one macOS let Faro have); registered only while it is needed. */
let quickPreferred: string | null = null
let quickRegistered: string | null = null

function reducedMotion() {
  try {
    return systemPreferences.getAnimationSettings().prefersReducedMotion
  } catch {
    return false
  }
}

/**
 * A Spotlight-like panel: frameless, floating over every Space (full-screen apps included), hidden when it
 * loses focus. As an NSPanel it takes the keyboard without bringing Faro forward, so the app the person was
 * using stays in front (and an agent can read it). It shows the same page as the window, on its `#quick` view.
 */
function createQuick() {
  quick = new BrowserWindow({
    width: QUICK_W,
    height: QUICK_H,
    show: false,
    frame: false,
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hiddenInMissionControl: true,
    alwaysOnTop: true,
    hasShadow: true,
    roundedCorners: true,
    vibrancy: 'popover',
    visualEffectState: 'active',
    backgroundColor: '#00000000',
    title: tx('main.preguntarAFaro2'),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
    },
  })
  quick.setAlwaysOnTop(true, 'floating')
  quick.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  logRenderer(quick.webContents, 'quick')
  recoverRenderer(quick)
  lockToUi(quick.webContents, 'quick')
  quick.on('blur', () => {
    if (!quick?.webContents.isDevToolsOpened()) quick?.hide()
  })
  quick.on('closed', () => (quick = undefined))
  const q = quick
  afterFilesChecked(() => {
    if (!q.isDestroyed()) void q.loadURL(`${uiUrl().split('#')[0]}#quick`)
  })
}

function showQuick() {
  if (!filesIntact) return
  if (!quick || quick.isDestroyed()) createQuick()
  const q = quick!
  // Centered on the screen with the pointer, its compact bar at 30 % of the height.
  const { workArea: a } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const height = q.getBounds().height
  const top = Math.round(a.y + a.height * 0.3 - QUICK_H / 2)
  q.setBounds({ x: Math.round(a.x + (a.width - QUICK_W) / 2), y: Math.max(a.y, Math.min(top, a.y + a.height - height - 12)), width: QUICK_W, height })
  q.show()
  q.focus()
  q.webContents.send('faro:quickShown')
}

function toggleQuick() {
  if (quick && !quick.isDestroyed() && quick.isVisible() && quick.isFocused()) quick.hide()
  else showQuick()
}

function registerQuickShortcut() {
  if (quickRegistered || quitting || !app.isReady()) return
  if (win && !win.isDestroyed() && win.isFocused()) return
  const before = quickPreferred
  for (const key of [...new Set([quickPreferred, ...QUICK_KEYS].filter((k): k is string => !!k))]) {
    let ok = false
    try {
      ok = globalShortcut.register(key, toggleQuick)
    } catch {}
    if (ok) {
      quickRegistered = key
      quickPreferred = key
      break
    }
  }
  if (quickPreferred !== before) {
    refreshTray()
    buildMenu()
  }
}

function unregisterQuickShortcut() {
  if (!quickRegistered) return
  globalShortcut.unregister(quickRegistered)
  quickRegistered = null
}

/**
 * Tailscale sign-in: the node's one-time login link opens in her own browser (tailnet-login.ts: Google refuses a
 * sign-in inside an app's window), and she is told once the node is running. The person never has to install or
 * open the Tailscale app.
 */
/** Where earlier versions kept that sign-in on disk, in plain text: removed at startup, before anything opens it. */
function forgetOldTailnetLogin() {
  try {
    rmSync(join(paths.data(), 'Partitions', 'faro-tailscale'), { recursive: true, force: true })
  } catch {}
}
const openTailnetLogin = tailnetSignIn({
  authURL: () => tailnet.status.authURL,
  openExternal: (url) => (opensOutside(url) ? shell.openExternal(url) : undefined),
  onChange: (fn) => tailnet.onChange(fn),
  ready: () => new Notification({ title: tx('main.redPrivadaLista'), body: tx('main.tuIphoneYaPuedeLlegarAEsta') }).show(),
})

// ── Actual inside Faro (actual-view.ts) ──────────────────────────────────────

/**
 * Actual Budget beside the chat, signed in through the server over IPC. The server opens it for an agent (actual_open)
 * and reads or points at it.
 */
const actualView = new ActualView({
  electron: { BaseWindow, WebContentsView, screen, shell, session },
  page: { pageScript, outline, fitOutline },
  parent: () => (win && !win.isDestroyed() ? win : undefined),
  session: () => server.actualSession(),
  done: (conversationId) => server.tellActual({ type: 'actual.done', conversationId }),
  closed: () => server.tellActual({ type: 'actual.closed' }),
  log: (m) => serverLog(`actual: ${m}`),
})

server.onActual(async (m) => {
  if (m.type === 'actual.close') return actualView.close(false)
  if (m.type === 'actual.screen') return actualView.screen()
  if (m.type === 'actual.point') return actualView.point(String(m.target ?? ''), typeof m.step === 'string' ? m.step : undefined)
  // actual.open: the window comes forward first, so the view lands beside it.
  revealWindow()
  return actualView.open({ place: m.place, step: m.step, conversationId: m.conversationId })
})

/**
 * The person proves she is at this Mac before a sensitive action; only then does the strong token go to the server.
 * Touch ID when the Mac can prompt for it. Otherwise (a Mac mini without a Touch ID keyboard, the keyboard off,
 * Screen Sharing) macOS's owner authentication through native/auth: Touch ID, an Apple Watch or the login password,
 * in one system prompt. Never a plain OK/Cancel dialog, which anyone at the Mac, or any app allowed to click for the
 * person, could answer. One confirmation at a time.
 */
let confirming = false
async function strongConfirm(reason: string): Promise<void> {
  if (confirming) throw new Error(tx('main.yaHayUnaConfirmacionAbierta'))
  confirming = true
  try {
    if (process.platform !== 'darwin') throw new Error(tx('main.confirmaDesdeElIphoneConFace'))
    if (systemPreferences.canPromptTouchID()) return await systemPreferences.promptTouchID(reason)
    await ownerAuth(reason)
  } finally {
    confirming = false
  }
}

/** native/auth (faro-auth): LocalAuthentication's deviceOwnerAuthentication. Only its exit 0 with {"ok":true} counts. */
function ownerAuth(reason: string): Promise<void> {
  const helper = paths.authHelper()
  if (!place.same()) return Promise.reject(new Error(tx('main.faltaElAyudanteDe')))
  if (!existsSync(helper)) return Promise.reject(new Error(tx('main.faltaElAyudanteDe')))
  return new Promise((resolve, reject) => {
    const env = { PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '', LANG: process.env.LANG ?? 'es_ES.UTF-8' }
    const child = spawn(helper, ['confirm', '--reason', reason.slice(0, 300)], { stdio: ['ignore', 'pipe', 'ignore'], env })
    let out = ''
    child.stdout?.on('data', (d) => {
      if (out.length < 4096) out += String(d)
    })
    // The helper gives up on its own after three minutes; this is only a backstop.
    const timer = setTimeout(() => child.kill('SIGTERM'), 200_000)
    child.on('error', () => {
      clearTimeout(timer)
      reject(new Error('No se pudo confirmar que eres tú'))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const r = ownerAuthOutcome(code, out)
      if (r.ok) resolve()
      else reject(new Error(r.message))
    })
  })
}

// ── Updates ──────────────────────────────────────────────────────────────────────────────────────────────

/** Ajustes › Estado (where updates show), optionally checking right away (Faro › Buscar actualizaciones…). */
function openUpdates(check: boolean) {
  toMain('go', 'settings:actualizaciones')
  if (check) void checkForUpdates(true)
}

/** Every update state goes to the page; the menu-bar icon's menu offers a version the page would announce. */
function onUpdateState(s: UpdateState) {
  // «restarting»: Faro quits in a moment for the update helper to swap the app (an update or going back). Not her quit.
  if (s.status === 'restarting') quitIntent.expected()
  if (win && !win.isDestroyed()) win.webContents.send('faro:updates', s)
  const offer = s.status === 'available' && !s.failedBefore ? s.available?.version : undefined
  if (offer !== updateOffer) {
    updateOffer = offer
    refreshTray()
  }
}

function registerIpc() {
  // The window and the quick panel show Faro's own page and get the admin token; nothing else does.
  ipcMain.on('faro:bootstrap', (e) => {
    // strongProof: what strongConfirm will ask for, so the page names it («Touch ID» or «tu contraseña del Mac»).
    const strongProof = process.platform === 'darwin' && systemPreferences.canPromptTouchID() ? 'touchid' : 'password'
    // The Mac's region locale (i18n, C9: «Idioma: Como tu Mac»), only a tag.
    e.returnValue = isFaroPage(e) ? bootstrapPayload({ url: server.url, token: server.adminToken, up: server.isUp, strongProof, locale: systemLocale() }) : null
  })
  const strong = strongActions({ confirm: strongConfirm, call: (method, path, body, isStrong) => server.call(method, path, body, isStrong), describeRule, locale: () => currentLocale() })
  ipcMain.handle('faro:decideStrong', async (e, approvalId: string, decision: string, rule?: any) => {
    if (!isAppWindow(e)) throw new Error('No permitido')
    return strong.decide(approvalId, decision, rule)
  })
  ipcMain.handle('faro:setAutonomyStrong', async (e, mode: unknown) => {
    if (!isAppWindow(e)) throw new Error('No permitido')
    return strong.setAutonomy(mode)
  })
  ipcMain.handle('faro:deleteRulesStrong', async (e, ids: unknown) => {
    if (!isAppWindow(e)) throw new Error('No permitido')
    return strong.deleteRules(ids)
  })
  ipcMain.on('faro:notify', (e, title: unknown, body: unknown, opts: any) => {
    // The page's own notices (an update, an answer that must wait). With the window in front the page shows its own
    // banner instead, except for the first one that makes macOS ask (`force`).
    if (!isAppWindow(e)) return
    if (win?.isFocused() && opts?.force !== true) return
    notices.show(String(title ?? ''), String(body ?? ''), opts)
  })
  // Whether macOS lets Faro notify, read from macOS (native/notices; never a prompt), with the last notice's answer.
  ipcMain.handle('faro:notifyStatus', (e) => {
    if (!isFaroPage(e)) throw new Error('No permitido')
    return notices.status()
  })
  // What the page shows: a notice about the conversation she is reading stays quiet.
  ipcMain.on('faro:noticeContext', (e, ctx: unknown) => {
    if (isAppWindow(e)) notices.setContext(ctx)
  })
  ipcMain.on('faro:badge', (e, n: unknown) => {
    if (isAppWindow(e) && Number.isSafeInteger(n) && (n as number) >= 0 && n !== unseen) refreshAttentionSoon()
  })
  ipcMain.handle('faro:claudeLogin', async (e) => {
    if (!isAppWindow(e) || !filesIntact) return false
    return (await shell.openPath(paths.claudeLogin())) === ''
  })
  ipcMain.on('faro:openExternal', (e, url: unknown) => {
    if (isFaroPage(e) && opensOutside(url)) void shell.openExternal(url)
  })
  // The page's context menu over a card or selected words (page-menu.ts): the system draws it over the window that
  // asked and answers which line she chose, or null. It runs nothing: the page decides what each line means.
  ipcMain.handle('faro:menu', (e, raw: unknown) => {
    if (!isFaroPage(e)) throw new Error('No permitido')
    const items = pageMenu(raw)
    const owner = BrowserWindow.fromWebContents(e.sender)
    if (!items || !owner) return null
    return new Promise<string | null>((resolve) => {
      const menu = Menu.buildFromTemplate(items.map((item): MenuItemConstructorOptions => ('id' in item ? { label: item.label, click: () => resolve(item.id) } : { type: 'separator' })))
      // The system may say the menu closed before or after the chosen line's click: «nothing» waits a moment for it.
      menu.popup({ window: owner, callback: () => setTimeout(() => resolve(null), 150) })
    })
  })
  ipcMain.handle('faro:tailnet', (e) => {
    if (!isFaroPage(e)) throw new Error('No permitido')
    return tailnet.status
  })
  // The sign-in link is only for Faro's own window: another renderer could finish it with someone else's account.
  ipcMain.handle('faro:tailnetLogin', (e) => {
    if (!isAppWindow(e)) throw new Error('No permitido')
    openTailnetLogin()
  })
  // Ajustes › Tu iPhone o iPad › «Cerrar sesión»: only Faro's own window may sign this Mac out of Tailscale.
  ipcMain.handle('faro:tailnetLogout', (e) => {
    if (!isAppWindow(e)) throw new Error('No permitido')
    return tailnet.logout()
  })
  // Ajustes › Estado, access to her Mac: the live status (never prompts) and «Abrir Ajustes» for each pane.
  ipcMain.handle('faro:macAccess', (e) => {
    if (!isAppWindow(e)) throw new Error('No permitido')
    return macAccess()
  })
  ipcMain.handle('faro:protectedSetup', (e, action: unknown) => {
    if (!isAppWindow(e) || (action !== 'status' && !win?.isFocused())) throw new Error(tx('protectedAccess.setupLocalOnly'))
    return protectedSetup(action)
  })
  ipcMain.handle('faro:openPrivacyPane', (e, which: unknown) => {
    if (!isAppWindow(e)) throw new Error('No permitido')
    return openPane(which)
  })
  // «Reparar»: the switch looks on but the row is an older build's. Only Faro's own window, only Faro's own row.
  ipcMain.handle('faro:repairPrivacyPane', (e, which: unknown) => {
    if (!isAppWindow(e)) throw new Error('No permitido')
    return repairPane(which)
  })
  ipcMain.handle('faro:askMicrophone', async (e) => {
    if (!isFaroPage(e)) throw new Error('No permitido')
    return process.platform === 'darwin' ? systemPreferences.askForMediaAccess('microphone') : true
  })
  ipcMain.handle('faro:confirm', async (e, o: { title?: unknown; message?: unknown; action?: unknown }) => {
    if (!isAppWindow(e) || !win) return false
    const r = await dialog.showMessageBox(win, { type: 'warning', message: String(o?.title ?? ''), detail: o?.message ? String(o.message) : undefined, buttons: [String(o?.action ?? tx('main.aceptar')), tx('main.cancelar')], defaultId: 1, cancelId: 1 })
    return r.response === 0
  })
  ipcMain.on('faro:setTheme', (e, pref: unknown) => {
    if (!isAppWindow(e) || (pref !== 'system' && pref !== 'light' && pref !== 'dark')) return
    if (nativeTheme.themeSource === pref) return
    nativeTheme.themeSource = pref
    try {
      writeFileReplacing(appearanceFile(), JSON.stringify({ theme: pref }))
    } catch {}
  })
  // Updates (updater.ts): the state for Faro's page; checking and installing only from Faro's own window.
  ipcMain.handle('faro:updates:state', (e) => {
    if (!isFaroPage(e)) throw new Error('No permitido')
    return updateState()
  })
  ipcMain.handle('faro:updates:check', (e) => {
    if (!isAppWindow(e)) throw new Error('No permitido')
    return checkForUpdates(true)
  })
  ipcMain.handle('faro:updates:install', (e) => {
    if (!isAppWindow(e)) throw new Error('No permitido')
    return updateNow()
  })
  // «Volver a la versión anterior» (Ajustes, while the previous version is kept): the helper swaps it back once Faro quits.
  ipcMain.handle('faro:updates:rollback', (e) => {
    if (!isAppWindow(e)) throw new Error('No permitido')
    const ok = rollBack()
    if (ok) setTimeout(() => app.quit(), 1500)
    return ok
  })
  ipcMain.handle('faro:getLoginItem', (e) => {
    if (!isAppWindow(e)) throw new Error('No permitido')
    return app.getLoginItemSettings().openAtLogin
  })
  ipcMain.handle('faro:setLoginItem', (e, open: unknown) => {
    if (!isAppWindow(e)) throw new Error('No permitido')
    app.setLoginItemSettings({ openAtLogin: open === true })
    refreshTray()
    return app.getLoginItemSettings().openAtLogin
  })

  // ── Mac shell ──
  // The page listens for menu commands now: deliver what waited.
  ipcMain.on('faro:shellReady', (e) => {
    if (!isAppWindow(e)) return
    shellReady = true
    const waiting = queued
    queued = []
    for (const c of waiting) e.sender.send('faro:command', c)
  })
  // What the menus show: agents in sidebar order (⌘1–⌘9), the sidebar, whether a chat is open, approvals.
  ipcMain.on('faro:shellState', (e, s: any) => {
    if (!isAppWindow(e) || !s || typeof s !== 'object') return
    if (Array.isArray(s.agents))
      shellState.agents = s.agents
        .filter((a: any) => a && typeof a.id === 'string')
        .slice(0, 50)
        .map((a: any) => ({ id: a.id.slice(0, 100), name: String(a.name ?? '').slice(0, 80) || 'Agente' }))
    if (typeof s.inChat === 'boolean') shellState.inChat = s.inChat
    if (Number.isSafeInteger(s.attention) && s.attention >= 0 && s.attention !== attention) refreshAttentionSoon()
    buildMenu()
  })
  ipcMain.handle('faro:setPaused', async (e, next: unknown) => {
    if (!isAppWindow(e) && !isQuickPanel(e)) throw new Error('No permitido')
    await setPaused(!!next)
    return paused
  })
  ipcMain.on('faro:quickHide', (e) => {
    if (isQuickPanel(e)) quick?.hide()
  })
  // The panel grows downward while a reply streams, and shrinks back to its bar.
  ipcMain.on('faro:quickResize', (e, h: unknown) => {
    if (!isQuickPanel(e) || !quick) return
    const height = Math.round(Math.min(QUICK_TALL, Math.max(QUICK_H, Number(h) || QUICK_H)))
    const b = quick.getBounds()
    if (b.height === height) return
    const { workArea: a } = screen.getDisplayMatching(b)
    const y = Math.max(a.y, Math.min(b.y, a.y + a.height - height - 12))
    quick.setBounds({ x: b.x, y, width: QUICK_W, height }, !reducedMotion())
  })
  // "Abrir en Faro": the window comes forward on that agent's conversation.
  ipcMain.on('faro:openMain', (e, target: any) => {
    if (!isQuickPanel(e) && !isAppWindow(e)) return
    quick?.hide()
    const t = target && typeof target === 'object' ? target : {}
    toMain('open', { agentId: typeof t.agentId === 'string' ? t.agentId : undefined, conversationId: typeof t.conversationId === 'string' ? t.conversationId : undefined })
  })
}

/**
 * Once per agent profile, after the packaged app turned on cookie encryption: every saved cookie is set again so
 * Chromium writes it encrypted with Faro's Keychain key (cookie-crypt.ts); no sign-in is lost. It runs before the
 * agents' browser starts, so no page changes a cookie meanwhile, and a marker in the profile's folder says it is done.
 */
async function encryptAgentCookies() {
  if (!app.isPackaged) return
  const root = join(paths.data(), 'Partitions')
  let dirs: string[] = []
  try {
    dirs = agentPartitionDirs(readdirSync(root))
  } catch {
    return
  }
  const work = (async () => {
    for (const dir of dirs) {
      const marker = join(root, dir, '.faro-cookies-encrypted')
      if (existsSync(marker)) continue
      try {
        let r = { rewritten: 0, skipped: 0, failed: 0 }
        if (existsSync(join(root, dir, 'Cookies'))) {
          const jar = session.fromPartition(`persist:${dir}`).cookies
          r = await reencryptCookies({ get: () => jar.get({}), set: (d) => jar.set(d), flush: () => jar.flushStore() })
        }
        writeFileReplacing(marker, JSON.stringify({ at: new Date().toISOString(), ...r }))
        if (r.rewritten || r.failed) serverLog(`cookies de ${dir}: ${r.rewritten} cifradas, ${r.skipped} sin tocar, ${r.failed} no se pudieron reescribir`)
      } catch (e) {
        serverLog(`cookies de ${dir}: ${(e as Error).message}`)
      }
    }
  })()
  // Never holds the agents back for long: whatever is left is done on the next start.
  await Promise.race([work, new Promise((r) => setTimeout(r, 30_000))])
}

/**
 * Faro cannot work without its server: say what happened instead of leaving an empty window. Right after an update
 * whose previous version is still beside it, going back is offered first; if nobody answers, the update helper goes
 * back by itself once its time is up (update-core.ts, docs/profundidad/05 · U3).
 */
/**
 * First launch straight from the download: she is asked whether Faro may move itself to Applications (macOS runs it
 * from a temporary copy otherwise; update-core.ts), unless it is a relaunch nobody asked for or she already said «Ahora no»
 * to this version (move-prompt.ts). True = it moved and is relaunching.
 */
async function movedToApplications(): Promise<boolean> {
  if (process.platform !== 'darwin' || !app.isPackaged || app.isInApplicationsFolder()) return false
  const bundle = appBundleOf(process.execPath)
  if (!bundle || !leftWhereItLanded(bundle, app.getPath('home'))) return false
  // Nothing starts until it is answered: not for a relaunch nobody asked for, and not again after «Ahora no» (move-prompt.ts).
  if (!shouldAskToMove({ dataDir: paths.data(), version: app.getVersion(), supervised: isStayRunning(paths.data()) })) return false
  const r = await dialog.showMessageBox({ type: 'question', message: tx('main.muevoFaroAAplicaciones'), detail: tx('main.desdeLaCarpetaDeDescargas'), buttons: [tx('main.moverAAplicaciones'), tx('main.ahoraNo')], defaultId: 0, cancelId: 1 })
  if (r.response !== 0) {
    rememberNotNow(paths.data(), app.getVersion())
    return false
  }
  try {
    // A Faro already in Applications goes to the Trash and this one takes its place; if that one is running, it
    // comes to the front and this one quits (Electron's defaults).
    return app.moveToApplicationsFolder()
  } catch (e) {
    serverLog(`mudanza: ${(e as Error).message}`)
    return false
  }
}

/**
 * Some of the packaged app's files are not the ones it was built with (`files`), so Faro runs none of them: a server
 * already running stops, Faro says so once and quits. The log keeps which paths differ (the first ones, when many).
 * First of all the «stay-running» marker goes, with a record of why (stay-running.ts): app.exit skips `before-quit`,
 * and with the marker left the supervisor would open this same copy again, to refuse and say so again, every few
 * minutes for as long as it is installed.
 */
function refuseChangedFiles(r: IntegrityResult) {
  markRefused(paths.data(), r.mismatches.length, process.pid, launchedExec)
  const running = filesIntact
  filesIntact = false
  if (running) void server.stop()
  const shown = r.mismatches.slice(0, 50)
  serverLog(`archivos de la app distintos de los que se construyeron (${r.mismatches.length}): ${shown.join(', ')}${r.mismatches.length > shown.length ? ', …' : ''}`)
  dialog.showErrorBox(tx(running ? 'main.faroSeCerro' : 'main.faroNoSeAbrio'), tx('main.algunosArchivosDeFaroCambiaron'))
  app.exit(1)
}

/**
 * Faro is no longer where it was opened from (`files.gone`: dragged to another folder, moved by an installer, put in
 * the Trash) and something has to load from there again: the server that stopped, the page at start, a page that
 * died, or a window built again. It cannot, so Faro says so, once, and quits, so that the copy in its new place can
 * open (two Faros never run at once). If she is not there to answer, it quits anyway after a while; if she opens
 * Faro again first, it quits then (`second-instance`). Not her quit: the marker stays, and the supervisor opens Faro
 * again from where it is installed.
 */
let saidMoved = false
const leaveMoved = () => app.quit()
function appMoved() {
  if (saidMoved || quitting) return
  saidMoved = true
  serverLog(`la app ya no está donde se abrió (${appBundleOf(process.execPath) ?? process.resourcesPath}) y hace falta cargar de ahí otra vez: Faro lo dice y se cierra`)
  quitIntent.expected()
  setTimeout(leaveMoved, 5 * 60_000).unref()
  void dialog.showMessageBox({ type: 'warning', message: tx('main.faroCambioDeSitio'), detail: tx('main.abreFaroDeNuevoDesdeDonde'), buttons: [tx('main.salir')] }).finally(leaveMoved)
}

async function startupFailed(e: any) {
  const detail = [e?.message ?? String(e), e?.log ? tx('main.ultimasLineasDelRegistroLog', { log: e.log }) : '', tx('main.registroCompletoJoin', { join: join(paths.data(), 'logs', 'server.log') })].join('\n')
  // After a rollback, only the preserved newer app may understand these data. Verify it before offering it.
  const recovery = e?.newerData ? await failedUpdateOffer() : null
  const back = recovery ? { version: recovery.version, confirmed: false } : e?.newerData ? undefined : rollbackOffer()
  // An update that had already started well: this failure may not be its doing, so «Reintentar» is the default and the way back is worded as a possibility.
  const retryFirst = !!back?.confirmed
  const goBack = back ? tx(recovery ? 'main.recuperarVersionCompatible' : 'main.volverALaVersion', { version: back.version }) : ''
  const buttons = back ? (retryFirst ? [tx('main.reintentar'), goBack, tx('main.salir')] : [goBack, tx('main.reintentar'), tx('main.salir')]) : [tx('main.reintentar'), tx('main.salir')]
  const text = recovery ? tx('main.datosDeVersionPosterior', { version: recovery.version, detail }) : back ? tx(retryFirst ? 'main.siElProblemaEmpezoConLa' : 'main.laVersionNuevaNoArranco', { version: back.version, detail }) : detail
  const r = await dialog.showMessageBox({ type: 'error', message: tx('main.faroNoPudoArrancar'), detail: text, buttons, defaultId: 0, cancelId: buttons.length - 1 })
  // By the button's place, never its label (in English «Try again» was taken for «Salir»: audit 2026-11-10).
  const choice = startupChoice(r.response, !!back, retryFirst)
  if (choice === 'back') {
    if (recovery) {
      if (!await recoverFailedUpdate(recovery)) return startupFailed({ ...e, message: tx('main.noPudeRecuperarVersion') })
    } else rollBack()
  }
  else if (choice === 'retry') app.relaunch()
  else clearStayRunning(paths.data()) // «Salir»: she means it, so the supervisor must not open it again
  quitting = true
  app.exit(1)
}

/**
 * «Salir de Faro»: the person means it, so the supervisor outside Faro (scripts/faro-supervisor.sh) must not bring
 * the app back. The marker it reads is removed first (stay-running.ts); the app menu's ⌘Q and the menu-bar icon's
 * item both come through here. Opening Faro again writes the marker again and supervision resumes on its own.
 * A quit that reaches Faro some other way (the Dock's «Salir», Activity Monitor) is hers too unless it is Faro's own
 * or macOS ending the session: `quitIntent` tells them apart at `before-quit` (stay-running.ts).
 */
const quitIntent = new QuitIntent(() => paths.data())
function quitDeliberately() {
  quitIntent.deliberate()
  app.quit()
}

if (primary) {
  process.on('uncaughtException', (err) => {
    serverLog(`uncaughtException: ${err?.stack ?? String(err)}`)
  })
  process.on('unhandledRejection', (reason) => {
    serverLog(`unhandledRejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`)
  })
  app.on('child-process-gone', (_e, details) => {
    serverLog(`child-process-gone: type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`)
  })
  // While Faro says it was moved (appMoved), a second open is her doing what it asked: this copy goes at once, so it
  // is not its old window that comes up, and the next open finds nothing in the way. Nothing is opened from what
  // the other process sends.
  app.on('second-instance', () => (saidMoved ? leaveMoved() : showWindow()))
  app.on('activate', () => showWindow())
  // Quitting always ends the process: once the server and the tailnet node are told to stop, nothing may keep
  // a window (and so a dead UI) alive. Each step is logged so a slow quit can be diagnosed.
  let qlog: RotatingLog | undefined
  const quitLog = (step: string) => {
    try {
      mkdirSync(join(paths.data(), 'logs'), { recursive: true })
      qlog ??= new RotatingLog(join(paths.data(), 'logs', 'quit.log'), RENDERER_LOG_MAX)
      qlog.write(`${new Date().toISOString()} ${step}\n`)
    } catch {}
  }
  let serverStopped = false
  app.on('before-quit', (event) => {
    if (serverStopped) return
    event.preventDefault()
    if (quitting) return
    quitting = true
    // Before the log line: the supervisor wakes on quit.log and must already find the marker gone (or still there).
    const hers = quitIntent.quitting()
    quitLog(hers ? 'before-quit (deliberate)' : 'before-quit')
    setTimeout(() => {
      quitLog('forced exit')
      app.exit(0)
    }, 12_000)
    // A main thread stuck in JavaScript runs no timers, and once it was seen spinning after process.exit: a
    // separate process ends the app if it is still alive a few seconds after the timer above should have.
    spawn('/bin/sh', ['-c', `sleep 14; kill -9 ${process.pid} 2>/dev/null`], { detached: true, stdio: 'ignore' }).unref()
    clearInterval(pollTimer)
    clearTimeout(attentionTimer)
    actualView.close(false)
    closeProtectedSetup()
    keepAwake?.stop()
    notices.stop()
    void Promise.allSettled([
      browser ? Promise.resolve(browser.stop()).catch((e) => quitLog(`browser stop failed: ${String(e)}`)) : Promise.resolve(),
      Promise.resolve(tailnet.stop()).catch((e) => quitLog(`tailnet stop failed: ${String(e)}`)),
      Promise.resolve(server.stop()).catch((e) => quitLog(`server stop failed: ${String(e)}`)),
    ]).finally(() => {
      serverStopped = true
      app.quit()
    })
  })
  app.on('will-quit', () => {
    quitLog('will-quit')
    globalShortcut.unregisterAll()
    // The server has exited before releasing Electron's instance lock; its data cannot overlap the next start.
    quitLog('exit')
    process.exit(0)
  })
  app.on('window-all-closed', () => {
    // Stay alive in the menu bar.
  })
  // `kill` or the supervisor closing a hung Faro: quit cleanly so the server and the tailnet node stop with the app.
  // If something keeps a window from closing, the signal still ends the app a moment later.
  // On macOS Electron itself quits on these signals and this handler is not reached (measured, Electron 45: only
  // `before-quit` fires), so there a signal reads like any other quit and removes the marker; whoever sends one for
  // Faro's sake puts the marker back (scripts/faro-supervisor.sh launch_app), and an update says so before it
  // restarts (quitIntent.expected() on 'restarting'). Kept for the platforms and versions where Node does get it.
  for (const signal of ['SIGTERM', 'SIGINT'] as const)
    process.on(signal, () => {
      quitIntent.expected()
      app.quit()
      // before-quit owns the bounded shutdown, including the server's exit.
    })
  // A site's request for a client certificate gets none in Faro's own windows; in the agents' browser she is asked first.
  app.on('select-client-certificate', clientCertificateHandler((contents) => browser?.certificateAsker(contents)))
  // No window or webview may be created from page content beyond what Faro itself opens.
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (ev) => ev.preventDefault())
  })

  app.whenReady().then(async () => {
    // Before anything starts: a move relaunches Faro from its new place.
    if (await movedToApplications()) return
    // The app's files are checked (and from then on watched) while what loads none of them gets ready; the server,
    // the page and the icon's actions wait for the answer.
    if (app.isPackaged) {
      files.start(process.resourcesPath, originalFs)
      // A swap of the whole bundle by renames makes no event under Resources: the three folders are looked at again every few seconds.
      setInterval(() => place.same() || files.changedNow(), 5000).unref()
    }
    // How long each part of starting took, in the log (no values, only times): a slow start can be told apart.
    const began = Date.now()
    const took: string[] = []
    const mark = (what: string) => took.push(`${what} ${Date.now() - began} ms`)
    // Logging out, restarting or shutting down: macOS says so before it asks the apps to quit (stay-running.ts).
    powerMonitor.on('shutdown', () => quitIntent.poweringOff())
    // Waking from Mac sleep: nudge tsnet to rebind UDP/DERP immediately so paired iPhones reconnect without waiting.
    powerMonitor.on('resume', () => tailnet.woke())
    nativeTheme.themeSource = savedAppearance()
    // The license and where the source is (NOTICE.md), under the name.
    app.setAboutPanelOptions({
      applicationName: 'Faro',
      credits: tx('main.tusAgentesSiempreVivosEnTu'),
      copyright: '© 2026 Luum Labs · AGPL-3.0-only · github.com/luumlabs/faro',
    })
    registerIpc()
    buildMenu()
    forgetOldTailnetLogin()
    // The window's disk cache: older versions kept her pictures there for a year (the server now says no-store), past
    // a deleted chat and «Borrar todo». Emptied at every start; the window's own files do not come from it.
    void session.defaultSession.clearCache().catch(() => undefined)
    // The secrets open (and, once, move out of the old Keychain items) while the server starts; it waits for them.
    if (app.isPackaged) void vault.open().catch((e) => serverLog(`secretos: ${(e as Error).message}`))
    const icon = createTray().then(() => mark('icono'))
    // Not intact: refused (refuseChangedFiles), or the app was moved away while it opened (appMoved).
    if (!(await files.settled())) return void (files.gone && appMoved())
    filesIntact = true
    mark('archivos')
    // Being open is what the supervisor outside Faro reads: opening it again after a deliberate quit resumes
    // supervision without touching anything else (stay-running.ts).
    markStayRunning(paths.data())
    // A server that stopped starts again from the same files: not once they are no longer there (appMoved).
    // The server checks those folders before it launches macctl; if they were swapped, main refuses as it does for its own check.
    server.watchPlace(place.record(), () => files.changedNow())
    server.checkBeforeRestart(async () => {
      const ok = await files.checkNow()
      if (!ok && files.gone) appMoved()
      return ok
    })
    // A server that died comes back with new tokens: the page reloads to get its own, and hears the network again.
    // Registered before the first start ends: a restart while the rest of starting goes on must not be missed.
    server.onRestart(() => {
      reloadPages([win, quick], afterFilesChecked)
      void server.call('PUT', '/api/system/network', tailnet.status).catch(() => undefined)
    })
    server.onFailure((error) => { if (!quitting) void startupFailed(error) })
    const ready = server.start().then(() => mark('servidor'))
    await icon
    try {
      await ready
    } catch (e) {
      if (!quitting) return startupFailed(e)
      return
    }
    // A window or the ⌥Space panel she opened during that wait loaded with no token (the server was not up): it gets
    // one by loading again, not by staying on «Sin conexión» until Faro is quit.
    reloadPages([win, quick], afterFilesChecked)
    // Whatever changed under the files while the server started is checked before the page loads from them.
    if (!(await files.settled())) return void (files.gone && appMoved())
    showWindow()
    win?.webContents.once('did-finish-load', () => {
      mark('ventana')
      serverLog(`arranque: ${took.join(' · ')}`)
    })
    startPolling()
    // Updates: checks start a little later; a version that just replaced the previous one confirms it works once
    // its window has loaded (else the update helper puts the previous version back).
    startUpdater(onUpdateState)
    if (win && !win.isDestroyed()) {
      if (win.webContents.isLoading()) win.webContents.once('did-finish-load', confirmStarted)
      else confirmStarted()
    }
    // Ready before the first ⌥Space, so it opens at once.
    createQuick()
    registerQuickShortcut()
    tailnet.onChange((s) => {
      // The window may be gone (closed, or between two): the network state still reaches the server.
      if (win && !win.isDestroyed()) win.webContents.send('faro:tailnet', s)
      void server.call('PUT', '/api/system/network', s).catch(() => undefined)
    })
    tailnet.start()
    // Before the agents' browser opens any page: their saved cookies are written back encrypted, once.
    await encryptAgentCookies()
    // Both connect only over a connection that proved it reaches Faro's own server (server-proof.ts).
    browser = new AgentBrowser(server.url, () => server.bridgeToken, () => server.isUp, (path) => server.dial(path))
    void browser.connect()
    keepAwake = new KeepAwake(server.url, () => server.adminToken, () => server.isUp, (path) => server.dial(path))
    keepAwake.start()
    displayDuringUpdates(() => keepAwake?.displayHolding === true)
    // Notices outside the window: the main process follows the server itself (notifications.ts).
    notices.start()
    startAtLoginByDefault(paths.data())
    refreshTray()
  })
}
