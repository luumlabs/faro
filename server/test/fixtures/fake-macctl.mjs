// A stand-in for `macctl serve` (native/macctl/Sources/macctl/Serve.swift): same JSON-lines protocol, a fixed
// fake app, no access to the real Mac. Each reply echoes what it received so tests can check what Faro sent.
import { createInterface } from 'node:readline'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n')
const PASSWORD = { role: 'AXTextField', subrole: 'AXSecureTextField', title: 'Password', secure: true }
const ELEMENTS = {
  1: { role: 'AXButton', title: 'Guardar' },
  2: { role: 'AXButton', title: 'Pagar ahora' },
  3: { role: 'AXButton', title: 'Enviar' },
  4: { role: 'AXTextField', subrole: 'AXSecureTextField', title: 'Contraseña', secure: true },
  5: { role: 'AXTextField', title: 'Nombre' },
  6: { role: 'AXButton', title: 'Eliminar conversación' },
  // Password fields of web pages (`web`), as the helper says them in a browser (Engine.describe: `pageOrigin`, the
  // origin of the nearest web area). Told for any app here, which the real helper never does: Faro must not trust it there.
  7: { ...PASSWORD, web: true, pageOrigin: 'https://github.com' },
  8: { ...PASSWORD, web: true, pageOrigin: 'http://github.com' },
  // Another site's page.
  9: { ...PASSWORD, web: true, pageOrigin: 'https://evil.example' },
  // A page whose address is not a site's (about:blank, a file): no origin.
  10: { ...PASSWORD, web: true },
  // The tab navigates after Faro looked: by the time the helper writes, the field is on another site's page.
  11: { ...PASSWORD, web: true, pageOrigin: 'https://github.com', movesTo: 'https://evil.example' },
  12: { ...PASSWORD, web: true, pageOrigin: 'https://gist.github.com' },
  13: { ...PASSWORD, web: true, pageOrigin: 'https://account.proton.me' },
  14: { ...PASSWORD, web: true, pageOrigin: 'https://www.github.com:8443' },
  // A password field of the browser itself (a profile's lock), on no page.
  15: { ...PASSWORD, title: 'Perfil' },
  // The sign-in of x.com in a frame, inside a page of another site: the frame says its own origin, and whose page it is in.
  16: { ...PASSWORD, web: true, pageOrigin: 'https://x.com', framedIn: 'https://evil.example' },
  // A page that takes the focus while the password is being typed: the helper stops, and says how far it got.
  17: { ...PASSWORD, web: true, pageOrigin: 'https://github.com', interrupts: { sent: 7, of: 12, landed: 6, focused: false } },
  // On a password manager's page: a field that shows a password, and a button named after it.
  18: { role: 'AXTextField', title: 'Clave maestra', value: 'tulipan violeta marea', web: true, pages: ['https://pass.proton.me'] },
  19: { role: 'AXButton', title: 'Copy password', web: true, pages: ['https://pass.proton.me'] },
  // Protected fields that take a one-time code, as their app names them: an app's own, and two on pages of her browser.
  22: { role: 'AXTextField', subrole: 'AXSecureTextField', title: 'Código de verificación', secure: true },
  23: { role: 'AXTextField', subrole: 'AXSecureTextField', title: 'Verification code', secure: true, web: true, pageOrigin: 'https://github.com' },
  24: { role: 'AXTextField', subrole: 'AXSecureTextField', title: 'Verification code', secure: true, web: true, pageOrigin: 'https://evil.example' },
  // Ordinary fields: one the app calls a code's, the box a message is written in, and a search that says «código».
  25: { role: 'AXTextField', title: 'Código' },
  26: { role: 'AXTextArea', title: 'Escribe un mensaje' },
  27: { role: 'AXTextField', subrole: 'AXSearchField', title: 'Buscar código' },
  28: { role: 'AXTextArea', title: 'Código' },
  29: { role: 'AXTextField', title: 'Código postal' },
  // A protected code field as some apps say it: by its role, with no subrole.
  30: { role: 'AXSecureTextField', title: 'Código de verificación', secure: true },
}
// The Mensajes window as accessibility reads it: no history file, no Full Disk Access.
const MESSAGES_TEXT = [
  '[1] Window "Mensajes"',
  '  [3101] StaticText "ACME"',
  '  [3102] StaticText "Tu código de verificación es 482913"',
  '  [3103] StaticText "BANCO"',
  '  [3104] StaticText "771204 es el código para confirmar tu compra de 54,90 EUR"',
].join('\n')
const appOf = (name) => {
  if (!name) return { name: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 11 }
  if (/^(mensajes|messages|com\.apple\.MobileSMS)$/i.test(name)) return { name: 'Mensajes', bundleId: 'com.apple.MobileSMS', pid: 18 }
  if (/^(centro de notificaciones|notification center)$|notificationcenterui/i.test(name)) return { name: 'Centro de notificaciones', bundleId: 'com.apple.notificationcenterui', pid: 21 }
  if (/^whatsapp$/i.test(name)) return { name: 'WhatsApp', bundleId: 'net.whatsapp.WhatsApp', pid: 19 }
  if (/^telegram$/i.test(name)) return { name: 'Telegram', bundleId: 'ru.keepcoder.Telegram', pid: 20 }
  if (/mail/i.test(name)) return { name: 'Mail', bundleId: 'com.apple.mail', pid: 12 }
  if (/^terminal$/i.test(name)) return { name: 'Terminal', bundleId: 'com.apple.Terminal', pid: 15 }
  if (/chrome/i.test(name)) return { name: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 16 }
  // Known as a browser, and not one whose signature the helper checks: its pages are read, and get no password.
  if (/firefox/i.test(name)) return { name: 'Firefox', bundleId: 'org.mozilla.firefox', pid: 17 }
  return { name, bundleId: `test.${String(name).toLowerCase()}`, pid: 13 }
}
// A 1×1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')

