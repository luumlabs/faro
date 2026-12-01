import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ActualView, barHtml, besideFaro, external, FARO_MIN_BESIDE, followFaro, mayNavigate, PARTITION, pathOf, placePath, stepText, VIEW_MAX, VIEW_MIN, withoutSecrets, withoutValues, type Rect } from '../src/actual-view.ts'

/*
 * Actual inside Faro (src/actual-view.ts), without Electron: where the view and Faro go, where it may navigate, the
 * bar, and the whole open → sign in → step → «Listo» path against stand-ins of Electron's windows and of Actual's web
 * client (which goes to /login when signed out). Nothing here opens a window or reaches any server.
 */

const screen1280: Rect = { x: 0, y: 25, width: 1280, height: 775 }

test('beside Faro: on a 1280 screen Faro moves left and narrows to 560, the view takes 720, nothing overlaps', () => {
  const faro = { x: 20, y: 40, width: 1240, height: 760 }
  const { faro: f, view: v } = besideFaro(faro, screen1280)
  assert.deepEqual(f, { x: 0, y: 40, width: FARO_MIN_BESIDE, height: 760 })
  assert.equal(v.width, VIEW_MIN)
  assert.equal(v.x, f.x + f.width, 'glued to Faro’s right edge')
  assert.equal(v.y, f.y)
  assert.equal(v.height, f.height)
  assert.ok(v.x + v.width <= screen1280.x + screen1280.width)
})

test('beside Faro: room enough, Faro stays put and the view is 720–980 wide', () => {
  const wide: Rect = { x: 0, y: 25, width: 2560, height: 1415 }
  const faro = { x: 300, y: 100, width: 1240, height: 820 }
  const { faro: f, view: v } = besideFaro(faro, wide)
  assert.deepEqual(f, faro)
  assert.equal(v.width, VIEW_MAX)
  assert.equal(v.x, 1540)
  // Some room: only as much as there is, never under 720.
  const mid = besideFaro({ x: 100, y: 100, width: 900, height: 700 }, { x: 0, y: 25, width: 1728, height: 1092 })
  assert.equal(mid.faro.x, 100)
  assert.equal(mid.view.width, 728)
  // Moving left is enough: Faro keeps its width.
  const move = besideFaro({ x: 600, y: 100, width: 900, height: 700 }, { x: 0, y: 25, width: 1728, height: 1092 })
  assert.equal(move.faro.width, 900)
  assert.equal(move.faro.x, 1728 - 900 - VIEW_MIN)
  assert.equal(move.view.width, VIEW_MIN)
})

test('beside Faro: a second screen to the left (negative x) works the same', () => {
  const left: Rect = { x: -1440, y: 0, width: 1440, height: 900 }
  const { faro: f, view: v } = besideFaro({ x: -1400, y: 50, width: 1200, height: 800 }, left)
  assert.equal(f.x, -1440)
  assert.equal(f.width, 1440 - VIEW_MIN)
  assert.equal(v.x + v.width, 0)
})

test('the view follows Faro when it moves or is resized', () => {
  assert.deepEqual(followFaro({ x: 10, y: 60, width: 600, height: 700 }, 720), { x: 610, y: 60, width: 720, height: 700 })
})

test('places: Actual’s own routes', () => {
  assert.equal(placePath('presupuesto'), '/budget')
  assert.equal(placePath('cuentas'), '/accounts')
  assert.equal(placePath('nueva-cuenta'), '/accounts')
  assert.equal(placePath('importar'), '/accounts')
  assert.equal(placePath('banco'), '/bank-sync')
  assert.equal(placePath('otra-cosa'), '/budget')
})

test('navigation: its own origin and https://, nothing else; new windows go out without any session', () => {
  const o = 'http://127.0.0.1:5198'
  assert.equal(mayNavigate(o, `${o}/accounts`), true)
  assert.equal(mayNavigate(o, 'https://www.enablebanking.com/'), true)
  for (const bad of ['http://127.0.0.1:47820/api/state', 'http://evil.example/', 'file:///etc/passwd', 'javascript:alert(1)', 'faro-actual:done']) assert.equal(mayNavigate(o, bad), false, bad)
  assert.equal(external(o, 'https://actualbudget.org/docs/'), 'https://actualbudget.org/docs/')
  assert.equal(external(o, `${o}/openid-cb?token=x`), null, 'Actual itself never leaves Faro')
  assert.equal(external(o, 'http://example.com/'), null)
  assert.equal(pathOf(`${o}/login?x=1`), '/login')
})

