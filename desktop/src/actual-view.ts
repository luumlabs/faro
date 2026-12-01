import type { BaseWindow, BrowserWindow, Rectangle, Session, WebContents, WebContentsView } from 'electron'
import type { fitOutline, outline, OutlineResult, pageScript } from './agent-page'
import { t as tx } from './i18n/index.ts'

/*
 * Actual Budget inside Faro, on the Mac (docs/auditoria-ui/04-actual.md §2, plan W4): a window of Faro's own, beside
 * the chat and never over it, because the agent's instructions are in the chat. Faro's thin bar on top says the step
 * in Spanish, with «Listo» and close; Actual fills the rest.
 *
 *  - Beside: a child window glued to the right edge of Faro's, as tall as it, 720–980 px wide, moving with it. When the
 *    screen has no room, Faro moves left and narrows down to 560 px (its minimum drops from 760 while the view is open)
 *    and the view takes the rest, 720 px at least; full screen is left. On close Faro goes back to its place, its size,
 *    its minimum and its full screen.
 *  - Signed in without a password in sight: the main process asks Faro's server for a session over the IPC channel
 *    (never the page, never a URL that leaves Faro). Actual's web client only learns its server from its own root, so
 *    the view loads `/` first, waits for `/login`, and then hands the session to `/openid-cb?token=…` (04 A1). Every
 *    session handed out ends when the view closes (the server signs it out).
 *  - Its own session (`persist:faro-actual`, so Actual's cache survives), sandboxed, isolated, no preload, no Node, no
 *    permission at all, Spanish first. It may navigate within its own origin and to https:// (banks, later); anything
 *    else it tries to open goes to the person's browser, without any session in it.
 *  - The agent moves the step (actual_open again changes the bar with a fade, and the place within the same session),
 *    reads the screen (actual_screen: agent-page.ts's outline, never a field's value) and points at one element
 *    (actual_point: a soft ring; never a click, never typing).
 *  - «Listo» closes it and the conversation that opened it goes on (the server resumes it, once); × only closes.
 *
 * Electron and agent-page.ts's page scripts are passed in (main.ts), so this file is unit-tested in plain Node with
 * stand-ins (desktop/test/actual-view.test.ts).
 */

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export const VIEW_MIN = 720
export const VIEW_MAX = 980
/** Faro's narrowest beside the view (its sidebar then lies over the content); its usual minimum is 760. */
export const FARO_MIN_BESIDE = 560
export const BAR_HEIGHT = 52

/**
 * Where Faro and the view go: the view on Faro's right at its height; if the screen has no room, Faro first moves
 * left, then narrows (to 560 at least) and the view takes the rest (720 at least, 980 at most).
 */
export function besideFaro(faro: Rect, work: Rect): { faro: Rect; view: Rect } {
  const right = work.x + work.width
  const y = Math.max(work.y, faro.y)
  const height = Math.max(200, Math.min(faro.height, work.y + work.height - y))
  let x = faro.x
  let width = faro.width
  let room = right - (x + width)
  if (room < VIEW_MIN) {
    x = Math.max(work.x, Math.min(x, right - width - VIEW_MIN))
    room = right - (x + width)
    if (room < VIEW_MIN) {
      width = Math.max(FARO_MIN_BESIDE, right - x - VIEW_MIN)
      room = right - (x + width)
    }
  }
  const viewWidth = room >= VIEW_MIN ? Math.min(room, VIEW_MAX) : Math.max(320, room)
  return { faro: { x, y, width, height }, view: { x: x + width, y, width: viewWidth, height } }
}

/** The view following Faro as it moves or is resized: same top and height, glued to its right edge. */
export function followFaro(faro: Rect, viewWidth: number): Rect {
  return { x: faro.x + faro.width, y: faro.y, width: viewWidth, height: faro.height }
}

export type ActualPlace = 'presupuesto' | 'cuentas' | 'nueva-cuenta' | 'banco' | 'importar'

/** Actual 26.11's routes for each place (the bar tells her what to press there). */
export function placePath(place: unknown): string {
  switch (place) {
    case 'cuentas':
    case 'nueva-cuenta':
    case 'importar':
      return '/accounts'
    case 'banco':
      return '/bank-sync'
    default:
      return '/budget'
  }
}