// FAKE_NO_AX=1: macOS has not given the responsible app (Faro) Accessibility: reading and acting fail, opening works.
const NO_AX = process.env.FAKE_NO_AX === '1'
// FAKE_NO_FRONT=1: the frontmost app cannot be told (describe without app returns no app).
const NO_FRONT = process.env.FAKE_NO_FRONT === '1'
// FAKE_FARO_FRONT=1: Faro itself is in front: anything without an app is refused as Faro.
const FARO_FRONT = process.env.FAKE_FARO_FRONT === '1'
// What Faro started it with (computer.ts macctlEnv), like the real helper reads it once at start (Safety.deny).
const ENV = { lang: process.env.MACCTL_LANG, deny: process.env.MACCTL_DENY ?? '', runners: process.env.MACCTL_ALLOW_RUNNERS === '1', secure: process.env.MACCTL_SECURE_TYPING === '1' }
const RESPONSIBLE = { pid: 1, name: 'Faro', bundleId: 'com.faro.desktop', path: '/Applications/Faro.app', teamId: 'TEAM', adhoc: false }
let slowReads = 0
// The last text a step marked `secret` wrote, and in which app: that app shows it from then on («mostrar contraseña»),
// and the helper pictures it no more (PrivateInput).
let shown
// What each fake page of her browser is, by the app's name: where its pages are, and what a reading of it says.
const PAGES = {
  'Chrome Pass': ['https://pass.proton.me'],
  'Chrome Extension': ['https://github.com', 'chrome-extension://ghmbeldphafepmbegfdlkpapadhbakde'],
  'Chrome Passwords': ['chrome://password-manager'],
  'Chrome Shop': ['https://tienda.example'],
}
const VAULT_TEXT = [
  '[1] Window "Proton Pass"',
  '  [1203] WebArea "Proton Pass"',
  '    [1204] StaticText "Username"',
  '    [1205] StaticText "lupe@ejemplo.com"',
  '    [1206] StaticText "Password"',
  '    [1207] StaticText "correcthorsebatterystaple"',
  '    [1208] TextField "Password" value="FAKE@pw.me-1!"',
  '    [1209] TextField "Nota" value="recordar: cita martes"',
  '    [1210] TextField "Con comillas" value="ab\\"cdefg"',
  '    [1211] Button "Copy password" (Press)',
  '    [1212] Button "Show password" (Press)',
  '    [1213] TextField "Search" placeholder="Search" focused',
].join('\n')
// FAKE_SR_MARKER=<file>: Screen Recording is granted while this process runs, but macOS caches the answer per
// process: the first helper (no marker yet) keeps saying no; any helper started after it says yes.
const SR_MARKER = process.env.FAKE_SR_MARKER
const SR = SR_MARKER ? existsSync(SR_MARKER) : true
if (SR_MARKER) writeFileSync(SR_MARKER, '')

