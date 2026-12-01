// Saca las capturas: abre la interfaz construida (work/ui, por file://) en ventanas OCULTAS de Electron contra el
// Faro del rodaje, hace lo que haría una persona (escribir, tocar) y guarda cada estado con las medidas de lo que el
// corto anima encima (meta.json, en píxeles CSS de la ventana). Lo lanza shots.ts; no se usa suelto.
import { app, BrowserWindow, nativeTheme } from 'electron'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const job = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--job') + 1], 'utf8'))
const EN = job.lang === 'en'
const L = (es, en) => (EN ? en : es)
mkdirSync(job.out, { recursive: true })
app.setName('FaroCortoCapturas')
app.setPath('userData', job.profile)
app.commandLine.appendSwitch('force-color-profile', 'srgb')
// el idioma de la interfaz sale del último visto (localStorage) y del navegador: se fijan los dos
app.commandLine.appendSwitch('lang', EN ? 'en-GB' : 'es-ES')
app.dock?.hide()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const PRELOAD = join(job.profile, '..', 'puente.cjs')
mkdirSync(join(job.profile, '..'), { recursive: true })
writeFileSync(PRELOAD, `window.faroDesktop = { serverUrl: ${JSON.stringify(job.server)}, token: ${JSON.stringify(job.token)}, languages: [${JSON.stringify(job.lang)}], locale: ${JSON.stringify(EN ? 'en-GB' : 'es-ES')}, getLoginItem: async () => true, setLoginItem: async (v) => v }\n`)
const meta = (() => { try { return JSON.parse(readFileSync(join(job.out, 'meta.json'), 'utf8')) } catch { return {} } })()
const want = (step) => !job.only || job.only.includes(step)

const MAC = job.mac ?? { w: 1280, h: 800 }
const PHONE = { w: 393, h: 852 }
/** La Bitácora entera, de arriba a «Lo que viene» abierto: el corto la recorre con la cámara. */
const TALL = { w: MAC.w, h: Math.round(MAC.w * 0.96) }
/** Ventana de 1240×775 (16:10, desde 1180 px) para que el Lector de artículos se abra como panel al lado del chat. */
const WIDE = job.readme ? MAC : { w: 1240, h: 775 }

/**
 * `app`: la interfaz cree que está dentro de la app de la Mac (window.faroDesktop, lo que le da el preload de verdad):
 * aquí va lo mínimo de ese puente —dónde está el servidor y con qué llave—. Solo se usa para Ajustes, que en la app
 * enseña «Tu iPhone» y «Esta Mac»; el resto se captura sin él (con él la interfaz se guarda la acuarela mientras la
 * ventana no está delante, y esta nunca lo está).
 * `clock`: la hora que ve la página (ms desde 1970): la mañana siguiente, para la Bitácora del encargo.
 */
async function open(kind, { dark = false, app: asApp = false, size, clock } = {}) {
  const box = size ?? (kind === 'phone' ? PHONE : MAC)
  let preload
  if (asApp) preload = PRELOAD
  if (clock) {
    preload = join(job.profile, '..', `reloj-${clock}.cjs`)
    writeFileSync(preload, `(() => { const R = Date; const off = ${clock} - R.now(); class D extends R { constructor(...a) { if (a.length) super(...a); else super(R.now() + off) } static now() { return R.now() + off } } window.Date = D })()\n`)
  }
  const win = new BrowserWindow({ show: false, width: box.w, height: box.h, useContentSize: true, enableLargerThanScreen: true, frame: false, webPreferences: { partition: `corto-${kind}${dark ? '-oscuro' : ''}${asApp ? '-app' : ''}${clock ? '-reloj' : ''}`, backgroundThrottling: false, ...(preload ? { preload, contextIsolation: false, sandbox: false } : {}) } })
  win.phone = kind === 'phone'
  win.url = () => `file://${job.ui}?still&${kind === 'phone' ? 'mobile&' : ''}c=${Date.now()}#server=${job.server}&token=${job.token}`
  await win.loadURL(win.url())
  await sleep(1200)
  // la interfaz fija su idioma al arrancar con el último que vio: se le dice cuál y se vuelve a cargar
  await win.webContents.executeJavaScript(`localStorage.setItem('faro.lang', ${JSON.stringify(job.lang)}); localStorage.removeItem('faro.locale')`)
  await reload(win)
  return win
}
/** Vuelve a cargar la interfaz: en el iPhone, el chat que abre es el último que se usó (el de la Mac, si fue allí). */
async function reload(win) {
  await win.loadURL(win.url())
  await sleep(3200)
  await safeAreas(win)
}
const js = (win, code) => win.webContents.executeJavaScript(code, true)
// el iPhone de verdad deja sitio a la isla y a la barra de inicio: las medidas que da iOS a una app en un iPhone de
// 393×852 (se vuelven a poner antes de cada captura, por si la página se recargó)
const safeAreas = async (win) => { if (win.phone) { await js(win, `document.documentElement.style.setProperty('--safe-top', '59px'); document.documentElement.style.setProperty('--safe-bottom', '34px')`); await sleep(250) } }

/**
 * Las medidas de lo que el corto anima encima. Cada una es un selector, [selector, índice] (negativo: desde el
 * final) o { sel, i, has, sub }: el elemento cuyo texto contiene `has`, o solo el trozo de texto `sub` dentro de él.
 */
