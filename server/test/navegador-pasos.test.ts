import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BROWSER_STEP_SCHEMA, HANDOFF_WAIT_MS, browserTools, googleNote, withPageNow } from '../src/tools/browser.ts'
import { MAC_STEP_SCHEMA } from '../src/tools/computer.ts'
import { EFFECTS } from '../src/tools/effects.ts'
import { contextBlock, systemPrompt } from '../src/agents/prompt.ts'
import type { Tool } from '../src/tools/types.ts'

/*
 * Fewer steps for the same web task (docs/auditoria-ui/05 A3, A5, M7, M8, M9). Most page readings came right after an
 * action, because actions only said «Ahora en: …»; batches failed for an `efecto` the schema never showed; handoffs
 * held a run for minutes and then sent her a second «Te toca». Now every action returns what
 * changed (or says nothing did), the schemas declare every field, the guide is short and explicit, and a handoff ends
 * the turn after a short wait, once.
 */

const tool = (name: string) => browserTools.find((t) => t.name === name) as Tool<any>
const PAGE = 'https://tienda.example.com/carrito'

function fake(answers: Record<string, any>, extra: Record<string, any> = {}) {
  const calls: { op: string; params: any }[] = []
  const bridge = {
    async call(op: string, params: any) {
      calls.push({ op, params })
      if (op === 'describe') return { tag: 'button', type: 'button', role: 'button', label: 'Añadir', submit: false, sensitive: false, ref: params.ref, url: PAGE, frameUrl: PAGE }
      const a = answers[op]
      return typeof a === 'function' ? a(params) : (a ?? { url: PAGE, title: 'Carrito' })
    },
    ...extra,
  }
  const ctx: any = {
    app: { bridge, vault: { activeAuthorization: () => undefined }, options: { dataDir: '/nonexistent/faro-data' }, activity: { add() {} } },
    agent: { id: 'agt_web', name: 'Web' },
    conversationId: 'cnv_web',
    signal: new AbortController().signal,
    tainted: true,
  }
  return { calls, ctx }
}

const run = async (name: string, a: any, ctx: any) => {
  const t = tool(name)
  return t.run(a, { ...ctx, action: await t.describe(a, ctx) })
}