test('the outline for the agent never carries a field’s value', () => {
  assert.equal(withoutValues('[ae3] textbox "Token de SimpleFIN" value="abc-secreto"'), '[ae3] textbox "Token de SimpleFIN"')
  assert.equal(withoutValues('[ae4] button "Import"'), '[ae4] button "Import"')
})

test('the bar: the step escaped, «Listo», close with a name, the app’s tokens in both themes, one system face', () => {
  const html = barHtml('Paso 1 de 2 · <Crea> tu "cuenta"')
  assert.ok(html.includes('Paso 1 de 2 · &lt;Crea&gt; tu &quot;cuenta&quot;'))
  assert.ok(!html.includes('<Crea>'))
  assert.match(html, />Listo</)
  assert.match(html, /aria-label="Cerrar Actual"/)
  assert.match(html, /prefers-color-scheme:dark/)
  assert.match(html, /#161513/)
  assert.match(html, /-apple-system/)
  assert.doesNotMatch(html, /Newsreader|Georgia|Times|font-style:\s*italic/)
  assert.match(html, /prefers-reduced-motion/)
  assert.equal(stepText('  Uno\n dos  '), 'Uno dos')
  assert.equal(stepText(42), '')
  assert.equal(stepText('x'.repeat(300)).length, 120)
})

// ── The whole path with stand-ins of Electron and of Actual's web client ──

type Listener = (...a: any[]) => void
class Emitter {
  private ls = new Map<string, Listener[]>()
  on(e: string, l: Listener) {
    this.ls.set(e, [...(this.ls.get(e) ?? []), l])
    return this
  }
  once(e: string, l: Listener) {
    const w = (...a: any[]) => (this.removeListener(e, w), l(...a))
    return this.on(e, w)
  }
  removeListener(e: string, l: Listener) {
    this.ls.set(
      e,
      (this.ls.get(e) ?? []).filter((x) => x !== l),
    )
    return this
  }
  emit(e: string, ...a: any[]) {
    for (const l of this.ls.get(e) ?? []) l(...a)
  }
  count(e: string) {
    return (this.ls.get(e) ?? []).length
  }
}

/** Actual's web client: signed out it lands on /login; /openid-cb takes the session and goes to /. */
class FakeContents extends Emitter {
  url = ''
  loads: string[] = []
  scripts: string[] = []
  closed = false
  signedIn: boolean
  /** Actual drops the sign-in's connection: Electron fails the load and names the whole address. */
  failSignIn = false
  session = { setPermissionRequestHandler() {} }
  constructor(signedIn = false) {
    super()
    this.signedIn = signedIn
  }
  async loadURL(url: string) {
    this.loads.push(url)
    const u = new URL(url)
    if (u.protocol === 'data:') return void (this.url = url)
    if (u.pathname === '/openid-cb' && this.failSignIn) {
      this.emit('did-fail-load', {}, -324, 'ERR_EMPTY_RESPONSE', url, true)
      throw Object.assign(new Error(`ERR_EMPTY_RESPONSE (-324) loading '${url}'`), { errno: -324, code: 'ERR_EMPTY_RESPONSE', url })
    }
    if (u.pathname === '/openid-cb') {
      this.signedIn = !!u.searchParams.get('token')
      this.url = `${u.origin}/`
      return
    }
    this.url = `${u.origin}${u.pathname === '/' ? (this.signedIn ? '/budget' : '/login') : u.pathname}`
  }
  getURL() {
    return this.url
  }
  async executeJavaScript(code: string) {
    this.scripts.push(code)
    const m = code.match(/history\.pushState\(null, '', "([^"]+)"\)/)
    if (m) this.url = new URL(m[1]!, this.url).href
    return true
  }
  async insertCSS() {}
  isDestroyed() {
    return this.closed
  }
  close() {
    this.closed = true
  }
  setWindowOpenHandler() {}
}

function electronStandIns(signedIn = false, failSignIn = false) {
  const made: { windows: any[]; views: any[]; sessions: string[]; ua: string[] } = { windows: [], views: [], sessions: [], ua: [] }
  class BaseWindow extends Emitter {
    bounds: Rect
    opts: any
    destroyed = false
    shown = false
    children: any[] = []
    contentView = { addChildView: (v: any) => this.children.push(v) }
    constructor(opts: any) {
      super()
      this.opts = opts
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height }
      made.windows.push(this)
    }
    getBounds() {
      return { ...this.bounds }
    }
    getContentBounds() {
      return { ...this.bounds }
    }
    setBounds(b: Rect) {
      this.bounds = { ...b }
    }
    show() {
      this.shown = true
    }
    isDestroyed() {
      return this.destroyed
    }
    close() {
      if (this.destroyed) return
      this.destroyed = true
      this.emit('closed')
    }
  }
  class WebContentsView {
    webContents: FakeContents
    bounds: Rect | null = null
    prefs: any
    constructor(o: any) {
      this.prefs = o?.webPreferences
      // The first view made is the bar (data: page), the second is Actual.
      this.webContents = new FakeContents(made.views.length === 0 ? false : signedIn)
      if (made.views.length > 0) this.webContents.failSignIn = failSignIn
      made.views.push(this)
    }
    setBounds(b: Rect) {
      this.bounds = b
    }
  }
  const ses = {
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    getUserAgent: () => 'Chrome',
    setUserAgent: (_ua: string, langs: string) => made.ua.push(langs),
  }
  const electron = {
    BaseWindow: BaseWindow as any,
    WebContentsView: WebContentsView as any,
    screen: { getDisplayMatching: () => ({ workArea: screen1280 }) },
    shell: { openExternal: async () => {} },
    session: { fromPartition: (p: string) => (made.sessions.push(p), ses as any) },
  }
  return { electron, made }
}