const MEASURE = `(rects) => {
  const out = {}
  const box = (r) => [Math.round(r.x * 10) / 10, Math.round(r.y * 10) / 10, Math.round(r.width * 10) / 10, Math.round(r.height * 10) / 10]
  for (const [k, v] of Object.entries(rects)) {
    const o = typeof v === 'string' ? { sel: v } : Array.isArray(v) ? { sel: v[0], i: v[1] } : v
    let all = [...document.querySelectorAll(o.sel)]
    if (o.has) all = all.filter((e) => (e.textContent || '').includes(o.has))
    const i = o.i ?? 0
    const e = all[i < 0 ? all.length + i : i]
    if (!e) continue
    if (!o.sub) { out[k] = box(e.getBoundingClientRect()); continue }
    const walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT)
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const at = n.textContent.indexOf(o.sub)
      if (at < 0) continue
      const range = document.createRange()
      range.setStart(n, at)
      range.setEnd(n, at + o.sub.length)
      out[k] = box(range.getBoundingClientRect())
      break
    }
  }
  return out
}`
/**
 * Una marca de 8×8 px en la esquina de arriba a la izquierda, de un verde que la interfaz no usa: dice si un fotograma
 * es de antes o de después de ponerla o quitarla.
 */
const MARK_ID = 'corto-marca'
const putMark = (win, on) => js(win, on ? `(() => { if (document.getElementById('${MARK_ID}')) return; const m = document.createElement('div'); m.id = '${MARK_ID}'; m.style.cssText = 'position:fixed;left:0;top:0;width:8px;height:8px;background:rgb(1,254,3);z-index:2147483647;pointer-events:none'; document.documentElement.appendChild(m) })()` : `document.getElementById('${MARK_ID}')?.remove()`)
/**
 * ¿Lleva este fotograma la marca? Se mira el píxel (4, 4), dentro de ella a cualquier densidad. BGRA o RGBA: el verde
 * va en medio, y el rojo y el azul casi a cero en los dos órdenes.
 */
function marked(img) {
  const { width, height } = img.getSize()
  const bmp = img.toBitmap()
  const f = Math.round(Math.sqrt(bmp.length / 4 / (width * height))) || 1
  const at = (4 * width * f + 4) * 4
  return bmp[at + 1] >= 245 && bmp[at] <= 12 && bmp[at + 2] <= 12
}
/** Captura hasta que la marca está (`on`) o ya no está: así se sabe que el fotograma es de después del cambio. */
async function captureWhen(win, on, timeout = 6000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    // una ventana oculta no siempre vuelve a pintar sola: se le pide
    win.webContents.invalidate()
    await sleep(120)
    const img = await win.webContents.capturePage()
    if (marked(img) === on) return img
  }
  return null
}
/**
 * Lo que se guarda es lo que se mide. Una ventana oculta puede devolver un fotograma de antes (el del chat antes de
 * desplazarse, el chat vacío antes de su pregunta), y la página puede estar aún moviéndose. La marca se pone hasta
 * verla, se quita y se mide, y vale la primera captura sin ella (es de después de quitarla) si lo medido no ha cambiado
 * al volver a medir: el fotograma y las medidas son del mismo momento. Si no se queda quieta, falla en vez de guardar
 * medidas que no caen donde lo que marcan.
 */
async function settled(win, rects) {
  const measure = () => js(win, `(${MEASURE})(${JSON.stringify(rects)})`)
  for (let i = 0; i < 8; i++) {
    await putMark(win, true)
    const seen = await captureWhen(win, true)
    await putMark(win, false)
    const before = await measure()
    const img = seen && (await captureWhen(win, false))
    const after = await measure()
    if (img && JSON.stringify(before) === JSON.stringify(after)) return { img, found: after }
    await sleep(400)
  }
  throw new Error('la ventana no deja una captura quieta y al día')
}
async function shot(win, name, rects = {}, extra) {
  await safeAreas(win)
  const { img, found } = await settled(win, rects)
  writeFileSync(join(job.out, name + '.png'), img.toPNG())
  meta[name] = { size: img.getSize(), rects: found, ...(extra ? { extra } : {}) }
  writeFileSync(join(job.out, 'meta.json'), JSON.stringify(meta, null, 1))
  const missing = Object.keys(rects).filter((k) => !found[k])
  console.log('✓', name, Object.keys(found).join(' '), missing.length ? `· sin medir: ${missing.join(' ')}` : '')
}
const click = (win, sel, n = 0) => js(win, `(() => { const all = document.querySelectorAll(${JSON.stringify(sel)}); const e = all[${n} < 0 ? all.length + ${n} : ${n}]; if (!e) return false; e.click(); return true })()`)
const clickText = (win, re, sel = 'button, a, [role=button]') => js(win, `(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => ${re}.test((x.textContent || '').trim())); if (!e) return false; e.click(); return true })()`)
async function until(win, code, timeout = 30000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    if (await js(win, code).catch(() => false)) return true
    await sleep(250)
  }
  console.log('… no llegó:', code.slice(0, 80))
  return false
}
const place = async (win, n) => { await click(win, 'header.top nav.places button.place', n); await sleep(1400) }
const phonePlace = async (win, n) => { await click(win, 'nav.dock button.place', n); await sleep(1400) }
/** Una sesión nueva con el agente que está en pantalla (lo que hace «Nueva» en la hoja de sesiones, o el menú de la Mac). */
async function newSession(win) {
  await js(win, `window.dispatchEvent(new CustomEvent('faro:new-conversation'))`)
  await sleep(1300)
}
async function say(win, text) {
  await js(win, `document.querySelector('form.composer textarea').focus()`)
  await win.webContents.insertText(text)
  await sleep(350)
  // en la Mac ↩ envía; en el iPhone ↩ es una línea nueva y envía el botón: el botón vale para las dos
  await click(win, 'form.composer button.round.send')
}
const idle = (win, timeout = 60000) => until(win, `!document.querySelector('button.round.halt') && document.querySelectorAll('.row.his').length > 0`, timeout)
/**
 * El título corto que Faro le da al chat (agents/titles.ts), ya puesto arriba: hasta entonces el chat se llama con
 * sus primeras palabras (`asked`).
 */
