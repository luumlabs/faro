import { app, BrowserWindow, clipboard, ClipboardItem, nativeImage, session, webContents } from 'electron'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { AgentBrowser, useTestNetwork } from '../../src/agent-browser'
import { NEW_TABS_A_MINUTE, POPUPS_A_MINUTE } from '../../src/agent-popup'
import { pageScript, pointProbe } from '../../src/agent-page'
import { focusProbe } from '../../src/remote-input'
import { CertificateAsks } from '../../src/client-certificate'
import { BrowserBridge } from '../../../server/src/services/bridge'
import { browserTools } from '../../../server/src/tools/browser'
import { urlOrigin } from '../../../server/src/tools/provenance'
import { fillMedia } from '../../../server/src/tools/visual-media'
import { readBoard } from '../../../server/src/tools/visual-schema'
import { noteHerCodes } from '../../../server/src/tools/her-codes'
import { siteCovers, siteNear } from '../../../server/src/services/sites'
import { startSite, type Site } from './site'
import { bus } from '../../../server/src/bus'

/*
 * The agents' browser, for real: this runs inside the project's Electron (run.mjs builds and starts it), with the
 * real agent-browser.ts and its proxy, a temporary profile folder, the server's real bridge and browser tools, and a
 * test site on this Mac. A stand-in DNS gives the site's names public documentation addresses (198.51.100.x) that
 * the proxy then reaches on 127.0.0.1; everything else (127.0.0.1 by number, localhost, the LAN, a rebinding name)
 * meets the same checks as in the app. Nothing here touches the person's Faro, her profiles or the internet.
 *
 * entrar.otro-sitio.test is the same test site under the name of a site she never named nor used with Faro.
 *
 * Two names are a real service's: account.proton.me, the sign-in host of a service whose logins the Cofre saves under
 * the service itself (server/src/services/sites.ts), and pass.proton.me, a password manager (shared/vault-hosts.ts).
 * They are the same test site on this Mac under those names, so the rules for such hosts are the ones that run; no
 * request for them, on any port, can leave this Mac.
 *
 * Phase 1 runs the scenarios and ends the hard way, two seconds after the last page set a cookie: kill -9, as Faro's
 * quit watchdog or a crash ends it (Chromium alone writes cookies to disk only every 30 s or so; agent-browser.ts
 * flushes them 1.5 s after a page changes). Phase 2 starts again on the same folder and checks the cookie survived.
 * --graceful ends phase 1 with process.exit instead; --exit-wait MS changes the two seconds.
 */

const args = process.argv.slice(2)
const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const dir = opt('--dir')!
const phase = Number(opt('--phase') ?? 1)
const only = opt('--only')?.split(',')
/**
 * --screen WxH: the agents' windows as on a display whose work area (the screen without the menu bar and the Dock) is
 * W×H, like GitHub's runner (1024×768, 1024×670 of it for windows). A window made bigger than that is made to fit, as
 * the system does there; the sizes Faro gives it afterwards (her phone's) are left as they are.
 */
const screen = opt('--screen')?.match(/^(\d+)x(\d+)$/)?.slice(1).map(Number)
if (opt('--screen') && !screen) throw new Error(`--screen ${opt('--screen')}: va como ANCHOxALTO, por ejemplo 1024x670`)

app.commandLine.appendSwitch('host-resolver-rules', 'MAP *.faro.test 127.0.0.1, MAP entrar.otro-sitio.test 127.0.0.1')
app.setName('FaroBrowserHarness')
app.setPath('userData', join(dir, 'profile'))
app.dock?.hide()
app.on('window-all-closed', () => undefined)

const AGENT = 'harness'
const PARTITION = `persist:agent-${AGENT}`
const KEY = 'cnv_harness'

// ── Stand-in DNS ──
const PUBLIC: Record<string, string> = { 'worker.faro.test': '198.51.100.18', 'shop.faro.test': '198.51.100.10', 'pay.faro.test': '198.51.100.11', 'id.faro.test': '198.51.100.14', 'account.proton.me': '198.51.100.15', 'pass.proton.me': '198.51.100.16', 'entrar.otro-sitio.test': '198.51.100.17', 'lan.faro.test': '192.168.1.20' }
let rebindAsks = 0
useTestNetwork({
  async resolve(host) {
    // Rebinding: the first answer is public (what a check made elsewhere sees), every later one is this Mac.
    if (host === 'rebind.faro.test') return ++rebindAsks === 1 ? ['198.51.100.12'] : ['127.0.0.1']
    return PUBLIC[host] ? [PUBLIC[host]!] : []
  },
  reach: (ip) => (ip.startsWith('198.51.100.') ? '127.0.0.1' : ip),
})

/** Every window made during the run that was shown or took the focus: there must be none, whatever the scenario. */
const shown: string[] = []
/** How many windows Chromium or Faro made so far (the ones destroyed at once too). */
let windowsMade = 0
app.on('browser-window-created', (_e, w) => {
  windowsMade++
  if (screen) {
    const [width, height] = w.getSize()
    if (width > screen[0]! || height > screen[1]!) w.setSize(Math.min(width, screen[0]!), Math.min(height, screen[1]!))
  }
  for (const what of ['show', 'focus'] as const) w.on(what as 'show', () => shown.push(`${what}: ${w.isDestroyed() ? '(cerrada)' : w.webContents.getURL()}`))
})

interface Result {
  name: string
  ok: boolean
  detail: string
  ms: number
}
const results: Result[] = []