/** Faro's own window, as far as the view touches it. */
class FakeFaro extends Emitter {
  bounds: Rect = { x: 20, y: 40, width: 1240, height: 760 }
  min: [number, number] = [760, 560]
  full = false
  max = false
  destroyed = false
  getBounds() {
    return { ...this.bounds }
  }
  setBounds(b: Rect) {
    this.bounds = { ...b }
    this.emit('resize')
  }
  getMinimumSize() {
    return [...this.min]
  }
  setMinimumSize(w: number, h: number) {
    this.min = [w, h]
  }
  isFullScreen() {
    return this.full
  }
  setFullScreen(v: boolean) {
    this.full = v
    if (!v) queueMicrotask(() => this.emit('leave-full-screen'))
  }
  isMaximized() {
    return this.max
  }
  maximize() {
    this.max = true
  }
  isDestroyed() {
    return this.destroyed
  }
}

function view(o: { signedIn?: boolean; failSignIn?: boolean; session?: () => Promise<{ origin: string; token: string }> } = {}) {
  const { electron, made } = electronStandIns(o.signedIn, o.failSignIn)
  const faro = new FakeFaro()
  const events: string[] = []
  const logs: string[] = []
  const v = new ActualView({
    electron,
    page: { pageScript: ((fn: any, arg: any) => `(${String(fn)})(L, ${JSON.stringify(arg)})`) as any, outline: (() => undefined) as any, fitOutline: ((lines: any[]) => ({ shown: lines, up: 0, down: 0 })) as any },
    parent: () => faro as any,
    session: o.session ?? (async () => ({ origin: 'http://127.0.0.1:5198', token: 'tok-vista' })),
    done: (c) => events.push(`done:${c}`),
    closed: () => events.push('closed'),
    log: (m) => logs.push(m),
    timeoutMs: 400,
  })
  return { v, faro, made, events, logs }
}