const titled = (win, asked) => until(win, `(() => { const t = document.querySelector('button.who .who-title'); return !!t && !t.textContent.includes(${JSON.stringify(asked.slice(0, 14))}) })()`, 15000)
const css = async (win, text) => win.webContents.insertCSS(text)
/**
 * Su puntero sobre la página, con eventos de verdad (entra, se desliza y se queda quieto): lo que hace la luz del faro
 * al leer una gráfica. `to`: dónde se queda, en píxeles CSS de la ventana.
 */
async function hover(win, to) {
  const from = { x: to.x - 140, y: to.y + 60 }
  for (let i = 0; i <= 10; i++) {
    win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(from.x + ((to.x - from.x) * i) / 10), y: Math.round(from.y + ((to.y - from.y) * i) / 10) })
    await sleep(45)
  }
  await sleep(1200)
}
/** …y se va de la ventana (que nada se quede encendido bajo el puntero en las capturas de después). */
async function away(win) {
  win.webContents.sendInputEvent({ type: 'mouseMove', x: 1, y: 1 })
  win.webContents.sendInputEvent({ type: 'mouseLeave', x: 1, y: 1 })
  await sleep(500)
}
/** Ajustes se cierra con el mismo botón que lo abre. */
const closeSettings = async (win) => { await click(win, 'header.top button.corner'); await sleep(900) }

// ── El Faro del rodaje, por su API (lo que hace la app de la Mac, con su llave) ─────────────────────────────────────
async function api(path, body, strong = false) {
  const r = await fetch(job.server + path, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${job.token}`, 'content-type': 'application/json', ...(strong ? { 'x-faro-strong': job.strong } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`)
  return r.json()
}
const mainId = async () => (await api('/api/agents')).find((a) => a.role === 'main').id
/** El chat del agente principal en el que ella dijo esas palabras. */
async function chatWith(text) {
  const main = await mainId()
  for (const c of await api(`/api/agents/${main}/conversations`)) {
    const list = await api(`/api/conversations/${c.id}/messages`)
    const rows = Array.isArray(list) ? list : (list.messages ?? [])
    if (rows.some((m) => m.role === 'user' && String(m.content).includes(text.slice(0, 24)))) return c.id
  }
  throw new Error('no encuentro el chat de: ' + text)
}
/** Una tarjeta de permiso que sigue abierta en ese chat. */
const pending = async (conversationId, tool) => (await api('/api/approvals?status=pending')).find((a) => a.conversationId === conversationId && (!tool || a.tool === tool))

const ASK = {
  teide: L('Mañana vuelo a Tenerife. ¿Miras cómo se sube al Teide?', 'I fly to Tenerife tomorrow. Can you look up how to climb Mount Teide?'),
  lecturas: L('¿Me reúnes buenas lecturas para preparar los senderos y el norte de la isla?', 'Can you gather a few good reads on the island’s trails and north coast?'),
  laminas: L('Ármame en láminas un plan tranquilo de tres días y pregúntame la ruta del jueves.', 'Put together a calm three-day plan in slides and ask me about Thursday’s route.'),
  prueba: L('¿Me sacas el pase del sendero del jueves y me enseñas los pasos?', 'Can you book Thursday’s trail pass and show me the steps?'),
  mes: L('¿Cómo va mi mes?', 'How is my month going?'),
  regalo: L('¿Qué le regalo a mamá?', 'What should I give Mum as a gift?'),
  facturas: L('Pasa las facturas de octubre a la hoja Gastos 2026.', "Put October's invoices into the Expenses 2026 sheet."),
  fotos: L('¿Me pasas las fotos del Teide que tengo en la Mac?', 'Can you send me the Teide photos from my Mac?'),
  pagar: L('Paga ahora mismo la toalla y la crema solar del carrito.', 'Pay for the towel and sunscreen in the cart, right now.'),
  encargo: L('Mañana mira si encuentras la maleta de cabina por menos de 60 € y cómprala.', 'Tomorrow, see if you can find that cabin suitcase for under €60, and buy it.'),
  correo: L('Escríbele a Lucía para comer el jueves.', 'Write to Lucía about lunch on Thursday.'),
}
/** El título de la tarea que programa el encargo (demo/model.mjs ERRAND.title). */
const ERRAND = L('Buscar la maleta de cabina', 'Look for the cabin suitcase')
/** Lo que se ve de una tarjeta de permiso. */
const P = '.view:not([inert]) article.ask.permit'
const PERMIT = { card: P, amount: `${P} .permit-amount`, site: `${P} .permit-site`, rows: `${P} .ask-rows`, yes: `${P} .ask-answers .btn.primary`, proof: `${P} .ask-proof`, said: ['.view:not([inert]) .said.hers', -1] }