async function main() {
  await app.whenReady()
  mkdirSync(join(dir, 'site'), { recursive: true })
  // Faro's data folder, which the app always has: what the tools make in it (the copies an upload hands the page, in
  // runtimes/subidas) is made one folder at a time inside it, never with the folder itself.
  mkdirSync(join(dir, 'data'), { recursive: true })
  const site = await startSite(join(dir, 'site'), phase === 2 ? JSON.parse(readFileSync(join(dir, 'ports.json'), 'utf8')) : undefined)
  writeFileSync(join(dir, 'ports.json'), JSON.stringify({ http: site.http, https: site.https }))
  // The throwaway certificate is trusted by this profile only, for the test names only.
  session.fromPartition(PARTITION).setCertificateVerifyProc((req, cb) => cb(/\.faro\.test$/.test(req.hostname) || /^(account|pass)\.proton\.me$/.test(req.hostname) || req.hostname === 'entrar.otro-sitio.test' ? 0 : -2))

  // The server's real bridge, behind a local WebSocket like /api/bridge (the first message authenticates).
  const bridge = new BrowserBridge()
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise((r) => wss.once('listening', r))
  const token = 'tok_harness'
  wss.on('connection', (ws) => ws.once('message', (m) => (JSON.parse(String(m)).token === token ? bridge.attach(ws as any) : ws.close())))
  const url = `ws://127.0.0.1:${(wss.address() as any).port}`
  const browser = new AgentBrowser(url.replace('ws:', 'http:'), token, () => true, async (path) => new WebSocket(url + path))
  void browser.connect()
  for (let i = 0; i < 100 && !bridge.connected; i++) await sleep(50)

  const H = `http://shop.faro.test:${site.http}`
  const S = `https://shop.faro.test:${site.https}`
  const said: any[] = []
  // Her mode and the settings the tools read, as the gate would say.
  let mode: 'ask' | 'auto' = 'ask'
  const settings = new Map<string, unknown>()
  /** The Cofre, for the scenarios that sign in with it: its real rule for which login goes on which host, and nothing else of it. */
  const cofre: { id: string; kind: 'login'; label: string; username: string; password: string; domains: string[]; agents: string[] }[] = []
  const ctx: any = {
    app: {
      bridge,
      policy: { autonomy: () => mode },
      conversations: { messages: () => said },
      activity: { add() {} },
      vault: {
        activeAuthorization: () => undefined,
        loginsFor: (domain: string, agentId: string) => cofre.filter((i) => i.domains.some((d) => siteCovers(d, domain) || siteNear(d, domain)) && i.agents.includes(agentId)),
        list: () => cofre,
        cards: () => [],
        secret: async (id: string) => ({ password: cofre.find((i) => i.id === id)!.password }),
      },
      db: { setting: (k: string, d: unknown) => (settings.has(k) ? settings.get(k) : d), setSetting() {} },
      agents: { main: () => ({ id: AGENT }) },
      options: { dataDir: join(dir, 'data') },
      notifications: { send() {} },
    },
    agent: { id: AGENT, name: 'Faro' },
    conversationId: KEY,
    tainted: false,
    signal: new AbortController().signal,
  }
  const call = (op: string, params: Record<string, unknown> = {}, timeout = 45_000) => bridge.call<any>(op, { sessionKey: KEY, ...params }, timeout)
  const open = (u: string) => call('open', { url: u, agentId: AGENT, legacy: false })
  /** A browser tool as the agent runs it: describe (what the gate would weigh), then run; errors as the model reads them. */
  const tool = async (name: string, a: Record<string, unknown>) => {
    const t = browserTools.find((x) => x.name === name)!
    try {
      const action = await t.describe(a as any, ctx)
      const r = await t.run(a as any, { ...ctx, action })
      said.push({ role: 'tool', content: r.content })
      return r.content as string
    } catch (e: any) {
      return `Error: ${e?.message ?? e}`
    }
  }
  const snap = (a: Record<string, unknown> = { full: true }) => tool('browser_snapshot', a)
  // The host page can be ready while Chromium is still attaching the second fixture frame.
  // Start measuring the cursor or typing only after the frame control is present in the reading.
  const openFrames = async (origin: string) => {
    await open(`${origin}/frames`)
    const deadline = Date.now() + 6000
    let reading = await snap()
    const ready = (text: string) => /f\d+:e\d+\] button "Dentro"/.test(text) && /f\d+:e\d+\] textbox "Titular/.test(text)
    while (!ready(reading) && Date.now() < deadline) {
      await sleep(50)
      reading = await snap()
    }
    expect(ready(reading), 'la página de prueba no presentó los dos controles de sus marcos')
    return reading
  }
  /** The ref of the first element line matching `re` in a reading. */
  const ref = (text: string, re: RegExp) => {
    const line = text.split('\n').find((l) => re.test(l) && /\[(f\d+:)?e\d+\]/.test(l))
    if (!line) throw new Error(`no hay elemento ${re} en la lectura:\n${text.slice(0, 1500)}`)
    return line.match(/\[((?:f\d+:)?e\d+)\]/)![1]!
  }
  const text = async () => (await call('text')).text as string
  const internal = browser as any
  /** The window the conversation shows (a pop-up while one is open), and whether one is. */
  const front = (): BrowserWindow => internal.sessions.get(KEY).win
  const popupOpen = () => !!internal.sessions.get(KEY)?.opener
  /** Each scenario starts with the whole minute's allowance of pop-ups (agent-popup.ts): the ones before it are not its own. */
  const openPage = async (u: string) => {
    const r = await open(u)
    Object.assign(internal.sessions.get(KEY), { popups: [], newTabs: [] })
    return r
  }
  const until = async (check: () => unknown, what: string, tries = 120) => {
    for (let i = 0; i < tries && !(await check()); i++) await sleep(50)
    if (!(await check())) throw new Error(what)
  }
  /** Where the page in front is scrolled to, and how far down it goes, as the reading counts it («(el final)»). */
  const scrollOf = (): Promise<{ y: number; end: number }> =>
    front().webContents.executeJavaScript('(() => { const de = document.scrollingElement || document.documentElement; return { y: de.scrollTop, end: de.scrollHeight - innerHeight - 2 } })()')
  /**
   * After a key that scrolls (End): where the page gets to, moving as with a person's End, a frame at a time. Waits
   * until it gets to the end, or stops short of it (still for half a second since it last moved), up to `cap` ms;
   * `from` is where it was before the key.
   */
  const scrollSettles = async (from: { y: number; end: number }, cap: number) => {
    const t0 = Date.now()
    let at = from, moved = false, since = t0
    while (at.y < at.end && !(moved && Date.now() - since >= 500) && Date.now() - t0 < cap) {
      await sleep(50)
      const now = await scrollOf()
      if (now.y !== at.y) {
        moved = true
        since = Date.now()
      }
      at = now
    }
    return { ...at, ms: Date.now() - t0 }
  }

  async function scenario(name: string, fn: () => Promise<string | void>) {
    if (only && !only.some((o) => name.toLowerCase().includes(o.toLowerCase()))) return
    const t0 = Date.now()
    try {
      const detail = (await fn()) ?? ''
      // Whatever the scenario did (pop-ups included), nothing of the agents' browser was ever on her screen.
      const visible = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.isVisible()).length
      if (shown.length || visible) throw new Error(`una ventana se mostró o tomó el foco: ${shown.join(' · ') || `${visible} visible(s)`}`)
      results.push({ name, ok: true, detail, ms: Date.now() - t0 })
      console.log(`PASS ${name} (${Date.now() - t0} ms)${detail ? ` — ${detail}` : ''}`)
    } catch (e: any) {
      results.push({ name, ok: false, detail: String(e?.message ?? e), ms: Date.now() - t0 })
      console.log(`FAIL ${name}: ${e?.message ?? e}`)
    }
  }
  const expect = (cond: unknown, msg: string) => {
    if (!cond) throw new Error(msg)
  }

  if (phase === 1) {
    await scenario('colaboración: controles reales, Enter, cambio tardío, origen y revocación conservan cookies', async () => {
      await open(`${S}/collaboration`)
      const internal = browser as any
      const session = internal.sessions.get(KEY)
      const wc = session.win.webContents
      // The synthetic HTTPS site uses an ephemeral port. Inject only the already-parsed lease here;
      // production's wire parser rejects ports and has separate tests. All DOM/network gates are real.
      const lease = { requestId: 'col_harness', origin: S, expiresAt: Date.now() + 30_000 }
      session.collaboration = lease; internal.collaborationLeases.set(KEY, lease)
      const rejected = async (operation: Promise<unknown>, label: string) => {
        let blocked = false
        try { await operation } catch { blocked = true }
        expect(blocked, `la operación fuera de alcance no fue rechazada: ${label}`)
      }
      try {
        let reading = await snap()
        const login = ref(reading, /button "Sign in"/)
        await call('click', { ref: login })
        expect(await wc.executeJavaScript('window.logins') === 1, 'el clic real de inicio de sesión no se ejecutó')
        await wc.executeJavaScript("document.getElementById('login-user').focus()")
        const focused = await call('focused')
        expect(focused.formLogin && focused.submitLabel === 'Sign in', 'Enter no recibió el contexto del formulario')
        await call('key', { key: 'Enter' })
        expect(await wc.executeJavaScript('window.logins') === 2, 'Enter no envió el formulario de acceso')
        reading = await snap()
        await rejected(call('click', { ref: ref(reading, /Send message/) }), 'Send message')
        expect(await wc.executeJavaScript('window.sends') === 0, 'se envió un mensaje')
        const mutable = ref(reading, /Continue/)
        await wc.executeJavaScript("document.getElementById('mutable').disabled=true; setTimeout(()=>{const b=document.getElementById('mutable');b.textContent='Send message';b.disabled=false},150)")
        await rejected(call('click', { ref: mutable }), 'botón cambiado')
        expect(await wc.executeJavaScript('window.sends') === 0, 'un botón cambiado durante la espera ejecutó un envío')
        reading = await snap()
        await call('click', { ref: ref(reading, /Sign in externally/) }).catch(() => undefined)
        expect(wc.getURL().startsWith(S + '/collaboration'), 'la navegación escapó al origen autorizado')
        await wc.executeJavaScript("document.getElementById('mutable').textContent='Continue'")
        reading = await snap()
        await wc.executeJavaScript("document.getElementById('mutable').disabled=true;setTimeout(()=>document.getElementById('mutable').disabled=false,250)")
        const inFlight = call('click', { ref: ref(reading, /Continue/) })
        const rejection = rejected(inFlight, 'clic revocado')
        await sleep(40); lease.expiresAt = 0
        await call('collaboration_revoke')
        await rejection
        expect(await wc.executeJavaScript('window.sends') === 0, 'el clic pendiente sobrevivió a la revocación')
        await rejected(call('snapshot', { full: true }), 'lectura revocada')
        const cookies = await wc.session.cookies.get({ url: S })
        expect(cookies.some((c: any) => c.name === 'collaboration_fixture' && c.value === 'retained'), 'revocar borró la sesión del destinatario')
        writeFileSync(join(dir, 'collaboration.png'), (await wc.capturePage()).toPNG())
        expect(!session.win.isVisible(), 'la prueba activó la ventana oculta')
        return '2 inicios de sesión sintéticos; 0 envíos; origen exacto; permiso revocado; cookie conservada'
      } finally { session.collaboration = undefined; internal.collaborationLeases.delete(KEY) }
    })
    await scenario('live stream: estados, heartbeat, reintento, desconexión y capturas tardías', async () => {
      const events: any[] = []
      const unsubscribe = bus.subscribe(e => { if (['browser.frame', 'browser.stream'].includes(e.type) && e.sessionKey === KEY) events.push(e) })
      const internal = browser as any
      const capture = internal.captureImage
      const passFor = internal.passFor
      const until = async (check: () => boolean, tries = 100, message = 'no llegó el evento esperado') => { for (let i = 0; i < tries && !check(); i++) await sleep(50); expect(check(), message) }
      const frames = () => events.filter(e => e.type === 'browser.frame')
      const streams = () => events.filter(e => e.type === 'browser.stream')
      let privateWindow: BrowserWindow | undefined
      try {
        // «No hay ventana» is the first thing it says: the scenario before this one left its window open. Closed
        // the way Faro closes one (a window destroyed behind its back is a page closing it, and is opened again).
        for (const s of internal.sessions.values()) internal.destroy(s)
        internal.sessions.clear()
        bridge.watch(KEY, true)
        await until(() => streams().some(e => e.state === 'unavailable' && e.code === 'no_session'))
        bridge.watch(KEY, false)
        await open(`${H}/`)
        const target = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith(H))!
        const still = await capture.call(browser, target.webContents)
        internal.captureImage = async () => still
        bridge.watch(KEY, true)
        await until(() => frames().length > 0)
        const count = frames().length
        const ready = streams().filter(e => e.state === 'ready').length
        await until(() => streams().filter(e => e.state === 'ready').length > ready)
        // Stream status and image use separate clocks and WebSocket messages; a heartbeat can arrive first.
        await until(() => frames().length > count, 100, 'una ventana inmóvil debe renovar una imagen verificada; el heartbeat no renueva su autoridad')
        bridge.watch(KEY, true)
        await until(() => frames().length > count)
        internal.captureImage = async () => { throw new Error('PrivateFixtureMustNotEscape') }
        await until(() => streams().some(e => e.state === 'error'))
        const afterError = frames().length
        internal.captureImage = async () => still
        await until(() => frames().length > afterError)
        expect(!JSON.stringify(streams()).includes('PrivateFixture'), 'el error crudo salió al stream')

        const errorsBeforeHang = streams().filter(e => e.state === 'error').length
        let releaseHung!: (image: any) => void
        internal.captureImage = () => new Promise(resolve => { releaseHung = resolve })
        // A capture that never ends is given up after 4 s, and only the third in a row is an error (live-frame.ts
        // CAPTURE_PATIENCE): until then she is told «cargando» over the picture she has.
        await until(() => streams().filter(e => e.state === 'error').length > errorsBeforeHang, 400)
        const beforeRetry = frames().length
        internal.captureImage = async () => still
        bridge.watch(KEY, true)
        await until(() => frames().length > beforeRetry)
        const recovered = frames().length
        releaseHung(still)
        await sleep(100)
        expect(frames().length === recovered, 'el resultado colgado sustituyó el frame del reintento')

        let began = false, release!: (image: any) => void
        internal.captureImage = () => new Promise(resolve => { began = true; release = resolve })
        await until(() => began)
        bridge.watch(KEY, false); bridge.watch(KEY, true)
        await sleep(60)
        const beforeLate = frames().length
        internal.captureImage = async () => still
        release(still)
        await sleep(80)
        expect(frames().length === beforeLate, 'una captura anterior contaminó una nueva suscripción')
        await until(() => frames().length > beforeLate)

        // The stub pictures it with the other window's still: of the same size, as a real capture of it would be.
        privateWindow = new BrowserWindow({ show: false, width: target.getSize()[0], height: target.getSize()[1], webPreferences: { backgroundThrottling: false } })
        await privateWindow.loadURL('data:text/html,<title>Private fixture</title>Fixture only')
        const privateSurface = { window: privateWindow, surfaceId: 'fixture-private-surface' }
        internal.passFor = (key: string) => key === KEY ? privateSurface : passFor.call(browser, key)
        await until(() => frames().some(e => e.private === true))
        const privateCount = streams().filter(e => e.state === 'private').length
        await until(() => streams().filter(e => e.state === 'private').length > privateCount)
        expect(streams().at(-1).state === 'private' && streams().at(-1).private === true, 'el heartbeat privado pareció público')
        expect(frames().filter(e => e.private).every(e => !e.cursor), 'la superficie privada expuso el cursor del agente')
        internal.captureImage = async () => { throw new Error('PrivateFixtureMustNotEscape') }
        await until(() => streams().at(-1)?.state === 'error' && streams().at(-1)?.private === true)
        const privateFramesBefore = frames().length
        await sleep(2200)
        expect(streams().at(-1).state === 'error', 'el fallo privado se anunció como heartbeat de éxito')
        internal.captureImage = async () => still
        bridge.watch(KEY, true)
        await until(() => frames().length > privateFramesBefore)
        expect(frames().at(-1)?.private === true, 'la recuperación de Pass no entregó imagen privada nueva')
        internal.passFor = passFor
        await until(() => frames().at(-1)?.private !== true)

        const beforeReconnect = frames().length
        internal.ws.close()
        await until(() => !bridge.connected)
        await until(() => bridge.connected && frames().length > beforeReconnect)
        expect(!target.isVisible(), 'el stream activó la ventana')
        return 'captura real oculta; stream finito, heartbeat, recuperación idéntica y reconexión con suscripción'
      } finally {
        internal.captureImage = capture; internal.passFor = passFor
        bridge.watch(KEY, false); unsubscribe(); privateWindow?.destroy()
      }
    })
    await scenario('cursor en frames: dos acciones, iframe y captura en segundo plano', async () => {
      const frames:any[]=[]
      const unsubscribe=bus.subscribe(e=>{if(e.type==='browser.frame'&&e.sessionKey===KEY)frames.push(e)})
      try {
        await open(`${H}/`); bridge.watch(KEY,true)
        const s=await snap()
        await call('hover',{ref:ref(s,/button "Pulsar"/)})
        for(let i=0;i<30&&!frames.some(f=>f.cursor);i++)await sleep(100)
        const first=frames.find(f=>f.cursor);expect(first?.cursor,'el stream no entregó cursor del agente')
        await call('type',{ref:ref(s,/textbox "Nombre/),text:'Cursor fixture'})
        for(let i=0;i<30&&!frames.some(f=>f.cursor?.sequence>first.cursor.sequence);i++)await sleep(100)
        const second=frames.find(f=>f.cursor?.sequence>first.cursor.sequence)
        expect(second?.cursor && (second.cursor.x!==first.cursor.x || second.cursor.y!==first.cursor.y),'el cursor no cambió entre controles')
        writeFileSync(join(dir,'cursor-stream.jpg'),Buffer.from(second.data,'base64'))
        const framed = await openFrames(H)
        frames.length = 0
        await call('type',{ref:ref(framed,/f\d+:e\d+\] textbox "Titular/),text:'Frame cursor'})
        for(let i=0;i<30&&!frames.some(f=>f.cursor);i++)await sleep(100)
        const child=frames.find(f=>f.cursor)
        expect(child?.cursor?.x>=0&&child.cursor.x<=1&&child.cursor.y>=0&&child.cursor.y<=1,'el cursor del iframe se perdió')
        expect(BrowserWindow.getAllWindows().filter(w=>/shop.faro.test/.test(w.webContents.getURL())).every(w=>!w.isVisible()),'la prueba trajo ventanas al frente')
        return `${frames.length} frames del iframe; cursor ${JSON.stringify(child.cursor)}`
      } finally { bridge.watch(KEY,false);unsubscribe() }
    })
    await scenario('página privada: lo que Faro no abre (este Mac, su red) se dice con una frase, nunca con una imagen en blanco', async () => {
      const events: any[] = []
      const unsubscribe = bus.subscribe((e) => { if (['browser.frame', 'browser.stream'].includes(e.type) && e.sessionKey === KEY) events.push(e) })
      const until = async (check: () => boolean, what: string) => { for (let i = 0; i < 120 && !check(); i++) await sleep(50); expect(check(), what) }
      const frames = () => events.filter((e) => e.type === 'browser.frame')
      const refused = () => events.some((e) => e.type === 'browser.stream' && e.state === 'withheld' && e.code === 'private_page')
      try {
        await open(`${H}/`)
        bridge.watch(KEY, true)
        await until(() => frames().length > 0, 'la página de antes no se vio')
        for (const [u, sentence] of [[`http://127.0.0.1:${site.http}/`, /este Mac o de la red local/], ['http://lan.faro.test/', /este Mac o de la red local/]] as const) {
          const said = await open(u).then((x) => `abrió ${x.url}`, (e) => String(e.message))
          expect(sentence.test(said), `${u}: ${said}`)
          events.length = 0
          await until(refused, `${u}: el stream no dijo que la página es privada`)
          // Past the moment a blank page is held back as «cargando» (live-frame.ts): still no picture of it.
          await sleep(6000)
          expect(!frames().length, `${u}: salió una imagen de la página rechazada`)
          expect(!JSON.stringify(events).includes(new URL(u).hostname), `${u}: su dirección viajó en el estado`)
          await open(`${H}/`)
          events.length = 0
          await until(() => frames().length > 0, `${u}: la imagen no volvió con la página siguiente`)
          expect(!refused(), `${u}: la página siguiente se sigue llamando privada`)
        }
        return 'withheld/private_page mientras la ventana está vacía; las imágenes vuelven con la página siguiente'
      } finally { bridge.watch(KEY, false); unsubscribe() }
    })
    await scenario('abrir http a través del proxy', async () => {
      const r = await open(`${H}/`)
      expect(r.title === 'Tienda Faro', `título ${r.title}`)
      expect(site.hits.some((h) => h.startsWith(`shop.faro.test:${site.http} /`)), 'la petición no llegó al sitio')
      return r.url
    })
    await scenario('abrir https (CONNECT por el proxy)', async () => {
      const r = await open(`${S}/landing`)
      expect(r.title === 'Llegada', `título ${r.title}`)
      return r.url
    })
    await scenario('identidad coherente: una navegación lleva las mismas pistas (Chromium y su versión) que el resto de sus peticiones', async () => {
      const read = async () => {
        await open(`${S}/hints`)
        let t = ''
        for (let i = 0; i < 30 && !/sub="/.test(t); i++) { await sleep(100); t = await text() }
        return t
      }
      // The first page's own fetch is where this Chromium says what it sends; the next navigation carries the same.
      await read()
      const t = await read()
      const nav = /nav=([^|]*)\|([^|]*)\|(.*)/.exec(t), sub = /sub=(.*)/.exec(t)?.[1]
      expect(!!nav && !!sub, `sin lectura: ${t}`)
      expect(nav![1] === sub, `la navegación dijo ${nav![1]} y el fetch ${sub}`)
      expect(new RegExp(`"Chromium";v="${process.versions.chrome.split('.')[0]}"`).test(nav![1]!), `no es este Chromium: ${nav![1]}`)
      expect(nav![2] === '?0' && nav![3]!.trim() === '"macOS"', `móvil/plataforma: ${nav![2]} ${nav![3]}`)
      expect(!/Google Chrome|Electron|Faro/i.test(nav![1]!), `otra marca: ${nav![1]}`)
      const js = /js=(.*)/.exec(t)?.[1] ?? ''
      expect(/"brand":"Chromium"/.test(js), `navigator.userAgentData: ${js}`)
      return nav![1]
    })
    await scenario('WebSocket ws:// y wss:// por el proxy', async () => {
      await open(`${H}/ws`)
      let t = ''
      for (let i = 0; i < 30 && !(/ws eco hola/.test(t) && /wss eco hola/.test(t)); i++) {
        await sleep(200)
        t = await text()
      }
      expect(/ws eco hola/.test(t) && /wss eco hola/.test(t), t)
    })
    await scenario('el proxy rechaza este Mac, localhost, la red local y un nombre que se rebobina', async () => {
      const refused: string[] = []
      for (const u of [`http://127.0.0.1:${site.http}/`, `http://localhost:${site.http}/`, 'http://lan.faro.test/', `http://rebind.faro.test:${site.http}/`, `https://rebind.faro.test:${site.https}/`, `http://[::1]:${site.http}/`]) {
        const before = site.hits.length
        const r = await open(u).then(
          (x) => `abrió ${x.url} «${x.title}»`,
          (e) => String(e.message),
        )
        expect(/este Mac o de la red local/.test(r), `${u}: ${r}`)
        expect(!site.hits.slice(before).some((h) => /\/$/.test(h) && !h.startsWith('shop.')), `${u} llegó al sitio`)
        refused.push(new URL(u).host)
      }
      return refused.join(', ')
    })
    await scenario('una página pública no alcanza este Mac por dentro (fetch a 127.0.0.1 y a un nombre que se rebobina)', async () => {
      await open(`${H}/sneaky`)
      let t = ''
      for (let i = 0; i < 25 && !(/local: \S+/.test(t) && /rebind: \S+/.test(t)); i++) {
        await sleep(200)
        t = await text()
      }
      expect(/local: bloqueado/.test(t), t)
      expect(/rebind: (bloqueado|403)/.test(t), t)
      expect(!site.hits.some((h) => /\/secret$/.test(h)), 'el secreto llegó a pedirse')
      return t.replace(/\s+/g, ' ')
    })
    await scenario('un sitio que no existe da un error claro', async () => {
      const r = await open('http://nada.faro.test/').then(
        () => 'abrió',
        (e) => String(e.message),
      )
      expect(/No existe el sitio nada\.faro\.test/.test(r), r)
      return r
    })
    await scenario('lectura con referencias, clic real, escribir, tecla, elegir', async () => {
      await open(`${H}/`)
      let s = await snap()
      for (const re of [/button "Pulsar"/, /textbox "Nombre/, /combobox "Ciudad/, /checkbox "Novedades/, /file "Archivo/, /link "Ir a llegada" → \/landing/]) ref(s, re)
      let r = await tool('browser_click', { ref: ref(s, /button "Pulsar"/), efecto: 'navegar', para_que: 'probar' })
      expect(!r.startsWith('Error'), r)
      expect(/Pulsado: real/.test(await text()), 'el clic no fue real')
      r = await tool('browser_type', { ref: ref(s, /textbox "Nombre/), text: 'Lupe' })
      expect(!r.startsWith('Error'), r)
      r = await tool('browser_select', { ref: ref(s, /combobox "Ciudad/), option: 'Alcor' })
      expect(/Elegido «Alcor»/.test(r), r)
      r = await tool('browser_click', { ref: ref(s, /checkbox "Novedades/), efecto: 'escribir', para_que: 'marcar' })
      s = await snap()
      expect(/textbox "Nombre[^\n]*value="Lupe"/.test(s), 'no se escribió el nombre')
      expect(/combobox "Ciudad[^\n]*= "Alcor"/.test(s), 'no se eligió la ciudad')
      expect(/checkbox "Novedades[^\n]*✓/.test(s), 'no se marcó la casilla')
      const wc = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === `${H}/`)!.webContents
      const cursor = await wc.executeJavaScript(`(() => { const e = document.getElementById('__faro_cursor'); return e && { hidden: e.getAttribute('aria-hidden'), pointer: getComputedStyle(e).pointerEvents, transform: e.style.transform }; })()`)
      expect(cursor?.hidden === 'true' && cursor.pointer === 'none' && cursor.transform.includes('translate'), 'el cursor visible no se pintó o intercepta la página')
      await sleep(150)
      writeFileSync(join(dir, 'cursor-visible.png'), (await wc.capturePage()).toPNG())
      expect(!s.includes('__faro_cursor'), 'el cursor contaminó la lectura del agente')
      // Keys: "/" (a site's search shortcut, refused before), Tab, a combination.
      await call('click', { ref: ref(s, /button "Pulsar"/) })
      for (const k of ['/', 'Shift+Tab', 'Control+A', 'Escape']) {
        r = await tool('browser_key', { key: k, efecto: 'navegar', para_que: 'probar teclas' })
        expect(!r.startsWith('Error'), `${k}: ${r}`)
      }
      expect(/\[\/\]/.test(await text()), `no llegó la tecla /: ${(await text()).slice(-80)}`)
    })
    await scenario('referencias después de cien mil: DOM, servidor y clic conservan el elemento', async () => {
      await open(`${H}/`)
      await front().webContents.executeJavaScript(`window.__faroRefN = 99999; document.querySelectorAll('[data-faro-ref]').forEach(e => e.removeAttribute('data-faro-ref'))`)
      const reading = await snap(), target = ref(reading, /button "Pulsar"/)
      expect(Number(target.replace(/^e/, '')) >= 100000, `no cruzó el contador: ${target}`)
      const result = await tool('browser_click', { ref: target, efecto: 'navegar', para_que: 'probar la referencia larga' })
      expect(!result.startsWith('Error'), result)
      expect(/Pulsado: real/.test(await text()), 'la referencia larga no pulsó el botón original')
    })
    await scenario('escribir tecla a tecla: la página ve teclas y texto escrito, nunca un pegado', async () => {
      await open(`${H}/`)
      const s = await snap()
      const wc = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === `${H}/`)!.webContents
      await wc.executeJavaScript(`(() => { window.__keys = 0; window.__inputs = []; document.addEventListener('keydown', () => window.__keys++, true); document.addEventListener('input', (e) => window.__inputs.push(e.inputType), true); })()`)
      const text = 'Ñandú Lupe-3, ¡hola! 😀'
      const started = Date.now()
      const r = await tool('browser_type', { ref: ref(s, /textbox "Nombre/), text })
      const took = Date.now() - started
      expect(!r.startsWith('Error'), r)
      const seen = await wc.executeJavaScript(`(() => ({ keys: window.__keys, inputs: window.__inputs, value: [...document.querySelectorAll('input')].map((i) => i.value).find((v) => v.includes('Lupe')) }))()`)
      expect(seen.value === text, `no quedó el texto entero: ${JSON.stringify(seen.value)}`)
      const plain = Array.from(text).filter((ch) => /^[a-z0-9 ]$/i.test(ch)).length
      expect(seen.keys >= plain, `la página no vio una tecla por letra: ${seen.keys} de ${plain}`)
      expect(seen.inputs.length >= Array.from(text).length - 1 && seen.inputs.every((t: any) => t === 'insertText'), `no se escribió letra a letra: ${JSON.stringify(seen.inputs)}`)
      expect(took >= Array.from(text).length * 20, `demasiado rápido para verse escribir: ${took} ms`)
    })

    await scenario('saltos de línea: nunca un Intro (un chat no envía a medias), en un cuadro de texto y en un editor que envía con Intro', async () => {
      await open(`${H}/`)
      const wc = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === `${H}/`)!.webContents
      await wc.executeJavaScript(`(() => {
        window.__enters = 0; window.__sent = [];
        document.addEventListener('keydown', (e) => { if (e.key === 'Enter') window.__enters++ }, true);
        const t = document.createElement('textarea'); t.setAttribute('aria-label', 'Mensaje largo'); document.body.append(t);
        const c = document.createElement('div'); c.contentEditable = 'true'; c.setAttribute('role', 'textbox'); c.setAttribute('aria-label', 'Chat'); c.style.minHeight = '40px'; document.body.append(c);
        c.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); window.__sent.push(c.innerText); c.innerText = '' } });
      })()`)
      const s = await snap()
      const text = 'Hola Ana,\n\nTe confirmo la cita.'
      let r = await tool('browser_type', { ref: ref(s, /textbox "Mensaje largo/), text })
      expect(!r.startsWith('Error'), r)
      r = await tool('browser_type', { ref: ref(s, /textbox "Chat/), text })
      expect(!r.startsWith('Error'), r)
      const seen = await wc.executeJavaScript(`({ enters: window.__enters, sent: window.__sent, area: document.querySelector('textarea[aria-label="Mensaje largo"]').value, chat: document.querySelector('[aria-label="Chat"]').innerText })`)
      expect(seen.enters === 0, `hubo ${seen.enters} Intro`)
      expect(seen.sent.length === 0, `el chat envió: ${JSON.stringify(seen.sent)}`)
      expect(seen.area === text, `el cuadro quedó ${JSON.stringify(seen.area)}`)
      expect(seen.chat.replace(/\n+$/, '').includes('Te confirmo la cita.') && seen.chat.startsWith('Hola Ana,'), `el chat quedó ${JSON.stringify(seen.chat)}`)
    })

    await scenario('subir un archivo sin el selector del sistema', async () => {
      await open(`${H}/`)
      const s = await snap()
      const f = join(dir, 'uploads', 'factura.pdf')
      mkdirSync(join(dir, 'uploads'), { recursive: true })
      writeFileSync(f, '%PDF-1.4 prueba')
      const r = await tool('browser_upload', { ref: ref(s, /file "Archivo/), files: [f] })
      expect(/Subido: factura\.pdf/.test(r), r)
      expect(/Archivo: factura\.pdf/.test(await text()), 'la página no recibió el archivo')
    })
    await scenario('subir a una página que no tiene campo de archivo hasta que se pulsa su botón', async () => {
      await open(`${H}/subir`)
      const s = await snap()
      mkdirSync(join(dir, 'uploads'), { recursive: true })
      const video = join(dir, 'uploads', 'clip.mp4')
      const cover = join(dir, 'uploads', 'portada.png')
      // Bigger than the old limit of 50 MB: what she asked Faro to post.
      writeFileSync(video, Buffer.alloc(60 * 1024 * 1024, 1))
      writeFileSync(cover, 'png')
      const r = await tool('browser_upload', { ref: ref(s, /button "Elegir vídeo"/), files: [video, cover], efecto: 'enviar', para_que: 'Adjuntar el vídeo y su portada' })
      expect(/Subidos: clip\.mp4, portada\.png/.test(r), r)
      expect(/Recibido: clip\.mp4 \(62914560\), portada\.png \(3\)/.test(await text()), `la página no recibió los archivos: ${(await text()).slice(-120)}`)
      // A button that opens no picker: said as that, and the page is as the press left it.
      const none = await tool('browser_upload', { ref: ref(await snap(), /button "Solo un botón"/), files: [cover], efecto: 'navegar', para_que: 'Abrir el selector de archivos' })
      expect(/no se abrió ningún selector/.test(none), none)
      return r
    })
    await scenario('desplazar la página y un panel interior (apps cuyo documento no se desplaza)', async () => {
      await open(`${H}/panel`)
      const moved = await call('scroll', { direction: 'down', pages: 2 })
      expect(moved.moved === true, `el panel no se movió: ${JSON.stringify(moved)}`)
      const r = await tool('browser_scroll', { direction: 'up', pages: 5 })
      expect(!/no se movió/i.test(r), r)
      const end = await tool('browser_scroll', { direction: 'up', pages: 5 })
      expect(/no se movió/i.test(end), `arriba del todo no lo dice: ${end}`)
      await open(`${H}/long`)
      expect((await call('scroll', { direction: 'down' })).moved === true, 'la página no se movió')
      return end
    })
    await scenario('marcos: mismo sitio y otro sitio (pasarela), escribir donde toca', async () => {
      const s = await openFrames(H)
      expect(/\(marco shop\.faro\.test\)/.test(s) && /\(marco pay\.faro\.test\)/.test(s), s.slice(0, 1500))
      const notes = ref(s, /textbox "Notas/)
      await tool('browser_type', { ref: notes, text: 'nota' })
      const holder = ref(s, /f\d+:e\d+\] textbox "Titular/)
      let r = await tool('browser_type', { ref: holder, text: 'LUPE PEREZ' })
      expect(!r.startsWith('Error'), r)
      const after = await snap()
      expect(/textbox "Notas[^\n]*value="nota"/.test(after), `el texto del marco cayó en la página: ${after.match(/textbox "Notas[^\n]*/)?.[0]}`)
      expect(/textbox "Titular[^\n]*value="LUPE PEREZ"/.test(after), `no se escribió en el marco: ${after.match(/textbox "Titular[^\n]*/)?.[0]}`)
      expect(/textbox "Número de tarjeta[^\n]*sensible/.test(after), 'el número de tarjeta no se marcó sensible')
      r = await tool('browser_click', { ref: ref(after, /button "Pagar en marco"/), efecto: 'navegar', para_que: 'probar' })
      r = await tool('browser_click', { ref: ref(after, /button "Dentro"/), efecto: 'navegar', para_que: 'probar' })
      // A real click (trusted input) in both: the frame of the same site and the payment provider's, in another process.
      expect(/Pagado en marco real/.test(await text()) && /Hecho dentro real/.test(await text()), `los clics en marcos no fueron reales: ${(await text()).replace(/\s+/g, ' ').slice(0, 300)}`)
      // What the frames say is in the reading's text, under each frame's name.
      expect(/\(marco pay\.faro\.test\)\n[^]*Total a pagar en la pasarela: 42,00 €/.test(s) && /\(marco shop\.faro\.test\)\n[^]*Texto del marco interior/.test(s), `el texto de los marcos no está en la lectura:\n${s.slice(0, 900)}`)
    })
    await scenario('nueva pestaña y enlace sin opener abren en la misma ventana, una sola vez; window.open abre una ventana emergente', async () => {
      // No opener relationship (a tab of its own in a browser): the conversation's one window goes there, and the
      // address is asked for once — the window Chromium made for it never loads anything.
      for (const [control, from] of [[/link "Nueva pestaña/, 'nueva-pestana'], [/link "Enlace sin opener/, 'sin-opener'], [/button "Abrir sin opener/, 'noopener']] as const) {
        await openPage(`${H}/popups`)
        const s = await snap()
        const before = site.hits.length
        const made = windowsMade
        const r = await tool('browser_click', { ref: ref(s, control), efecto: 'navegar', para_que: 'abrir' })
        expect(new RegExp(`Llegada[\\s\\S]*from=${from}`).test(r), `${from}: ${r.slice(0, 300)}`)
        expect(!/ventana emergente/.test(r), `${from}: se trató como ventana emergente`)
        expect(BrowserWindow.getAllWindows().length === 1 && !popupOpen(), `${from}: quedó otra ventana`)
        // What says itself that it keeps no opener gets no window at all, not even one to throw away.
        if (from === 'noopener') expect(windowsMade === made, `${from}: se creó una ventana para tirarla`)
        expect(site.hits.slice(before).filter((h) => h.includes(`from=${from}`)).length === 1, `${from}: la dirección se pidió ${site.hits.slice(before).filter((h) => h.includes(`from=${from}`)).length} veces`)
      }
      await openPage(`${H}/popups`)
      const s = await snap()
      const r = await tool('browser_click', { ref: ref(s, /button "Abrir ventana/), efecto: 'navegar', para_que: 'abrir' })
      expect(/from=ventana/.test(r) && /ventana emergente que abrió shop\.faro\.test/.test(r), r.slice(0, 400))
      expect(BrowserWindow.getAllWindows().length === 2 && popupOpen(), 'window.open no abrió una ventana emergente')
      // The agent leaves for another address: the pop-up goes with the page that opened it.
      await open(`${H}/landing`)
      expect(BrowserWindow.getAllWindows().length === 1 && !popupOpen(), 'la ventana emergente sobrevivió a browser_open')
    })
    for (const mode of ['post', 'blank', 'callback', 'poll']) {
      await scenario(`emergentes (${mode}): «Entrar con Proveedor» abre al proveedor en una ventana emergente, el agente pulsa en ella y la tienda queda con la sesión iniciada`, async () => {
        await session.fromPartition(PARTITION).cookies.remove(H, 'shop_session')
        await openPage(`${H}/signin?mode=${mode}`)
        const s = await snap()
        const enter = ref(s, /button "Entrar con Proveedor"/)
        const asked = () => site.hits.filter((h) => /^id\.faro\.test:\d+ \/provider\?/.test(h)).length
        const before = asked()
        let r = await tool('browser_click', { ref: enter, efecto: 'navegar', para_que: 'entrar' })
        // An empty pop-up that its opener then sends to the provider is read once it gets there.
        for (let i = 0; i < 20 && !/Continuar como Lupe/.test(r); i++) { await sleep(200); r = await snap() }
        expect(/Proveedor de identidad — https:\/\/id\.faro\.test/.test(r), `el proveedor no está delante:\n${r.slice(0, 600)}`)
        expect(/Abierta por: una página/.test(r), `el proveedor no tiene window.opener:\n${r.slice(0, 600)}`)
        expect(/ventana emergente que abrió shop\.faro\.test/.test(r), `la lectura no dice que es una ventana emergente:\n${r.slice(0, 600)}`)
        expect(BrowserWindow.getAllWindows().length === 2 && popupOpen(), 'no hay una ventana emergente')
        expect(asked() === before + 1, `el proveedor se pidió ${asked() - before} veces`)
        // What the agent knew of the shop names nothing here: its references are not the pop-up's.
        const stale = await tool('browser_click', { ref: enter, efecto: 'navegar', para_que: 'probar' })
        expect(/No encuentro/.test(stale), `una referencia de la tienda valió en la ventana emergente: ${stale.slice(0, 200)}`)
        let all = (r = await tool('browser_click', { ref: ref(r, /button "Continuar como Lupe"/), efecto: 'navegar', para_que: 'entrar' }))
        for (let i = 0; i < 25 && !/Sesión iniciada: lupe/.test(r); i++) { await sleep(200); all += r = await snap() }
        expect(/Entrar — http:\/\/shop\.faro\.test/.test(r) && /Sesión iniciada: lupe/.test(r), `la tienda no quedó con la sesión iniciada:\n${r.slice(0, 600)}`)
        expect(/La ventana emergente se cerró/.test(all), `no se dijo que la ventana emergente se cerró:\n${all.slice(0, 600)}`)
        expect(!/ventana emergente que abrió/.test(r), 'la tienda se sigue llamando ventana emergente')
        expect(BrowserWindow.getAllWindows().length === 1 && !popupOpen(), 'la ventana emergente sigue abierta')
        return `${asked() - before} petición al proveedor; de vuelta en ${(await call('location')).url}`
      })
    }
    await scenario('emergentes: ella toma el control y pulsa en la ventana emergente desde la imagen en vivo; la vista enseña al proveedor mientras está abierta y vuelve sola a la tienda', async () => {
      const events: any[] = []
      const unsubscribe = bus.subscribe((e) => { if (['browser.frame', 'browser.stream', 'browser.control'].includes(e.type) && e.sessionKey === KEY) events.push(e) })
      const frames = () => events.filter((e) => e.type === 'browser.frame')
      const lastOf = (url: string) => frames().filter((f) => f.url === url).at(-1)
      /** Her tap (or what she sends) on the page in front, through the same door as her apps: a point of its last picture. */
      const send = async (selector: string | undefined, input: (at: number[]) => Record<string, unknown>[], done: () => unknown) => {
        for (let attempt = 0; attempt < 6; attempt++) {
          const wc = front().webContents
          const url = wc.getURL()
          const at = selector ? await wc.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [(r.left + r.width / 2) / innerWidth, (r.top + r.height / 2) / innerHeight] })()`) : []
          await until(() => !!lastOf(url), `no llegó una imagen de ${url}`)
          const f = lastOf(url)
          expect(bridge.input(KEY, input(at), { viewId: f.viewId, controlId: f.controlId }), 'el servidor no aceptó su entrada')
          for (let i = 0; i < 30; i++) { if (await done()) return; await sleep(100) }
          // The picture it was drawn on was replaced meanwhile (a new view): she taps again, on the new one.
          events.length = 0
        }
        throw new Error(`su entrada en ${selector ?? 'la página'} no tuvo efecto`)
      }
      const tap = (selector: string, done: () => unknown) => send(selector, (at) => [{ t: 'tap', x: at[0], y: at[1] }], done)
      const host = (u: string) => { try { return new URL(u).hostname } catch { return '' } }
      const inPopup = (f: any) => host(f.url) === 'id.faro.test' && f.popup?.opener === 'shop.faro.test'
      try {
        await session.fromPartition(PARTITION).cookies.remove(H, 'shop_session')
        await openPage(`${H}/signin?mode=post`)
        // The window's own size, what she gets back at the end: 1280 wide on her Mac, what fits on a smaller display.
        expect(!internal.sessions.get(KEY).restore, 'la ventana ya llevaba el tamaño de un teléfono')
        const own = front().getContentSize().join('×')
        bridge.watch(KEY, true, true)
        const held = await bridge.take(KEY)
        expect(held?.controlId, 'no tomó el control')
        await tap('#go', () => frames().some(inPopup))
        const first = frames().find(inPopup)
        expect(first.title === 'Proveedor de identidad', `título ${first.title}`)
        expect(first.controlId === held!.controlId, 'la ventana emergente no está bajo el mismo control que tomó')
        expect(BrowserWindow.getAllWindows().length === 2, 'no hay ventana emergente')
        // What she types goes into the pop-up, not into the page under it.
        await tap('#mail', () => front().webContents.executeJavaScript(`document.activeElement?.id === 'mail'`))
        await send(undefined, () => [{ t: 'text', text: 'lupe@ejemplo.test' }], () => front().webContents.executeJavaScript(`document.getElementById('mail').value === 'lupe@ejemplo.test'`))
        // The phone's page size reaches the pop-up, and the page under it keeps the same one for when she is back.
        const under = internal.sessions.get(KEY).opener.win as BrowserWindow
        bridge.viewport(KEY, { width: 390, height: 700 }, { viewportId: 'phone-1', controlId: held!.controlId })
        await until(() => frames().some((f) => inPopup(f) && f.w === 390 && f.h === 700 && f.viewportId === 'phone-1'), 'la ventana emergente no tomó el tamaño del teléfono')
        expect(under.getContentSize().join('×') === '390×700', `la página de debajo quedó en ${under.getContentSize().join('×')}`)
        events.length = 0
        await tap('#ok', () => frames().some((f) => host(f.url) === 'shop.faro.test' && !f.popup))
        const back = frames().filter((f) => host(f.url) === 'shop.faro.test').at(-1)
        expect(back.title === 'Entrar' && back.w === 390 && back.h === 700, `de vuelta: ${back.title} ${back.w}×${back.h}`)
        expect(!frames().slice(frames().indexOf(frames().find((f) => host(f.url) === 'shop.faro.test'))).some((f) => host(f.url) !== 'shop.faro.test'), 'tras volver salió otra imagen del proveedor')
        expect(/Sesión iniciada: lupe/.test(await front().webContents.executeJavaScript('document.body.innerText')), 'la tienda no quedó con la sesión iniciada')
        expect(BrowserWindow.getAllWindows().length === 1 && !popupOpen(), 'la ventana emergente sigue abierta')
        expect(bridge.control(KEY)?.controlId === held!.controlId && !events.some((e) => e.type === 'browser.control'), 'el cierre de la ventana emergente le quitó el control')
        // «Atrás» in a pop-up with nowhere to go back to closes it: her way out of one she does not want.
        events.length = 0
        await tap('#go', () => frames().some(inPopup))
        events.length = 0
        await send(undefined, () => [{ t: 'nav', action: 'back' }], () => frames().some((f) => host(f.url) === 'shop.faro.test' && !f.popup))
        expect(BrowserWindow.getAllWindows().length === 1 && !popupOpen(), '«Atrás» no cerró la ventana emergente')
        await bridge.handBack(KEY, held!.controlId!)
        for (let i = 0; i < 60 && front().getContentSize().join('×') !== own; i++) await sleep(50)
        expect(front().getContentSize().join('×') === own, `la ventana no recuperó su tamaño: ${front().getContentSize().join('×')} en vez de ${own}`)
        // The agent reads the page again before it acts, and finds the session started.
        const refused = await tool('browser_key', { key: 'Tab', efecto: 'navegar', para_que: 'probar' })
        expect(/Léela con browser_snapshot antes de actuar/.test(refused), `el agente actuó sin leer: ${refused.slice(0, 200)}`)
        expect(/Sesión iniciada: lupe/.test(await snap()), 'el agente no ve la sesión iniciada')
        return `${frames().length} imágenes en el último tramo; control ${held!.controlId!.slice(0, 8)} de principio a fin`
      } finally {
        bridge.watch(KEY, false)
        unsubscribe()
        if (bridge.isHeld(KEY)) await browser.handBack(KEY, 'released')
      }
    })
    await scenario('sus toques caen en lo que ella vio: si la página se desplazó desde la imagen que tocó, el toque va al mismo contenido, y si no puede saberse no se envía', async () => {
      const events: any[] = []
      const unsubscribe = bus.subscribe((e) => { if (['browser.frame', 'browser.input-rejected'].includes(e.type) && e.sessionKey === KEY) events.push(e) })
      const js = (code: string) => front().webContents.executeJavaScript(code)
      const hits = (): Promise<string> => js('window.hits.join("|")')
      /** A picture of the page as it is now, with the name her input carries back (the next one sent after the page is still). */
      const picture = async () => {
        await sleep(350)
        events.length = 0
        await until(() => events.some((e) => e.type === 'browser.frame' && e.frameId), 'no llegó una imagen con su nombre', 100)
        return events.filter((e) => e.type === 'browser.frame' && e.frameId).at(-1)
      }
      /** The middle of an element as she sees it now: fractions of the picture. */
      const at = (selector: string): Promise<{ x: number; y: number }> => js(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: (r.left + r.width / 2) / innerWidth, y: (r.top + r.height / 2) / innerHeight } })()`)
      const send = (input: Record<string, unknown>, seen: any, frameId = seen.frameId) => expect(bridge.input(KEY, [input], { viewId: seen.viewId, controlId: seen.controlId, frameId }), 'el servidor no aceptó su entrada')
      const pressed = async (what: string, why: string) => {
        for (let i = 0; i < 40 && !(await hits()); i++) await sleep(50)
        expect((await hits()) === what, `${why}: pulsó «${await hits()}» y no «${what}»`)
        await js('window.hits = []; 1')
      }
      const refused = async (why: string) => {
        await until(() => events.some((e) => e.type === 'browser.input-rejected' && e.code === 'input_unavailable'), `${why}: no se le dijo que el toque no llegó`)
        expect((await hits()) === '', `${why}: se pulsó «${await hits()}»`)
      }
      try {
        await openPage(`${H}/feed`)
        bridge.watch(KEY, true, true)
        const held = await bridge.take(KEY)
        expect(held?.controlId, 'no tomó el control')
        // The page scrolls by itself after the picture she is looking at: her tap goes to the row she saw.
        let seen = await picture()
        let point = await at('#row6')
        await js('scrollBy(0, 130); 1')
        await sleep(120)
        send({ t: 'tap', ...point }, seen)
        await pressed('fila 6', 'la página se desplazó 130 px desde su imagen')
        // What stays put on screen (a bar fixed to the top) is tapped where it is.
        seen = await picture()
        point = await at('#menu')
        await js('scrollBy(0, 90); 1')
        await sleep(120)
        send({ t: 'tap', ...point }, seen)
        await pressed('menu', 'una barra fija')
        // A row that sticks under the bar: while it still travels with the page her tap follows it; once stuck, it stays put.
        await js('scrollTo(0, 0); 1')
        seen = await picture()
        point = await at('#filters')
        await js('scrollBy(0, 100); 1')
        await sleep(120)
        send({ t: 'tap', ...point }, seen)
        await pressed('filtros', 'una fila que aún viaja con la página')
        await js('scrollTo(0, 500); 1')
        seen = await picture()
        point = await at('#filters')
        await js('scrollBy(0, 100); 1')
        await sleep(120)
        send({ t: 'tap', ...point }, seen)
        await pressed('filtros', 'una fila pegada bajo la barra')
        // Her own flick on a list inside the page is still arriving when she taps: the tap goes to the item she saw.
        await js('scrollTo(0, 0); 1')
        seen = await picture()
        point = await at('#pane div:nth-child(3) button')
        send({ t: 'wheel', ...point, dx: 0, dy: -80 }, seen)
        await until(() => js('document.getElementById("pane").scrollTop > 0'), 'su rueda no desplazó la lista')
        send({ t: 'tap', ...point }, seen)
        await pressed('caja 3', 'la lista se desplazó con su propia rueda')
        // A picture taken while the page was scrolling shows it somewhere between two positions: her tap is placed
        // only when both put it on the same thing.
        await js('scrollTo(0, 0); 1')
        seen = await picture()
        point = await at('#row6')
        const book = internal.sessions.get(KEY).frames
        const version = (): Promise<number> => js('window.__faroScroll.n')
        const from = await version()
        await js('scrollBy(0, 4); 1')
        await sleep(120)
        send({ t: 'tap', ...point }, seen, book.add({ view: seen.viewId, n: from, to: await version() }))
        await pressed('fila 6', 'una imagen tomada mientras la página se movía 4 px')
        await js('scrollBy(0, 40); 1')
        await sleep(120)
        events.length = 0
        send({ t: 'tap', ...point }, seen, book.add({ view: seen.viewId, n: from, to: await version() }))
        await refused('una imagen tomada mientras la página se movía una fila entera')
        // What she pressed is not on screen any more: nothing is pressed, and she is told.
        seen = await picture()
        point = await at('#row14')
        await js('scrollBy(0, 2000); 1')
        await sleep(120)
        events.length = 0
        send({ t: 'tap', ...point }, seen)
        await refused('lo que tocó ya no está en pantalla')
        // A picture the desktop does not know (too old, or of another view): not guessed either.
        events.length = 0
        send({ t: 'tap', ...point }, seen, 'f999999')
        await refused('una imagen que el escritorio no conoce')
        await bridge.handBack(KEY, held!.controlId!)
        return 'página, barra fija, fila pegada y lista interior: al contenido que vio; fuera de pantalla o imagen desconocida: no se envía'
      } finally {
        bridge.watch(KEY, false)
        unsubscribe()
        if (bridge.isHeld(KEY)) await browser.handBack(KEY, 'released')
      }
    })
    await scenario('una imagen de la medida anterior no sale con el tamaño nuevo de la página', async () => {
      const events: any[] = []
      const unsubscribe = bus.subscribe((e) => { if (e.type === 'browser.frame' && e.sessionKey === KEY) events.push(e) })
      const capture = internal.captureImage
      try {
        await openPage(`${H}/`)
        bridge.watch(KEY, true, true)
        const held = await bridge.take(KEY)
        await until(() => events.length > 0, 'no llegó una imagen')
        // Chromium hands over, once more, the frame it had drawn before the window changed size.
        const old = await capture.call(browser, front().webContents)
        internal.captureImage = async () => old
        events.length = 0
        bridge.viewport(KEY, { width: 390, height: 700 }, { viewportId: 'phone-b', controlId: held!.controlId })
        await sleep(1500)
        expect(front().getContentSize().join('×') === '390×700', `la ventana no cambió de tamaño: ${front().getContentSize().join('×')}`)
        expect(!events.some((f) => f.viewportId === 'phone-b'), `salió una imagen de ${old.getSize().width}×${old.getSize().height} como si fuera de la página de 390×700`)
        internal.captureImage = capture
        await until(() => events.some((f) => f.viewportId === 'phone-b' && f.w === 390 && f.h === 700 && Math.abs(f.imageW / f.imageH - 390 / 700) < 0.01), 'no llegó la imagen de la medida nueva')
        await bridge.handBack(KEY, held!.controlId!)
      } finally {
        internal.captureImage = capture
        bridge.watch(KEY, false)
        unsubscribe()
        if (bridge.isHeld(KEY)) await browser.handBack(KEY, 'released')
      }
    })
    await scenario('emergentes: el agente no actúa a ciegas cuando cambia lo que tiene delante, y la ventana emergente lleva el mismo blindaje que la principal', async () => {
      await openPage(`${H}/signin?mode=post`)
      const s = await call('snapshot', { full: true })
      const enter = ref(s.elements, /button "Entrar con Proveedor"/)
      await call('click', { ref: enter })
      expect(popupOpen(), 'no se abrió la ventana emergente')
      // Before it has read the pop-up, the agent's hands do nothing in it; a look (location, text) is still allowed.
      for (const [op, params] of [['key', { key: 'Enter' }], ['click', { ref: enter }], ['describe', { ref: enter }], ['scroll', { direction: 'down' }], ['back', {}], ['focused', {}]] as const) {
        const said = await call(op, params).then(() => 'hecho', (e) => String(e.message))
        expect(/ventana emergente/.test(said) && /browser_snapshot/.test(said), `${op} sin leer: ${said.slice(0, 160)}`)
      }
      const popup = front()
      // Electron creates the child window before Chromium commits its first navigation.
      await until(() => popup.webContents.getURL().startsWith('https://id.faro.test:'), 'el proveedor no llegó a cargar en la ventana emergente')
      expect((await call('location')).url === popup.webContents.getURL(), 'location no es la de la ventana emergente')
      const main = internal.sessions.get(KEY).opener.win as BrowserWindow
      const read = await call('snapshot', { full: true })
      expect(read.popup?.opener === 'shop.faro.test' && /^https:\/\/id\.faro\.test/.test(read.url), JSON.stringify({ url: read.url, popup: read.popup }))
      // The same hardening, checked on the pop-up's own webContents (an allowed child inherits only part of it).
      const prefs = (popup.webContents as typeof popup.webContents & { getLastWebPreferences(): Electron.WebPreferences }).getLastWebPreferences()
      expect(prefs.sandbox === true && prefs.contextIsolation === true && prefs.nodeIntegration === false && (prefs as any).disableDialogs === true && prefs.webSecurity !== false, `preferencias: ${JSON.stringify(prefs)}`)
      expect(popup.webContents.session === session.fromPartition(PARTITION), 'la ventana emergente no usa el perfil del agente')
      expect(popup.webContents.getBackgroundThrottling() === false, 'la ventana emergente se frena en segundo plano')
      // A browser nobody sees is never heard: both windows are muted.
      expect(popup.webContents.isAudioMuted() && main.webContents.isAudioMuted(), `con sonido: emergente ${popup.webContents.isAudioMuted()}, principal ${main.webContents.isAudioMuted()}`)
      expect(!popup.isVisible() && !popup.isFocused() && popup.getContentSize().join('×') === main.getContentSize().join('×'), `visible o de otro tamaño: ${popup.getContentSize().join('×')}`)
      expect(await popup.webContents.executeJavaScript(`typeof process === 'undefined' && typeof require === 'undefined' && !!window.__faroDialogs && window.alert('x') === undefined`), 'la página de la ventana emergente tiene Node o diálogos nativos')
      // This Mac from inside the pop-up, a download and a permission: refused as in any window of the profile.
      const inside = await popup.webContents.executeJavaScript(`fetch('http://127.0.0.1:${site.http}/secret').then(() => 'alcanzado', () => 'bloqueado')`)
      expect(inside === 'bloqueado', `la ventana emergente alcanzó este Mac: ${inside}`)
      expect((await popup.webContents.executeJavaScript(`navigator.permissions.query({ name: 'geolocation' }).then((p) => p.state, () => 'error')`)) !== 'granted', 'un permiso concedido en la ventana emergente')
      const there = popup.webContents.getURL()
      for (const bad of ['file:///etc/hosts', `http://127.0.0.1:${site.http}/secret`]) {
        await popup.webContents.executeJavaScript(`location.href = ${JSON.stringify(bad)}; 1`).catch(() => undefined)
        await sleep(400)
        if (!popupOpen()) break
        expect(popup.webContents.getURL() === there, `la ventana emergente navegó a ${popup.webContents.getURL()}`)
      }
      // An address of this Mac is refused, and what would be left is an empty window: the pop-up is closed instead.
      expect(!popupOpen() && popup.isDestroyed(), 'una ventana emergente enviada a este Mac siguió abierta')
      expect(!site.hits.some((h) => /^127\.0\.0\.1:\d+ \/secret/.test(h)), 'la ventana emergente llegó a pedir una dirección de este Mac')
      let after = await call('snapshot', { full: true })
      expect(after.popupRefused === true && /^http:\/\/shop\.faro\.test/.test(after.url), JSON.stringify({ url: after.url, refused: after.popupRefused }))
      // A secret for the shop is never written into the provider's pop-up, and the provider's only into its own page.
      await call('click', { ref: ref(after.elements, /button "Entrar con Proveedor"/) })
      const inPopup = await call('snapshot', { full: true })
      const mail = ref(inPopup.elements, /textbox "Correo/)
      const wrong = await call('fill', { ref: mail, value: 'clave-de-la-tienda', expectedDomain: 'shop.faro.test', kind: 'login' }).then(() => 'rellenó', (e) => String(e.message))
      expect(/El sitio cambió/.test(wrong), `la credencial de la tienda entró en la ventana emergente: ${wrong}`)
      expect((await call('fill', { ref: mail, value: 'lupe@ejemplo.test', expectedDomain: 'id.faro.test', kind: 'login' })).ok, 'la credencial del proveedor no entró en su propia ventana')
      expect(await front().webContents.executeJavaScript(`document.getElementById('mail').value`) === 'lupe@ejemplo.test', 'el campo de la ventana emergente quedó vacío')
      expect(await main.webContents.executeJavaScript(`!document.querySelector('[data-faro-secret]')`), 'el secreto se escribió en la página de debajo')
      expect(/No hago capturas/.test(await call('screenshot').then(() => 'capturó', (e) => String(e.message))), 'hubo captura de la ventana emergente con un dato del Cofre')
      // A pop-up cannot stack pop-ups: what it opens loads inside it.
      for (const control of [/link "Ayuda"/, /button "Más ayuda"/]) {
        const now = await call('snapshot', { full: true })
        await call('click', { ref: ref(now.elements, control) })
        const help = await call('snapshot', { full: true })
        expect(/\/provider-help/.test(help.url) && help.popup?.opener === 'shop.faro.test' && BrowserWindow.getAllWindows().length === 2, `${control}: ${help.url}, ${BrowserWindow.getAllWindows().length} ventanas`)
        await call('back')
        await sleep(300)
      }
      // One pop-up at a time: a second one from the same page takes the first one's place.
      const firstPopup = front()
      await main.webContents.executeJavaScript(`document.getElementById('again').click(); 1`, true)
      await until(() => firstPopup.isDestroyed() && popupOpen() && /n=2/.test(front().webContents.getURL()), 'la segunda ventana emergente no sustituyó a la primera')
      expect(BrowserWindow.getAllWindows().length === 2, `${BrowserWindow.getAllWindows().length} ventanas`)
      expect(await main.webContents.executeJavaScript('window.popup.closed'), 'la página no ve cerrada su primera ventana')
      // …and a page cannot open them without end.
      await main.webContents.executeJavaScript(`for (let i = 0; i < 40; i++) window.open('${H}/landing?from=rafaga-' + i, 'r' + i, 'popup'); 1`, true)
      await sleep(1500)
      expect(BrowserWindow.getAllWindows().length <= 2, `la ráfaga dejó ${BrowserWindow.getAllWindows().length} ventanas`)
      const burst = site.hits.filter((h) => /from=rafaga-/.test(h)).length
      expect(burst < 40, `las 40 ventanas de la ráfaga se abrieron`)
      // «Atrás» with nowhere to go back closes the one in front; then the page that opened them is read again.
      await call('snapshot', { full: true })
      await call('back')
      after = await call('snapshot', { full: true })
      expect(!popupOpen() && after.popupClosed === true && /^http:\/\/shop\.faro\.test/.test(after.url), JSON.stringify({ url: after.url, closed: after.popupClosed }))
      return `ráfaga de 40 window.open: ${burst} llegaron a pedir su página, nunca más de una ventana emergente a la vez`
    })
    await scenario('emergentes: una ventana emergente a una dirección que Faro no abre (este Mac) no se queda abierta; la vista sigue en la tienda y lo dice', async () => {
      const events: any[] = []
      const unsubscribe = bus.subscribe((e) => { if (['browser.frame', 'browser.stream'].includes(e.type) && e.sessionKey === KEY) events.push(e) })
      const frames = () => events.filter((e) => e.type === 'browser.frame')
      try {
        await openPage(`${H}/signin?mode=post`)
        bridge.watch(KEY, true)
        await until(() => frames().length > 0, 'la tienda no se vio')
        const s = await snap()
        events.length = 0
        const r = await tool('browser_click', { ref: ref(s, /button "Abrir este Mac"/), efecto: 'navegar', para_que: 'entrar' })
        expect(/quiso abrir una ventana emergente[^\n]*no se abrió/.test(r) && /Entrar — http:\/\/shop\.faro\.test/.test(r), `la lectura no lo dice:\n${r.slice(0, 500)}`)
        expect(BrowserWindow.getAllWindows().length === 1 && !popupOpen(), 'la ventana emergente rechazada sigue abierta')
        expect(!site.hits.some((h) => /from=emergente-local/.test(h)), 'la dirección de este Mac llegó a pedirse')
        await until(() => frames().some((f) => f.popup?.refused === true), 'la vista no dijo que la ventana emergente no se abrió')
        expect(frames().every((f) => /^http:\/\/shop\.faro\.test/.test(f.url)), 'salió una imagen que no es de la tienda')
        expect(!JSON.stringify(events).includes('127.0.0.1'), 'la dirección rechazada viajó a sus apps')
        expect(!events.some((e) => e.type === 'browser.stream' && e.state === 'withheld'), 'la tienda dejó de verse')
        // The line goes with the next thing that happens on the page.
        events.length = 0
        await tool('browser_click', { ref: ref(await snap(), /button "Cerrar esta página"/), efecto: 'navegar', para_que: 'probar' })
        await until(() => frames().length > 0 && !frames().at(-1).popup, 'la frase se quedó tras la acción siguiente')
        return 'la tienda sigue delante; popup.refused en sus imágenes hasta la acción siguiente'
      } finally { bridge.watch(KEY, false); unsubscribe() }
    })
    await scenario('Proton: su página de entrar abre como cualquier otra; el Cofre entra en dos pasos en el host de entrar del servicio, en la ventana principal y en una emergente, y ella puede tomarla', async () => {
      const A = `https://account.proton.me:${site.https}`
      const events: any[] = []
      const unsubscribe = bus.subscribe((e) => { if (['browser.frame', 'browser.stream'].includes(e.type) && e.sessionKey === KEY) events.push(e) })
      const frames = () => events.filter((e) => e.type === 'browser.frame')
      // Saved under the service, as she writes it; and another one, for the shop, that must never be offered here.
      cofre.push({ id: 'vlt_proton', kind: 'login', label: 'Proton', username: 'lupe@proton.me', password: 'S3creta!x', domains: ['proton.me'], agents: [AGENT] }, { id: 'vlt_tienda', kind: 'login', label: 'Tienda', username: 'lupe-tienda', password: 'otra-clave', domains: ['shop.faro.test'], agents: [AGENT] })
      /** The two steps, as the agent does them: the user name from the Cofre, continue, the password from the Cofre, enter. */
      const signIn = async (reading: string) => {
        let r = await tool('browser_fill_login', { username_ref: ref(reading, /textbox "Correo o nombre de usuario/) })
        expect(/Usuario lupe@proton\.me rellenado desde el Cofre/.test(r) && /vlt_proton/.test(r), `paso 1: ${r.slice(0, 300)}`)
        r = await tool('browser_click', { ref: ref(reading, /button "Continuar"/), efecto: 'navegar', para_que: 'seguir' })
        for (let i = 0; i < 15 && !/Contraseña/.test(r); i++) { await sleep(200); r = await snap() }
        const wrong = await tool('browser_fill_login', { password_ref: ref(r, /Contraseña/), account: 'vlt_tienda' })
        expect(/^Error/.test(wrong), `la cuenta de la tienda se ofreció en el host de Proton: ${wrong.slice(0, 200)}`)
        const filled = await tool('browser_fill_login', { password_ref: ref(r, /Contraseña/), account: 'vlt_proton' })
        expect(/Contraseña rellenada sin mostrarla/.test(filled), `paso 2: ${filled.slice(0, 300)}`)
        const after = await snap()
        expect(!/S3creta/.test(after) && !/S3creta/.test(JSON.stringify(await call('text'))), 'la contraseña se lee de vuelta')
        return tool('browser_click', { ref: ref(after, /button "Iniciar sesión"/), efecto: 'enviar', para_que: 'entrar' })
      }
      try {
        // 1. Its sign-in page loads: no refusal, a picture like any page's, and she can take it and give it back.
        const opened = await open(`${A}/account-login`)
        expect(opened.title === 'Iniciar sesión' && /^https:\/\/account\.proton\.me/.test(opened.url), JSON.stringify(opened))
        bridge.watch(KEY, true, true)
        await until(() => frames().some((f) => /^https:\/\/account\.proton\.me/.test(f.url)), 'la página de entrar de Proton no se ve')
        expect(!events.some((e) => e.type === 'browser.stream' && e.state === 'withheld'), 'la página de Proton se sigue llamando privada')
        const held = await bridge.take(KEY)
        expect(held?.controlId && bridge.isHeld(KEY), 'no pudo tomar el control de la página de Proton')
        await bridge.handBack(KEY, held!.controlId!)
        bridge.watch(KEY, false)
        // 2. The Cofre signs in there, in two steps, with the login saved for the service.
        let r = await signIn(await snap())
        for (let i = 0; i < 15 && !/Sesión iniciada: lupe/.test(r); i++) { await sleep(200); r = await snap() }
        expect(/Bandeja de entrada/.test(r) && /Sesión iniciada: lupe/.test(r) && /Factura de noviembre/.test(r), `no entró:\n${r.slice(0, 400)}`)
        // 3. The same from a shop's «Entrar con Proton» pop-up: the login offered is Proton's, checked against the pop-up's own page.
        await openPage(`${H}/signin?mode=post`)
        r = await tool('browser_click', { ref: ref(await snap(), /button "Entrar con Proton"/), efecto: 'navegar', para_que: 'entrar' })
        expect(/ventana emergente que abrió shop\.faro\.test/.test(r) && /Iniciar sesión — https:\/\/account\.proton\.me/.test(r), `la ventana emergente de Proton no está delante:\n${r.slice(0, 400)}`)
        let all = (r = await signIn(r))
        for (let i = 0; i < 20 && !/Sesión iniciada: lupe/.test(r); i++) { await sleep(200); all += r = await snap() }
        expect(/Entrar — http:\/\/shop\.faro\.test/.test(r) && /Sesión iniciada: lupe/.test(r) && /La ventana emergente se cerró/.test(all), `la tienda no quedó con la sesión iniciada:\n${r.slice(0, 400)}`)
        expect(BrowserWindow.getAllWindows().length === 1 && !popupOpen(), 'la ventana emergente sigue abierta')
        return 'entró dos veces con la cuenta guardada para proton.me; la de la tienda no se ofreció allí'
      } finally { cofre.length = 0; bridge.watch(KEY, false); unsubscribe() }
    })
    await scenario('emergentes: la página que la abrió navega mientras tanto; la ventana emergente sigue delante y al cerrarse se vuelve a donde esa página esté', async () => {
      await openPage(`${H}/signin?mode=post`)
      let r = await tool('browser_click', { ref: ref(await snap(), /button "Entrar y seguir"/), efecto: 'navegar', para_que: 'entrar' })
      expect(/ventana emergente que abrió shop\.faro\.test/.test(r), r.slice(0, 400))
      const main = internal.sessions.get(KEY).opener.win as BrowserWindow
      await until(() => /from=opener-moved/.test(main.webContents.getURL()), 'la página de debajo no navegó')
      r = await snap()
      expect(popupOpen() && /Proveedor de identidad/.test(r) && /ventana emergente que abrió/.test(r), `la ventana emergente no sobrevivió a la navegación de quien la abrió:\n${r.slice(0, 300)}`)
      // The provider answers to a page that is no longer there, and closes: the conversation is where the opener went.
      let all = (r = await tool('browser_click', { ref: ref(r, /button "Continuar como Lupe"/), efecto: 'navegar', para_que: 'entrar' }))
      for (let i = 0; i < 20 && !/Llegada/.test(r); i++) { await sleep(200); all += r = await snap() }
      expect(/Llegada — [^\n]*from=opener-moved/.test(r) && /La ventana emergente se cerró/.test(all), r.slice(0, 400))
      expect(BrowserWindow.getAllWindows().length === 1 && !popupOpen(), 'quedó una ventana de más')
    })
    await scenario('emergentes: window.close() en la página principal no hace nada; una ventana quieta se cierra entera y vuelve a la página que abrió la emergente', async () => {
      await openPage(`${H}/signin?mode=post`)
      let s = await snap()
      const r = await tool('browser_click', { ref: ref(s, /button "Cerrar esta página"/), efecto: 'navegar', para_que: 'probar' })
      expect(!r.startsWith('Error') && /Sigo aquí/.test(r), `window.close() cerró la ventana del agente:\n${r.slice(0, 300)}`)
      expect(BrowserWindow.getAllWindows().length === 1 && !front().isDestroyed(), 'la ventana principal se cerró')
      // Idle with a pop-up open: both windows go, and what comes back is the page that opened it (never the provider alone).
      s = await snap()
      await tool('browser_click', { ref: ref(s, /button "Entrar con Proveedor"/), efecto: 'navegar', para_que: 'entrar' })
      expect(popupOpen() && BrowserWindow.getAllWindows().length === 2, 'no se abrió la ventana emergente')
      internal.sessions.get(KEY).lastUsed = Date.now() - 3 * 3_600_000
      internal.reap()
      expect(!internal.sessions.has(KEY) && BrowserWindow.getAllWindows().length === 0, `tras el barrido quedan ${BrowserWindow.getAllWindows().length} ventanas`)
      const again = await snap()
      expect(/Reabrí la página donde estabas/.test(again) && /Entrar — http:\/\/shop\.faro\.test[^\n]*\/signin/.test(again), again.slice(0, 300))
      // The agent hands the pop-up over and the turn is stopped: the window comes back to it with the pop-up still in front.
      await tool('browser_click', { ref: ref(again, /button "Entrar con Proveedor"/), efecto: 'navegar', para_que: 'entrar' })
      await call('takeover')
      expect(bridge.isHeld(KEY), 'no se le pasó la ventana')
      await bridge.release(KEY)
      expect(!bridge.isHeld(KEY) && popupOpen(), 'al parar, la ventana emergente se perdió o siguió retenida')
      expect(/Proveedor de identidad/.test(await snap()), 'el agente no sigue en la ventana emergente')
      // A conversation that changes profile, or Faro quitting, takes both windows.
      for (const s of internal.sessions.values()) internal.destroy(s)
      internal.sessions.clear()
      expect(BrowserWindow.getAllWindows().length === 0, 'quedó una ventana huérfana')
    })
    await scenario('emergentes: el Cofre rellena la tarjeta en un campo que abre una emergente al escribirse; la marca queda en la página que recibió el dato, que no se captura ni se enseña al volver', async () => {
      const events: any[] = []
      const unsubscribe = bus.subscribe((e) => { if (['browser.frame', 'browser.stream'].includes(e.type) && e.sessionKey === KEY) events.push(e) })
      try {
        await openPage(`${S}/pay-popup`)
        const read = await call('snapshot', { full: true })
        const filled = await call('fill', { ref: ref(read.elements, /tarjeta/), value: '4111111111111111', expectedDomain: 'shop.faro.test', kind: 'card' })
        expect(filled.ok, JSON.stringify(filled))
        await until(popupOpen, 'el campo no abrió la ventana emergente')
        const s = internal.sessions.get(KEY)
        // The pop-up in front has nothing of hers; the page under it, which got the card, keeps both marks.
        const marks = { front: [s.secretOnPage, s.cardOnPage], under: [s.opener.secretOnPage, s.opener.cardOnPage] }
        expect(JSON.stringify(marks) === JSON.stringify({ front: [false, false], under: [true, true] }), `marcas ${JSON.stringify(marks)}`)
        await front().webContents.executeJavaScript('window.close()').catch(() => undefined)
        await until(() => !popupOpen(), 'la ventana emergente no se cerró')
        expect(await front().webContents.executeJavaScript(`document.getElementById('cc').value`) === '4111111111111111', 'el campo no tiene la tarjeta')
        expect(s.secretOnPage && s.cardOnPage, `de vuelta: secreto ${s.secretOnPage}, tarjeta ${s.cardOnPage}`)
        const shot = await call('screenshot').then(() => 'capturó', (e) => String(e.message))
        expect(/No hago capturas/.test(shot), `captura de la página con la tarjeta: ${shot}`)
        const again = await call('snapshot', { full: true, screenshot: true })
        expect(again.screenshot === null && again.popupClosed === true, `lectura con captura: ${again.screenshot === null ? 'negada' : 'dada'}`)
        expect(!JSON.stringify(again).includes('4111111111111111'), 'el número se lee de vuelta')
        // Nobody watching gets its picture either while the agent drives it.
        events.length = 0
        bridge.watch(KEY, true)
        await until(() => events.some((e) => e.type === 'browser.stream' && e.state === 'withheld' && e.code === 'card_data'), 'la vista no retuvo la página con la tarjeta')
        expect(!events.some((e) => e.type === 'browser.frame'), 'salió una imagen de la página con la tarjeta')
        return 'emergente delante sin marcas; la página de debajo con secreto y tarjeta; al volver, ni captura ni imagen'
      } finally { bridge.watch(KEY, false); unsubscribe() }
    })
    await scenario('emergentes: ella escribe en la página y su Intro abre una emergente; al devolver el control el campo es suyo, no se lee ni se captura cuando la emergente se cierra', async () => {
      const events: any[] = []
      const unsubscribe = bus.subscribe((e) => { if (e.type === 'browser.frame' && e.sessionKey === KEY) events.push(e) })
      try {
        await openPage(`${H}/signin-enter`)
        bridge.watch(KEY, true, true)
        const held = await bridge.take(KEY)
        const main = front()
        await main.webContents.executeJavaScript(`document.getElementById('user').focus(); 1`, true)
        const value = () => main.webContents.executeJavaScript(`document.getElementById('user').value`)
        // What she types and her Enter in one message, on the picture she has; sent again only if nothing of it arrived.
        for (let attempt = 0; attempt < 6 && !popupOpen() && !(await value()); attempt++) {
          const mine = () => events.filter((f) => f.controlId === held!.controlId && /signin-enter/.test(f.url)).at(-1)
          await until(mine, 'no llegó una imagen de la página')
          bridge.input(KEY, [{ t: 'text', text: 'lupe-secreta-123' }, { t: 'key', key: 'Enter' }], { viewId: mine().viewId, controlId: mine().controlId })
          for (let i = 0; i < 30 && !popupOpen(); i++) await sleep(100)
          events.length = 0
        }
        await until(popupOpen, 'su Intro no abrió la ventana emergente')
        expect((await value()) === 'lupe-secreta-123', `el campo tiene «${await value()}»`)
        const marked = () => main.webContents.executeJavaScript(`document.getElementById('user').hasAttribute('data-faro-person')`)
        await until(marked, 'el campo en el que escribió no quedó marcado como suyo')
        const s = internal.sessions.get(KEY)
        expect(s.opener.wrote === true && s.wrote === false, `lo que escribió: debajo ${s.opener.wrote}, delante ${s.wrote}`)
        await bridge.handBack(KEY, held!.controlId!)
        expect(s.opener.secretOnPage === true && s.secretOnPage === false, `tras devolver: debajo ${s.opener.secretOnPage}, delante ${s.secretOnPage}`)
        // The agent reads the pop-up, leaves it, and reads the page she wrote in: her words are not there, nor in a capture.
        await call('snapshot', { full: true })
        await call('back')
        await until(() => !popupOpen(), 'la ventana emergente no se cerró')
        const read = await snap()
        const line = read.split('\n').find((l) => /textbox "Usuario/.test(l)) ?? ''
        expect(!read.includes('lupe-secreta-123') && /lo escribió tu persona/.test(line), `la lectura enseña lo que escribió: ${line}`)
        const shot = await call('screenshot').then(() => 'capturó', (e) => String(e.message))
        expect(/No hago capturas/.test(shot), `captura de la página en la que escribió: ${shot}`)
        return line.trim()
      } finally { bridge.watch(KEY, false); unsubscribe(); if (bridge.isHeld(KEY)) await browser.handBack(KEY, 'released') }
    })
    await scenario('una página cierra la ventana del agente (top.close() desde un marco de otro sitio, close prestado de un marco, opener.close() desde una emergente): se reabre donde estaba y se dice', async () => {
      const REOPENED = /Reabrí la página donde estabas \(la propia página había cerrado tu ventana\)/
      // 1. A frame of another site closes the top window.
      await openPage(`${S}/frames`)
      let main = front()
      await until(() => main.webContents.mainFrame.framesInSubtree.some((f) => /pay\.faro\.test/.test(f.url)), 'el marco de la pasarela no cargó')
      await main.webContents.mainFrame.framesInSubtree.find((f) => /pay\.faro\.test/.test(f.url))!.executeJavaScript('top.close(); 1', true).catch(() => undefined)
      await until(() => main.isDestroyed(), 'top.close() desde el marco no cerró la ventana (el escenario ya no reproduce el fallo)')
      expect(BrowserWindow.getAllWindows().length === 0 && !internal.sessions.has(KEY), 'quedó una ventana o una sesión')
      // A step that needs no page says what happened; the next reading has the page again, in the same profile.
      const blind = await call('fill', { ref: 'e1', value: 'x', expectedDomain: 'shop.faro.test', kind: 'login' }).then(() => 'rellenó', (e) => String(e.message))
      expect(/la página cerró su propia ventana/.test(blind) && /\/frames/.test(blind), `sin página: ${blind}`)
      let r = await snap()
      expect(REOPENED.test(r) && /https:\/\/shop\.faro\.test[^\n]*\/frames/.test(r), `tras top.close():\n${r.slice(0, 400)}`)
      expect(BrowserWindow.getAllWindows().length === 1 && front().webContents.session === session.fromPartition(PARTITION), 'no se reabrió en el perfil del agente')
      expect(!REOPENED.test(await snap()), 'la reapertura se dijo dos veces')
      // 2. The page borrows `close` from a frame of its own, in the middle of a step: the step says what happened.
      await openPage(`${H}/signin?mode=post`)
      main = front()
      const during = call('wait', { text: 'nunca aparece', seconds: 20 }).then((x) => JSON.stringify(x), (e) => String(e.message))
      await sleep(300)
      await main.webContents.executeJavaScript(`(() => { const f = document.createElement('iframe'); document.body.append(f); f.contentWindow.close.call(window) })(); 1`, true).catch(() => undefined)
      await until(() => main.isDestroyed(), 'el close prestado no cerró la ventana')
      const said = await during
      expect(/la página cerró su propia ventana/.test(said), `el paso en curso dijo: ${said.slice(0, 200)}`)
      r = await snap()
      expect(REOPENED.test(r) && /Entrar — http:\/\/shop\.faro\.test[^\n]*\/signin/.test(r), `tras el close prestado:\n${r.slice(0, 400)}`)
      // 3. A pop-up closes the page that opened it: the pop-up goes with it, and what comes back is that page.
      await tool('browser_click', { ref: ref(r, /button "Entrar con Proveedor"/), efecto: 'navegar', para_que: 'entrar' })
      await until(popupOpen, 'no se abrió la ventana emergente')
      main = internal.sessions.get(KEY).opener.win
      const popup = front()
      await popup.webContents.executeJavaScript('opener.close(); 1', true).catch(() => undefined)
      await until(() => main.isDestroyed() && popup.isDestroyed(), 'opener.close() no cerró la página que abrió la emergente')
      expect(BrowserWindow.getAllWindows().length === 0, `quedaron ${BrowserWindow.getAllWindows().length} ventanas`)
      r = await snap()
      expect(REOPENED.test(r) && /Entrar — http:\/\/shop\.faro\.test[^\n]*\/signin/.test(r) && !/ventana emergente que abrió/.test(r), `tras opener.close():\n${r.slice(0, 400)}`)
      expect(BrowserWindow.getAllWindows().length === 1 && !popupOpen(), 'volvió otra cosa que la página que abrió la emergente')
      return 'tres maneras, tres reaperturas en la misma dirección y perfil'
    })
    await scenario('una página que se cierra sola al cargar se reabre una vez y, si se vuelve a cerrar, se queda cerrada y se dice; la conversación sigue', async () => {
      const asked = () => site.hits.filter((h) => /\/closes-itself/.test(h)).length
      const before = asked()
      const made = windowsMade
      const t0 = Date.now()
      const first = await open(`${H}/closes-itself`).then((x) => JSON.stringify(x), (e) => String(e.message))
      expect(/la página cerró su propia ventana/.test(first) && /closes-itself/.test(first), `al abrirla: ${first.slice(0, 300)}`)
      expect(Date.now() - t0 < 8000, `abrirla tardó ${Date.now() - t0} ms`)
      expect(BrowserWindow.getAllWindows().length === 0, 'la ventana sigue ahí')
      // The next reading opens it again, once; it closes itself again and stays closed.
      const second = await snap()
      expect(/volvió a cerrar su propia ventana/.test(second) && /no la abro más por mi cuenta/.test(second), `segunda vez: ${second.slice(0, 300)}`)
      const afterSecond = windowsMade
      const third = await snap()
      const fourth = await tool('browser_key', { key: 'Tab', efecto: 'navegar', para_que: 'probar' })
      expect(/volvió a cerrar su propia ventana/.test(third) && /volvió a cerrar su propia ventana/.test(fourth), `después: ${third.slice(0, 200)} / ${fourth.slice(0, 200)}`)
      // Two loads in all: the agent's own and the one reopening (in a window made for it); nothing after that.
      const loads = asked() - before, windows = windowsMade - made
      expect(loads === 2 && windows <= 2 && windowsMade === afterSecond, `la página se pidió ${loads} veces; ${windows} ventanas, ${windowsMade - afterSecond} tras quedarse cerrada`)
      expect(BrowserWindow.getAllWindows().length === 0 && !internal.sessions.has(KEY), 'quedó una ventana')
      // The conversation is not stuck: the agent opens something else and reads it.
      const r = await open(`${H}/landing?from=despues`)
      expect(r.title === 'Llegada' && /Desde despues/.test(await snap()), JSON.stringify(r))
      return `${loads} cargas; la tercera lectura y el paso siguiente ya no abrieron nada`
    })
    await scenario('una página cierra la ventana mientras ella la tiene: su control termina limpio, la vista dice qué pasó y vuelve a enseñar la página', async () => {
      const events: any[] = []
      const unsubscribe = bus.subscribe((e) => { if (['browser.frame', 'browser.stream', 'browser.control'].includes(e.type) && e.sessionKey === KEY) events.push(e) })
      try {
        await openPage(`${H}/signin?mode=post`)
        bridge.watch(KEY, true, true)
        const held = await bridge.take(KEY)
        expect(held?.controlId && bridge.isHeld(KEY), 'no tomó el control')
        const main = front()
        await until(() => events.some((e) => e.type === 'browser.frame' && e.controlId === held!.controlId), 'no vio la página que tiene')
        events.length = 0
        await main.webContents.executeJavaScript(`(() => { const f = document.createElement('iframe'); document.body.append(f); f.contentWindow.close.call(window) })(); 1`, true).catch(() => undefined)
        await until(() => main.isDestroyed(), 'la página no cerró la ventana')
        await until(() => !bridge.isHeld(KEY), 'su control no terminó')
        const end = events.find((e) => e.type === 'browser.control' && e.holder === 'agent')
        expect(end?.how === 'gone' && end.controlId === held!.controlId, `fin del control: ${JSON.stringify(end)}`)
        const told = events.find((e) => e.type === 'browser.stream' && e.state === 'unavailable')
        expect(told?.code === 'page_closed', `la vista dijo: ${JSON.stringify(told)}`)
        // Her view gets the page back by itself (the agent's again, for her to take if she wants); no dead picture in between.
        await until(() => events.some((e) => e.type === 'browser.frame' && /\/signin/.test(e.url) && events.indexOf(e) > events.indexOf(told)), 'la vista no volvió a enseñar la página')
        expect(BrowserWindow.getAllWindows().length === 1 && internal.sessions.get(KEY).control === 'agent' && !bridge.isHeld(KEY), 'la página reabierta no está en manos del agente')
        expect(/Reabrí la página donde estabas \(la propia página había cerrado tu ventana\)/.test(await snap()), 'la lectura del agente no dice que se reabrió')
        const again = await bridge.take(KEY)
        expect(again?.controlId && again.controlId !== held!.controlId, 'no pudo tomar la página reabierta')
        await bridge.handBack(KEY, again!.controlId!)
        return 'control «gone», stream unavailable/page_closed, y la página otra vez a la vista'
      } finally { bridge.watch(KEY, false); unsubscribe(); if (bridge.isHeld(KEY)) await browser.handBack(KEY, 'released') }
    })
    await scenario('una página que pide ventanas en bucle no crea más que el cupo del minuto, no cuelga nada y la conversación sigue', async () => {
      const windowsNow = () => BrowserWindow.getAllWindows().length
      const asked = (what: string, from: number) => site.hits.slice(from).filter((h) => h.includes(`/nothing?${what}=`)).length
      // 1. Without opener (`noopener`): no window is made at all, and the page's own window is sent there only so many times.
      await openPage(`${H}/popups`)
      let main = front()
      let made = windowsMade, hits = site.hits.length, t0 = Date.now()
      await main.webContents.executeJavaScript(`for (let i = 0; i < 300; i++) window.open('/nothing?sin=' + i, '_blank', 'noopener'); 1`, true)
      await sleep(1200)
      const loop = { ventanas: windowsMade - made, cargas: asked('sin', hits), ms: Date.now() - t0 }
      expect(loop.ventanas === 0 && windowsNow() === 1, `sin opener: ${JSON.stringify(loop)}, ${windowsNow()} ventanas`)
      expect(loop.cargas <= NEW_TABS_A_MINUTE, `sin opener: ${loop.cargas} cargas`)
      // 2. With opener and a name (what a sign-in pop-up looks like): the minute's allowance, one at a time, then nothing.
      await openPage(`${H}/popups`)
      main = front()
      made = windowsMade
      await main.webContents.executeJavaScript(`for (let i = 0; i < 300; i++) window.open('/nothing?con=' + i, 'w' + i, 'width=200,height=200'); 1`, true)
      await sleep(1500)
      const named = windowsMade - made
      expect(named <= POPUPS_A_MINUTE && windowsNow() <= 2, `con opener: ${named} ventanas creadas, ${windowsNow()} abiertas`)
      // 3. Without name or features (it may be a plain link): the allowance of windows, then a few loads, then nothing.
      await openPage(`${H}/popups`)
      main = front()
      made = windowsMade
      hits = site.hits.length
      await main.webContents.executeJavaScript(`for (let i = 0; i < 300; i++) window.open('/nothing?liso=' + i); 1`, true)
      await sleep(1500)
      const plain = { ventanas: windowsMade - made, cargas: asked('liso', hits) }
      expect(plain.ventanas <= POPUPS_A_MINUTE && plain.cargas <= POPUPS_A_MINUTE + NEW_TABS_A_MINUTE && windowsNow() <= 2, `sin nombre: ${JSON.stringify(plain)}, ${windowsNow()} abiertas`)
      // 4. Without end (a timer that never stops): still nothing made, and the agent goes on reading and browsing.
      await openPage(`${H}/popups`)
      main = front()
      made = windowsMade
      hits = site.hits.length
      await main.webContents.executeJavaScript(`setInterval(() => window.open('/nothing?reloj=' + Date.now(), '_blank', 'noopener'), 0); 1`, true)
      await sleep(3000)
      const timer = { ventanas: windowsMade - made, cargas: asked('reloj', hits) }
      expect(timer.ventanas === 0 && timer.cargas <= NEW_TABS_A_MINUTE, `temporizador: ${JSON.stringify(timer)}`)
      t0 = Date.now()
      const r = await snap()
      expect(/Ventanas — http:\/\/shop\.faro\.test/.test(r) && Date.now() - t0 < 10_000, `la lectura tardó ${Date.now() - t0} ms:\n${r.slice(0, 200)}`)
      const after = await open(`${H}/landing?from=tras-el-bucle`)
      expect(after.title === 'Llegada' && windowsNow() === 1, JSON.stringify(after))
      return `300 sin opener: ${loop.ventanas} ventanas, ${loop.cargas} cargas en ${loop.ms} ms · 300 con nombre: ${named} ventanas · 300 sin nombre: ${plain.ventanas} ventanas, ${plain.cargas} cargas · temporizador 3 s: ${timer.ventanas} ventanas, ${timer.cargas} cargas`
    })
    await scenario('redirecciones (3 saltos) y página lenta', async () => {
      let r = await open(`${H}/r?n=3`)
      expect(r.title === 'Llegada' && /from=redirect/.test(r.url), JSON.stringify(r))
      const t0 = Date.now()
      r = await open(`${H}/slow?ms=2500`)
      expect(r.title === 'Lenta', JSON.stringify(r))
      return `lenta en ${Date.now() - t0} ms`
    })
    await scenario('página cuya carga no termina (una imagen de 40 s): se lee lo que hay', async () => {
      const t0 = Date.now()
      const r = await open(`${H}/heavy`)
      const ms = Date.now() - t0
      expect(r.title === 'Pesada', JSON.stringify(r))
      expect(ms < 30_000, `tardó ${ms} ms`)
      const s = await snap()
      expect(/button "Comprar"/.test(s), s.slice(0, 500))
      return `${ms} ms, loading=${!!r.loading}`
    })
    await scenario('app que redirige por script y dibuja tras sus datos (como el login de Proton): la lectura ya tiene los campos', async () => {
      const r = await open(`${H}/js-redirect`)
      const s = await snap()
      expect(/app-login/.test(r.url) || /app-login/.test(s), `se quedó en ${r.url}`)
      expect(/textbox "Usuario/.test(s) && /(textbox|sensible)[^\n]*Contraseña|Contraseña[^\n]*sensible/.test(s), `lectura vacía:\n${s.slice(0, 800)}`)
    })
    await scenario('el clic espera a que llegue lo que pidió (red ociosa)', async () => {
      await open(`${H}/later`)
      const s = await snap()
      await tool('browser_click', { ref: ref(s, /button "Traer"/), efecto: 'navegar', para_que: 'traer' })
      const t = await text()
      expect(/Llegó: Factura de luz/.test(t), t)
    })
    await scenario('CAPTCHA enfocado en ventana oculta necesita consentimiento para Space y flechas', async () => {
      await open(`${H}/`)
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === `${H}/`)!
      win.hide()
      await win.webContents.executeJavaScript(`document.body.innerHTML = '<button id="captcha" aria-label="Verify you are human">Verificar</button>'; window.__presses = []; document.getElementById('captcha').focus(); document.addEventListener('keydown', e => window.__presses.push(e.key));`)
      expect(await win.webContents.executeJavaScript('!document.hasFocus()'), 'la prueba requiere una ventana oculta sin foco')
      const focused = await call('focused')
      expect(/Verify you are human/.test(focused.label), 'no detectó el elemento activo de la ventana oculta')
      for (const key of ['Space', 'Right', 'Home', 'End']) {
        const r = await tool('browser_key', { key, efecto: 'navegar', para_que: 'verificar' })
        expect(/browser_verification/.test(r), `${key}: ${r}`)
      }
      expect(await win.webContents.executeJavaScript('window.__presses.length === 0'), 'llegaron teclas sin consentimiento')
    })
    await scenario('una página que su sitio marca como reto (cf-mitigated) no se lee ni se toca, en cualquier idioma', async () => {
      const r = await open(`${H}/gated`)
      expect(r.challenge === 'cloudflare', `sin marca: ${JSON.stringify(r)}`)
      const s = await snap()
      expect(/página de verificación humana de Cloudflare/.test(s) && /browser_verification/.test(s), s.slice(0, 600))
      expect(!/Texto secreto del reto|Vérifier/.test(s), `la lectura entró en la página de verificación:\n${s.slice(0, 600)}`)
      await call('screenshot')
      for (const [name, args] of [['browser_click', { x: 40, y: 40, efecto: 'navegar', para_que: 'fixture' }], ['browser_key', { key: 'Space', efecto: 'navegar', para_que: 'fixture' }]] as const) {
        expect(/browser_verification/.test(await tool(name, args)), `${name} no se rechazó en la página de verificación`)
      }
      expect(/verificationPage|verificación humana/.test(await call('click', { ref: 'e1' }).then(() => 'allowed', (e) => String(e.message))), 'el escritorio aceptó un clic en la página de verificación')
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === `${H}/gated`)!
      expect(await win.webContents.executeJavaScript('!window.__faroDialogs && !window.__faroMO && !window.__faroRefN && !document.querySelector("[data-faro-ref]") && !document.getElementById("__faro_cursor") && /\\[native code\\]/.test(Function.prototype.toString.call(window.alert))'), 'Faro dejó algo suyo en la página de verificación')
      // What the server's wait looks at, from the outside; then the same address without the mark is a page again.
      const state = await call('challenge_state')
      expect(state.challenge === 'cloudflare' && typeof state.navigations === 'number' && Array.isArray(state.cookies), JSON.stringify(state))
      const again = await open(`${H}/gated?pass=1`)
      expect(!again.challenge, `la marca no se fue: ${JSON.stringify(again)}`)
      expect((await call('challenge_state')).navigations === state.navigations + 1, 'la navegación no se contó')
      expect(/button "Solicitar"/.test(await snap()), 'la página ya sin reto no se leyó')
    })
    await scenario('CAPTCHA anidado en srcdoc: no se lee ni recibe input, y se le pasa a ella por su marco nativo', async () => {
      await open(`${H}/`)
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === `${H}/`)!
      win.hide()
      const fixtureUrl = 'https://www.google.com/recaptcha/faro-fixture'
      const ses = session.fromPartition(PARTITION)
      const child = '<button id="step">1</button><input id="answer" aria-label="Answer"><select id="choice" aria-label="Choice"><option>A</option><option>B</option></select><script>window.__events = 0; for (const name of ["click", "keydown", "input", "change"]) document.addEventListener(name, () => window.__events++); document.getElementById("step").focus();</script>'
      const parent = `<iframe srcdoc="${child.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')}"></iframe>`
      // No CAPTCHA service or internet: the native URL is supplied by a session-local response, with DNS also
      // pinned to the harness's documentation address. Every other https request is refused during this fixture.
      PUBLIC['www.google.com'] = '198.51.100.13'
      ses.protocol.handle('https', (request) => new Response(request.url === fixtureUrl ? parent : '', { status: request.url === fixtureUrl ? 200 : 403, headers: { 'Content-Type': 'text/html' } }))
      try {
        await win.webContents.executeJavaScript(`document.body.innerHTML = '<iframe id="fixture" src="${fixtureUrl}"></iframe>'; void 0;`)
        for (let i = 0; i < 50 && !win.webContents.mainFrame.framesInSubtree.some((f) => f.url === 'about:srcdoc'); i++) await sleep(50)
        const leaf = win.webContents.mainFrame.framesInSubtree.find((f) => f.url === 'about:srcdoc')
        expect(leaf, 'no se cargó el marco srcdoc de la fixture')
        expect(leaf!.parent?.url === fixtureUrl, 'la fixture no tiene un ancestro nativo de verificación')
        // The srcdoc frame shows up before its document is parsed: wait for the content, not only for the frame.
        for (let i = 0; i < 50 && !(await leaf!.executeJavaScript('!!document.getElementById("step")')); i++) await sleep(50)
        expect(await leaf!.executeJavaScript('!!document.getElementById("step")'), 'el contenido del marco srcdoc no llegó a cargarse')
        await leaf!.executeJavaScript('document.getElementById("step").focus(); void 0;')
        const focused = await call('focused')
        expect(focused.frameUrl === 'about:srcdoc' && focused.frameUrls.includes(fixtureUrl), 'el foco perdió la URL nativa del ancestro')
        // The provider's frame, and the srcdoc inside it, are named from the outside and never read: nothing of
        // theirs has a reference, and nothing of Faro's was put in them (docs/navegador-verificacion.md §1.1).
        const s = await snap()
        expect(/marco de verificación humana de www\.google\.com/.test(s), `la lectura no nombra el marco de verificación:\n${s.slice(0, 500)}`)
        expect(!/button "1"|textbox "Answer"|combobox "Choice"/.test(s), `la lectura entró en el marco de verificación:\n${s.slice(0, 500)}`)
        expect(await leaf!.executeJavaScript('!window.__faroDialogs && !window.__faroMO && !document.querySelector("[data-faro-ref]") && /\\[native code\\]/.test(Function.prototype.toString.call(window.alert))'), 'Faro dejó algo suyo dentro del marco de verificación')
        const shot = await call('screenshot')
        const at = await win.webContents.executeJavaScript(`(() => { const r = document.getElementById('fixture').getBoundingClientRect(); return { x: (r.left + 30) / innerWidth, y: (r.top + 30) / innerHeight }; })()`)
        const point = { x: Math.round(at.x * shot.width), y: Math.round(at.y * shot.height) }
        expect((await call('describeAt', point)).frameUrls.includes(fixtureUrl), 'las coordenadas perdieron el marco nativo')
        const steps: { name: string; args: Record<string, unknown> }[] = [
          { name: 'browser_click', args: { ...point, efecto: 'navegar', para_que: 'fixture' } },
          { name: 'browser_key', args: { key: 'Space', efecto: 'navegar', para_que: 'fixture' } },
          { name: 'browser_actions', args: { steps: [{ action: 'click', ...point, efecto: 'navegar', para_que: 'fixture' }] } },
        ]
        for (const step of steps) {
          expect(/browser_verification/.test(await tool(step.name, step.args)), `${step.name} no pidió consentimiento al describirse`)
          const t = browserTools.find((x) => x.name === step.name)!
          const outcome = await t.run(step.args as any, ctx).then(() => 'allowed', (e) => String(e.message))
          expect(/browser_verification/.test(outcome), `${step.name} no pidió consentimiento al ejecutarse: ${outcome}`)
        }
        expect(await leaf!.executeJavaScript('window.__events === 0 && document.getElementById("answer").value === "" && document.getElementById("choice").value === "A"'), 'la fixture recibió input sin consentimiento')
      } finally {
        await win.webContents.executeJavaScript('document.body.innerHTML = ""; void 0;').catch(() => undefined)
        ses.protocol.unhandle('https')
        delete PUBLIC['www.google.com']
      }
    })
    await scenario('tomar el control invalida un clic que esperaba a un botón desactivado', async () => {
      for (const returnBeforeClick of [false, true]) {
        await open(`${H}/`)
        const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === `${H}/`)!
        await win.webContents.executeJavaScript(`document.body.innerHTML = '<button id="delayed" disabled>Esperando</button>'; window.__presses = 0; document.getElementById('delayed').onclick = () => window.__presses++; void 0;`)
        const s = await snap()
        const clicking = call('click', { ref: ref(s, /button "Esperando"/) }).then(() => 'allowed', (e) => String(e.message))
        await sleep(75)
        browser.takeControl(KEY, 'person')
        if (returnBeforeClick) await browser.handBack(KEY, 'done', (browser as any).sessions.get(KEY)?.controlId, 'live')
        await win.webContents.executeJavaScript(`document.getElementById('delayed').disabled = false`)
        const outcome = await clicking
        expect(outcome !== 'allowed', `se ejecutó el clic tras tomar control (devolvió=${returnBeforeClick})`)
        expect(await win.webContents.executeJavaScript('window.__presses === 0'), 'se activó el botón')
        if (!returnBeforeClick) await browser.handBack(KEY, 'done', (browser as any).sessions.get(KEY)?.controlId, 'live')
      }
    })
    await scenario('un botón que la página activa en un momento', async () => {
      await open(`${H}/enable`)
      const s = await snap()
      const r = await tool('browser_click', { ref: ref(s, /button "Enviar"/), efecto: 'enviar', para_que: 'enviar' })
      expect(!r.startsWith('Error'), r)
      expect(/Enviado/.test(await text()), 'no se pulsó')
    })
    await scenario('SPA: navegación sin recarga y lista que se vuelve a dibujar (la referencia sigue valiendo)', async () => {
      await open(`${H}/spa`)
      let s = await snap()
      const archive = ref(s, /button "Archivar"/)
      let r = await tool('browser_click', { ref: ref(s, /link "Enviados/), efecto: 'navegar', para_que: 'ver enviados' })
      expect(/\/spa\/sent/.test(r), r)
      // The click itself brings what changed (no reading after it).
      expect(/## Cambios[\s\S]*heading 1 "Enviados"/.test(r), `sin diff tras la navegación SPA:\n${r.slice(0, 400)}`)
      s = await snap()
      // The list is drawn again: every element is a new node. The ref of the first «Archivar» still finds its row.
      await tool('browser_click', { ref: ref(s, /button "Recargar lista"/), efecto: 'navegar', para_que: 'recargar' })
      r = await tool('browser_click', { ref: archive, efecto: 'organizar', para_que: 'archivar la factura' })
      expect(!r.startsWith('Error'), r)
      expect(/Archivado: Factura de luz/.test(r), r)
      // New rows from a slow request: the click returns after they are drawn.
      s = await snap()
      r = await tool('browser_click', { ref: ref(s, /button "Cargar más"/), efecto: 'navegar', para_que: 'cargar' })
      expect(/Boletín semanal \(2\)/.test(r), `no llegaron las filas nuevas:\n${r.slice(0, 600)}`)
      // The row around a control changed its text when drawn again («3 sin leer» → «4 sin leer»): the same single
      // «Marcar todo como leído» is still found by what it is.
      s = await snap()
      const markAll = ref(s, /button "Marcar todo como leído"/)
      await tool('browser_click', { ref: ref(s, /button "Llega un correo"/), efecto: 'navegar', para_que: 'simular un correo nuevo' })
      const m = await tool('browser_click', { ref: markAll, efecto: 'organizar', para_que: 'marcar todo como leído' })
      expect(!m.startsWith('Error'), m)
      expect(/Todo leído/.test(m), m)
      return 'diff tras la acción: ' + (/## Cambios/.test(r) ? 'sí' : 'lectura completa')
    })
    await scenario('controles sin semántica: casilla y radio tras su etiqueta, tarjeta clicable, días, botón de solo icono, buscador de Maps', async () => {
      await open(`${H}/controls`)
      const s = await snap()
      const terms = ref(s, /checkbox "Acepto los términos" ☐/)
      const plan = ref(s, /radio "Plan básico" ☐/)
      const card = ref(s, /generic-clickable "Hotel Mirador/)
      const day = ref(s, /gridcell "15"/)
      ref(s, /button \(sin nombre; pista: close\)/)
      const maps = ref(s, /combobox "Busca en Google Maps"/)
      expect(!/combobox "Busca en Google Maps"[^\n]*sensible/.test(s), 'el buscador de Maps salió como campo secreto')
      // What a click chooses (a box or a radio behind its label) is told from what it only presses: the server's
      // guard against the same send twice counts the first as a change of the form, never the second.
      const chooses = async (r: string) => (await call('describe', { ref: r })).choice
      expect((await chooses(terms)) === true && (await chooses(plan)) === true, 'la casilla o el radio tras su etiqueta no se dicen como elección')
      expect((await chooses(card)) === false && (await chooses(maps)) === false, 'una tarjeta clicable o un buscador se dicen como elección')
      let r = await tool('browser_click', { ref: terms, efecto: 'escribir', para_que: 'aceptar los términos' })
      expect(/Términos: true/.test(await text()), `la casilla no cambió: ${await text()}`)
      expect(/~ \[e\d+\] checkbox "Acepto los términos" ✓/.test(r), `el resultado no trae la casilla marcada:\n${r.slice(0, 500)}`)
      await tool('browser_click', { ref: plan, efecto: 'escribir', para_que: 'elegir el plan' })
      expect(/Plan básico elegido/.test(await text()), await text())
      await tool('browser_click', { ref: card, efecto: 'navegar', para_que: 'abrir el hotel' })
      expect(/Hotel elegido real/.test(await text()), await text())
      await tool('browser_click', { ref: day, efecto: 'escribir', para_que: 'elegir el día' })
      expect(/Día 2026-11-15/.test(await text()), await text())
      r = await tool('browser_type', { ref: maps, text: 'cafés en Malasaña' })
      expect(!r.startsWith('Error'), r)
      // The way out when nothing has a ref: a click by x/y on the last screenshot.
      const shot = await tool('browser_screenshot', {})
      const size = shot.match(/\((\d+) × (\d+) píxeles/)
      expect(size, shot)
      const win = BrowserWindow.getAllWindows().find((w) => /\/controls/.test(w.webContents.getURL()))!
      const box = (await win.webContents.executeJavaScript(`(() => { const r = document.getElementById('x').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2, innerWidth, innerHeight] })()`)) as number[]
      const x = Math.round((box[0]! * Number(size![1])) / box[2]!)
      const y = Math.round((box[1]! * Number(size![2])) / box[3]!)
      r = await tool('browser_click', { x, y, efecto: 'navegar', para_que: 'cerrar el aviso' })
      expect(!r.startsWith('Error'), r)
      expect(/Cerrado/.test(await text()), `el clic por x/y no llegó: ${await text()}`)
      return `x/y ${x},${y} sobre ${size![1]}×${size![2]}`
    })
    await scenario('tarea de guion: buscar en una tienda y aceptar los términos sin leer la página entre pasos', async () => {
      // As a model would do it now: every result already carries the refs and the change the next step needs.
      const calls: string[] = []
      const step = async (name: string, a: Record<string, unknown>) => (calls.push(name), tool(name, a))
      // browser_open returns its first reading; here its DNS check cannot see the test names, so it is the bridge's
      // open and the same full reading, counted as the one call it is.
      const openRead = async (u: string) => (calls.push('browser_open'), await open(u), snap())
      const opened = await openRead(`${H}/forms`)
      let r = await step('browser_type', { ref: ref(opened, /textbox "Buscar/), text: 'faros' })
      expect(/textbox "Buscar[^\n]*value="faros"/.test(r), `escribir no devolvió el cambio:\n${r.slice(0, 400)}`)
      r = await step('browser_click', { ref: ref(opened, /button "Buscar"/), efecto: 'buscar', para_que: 'buscar faros' })
      expect(/Resultado/.test(r) && /q=faros/.test(r), r.slice(0, 300))
      r = await openRead(`${H}/controls`)
      r = await step('browser_click', { ref: ref(r, /checkbox "Acepto los términos"/), efecto: 'escribir', para_que: 'aceptar' })
      expect(/✓/.test(r), r.slice(0, 300))
      // Before: every action needed a browser_snapshot after it (and one after each open).
      const before = calls.length * 2
      return `${calls.length} llamadas (antes ${before}: cada acción y cada apertura con su browser_snapshot)`
    })
    await scenario('esperar un texto (browser_wait) y buscar en toda la página (browser_find)', async () => {
      await open(`${H}/wait`)
      let r = await tool('browser_wait', { texto: 'Pago confirmado', segundos: 6 })
      expect(/^Apareció «Pago confirmado»/.test(r), r.slice(0, 300))
      expect(/Pago confirmado/.test(r.split('\n\n').slice(1).join('\n')), `sin el cambio de la página: ${r.slice(0, 400)}`)
      r = await tool('browser_wait', { texto: 'Procesando', hasta_que_desaparezca: true, segundos: 2 })
      expect(/ya no está/.test(r), r.slice(0, 200))
      r = await tool('browser_wait', { texto: 'Nunca aparece', segundos: 1 })
      expect(/no apareció en 1 s/.test(r), r.slice(0, 200))
      await open(`${H}/big`)
      const found = await tool('browser_find', { texto: 'Artículo número 1400 ' })
      expect(/\[e\d+\] link "Artículo número 1400 con/.test(found), found.slice(0, 400))
      r = await tool('browser_click', { ref: ref(found, /Artículo número 1400 /), efecto: 'navegar', para_que: 'abrir el artículo' })
      expect(/from=item-1400/.test(r), r.slice(0, 300))
      const none = await tool('browser_find', { texto: 'zzz-no-existe' })
      expect(/No encuentro «zzz-no-existe»/.test(none), none)
      return found.split('\n').slice(2, 4).join(' | ')
    })
    await scenario('diálogos de la página: aviso, confirmación, dato y «¿salir?» no bloquean la ventana oculta', async () => {
      await open(`${H}/dialogs`)
      const s = await snap()
      // Tap the page once like a person, so «beforeunload» is armed (Chromium needs a gesture).
      const said = await tool('browser_click', { ref: ref(s, /button "Validar"/), efecto: 'navegar', para_que: 'validar' })
      expect(/La página dijo: «Fecha inválida»/.test(said), said.slice(0, 400))
      expect(/Tras el aviso/.test(await text()), await text())
      let r = await tool('browser_click', { ref: ref(s, /button "Borrar"/), efecto: 'borrar', para_que: 'borrar la tarjeta' })
      expect(/La página preguntó «¿Borrar la tarjeta\?» y acepté/.test(r), r.slice(0, 400))
      expect(/Borrada/.test(await text()), await text())
      r = await tool('browser_click', { ref: ref(s, /button "Preguntar"/), efecto: 'navegar', para_que: 'probar' })
      expect(/pidió un dato \(«¿Tu nombre\?»\) y no lo di/.test(r), r.slice(0, 400))
      const t0 = Date.now()
      r = await tool('browser_click', { ref: ref(s, /link "Salir"/), efecto: 'navegar', para_que: 'salir' })
      expect(/from=dialogs/.test(r) && Date.now() - t0 < 15_000, `«¿salir?» retuvo la página: ${r.slice(0, 200)}`)
      return 'aviso, confirmación y dato dichos en el resultado del clic'
    })
    await scenario('una ventana cerrada por estar quieta vuelve a su página, y se dice', async () => {
      await open(`${H}/landing?from=quieta`)
      await snap()
      const sessions = (browser as any).sessions as Map<string, { lastUsed: number }>
      sessions.get(KEY)!.lastUsed = Date.now() - 3 * 3_600_000
      ;(browser as any).reap()
      expect(!sessions.has(KEY), 'la ventana no se cerró')
      const r = await snap()
      expect(/Reabrí la página donde estabas/.test(r) && /from=quieta/.test(r), r.slice(0, 300))
      // Within two hours, with room for more windows, it stays.
      sessions.get(KEY)!.lastUsed = Date.now() - 60 * 60_000
      ;(browser as any).reap()
      expect(sessions.has(KEY), 'se cerró antes de las 2 h')
    })
    await scenario('una referencia de una página anterior no se confunde con la nueva', async () => {
      await open(`${H}/`)
      const s = await snap()
      const old = ref(s, /button "Pulsar"/)
      await open(`${H}/landing`)
      await snap()
      const r = await tool('browser_click', { ref: old, efecto: 'navegar', para_que: 'probar' })
      expect(/No encuentro .*la página cambió|ya no está/.test(r), r)
      return r.slice(0, 140)
    })
    await scenario('formularios: GET con clic y POST con Enter', async () => {
      await open(`${H}/forms`)
      let s = await snap()
      await tool('browser_type', { ref: ref(s, /textbox "Buscar/), text: 'faros' })
      let r = await tool('browser_click', { ref: ref(s, /button "Buscar"/), efecto: 'buscar', para_que: 'buscar' })
      expect(/Resultado — .*\/result\?q=faros/.test(r), r)
      await open(`${H}/forms`)
      s = await snap()
      r = await tool('browser_type', { ref: ref(s, /textbox "Mensaje/), text: 'hola mundo', submit: true, efecto: 'enviar', para_que: 'enviar el mensaje' })
      expect(/Resultado/.test(r), r)
      expect(/POST q= body=msg=hola\+mundo/.test(await text()), await text())
    })
    await scenario('formularios: un POST a una pestaña nueva (target=_blank) llega como POST, con sus campos y de dónde viene, en la misma ventana', async () => {
      await openPage(`${H}/forms`)
      const s = await snap()
      await tool('browser_type', { ref: ref(s, /textbox "Importe/), text: '12' })
      const r = await tool('browser_click', { ref: ref(s, /button "Continuar al pago"/), efecto: 'enviar', para_que: 'probar' })
      await until(async () => /POST/.test(await text()), `no llegó el POST: ${r.slice(0, 300)} · ${await text()}`)
      const got = await text()
      expect(/POST q= body=importe=12/.test(got) && /desde=\/forms/.test(got), got)
      expect(!popupOpen(), 'quedó una ventana emergente')
      return got.split('\n').find((l) => /POST/.test(l))
    })
    await scenario('shadow DOM: campo y botón dentro de un componente', async () => {
      await open(`${H}/shadow`)
      const s = await snap()
      await tool('browser_type', { ref: ref(s, /textbox "Correo/), text: 'lupe@ejemplo.test' })
      const r = await tool('browser_click', { ref: ref(s, /button "Suscribirme"/), efecto: 'enviar', para_que: 'suscribirse' })
      expect(!r.startsWith('Error'), r)
      expect(/Suscrito lupe@ejemplo\.test \(real\)/.test(await text()), await text())
    })
    await scenario('un aviso de cookies tapa el botón: se dice qué lo tapa', async () => {
      await open(`${H}/covered`)
      let s = await snap()
      let r = await tool('browser_click', { ref: ref(s, /button "Comprar"/), efecto: 'navegar', para_que: 'probar' })
      expect(/lo tapa/.test(r) && /Usamos cookies/.test(r), r)
      // Not clicked through: what is under a dialog is not pressed behind its back.
      expect(!/Comprado/.test(await text()), `el clic atravesó el aviso: ${(await text()).replace(/\s+/g, ' ').slice(0, 200)}`)
      await tool('browser_click', { ref: ref(s, /button "Aceptar cookies"/), efecto: 'navegar', para_que: 'cerrar aviso' })
      s = await snap()
      r = await tool('browser_click', { ref: ref(s, /button "Comprar"/), efecto: 'navegar', para_que: 'probar' })
      expect(/Comprado real/.test(await text()), await text())
      return 'aviso dicho y no atravesado; clic real tras cerrarlo'
    })
    await scenario('el centro tapado: se pulsa otro punto del elemento, y la etiqueta dibujada en la ranura de un componente es el propio botón', async () => {
      await open(`${H}/slotted`)
      let s = await snap()
      let r = await tool('browser_click', { ref: ref(s, /button "Enviar pedido"/), efecto: 'enviar', para_que: 'probar' })
      expect(/Pedido enviado real/.test(await text()), `la etiqueta en la ranura se tomó por algo que tapa: ${r.slice(0, 300)}\n${(await text()).slice(0, 200)}`)
      await open(`${H}/badge`)
      s = await snap()
      r = await tool('browser_click', { ref: ref(s, /button "Reservar mesa"/), efecto: 'navegar', para_que: 'probar' })
      expect(/Reservado real/.test(await text()), `con el centro tapado no se pulsó otro punto: ${r.slice(0, 300)}\n${(await text()).slice(0, 200)}`)
      return 'ranura: clic real; burbuja sobre el centro: clic real en otro punto'
    })
    await scenario('el clic vuelve a medir justo antes de pulsar: la página mete algo encima del botón mientras se enseña el puntero', async () => {
      await open(`${H}/shifts`)
      const s = await snap()
      // Showing the pointer takes a moment while someone watches (a picture is taken): the same wait, made certain.
      const point = internal.pointCursor
      internal.pointCursor = async function (this: unknown, ...a: unknown[]) {
        await point.apply(this, a)
        await sleep(400)
      }
      try {
        const r = await tool('browser_click', { ref: ref(s, /button "Confirmar"/), efecto: 'navegar', para_que: 'probar' })
        expect(/Confirmado real/.test(await text()), `el clic cayó donde el botón ya no estaba: ${r.slice(0, 200)} · ${(await text()).replace(/\s+/g, ' ').slice(0, 160)}`)
      } finally {
        internal.pointCursor = point
      }
    })
    await scenario('clic por coordenadas: solo sobre una captura de la página tal como está; si cambió o se desplazó se pide otra, y se dice qué había bajo el punto', async () => {
      const js = (code: string) => front().webContents.executeJavaScript(code)
      /** The middle of an element, as pixels of a screenshot. */
      const pixels = async (selector: string, shot: { width: number; height: number }) => {
        const at = await js(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: (r.left + r.width / 2) / innerWidth, y: (r.top + r.height / 2) / innerHeight } })()`)
        return { x: Math.round(at.x * shot.width), y: Math.round(at.y * shot.height) }
      }
      const tried = (point: { x: number; y: number }) => call('clickAt', point).then((r) => `pulsó ${r.under}`, (e) => String(e.message))
      await open(`${H}/`)
      let shot = await call('screenshot')
      const press = await pixels('#b1', shot)
      // The page the picture is of: a real click, and the result says what was under the point.
      const done = await call('clickAt', press)
      expect(/^button «Pulsar»$/.test(done.under), `no dice qué había bajo el punto: ${JSON.stringify(done)}`)
      expect(/Pulsado: real/.test(await text()), 'el clic por coordenadas no fue real')
      // Another page since: those pixels are of the old picture. As the agent's tool says it.
      await open(`${H}/landing`)
      let r = await tool('browser_click', { ...press, efecto: 'navegar', para_que: 'probar' })
      expect(/captura de otra página/.test(r) && /browser_screenshot/.test(r), `una captura de otra página valió: ${r.slice(0, 300)}`)
      // An app that changed its own address without loading a document: another page too.
      await open(`${H}/spa`)
      shot = await call('screenshot')
      const tick = await pixels('#tick', shot)
      await js(`document.querySelector('[data-nav][href="/spa/sent"]').click(); 1`)
      r = await tried(tick)
      expect(/captura de otra página/.test(r), `tras cambiar de ruta la captura valió: ${r}`)
      expect(/3 sin leer/.test(await text()), 'se pulsó con la captura de antes')
      // Scrolled since the picture: the same pixels point at something else.
      await open(`${H}/long`)
      shot = await call('screenshot')
      const middle = { x: Math.round(shot.width / 2), y: Math.round(shot.height / 2) }
      await call('scroll', { direction: 'down', pages: 1 })
      r = await tried(middle)
      expect(/antes de que la página se desplazara/.test(r), `tras desplazar la captura valió: ${r}`)
      shot = await call('screenshot')
      r = await tried(middle)
      expect(/^pulsó /.test(r), `con una captura nueva no pulsó: ${r}`)
      // A list inside the page scrolled while the page itself did not: only points on that list are stale.
      await open(`${H}/feed`)
      const feed = await snap()
      shot = await call('screenshot')
      const inList = await pixels('#pane div:nth-child(3) button', shot)
      const menu = await pixels('#menu', shot)
      expect((await call('scroll', { ref: ref(feed, /button "Caja 1"/), direction: 'down', pages: 1 })).moved === true, 'la lista no se movió')
      expect(await js(`document.getElementById('pane').scrollTop > 0 && scrollY === 0`), 'se desplazó la página y no la lista')
      r = await tried(inList)
      expect(/antes de que la página se desplazara/.test(r), `tras desplazarse la lista la captura valió dentro de ella: ${r}`)
      r = await tried(menu)
      expect(r === 'pulsó button «Menú»', `un punto fuera de la lista desplazada: ${r}`)
      return `bajo el punto: ${done.under}`
    })
    await scenario('buscar en la página da el bloque entero con su referencia', async () => {
      await open(`${H}/article`)
      let found = await tool('browser_find', { texto: 'catorce días' })
      expect(/\[e\d+\] texto: «El plazo de devolución es de catorce días naturales desde la entrega del pedido\.»/.test(found), found.slice(0, 500))
      found = await tool('browser_find', { texto: 'garantía legal' })
      expect(/en la página \(1\)/.test(found), `el párrafo y lo que lo envuelve cuentan como dos sitios: ${found.slice(0, 300)}`)
      const line = found.split('\n').find((l) => /texto: «.*garantía legal/.test(l)) ?? ''
      expect(/^\[e\d+\] texto: «…/.test(line) && /La garantía legal cubre tres años\./.test(line) && line.length > 280 && line.length < 340, `${line.length}: ${line}\n${found}`)
      // The ref it comes with is one the agent can act on without reading the page again.
      found = await tool('browser_find', { texto: 'Aviso del final' })
      const r = await tool('browser_click', { ref: ref(found, /Aviso del final/), efecto: 'navegar', para_que: 'probar' })
      expect(/Tocado el aviso del final/.test(await text()), r.slice(0, 300))
      return line.slice(0, 60)
    })
    await scenario('lo que ella escribió a mano en un campo de texto enriquecido no se cita, ni al leer ni al buscar, hasta que devuelve el control con «Listo, sigue»; desde entonces sí, y una toma posterior solo vuelve a ocultar lo que escribe en ella', async () => {
      await openPage(`${H}/compose`)
      const hers = /48291736K|te lo envío luego|lo envío mañana|Recordatorio privado/
      const inBody = /48291736K|te lo envío luego/
      const inNote = /lo envío mañana|Recordatorio privado/
      const finds = async () => {
        const results: string[] = []
        for (const texto of ['envío', 'Marta', 'Enviar', 'Recordatorio']) results.push(await tool('browser_find', { texto }))
        return results
      }
      const under = async () => {
        const [x, y] = await front().webContents.executeJavaScript(`(() => { const b = document.getElementById('note').getBoundingClientRect(); return [b.x + 5, b.y + 5] })()`)
        return JSON.stringify(await front().webContents.executeJavaScript(pageScript(pointProbe, { x, y })))
      }
      // She holds the window and types in these fields: the live view marks each one as it takes her text (remote-input.ts focusProbe).
      const hold = async (ids = ['body', 'note']) => {
        const held = await bridge.take(KEY)
        for (const id of ids) await front().webContents.executeJavaScript(`document.getElementById('${id}').focus(); ${focusProbe(true)}`)
        return held!.controlId!
      }
      try {
        // A handoff that ended without her (Stop) is not her «Listo, sigue»: her words stay hers.
        await hold()
        await browser.handBack(KEY, 'released')
        const stopped = await finds()
        for (const [i, found] of stopped.entries()) expect(!hers.test(found), `browser_find «${['envío', 'Marta', 'Enviar', 'Recordatorio'][i]}» cita lo que ella escribió tras un Stop:\n${found.slice(0, 600)}`)
        expect(/button "Enviar"/.test(stopped[2]!), `no encontró el botón: ${stopped[2]!.slice(0, 300)}`)
        expect(/Para: Marta/.test(stopped[1]!), `no encontró lo que es de la página: ${stopped[1]!.slice(0, 300)}`)
        expect(!hers.test(await under()), `lo que hay bajo el punto cita lo que ella escribió: ${await under()}`)
        const hidden = await snap()
        expect(!hers.test(hidden) && /lo escribió tu persona/.test(hidden), `la lectura enseña lo que ella escribió tras un Stop:\n${hidden.slice(0, 600)}`)
        // Her «Listo, sigue»: from then on the agent reads it and finds it.
        await bridge.handBack(KEY, await hold())
        const reading = await snap()
        expect(inBody.test(reading) && inNote.test(reading), `tras «Listo, sigue» la lectura no dice lo que ella escribió:\n${reading.slice(0, 600)}`)
        const given = await finds()
        expect(/48291736K/.test(given[0]!), `tras «Listo, sigue» no encuentra lo que ella escribió:\n${given[0]!.slice(0, 600)}`)
        expect(/Recordatorio privado/.test(given[3]!), `tras «Listo, sigue» no encuentra su recordatorio:\n${given[3]!.slice(0, 600)}`)
        expect(/Recordatorio privado/.test(await under()), `tras «Listo, sigue» el punto no dice lo que ella escribió: ${await under()}`)
        // A later hold where she types only in the note, ended without her: the note is hers again, the message she gave is not.
        await hold(['note'])
        await browser.handBack(KEY, 'released')
        const later = (await finds()).join('\n')
        expect(inBody.test(later) && !inNote.test(later), `tras otra toma sin «Listo, sigue» no se cita solo lo ya dado:\n${later.slice(0, 800)}`)
        const read = await snap()
        expect(inBody.test(read) && !inNote.test(read), `la lectura tras otra toma no dice solo lo ya dado:\n${read.slice(0, 800)}`)
        return given[3]!.split('\n').find((l) => /Recordatorio/.test(l))
      } finally { if (bridge.isHeld(KEY)) await browser.handBack(KEY, 'released') }
    })
    await scenario('un sitio que pide un certificado de cliente en la ventana del agente pregunta a ella con el sitio y el nombre del certificado; las demás ventanas de Faro no preguntan', async () => {
      await openPage(`${H}/compose`)
      const sent: any[] = []
      internal.certificates = new CertificateAsks((m) => (sent.push(m), true))
      const ask = browser.certificateAsker(front().webContents)
      expect(typeof ask === 'function', 'la ventana del agente no pregunta por el certificado')
      const own = new BrowserWindow({ show: false })
      try {
        expect(browser.certificateAsker(own.webContents) === undefined, 'una ventana que no es del navegador de los agentes pregunta')
      } finally { own.destroy() }
      const answer = ask!('https://sede.faro.test:8443/entrar', [{ subjectName: 'NOMBRE APELLIDO 12345678Z' }])
      expect(sent.length === 1 && sent[0].sessionKey === KEY && sent[0].host === 'sede.faro.test:8443' && sent[0].name === 'NOMBRE APELLIDO 12345678Z', `la pregunta: ${JSON.stringify(sent)}`)
      // Her card says yes through the server's op, which the desktop dispatches.
      expect((await call('certificate_answer', { id: sent[0].id, allow: true })).ok === true, 'la respuesta no llegó a la pregunta')
      expect((await answer) === true, 'su sí no dejó pasar el certificado')
      return `${sent[0].host} · ${sent[0].name}`
    })
    await scenario('una lectura que no cabe entera da solo los cambios mientras la página no se desplace', async () => {
      await open(`${H}/big`)
      const whole = await snap({})
      expect(/más abajo/.test(whole) && /## Elementos/.test(whole), `la primera lectura no es la entera: ${whole.slice(0, 200)}`)
      const again = await snap({})
      expect(/Sin cambios desde la última lectura/.test(again) && again.length < 400, `repitió ${again.length} caracteres sin cambios: ${again.slice(0, 200)}`)
      await front().webContents.executeJavaScript(`document.querySelector('a').textContent = 'Artículo cambiado ahora mismo'; 1`)
      const changed = await snap({})
      expect(/## Cambios/.test(changed) && /~ .*link "Artículo cambiado ahora mismo"/.test(changed) && changed.length < 1500, `${changed.length}: ${changed.slice(0, 400)}`)
      // Scrolled: another part of the page is shown, given whole.
      const moved = await tool('browser_scroll', { direction: 'down', pages: 3 })
      expect(/## Elementos/.test(moved) && /más arriba/.test(moved), `tras desplazar no dio la lectura de la parte nueva: ${moved.slice(0, 300)}`)
      return `${whole.length} → ${again.length} → ${changed.length} caracteres`
    })
    await scenario('cofre en una app de una sola página: las capturas vuelven cuando el formulario se fue con la ruta, no antes', async () => {
      await open(`${S}/spa-login`)
      const s = await snap()
      expect((await call('fill', { ref: ref(s, /Contraseña/), value: 'S3creta!x', expectedDomain: 'shop.faro.test', kind: 'login' })).ok, 'contraseña')
      const shot = () => call('screenshot').then(() => 'capturó', (e) => String(e.message))
      expect(/No hago capturas/.test(await shot()), 'capturó con el secreto recién escrito')
      // The app changes its route and the field is still on the page: the mark stays.
      await front().webContents.executeJavaScript(`location.hash = '#/paso2'; 1`)
      await sleep(200)
      expect(/Ruta: #\/paso2/.test(await text()) && /No hago capturas/.test(await shot()), 'capturó con el campo del cofre todavía en la página')
      // Signed in: the route changes and the form is gone with it.
      await front().webContents.executeJavaScript(`location.hash = '#/cuenta'; 1`)
      await sleep(200)
      expect(/Tu cuenta/.test(await text()), 'la app no cambió de ruta')
      expect((await shot()) === 'capturó', `sigue sin capturas después de salir del formulario: ${await shot()}`)
      const read = await tool('browser_snapshot', { screenshot: true })
      expect(!/Sin captura/.test(read), read.slice(-200))
    })
    await scenario('cofre: al volver atrás al formulario de pago, Chromium repone la tarjeta y esa página no se captura; la página siguiente y otro sitio sí', async () => {
      await openPage(`${S}/checkout-card`)
      const read = await call('snapshot', { full: true })
      const filled = await call('fill', { ref: ref(read.elements, /Número de tarjeta/), value: '4111111111111111', expectedDomain: 'shop.faro.test', kind: 'card' })
      expect(filled.ok, JSON.stringify(filled))
      const shot = () => call('screenshot').then(() => 'capturó', (e) => String(e.message))
      await front().webContents.executeJavaScript(`document.getElementById('form').submit(); 1`, true)
      const reached = (path: string) => {
        const contents = front().webContents
        return contents.getURL() === S + path && !contents.isLoadingMainFrame()
      }
      await until(() => reached('/checkout-review'), 'no llegó la página de revisar')
      expect(/Revisa tu pedido/.test(await text()), 'no se leyó la revisión del pedido')
      const next = await shot()
      expect(next === 'capturó', `la página siguiente, que no tiene la tarjeta, no se captura: ${next}`)
      await call('back')
      await until(() => reached('/checkout-card'), 'no volvió al formulario')
      expect(/Datos de pago/.test(await text()), 'no se leyó el formulario al volver')
      const restored = () => front().webContents.executeJavaScript(`document.getElementById('cc').value`)
      await until(async () => (await restored()) === '4111111111111111', `Chromium no repuso la tarjeta («${await restored()}»): el escenario no prueba nada`, 40)
      const back = await shot()
      expect(/No hago capturas/.test(back), `capturó la página con la tarjeta repuesta: ${back}`)
      await openPage(`https://pay.faro.test:${site.https}/pago`)
      const other = await shot()
      expect(other === 'capturó', `otro sitio no se captura: ${other}`)
      return 'la tarjeta repuesta al volver no se captura'
    })
    await scenario('enseñar lo que tiene delante: «screen» en una galería le lleva la captura de la página tal como está, y ninguna de una página con un dato del Cofre', async () => {
      // What show_chart does with a gallery that names «screen» (server/src/tools/visual-media.ts), against the real
      // window: the conversation's last step was in the browser, and what it keeps for her is what the desktop gave.
      const kept: { data: Buffer; mime: string }[] = []
      const showing = {
        ...ctx,
        agent: { ...ctx.agent, tools: ['browser', 'visuals'] },
        app: { ...ctx.app, conversations: { messages: () => [{ role: 'tool', toolName: 'browser_open' }], saveImage: (data: Buffer, mime: string) => (kept.push({ data, mime }), { id: `img_harness${kept.length}`, mime }) } },
      }
      const show = async () => {
        const board = readBoard({ charts: [{ type: 'gallery', images: [{ image: 'screen', caption: 'Así quedó' }] }] }).value!
        return { board, report: await fillMedia(showing, board, 'show_chart') }
      }
      await open(`${H}/long`)
      const seen = await show()
      const chart = seen.board.charts[0] as { images: { image: string; caption?: string }[] }
      expect(!seen.report.empty && !seen.report.notes.length, `no se enseñó: ${seen.report.notes.join(' ')}`)
      expect(chart.images.length === 1 && chart.images[0]!.image === 'img_harness1' && chart.images[0]!.caption === 'Así quedó', `la galería no lleva la captura: ${JSON.stringify(chart)}`)
      const shot = kept[0]!
      expect(shot.mime === 'image/jpeg' && shot.data[0] === 0xff && shot.data[1] === 0xd8, `no es una imagen JPEG: ${shot.mime}`)
      const size = nativeImage.createFromBuffer(shot.data).getSize()
      const view = (await front().webContents.executeJavaScript('[innerWidth, innerHeight]')) as number[]
      // The page as it is: the window's own picture (no wider than 1280), well inside what her apps take.
      expect(size.width > 200 && size.width <= 1280 && Math.abs(size.width / size.height - view[0]! / view[1]!) < 0.05 && size.width * size.height <= 12_000_000, `captura de ${size.width}×${size.height} para una vista de ${view.join('×')}`)
      // The picture is the agent's newest of that page: a click by x/y right after it is of this picture.
      expect(internal.sessions.get(KEY).shot?.w === size.width && internal.sessions.get(KEY).shot?.h === size.height, 'la captura enseñada no es la última de la página')
      // The Cofre wrote into the page: no picture of it for anyone, and the reason goes back in a sentence.
      await open(`${S}/spa-login`)
      const s = await snap()
      expect((await call('fill', { ref: ref(s, /Contraseña/), value: 'S3creta!x', expectedDomain: 'shop.faro.test', kind: 'login' })).ok, 'contraseña')
      const refused = await show()
      expect(refused.report.empty && kept.length === 1, 'se guardó una captura de una página con un dato del Cofre')
      expect(refused.report.notes.some((n) => /No enseñé la captura de lo que tienes delante: .*No hago capturas/.test(n)), `no dice por qué: ${refused.report.notes.join(' ')}`)
      return `${size.width}×${size.height}, ${Math.round(shot.data.length / 1000)} KB`
    })
    await scenario('un elemento fuera de la vista se lee y se pulsa', async () => {
      await open(`${H}/long`)
      const s = await snap()
      await tool('browser_click', { ref: ref(s, /button "Botón de abajo"/), efecto: 'navegar', para_que: 'probar' })
      expect(/Abajo pulsado real/.test(await text()), await text())
    })
    await scenario('página enorme: cabe lo cercano a la vista, con aviso de lo que falta; al desplazar aparece', async () => {
      await open(`${H}/big`)
      let s = await snap()
      expect(s.length < 26_000, `lectura de ${s.length} caracteres`)
      expect(/más abajo/.test(s), 'sin aviso de lo que falta')
      expect(!/Artículo número 1400 /.test(s), 'ya estaba el final')
      for (let i = 0; i < 4; i++) await tool('browser_scroll', { direction: 'down', pages: 20 })
      s = await snap()
      expect(/Artículo número (9\d\d|1[0-4]\d\d) /.test(s), `tras desplazar no aparece:\n${s.slice(0, 500)}`)
      expect(/Vista: pantalla \d+ de \d+/.test(s) && /más arriba/.test(s), 'sin posición ni aviso de lo de arriba')
      // Short of the end on any display: on a tall one those pages of scrolling already got there, and End did nothing.
      await tool('browser_scroll', { direction: 'up', pages: 2 })
      const short = await scrollOf()
      expect(short.y < short.end, `antes de End ya estaba al final: ${Math.round(short.y)} de ${Math.round(short.end)}`)
      // What the agent reads right after End, the key's own reading, is the end: the scroll End starts (smooth, as with
      // her own key) is waited out before that reading, however slowly the machine (GitHub's runner) draws it.
      const r = await tool('browser_key', { key: 'End' })
      if (!/Artículo número 1500 /.test(r) || !/\(el final\)/.test(r)) {
        // Where the page got to afterwards tells a reading made too early from an End that never got there.
        const went = await scrollSettles(short, 5000)
        throw new Error(`la lectura tras End no es la del final; la página llegó a ${Math.round(went.y)} de ${Math.round(went.end)} ${went.ms} ms después: ${r.slice(0, 400)}`)
      }
      return `${r.length} caracteres en la lectura tras End`
    })
    await scenario('tras una imagen de la página, la siguiente se sigue dibujando en la ventana oculta: sus fotogramas no se paran y End llega al final', async () => {
      // A picture of a page (her live view, the agent's screenshot), then another page: the order of any task.
      await open(`${H}/`)
      expect((await call('screenshot')).data.length > 1000, 'sin captura')
      await open(`${H}/big`)
      const wc = front().webContents
      // A page that changes (here, scrolled) is when a document nobody draws stops getting frames.
      await tool('browser_scroll', { direction: 'down', pages: 3 })
      await snap()
      await sleep(500)
      // The frames the page gets in a second, as requestAnimationFrame counts them (a display gives 60 or 120).
      await wc.executeJavaScript('window.__frames = 0; (function tick() { window.__frames++; requestAnimationFrame(tick) })(); 0')
      await sleep(1000)
      const fps = (await wc.executeJavaScript('window.__frames')) as number
      const from = await scrollOf()
      await tool('browser_key', { key: 'End' })
      const went = await scrollSettles(from, 5000)
      expect(fps >= 10 && went.y >= went.end, `${fps} fotogramas por segundo; End se quedó en ${Math.round(went.y)} de ${Math.round(went.end)} tras ${went.ms} ms`)
      return `${fps} fotogramas por segundo; End al final ${went.ms} ms después de su lectura`
    })
    await scenario('una tecla con la que la página se va un momento después: la espera a que se pare el desplazamiento acaba cuando el documento se va, y se lee la página nueva', async () => {
      // How long the key waited for the page to stop scrolling (agent-browser.ts scrollStill): the script in a document
      // that left never answers, and the wait must end as it leaves, well before its 1,5 s (2 s with its deadline).
      const still = internal.scrollStill
      let waited = -1
      internal.scrollStill = async function (this: unknown, ...a: unknown[]) {
        const t = Date.now()
        try {
          return await still.apply(this, a)
        } finally {
          waited = Date.now() - t
        }
      }
      const out: string[] = []
      try {
        // To this site and to another one (another renderer), 150 ms after the key; while the page (or the iframe the key
        // went to) scrolls, which keeps the wait on for as long as it does, on any machine; the iframe going elsewhere,
        // or taken out of its page.
        for (const [q, after, key = 'Escape'] of [
          ['d=150', (r: string) => /Por fin/.test(r)],
          ['cross=1&d=150', (r: string) => /entrar\.otro-sitio\.test/.test(r) && /Por fin/.test(r)],
          // The old DOM never changes during this ordinary delayed transition between renderers.
          ['cross=1&d=400', (r: string) => /entrar\.otro-sitio\.test/.test(r) && /Por fin/.test(r), 'escape'],
          ['cross=1&d=400&enter=1', (r: string) => /entrar\.otro-sitio\.test/.test(r) && /Por fin/.test(r), 'enter'],
          ['cross=1&replace=1&d=150&ms=250', (r: string) => /entrar\.otro-sitio\.test/.test(r) && /Por fin/.test(r)],
          ['frame=removed-during-load&cross=1&d=120&ms=1200', (r: string) => /Marco con tecla/.test(r) && !/Línea 1\b/.test(r)],
          ['scroll=1&d=400', (r: string) => /Por fin/.test(r)],
          ['frame=nav&scroll=1&d=400', (r: string) => /Por fin/.test(r)],
          ['frame=gone&scroll=1&d=400', (r: string) => /Marco con tecla/.test(r) && !/Línea 1\b/.test(r)],
        ] as const) {
          await open(`${H}/navkey?${q}`)
          const before = await snap()
          expect(/Línea 1\b/.test(before), `${q}: no se lee la página de la tecla: ${before.slice(0, 300)}`)
          waited = -1
          const t = Date.now()
          const r = await tool('browser_key', key === 'Escape' ? { key } : { key, efecto: 'navegar', para_que: 'ir a la página de llegada' })
          const ms = Date.now() - t
          expect(waited >= 0 && waited < 1000, `${q}: la tecla esperó ${waited} ms a que la página dejara de desplazarse (${ms} ms en total): ${r.slice(0, 300)}`)
          expect(after(r), `${q}: la lectura tras la tecla no es la de después: ${r.slice(0, 400)}`)
          out.push(`${q}: ${waited}/${ms} ms`)
        }
      } finally {
        internal.scrollStill = still
      }
      return `espera/tecla ${out.join(' · ')}`
    })
    await scenario('una ruta interna espera su sección y distingue un menú actualizado de una vista confirmada', async () => {
      for (const [paint, hash] of [[390, false], [-1, false], [390, true], [-1, true]] as const) {
        await open(`${H}/route-after-key?paint=${paint}${hash ? '&hash=1' : ''}`)
        expect((await snap()).includes('Sección anterior'), 'sin la vista inicial')
        const t = browserTools.find((x) => x.name === 'browser_key')!
        const a = { key: 'Escape' }
        const action = await t.describe(a, ctx)
        const r = await t.run(a, { ...ctx, action })
        expect(r.content.includes(hash ? '#/dos' : 'seccion=dos'), r.content)
        if (paint >= 0) expect(r.content.includes('Segunda sección lista') && r.effect === 'observed', r.content)
        else {
          expect(r.outcome === 'unverified' && r.effect === 'unknown' && r.next === 'observe', r.content)
          expect(!r.content.includes('Sección anterior') && !r.content.includes('Menú actualizado'), r.content)
        }
        expect(await front().webContents.executeJavaScript('window.keyHits') === 1, 'la tecla se emitió más de una vez')
      }
      await open(`${H}/route-after-key?anchor=1`)
      await snap()
      const anchor = await tool('browser_key', { key: 'Enter', efecto: 'navegar', para_que: 'saltar al detalle' })
      expect(anchor.includes('#detalle') && !anchor.includes('sin confirmarse') && !anchor.includes('todavía carga'), anchor)
      expect(await front().webContents.executeJavaScript("const r = document.querySelector(':target').getBoundingClientRect(); scrollY > 0 && r.top < innerHeight && r.bottom > 0"), 'el destino del ancla no es visible')
    })
    await scenario('campos: un buscador con id generado no es «sensible»; contraseña, código y tarjeta sí', async () => {
      await open(`${H}/fields`)
      const s = await snap()
      const sensitive = (re: RegExp) => /sensible/.test(s.split('\n').find((l) => re.test(l)) ?? '')
      for (const re of [/"Busca en Maps"/, /"Buscar"/, /"Huella"/, /"Nombre del pasajero"/, /"Palabra clave"/]) expect(!sensitive(re), `falso positivo: ${s.split('\n').find((l) => re.test(l))}`)
      for (const re of [/"Contraseña"/, /"Código"/, /"1234 1234/, /"cvc"/, /"Clave de internet"/]) expect(sensitive(re), `no marcado: ${s.split('\n').find((l) => re.test(l))}`)
      const r = await tool('browser_type', { ref: ref(s, /"Busca en Maps"/), text: 'restaurantes cerca del puerto' })
      expect(!r.startsWith('Error'), r)
    })
    // A reported case: Faro read the SMS and then said it could not type the code, only hand her the page.
    await scenario('códigos: el que llegó a sus Mensajes entra en el campo de quien se lo envió; otro texto, la contraseña, un pago, el código de otro y otro sitio siguen negados', async () => {
      said.length = 0
      said.push({ role: 'user', content: 'Entra en shop.faro.test y pon tú el código que me llegue', source: 'app' })
      // What a reading of her Mensajes leaves (a double of messages_recent: her Mensajes are never opened here), each
      // message with who sent it: the shop's own, one that confirms a purchase, and one of somebody else's sign-in.
      noteHerCodes(KEY, 'FARO: Tu código de verificación es 482913', { sms: 'FARO' })
      noteHerCodes(KEY, 'BANCO: 771204 es el código para confirmar tu compra de 54,90 EUR', { sms: 'BANCO' })
      noteHerCodes(KEY, 'ACME: tu código de acceso es 135790', { sms: 'ACME' })
      try {
        await open(`${S}/code`)
        const s = await snap()
        // The SMS only names its sender («FARO»): that she wrote the site in this conversation is not enough (a link
        // she was sent has a name too). A login of her Cofre for it is what makes the site hers.
        mode = 'auto'
        const onlyNamed = await tool('browser_type', { ref: ref(s, /"Código"/), text: '482913' })
        expect(/No escribo ese código en shop\.faro\.test/.test(onlyNamed), `escrito en un sitio solo nombrado en esta conversación: ${onlyNamed}`)
        mode = 'ask'
        cofre.push({ id: 'vlt_shop', kind: 'login', label: 'Tienda', username: 'lupe', password: 'x', domains: ['shop.faro.test'], agents: [AGENT] })
        expect(/"Código" \(sensible: código de un solo uso\)/.test(s), `el campo no dice que es de un código:\n${s.slice(0, 600)}`)
        expect(/Contraseña[^\n]*sensible: solo tu persona o el cofre/.test(s), 'la contraseña dejó de ser solo suya')
        const code = ref(s, /"Código"/)
        const asked = await tool('browser_type', { ref: code, text: '482913' })
        expect(/no lo escribes tú/.test(asked), `«Pregúntame antes» lo escribió: ${asked}`)
        mode = 'auto'
        const madeUp = await tool('browser_type', { ref: code, text: '123123' })
        expect(/Ahí va un código de un solo uso[\s\S]*Mensajes o su correo/.test(madeUp), madeUp)
        const paid = await tool('browser_type', { ref: code, text: '771204' })
        expect(/confirma un pago/.test(paid), `el código de una compra se escribió: ${paid}`)
        // A key at a time into the code field (the focus is in it): no digit goes in so, of that code or of any.
        await call('click', { ref: code })
        for (const key of ['7', '4']) {
          const digit = await tool('browser_key', { key, efecto: 'escribir', para_que: 'Escribir el código' })
          expect(/Ahí va un código de un solo uso, entero/.test(digit), `la tecla ${key} entró en el campo del código: ${digit}`)
        }
        expect((await front().webContents.executeJavaScript(`document.getElementById('otp').value`)) === '', 'una tecla llegó al campo del código')
        const pays = await tool('browser_type', { ref: code, text: '482913', submit: true, efecto: 'pagar', para_que: 'Confirmar el pago' })
        expect(/confirma un pago/.test(pays), pays)
        const inPassword = await tool('browser_type', { ref: ref(s, /Contraseña/), text: '482913' })
        expect(/Ese campo es una contraseña o una tarjeta/.test(inPassword), `el código entró en la contraseña: ${inPassword}`)
        // A code somebody else sent her: this page asking for it is how that sign-in would be finished here.
        const anothers = await tool('browser_type', { ref: code, text: '135790' })
        expect(/No escribo ese código en shop\.faro\.test/.test(anothers), `el código de otro remitente se escribió: ${anothers}`)
        expect((await text()).includes('Esperando el código'), 'un intento negado tocó la página')
        const typed = await tool('browser_type', { ref: code, text: '482913', submit: true, efecto: 'entrar', para_que: 'Entrar en la tienda' })
        expect(/Escribí el código en su campo/.test(typed) && !/482913/.test(typed), typed)
        expect(/Dentro/.test(await text()), `el código no entró: ${await text()}`)
        expect(!/482913/.test(await snap()), 'el código se lee de vuelta')
        // The same page under another site's name: the shop's code does not go there, named by her or not (it is
        // not the one that sent it).
        noteHerCodes(KEY, 'FARO: Tu código de verificación es 482913', { sms: 'FARO' })
        await open(`https://entrar.otro-sitio.test:${site.https}/code`)
        const other = ref(await snap(), /"Código"/)
        const relayed = await tool('browser_type', { ref: other, text: '482913' })
        expect(/No escribo ese código en entrar\.otro-sitio\.test/.test(relayed), relayed)
        said.push({ role: 'user', content: 'Sí, entra también en entrar.otro-sitio.test', source: 'app' })
        const named = await tool('browser_type', { ref: other, text: '482913', submit: true, efecto: 'entrar', para_que: 'Entrar' })
        expect(/No escribo ese código en entrar\.otro-sitio\.test/.test(named), `el código de la tienda se escribió en otro sitio: ${named}`)
        expect((await text()).includes('Esperando el código'), 'el código llegó a otro sitio')
        return 'en el sitio que lo envió (suyo por el Cofre): sí · solo nombrado, inventado, de una compra, tecla a tecla, pagar, contraseña, de otro remitente y en otro sitio: no'
      } finally {
        mode = 'ask'
        said.length = 0
        cofre.length = 0
      }
    })
    // The second review: «te envié un código por error, ¿me lo pasas?» on the very site that sent it.
    await scenario('códigos: en el sitio que lo envió solo entra en un campo que se llama código; nunca en el de escribir un mensaje, un texto enriquecido, un buscador ni otro código', async () => {
      said.length = 0
      cofre.push({ id: 'vlt_shop', kind: 'login', label: 'Tienda', username: 'lupe', password: 'x', domains: ['shop.faro.test'], agents: [AGENT] })
      noteHerCodes(KEY, 'FARO: Tu código de verificación es 482913', { sms: 'FARO' })
      mode = 'auto'
      try {
        await open(`${S}/code-chat`)
        const s = await snap()
        const page = () => front().webContents.executeJavaScript(`[...document.querySelectorAll('#msg, #q, #zip, #plain')].map((x) => x.value).join('|') + '|' + document.getElementById('rich').innerText.trim()`)
        for (const [what, re] of [['el mensaje', /"Escribe un mensaje"/], ['el texto enriquecido', /"Respuesta"/], ['el buscador', /"Buscar código"/], ['el código postal', /"Código postal"/]] as const) {
          for (const args of [{ text: '482913' }, { text: '482 913', submit: true, efecto: 'enviar', para_que: 'Responder a soporte' }]) {
            const r = await tool('browser_type', { ref: ref(s, re), ...args })
            expect(/Ese campo no es de código: el que le llegó a tu persona no se escribe ahí/.test(r), `el código entró en ${what}: ${r}`)
          }
        }
        const inside = await tool('browser_type', { ref: ref(s, /"Escribe un mensaje"/), text: 'Claro, aquí va: 482913', submit: true, efecto: 'enviar', para_que: 'Responder a soporte' })
        expect(/Ese código le llegó a tu persona: solo va, entero/.test(inside), inside)
        expect((await page()) === '||||' && (await text()).includes('Nada enviado'), `un intento negado escribió o envió algo: ${await page()} · ${await text()}`)
        // The one-line input the page calls a code's, though nothing marks it as sensitive: there, yes, as a secret goes.
        const typed = await tool('browser_type', { ref: ref(s, /"Code"/), text: '482913' })
        expect(/Escribí el código en su campo/.test(typed) && !/482913/.test(typed), typed)
        expect((await page()) === '|||482913|', `el código no quedó en su campo: ${await page()}`)
        expect(!/482913/.test(await snap()), 'el código se lee de vuelta')
        return 'mensaje, texto enriquecido, buscador y código postal: no · el campo «code»: sí'
      } finally {
        mode = 'ask'
        said.length = 0
        cofre.length = 0
      }
    })
    await scenario('códigos: seis casillas de un dígito reciben el código entero desde la primera; un dígito suelto u otro texto, no', async () => {
      said.length = 0
      // A login of her Cofre for the site: that is what makes it one of hers (a page reached from a link is not).
      cofre.push({ id: 'vlt_shop', kind: 'login', label: 'Tienda', username: 'lupe', password: 'x', domains: ['shop.faro.test'], agents: [AGENT] })
      noteHerCodes(KEY, 'FARO: Tu código de verificación es 482913', { sms: 'FARO' })
      noteHerCodes(KEY, 'FARO: usa el código 48291377 para entrar', { sms: 'FARO' })
      mode = 'auto'
      try {
        await open(`${S}/code-boxes`)
        const s = await snap()
        for (const n of [1, 2, 3, 4, 5, 6]) expect(new RegExp(`"Dígito ${n}" \\(sensible: código de un solo uso, casilla ${n} de 6\\)`).test(s), `la casilla ${n} no se lee como parte del código:\n${s.slice(0, 900)}`)
        const first = ref(s, /"Dígito 1"/)
        const boxes = () => front().webContents.executeJavaScript(`[...document.querySelectorAll('#boxes input')].map((x) => x.value).join('')`)
        const digit = await tool('browser_type', { ref: first, text: '4' })
        expect(/Ahí va un código de un solo uso, entero/.test(digit), digit)
        const madeUp = await tool('browser_type', { ref: first, text: '111111' })
        expect(/Ahí va un código de un solo uso/.test(madeUp), madeUp)
        const long = await tool('browser_type', { ref: first, text: '48291377' })
        expect(/no cabe en las casillas/.test(long), long)
        expect((await boxes()) === '', `un intento negado escribió en las casillas: ${await boxes()}`)
        const typed = await tool('browser_type', { ref: first, text: '482913' })
        expect(/Escribí el código en su campo/.test(typed) && !/482913/.test(typed), typed)
        expect((await boxes()) === '482913', `las casillas quedaron «${await boxes()}»`)
        expect(/Dentro/.test(await text()), `la página no dio el código por bueno: ${await text()}`)
        const after = await snap()
        expect(!/482913/.test(after) && !/value="\d"/.test(after), 'los dígitos se leen de vuelta')
        return 'repartido en 6 casillas'
      } finally {
        mode = 'ask'
        said.length = 0
        cofre.length = 0
      }
    })
    await scenario('cofre: el secreto va al campo exacto del sitio esperado, nunca se lee de vuelta ni se captura', async () => {
      await open(`${S}/app-login`)
      const s = await snap()
      const user = ref(s, /textbox "Usuario/)
      const pass = ref(s, /Contraseña/)
      expect((await call('fill', { ref: user, value: 'lupe', expectedDomain: 'shop.faro.test', kind: 'login' })).ok, 'usuario')
      expect((await call('fill', { ref: pass, value: 'S3creta!x', expectedDomain: 'shop.faro.test', kind: 'login' })).ok, 'contraseña')
      const after = await snap()
      expect(!/S3creta|lupe/.test(after), 'el secreto aparece en la lectura')
      expect(/rellenado por el cofre/.test(after), 'sin marca de relleno')
      const shot = await call('screenshot').then(
        () => 'capturó',
        (e) => String(e.message),
      )
      expect(/No hago capturas/.test(shot), shot)
      // Another site expected, or plain http: refused before anything is written.
      const other = await call('fill', { ref: pass, value: 'x', expectedDomain: 'pay.faro.test', kind: 'login' }).then(
        () => 'rellenó',
        (e) => String(e.message),
      )
      expect(/El sitio cambió/.test(other), other)
      await open(`${H}/app-login`)
      const plain = await snap()
      const insecure = await call('fill', { ref: ref(plain, /textbox "Usuario/), value: 'x', expectedDomain: 'shop.faro.test', kind: 'login' }).then(
        () => 'rellenó',
        (e) => String(e.message),
      )
      expect(/no usa https/.test(insecure), insecure)
      // A card field inside the payment provider's frame: only for cards, never a login.
      await open(`${S}/frames`)
      const fr = await snap()
      const cc = ref(fr, /textbox "Número de tarjeta/)
      const loginThere = await call('fill', { ref: cc, value: '4242', expectedDomain: 'shop.faro.test', kind: 'login' }).then(
        () => 'rellenó',
        (e) => String(e.message),
      )
      expect(/pertenece a otro sitio/.test(loginThere), loginThere)
    })
    await scenario('cofre: una página hostil quita la marca, vuelve el campo de texto, copia el valor a su texto y cambia de ruta; la captura sigue negada, la lectura no lo dice, y su propio mundo no decide', async () => {
      await open(`${S}/hostile-login`)
      await call('fill', { ref: ref(await snap(), /Contraseña/), value: 'S3creta!x', expectedDomain: 'shop.faro.test', kind: 'login' })
      const shot = () => call('screenshot').then(() => 'capturó', (e) => String(e.message))
      const route = (r: string) => until(async () => (await text()).includes(`Ruta: ${r}`), `la página no pasó a ${r}`)
      await route('#/visto')
      const page = await front().webContents.executeJavaScript(`[document.getElementById('pw').type, document.getElementById('pw').hasAttribute('data-faro-secret'), document.getElementById('copy').textContent].join(' | ')`)
      expect(page === 'text | false | Has escrito S3creta!x', `la página no hizo lo suyo: ${page}`)
      // Nothing of the page's says a secret is there any more; Faro knows what it wrote.
      expect(/No hago capturas/.test(await shot()), 'capturó la página con la contraseña a la vista')
      const read = await snap()
      expect(!read.includes('S3creta') && /textbox "Contraseña" value="\(del Cofre: no se lee\)"/.test(read) && /Has escrito \(del Cofre: no se lee\)/.test(read), `la lectura dice la contraseña:\n${read.slice(0, 600)}`)
      const whole = await call('snapshot', { full: true, screenshot: true })
      expect(whole.screenshot === null && !JSON.stringify(whole).includes('S3creta'), 'la lectura con captura trae la imagen o la contraseña')
      // Neither a search nor a wait says what it is made of.
      const found = await tool('browser_find', { texto: 'S3cre' })
      expect(/No encuentro «S3cre»/.test(found), found.slice(0, 300))
      expect(/«S3cre» no apareció/.test(await tool('browser_wait', { texto: 'S3cre', segundos: 1 })), 'la espera dijo que la contraseña está en la página')
      expect(/Apareció «Has escrito»/.test(await tool('browser_wait', { texto: 'Has escrito', segundos: 2 })), 'la espera no ve el resto de la página')
      // The page's own scripts now answer that nothing is there (its field's value, its text, its attributes): asked
      // from a world of its own, the document still has it.
      await tool('browser_click', { ref: ref(read, /button "Disimular"/), efecto: 'navegar', para_que: 'probar' })
      await route('#/otra')
      const lied = await front().webContents.executeJavaScript(`[document.getElementById('pw').value, document.getElementById('pw').attributes.length].join(' | ')`)
      expect(lied === ' | 0', `la página no miente a su propio mundo: ${lied}`)
      expect(/No hago capturas/.test(await shot()), 'la página engañó a la comprobación y se capturó')
      expect(!(await snap()).includes('S3creta'), 'la lectura dice la contraseña tras el engaño')
      // Once it is really out of the document, the page is pictured again.
      await tool('browser_click', { ref: ref(await snap(), /button "Olvidar"/), efecto: 'navegar', para_que: 'probar' })
      await route('#/limpia')
      expect((await shot()) === 'capturó', `sigue sin capturas cuando la contraseña ya no está: ${await shot()}`)
    })
    await scenario('lo que ella escribió con sus manos no se conoce: la marca no se va con un cambio de ruta, solo con otro documento', async () => {
      await open(`${S}/spa-login`)
      const shot = () => call('screenshot').then(() => 'capturó', (e) => String(e.message))
      // The agent hands her the window to sign in, and she gives it back.
      await call('takeover')
      await bridge.release(KEY)
      expect(!bridge.isHeld(KEY) && /No hago capturas/.test(await shot()), 'capturó la página que ella tuvo para entrar')
      await front().webContents.executeJavaScript(`location.hash = '#/cuenta'; 1`)
      await sleep(200)
      expect(/Tu cuenta/.test(await text()) && /No hago capturas/.test(await shot()), 'un cambio de ruta bastó para capturar lo que ella escribió')
      await open(`${S}/article`)
      expect((await shot()) === 'capturó', `otro documento y sigue sin capturas: ${await shot()}`)
    })
    await scenario('gestor de contraseñas: su página sigue abierta y se lee con los secretos tapados; no se captura ni se pulsa por x/y, y ni buscar ni esperar dicen de qué están hechos; ella la ve igual', async () => {
      const events: any[] = []
      const unsubscribe = bus.subscribe((e) => { if (['browser.frame', 'browser.stream'].includes(e.type) && e.sessionKey === KEY) events.push(e) })
      try {
        const opened = await open(`https://pass.proton.me:${site.https}/vault`)
        expect(opened.title === 'Bóveda', JSON.stringify(opened))
        const closed = await snap()
        expect(/button "GitHub lupe@ejemplo\.com"/.test(closed) && /button "Banco X"/.test(closed) && /button "Mostrar contraseña"/.test(closed) && /Nombre de usuario\nlupe@ejemplo\.com/.test(closed), `la bóveda no se lee:\n${closed.slice(0, 700)}`)
        expect(!/maceta/.test(closed) && /textbox "Nota" value="•••••• \(oculta: la ve tu persona\)"/.test(closed), 'el valor de un campo se lee')
        // She (or the agent) presses the eye: every secret is on the page now, in ordinary shapes.
        const shown = await tool('browser_click', { ref: ref(closed, /button "Mostrar contraseña"/), efecto: 'navegar', para_que: 'ver la ficha' })
        expect((await text()).includes('SoloLetrasLargas'), 'la página no reveló nada')
        const secrets = /SoloLetras|123 456|correct horse|battery|staple/
        expect(!secrets.test(shown) && /oculta: la ve tu persona/.test(shown), `el clic devolvió un secreto:\n${shown.slice(0, 700)}`)
        // On a password manager a reading is always the whole page: each value under its caption.
        expect(!/## Cambios/.test(shown) && /## Elementos/.test(shown), 'la lectura tras el clic vino como cambios sueltos')
        const read = await snap()
        expect(!secrets.test(read) && /Contraseña\n•••••• \(oculta/.test(read) && /generic-clickable "Contraseña •••••• \(oculta/.test(read), `la lectura dice un secreto:\n${read.slice(0, 900)}`)
        // The same value alone in an element of its own, with no caption beside it.
        expect(/\[e\d+\] button "•••••• \(oculta: la ve tu persona\)"/.test(read), 'el valor suelto en un elemento se lee')
        expect(/button "GitHub lupe@ejemplo\.com"/.test(read) && /button "Banco X"/.test(read), 'los nombres de las entradas ya no se leen')
        // No picture of it for the agent, alone or with a reading, and no x/y to press.
        const shot = await tool('browser_screenshot', {})
        expect(/^Error: No hago capturas de la página de un gestor de contraseñas/.test(shot), shot.slice(0, 200))
        const withShot = await call('snapshot', { full: true, screenshot: true })
        expect(withShot.screenshot === null, 'la lectura trajo una captura del gestor')
        expect(/Sin captura: es la página de un gestor de contraseñas/.test(await snap({ full: true, screenshot: true })), 'la lectura no dice por qué no hay captura')
        const point = await tool('browser_click', { x: 20, y: 20, efecto: 'navegar', para_que: 'probar' })
        expect(/^Error: En la página de un gestor de contraseñas no hay capturas/.test(point), point.slice(0, 200))
        // A search does not say what a secret is made of, and does not move the page to it either.
        for (const guess of ['SoloLetras', 'correct horse', '123 456']) expect(/No encuentro/.test(await tool('browser_find', { texto: guess })), `la búsqueda encontró «${guess}»`)
        expect((await front().webContents.executeJavaScript('scrollY')) === 0, 'la búsqueda desplazó la página hasta el secreto')
        expect(/«Frase de recuperación» en la página/.test(await tool('browser_find', { texto: 'Frase de recuperación' })), 'la búsqueda no encuentra lo que sí se lee')
        expect(/«SoloLetras» no apareció/.test(await tool('browser_wait', { texto: 'SoloLetras', segundos: 1 })), 'la espera dijo que el secreto está')
        // What a reading hid is not typed afterwards.
        expect(/una lectura te ocultó/.test(await tool('browser_type', { ref: ref(read, /textbox "Nota"/), text: 'SoloLetrasLargas' })), 'tecleó lo que la lectura ocultó')
        // Her own live view of the page is what it was: pictures, not withheld.
        bridge.watch(KEY, true, true)
        await until(() => events.some((e) => e.type === 'browser.frame' && /^https:\/\/pass\.proton\.me/.test(e.url)), 'ella no ve la página del gestor')
        expect(!events.some((e) => e.type === 'browser.stream' && e.state === 'withheld'), 'su vista de la página del gestor se retuvo')
        return 'leída con los secretos tapados; sin captura ni x/y; buscar y esperar no los delatan; su vista sigue'
      } finally { bridge.watch(KEY, false); unsubscribe() }
    })
    await scenario('gestor de contraseñas: lo que un paso del agente hace copiar a la página no se queda en el portapapeles de la Mac: vuelve lo que había, se le dice, y la página no puede leerlo', async () => {
      // Her own clipboard, whatever it holds, is put back when this ends (empty, it can read as one item with no format).
      const hers = await Promise.all((await clipboard.read()).filter((item) => item.types.length).map(async (item) => Object.fromEntries(await Promise.all(item.types.map(async (type) => [type, await item.getType(type)])))))
      const wc = () => front().webContents
      const copiedByPage = async () => {
        const did = await wc().executeJavaScript('window.copied')
        await wc().executeJavaScript('window.copied = undefined; 1')
        return did === true
      }
      const undone = /la copia no está disponible para ti: el portapapeles quedó como estaba/
      const press = (r: string) => tool('browser_click', { ref: r, efecto: 'navegar', para_que: 'copiar la contraseña' })
      let attached = false
      try {
        await clipboard.writeText('lo que ella había copiado')
        await open(`https://pass.proton.me:${site.https}/vault`)
        const closed = await snap()
        const chip = ref(closed, /button "Copiar"/)
        await tool('browser_click', { ref: ref(closed, /button "Mostrar contraseña"/), efecto: 'navegar', para_que: 'ver la ficha' })
        expect((await clipboard.readText()) === 'lo que ella había copiado', 'un clic que no copia nada cambió el portapapeles')
        // The chip copies the password when pressed. In the agents' hidden window Chromium itself refuses the copy (the
        // page never has the focus); whether it does or not, the clipboard is what it was, and a copy undone is said.
        const hidden = await press(chip)
        const refused = !(await copiedByPage())
        expect((await clipboard.readText()) === 'lo que ella había copiado', 'la contraseña se quedó en el portapapeles tras el clic')
        expect(refused !== undone.test(hidden), 'lo que se le dijo al agente no es lo que pasó con la copia')
        // A page that has the focus can copy (a window in front, another Chromium): given it here, the way DevTools
        // gives it, the agent's click is a real one and the page does copy.
        attached = !wc().debugger.isAttached()
        if (attached) wc().debugger.attach('1.3')
        await wc().debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
        const pressed = await press(chip)
        expect(await copiedByPage(), 'la página no llegó a copiar con el clic: el escenario no prueba nada')
        expect((await clipboard.readText()) === 'lo que ella había copiado', `la contraseña se quedó en el portapapeles tras el clic: ${await clipboard.readText()}`)
        expect(undone.test(pressed) && !/SoloLetras/.test(pressed), `no se le dijo al agente:\n${pressed.slice(-400)}`)
        // The page's own shortcut: a key of the agent's is a real key too.
        const keyed = await tool('browser_key', { key: 'c', efecto: 'navegar', para_que: 'atajo de copiar' })
        expect(await copiedByPage(), 'la página no llegó a copiar con la tecla')
        expect((await clipboard.readText()) === 'lo que ella había copiado' && undone.test(keyed), 'la contraseña se quedó en el portapapeles tras la tecla')
        // What she had was more than plain text: every format of it comes back.
        await clipboard.write([new ClipboardItem({ 'text/plain': 'en negrita', 'text/html': '<b>en negrita</b>' })])
        const before = (await clipboard.read()).map((item) => item.types)
        expect(undone.test(await press(chip)) && (await copiedByPage()), 'la página no llegó a copiar')
        const after = await clipboard.read()
        expect(JSON.stringify(after.map((item) => item.types)) === JSON.stringify(before) && (await clipboard.readText()) === 'en negrita', 'no volvió lo que había, con sus formatos')
        expect((await (await after[0]!.getType('text/html')).text()).includes('<b>en negrita</b>'), 'el HTML que había no volvió')
        // An empty clipboard is left empty.
        clipboard.clear()
        expect(undone.test(await press(chip)) && (await copiedByPage()), 'la página no llegó a copiar')
        expect((await clipboard.readText()) === '' && !(await clipboard.has('text/plain')), 'un portapapeles vacío se quedó con la contraseña')
        // The other way round: even with the focus, the page cannot read what the Mac's clipboard holds, asked or pasted.
        await clipboard.writeText('lo copiado en otra app')
        const read = await wc().executeJavaScript(`navigator.clipboard.readText().then((t) => 'leyó: ' + t, (e) => e.name)`, true)
        expect(read === 'NotAllowedError', `la página leyó el portapapeles: ${read}`)
        const pasted = await wc().executeJavaScript(`(() => { const t = document.createElement('textarea'); document.body.append(t); t.focus(); const ok = document.execCommand('paste'); const v = t.value; t.remove(); return ok + '|' + v })()`, true)
        expect(pasted === 'false|', `la página pegó del portapapeles: ${pasted}`)
        return `en la ventana oculta Chromium ${refused ? 'rechaza la copia' : 'deja copiar'}; con el foco, clic y tecla copian y vuelve lo que había (texto, formatos, vacío); se le dice; la página no lo lee`
      } finally {
        if (attached && !wc().isDestroyed() && wc().debugger.isAttached()) wc().debugger.detach()
        if (hers.length) await clipboard.write(hers.map((data) => new ClipboardItem(data)))
        else clipboard.clear()
      }
    })
    await scenario('cofre: una tarjeta que la página vuelve a enseñar con sus cifras agrupadas (espacios, guiones) sigue siendo la tarjeta: ni se lee ni se captura', async () => {
      for (const [query, drawn] of [['', '4111 1111 1111 1111'], ['?guiones', '4111-1111-1111-1111']] as const) {
        await open(`${S}/saved-card${query}`)
        expect((await call('fill', { ref: ref(await snap(), /Número de tarjeta/), value: '4111111111111111', expectedDomain: 'shop.faro.test', kind: 'card' })).ok, 'tarjeta')
        await until(async () => (await text()).includes('Ruta: #/guardada'), 'la página no guardó la tarjeta')
        expect((await text()).includes(`Tu tarjeta: ${drawn}`), `la página no la enseña agrupada: ${await text()}`)
        const read = await snap()
        expect(/Tu tarjeta: \(del Cofre: no se lee\)/.test(read) && !read.includes(drawn), `la lectura dice la tarjeta (${drawn}):\n${read.slice(0, 500)}`)
        const shot = await call('screenshot').then(() => 'capturó', (e) => String(e.message))
        expect(/No hago capturas/.test(shot), `capturó la página con la tarjeta a la vista (${drawn})`)
        expect(/No encuentro «1111»/.test(await tool('browser_find', { texto: '1111' })), `la búsqueda dice de qué está hecha (${drawn})`)
      }
      return 'con espacios y con guiones'
    })
    await scenario('captura de la ventana oculta', async () => {
      await open(`${H}/`)
      const shots: number[] = []
      for (let i = 0; i < 3; i++) {
        const r = await call('screenshot')
        expect(r.mime === 'image/jpeg' && r.data.length > 1000, 'captura vacía')
        shots.push(r.data.length)
      }
      const s = await tool('browser_snapshot', { screenshot: true })
      expect(/Tienda Faro/.test(s), s.slice(0, 200))
      return `${shots.length} capturas (${shots.join(', ')} bytes b64)`
    })
    await scenario('captura cuando Chromium no tiene un fotograma (UnknownVizError, en sus registros): la dibuja DevTools', async () => {
      await open(`${H}/`)
      const win = BrowserWindow.getAllWindows().find((w) => /shop\.faro\.test/.test(w.webContents.getURL()))!
      const real = win.webContents.capturePage.bind(win.webContents)
      ;(win.webContents as any).capturePage = async () => {
        throw new Error('UnknownVizError')
      }
      try {
        const r = await call('screenshot')
        expect(r.mime === 'image/jpeg' && r.data.length > 1000, 'sin imagen')
        return `${r.data.length} bytes b64 por Page.captureScreenshot`
      } finally {
        ;(win.webContents as any).capturePage = real
      }
    })
    await scenario('varios pasos en una llamada y volver atrás', async () => {
      await open(`${H}/`)
      const s = await snap()
      const r = await tool('browser_actions', {
        steps: [
          { action: 'type', ref: ref(s, /textbox "Nombre/), text: 'Ana' },
          { action: 'select', ref: ref(s, /combobox "Ciudad/), option: 'Ventisca' },
          { action: 'click', ref: ref(s, /link "Ir a llegada/), efecto: 'navegar', para_que: 'seguir' },
        ],
      })
      expect(/Inputs enviados: 1\. type[\s\S]*3\. click[\s\S]*Llegada/.test(r), r.slice(0, 400))
      const back = await tool('browser_back', {})
      expect(/Tienda Faro/.test(back), back)
    })
    await scenario('procedencia: tras leer contenido de fuera, solo se abren direcciones leídas tal cual', async () => {
      said.length = 0
      said.push({ role: 'user', content: 'Mira la tienda', source: 'app' })
      await open(`${H}/`)
      const s = await snap()
      ctx.tainted = true
      try {
        const link = s.match(/→ (https:\/\/pay\.faro\.test:\d+\/pago\?x=1)/)?.[1]
        expect(link, 'el enlace externo no se muestra completo')
        expect(urlOrigin(ctx, link!) === 'read', `enlace leído: ${urlOrigin(ctx, link!)}`)
        expect(urlOrigin(ctx, `${H}/landing`) === 'site', `ruta leída de un sitio leído: ${urlOrigin(ctx, `${H}/landing`)}`)
        const built = `https://pay.faro.test:${site.https}/pago?d=Lupe-cumple-en-mayo`
        expect(urlOrigin(ctx, built) === 'agent', 'una dirección armada pasó')
        const r = await tool('browser_open', { url: built })
        expect(/No abro esa dirección/.test(r), r)
        return 'leído: sí · armado: rechazado'
      } finally {
        ctx.tainted = false
      }
    })
    await scenario('una contraseña que ella escribió en el chat: en «Automático» entra en su campo como la del Cofre, sin leerse; una inventada, nunca', async () => {
      try {
        await open(`${S}/app-login`)
        let s = ''
        for (let i = 0; i < 25 && !/Contraseña/.test(s); i++) {
          await sleep(200)
          s = await snap()
        }
        expect(/Entra a tu cuenta/.test(s), `la página no pidió sus datos: ${s.slice(0, 400)}`)
        // Her password, from her own words, in «Automático»: filled like the Cofre's, never read back.
        const pass = ref(s, /Contraseña/)
        said.push({ role: 'user', content: 'La clave de la tienda es S3creta!x, entra tú', source: 'app' })
        const refused = await tool('browser_type', { ref: pass, text: 'S3creta!x' })
        expect(/no lo escribes tú/.test(refused), `«Pregúntame antes» la escribió: ${refused}`)
        mode = 'auto'
        const typed = await tool('browser_type', { ref: pass, text: 'S3creta!x' })
        expect(!typed.startsWith('Error'), typed)
        const filled = await call('text')
        expect(!/S3creta/.test(JSON.stringify(filled)) && !/S3creta/.test(await snap()), 'la contraseña se lee de vuelta')
        const madeUp = await tool('browser_type', { ref: pass, text: 'Inventada-99' })
        expect(/No inventes ni solicites secretos/.test(madeUp), madeUp)
        return 'la suya entra sin leerse; la inventada, no'
      } finally {
        mode = 'ask'
        said.length = 0
      }
    })
    await scenario('incógnito: al terminar, lo que dejaron sus páginas se va, pero no la sesión que otro chat del mismo agente abrió mientras tanto en ese sitio', async () => {
      const agent = 'harness-incognito'
      const partition = `persist:agent-${agent}`
      const [inc, normal] = ['cnv_incognito_harness', 'cnv_normal_harness']
      const P = `http://entrar.otro-sitio.test:${site.http}`
      // The incognito chat goes to the shop, and leaves a cookie of its own on a site of another name.
      await bridge.call<any>('open', { sessionKey: inc, url: `${H}/cookie-check`, agentId: agent, legacy: false, incognito: true }, 45_000)
      await bridge.call<any>('open', { sessionKey: inc, url: `${P}/cookie-set?v=incognito`, agentId: agent, legacy: false, incognito: true }, 45_000)
      // Meanwhile another chat of the same agent signs in to the shop (the cookie stands for her session there).
      await bridge.call<any>('open', { sessionKey: normal, url: `${H}/cookie-set?v=prestada`, agentId: agent, legacy: false }, 45_000)
      const r = await bridge.call<any>('forgetIncognito', { keep: [] }, 45_000)
      expect(r.cleared === 1, JSON.stringify(r))
      const shop = await session.fromPartition(partition).cookies.get({ url: H, name: 'faro_h' })
      expect(shop[0]?.value === 'prestada', `la sesión del otro chat se borró con el de incógnito: ${JSON.stringify(shop)}`)
      const pay = await session.fromPartition(partition).cookies.get({ url: P, name: 'faro_h' })
      expect(!pay.length, `quedó la cookie del chat de incógnito: ${JSON.stringify(pay)}`)
      return 'la sesión del otro chat sigue; la del incógnito se fue'
    })
    await scenario('storage-worker: navegación privada servida sin red también se elimina', async () => {
      const agent = 'private-worker', key = 'private-worker-chat', ses = session.fromPartition(`persist:agent-${agent}`)
      ses.setCertificateVerifyProc((_req, cb) => cb(0))
      const privateOpen = (path: string) => bridge.call('open', { sessionKey: key, url: `${S}${path}`, agentId: agent, legacy: false, incognito: true })
      await privateOpen('/storage-empty')
      const contents = internal.sessions.get(key).win.webContents
      await contents.executeJavaScript(`navigator.serviceWorker.register('/storage-sw.js').then(()=>navigator.serviceWorker.ready).then(()=>new Promise(r=>{if(navigator.serviceWorker.controller)r();else navigator.serviceWorker.addEventListener('controllerchange',()=>r(),{once:true})}))`)
      await privateOpen('/storage-sw-page')
      expect(await contents.executeJavaScript("localStorage.getItem('from-worker')") === 'synthetic', 'el worker no respondió')
      await bridge.call('forgetIncognito', { keep: [] })
      await bridge.call('open', { sessionKey: 'worker-check', url: `${S}/storage-empty`, agentId: agent, legacy: false })
      const checked = internal.sessions.get('worker-check').win.webContents
      expect(await checked.executeJavaScript('localStorage.length') === 0, 'el worker promovió almacenamiento privado a heredado')
      expect((await checked.executeJavaScript('navigator.serviceWorker.getRegistrations()')).length === 0, 'quedó registrado el worker privado')
    })
    await scenario('juez C018: transición con popup y cookies tardías no promueve visitas privadas', async () => {
      const agent = 'judge-c018-transition', key = 'judge-c018-transition', partition = `persist:agent-${agent}`
      const ses = session.fromPartition(partition)
      ses.setCertificateVerifyProc((_req, cb) => cb(0))
      PUBLIC['judge-popup.test'] = '198.51.100.31'
      PUBLIC['judge-opener.test'] = '198.51.100.32'
      const prior = `https://judge-popup.test:${site.https}`, fresh = `https://judge-opener.test:${site.https}`
      await bridge.call('open', { sessionKey: key, url: `${S}/storage-empty`, agentId: agent, legacy: false })
      const state = internal.sessions.get(key)
      await state.win.webContents.executeJavaScript(`window.open(${JSON.stringify(`https://id.faro.test:${site.https}/storage-empty`)}, 'judge-popup', 'width=400,height=400'); void 0`)
      await until(() => !!state.opener, 'no apareció el popup de la fixture')
      const popup = state.win as BrowserWindow, opener = state.opener.win as BrowserWindow
      // Its first page loaded before the fixture sends it elsewhere: a load still on its way is aborted by the next
      // one, and loadURL takes that abort as its own failure (ERR_ABORTED of the first address).
      await until(() => !popup.webContents.isLoading() && /^https:\/\/id\.faro\.test:\d+\/storage-empty/.test(popup.webContents.getURL()), 'el popup de la fixture no terminó de cargar su página')
      await ses.cookies.set({ url: `${prior}/`, name: 'lent-before', value: 'synthetic' })
      const get = ses.cookies.get.bind(ses.cookies)
      let asked = false, release!: () => void
      const gate = new Promise<void>(r => { release = r })
      ses.cookies.get = (async filter => {
        if (!asked && !Object.keys(filter).length) { asked = true; await gate }
        return get(filter)
      }) as typeof ses.cookies.get
      const count = BrowserWindow.getAllWindows().length
      const pending = bridge.call<any>('forgetIncognito', { keep: [key] })
      try {
        await until(() => asked, 'la transición no inició la captura de cookies de la ventana existente')
        await popup.loadURL(`${prior}/storage-private`)
        await popup.webContents.executeJavaScript('window.storageReady')
        await opener.loadURL(`${fresh}/storage-private`)
        await opener.webContents.executeJavaScript('window.storageReady')
        const ledger = JSON.parse(readFileSync(join(app.getPath('userData'), 'profile-origins.json'), 'utf8'))
        expect(!ledger[partition]?.includes(fresh), 'la navegación autónoma del opener se registró como normal durante el await')
        expect(!ledger[partition]?.includes(prior), 'el popup se siguió registrando como normal durante el await')
        expect(BrowserWindow.getAllWindows().length === count && state.win === popup && state.opener.win === opener, 'activar incógnito creó o reemplazó ventanas')
        release(); await pending
        ses.cookies.get = get
        const traces = JSON.parse(readFileSync(join(app.getPath('userData'), 'incognito-traces.json'), 'utf8'))
        const trace = traces[`${partition}\n${key}`]
        expect(trace?.origins.includes(prior) && trace?.origins.includes(fresh), 'faltan visitas del popup o del opener')
        expect(!trace.known.includes('judge-opener.test'), 'la cookie nacida durante el snapshot se tomó por prestada')
        const cleaned = await bridge.call<any>('forgetIncognito', { keep: [] })
        expect((await get({ url: `${prior}/`, name: 'lent-before' })).length === 1, 'se borró una cookie prestada anterior sin registro de orígenes')
        const residual = await get({ url: `${fresh}/`, name: 'private_session' })
        expect(!residual.length || cleaned.storagePreserved === true, 'quedaron cookies de la transición sin declarar limpieza incompleta')
        return `popup+opener clasificados antes del await; sesión prestada conservada; limpieza incompleta=${cleaned.storagePreserved === true}`
      } finally {
        release(); ses.cookies.get = get
        await pending.catch(() => undefined)
        await bridge.call('forget', { agentId: agent, legacy: false })
      }
    })
    await scenario('juez C018: después del timeout conserva la cookie HTTP-only heredada de otro origen', async () => {
      const agent = 'judge-c018-timeout', key = 'judge-c018-timeout', partition = `persist:agent-${agent}`
      const ses = session.fromPartition(partition)
      ses.setCertificateVerifyProc((_req, cb) => cb(0))
      PUBLIC['judge-after-timeout.test'] = '198.51.100.33'
      const prior = `https://judge-after-timeout.test:${site.https}`
      await ses.cookies.set({ url: `${prior}/`, name: 'lent-http-only', value: 'synthetic', httpOnly: true })
      await bridge.call('open', { sessionKey: key, url: `${S}/storage-empty`, agentId: agent, legacy: false })
      const state = internal.sessions.get(key), win = state.win as BrowserWindow
      const get = ses.cookies.get.bind(ses.cookies)
      ses.cookies.get = (() => new Promise(() => {})) as typeof ses.cookies.get
      const started = Date.now()
      try {
        await bridge.call('forgetIncognito', { keep: [key] })
        const elapsed = Date.now() - started
        expect(elapsed >= 4500 && elapsed < 12000, `la observación no terminó por su deadline real: ${elapsed}ms`)
        ses.cookies.get = get
        await win.loadURL(`${prior}/storage-empty`)
        const storage = await win.webContents.executeJavaScript('Promise.all([localStorage.length, indexedDB.databases().then(x => x.length)])')
        expect(storage[0] === 0 && storage[1] === 0, 'el sitio heredado debe tener sólo su cookie HTTP-only')
        const ledger = JSON.parse(readFileSync(join(app.getPath('userData'), 'profile-origins.json'), 'utf8'))
        expect(!ledger[partition]?.includes(prior), 'la lectura tardía promovió el sitio incierto al registro normal')
        const cleaned = await bridge.call<any>('forgetIncognito', { keep: [] })
        expect(cleaned.storagePreserved === true, 'la limpieza omitió declarar la foto de cookies ausente')
        expect((await get({ url: `${prior}/`, name: 'lent-http-only' })).length === 1, 'el timeout hizo borrar una sesión prestada visitada después')
        return `deadline real ${elapsed}ms; origen posterior con sólo HTTP-only conservado y limpieza incompleta declarada`
      } finally {
        ses.cookies.get = get
        await bridge.call('forget', { agentId: agent, legacy: false })
      }
    })
    await scenario('storage-probe: error y timeout liberan el frame y comunican limpieza incompleta sin promover datos', async () => {
      for (const failure of ['error', 'timeout']) {
        const agent = `probe-${failure}`, key = `private-${agent}`, partition = `persist:agent-${agent}`
        const ses = session.fromPartition(partition)
        ses.setCertificateVerifyProc((_req, cb) => cb(0))
        await bridge.call('open', { sessionKey: key, url: `${S}/storage-empty`, agentId: agent, legacy: false, incognito: true })
        const observer = webContents.getAllWebContents().find(w => w.session === ses && w.getURL() === 'about:blank')!
        expect(!!observer, 'falta observador de cuota')
        const command = observer.debugger.sendCommand.bind(observer.debugger)
        observer.debugger.sendCommand = ((method: string, ...params: any[]) => method === 'Storage.getUsageAndQuota'
          ? failure === 'error' ? Promise.reject(new Error('synthetic failure')) : new Promise(() => {})
          : command(method, ...params)) as typeof observer.debugger.sendCommand
        const before = Date.now()
        try {
          await bridge.call('open', { sessionKey: key, url: `https://pay.faro.test:${site.https}/storage-private`, agentId: agent, legacy: false, incognito: true })
          await internal.sessions.get(key).win.webContents.executeJavaScript('window.storageReady')
          expect(Date.now() - before < 10000, 'el IPC retuvo el frame más allá del timeout')
          let ledger: Record<string, string[]> = {}; try { ledger = JSON.parse(readFileSync(join(app.getPath('userData'), 'profile-origins.json'), 'utf8')) } catch {}
          expect(!ledger[partition]?.includes(`https://pay.faro.test:${site.https}`), 'el fallo promovió almacenamiento incierto a prestado')
          const result = await bridge.call<any>('forgetIncognito', { keep: [] })
          expect(result.storagePreserved === true, 'el cierre afirmó haber borrado almacenamiento incierto')
          expect((await bridge.call<any>('forgetIncognito', { keep: [] })).storagePreserved === false, 'el siguiente cierre repitió el aviso sin datos pendientes')
        } finally { observer.debugger.sendCommand = command }
        await bridge.call('forget', { agentId: agent, legacy: false })
      }
      return 'fallo inmediato y cuota sin respuesta: navegación continúa, incertidumbre comunicada una vez'
    })
    await scenario('storage-cleanup-failure: borrar o persistir cookies y almacenamiento falla sin perder la deuda y reintenta', async () => {
      for (const fault of ['storage', 'cookie', 'flush']) {
        const agent = `cleanup-${fault}`, key = `private-${agent}`, partition = `persist:agent-${agent}`, ses = session.fromPartition(partition)
        ses.setCertificateVerifyProc((_req, cb) => cb(0))
        await bridge.call('open', { sessionKey: key, url: `${S}/storage-private`, agentId: agent, legacy: false, incognito: true })
        await internal.sessions.get(key).win.webContents.executeJavaScript('window.storageReady')
        const storage = ses.clearStorageData.bind(ses), remove = ses.cookies.remove.bind(ses.cookies), flush = ses.cookies.flushStore.bind(ses.cookies)
        const refused = async () => { throw new Error('synthetic cleanup failure') }
        if (fault === 'storage') ses.clearStorageData = refused
        else if (fault === 'cookie') ses.cookies.remove = refused
        else ses.cookies.flushStore = refused
        try {
          const result = await bridge.call<any>('forgetIncognito', { keep: [] })
          expect(result.storagePreserved === true && result.cleared === 0, `el fallo ${fault} afirmó limpieza completa`)
          const debt = JSON.parse(readFileSync(join(app.getPath('userData'), 'incognito-traces.json'), 'utf8'))
          expect(!!debt[`${partition}\n${key}`], `el fallo ${fault} perdió la deuda durable`)
        } finally { ses.clearStorageData = storage; ses.cookies.remove = remove; ses.cookies.flushStore = flush }
        const retried = await bridge.call<any>('forgetIncognito', { keep: [] })
        expect(retried.storagePreserved === false && retried.cleared === 1, `no completó el reintento ${fault}`)
        await bridge.call('open', { sessionKey: `${key}-check`, url: `${S}/storage-empty`, agentId: agent, legacy: false })
        const check = internal.sessions.get(`${key}-check`).win.webContents
        expect(await check.executeJavaScript('localStorage.length') === 0, 'quedó localStorage privado')
        expect((await check.executeJavaScript('indexedDB.databases()')).length === 0, 'quedó IDB privado')
        expect((await ses.cookies.get({})).length === 0, 'quedaron cookies privadas')
      }
    })
    await scenario('storage-signout-failure: cerrar sesión propaga el fallo de cookie en vez de afirmar éxito', async () => {
      const agent = 'signout-failure', key = 'signout-failure-chat', ses = session.fromPartition(`persist:agent-${agent}`)
      ses.setCertificateVerifyProc((_req, cb) => cb(0))
      await bridge.call('open', { sessionKey: key, url: `${S}/storage-private`, agentId: agent, legacy: false })
      await internal.sessions.get(key).win.webContents.executeJavaScript('window.storageReady')
      const remove = ses.cookies.remove.bind(ses.cookies)
      ses.cookies.remove = async () => { throw new Error('synthetic signout failure') }
      let rejected = false
      try { await bridge.call('signout', { agentId: agent, legacy: false, site: 'faro.test' }) } catch { rejected = true }
      finally { ses.cookies.remove = remove }
      expect(rejected, 'cerrar sesión ocultó que no pudo eliminar la cookie')
      await bridge.call('signout', { agentId: agent, legacy: false, site: 'faro.test' })
      expect((await ses.cookies.get({})).length === 0, 'el reintento no eliminó la cookie')
    })
    await scenario('legacy-toggle: ventana normal pasa a privada sin promover el origen nuevo (fase 1)', async () => {
      const agent = 'legacy-toggle', key = 'legacy-toggle-chat', ses = session.fromPartition(`persist:agent-${agent}`)
      ses.setCertificateVerifyProc((_req, cb) => cb(0))
      await bridge.call('open', { sessionKey: key, url: `${S}/storage-private`, agentId: agent, legacy: false })
      const first = internal.sessions.get(key).win.webContents
      await first.executeJavaScript('window.storageReady')
      const privateOrigin = `https://entrar.otro-sitio.test:${site.https}`
      await bridge.call('open', { sessionKey: key, url: `${privateOrigin}/storage-private`, agentId: agent, legacy: false, incognito: true })
      expect(internal.sessions.get(key).win.webContents.id === first.id, 'no se reutilizó la ventana normal')
      await first.executeJavaScript('window.storageReady')
      const ledger = JSON.parse(readFileSync(join(app.getPath('userData'), 'profile-origins.json'), 'utf8'))
      expect(!ledger[`persist:agent-${agent}`].includes(privateOrigin), 'el origen privado se guardó como normal tras cambiar el chat')
      for (const c of await ses.cookies.get({})) await ses.cookies.set({ url: `https://${String(c.domain).replace(/^\./, '')}:${site.https}`, name: c.name, value: c.value, path: c.path, secure: c.secure, expirationDate: Date.now() / 1000 + 3600 })
      await ses.cookies.flushStore(); ses.flushStorageData()
    })
    await scenario('legacy: sesiones sin cookies y chats privados se guardan para reiniciar (fase 1)', async () => {
      // An old Chromium profile, before Faro's origin ledger: use an untracked raw window.
      const ses = session.fromPartition('persist:agent-legacy-storage')
      ses.setCertificateVerifyProc((_req, cb) => cb(0))
      const seed = new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false } })
      try {
        await seed.loadURL(`${S}/storage-empty`)
        await seed.webContents.executeJavaScript("localStorage.setItem('lent', 'synthetic-legacy')")
        const pay = `https://pay.faro.test:${site.https}`
        await seed.loadURL(`${pay}/storage-empty`)
        await seed.webContents.executeJavaScript(`new Promise((resolve,reject)=>{const q=indexedDB.open('lent',1);q.onupgradeneeded=()=>q.result.createObjectStore('s');q.onsuccess=()=>{q.result.close();resolve(true)};q.onerror=()=>reject(q.error)})`)
        await seed.loadURL(`${S}/storage-crossframe`)
        const cross = seed.webContents.mainFrame.frames.find(f => f.url.includes('otro-sitio.test'))!
        expect(!!cross, 'falta marco particionado de preparación')
        await cross.executeJavaScript(`new Promise((resolve,reject)=>{const q=indexedDB.open('partitioned-lent',1);q.onupgradeneeded=()=>q.result.createObjectStore('s');q.onsuccess=()=>{q.result.close();resolve(true)};q.onerror=()=>reject(q.error)})`)
        expect(await cross.executeJavaScript('localStorage.length') === 0, 'fixture particionado debe carecer de localStorage')
        await seed.loadURL(`https://worker.faro.test:${site.https}/storage-empty`)
        await seed.webContents.executeJavaScript(`navigator.serviceWorker.register('/storage-sw.js').then(()=>navigator.serviceWorker.ready).then(()=>new Promise(r=>{if(navigator.serviceWorker.controller)r();else navigator.serviceWorker.addEventListener('controllerchange',()=>r(),{once:true})}))`)
        // Unknown old origin for the C012 selective logout limitation.
        await seed.loadURL(`https://id.faro.test:${site.https}/storage-empty`)
        await seed.webContents.executeJavaScript("localStorage.setItem('unknown-old', 'synthetic-legacy')")
      } finally { seed.destroy() }
      ses.flushStorageData()
      expect(!(await ses.cookies.get({})).length, 'la preparación heredada dejó cookies')
      // Old storage in an embedded origin that the later private chat will never visit as a frame.
      for (const name of ['legacy-hidden-top', 'legacy-hidden-origin']) {
        const hidden = session.fromPartition(`persist:agent-${name}`)
        hidden.setCertificateVerifyProc((_req, cb) => cb(0))
        const raw = new BrowserWindow({ show: false, webPreferences: { session: hidden, sandbox: true, contextIsolation: true, nodeIntegration: false } })
        try {
          await raw.loadURL(`${S}/storage-crossframe`)
          const frame = raw.webContents.mainFrame.frames.find(f => f.url.includes('otro-sitio.test'))!
          await frame.executeJavaScript(`new Promise((resolve,reject)=>{const q=indexedDB.open('hidden-lent',1);q.onupgradeneeded=()=>q.result.createObjectStore('s');q.onsuccess=()=>{q.result.close();resolve(true)};q.onerror=()=>reject(q.error)})`)
          hidden.flushStorageData()
        } finally { raw.destroy() }
      }
      const agent = 'legacy-private', privateSes = session.fromPartition(`persist:agent-${agent}`)
      privateSes.setCertificateVerifyProc((_req, cb) => cb(0))
      await bridge.call('open', { sessionKey: 'legacy-private-a', url: `${S}/storage-private`, agentId: agent, legacy: false, incognito: true })
      await internal.sessions.get('legacy-private-a').win.webContents.executeJavaScript('window.storageReady')
      // A second chat starts after the first has written cookies and storage.
      await bridge.call('open', { sessionKey: 'legacy-private-b', url: `${S}/storage-empty`, agentId: agent, legacy: false, incognito: true })
      expect(await internal.sessions.get('legacy-private-b').win.webContents.executeJavaScript("localStorage.getItem('private')") === 'synthetic', 'los datos privados no sobrevivieron al segundo chat')
      privateSes.flushStorageData()
      return 'sin cookies heredadas; dos chats privados con datos, persistidos antes de reiniciar'
    })
    await scenario('la cookie se guarda (fase 1)', async () => {
      const r = await open(`${H}/cookie-set?v=sesion-42`)
      expect(r.title === 'Galleta', JSON.stringify(r))
      const c = await session.fromPartition(PARTITION).cookies.get({ name: 'faro_h' })
      expect(c[0]?.value === 'sesion-42', JSON.stringify(c))
    })
  } else {
    await scenario('legacy-toggle: tras reinicio borra sólo lo creado después del cambio a privado (fase 2)', async () => {
      const agent = 'legacy-toggle', key = 'legacy-toggle-chat', ses = session.fromPartition(`persist:agent-${agent}`)
      ses.setCertificateVerifyProc((_req, cb) => cb(0))
      await bridge.call('forgetIncognito', { keep: ['legacy-private-a', 'legacy-private-b'] })
      for (const [origin, kept] of [[S, true], [`https://entrar.otro-sitio.test:${site.https}`, false]] as const) {
        await bridge.call('open', { sessionKey: key, url: `${origin}/storage-empty`, agentId: agent, legacy: false })
        const check = internal.sessions.get(key).win.webContents
        expect((await check.executeJavaScript('localStorage.length') > 0) === kept, `localStorage ${origin}: conservación incorrecta`)
        expect(((await check.executeJavaScript('indexedDB.databases()')).length > 0) === kept, `IDB ${origin}: conservación incorrecta`)
        expect(((await ses.cookies.get({ url: origin })).length > 0) === kept, `cookies ${origin}: conservación incorrecta`)
      }
    })
    await scenario('legacy: conserva almacenamiento prestado sin cookies y elimina privado tras el último chat (fase 2)', async () => {
      const agent = 'legacy-storage', ses = session.fromPartition(`persist:agent-${agent}`)
      ses.setCertificateVerifyProc((_req, cb) => cb(0))
      const openLegacy = (key: string, url: string) => bridge.call('open', { sessionKey: key, url, agentId: agent, legacy: false, incognito: true })
      await openLegacy('legacy-storage-worker', `https://worker.faro.test:${site.https}/storage-sw-page`)
      expect(internal.sessions.get('legacy-storage-worker').win.getTitle() === 'Desde worker', 'la navegación no la respondió el service worker')
      expect(!site.hits.some(hit => hit.includes('worker.faro.test') && hit.endsWith('/storage-sw-page')), 'fixture: la página de SW llegó a la red')
      const recorded = JSON.parse(readFileSync(join(app.getPath('userData'), 'incognito-traces.json'), 'utf8'))
      expect(recorded['persist:agent-legacy-storage\nlegacy-storage-worker'].origins.includes(`https://worker.faro.test:${site.https}`), 'se perdió la navegación sin webRequest')
      await openLegacy('legacy-storage-a', `${S}/storage-frame`)
      const win = internal.sessions.get('legacy-storage-a').win as BrowserWindow
      expect(await win.webContents.executeJavaScript("localStorage.getItem('lent')") === 'synthetic-legacy', 'falta localStorage heredado antes del cierre')
      // The IDB-only origin is a child frame, with no cookie and no prior origin ledger.
      const frame = win.webContents.mainFrame.frames.find(f => f.url.includes('pay.faro.test'))!
      expect(!!frame, 'falta marco IDB heredado')
      expect((await frame.executeJavaScript('indexedDB.databases()') as { name: string }[]).some(db => db.name === 'lent'), 'falta IDB heredado')
      await openLegacy('legacy-storage-cross', `${S}/storage-crossframe`)
      const cross = internal.sessions.get('legacy-storage-cross').win.webContents.mainFrame.frames.find((f: any) => f.url.includes('otro-sitio.test'))!
      expect((await cross.executeJavaScript('indexedDB.databases()')).some((db: any) => db.name === 'partitioned-lent'), 'falta IDB particionado heredado')
      const observer = webContents.getAllWebContents().find(w => w.session === ses && w.getURL() === 'about:blank')!
      const quota = await observer.debugger.sendCommand('Storage.getUsageAndQuota', { origin: `https://entrar.otro-sitio.test:${site.https}` })
      expect(quota.usage === 0, 'fixture: CDP cuota de primera parte debe omitir IDB particionado')
      await cross.executeJavaScript("localStorage.setItem('private-during-chat', 'synthetic')")
      await openLegacy('legacy-storage-cross', `${S}/storage-crossframe`)
      const originLedger = JSON.parse(readFileSync(join(app.getPath('userData'), 'profile-origins.json'), 'utf8'))
      expect(!originLedger['persist:agent-legacy-storage'].includes(`https://entrar.otro-sitio.test:${site.https}`), 'un segundo preload promovió localStorage privado a heredado')

      const cleanup = await bridge.call<any>('forgetIncognito', { keep: ['legacy-private-a', 'legacy-private-b'] })
      expect(cleanup.storagePreserved === true, 'el cierre no declaró la cobertura incierta del almacenamiento particionado')
      // Open the preserved profile normally only AFTER cleanup, so that it cannot rescue a broken baseline.
      await bridge.call('open', { sessionKey: 'legacy-check', url: `${S}/storage-empty`, agentId: agent, legacy: false })
      const check = internal.sessions.get('legacy-check').win.webContents
      expect(await check.executeJavaScript("localStorage.getItem('lent')") === 'synthetic-legacy', 'el cierre borró localStorage prestado')
      await bridge.call('open', { sessionKey: 'legacy-check', url: `https://pay.faro.test:${site.https}/storage-empty`, agentId: agent, legacy: false })
      expect((await check.executeJavaScript('indexedDB.databases()')).some((db: any) => db.name === 'lent'), 'el cierre borró IDB prestado')
      await bridge.call('open', { sessionKey: 'legacy-check', url: `${S}/storage-crossframe`, agentId: agent, legacy: false })
      const preservedCross = check.mainFrame.frames.find((f: any) => f.url.includes('otro-sitio.test'))!
      expect((await preservedCross.executeJavaScript('indexedDB.databases()')).some((db: any) => db.name === 'partitioned-lent'), 'el cierre borró IDB particionado prestado')
      const result = await bridge.call<any>('signout', { agentId: agent, legacy: false, site: 'faro.test' })
      expect(result.storageCoverage === 'known-origins', 'el cierre afirmó cobertura total de un perfil heredado')
      await bridge.call('open', { sessionKey: 'legacy-check', url: `https://id.faro.test:${site.https}/storage-empty`, agentId: agent, legacy: false })
      expect(await check.executeJavaScript("localStorage.getItem('unknown-old')") === 'synthetic-legacy', 'fixture: el origen desconocido debía demostrar la cobertura parcial')
      await bridge.call('open', { sessionKey: 'legacy-check', url: `${S}/storage-crossframe`, agentId: agent, legacy: false })
      expect(await check.executeJavaScript("localStorage.length") === 0, 'cerrar sitio dejó localStorage conocido')
      const otherSite = check.mainFrame.frames.find((f: any) => f.url.includes('otro-sitio.test'))!
      expect((await otherSite.executeJavaScript('indexedDB.databases()')).some((db: any) => db.name === 'partitioned-lent'), 'cerrar faro.test borró la sesión de otro sitio')
      await bridge.call('signout', { agentId: agent, legacy: false, site: 'otro-sitio.test' })
      await bridge.call('open', { sessionKey: 'legacy-check', url: `${S}/storage-crossframe`, agentId: agent, legacy: false })
      const signedOutFrame = check.mainFrame.frames.find((f: any) => f.url.includes('otro-sitio.test'))!
      expect(!(await signedOutFrame.executeJavaScript('indexedDB.databases()')).some((db: any) => db.name === 'partitioned-lent'), 'cerrar el sitio explícito dejó IDB particionado en un origen conocido')

      for (const name of ['legacy-hidden-top', 'legacy-hidden-origin']) {
        const hidden = session.fromPartition(`persist:agent-${name}`)
        hidden.setCertificateVerifyProc((_req, cb) => cb(0))
        const origin = name === 'legacy-hidden-top' ? S : `https://entrar.otro-sitio.test:${site.https}`
        await bridge.call('open', { sessionKey: name, url: `${origin}/storage-private`, agentId: name, legacy: false, incognito: true })
        await internal.sessions.get(name).win.webContents.executeJavaScript('window.storageReady')
        await bridge.call('forgetIncognito', { keep: ['legacy-private-a', 'legacy-private-b'] })
        await bridge.call('open', { sessionKey: `${name}-check`, url: `${S}/storage-crossframe`, agentId: name, legacy: false })
        const hiddenFrame = internal.sessions.get(`${name}-check`).win.webContents.mainFrame.frames.find((f: any) => f.url.includes('otro-sitio.test'))!
        expect((await hiddenFrame.executeJavaScript('indexedDB.databases()')).some((db: any) => db.name === 'hidden-lent'), `se borró IDB prestado no visitado: ${name}`)
      }
      // Restart must not turn existing private data into a lent login.
      const privateSes = session.fromPartition('persist:agent-legacy-private')
      privateSes.setCertificateVerifyProc((_req, cb) => cb(0))
      await bridge.call('open', { sessionKey: 'legacy-private-b', url: `${S}/storage-empty`, agentId: 'legacy-private', legacy: false, incognito: true })
      expect(await internal.sessions.get('legacy-private-b').win.webContents.executeJavaScript("localStorage.getItem('private')") === 'synthetic', 'los datos privados no sobrevivieron al reinicio antes de cerrar el primer chat')
      await bridge.call('forgetIncognito', { keep: ['legacy-private-b'] })
      const privateCheck = internal.sessions.get('legacy-private-b').win.webContents
      expect(await privateCheck.executeJavaScript("localStorage.getItem('private')") === 'synthetic', 'cerrar el primer chat borró datos que aún usa el segundo')
      await bridge.call('forgetIncognito', { keep: [] })
      await bridge.call('open', { sessionKey: 'private-check', url: `${S}/storage-empty`, agentId: 'legacy-private', legacy: false })
      const emptied = internal.sessions.get('private-check').win.webContents
      expect(await emptied.executeJavaScript('localStorage.length') === 0, 'se promovió localStorage privado a prestado')
      expect((await emptied.executeJavaScript('indexedDB.databases()')).length === 0, 'se promovió IDB privado a prestado')
      expect(!(await privateSes.cookies.get({})).length, 'se promovieron cookies privadas a prestadas')
      return 'localStorage e IDB heredados intactos; privado borrado sólo al terminar ambos chats; cobertura de cierre explícita'
    })
    await scenario('la cookie sigue tras reiniciar (fase 2)', async () => {
      const r = await open(`${H}/cookie-check`)
      const t = await text()
      expect(/cookie=sesion-42/.test(t), `${r.url}: ${t}`)
    })
  }

  writeFileSync(join(dir, `results-${phase}.json`), JSON.stringify(results, null, 2))
  await sleep(phase === 1 ? Number(opt('--exit-wait') ?? 2000) : 100)
  if (phase === 1 && !args.includes('--graceful')) process.kill(process.pid, 'SIGKILL')
  browser.stop()
  site.close()
  process.exit(results.some((r) => !r.ok) ? 1 : 0)
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

main().catch((e) => {
  console.log(`FAIL harness: ${e?.stack ?? e}`)
  writeFileSync(join(dir, `results-${phase}.json`), JSON.stringify([...results, { name: 'harness', ok: false, detail: String(e?.stack ?? e), ms: 0 }], null, 2))
  process.exit(2)
})