test('a reference that is gone comes with the page as it is now: one step, not two', async () => {
  // Often, in batches too: the page had re-drawn itself since it was read, the
  // step was refused with «léela otra vez con browser_snapshot», and the agent spent a step doing just that.
  const now = { url: PAGE, title: 'Carrito', text: 'Tu carrito: 2 artículos', elements: '[e9] button "Pagar"' }
  const { ctx, calls } = fake({ snapshot: now })
  const READ_AGAIN = ' Léela otra vez con browser_snapshot y usa las referencias nuevas.'
  const gone = `Error: No encuentro e2076: ya no está en la página (cambió desde tu última lectura).${READ_AGAIN}`
  const shown = await withPageNow(ctx, gone)
  assert.ok(shown.startsWith(`Error: No encuentro e2076: ya no está en la página (cambió desde tu última lectura).\n\nEsta es la página ahora, con sus referencias nuevas:\n\nAhora en: Carrito — ${PAGE}`), shown.slice(0, 200))
  assert.match(shown, /## Texto\nTu carrito: 2 artículos\n\n## Elementos\n\[e9\] button "Pagar"/)
  assert.doesNotMatch(shown, /Léela otra vez/)
  assert.deepEqual(calls.filter((c) => c.op === 'snapshot').map((c) => c.params.full), [true], 'the whole page, not a diff')
  // The page moved on; and half-way through a batch, with what was already done kept in the words.
  const moved = `Error: No encuentro e12: la página cambió (ahora en ${PAGE}) desde tu última lectura.${READ_AGAIN}`
  assert.match(await withPageNow(ctx, moved), /desde tu última lectura\.\n\nEsta es la página ahora/)
  const batch = `Error: Paso 3 (click): No encuentro e12: ya no está en la página (cambió desde tu última lectura).${READ_AGAIN} — antes se hicieron: 1. type e5, 2. click e9`
  const half = await withPageNow(ctx, batch)
  assert.match(half, /^Error: Paso 3 \(click\): No encuentro e12: ya no está en la página \(cambió desde tu última lectura\)\. — antes se hicieron: 1\. type e5, 2\. click e9\n\nEsta es la página ahora/)
  // The other refusals that used to send it to read again: not pressable yet, a frame or a file field that went away.
  assert.match(await withPageNow(ctx, 'Error: e4 está desactivado: la página aún no deja pulsarlo (quizá falta rellenar o elegir algo antes). Léela otra vez con browser_snapshot.'), /^Error: e4 está desactivado: la página aún no deja pulsarlo \(quizá falta rellenar o elegir algo antes\)\.\n\nEsta es la página ahora/)
  for (const went of ['Error: El marco de e7 ya no existe; vuelve a leer la página', 'Error: El campo de archivo desapareció; vuelve a leer la página', 'Error: No encuentro e3; vuelve a leer la página']) {
    assert.match(await withPageNow(ctx, went), /^Error: [^\n;]+\.\n\nEsta es la página ahora, con sus referencias nuevas:\n\nAhora en: Carrito/, went)
  }
  // Any other refusal is as it was (also the ones with no page to read); so is this one when the page cannot be read.
  for (const other of [
    'Error: La página cambió desde que se aprobó; vuelve a leerla',
    'Error: No encuentro el archivo ~/a.pdf',
    'Error: No hay una página abierta: tu ventana del navegador se cerró tras un rato sin usarla. Estabas en https://a.example — ábrela otra vez con browser_open y vuelve a leerla.',
    'Error: Tu persona tiene el control de este navegador. Espera a que te lo devuelva (browser_handoff espera por ti) y vuelve a leer la página.',
  ]) assert.equal(await withPageNow(ctx, other), other)
  const blind = fake({ snapshot: () => { throw new Error('no window') } })
  assert.equal(await withPageNow(blind.ctx, gone), gone)
  // Both places a browser step is refused use it: before it runs (nothing done) and half-way through.
  const runtime = readFileSync(new URL('../src/agents/runtime.ts', import.meta.url), 'utf8')
  assert.equal(runtime.match(/const shown = tool\.group === 'browser' \? await withPageNow\(ctx, refused\)\.catch\(\(\) => refused\) : refused/g)?.length, 2)
  // The desktop still says it in these words (what is matched above).
  for (const ending of ['está desactivado: la página aún no deja pulsarlo (quizá falta rellenar o elegir algo antes). Léela otra vez con browser_snapshot.`', 'ya no existe; vuelve a leer la página`', "'El campo de archivo desapareció; vuelve a leer la página'", '; vuelve a leer la página`']) assert.ok(readFileSync(new URL('../../desktop/src/agent-browser.ts', import.meta.url), 'utf8').includes(ending), ending)
  const desktop = readFileSync(new URL('../../desktop/src/agent-browser.ts', import.meta.url), 'utf8')
  assert.match(desktop, /`No encuentro \$\{ref\}: ya no está en la página \(cambió desde tu última lectura\)\. Léela otra vez con browser_snapshot y usa las referencias nuevas\.`/)
  assert.match(desktop, /`No encuentro \$\{ref\}: la página cambió \(ahora en \$\{wc!\.getURL\(\)\.slice\(0, 200\)\}\) desde tu última lectura\. Léela otra vez con browser_snapshot y usa las referencias nuevas\.`/)
})

test('every action returns what changed on the page: no browser_snapshot after a click, a key or typing', async () => {
  const diff = { url: PAGE, title: 'Carrito', diff: '~ [e4] button "Añadir" (desactivado)\n+ texto: «Añadido al carrito»' }
  const { ctx, calls } = fake({ snapshot: diff, click: { url: PAGE, title: 'Carrito' } })
  for (const [name, a] of [
    ['browser_click', { ref: 'e4', efecto: 'organizar', para_que: 'Añadir al carrito' }],
    ['browser_type', { ref: 'e2', text: '2' }],
    ['browser_key', { key: 'Tab' }],
    ['browser_select', { ref: 'e3', option: 'M' }],
    ['browser_scroll', { direction: 'down' }],
    ['browser_back', {}],
  ] as const) {
    const before = calls.length
    const r = await run(name, a, ctx)
    assert.match(r.content, /## Cambios[\s\S]*Añadido al carrito/, name)
    assert.ok(calls.slice(before).some((c) => c.op === 'snapshot'), `${name} reads the page after acting`)
  }
  // Selecting still says what was chosen first.
  const sel = fake({ select: { url: PAGE, title: 'Carrito', selected: 'M' }, snapshot: diff })
  assert.match((await run('browser_select', { ref: 'e3', option: 'M' }, sel.ctx)).content, /^Elegido «M»\. /)
})

test('an unchanged action is unverified and requires observation before another write', async () => {
  const { ctx } = fake({ snapshot: { url: PAGE, title: 'Carrito', unchanged: true } })
  const r = await run('browser_click', { ref: 'e4', efecto: 'navegar', para_que: 'Ver el carrito' }, ctx)
  assert.match(r.content, /La página no cambió tras el clic\. Esto no confirma[\s\S]*comprueba si ya se realizó/)
  assert.equal(r.outcome, 'unverified')
  const b = await run('browser_actions', { steps: [{ action: 'click', ref: 'e4', efecto: 'navegar', para_que: 'Ver' }] }, ctx)
  assert.match(b.content, /La página no cambió con estos pasos/)
  // A click the browser could only make by script is said after the reading, with what to try next; a real one says nothing.
  const scripted = fake({ click: { url: PAGE, title: 'Carrito', trusted: false }, snapshot: { url: PAGE, title: 'Carrito', unchanged: true } })
  assert.match((await run('browser_click', { ref: 'e4', efecto: 'navegar', para_que: 'Ver' }, scripted.ctx)).content, /Ojo: no pude pulsarlo con un clic de verdad[\s\S]*pulsa por x\/y/)
  const real = fake({ click: { url: PAGE, title: 'Carrito', trusted: true }, snapshot: { url: PAGE, title: 'Carrito', unchanged: true } })
  assert.doesNotMatch((await run('browser_click', { ref: 'e4', efecto: 'navegar', para_que: 'Ver' }, real.ctx)).content, /por script/)
  // A click by coordinates says what was under the point, in one line, so the agent sees whether it hit.
  const pointed = fake({ clickAt: { url: PAGE, title: 'Carrito', under: 'button\n«Añadir   al carrito»' }, snapshot: { url: PAGE, title: 'Carrito', unchanged: true } })
  assert.match((await run('browser_click', { x: 120, y: 80, efecto: 'navegar', para_que: 'Añadir' }, pointed.ctx)).content, /Bajo ese punto había: button «Añadir al carrito»\./)
})

test('a new page after an action comes whole; scrolling where nothing moves says so without reading again', async () => {
  const { ctx, calls } = fake({ snapshot: { url: 'https://tienda.example.com/pago', title: 'Pago', text: 'Total 34,90 €', elements: '[e9] button "Pagar"' } })
  const r = await run('browser_click', { ref: 'e4', efecto: 'navegar', para_que: 'Ir a pagar' }, ctx)
  assert.match(r.content, /Ahora en: Pago[\s\S]*## Texto\nTotal 34,90 €[\s\S]*\[e9\] button "Pagar"/)
  const stuck = fake({ scroll: { url: PAGE, title: 'Carrito', moved: false } })
  const s = await tool('browser_scroll').run({ direction: 'down' }, stuck.ctx)
  assert.match(s.content, /No se movió: ya estás al final/)
  assert.equal(stuck.calls.filter((c) => c.op === 'snapshot').length, 0)
  assert.ok(calls.length)
})

test('Google refusing embedded sign-in is said at once, with what works instead (no handoff)', async () => {
  const blocked = { url: 'https://accounts.google.com/v3/signin/rejected?x=1', title: 'Iniciar sesión', text: 'No se pudo iniciar sesión\nEste navegador o esta aplicación pueden no ser seguros.', elements: '' }
  assert.match(googleNote(blocked), /Google no deja iniciar sesión desde el navegador de Faro[\s\S]*conexión de Google/)
  assert.equal(googleNote({ url: 'https://ejemplo.com/', text: 'Este navegador o esta aplicación pueden no ser seguros' }), '', 'only on Google')
  const { ctx } = fake({ snapshot: blocked })
  assert.match((await run('browser_click', { ref: 'e2', efecto: 'entrar', para_que: 'Entrar' }, ctx)).content, /^Google no deja iniciar sesión/)
})

test('schemas: every step field is declared, `efecto` with its enum (no more «Falta efecto» from a hidden field)', () => {
  const props = BROWSER_STEP_SCHEMA.properties as Record<string, any>
  for (const k of ['action', 'ref', 'text', 'submit', 'append', 'key', 'option', 'direction', 'pages', 'seconds', 'efecto', 'para_que']) assert.ok(props[k], k)
  assert.deepEqual(props.efecto.enum, [...EFFECTS])
  const items = (tool('browser_actions').parameters as any).properties.steps.items
  assert.equal(items, BROWSER_STEP_SCHEMA)
  const mac = MAC_STEP_SCHEMA.properties as Record<string, any>
  for (const k of ['action', 'element', 'x', 'y', 'text', 'value', 'key', 'path', 'direction', 'seconds']) assert.ok(mac[k], k)
  assert.ok(mac.action.enum.includes('click') && mac.action.enum.includes('menu'))
})

test('click by x/y on the last screenshot: judged on what the page has there, sent as a real click there', async () => {
  const { ctx, calls } = fake({
    describeAt: { tag: 'div', role: 'generic-clickable', label: 'Hotel Mirador', sensitive: false, url: PAGE, frameUrl: PAGE },
    clickAt: { url: PAGE, title: 'Hotel' },
    snapshot: { url: PAGE, title: 'Hotel', diff: '+ [e30] heading 1 "Hotel Mirador"' },
  })
  const a = { x: 412, y: 233.6, efecto: 'navegar', para_que: 'Abrir el hotel' }
  const action = await tool('browser_click').describe(a, ctx)
  assert.equal(action.details.Elemento, 'Hotel Mirador')
  assert.equal(action.details.Punto, '412, 234')
  const r = await tool('browser_click').run(a, { ...ctx, action })
  assert.deepEqual({ x: calls.find((c) => c.op === 'clickAt')!.params.x, y: calls.find((c) => c.op === 'clickAt')!.params.y }, { x: 412, y: 234 })
  assert.match(r.content, /Hotel Mirador/)
  // Never on a secret field, and never a CAPTCHA.
  const secret = fake({ describeAt: { tag: 'input', type: 'password', label: 'Contraseña', sensitive: true, url: PAGE, frameUrl: PAGE } })
  await assert.rejects(async () => tool('browser_click').describe(a, secret.ctx), /contraseña, código o tarjeta/)
  const captcha = fake({ describeAt: { tag: 'iframe', label: 'reCAPTCHA', sensitive: false, url: PAGE, frameUrl: 'https://www.google.com/recaptcha/api2/anchor' } })
  await assert.rejects(async () => tool('browser_click').describe(a, captcha.ctx), /CAPTCHA/)
  await assert.rejects(async () => tool('browser_click').describe({ x: -3, y: 2, efecto: 'navegar', para_que: 'x' }, ctx), /píxeles/)
})

function handoffCtx(held?: { reason: string }) {
  const ops: string[] = []
  const notices: any[] = []
  const waits: number[] = []
  const bridge = {
    async call(op: string) {
      ops.push(op)
      if (op === 'location') return { url: 'https://banco.example.pe/login', title: 'Banco', documentId: 'bank-document' }
      if (op === 'takeover') return { controlId: 'bank-control' }
      return { ok: true }
    },
    handoff() {},
    control: () => held ? { ...held, controlId: 'held-control' } : undefined,
    async waitForHandback(_k: string, ms: number) {
      waits.push(ms)
      return 'timeout'
    },
  }
  const ctx: any = {
    // «Pregúntame antes»: there the agent hands the window over for any reason (whole-mac.ts checkHandoff).
    app: { bridge, notifications: { send: (n: any) => notices.push(n) }, db: { setting: (k: string, d: unknown) => (k === 'autonomy' ? 'ask' : d), all: () => [] } },
    agent: { id: 'agt_web', name: 'Web' },
    conversationId: 'cnv_banco',
    signal: new AbortController().signal,
    action: { domain: 'banco.example.pe', details: {} },
    tainted: false,
  }
  return { ctx, ops, notices, waits }
}

test('handoff: a short wait, then the turn ends (endTurn) and her «Listo, sigue» continues it later', async () => {
  const h = handoffCtx()
  const r = await tool('browser_handoff').run({ reason: 'Escribe el código que te llegó' }, h.ctx)
  assert.equal(r.endTurn, true)
  assert.match(r.content, /todavía lo tiene[\s\S]*Termina tu turno ahora, sin más herramientas[\s\S]*«Listo, sigue»/)
  assert.ok(h.waits[0]! <= HANDOFF_WAIT_MS && h.waits[0]! >= 30_000, `waited ${h.waits[0]} ms`)
  assert.ok(HANDOFF_WAIT_MS >= 60_000 && HANDOFF_WAIT_MS <= 90_000)
  assert.equal(h.ops.filter(op => op === 'takeover').length, 1)
  assert.equal(h.notices.length, 1)
})

test('handoff: a second one while she still holds the window from the first sends no second «Te toca»', async () => {
  const h = handoffCtx({ reason: 'handoff' })
  const r = await tool('browser_handoff').run({ reason: 'Escribe el código' }, h.ctx)
  assert.equal(h.notices.length, 0, 'no second notice')
  assert.deepEqual(h.ops, [], 'the Mac window is not brought forward again')
  assert.equal(r.endTurn, true)
  // She already took it herself: wait on her current lease without another notice.
  const took = handoffCtx({ reason: 'person' })
  await tool('browser_handoff').run({ reason: 'Inicia sesión' }, took.ctx)
  assert.equal(took.notices.length, 0)
  assert.equal(took.ops.filter(op => op === 'takeover').length, 0)
})

test('descriptions: nothing is shown before a handoff; the guide requires evidence and does not promise availability', () => {
  assert.match(tool('browser_handoff').description, /ya se ve en la conversación/)
  assert.match(tool('browser_handoff').description, /termina tu turno con una frase[\s\S]*«Listo, sigue»/)
  const app: any = { plugins: { skills: () => [] }, policy: { forAgent: () => '# Permisos' }, agents: { list: () => [] } }
  const agent: any = { id: 'a', name: 'Faro', role: 'main', persona: '', tools: [] }
  const t = (name: string, group: string) => ({ name, group }) as any
  const web = systemPrompt(app, agent, [t('browser_open', 'browser'), t('browser_click', 'browser')], '', '')
  assert.match(web, /# Usar la web y el Mac[\s\S]*Las acciones intentan leer la página/)
  assert.doesNotMatch(web, /vuelve a leer\./, 'the old «→ vuelve a leer» is gone')
  assert.doesNotMatch(web, /En el Mac, mac_ui primero/, 'no Mac rule without the Mac')
  const mac = systemPrompt(app, agent, [t('mac_ui', 'mac')], '', '')
  assert.match(mac, /En el Mac, mac_ui primero/)
  assert.doesNotMatch(mac, /browser_wait/)
  assert.doesNotMatch(systemPrompt(app, agent, [t('memory_search', 'memory')], '', ''), /Usar la web y el Mac/)
})

test('the Mac line goes in the turn context only when there is one', () => {
  const base = { source: 'mac', memories: [], pendingApprovals: 0 }
  const note = 'Mac: falta Accesibilidad. Abrir apps sí funciona; leer y pulsar dentro, no. Ya se le pidió: no lo intentes ni lo pidas.'
  assert.match(contextBlock({ ...base, macNote: note }), /Canal: Mac\nMac: falta Accesibilidad/)
  assert.doesNotMatch(contextBlock(base), /Accesibilidad/)
  assert.doesNotMatch(contextBlock({ ...base, macNote: '  ' }), /\n\n/)
})

test('a dialog the page showed, or a window opened again, is said with the reading', async () => {
  const { ctx } = fake({ snapshot: { url: PAGE, title: 'Carrito', unchanged: true, dialogs: [{ kind: 'confirm', text: '¿Vaciar el carrito?' }, { kind: 'alert', text: 'Fecha inválida' }, { kind: 'prompt', text: '¿Tu nombre?' }] } })
  const r = await run('browser_click', { ref: 'e4', efecto: 'borrar', para_que: 'Vaciar el carrito' }, ctx)
  assert.match(r.content, /La página preguntó «¿Vaciar el carrito\?» y acepté\.\nLa página dijo: «Fecha inválida»\.\nLa página pidió un dato \(«¿Tu nombre\?»\) y no lo di/)
  assert.doesNotMatch(r.content, /La página no cambió/, 'a dialog is a change')
  const back = fake({ snapshot: { url: PAGE, title: 'Carrito', text: 'Tu carrito', elements: '[e1] button "Pagar"', reopened: PAGE } })
  assert.match((await tool('browser_snapshot').run({}, back.ctx)).content, /^Ahora en: Carrito — \S+\nReabrí la página donde estabas/)
})

test('browser_wait and browser_find: what they waited for or found, then the page', async () => {
  const w = fake({ wait: { url: PAGE, title: 'Pago', met: true, waited: 1800 }, snapshot: { url: PAGE, title: 'Pago', diff: '+ texto: «Pago confirmado»' } })
  const r = await run('browser_wait', { texto: 'Pago confirmado', segundos: 60 }, w.ctx)
  assert.match(r.content, /^Apareció «Pago confirmado» \(2 s\)\.[\s\S]*## Cambios/)
  assert.equal(w.calls.find((c) => c.op === 'wait')!.params.seconds, 30, 'never more than 30 s')
  const miss = fake({ wait: { url: PAGE, title: 'Pago', met: false, waited: 5000 }, snapshot: { url: PAGE, title: 'Pago', unchanged: true } })
  assert.match((await run('browser_wait', { texto: 'Listo', segundos: 5 }, miss.ctx)).content, /^«Listo» no apareció en 5 s\./)
  const f = fake({ find: { url: PAGE, title: 'Lista', lines: ['[e40] link "Factura de octubre"', 'texto: «…Factura de octubre: 34,90 €…»'], total: 18 } })
  const found = await run('browser_find', { texto: 'Factura de octubre' }, f.ctx)
  assert.match(found.content, /«Factura de octubre» en la página \(18\):\n\[e40\] link "Factura de octubre"\ntexto: «…Factura de octubre: 34,90 €…»\n… y 16 más/)
  const none = fake({ find: { url: PAGE, title: 'Lista', lines: [], total: 0 } })
  assert.match((await run('browser_find', { texto: 'nada' }, none.ctx)).content, /No encuentro «nada» en la página/)
  assert.equal((await tool('browser_find').describe({ texto: 'x' }, f.ctx)).tier, 0, 'reading: never asked')
  assert.equal((await tool('browser_wait').describe({}, f.ctx)).tier, 0)
})

test('a batch of steps stops at Stop: the steps left are never sent, even to a bridge that does not look at the signal', async () => {
  const stop = new AbortController()
  const { ctx, calls } = fake({ click: () => (stop.abort(), { url: PAGE, title: 'Carrito' }), snapshot: { url: PAGE, title: 'Carrito', unchanged: true } })
  ctx.signal = stop.signal
  const steps = [
    { action: 'click', ref: 'e1', efecto: 'navegar', para_que: 'Rellenar' },
    { action: 'click', ref: 'e2', efecto: 'navegar', para_que: 'Enviar' },
    { action: 'click', ref: 'e3', efecto: 'navegar', para_que: 'Confirmar' },
  ]
  const t = tool('browser_actions')
  await assert.rejects(t.run({ steps }, { ...ctx, action: await t.describe({ steps }, { ...ctx, signal: new AbortController().signal }) }), (e: any) => e?.name === 'AbortError')
  assert.deepEqual(calls.filter((c) => c.op === 'click').map((c) => c.params.ref), ['e1'], 'only the step that was running when she pressed Stop')
})

test('measured scrolling and a positive text observation stay verified when the accessibility outline is unchanged', async () => {
  const document = { url: 'https://manual.example/guide', title: 'Manual' }
  const readings = { ...document, unchanged: true }
  const scroll = (result: object, snapshot: object = readings) =>
    run('browser_scroll', { direction: 'down' }, fake({ scroll: { ...document, ...result }, snapshot }).ctx)
  const wait = (met: boolean, gone = false) => run('browser_wait', { texto: 'Chapter two', hasta_que_desaparezca: gone },
    fake({ location: document, wait: { ...document, met, waited: 90 }, snapshot: readings }).ctx)

  for (const observed of [await scroll({ moved: true }), await wait(true)]) {
    assert.equal(observed.outcome, undefined)
    assert.equal(observed.effect, 'observed')
    assert.equal(observed.next, 'none')
    assert.doesNotMatch(observed.content, /comprueba si ya se realizó/)
  }
  const challenge = await scroll({ moved: true }, { ...readings, challenge: 'cloudflare' })
  assert.equal(challenge.outcome, 'blocked')
  assert.equal(challenge.next, 'user_action')
  const missing = await run('browser_scroll', { direction: 'right' }, fake({
    scroll: { ...document, moved: true }, snapshot: () => { throw new Error('fixture: disconnected') },
  }).ctx)
  assert.equal(missing.outcome, 'unverified')
  for (const uncertain of [await scroll({}), await scroll({ moved: true }, { ...readings, loading: true }),
    await scroll({ moved: true }, { ...readings, url: 'https://manual.example/another' }), await wait(false), await wait(true, true)]) {
    assert.equal(uncertain.outcome, 'unverified')
  }
})

test('a measured scroll in a batch only verifies the batch when all its steps are measured scrolls on the same page', async () => {
  const page = { url: 'https://manual.example/guide', title: 'Manual' }
  const scroll = { action: 'scroll', direction: 'down' }
  const batch = (moves: boolean[], steps: object[]) => run('browser_actions', { steps }, fake({
    scroll: () => ({ ...page, moved: moves.shift() }), snapshot: { ...page, unchanged: true },
  }).ctx)
  const observed = await batch([true,true], [scroll,scroll])
  assert.equal(observed.effect, 'observed')
  assert.equal(observed.outcome, undefined)
  for (const uncertain of [await batch([true,false], [scroll,scroll]), await batch([true], [scroll, {action: 'hover',ref: 'e1'}])]) {
    assert.equal(uncertain.effect, 'unknown')
    assert.equal(uncertain.outcome, 'unverified')
  }
})

test('same-URL reloads invalidate observations; a challenge surfaced by the bridge retains its next step', async () => {
  const doc = { url: 'https://manual.example/guide', title: 'Manual', documentId: 'first' }
  const next = { ...doc, documentId: 'second', unchanged: true }
  const step = { action: 'scroll', direction: 'down' }
  for (const [name,args,receipt] of [
    ['browser_scroll', step, { scroll: { ...doc, moved: true } }],
    ['browser_wait', { texto: 'Chapter two' }, { location: doc, wait: { ...doc, met: true } }],
    ['browser_actions', { steps: [step, step] }, { scroll: { ...doc, moved: true } }],
  ] as const) {
    for (const snapshot of [next, { ...next, unchanged: false }, { ...next, documentId: undefined }]) {
      const r = await run(name,args,fake({ ...receipt, snapshot }).ctx)
      assert.deepEqual([r.outcome,r.effect,r.next], ['unverified','unknown','observe'])
      assert.doesNotMatch(r.content,/La vista se desplazó|Apareció «Chapter two»/)
    }
  }
  const changed = await run('browser_scroll', step, fake({ scroll:{...next,documentChanged:true,moved:false}, snapshot:next }).ctx)
  assert.equal(changed.outcome,'unverified')
  assert.doesNotMatch(changed.content,/ya estás al/)
  for (const name of ['browser_scroll','browser_actions']) {
    const fixture = fake({ scroll: { ...next, moved:false, challenge:'cloudflare' } })
    const r = await run(name,name==='browser_actions'?{steps:[step,step]}:step,fixture.ctx)
    assert.deepEqual([r.outcome,r.effect,r.next],['blocked','none','user_action'])
    assert.equal(fixture.calls.filter(c=>c.op==='scroll').length,1)
    assert.equal(fixture.calls.filter(c=>c.op==='snapshot').length,0)
  }
  const viaSnapshot = await run('browser_actions', {steps:[step]}, fake({
    scroll:{...doc,moved:true},snapshot:{...doc,unchanged:true,challenge:'cloudflare'},
  }).ctx)
  assert.deepEqual([viaSnapshot.outcome,viaSnapshot.next],['blocked','user_action'])
})