const steps = {
  // La Bitácora entera (en una ventana alta: el corto la recorre), cerrada y con «Lo que viene» abierto.
  async bitacora(mac, _phone, _macApp, tall) {
    for (const win of [tall, mac]) await place(win, 0)
    const rects = { light: '.bt-light', head: '.bt-head', hello: '.bt-hello', sum: '.bt-sum', done: '#bt-done', day: '#bt-day', coming: '.coming', toggle: '.coming-toggle' }
    await shot(tall, 'bitacora-a', rects)
    await click(tall, '.coming-toggle')
    await sleep(1500)
    await shot(tall, 'bitacora-b', { ...rects, open: '.coming .coming-day' })
    await click(tall, '.coming-toggle')
    // la del README, en la ventana de siempre, y la misma de noche (el <picture> del README cambia una por otra: tienen
    // que contar lo mismo, antes de que los chats de después llenen la Bitácora)
    if (job.readme) {
      await shot(mac, 'bitacora-b', rects)
      if (want('oscuro')) {
        nativeTheme.themeSource = 'dark'
        const night = await open('mac', { dark: true })
        await place(night, 0)
        await shot(night, 'bitacora-noche', { light: '.bt-light' })
        night.destroy()
        nativeTheme.themeSource = 'light'
        await sleep(600)
      }
    }
  },
  // Ajustes (como se ve en la app de la Mac) y, dentro, el Cofre (antes de navegar: sin sesiones abiertas).
  async ajustes(mac, _phone, macApp) {
    for (const [win, name] of [[macApp, 'ajustes'], [mac, 'cofre']]) {
      await place(win, 0)
      await click(win, 'header.top button.corner')
      await sleep(1300)
      if (name === 'ajustes') await shot(win, 'ajustes', { sheet: '[role=dialog], .sheet, dialog' })
      else {
        await clickText(win, L('/Contraseñas y tarjetas/', '/Passwords and cards/'))
        await sleep(1400)
        await shot(win, 'cofre', { sheet: '[role=dialog], .sheet, dialog', lead: '[role=dialog] p, .sheet p, dialog p', rows: '[role=dialog] ul, .sheet ul, dialog ul' })
      }
      await closeSettings(win)
    }
  },
  // Finanzas: arriba lo que tiene, la marea de su neto y el pulso del mes (primero sin su tinta ni su aguada, para que
  // el corto los trace), y luego ella lee la marea con la luz del faro: la cifra grande dice el neto de ese día.
  async finanzas(mac) {
    await place(mac, 2)
    await sleep(1800)
    const rects = { spend: '.fz-spend', figures: '.fz-figures', month: '.fz-head-low .fz-month', head: '.fz-head', tide: '.fz-tide', pulse: '.fz-pulse', months: '.fz-months' }
    const key = await css(mac, '.fz-tide svg, .fz-pulse svg { visibility: hidden !important }')
    await sleep(300)
    await shot(mac, 'finanzas-a', rects)
    await mac.webContents.removeInsertedCSS(key)
    await sleep(300)
    await shot(mac, 'finanzas', rects)
    // el día más alto de la marea (el de la nómina): su marca de máximo dice dónde; la marea se lee por el día, así que
    // el puntero se queda un poco por debajo, sin tapar la luz
    const at = await js(mac, `(() => { const top = [...document.querySelectorAll('.fz-tide .fz-extreme line')].map((l) => l.getBoundingClientRect()).sort((a, b) => a.y - b.y)[0]; return top ? { x: Math.round(top.x + top.width / 2), y: Math.round(top.y + 42) } : null })()`)
    if (!at) return console.log('… la marea no tiene máximo')
    await hover(mac, at)
    await shot(mac, 'finanzas-luz', { ...rects, look: '.fz-figure-look' }, { at })
    await away(mac)
  },
  // El chat vacío: el faro de la app, donde aterriza el del corto.
  async vacio(mac) {
    await place(mac, 1)
    await newSession(mac)
    // el haz, quieto en la captura, lo pinta vivo el corto: aquí se guarda el faro sin él
    const key = await css(mac, '.chat-empty .lh-beam { visibility: hidden !important }')
    await sleep(300)
    await shot(mac, 'vacio', { light: '.chat-empty .lighthouse', hello: '.chat-empty h1', ideas: '.chat-empty .chat-ideas' })
    await mac.webContents.removeInsertedCSS(key)
  },
  // Faro navega: la página, en vivo, dentro de la conversación.
  async vivo(mac) {
    await place(mac, 1)
    await newSession(mac)
    await say(mac, ASK.teide)
    const rects = { stage: '.live-stage', site: '.live-site', take: '.live-acts .btn', work: ['.work-line', -1], said: ['.said.hers', -1], who: 'button.who' }
    await sleep(500)
    await shot(mac, 'vivo-0', rects)
    await until(mac, `(() => { const i = document.querySelector('.live-stage img'); return !!i && i.naturalWidth > 0 })()`, 40000)
    // un estado tras cada paso del guion del modelo (demo/model.mjs → BROWSE), que va a `pace` ms por paso: cada
    // captura a mitad de su paso, contado desde el primero (lo que tarde una en quedarse quieta no retrasa las demás)
    const pace = job.pace
    const t0 = Date.now() + pace * 0.5
    for (let i = 1; i <= 6; i++) {
      await sleep(Math.max(0, t0 + (i - 1) * pace - Date.now()))
      // el puntero de Faro de verdad se queda en la captura del README; en las del corto lo anima el corto
      if (i === 2) await shot(mac, 'vivo-mano', rects)
      const key = await css(mac, '.live-hand { visibility: hidden !important }')
      await sleep(150)
      await shot(mac, 'vivo-' + i, rects)
      await mac.webContents.removeInsertedCSS(key)
    }
    await idle(mac, 60000)
    await titled(mac, ASK.teide)
    await sleep(800)
    await shot(mac, 'vivo-fin', { answer: ['.row.his', -1], work: ['.work-line', -1], who: 'button.who' })
  },
  // Una gráfica en la conversación: primero solo los ejes (para que el corto la trace) y luego entera.
  async grafica(mac) {
    await place(mac, 1)
    await newSession(mac)
    await say(mac, ASK.mes)
    await until(mac, `document.querySelectorAll('.vis-chart svg').length >= 1`, 40000)
    await idle(mac)
    await titled(mac, ASK.mes)
    await sleep(1200)
    const rects = { vis: 'section.vis', line: ['.vis-chart .plot-box svg', 0], said: ['.said.hers', -1], answer: ['.row.his', -1], who: 'button.who' }
    const key = await css(mac, '.vis-chart .plot-box svg path, .vis-chart .plot-box svg circle, .vis-chart .plot-box svg rect { visibility: hidden !important }')
    await sleep(400)
    await shot(mac, 'grafica-a', rects)
    await mac.webContents.removeInsertedCSS(key)
    await sleep(400)
    await shot(mac, 'grafica-b', rects)
    // y ella la explora: la luz del faro cae sobre el día más alto de la línea (el de la nómina: el modelo la dibuja con
    // los movimientos del banco del rodaje) y su ficha dice el saldo de ese día. Dónde está ese día lo dice la línea
    // misma: su punto más alto (las rayas de la cuadrícula, planas, no cuentan).
    const at = await js(mac, `(() => {
      const s = document.querySelector('.vis-chart .ex-surface')?.getBoundingClientRect()
      const svg = document.querySelector('.vis-chart .plot-box svg')
      if (!s || !svg) return null
      const box = svg.getBoundingClientRect()
      let top = null
      for (const p of svg.querySelectorAll('path')) {
        const r = p.getBoundingClientRect()
        if (r.width < box.width * 0.5 || r.height < 10) continue
        const m = p.getScreenCTM()
        const n = p.getTotalLength()
        for (let i = 0; i <= 400; i++) {
          const q = p.getPointAtLength((n * i) / 400)
          const y = m.b * q.x + m.d * q.y + m.f
          if (!top || y < top.y) top = { x: m.a * q.x + m.c * q.y + m.e, y }
        }
      }
      return top ? { x: Math.round(top.x), y: Math.round(s.y + s.height * 0.35) } : null
    })()`)
    if (!at) return console.log('… la gráfica no tiene línea')
    await hover(mac, at)
    await shot(mac, 'grafica-c', { ...rects, ficha: '.vis-chart .ex-ficha', dot: '.vis-chart .ex-dot', surface: '.vis-chart .ex-surface' }, { at })
    await away(mac)
  },
  // «Recuerda»: la misma conversación, en la Mac y en el iPhone.
  async regalo(mac, phone) {
    await place(mac, 1)
    await newSession(mac)
    await say(mac, ASK.regalo)
    await sleep(450)
    const rects = { said: ['.said.hers', -1], answer: ['.row.his', -1], who: 'button.who' }
    await shot(mac, 'regalo-a', rects)
    await idle(mac)
    await titled(mac, ASK.regalo)
    await sleep(1000)
    await shot(mac, 'regalo-b', rects)
    // el iPhone abre el último chat que se usó: este
    await reload(phone)
    await phonePlace(phone, 1)
    await until(phone, `[...document.querySelectorAll('.said.hers')].some((e) => e.textContent.includes(${JSON.stringify(ASK.regalo.slice(0, 12))}))`, 15000)
    await sleep(800)
    await shot(phone, 'ph-regalo', rects)
  },
  // La Mac por dentro: lo que pidió y lo que Faro hizo en sus apps (la ventana pequeña del momento «mac»).
  async macchat(mac) {
    await place(mac, 1)
    await newSession(mac)
    await say(mac, ASK.facturas)
    const rects = { said: ['.said.hers', -1], answer: ['.row.his', -1], who: 'button.who' }
    await sleep(450)
    await shot(mac, 'mac-chat-a', rects)
    await idle(mac)
    await titled(mac, ASK.facturas)
    await sleep(900)
    await shot(mac, 'mac-chat', rects)
  },
  // Una foto y un vídeo de la Mac, en el chat del iPhone.
  async archivos(_mac, phone) {
    await reload(phone)
    await phonePlace(phone, 1)
    await newSession(phone)
    // los controles del reproductor de Chromium no son los del iPhone: el corto pinta encima su línea de avance
    await css(phone, 'figure.film video::-webkit-media-controls { display: none !important } figure.film video::-webkit-media-controls-enclosure { display: none !important }')
    await say(phone, ASK.fotos)
    // el modelo del rodaje tarda un poco en pasarlas (demo/model.mjs): antes, lo que pidió y Faro trabajando
    await until(phone, `[...document.querySelectorAll('.said.hers')].some((e) => e.textContent.includes(${JSON.stringify(ASK.fotos.slice(0, 14))}))`, 8000)
    await sleep(900)
    const rects = { said: ['.said.hers', -1], who: 'button.who', photo: 'figure.photo', photoImg: 'figure.photo img', film: 'figure.film', frame: 'figure.film .film-frame', foot: 'figure.film .file-foot', share: 'figure.film .file-act', big: 'figure.film .file-big', answer: ['.row.his', -1] }
    await shot(phone, 'ph-archivos-a', rects)
    await until(phone, `!!document.querySelector('figure.film') && !!document.querySelector('figure.photo img')`, 40000)
    await idle(phone)
    await titled(phone, ASK.fotos)
    // el cartel del vídeo, ya puesto
    await until(phone, `(() => { const v = document.querySelector('figure.film video'); return !!v && !!v.poster })()`, 15000)
    await sleep(2000)
    await js(phone, `document.querySelector('figure.film')?.scrollIntoView({ block: 'end' })`)
    await sleep(800)
    await shot(phone, 'ph-archivos-b', rects)
  },
  // Pagar ya: la tarjeta de payment_authorize en el iPhone, con Face ID (demo/server.ts /corto/pagar).
  async pagar(_mac, phone) {
    await reload(phone)
    await phonePlace(phone, 1)
    await newSession(phone)
    await say(phone, ASK.pagar)
    await idle(phone)
    const chat = await chatWith(ASK.pagar)
    await api('/corto/pagar', { conversationId: chat })
    await until(phone, `!!document.querySelector('.view:not([inert]) article.ask.permit .permit-amount')`, 20000)
    await titled(phone, ASK.pagar)
    await sleep(1500)
    await js(phone, `document.querySelector(${JSON.stringify(P)})?.scrollIntoView({ block: 'end' })`)
    await sleep(700)
    await shot(phone, 'ph-pagar', { ...PERMIT, who: 'button.who' })
    // no se queda abierta: no se paga nada en el rodaje
    const left = await pending(chat, 'payment_authorize')
    if (left) await api(`/api/approvals/${left.id}/decide`, { decision: 'deny' })
  },
  // Comprar mañana con un sí de hoy: la tarjeta de purchase_authorize y la tarea de mañana a las 9.
  async encargo(_mac, phone) {
    await reload(phone)
    await phonePlace(phone, 1)
    await newSession(phone)
    await say(phone, ASK.encargo)
    await until(phone, `!!document.querySelector('.view:not([inert]) article.ask.permit')`, 40000)
    await idle(phone)
    await titled(phone, ASK.encargo)
    await sleep(1500)
    await js(phone, `document.querySelector(${JSON.stringify(P)})?.scrollIntoView({ block: 'end' })`)
    await sleep(700)
    const cap = new Intl.NumberFormat(EN ? 'en-GB' : 'es-ES', { style: 'currency', currency: 'EUR' }).format(60)
    const rects = { ...PERMIT, who: 'button.who', title: `${P} .ask-what`, cap: { sel: `${P} .ask-what`, sub: cap }, capRow: { sel: `${P} .ask-row`, has: cap }, answer: ['.row.his', -1], line: ['.work-line', -1] }
    await shot(phone, 'ph-encargo', rects)
    // su sí, con Face ID (lo que firma el iPhone; aquí, la llave fuerte del rodaje): la regla de comprar una vez
    const chat = await chatWith(ASK.encargo)
    const card = await pending(chat, 'purchase_authorize')
    if (card) await api(`/api/approvals/${card.id}/decide`, { decision: 'approve' }, true)
    else console.log('… no encontré la tarjeta de la compra')
    await sleep(2500)
    await shot(phone, 'ph-encargo-si', { answer: ['.row.his', -1], line: ['.work-line', -1], said: ['.said.hers', -1] })
    job.errandChat = chat
  },
  // «Buscar por significado en esta Mac»: bge-m3 en uso en Ajustes › Modelo de IA › Memoria.
  async significado(_mac, _phone, macApp) {
    if (!macApp) return
    await place(macApp, 0)
    await click(macApp, 'header.top button.corner')
    await sleep(1300)
    await clickText(macApp, L('/^Modelo de IA/', '/^AI model/'))
    await until(macApp, `!!document.querySelector('.aj-state.on')`, 10000)
    await sleep(900)
    await js(macApp, `document.querySelector('.aj-state.on')?.scrollIntoView({ block: 'center' })`)
    await sleep(600)
    await shot(macApp, 'significado', {
      sheet: '[role=dialog], .sheet, dialog',
      state: '.aj-state.on',
      line: { sel: '.aj-line', has: L('Buscar por significado', 'Search by meaning') },
      nothing: { sel: '.aj-faint', has: 'bge-m3', sub: L('nada sale de tu Mac', 'nothing leaves your Mac') },
    })
    await closeSettings(macApp)
  },
  // El mosaico de artículos y el Lector al lado del chat (con la frase citada iluminada).
  async articulos(mac, _phone, _macApp, _tall, wide) {
    const win = wide ?? mac
    await place(win, 1)
    await newSession(win)
    await say(win, ASK.lecturas)
    await until(win, `document.querySelectorAll('.ac-card').length >= 4`, 30000)
    await idle(win)
    await titled(win, ASK.lecturas)
    await sleep(1100)
    await js(win, `document.querySelector('.ac-mosaic')?.scrollIntoView({ block: 'center' })`)
    await sleep(500)
    await shot(win, 'articulos-a', { mosaic: '.ac-mosaic', lead: ['.ac-card', 0], openBtn: ['.ac-open', 0], who: 'button.who', mu: '.mu-trigger' })
    await click(win, '.ac-open', 0)
    await until(win, `!!document.querySelector('aside.rd-panel .rd-lit, .rd .rd-lit')`, 15000)
    await sleep(900)
    await shot(win, 'articulos-b', { panel: 'aside.rd-panel, .rd', lit: '.rd-lit', title: '.rd-title', mosaic: '.ac-mosaic' })
  },
  // Presentación en láminas (show_slides) y lámina de elección interactiva donde pulsa la recomendada.
  async laminas(mac) {
    await place(mac, 1)
    await newSession(mac)
    await say(mac, ASK.laminas)
    await until(mac, `!!document.querySelector('.deck .slide')`, 30000)
    await idle(mac)
    await titled(mac, ASK.laminas)
    await sleep(1000)
    await js(mac, `document.querySelector('.deck')?.scrollIntoView({ block: 'center' })`)
    await sleep(450)
    const rects = { deck: '.deck', next: '.deck-act-next', dots: '.deck-dots', who: 'button.who', mu: '.mu-trigger' }
    await shot(mac, 'laminas-a', rects)
    await click(mac, '.deck-act-next')
    await until(mac, `!!document.querySelector('.slide-choice-opt.is-recommended')`, 10000)
    await sleep(900)
    await js(mac, `document.querySelector('.deck')?.scrollIntoView({ block: 'center' })`)
    await sleep(350)
    await shot(mac, 'laminas-b', { ...rects, opt: '.slide-choice-opt.is-recommended', grid: '.slide-choice-grid' })
    await click(mac, '.slide-choice-opt.is-recommended')
    await until(mac, `!!document.querySelector('.slide-choice-opt.is-chosen')`, 10000)
    await idle(mac, 30000)
    await sleep(700)
    await js(mac, `document.querySelector('.deck')?.scrollIntoView({ block: 'center' })`)
    await sleep(350)
    await shot(mac, 'laminas-c', { ...rects, opt: '.slide-choice-opt.is-chosen', grid: '.slide-choice-grid' })
  },
  // Galería paso a paso de prueba visual (show_image mode: 'proof'), en la ventana alta para recorrer Paso 1 → Paso 2.
  async prueba(mac, _phone, _macApp, tall) {
    const win = tall ?? mac
    await place(win, 1)
    await newSession(win)
    await say(win, ASK.prueba)
    await until(win, `document.querySelectorAll('ul.gallery[data-mode="proof"] figure.gal-card img').length >= 2`, 30000)
    await idle(win)
    await titled(win, ASK.prueba)
    await sleep(1000)
    await js(win, `document.querySelector('ul.gallery[data-mode="proof"]')?.scrollIntoView({ block: 'center' })`)
    await sleep(450)
    const rects = { gallery: 'ul.gallery[data-mode="proof"]', card1: ['figure.gal-card', 0], card2: ['figure.gal-card', 1], badge1: ['.gal-label', 0], badge2: ['.gal-label', 1], who: 'button.who' }
    const key = await css(win, 'ul.gallery[data-mode="proof"] > li:nth-child(2) { visibility: hidden !important }')
    await sleep(250)
    await shot(win, 'prueba-a', rects)
    await win.webContents.removeInsertedCSS(key)
    await sleep(250)
    await shot(win, 'prueba', rects)
  },
  // La lámpara de uso del modelo en la cabecera del chat, y su hoja desplegada.
  async lampara(mac) {
    await api('/corto/lampara', { on: true })
    try {
      await place(mac, 1)
      await sleep(400)
      await click(mac, '.mu-trigger')
      await sleep(300)
      await click(mac, 'button.mu-again')
      await sleep(600)
      await click(mac, '.mu-trigger')
      await away(mac)
      await until(mac, `/18/.test(document.querySelector('.mu-short')?.textContent ?? '')`, 8000)
      await sleep(400)
      await shot(mac, 'lampara-a', { trigger: '.mu-trigger', who: 'button.who' })
      await click(mac, '.mu-trigger')
      await until(mac, `!!document.querySelector('.mu-sheet .mu-figure')`, 8000)
      await sleep(500)
      await shot(mac, 'lampara-b', { trigger: '.mu-trigger', sheet: '.mu-sheet', figure: '.mu-figure' })
      await click(mac, '.mu-trigger')
      await sleep(300)
    } finally {
      await api('/corto/lampara', { on: false })
      await click(mac, '.mu-trigger')
      await sleep(250)
      await click(mac, 'button.mu-again')
      await sleep(450)
      await click(mac, '.mu-trigger')
      await away(mac)
    }
  },
  // Lo de enseñar del iPhone (README y cierre).
  async iphone(_mac, phone) {
    await reload(phone)
    await phonePlace(phone, 2)
    await sleep(1800)
    await shot(phone, 'ph-finanzas', {})
    await phonePlace(phone, 0)
    await shot(phone, 'ph-bitacora', { light: '.bt-light' })
  },
  // Faro propone un agente para lo que más sale (los viajes): la tarjeta en la Bitácora, y «Crear» abre su chat.
  async sugiere(mac) {
    await api('/corto/sugerir', {})
    await place(mac, 1)
    await place(mac, 0)
    await until(mac, `!!document.querySelector('article.ask-agent-card')`, 20000)
    await js(mac, `document.querySelector('.view:not([inert])')?.scrollTo(0, 0)`)
    await sleep(1200)
    const rects = { card: 'article.ask-agent-card', what: 'article.ask-agent-card .ask-what', agent: 'article.ask-agent-card .ask-agent', mark: 'article.ask-agent-card .ask-agent-who .mk', name: 'article.ask-agent-card .ask-agent-name', line: 'article.ask-agent-card .ask-agent-line', create: 'article.ask-agent-card .ask-answers .btn.primary', head: '.bt-head', ask: '#bt-ask' }
    // el emblema, trazo a trazo: lo dibuja el corto con los trazos que pinta la app (art/marks-data.ts AGENT_ART)
    const paths = await js(mac, `[...document.querySelectorAll('article.ask-agent-card .ask-agent-who .mk svg path')].map((p) => ({ d: p.getAttribute('d'), fill: p.getAttribute('fill'), fo: Number(p.getAttribute('fill-opacity') ?? 1), stroke: p.getAttribute('stroke'), so: Number(p.getAttribute('stroke-opacity') ?? 1), w: Number(p.getAttribute('stroke-width') ?? 0) }))`)
    const key = await css(mac, 'article.ask-agent-card .ask-agent-who .mk svg { visibility: hidden !important }')
    await sleep(300)
    await shot(mac, 'sugiere-a', rects, { glyph: paths })
    await mac.webContents.removeInsertedCSS(key)
    await sleep(300)
    await shot(mac, 'sugiere-mark', rects)
    await click(mac, 'article.ask-agent-card .ask-answers .btn.primary')
    // su chat, con su saludo
    await until(mac, `!!document.querySelector('button.who') && /Rumbo/.test(document.querySelector('button.who').textContent)`, 20000)
    await idle(mac, 30000)
    await sleep(1500)
    await shot(mac, 'sugiere-b', { who: 'button.who', hello: ['.row.his', -1], said: ['.said', 0] })
  },
  // A la mañana siguiente, la Bitácora del iPhone: la tarea hecha y el pago dentro de lo que autorizó.
  async manana() {
    if (!job.errandChat) return console.log('… sin el chat del encargo')
    await api('/corto/manana', { conversationId: job.errandChat, title: ERRAND })
    // los avisos de «Faro ha terminado» de la víspera ya los vio (en el rodaje ninguna ventana está delante)
    await api('/corto/leidas', {})
    const t = new Date()
    t.setDate(t.getDate() + 1)
    t.setHours(9, 14, 0, 0)
    const phone = await open('phone', { clock: t.getTime() })
    await phonePlace(phone, 0)
    await sleep(1500)
    // la Bitácora como se abre, sin desplazarla: «He hecho» ya se ve entero, y desplazada, la fecha se iría bajo la isla y
    // el faro de arriba bajo la rueda de Ajustes (el corto se acerca solo a lo que hizo)
    await js(phone, `document.querySelector('.view:not([inert])')?.scrollTo(0, 0)`)
    await sleep(600)
    const paid = '54'
    await shot(phone, 'ph-encargo-manana', { done: 'ul.done', doneLabel: '#bt-done', paid: { sel: 'ul.done li', has: paid }, task: { sel: 'ul.done li', has: ERRAND }, hello: '.bt-hello', light: '.bt-light' })
    phone.destroy()
  },
  // README: un correo con su carta entera, antes de enviarse (demo/server.ts /corto/correo).
  async correo(mac) {
    if (!job.readme) return
    await place(mac, 1)
    await newSession(mac)
    await say(mac, ASK.correo)
    await idle(mac)
    await api('/corto/correo', { conversationId: await chatWith(ASK.correo) })
    await until(mac, `!!document.querySelector('.view:not([inert]) article.ask.permit')`, 20000)
    await titled(mac, ASK.correo)
    await sleep(1500)
    await js(mac, `document.querySelector(${JSON.stringify(P)})?.scrollIntoView({ block: 'end' })`)
    await sleep(600)
    await shot(mac, 'correo', {})
    // no se queda abierta: no se envía nada en el rodaje
    const left = await pending(await chatWith(ASK.correo), 'mail_send')
    if (left) await api(`/api/approvals/${left.id}/decide`, { decision: 'deny' })
  },
  // README: Ajustes › Modelo de IA, con los dibujos de cada proveedor.
  async modelo(_mac, _phone, macApp) {
    if (!job.readme) return
    await place(macApp, 0)
    await click(macApp, 'header.top button.corner')
    await sleep(1300)
    await clickText(macApp, L('/^Modelo de IA/', '/^AI model/'))
    await sleep(1600)
    await shot(macApp, 'modelo', {})
    await closeSettings(macApp)
  },
}
/** Lo que solo sirve al README (con --readme) y lo que solo sirve al corto (sin él). */
const FILM_ONLY = new Set(['macchat', 'archivos', 'pagar', 'encargo', 'significado', 'articulos', 'laminas', 'prueba', 'lampara', 'sugiere', 'manana'])