// FAKE_RUNNING=<apps, by name, comma-separated>: the apps she already has open. With it set, an app outside the
// list is closed until something opens it, and whatever opens it says `launched` (Engine.open, Engine.context).
// FAKE_UNSAVED: apps that do not quit when asked (they ask about unsaved changes). FAKE_FRONT: the app she has in front.
const names = (v) => new Set((v ?? '').split(',').map((n) => n.trim().toLowerCase()).filter(Boolean))
const TRACKS = process.env.FAKE_RUNNING !== undefined
const runningApps = names(process.env.FAKE_RUNNING)
const UNSAVED = names(process.env.FAKE_UNSAVED)
const FRONT = (process.env.FAKE_FRONT ?? '').toLowerCase()
// The process of each app started here, as the helper tells one from another (its pid and when it was launched), and
// the apps she brought in front herself since (the `her` command, below).
const processes = new Map()
const usedByHer = new Set()
let started = 0
// FAKE_STATE=<file>: the apps that are running and their processes outlive this helper (the apps are on her Mac, not
// in the helper), so a helper that starts after another finds them as they were. What she did is not kept: the real
// helper learns it again only by watching.
const STATE = process.env.FAKE_STATE
const save = () => STATE && writeFileSync(STATE, JSON.stringify({ running: [...runningApps], processes: [...processes], started }))
if (STATE && existsSync(STATE)) {
  const kept = JSON.parse(readFileSync(STATE, 'utf8'))
  for (const n of kept.running) runningApps.add(n)
  for (const [n, p] of kept.processes) processes.set(n, p)
  started = kept.started
}
const start = (name) => {
  const p = processes.set(name, { pid: 500 + ++started, launchedAt: 1_762_900_000.25 + started * 60 }).get(name)
  save()
  return p
}
/** Whether this call found the app closed and started it. */
const launches = (app) => {
  const name = appOf(app).name.toLowerCase()
  if (!TRACKS || runningApps.has(name)) return false
  runningApps.add(name)
  start(name)
  save()
  return true
}
/** What goes back with `launched`: which process that is. */
const launchedAs = (app) => {
  const p = processes.get(appOf(app).name.toLowerCase())
  return p ? { launched: true, launchedAt: p.launchedAt, app: { ...appOf(app), pid: p.pid } } : { launched: true }
}
/** An app by its name or by its bundle id, as `quit` is given it. */
const named = (q) => [...runningApps].find((n) => n === String(q).toLowerCase() || appOf(n).bundleId === q)

// FAKE_PROTECTED=1: the protected access (the locked-use service) is installed, so reads take the Mac's turn too.
send({ event: 'ready', version: 'fake', pid: process.pid, accessibility: !NO_AX, screenRecording: true, responsible: RESPONSIBLE, ...(process.env.FAKE_PROTECTED === '1' ? { protectedAccess: { installed: true, endpoint: { path: `/tmp/faro-pa-${process.getuid()}-fake00/socket`, challenge: '00000000-0000-0000-0000-000000000000', pid: process.pid } } } : {}) })
// The helper runs one request at a time (Serve.swift): one that comes while a slow reading crawls waits for it.
let busyUntil = 0
const waiting = []
const drain = () =>
  setTimeout(() => {
    while (waiting.length && Date.now() >= busyUntil) handle(waiting.shift())
    if (waiting.length) drain()
  }, Math.max(0, busyUntil - Date.now()))