/** The view may go within Actual's own origin, and to https:// (a bank's own pages); nothing else. */
export function mayNavigate(origin: string, url: string): boolean {
  try {
    const u = new URL(url)
    return u.origin === new URL(origin).origin || u.protocol === 'https:'
  } catch {
    return false
  }
}

/** A link Actual opens in a new window: the person's browser for https:// pages that are not Actual, never Actual itself. */
export function external(origin: string, url: string): string | null {
  try {
    const u = new URL(url)
    if (u.origin === new URL(origin).origin) return null
    return u.protocol === 'https:' ? u.href : null
  } catch {
    return null
  }
}

/** Where Actual's page is, as a path (the two-step sign-in waits on it). */
export function pathOf(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return ''
  }
}

/** Actual signed out: its sign-in screens, where the session goes in. */
export const SIGNED_OUT = new Set(['/login', '/bootstrap', '/config-server'])

/** The outline for the agent: no field's value, ever (a bank's token or key may sit in a text field). */
export function withoutValues(line: string): string {
  return line.replace(/\s+value="[^"]*"/g, '').replace(/\s+=\s+"[^"]*"\s+\(opciones:/g, ' (opciones:')
}

/**
 * An error's words without a session in them: Electron's load errors quote the whole address («ERR_… loading
 * 'http://127.0.0.1:5006/openid-cb?token=…'»), and the sign-in's address carries the session. What reaches the server
 * (and from there the agent or Ajustes) never has one (W4: the agent never sees a token).
 */
export function withoutSecrets(text: string): string {
  return text.replace(/\b((?:access_|refresh_|id_)?token|secret|key|password|code)=[^&\s'"#)]*/gi, '$1=…')
}

const SCRUBBED = Symbol.for('faro.actual.scrubbedWarnings')

/**
 * Electron warns of every page that fails to load with its whole address («Failed to load URL: …/openid-cb?token=…
 * with error: …»), from its native side and whoever listens, through `process.emitWarning` (to stderr, which is
 * Faro's log). Its warnings go out without a session in them. Once per process; everything else is unchanged.
 */
export function scrubWarnings(proc: { emitWarning: (...args: any[]) => void } = process): void {
  const p = proc as typeof proc & { [SCRUBBED]?: boolean }
  if (p[SCRUBBED]) return
  const emit = p.emitWarning
  p.emitWarning = function (this: unknown, warning: unknown, ...rest: unknown[]) {
    if (typeof warning === 'string') warning = withoutSecrets(warning)
    else if (warning instanceof Error) warning.message = withoutSecrets(warning.message)
    return emit.call(this ?? proc, warning, ...rest)
  }
  p[SCRUBBED] = true
}

/** Text for the bar: one line, short. */
export function stepText(step: unknown): string {
  return typeof step === 'string' ? step.replace(/\s+/g, ' ').trim().slice(0, 120) : ''
}

/**
 * Faro's bar over Actual: the step, «Listo» and close. A page of its own (no preload, no Node); its two buttons speak
 * through the console, which only the main process hears. Colors are app.css's tokens, light and dark; one face, the
 * system's; the step fades when the agent changes it.
 */
export function barHtml(step: string): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>Actual</title><style>
:root{--bg:#f6f3ed;--fill:#efebe3;--fill-2:#e6e1d7;--text-1:#1f1e1b;--text-2:#57544d;--text-3:#6c685f;--sep:rgb(31 30 27/.1);--accent:#1f1e1b;--on-accent:#f6f3ed;--beam:#f2cb6b;--focus:#3b6693}
@media (prefers-color-scheme:dark){:root{--bg:#161513;--fill:#262420;--fill-2:#2e2c27;--text-1:#f1ece4;--text-2:#c4beb5;--text-3:#a39d94;--sep:rgb(240 235 227/.09);--accent:#f1ece4;--on-accent:#161513;--focus:#a3c2e3}}
*{box-sizing:border-box;margin:0}
html,body{height:100%;background:var(--bg);color:var(--text-1);font:13px/1.3 -apple-system,BlinkMacSystemFont,'SF Pro Text',system-ui,sans-serif;-webkit-font-smoothing:antialiased;user-select:none;-webkit-user-select:none;overflow:hidden}
.bar{height:100%;display:flex;align-items:center;gap:12px;padding:0 10px 0 18px;border-bottom:1px solid var(--sep)}
.dot{width:7px;height:7px;border-radius:50%;background:var(--beam);flex:none}
.where{flex:none;color:var(--text-3);font-weight:500}
.step{flex:1;min-width:0;font-weight:600;letter-spacing:-.005em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.step.in{animation:step-in .36s cubic-bezier(.2,.7,.2,1)}
@keyframes step-in{from{opacity:0;transform:translateY(4px)}}
button{font:inherit;border:0;cursor:default;-webkit-app-region:no-drag}
button:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.done{height:28px;padding:0 14px;border-radius:999px;background:var(--accent);color:var(--on-accent);font-weight:600;transition:transform .2s cubic-bezier(.2,.7,.2,1)}
.done:active{transform:scale(.97)}
.close{width:28px;height:28px;border-radius:999px;background:transparent;color:var(--text-2);display:grid;place-items:center}
.close:hover{background:var(--fill)}
.close:active{background:var(--fill-2);transform:scale(.97)}
@media (prefers-reduced-motion:reduce){.done{transition:none}.step.in{animation:step-fade .2s linear}@keyframes step-fade{from{opacity:0}}}
</style></head><body><div class="bar" role="toolbar" aria-label="Actual en Faro"><span class="dot" aria-hidden="true"></span><span class="where">Actual</span><span class="step" id="step" aria-live="polite">${esc(step)}</span><button class="done" id="done" type="button">Listo</button><button class="close" id="close" type="button" aria-label="Cerrar Actual" title="Cerrar"><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></button></div>
<script>
const el=document.getElementById('step');
window.setStep=(s)=>{if(el.textContent===s)return;el.textContent=s;el.classList.remove('in');void el.offsetWidth;el.classList.add('in')};
document.getElementById('done').onclick=()=>console.info('faro-actual:done');
document.getElementById('close').onclick=()=>console.info('faro-actual:close');
addEventListener('keydown',(e)=>{if(e.key==='Escape')console.info('faro-actual:close')});
</script></body></html>`
}

/** Points at one element: by an outline ref (ae12) or by its visible text. Runs in Actual's page. */
export function pointAt(L: any, a: { target: string }): boolean {
  for (const old of document.querySelectorAll('[data-faro-point]')) old.removeAttribute('data-faro-point')
  const want = String(a.target || '').trim()
  if (!want) return false
  let el: Element | null = /^a?e\d+$/.test(want) ? L.findRef(want, false) : null
  if (!el) {
    const norm = (s: unknown) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase()
    const needle = norm(want)
    const candidates = (L.deepAll(L.ACT + ',h1,h2,h3,[role=heading],label', 4000) as Element[]).filter(L.isVisible)
    el = candidates.find((c) => norm(L.labelOf(c)) === needle) ?? candidates.find((c) => norm(L.labelOf(c)).includes(needle)) ?? null
  }
  if (!el) return false
  el.setAttribute('data-faro-point', '')
  ;(el as HTMLElement).scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  return true
}

const POINT_CSS = `[data-faro-point]{outline:3px solid #f2cb6b !important;outline-offset:3px !important;border-radius:6px;transition:outline-offset .36s cubic-bezier(.2,.7,.2,1)}`

// ── The window ─────────────────────────────────────────────────────────────────────────────────────────────

/** What main.ts hands in: Electron itself and the ways to reach Faro's server. */
export interface ActualViewDeps {
  electron: {
    BaseWindow: typeof BaseWindow
    WebContentsView: typeof WebContentsView
    screen: { getDisplayMatching(rect: Rectangle): { workArea: Rectangle } }
    shell: { openExternal(url: string): Promise<void> }
    session: { fromPartition(partition: string): Session }
  }
  /** agent-page.ts, for reading the view (the same outline the agents' browser uses) and pointing in it. */
  page: { pageScript: typeof pageScript; outline: typeof outline; fitOutline: typeof fitOutline }
  /** Faro's window (the view is its child). */
  parent: () => BrowserWindow | undefined
  /** A session on Faro's own Actual, from the server over IPC: its address and a token for this opening only. */
  session: () => Promise<{ origin: string; token: string }>
  /** «Listo»: the server ends the view's sessions and resumes the conversation that opened it. */
  done: (conversationId: string | null) => void
  /** Closed without «Listo» (×, Escape, Faro hidden or quitting): the server ends the view's sessions. */
  closed: () => void
  log?: (m: string) => void
  /** Waits for Actual's own routes (tests shorten them). */
  timeoutMs?: number
}

export const PARTITION = 'persist:faro-actual'

interface Resting {
  bounds: Rect
  min: [number, number]
  fullScreen: boolean
  maximized: boolean
}

export class ActualView {
  private deps: ActualViewDeps
  private win: BaseWindow | null = null
  private bar: WebContentsView | null = null
  private page: WebContentsView | null = null
  private origin = ''
  private place: ActualPlace | null = null
  private conversationId: string | null = null
  private resting: Resting | null = null
  private unfollow: (() => void) | null = null
  /** The opening in progress, if any: the next one waits for it (open). */
  private opening: Promise<unknown> = Promise.resolve()

  constructor(deps: ActualViewDeps) {
    this.deps = deps
    scrubWarnings()
  }

  isOpen(): boolean {
    return !!this.win && !this.win.isDestroyed()
  }

  /** Faro's own size and place before the view moved it (main.ts saves these, not the narrowed ones). */
  restingBounds(): Rect | null {
    return this.isOpen() ? (this.resting?.bounds ?? null) : null
  }

  private pageWc(): WebContents | null {
    const wc = this.page?.webContents
    return wc && !wc.isDestroyed() ? wc : null
  }

  /**
   * Opens it at `place` with `step` in the bar; open already, it changes the step (and the place) and nothing else.
   *
   * One at a time: opening waits for a session (and for Faro to leave full screen) before there is a window, so two
   * calls close together (the agent's actual_open while she presses «Abrir Actual») each saw none and each made one.
   * The first was left with nobody to close it, and Faro's «own» size became the already narrowed one (audit
   * 2026-11-10). The second now finds the first's window and only changes its step.
   */
  open(input: { place?: unknown; step?: unknown; conversationId?: unknown }): Promise<{ opened: boolean; updated: boolean }> {
    const run = this.opening.then(() => this.openNow(input))
    this.opening = run.catch(() => undefined)
    return run
  }

  private async openNow(input: { place?: unknown; step?: unknown; conversationId?: unknown }): Promise<{ opened: boolean; updated: boolean }> {
    const place = (['presupuesto', 'cuentas', 'nueva-cuenta', 'banco', 'importar'].includes(input.place as string) ? input.place : 'presupuesto') as ActualPlace
    const step = stepText(input.step)
    if (typeof input.conversationId === 'string' && input.conversationId) this.conversationId = input.conversationId
    if (this.isOpen()) {
      if (step) this.setStep(step)
      if (place !== this.place) await this.go(place)
      return { opened: false, updated: true }
    }
    if (typeof input.conversationId !== 'string') this.conversationId = null
    const parent = this.deps.parent()
    if (!parent || parent.isDestroyed()) throw new Error(tx('actualView.abreLaVentanaDeFaroPrimero'))
    // First the session: if Actual is not running, nothing opens and the reason comes back.
    const { origin, token } = await this.deps.session()
    this.origin = origin
    await this.makeWindow(parent, step || tx('actualView.abriendoTuPresupuesto'))
    try {
      await this.signIn(token)
      await this.go(place, true)
      this.setStep(step || tx('actualView.tuPresupuesto'))
    } catch (e) {
      this.close(false)
      throw e
    }
    return { opened: true, updated: false }
  }

  private async makeWindow(parent: BrowserWindow, step: string) {
    const { BaseWindow, WebContentsView, screen, shell, session } = this.deps.electron
    // Leave full screen first (a window beside a full-screen one has nowhere to go), then make room.
    const fullScreen = parent.isFullScreen()
    if (fullScreen) {
      await new Promise<void>((done) => {
        const timer = setTimeout(done, 2000)
        parent.once('leave-full-screen', () => (clearTimeout(timer), done()))
        parent.setFullScreen(false)
      })
    }
    const maximized = parent.isMaximized()
    const bounds = parent.getBounds()
    const [minW, minH] = parent.getMinimumSize()
    this.resting = { bounds, min: [minW || 760, minH || 560], fullScreen, maximized }
    const layout = besideFaro(bounds, screen.getDisplayMatching(bounds).workArea)
    parent.setMinimumSize(FARO_MIN_BESIDE, minH || 560)
    if (layout.faro.x !== bounds.x || layout.faro.width !== bounds.width || layout.faro.y !== bounds.y || layout.faro.height !== bounds.height) parent.setBounds(layout.faro, true)

    const win = new BaseWindow({
      ...layout.view,
      parent,
      show: false,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: true,
      roundedCorners: true,
      title: 'Actual',
      backgroundColor: '#00000000',
    })
    this.win = win

    const bar = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, partition: 'faro-actual-bar' } })
    bar.webContents.session.setPermissionRequestHandler((_wc, _p, cb) => cb(false))
    bar.webContents.on('will-navigate', (e) => e.preventDefault())
    bar.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    bar.webContents.on('console-message', (...args: any[]) => {
      const message = typeof args[0]?.message === 'string' ? args[0].message : String(args[2] ?? '')
      if (message === 'faro-actual:done') this.close(true)
      else if (message === 'faro-actual:close') this.close(false)
    })
    this.bar = bar

    const ses = session.fromPartition(PARTITION)
    ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false))
    ses.setPermissionCheckHandler(() => false)
    // Spanish first, where Actual has it (its own words that stay English, the bar explains).
    ses.setUserAgent(ses.getUserAgent(), 'es-ES,es;q=0.9')
    const page = new WebContentsView({ webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: true } })
    const wc = page.webContents
    wc.on('will-navigate', (e, url) => {
      if (!mayNavigate(this.origin, url)) e.preventDefault()
    })
    wc.on('will-redirect', (e, url) => {
      if (!mayNavigate(this.origin, url)) e.preventDefault()
    })
    wc.setWindowOpenHandler(({ url }) => {
      const out = external(this.origin, url)
      if (out) void shell.openExternal(out)
      return { action: 'deny' }
    })
    wc.on('will-attach-webview', (e) => e.preventDefault())
    wc.on('before-input-event', (e, input) => {
      if (input.type === 'keyDown' && input.meta && input.key.toLowerCase() === 'w') {
        e.preventDefault()
        this.close(false)
      }
    })
    wc.on('render-process-gone', () => this.close(false))
    // A page that did not load is noted by its path only: with no listener here Electron prints the whole address,
    // and the sign-in's carries the session.
    wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
      if (isMainFrame) this.deps.log?.(`page did not load: ${pathOf(url)} (${description} ${code})`)
    })
    this.page = page

    win.contentView.addChildView(page)
    win.contentView.addChildView(bar)
    const fit = () => {
      if (win.isDestroyed()) return
      const { width, height } = win.getContentBounds()
      bar.setBounds({ x: 0, y: 0, width, height: BAR_HEIGHT })
      page.setBounds({ x: 0, y: BAR_HEIGHT, width, height: Math.max(0, height - BAR_HEIGHT) })
    }
    fit()
    win.on('resize', fit)
    win.on('closed', () => this.windowClosed(win))

    // It follows Faro: moved, resized, hidden or gone.
    const follow = () => {
      if (!win.isDestroyed() && !parent.isDestroyed()) win.setBounds(followFaro(parent.getBounds(), win.getBounds().width))
    }
    const hide = () => this.close(false)
    parent.on('move', follow)
    parent.on('resize', follow)
    parent.on('hide', hide)
    parent.on('enter-full-screen', hide)
    parent.on('closed', hide)
    this.unfollow = () => {
      parent.removeListener('move', follow)
      parent.removeListener('resize', follow)
      parent.removeListener('hide', hide)
      parent.removeListener('enter-full-screen', hide)
      parent.removeListener('closed', hide)
    }

    await bar.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(barHtml(step))}`)
    win.show()
  }

  /** Waits until Actual's page is at a path `ok` accepts; resolves with the path (or the last one, at the deadline). */
  private async waitPath(ok: (path: string) => boolean, ms: number): Promise<string> {
    const end = Date.now() + ms
    let path = ''
    while (Date.now() < end) {
      const wc = this.pageWc()
      if (!wc) throw new Error(tx('actualView.seCerroActual'))
      path = pathOf(wc.getURL())
      if (ok(path)) return path
      await new Promise((r) => setTimeout(r, 200))
    }
    return path
  }

  /** `/` first (Actual learns its server there), then `/login`, then the session through `/openid-cb` (04 A1). */
  private async signIn(token: string) {
    const wc = this.pageWc()!
    const t = this.deps.timeoutMs ?? 15_000
    await wc.loadURL(`${this.origin}/`)
    // Signed out, it goes to its sign-in screen; still signed in (a view that was not closed cleanly), elsewhere.
    const path = await this.waitPath((p) => SIGNED_OUT.has(p) || (p !== '/' && p !== ''), t)
    if (SIGNED_OUT.has(path)) {
      // Electron's error would name this address, session and all: a fixed sentence goes up instead.
      try {
        await wc.loadURL(`${this.origin}/openid-cb?token=${encodeURIComponent(token)}`)
        await this.waitPath((p) => p !== '/openid-cb' && !SIGNED_OUT.has(p), t)
      } catch {
        throw new Error(this.pageWc() ? tx('actualView.noPudeEntrarEnActual') : tx('actualView.seCerroActual'))
      }
    }
  }

  /** Within the same session: Actual's router hears a history change, without reloading the app. */
  private async go(place: ActualPlace, first = false) {
    const wc = this.pageWc()
    if (!wc) return
    const path = placePath(place)
    this.place = place
    if (pathOf(wc.getURL()) === path) return
    try {
      await wc.executeJavaScript(`history.pushState(null, '', ${JSON.stringify(path)}); dispatchEvent(new PopStateEvent('popstate', { state: null })); true`)
    } catch {
      if (!first) await wc.loadURL(`${this.origin}${path}`)
    }
  }

  setStep(step: string) {
    const wc = this.bar?.webContents
    if (wc && !wc.isDestroyed()) void wc.executeJavaScript(`window.setStep && window.setStep(${JSON.stringify(stepText(step))})`).catch(() => undefined)
  }

  /** What the view shows, for actual_screen: title, path, text and controls, never a field's value. */
  async screen(): Promise<{ open: boolean; title?: string; path?: string; text?: string; lines?: string[] }> {
    const wc = this.pageWc()
    if (!this.isOpen() || !wc) return { open: false }
    const { pageScript, outline, fitOutline } = this.deps.page
    const o = (await wc.executeJavaScript(pageScript(outline, { prefix: 'a', fullText: false, base: 0 }))) as OutlineResult
    const { shown } = fitOutline(o.lines, 7000)
    return { open: true, title: o.title, path: pathOf(o.url), text: o.text, lines: shown.map((l) => '  '.repeat(l.depth) + withoutValues(l.line)) }
  }

  /** A soft ring on one element and the step in the bar. Never a click. */
  async point(target: string, step?: string): Promise<{ open: boolean; found: boolean }> {
    const wc = this.pageWc()
    if (!this.isOpen() || !wc) return { open: false, found: false }
    if (step) this.setStep(step)
    await wc.insertCSS(POINT_CSS).catch(() => undefined)
    const found = !!(await wc.executeJavaScript(this.deps.page.pageScript(pointAt, { target })).catch(() => false))
    return { open: true, found }
  }

  /** Closes the view; `done` («Listo») lets the conversation that opened it go on. Faro goes back as it was. */
  close(done: boolean) {
    const win = this.win
    if (!win) return
    const conversationId = this.conversationId
    this.win = null
    try {
      if (done) this.deps.done(conversationId)
      else this.deps.closed()
    } catch {}
    this.teardown(win)
  }

  /** The window went some other way (the system closed it): as ×. */
  private windowClosed(win: BaseWindow) {
    if (this.win !== win) return
    this.win = null
    try {
      this.deps.closed()
    } catch {}
    this.teardown(win)
  }

  private teardown(win: BaseWindow) {
    this.unfollow?.()
    this.unfollow = null
    for (const v of [this.page, this.bar]) {
      try {
        if (v && !v.webContents.isDestroyed()) v.webContents.close()
      } catch {}
    }
    this.page = null
    this.bar = null
    this.place = null
    this.conversationId = null
    if (!win.isDestroyed()) win.close()
    const rest = this.resting
    this.resting = null
    const parent = this.deps.parent()
    if (rest && parent && !parent.isDestroyed()) {
      parent.setMinimumSize(rest.min[0], rest.min[1])
      parent.setBounds(rest.bounds, true)
      if (rest.maximized) parent.maximize()
      if (rest.fullScreen) parent.setFullScreen(true)
    }
  }
}