app.whenReady().then(async () => {
  let code = 0
  try {
    nativeTheme.themeSource = 'light'
    const mac = await open('mac')
    const phone = await open('phone')
    const macApp = want('ajustes') || want('modelo') || want('significado') ? await open('mac', { app: true }) : null
    const tall = want('bitacora') || want('prueba') ? await open('mac', { size: TALL }) : null
    const wide = want('articulos') && !job.readme ? await open('mac', { size: WIDE }) : null
    for (const [name, step] of Object.entries(steps)) {
      if (!want(name) || (job.readme && FILM_ONLY.has(name))) continue
      try {
        await step(mac, phone, macApp, tall, wide)
      } catch (e) {
        code = 1
        console.log('✗', name, String(e?.stack ?? e))
      }
    }
    if (want('oscuro') && job.readme) {
      // de noche: el mismo Ajustes › Modelo de IA con la luz baja (otra ventana, con su sesión; la Bitácora de noche
      // se saca junto a la de día, en su paso)
      nativeTheme.themeSource = 'dark'
      const nightApp = await open('mac', { dark: true, app: true })
      await click(nightApp, 'header.top button.corner')
      await sleep(1300)
      await clickText(nightApp, L('/^Modelo de IA/', '/^AI model/'))
      await sleep(1600)
      await shot(nightApp, 'modelo-noche', {})
    }
  } catch (e) {
    code = 1
    console.log('✗', String(e?.stack ?? e))
  }
  app.exit(code)
})