test('open: «/» first, then /login, then the session through /openid-cb, then the place; beside Faro, which narrows', async () => {
  const { v, faro, made, events } = view()
  const r = await v.open({ place: 'cuentas', step: 'Paso 1 de 2 · Crea tu cuenta', conversationId: 'cnv_1' })
  assert.deepEqual(r, { opened: true, updated: false })
  const page = made.views[1].webContents as FakeContents
  assert.deepEqual(page.loads, ['http://127.0.0.1:5198/', 'http://127.0.0.1:5198/openid-cb?token=tok-vista'])
  assert.equal(pathOf(page.url), '/accounts')
  // Its own session, isolated, Spanish first, no preload and no Node.
  assert.deepEqual(made.sessions, [PARTITION])
  assert.deepEqual(made.ua, ['es-ES,es;q=0.9'])
  const prefs = made.views[1].prefs
  assert.equal(prefs.sandbox, true)
  assert.equal(prefs.contextIsolation, true)
  assert.equal(prefs.nodeIntegration, false)
  assert.equal(prefs.preload, undefined)
  // Beside Faro, never over it: Faro moved and narrowed, its minimum dropped to 560 while the view is open.
  const win = made.windows[0]
  assert.equal(win.opts.parent, faro)
  assert.deepEqual(faro.bounds, { x: 0, y: 40, width: 560, height: 760 })
  assert.deepEqual(faro.min, [560, 560])
  assert.equal(win.bounds.x, 560)
  assert.equal(win.bounds.width, 720)
  assert.equal(v.restingBounds()!.width, 1240, 'what main.ts saves is Faro’s own size')
  // The bar sits on top, Actual under it.
  assert.equal(made.views[0].bounds.height, 52)
  assert.equal(made.views[1].bounds.y, 52)
  assert.ok(win.shown)
  assert.deepEqual(events, [])
  // Faro moves: the view follows it.
  faro.setBounds({ x: 30, y: 60, width: 560, height: 700 })
  assert.deepEqual(win.bounds, { x: 590, y: 60, width: 720, height: 700 })
})

test('open again: only the step changes (with the place, in the same session), nothing reloads', async () => {
  const { v, made } = view()
  await v.open({ place: 'cuentas', step: 'Paso 1 de 2', conversationId: 'cnv_1' })
  const page = made.views[1].webContents as FakeContents
  const bar = made.views[0].webContents as FakeContents
  const loads = page.loads.length
  const r = await v.open({ place: 'banco', step: 'Paso 2 de 2 · Enlaza tu banco' })
  assert.deepEqual(r, { opened: false, updated: true })
  assert.equal(page.loads.length, loads, 'no reload')
  assert.equal(pathOf(page.url), '/bank-sync')
  assert.ok(bar.scripts.some((s) => s.includes('Paso 2 de 2 · Enlaza tu banco')))
  assert.equal(made.windows.length, 1)
})

test('two opens at once make one window: the second waits for the first and only changes its step (audit 2026-11-10)', async () => {
  // The session takes a moment (the server signs in to Actual): both calls used to pass «not open yet» meanwhile.
  let sessions = 0
  const { v, faro, made, events } = view({ session: async () => (sessions++, await new Promise((r) => setTimeout(r, 30)), { origin: 'http://127.0.0.1:5198', token: 'tok-vista' }) })
  const [a, b] = await Promise.all([v.open({ place: 'cuentas', step: 'Paso 1 de 2', conversationId: 'cnv_1' }), v.open({ place: 'banco', step: 'Paso 2 de 2 · Enlaza tu banco' })])
  assert.deepEqual(a, { opened: true, updated: false })
  assert.deepEqual(b, { opened: false, updated: true })
  assert.equal(made.windows.length, 1, 'one window, none left behind')
  assert.equal(made.views.length, 2, 'one bar and one page')
  assert.equal(sessions, 1, 'one session asked of the server')
  assert.equal(pathOf((made.views[1].webContents as FakeContents).url), '/bank-sync')
  assert.ok((made.views[0].webContents as FakeContents).scripts.some((s) => s.includes('Paso 2 de 2 · Enlaza tu banco')))
  // Faro's own size is the one from before the view, not the narrowed one a second window would have seen.
  assert.equal(v.restingBounds()!.width, 1240)
  v.close(true)
  assert.deepEqual(events, ['done:cnv_1'])
  assert.deepEqual(faro.bounds, { x: 20, y: 40, width: 1240, height: 760 })
  assert.deepEqual(faro.min, [760, 560])
  assert.ok(made.windows[0].destroyed)
  // An opening that fails does not hold the next one back.
  let fail = true
  const again = view({ session: async () => { if (fail) throw new Error('Actual no está en marcha'); return { origin: 'http://127.0.0.1:5198', token: 't' } } })
  const [x, y] = await Promise.allSettled([again.v.open({}), again.v.open({})])
  assert.equal(x.status, 'rejected')
  assert.equal(y.status, 'rejected')
  fail = false
  assert.deepEqual(await again.v.open({}), { opened: true, updated: false })
  assert.equal(again.made.windows.length, 1)
})