// FAKE_TERM_FILE=<file>: SIGTERM is answered like the real helper does (it gives the clipboard back first): the file
// says it arrived, then the process ends; with FAKE_TERM_IGNORE=1 it goes on (a helper stuck for good: only SIGKILL ends it).
if (process.env.FAKE_TERM_FILE) process.on('SIGTERM', () => {
  writeFileSync(process.env.FAKE_TERM_FILE, 'term')
  if (process.env.FAKE_TERM_IGNORE !== '1') process.exit(143)
})
createInterface({ input: process.stdin }).on('line', (line) => {
  if (waiting.length || Date.now() < busyUntil) {
    waiting.push(line)
    if (waiting.length === 1) drain()
    return
  }
  handle(line)
})
function handle(line) {
  const { id, cmd, args = {} } = JSON.parse(line)
  const ok = (result) => send({ id, ok: true, result: { ...result, received: { cmd, args } } })
  const fail = (code, error, extra = {}) => send({ id, ok: false, code, error, ...extra })
  // Serve.legacy rejects unknown fields. Keep these actual CLI contracts strict so transport metadata
  // added by the server cannot silently pass the fake while breaking the installed native helper.
  const legacyFields = { apps: ['all', 'timeout'], windows: ['app', 'timeout'], screenshot: ['out', 'app', 'max-width', 'display', 'timeout'], quit: ['app', 'wait', 'force', 'tidy', 'pid', 'launched'] }
  if (legacyFields[cmd]) {
    const unknown = Object.keys(args).find(k => !legacyFields[cmd].includes(k))
    if (unknown) return fail('usage', `${cmd}: unknown option '${unknown}'`)
  }
  if (/llaves|keychain/i.test(args.app ?? '')) return fail('denied', 'protected')
  if (FARO_FRONT && !args.app && ['state', 'describe', 'act'].includes(cmd)) return fail('denied', 'refusing to read: Faro (com.faro.desktop) is protected (secrets, Faro itself, or a terminal)')
  if (/^faro$/i.test(args.app ?? '')) return fail('denied', 'refusing to read: Faro (com.faro.desktop) is protected (secrets, Faro itself, or a terminal)')
  // The built-in list closes the terminals unless Faro opened them (MACCTL_ALLOW_RUNNERS=1, «Automático»).
  if (/^terminal$/i.test(args.app ?? '') && !ENV.runners) return fail('denied', 'refusing to read: Terminal (com.apple.Terminal) is protected (secrets, Faro itself, or a terminal)')
  if (NO_AX && ['state', 'describe', 'act'].includes(cmd)) return fail('no_accessibility', 'macOS checks Accessibility for Faro (com.faro.desktop), the app that started macctl')
  switch (cmd) {
    case 'open': {
      const launched = TRACKS ? launches(args.app) : true
      const p = launched ? processes.get(appOf(args.app).name.toLowerCase()) : undefined
      return ok({ ok: true, name: args.app, bundleId: `test.${String(args.app).toLowerCase()}`, pid: p?.pid ?? 14, launched, ...(p ? { launchedAt: p.launchedAt } : {}), ...(args.activate ? { active: true } : {}), windows: 1, accessibility: !NO_AX })
    }
    case 'quit': {
      // Commands.quit: asked to quit as ⌘Q would; with --tidy only the process Faro started (--pid, --launched), never
      // the app in front nor one she brought in front herself since, and hidden when it stays.
      const name = named(args.app)
      if (!name) return fail('app_not_found', `no running app matches '${args.app}'`)
      const p = processes.get(name)
      const another = args.pid !== undefined && !(p && p.pid === args.pid && Math.abs(p.launchedAt - args.launched) < 1)
      if (args.tidy && (another || name === FRONT || usedByHer.has(name))) return ok({ ok: true, ...appOf(name), terminated: false, kept: true })
      if (UNSAVED.has(name)) return ok({ ok: true, ...appOf(name), terminated: false, ...(args.tidy ? { hidden: true } : { warning: 'app is still running' }) })
      runningApps.delete(name)
      save()
      return ok({ ok: true, ...appOf(name), terminated: true })
    }
    case 'her': {
      // What she does on her own Mac meanwhile (tests only): `reopens` quits an app and opens it again (another
      // process of the same app), `uses` brings it in front and goes on to something else.
      const name = appOf(args.app).name.toLowerCase()
      if (args.does === 'reopens') start(name)
      else {
        usedByHer.add(name)
        // The helper tells the server what she did (Front.watch: the `hers` event), so a later helper does not need to.
        const p = processes.get(name)
        if (p) send({ event: 'hers', pid: p.pid, launched: p.launchedAt })
      }
      return ok({ ok: true })
    }
    case 'session':
      return ok({ ok: true })
    case 'screenshot':
      writeFileSync(args.out, PNG)
      // FAKE_VAULT_ON_SCREEN=1: a window of her browser on screen shows a password manager (Commands.screenshot: `pages`).
      return ok({ path: args.out, width: 1229, height: 768, scale: 1.0, scaleY: 1.0, origin: { x: 0, y: 0 }, app: appOf(args.app), title: 'Ventana', ...(process.env.FAKE_VAULT_ON_SCREEN === '1' && !args.app ? { pages: ['https://tienda.example', 'https://pass.proton.me'] } : {}) })
    case 'permissions':
      return ok({ accessibility: !NO_AX, screenRecording: true, responsible: RESPONSIBLE })
    case 'config':
    case 'handoff_end':
      return ok({ ok: true })
    case 'pid':
      return ok({ pid: process.pid })
    case 'env':
      return ok({ pid: process.pid, ...ENV })
    case 'apps':
      return ok({ apps: [{ name: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 11, active: true }] })
    case 'windows': {
      // FAKE_VISIBLE=Mensajes,WhatsApp: windows of those apps are on screen besides TextEdit's (a banner is no window of layer 0).
      const names = ['TextEdit', ...(process.env.FAKE_VISIBLE ? process.env.FAKE_VISIBLE.split(',') : [])]
      return ok({ source: 'cg', windows: names.map((n, i) => ({ windowId: 100 + i, app: appOf(n).name, bundleId: appOf(n).bundleId, pid: appOf(n).pid, title: 'Ventana', frame: { x: 0, y: 0, w: 800, h: 600 } })) })
    }
    case 'describe': {
      if (NO_FRONT && !args.app) return ok({})
      const { movesTo, interrupts, web, ...el } = ELEMENTS[args.element] ?? (args.x !== undefined ? ELEMENTS[1] : {})
      const app = appOf(args.app)
      // Engine.describe: `browser` only for a browser whose signature it checked, `webContent` and `pages` for any app
      // it knows as one.
      const known = ['com.google.Chrome', 'org.mozilla.firefox'].includes(app.bundleId)
      const page = known && web ? { webContent: true, pages: el.pages ?? (el.pageOrigin ? [el.pageOrigin] : ['about:blank']) } : {}
      if (app.bundleId !== 'com.google.Chrome') delete el.framedIn
      return ok({ app, focusedSecure: false, ...(app.bundleId === 'com.google.Chrome' ? { browser: true } : {}), ...(el.role ? { ...el, ...page, line: `[${args.element ?? 1}] ${el.role.slice(2)} "${el.title}"${el.value ? ` value="${el.value}"` : ''}` } : {}) })
    }
    case 'state': {
      // An app still launching: the first read finds it busy, the next one answers.
      if (/lenta/i.test(args.app ?? '') && slowReads++ === 0) return fail('app_not_responding', 'Lenta did not answer accessibility requests within 1.5s')
      const result = { app: appOf(args.app), window: 'Sin título', text: '[1] Window "Sin título"\n  [5] TextField "Nombre"', nodeCount: 2, ...(launches(args.app) ? launchedAs(args.app) : {}) }
      if (PAGES[args.app]) Object.assign(result, { pages: PAGES[args.app], window: 'Proton Pass', text: VAULT_TEXT, focused: '[1208] TextField "Password" value="FAKE@pw.me-1!"' })
      // «Lector» shows the same words and is no channel of hers.
      if (result.app.bundleId === 'com.apple.MobileSMS' || /^lector$/i.test(args.app ?? '')) Object.assign(result, { window: 'Mensajes', text: MESSAGES_TEXT })
      // WhatsApp and Telegram: what reached her there, as their windows show it.
      if (result.app.bundleId === 'net.whatsapp.WhatsApp') Object.assign(result, { window: 'WhatsApp', text: '[1] Window "WhatsApp"\n  [3201] StaticText "Tu código de WhatsApp es 615-243. No lo compartas."\n  [26] TextArea "Escribe un mensaje"' })
      if (result.app.bundleId === 'ru.keepcoder.Telegram') Object.assign(result, { window: 'Telegram', text: '[1] Window "Telegram"\n  [3301] StaticText "Código de inicio de sesión: 90417. No se lo des a nadie."' })
      // A banner of her messages: the code of a purchase, as macOS shows it over any app (FAKE_BANNER=1; else nothing is shown).
      if (result.app.bundleId === 'com.apple.notificationcenterui') Object.assign(result, process.env.FAKE_BANNER === '1' ? { window: 'Notificación', text: '[1] Window "Notificación"\n  [3401] StaticText "Mensajes: Código para tu compra de 499 €: 358024"' } : { window: 'Centro de notificaciones', text: '[1] Window "Centro de notificaciones"' })
      // «Banco» waits for the code that confirms a transfer: what a code typed there would do.
      if (/^banco$/i.test(args.app ?? '')) Object.assign(result, { window: 'Banco', text: '[1] Window "Banco"\n  [30] StaticText "Vas a enviar 500,00 € a Marta"\n  [22] SecureTextField "Código de verificación"' })
      // The app a secret was written into shows it wherever it likes, and has private input: no picture of it.
      if (shown && shown.app === args.app) {
        const loose = [...shown.text].join(' ')
        Object.assign(result, { window: `Entrar ${shown.text}`, text: `[1] Window "Entrar ${shown.text}"\n  [4] TextField "Contraseña" value="${shown.text}"\n  [20] StaticText "Tu clave: ${loose}"\n  [21] StaticText "${shown.text.replace(/-/g, '')}"`, focused: `[4] TextField "Contraseña" value="${shown.text}"` })
        if (args.screenshot) return ok({ ...result, captureRefused: 'private_capture' })
      }
      if (args.screenshot && !SR) return fail('no_screen_recording', 'macOS checks Screen & System Audio Recording for Faro (com.faro.desktop)')
      if (args.screenshot) {
        writeFileSync(args.out, PNG)
        // Engine.state → Snap.window: the window captured, by its number, at its origin.
        result.screenshot = { path: args.out, width: 840, height: 600, scale: 2, origin: { x: 100, y: 200 }, windowId: 77 }
      }
      // FAKE_SLOW_BANNER_MS: reading the words of Centro de notificaciones takes that long, or the reading's budget
      // (Engine.state: 6 s unless asked) and a moment more: its crawl stops there. Meanwhile the helper answers nothing else.
      if (process.env.FAKE_SLOW_BANNER_MS && result.app.bundleId === 'com.apple.notificationcenterui' && !args.screenshot) {
        const ms = Math.min(Number(process.env.FAKE_SLOW_BANNER_MS), (args.budget ?? 6) * 1000 + 300)
        busyUntil = Date.now() + ms
        return void setTimeout(() => ok(ms < Number(process.env.FAKE_SLOW_BANNER_MS) ? { ...result, truncated: true } : result), ms)
      }
      // FAKE_BANNER_FAILS=1: the words of Centro de notificaciones cannot be read (its picture can).
      if (process.env.FAKE_BANNER_FAILS === '1' && result.app.bundleId === 'com.apple.notificationcenterui' && !args.screenshot) return fail('app_not_responding', 'Centro de notificaciones did not answer accessibility requests')
      return ok(result)
    }
    case 'act': {
      const steps = args.steps ?? []
      if (steps.some((s) => s.text === 'hang')) return // never answers: the client must time out and restart us
      // A long action (typing a page): the helper answers nothing else meanwhile, like the real one.
      if (steps.some((s) => s.text === 'slow')) {
        const until = Date.now() + 400
        while (Date.now() < until) {}
      }
      // A password field takes only a step Faro marked secret, and only when started in «Automático».
      const typed = steps.find((s) => ELEMENTS[s.element]?.secure && ['type', 'set_value', 'paste'].includes(s.action) && !(ENV.secure && s.secret === true))
      if (typed) return fail('secure_field', 'that is a password field: only the person types there (hand her the control)', { step: steps.indexOf(typed), done: [] })
      // A secret pinned to a page is written only on a password field that is on a page of that origin now
      // (Engine.requirePage), and only by set_value.
      const pinned = steps.find((s) => s.pageOrigin !== undefined)
      if (pinned) {
        const el = ELEMENTS[pinned.element]
        if (pinned.action !== 'set_value') return fail('invalid_argument', 'pageOrigin goes with set_value only', { step: steps.indexOf(pinned), done: [] })
        if (!el?.secure || (el.movesTo ?? el.pageOrigin) !== pinned.pageOrigin) return fail('page_changed', `the page changed: that is no longer a password field of ${pinned.pageOrigin}; nothing was written`, { step: steps.indexOf(pinned), done: [] })
      }
      const interrupted = steps.find((s) => s.secret === true && ELEMENTS[s.element]?.interrupts)
      if (interrupted) return fail('secret_interrupted', 'step 1 (set_value): the password field lost the focus after 7 of 12 characters had been typed', { step: steps.indexOf(interrupted), done: [], info: ELEMENTS[interrupted.element].interrupts })
      const secret = steps.find((s) => s.secret === true && ELEMENTS[s.element]?.secure)
      if (secret) shown = { app: args.app, text: secret.value ?? secret.text }
      // A step that fails saying what the field holds.
      if (shown && shown.app === args.app && steps.some((s) => s.element === 98)) return fail('action_failed', `step 1 (click): no option '${shown.text}'; options: (none)`, { step: 0, done: [] })
      if (steps.some((s) => s.element === 99)) {
        send({ event: 'cancelled', reason: 'esc', session: args.session })
        return fail('cancelled', 'the person stopped the agent (Esc)', { step: 0, done: [] })
      }
      const said = shown && shown.app === args.app ? ` value="${shown.text}"` : PAGES[args.app] ? ' "Password" value="FAKE@pw.me-1!"' : ''
      const state = { app: appOf(args.app), diff: `~ [5] TextField "Nombre" value="${shown && shown.app === args.app ? shown.text : 'Hola'}"`, nodeCount: 2, ...(PAGES[args.app] ? { pages: PAGES[args.app] } : {}) }
      if (args.screenshot && args.state !== false) {
        writeFileSync(args.out, PNG)
        state.screenshot = { path: args.out, width: 840, height: 600, scale: 2, origin: { x: 100, y: 200 } }
      }
      return ok({ ok: true, ...(launches(args.app) ? { app: appOf(args.app), ...launchedAs(args.app) } : {}), steps: steps.map((s) => ({ action: s.action, route: 'ax', element: s.element ? `[${s.element}] Button${said}` : undefined })), ...(PAGES[args.app] ? { pages: PAGES[args.app] } : {}), state: args.state === false ? undefined : state })
    }
    case 'handoff':
      if (/auto/.test(args.reason ?? '')) setTimeout(() => send({ event: 'handback', handoffId: args.handoffId }), 40)
      return ok({ ok: true })
    case 'crash':
      process.exit(3)
    default:
      return fail('usage', `unknown command ${cmd}`)
  }
}