test('«Listo» tells the server with the conversation that opened it; × only closes; Faro goes back as it was', async () => {
  const a = view()
  await a.v.open({ place: 'cuentas', step: 'Paso 1', conversationId: 'cnv_1' })
  const bar = a.made.views[0].webContents as FakeContents
  bar.emit('console-message', { message: 'faro-actual:done' })
  assert.deepEqual(a.events, ['done:cnv_1'])
  assert.equal(a.v.isOpen(), false)
  assert.deepEqual(a.faro.bounds, { x: 20, y: 40, width: 1240, height: 760 })
  assert.deepEqual(a.faro.min, [760, 560])
  assert.ok((a.made.views[1].webContents as FakeContents).closed)
  assert.equal(a.faro.count('move'), 0, 'it stopped following Faro')

  const b = view()
  await b.v.open({ place: 'presupuesto', step: 'Tu presupuesto' })
  ;(b.made.views[0].webContents as FakeContents).emit('console-message', { message: 'faro-actual:close' })
  assert.deepEqual(b.events, ['closed'])

  // From Ajustes: «Listo» carries no conversation (the server resumes nothing).
  const c = view()
  await c.v.open({ place: 'presupuesto' })
  ;(c.made.views[0].webContents as FakeContents).emit('console-message', { message: 'faro-actual:done' })
  assert.deepEqual(c.events, ['done:null'])
})

test('full screen is left to open the view and comes back after; a hidden Faro closes it', async () => {
  const { v, faro, events } = view()
  faro.full = true
  await v.open({ place: 'presupuesto', conversationId: 'cnv_1' })
  assert.equal(faro.full, false)
  faro.emit('hide')
  assert.deepEqual(events, ['closed'])
  assert.equal(faro.full, true)
})

test('still signed in (a view not closed cleanly): no session goes in, it just opens', async () => {
  const { v, made } = view({ signedIn: true })
  await v.open({ place: 'presupuesto' })
  const page = made.views[1].webContents as FakeContents
  assert.deepEqual(page.loads, ['http://127.0.0.1:5198/'])
  assert.equal(pathOf(page.url), '/budget')
})

test('Actual not running: nothing opens and the reason comes back', async () => {
  const { v, made, faro } = view({ session: async () => Promise.reject(new Error('Actual no está en marcha.')) })
  await assert.rejects(v.open({ place: 'presupuesto' }), /no está en marcha/)
  assert.equal(made.windows.length, 0)
  assert.deepEqual(faro.bounds, { x: 20, y: 40, width: 1240, height: 760 })
})

test('reading and pointing without a view say so', async () => {
  const { v } = view()
  assert.deepEqual(await v.screen(), { open: false })
  assert.deepEqual(await v.point('Import'), { open: false, found: false })
})

test('the session never comes back in an error: a failed sign-in says a fixed sentence and logs the path only', async () => {
  const { v, made, events, logs } = view({ failSignIn: true, session: async () => ({ origin: 'http://127.0.0.1:5195', token: 'SECRET-TOKEN-1234' }) })
  const err: Error = await v.open({ place: 'cuentas', conversationId: 'cnv_1' }).then(
    () => assert.fail('it should not open'),
    (e: Error) => e,
  )
  assert.doesNotMatch(err.message, /SECRET|token=|openid-cb|127\.0\.0\.1/)
  assert.match(err.message, /Actual/)
  assert.equal(v.isOpen(), false, 'nothing stays open')
  assert.deepEqual(events, ['closed'], 'the server ends the session it handed out')
  // Electron prints the whole address of a failed load when nobody listens: the view listens, and notes the path.
  assert.equal((made.views[1].webContents as FakeContents).count('did-fail-load'), 1)
  assert.deepEqual(logs, ['page did not load: /openid-cb (ERR_EMPTY_RESPONSE -324)'])
  assert.ok(!logs.join(' ').includes('SECRET'))
})

test('withoutSecrets: what goes back to the server never carries a session or key, whatever error it is', () => {
  assert.equal(withoutSecrets("ERR_EMPTY_RESPONSE (-324) loading 'http://127.0.0.1:5195/openid-cb?token=SECRET-TOKEN-1234'"), "ERR_EMPTY_RESPONSE (-324) loading 'http://127.0.0.1:5195/openid-cb?token=…'")
  assert.equal(withoutSecrets('http://x/cb?code=abc&state=1 and access_token=zz#f'), 'http://x/cb?code=…&state=1 and access_token=…#f')
  assert.equal(withoutSecrets('Actual no está en marcha.'), 'Actual no está en marcha.')
})
