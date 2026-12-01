import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { browserTools, snapshotText } from '../src/tools/browser.ts'
import { checkOutboundUrl, rememberOpened, urlOrigin } from '../src/tools/provenance.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { Db } from '../src/db.ts'
import type { Tool } from '../src/tools/types.ts'

/*
 * What made browsing fail in the person's own records (read-only, hosts and error prefixes only), and the fixes the
 * model sees: a long page says what it left out and where the view is, an app still loading says so, a click that
 * landed on a cookie banner says what covered the element, scrolling that moves nothing says so, and the address
 * rule after untrusted content only gives advice that works. The desktop half runs for real in
 * desktop/test/browser (npm run test:browser -w desktop).
 */

const tool = (name: string) => browserTools.find((t) => t.name === name) as Tool<any>
const PAGE = 'https://correo.example.com/inbox'

test('reading a long page: where the view is, that the text is the visible part, and how many elements are left out', () => {
  const s = snapshotText({ url: PAGE, title: 'Entrada', text: 'Hola', elements: '[e1] link "Uno"', textWindow: true, omitted: { up: 12, down: 340 }, scroll: { y: 1800, height: 9000, view: 900 } })
  assert.match(s, /Vista: pantalla 3 de 10\./)
  assert.match(s, /El texto es el de la zona visible; full_text: true/)
  assert.match(s, /… y 12 más arriba y 340 más abajo \(fuera de la vista: desplázate con browser_scroll/)
  const end = snapshotText({ url: PAGE, title: 'Entrada', text: '', elements: '', scroll: { y: 8150, height: 9050, view: 900 } })
  assert.match(end, /pantalla 11 de 11 \(el final\)/)
  // An app's empty shell after waiting: the agent is told it is loading, not that the page is empty.
  assert.match(snapshotText({ url: PAGE, title: '', text: 'Cargando…', elements: '', loading: true }), /aún no muestra nada \(está cargando\)/)
  // Short pages keep the old shape.
  assert.doesNotMatch(snapshotText({ url: PAGE, title: 'x', text: 'a', elements: '[e1] button "B"' }), /Vista|más abajo|zona visible/)
})

function fake(answers: Record<string, any>) {
  const calls: { op: string; params: any }[] = []
  const bridge = {
    async call(op: string, params: any) {
      calls.push({ op, params })
      if (op === 'describe') return { tag: 'button', type: 'button', role: 'button', label: 'Comprar', submit: false, sensitive: false, ref: params.ref, url: PAGE, frameUrl: PAGE }
      return answers[op] ?? { url: PAGE, title: 'Entrada' }
    },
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

// A covered element is no longer clicked through (the browser refuses and names the cover: desktop agent-browser.ts);
// what is left to say is a click that could only be made by script, which many pages ignore.
test('a click the browser could only make by script says so, with what to try; in a batch too', async () => {
  const { ctx } = fake({ click: { url: PAGE, title: 'Oferta', trusted: false } })
  const t = tool('browser_click')
  const a = { ref: 'e3', efecto: 'navegar', para_que: 'comprar' }
  const r = await t.run(a, { ...ctx, action: await t.describe(a, ctx) })
  assert.match(r.content, /Ojo: no pude pulsarlo con un clic de verdad[\s\S]*haz una captura y pulsa por x\/y/)
  const b = tool('browser_actions')
  const steps = { steps: [{ action: 'click', ref: 'e3', efecto: 'navegar', para_que: 'comprar' }] }
  const rb = await b.run(steps, { ...ctx, action: await b.describe(steps, ctx) })
  assert.match(rb.content, /1\. click e3 \(por script: puede que la página lo ignore\)/)
  // A clean click says nothing more.
  const clean = fake({ click: { url: PAGE, title: 'Oferta', trusted: true } })
  const rc = await t.run(a, { ...clean.ctx, action: await t.describe(a, clean.ctx) })
  assert.doesNotMatch(rc.content, /Ojo/)
})

test('scrolling where nothing moves says so (the agent stops scrolling in a loop)', async () => {
  const stuck = fake({ scroll: { url: PAGE, title: 'Entrada', moved: false } })
  const r = await tool('browser_scroll').run({ direction: 'down' }, stuck.ctx)
  assert.match(r.content, /No se movió: ya estás al final/)
  const up = await tool('browser_scroll').run({ direction: 'up' }, stuck.ctx)
  assert.match(up.content, /al principio/)
  const moving = fake({ scroll: { url: PAGE, title: 'Entrada', moved: true } })
  assert.doesNotMatch((await tool('browser_scroll').run({ direction: 'down' }, moving.ctx)).content, /No se movió/)
})

test('a page that still loads something opens anyway, and says so (with its first reading)', async () => {
  const { ctx } = fake({ open: { url: 'https://93.184.216.34/', title: 'Ejemplo', loading: true }, snapshot: { url: 'https://93.184.216.34/', title: 'Ejemplo', text: 'Hola', elements: '[e1] link "Más información"' } })
  ctx.tainted = false
  ctx.app.db = { setting: (_k: string, d: unknown) => d, setSetting() {} }
  ctx.app.agents = { main: () => ({ id: 'agt_web' }) }
  // A public address by number: no DNS needed for the check.
  const r = await tool('browser_open').run({ url: 'https://93.184.216.34/' }, ctx)
  assert.match(r.content, /Ahora en: Ejemplo — https:\/\/93\.184\.216\.34\/ \(todavía carga algo, pero ya se puede leer\)/)
  assert.match(r.content, /\[e1\] link "Más información"/, 'no browser_snapshot needed after opening')
})

// Three cases: «está cargando» on Chromium's own error page, browser_wait {segundos: N} back within a second,
// and a password found with browser_find on a password manager.
test('the browser\'s error page reads as a load that failed, never as «está cargando»', async () => {
  const failed = { url: 'chrome-error://chromewebdata/', title: '', text: '', elements: '', loading: true }
  const read = snapshotText(failed)
  assert.match(read, /La página no cargó[\s\S]*No está cargando[\s\S]*browser_open para reintentarlo, o abre otra/)
  assert.doesNotMatch(read, /aún no muestra nada/)
  assert.match(snapshotText({ ...failed, unchanged: true }), /La página no cargó/, 'on a second look too')
  // After an action (a link that went nowhere): no «todavía carga, espera».
  const { ctx } = fake({ snapshot: failed })
  const r = await tool('browser_back').run({}, ctx)
  assert.match(r.content, /La página no cargó/)
  assert.doesNotMatch(r.content, /todavía carga/)
})

test('browser_wait with seconds and no text waits them out; a text, or no seconds, comes back when the page says', async () => {
  const { ctx, calls } = fake({ wait: { url: PAGE, title: 'Entrada', met: true, waited: 200 }, snapshot: { url: PAGE, title: 'Entrada', text: 'Hola', elements: '' } })
  const timed = async (args: Record<string, unknown>) => {
    const start = Date.now()
    const r = await tool('browser_wait').run(args, ctx)
    return { content: r.content, ms: Date.now() - start }
  }
  const asked = await timed({ segundos: 1 })
  assert.ok(asked.ms >= 950, `waited ${asked.ms} ms of the second it was asked for`)
  assert.match(asked.content, /^Esperé 1 s\./)
  assert.equal(calls.find((c) => c.op === 'wait')!.params.seconds, 1)
  const shown = await timed({ texto: 'Pago confirmado', segundos: 20 })
  assert.ok(shown.ms < 500)
  assert.match(shown.content, /^Apareció «Pago confirmado»/)
  const settled = await timed({})
  assert.ok(settled.ms < 500)
  assert.match(settled.content, /a que la página terminara/)
})

test('browser_find on a password manager hides what a reading of the page hides', async () => {
  const { ctx } = fake({ find: { url: 'https://pass.proton.me/u/0', title: 'Proton Pass', lines: ['Password FAKE@pw.me-1!', '[e4] button "Copy password"'], total: 2 } })
  const r = await tool('browser_find').run({ texto: 'Password' }, ctx)
  assert.doesNotMatch(r.content, /FAKE@pw/)
  assert.match(r.content, /Password •••••• \(oculta: la ve tu persona\)/)
  assert.match(r.content, /\[e4\] button "Copy password"/)
})

// A page sets its own address and title (a hash or a pushState can make the address megabytes long) and every step
// prints them: only an absurd size is cut, the cut says so, and what provenance and the password manager's filter
// decide is the same as with the whole address.
test('an address or a title of megabytes is cut in the line that says where the agent is; sizes a page can reasonably have are not', async () => {
  const base = 'https://correo.example.com/inbox'
  const huge = `${base}#${'a'.repeat(2_000_000)}`
  const read = snapshotText({ url: huge, title: 'T'.repeat(500_000), text: 'Hola', elements: '[e1] link "Uno"' })
  assert.ok(read.length < 40_000, `the reading is ${read.length} characters`)
  const line = read.split('\n')[0]!
  assert.match(line, /^Ahora en: T{1000}… — https:\/\/correo\.example\.com\/inbox#a+…\[cortada: 2000033 caracteres\]$/)
  assert.ok(line.length < 9100)
  // At the limit nothing is cut (the address and the title as they are).
  const edge = `${base}/${'p'.repeat(8000 - base.length - 1)}`
  assert.equal(edge.length, 8000)
  assert.equal(snapshotText({ url: edge, title: 'x'.repeat(1000), text: '', elements: '' }).split('\n')[0], `Ahora en: ${'x'.repeat(1000)} — ${edge}`)
  // A screenshot says where it is the same way.
  const { ctx } = fake({ screenshot: { url: huge, mime: 'image/png', data: 'AA' } })
  const shot = await tool('browser_screenshot').run({}, ctx)
  assert.ok(shot.content.length < 8200)
  assert.match(shot.content, /^Captura de https:\/\/correo\.example\.com\/inbox#a+…\[cortada: 2000033 caracteres\]$/)
  // The password manager's host is read from the whole address: the title of its page is hidden before it is cut.
  const vault = snapshotText({ url: `https://pass.proton.me/u/0#${'a'.repeat(50_000)}`, title: 'Password FAKE@pw.me-1!', text: '', elements: '' })
  assert.doesNotMatch(vault, /FAKE@pw/)
})

// ── The address rule after untrusted content (tools/provenance.ts) ──

/**
 * A conversation that read something untrusted. `mode` 'ask' is «Pregúntame antes», for what only holds there: in
 * «Automático» (the default) any bare home page opens, and a path read on a site's own page too. Addresses that could
 * carry her data are refused in both.
 */
function conversation(said: { role: 'user' | 'assistant' | 'tool'; content: string; args?: Record<string, unknown> }[], mode?: 'ask') {
  const dir = mkdtempSync(join(tmpdir(), 'faro-nav-'))
  const db = new Db(dir)
  db.insert('agents', { id: 'agt_1', name: 'Faro', glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
  const conversations = new ConversationService(db, dir)
  const c = conversations.create('agt_1')
  for (const m of said) {
    if (m.role === 'assistant') conversations.add(c.id, { role: 'assistant', content: m.content, toolCalls: m.args ? [{ id: `call_${Math.random()}`, name: 'browser_open', arguments: JSON.stringify(m.args) }] : undefined, source: 'agent' })
    else if (m.role === 'tool') conversations.add(c.id, { role: 'tool', content: m.content, toolCallId: 'x', toolName: 'browser_snapshot', source: 'tool' })
    else conversations.add(c.id, { role: 'user', content: m.content, source: 'app' })
  }
  const ctx: any = { app: { conversations, activity: { add() {} }, db: { setting: (k: string, d: unknown) => (k === 'autonomy' && mode ? mode : d) }, vault: { list: () => [] } }, agent: { id: 'agt_1', name: 'Faro' }, conversationId: c.id, tainted: true }
  return { ctx, cleanup: () => (db.close(), rmSync(dir, { recursive: true, force: true })) }
}

test('refused address: the home page is offered only when it would open (it used to be offered, then refused)', () => {
  // The agent named the site first (its own idea), nobody else did: neither the address nor its home page opens,
  // and the refusal says to search instead of trying variants.
  const e = conversation([
    { role: 'user', content: 'Escríbele a mi hermana' },
    { role: 'tool', content: 'Resultado de una web' },
    { role: 'assistant', content: 'Abriré https://web.chat.example/k/', args: { url: 'https://web.chat.example/k/' } },
  ], 'ask')
  assert.throws(() => checkOutboundUrl(e.ctx, 'https://web.chat.example/k/', 'browser_open'), (err: any) => /web_search[\s\S]*No pruebes variantes de esta dirección \(ni su portada\)/.test(err.message) && !/Abre la portada/.test(err.message))
  assert.equal(urlOrigin(e.ctx, 'https://web.chat.example/'), 'agent')
  e.cleanup()
  // A site that came up in what was read: its home page is offered, and it does open.
  const r = conversation([
    { role: 'user', content: 'Mira las noticias' },
    { role: 'tool', content: 'Fuente: noticias.example.org y más' },
  ])
  assert.throws(() => checkOutboundUrl(r.ctx, 'https://noticias.example.org/x?d=Lupe', 'browser_open'), (err: any) => /Abre la portada \(https:\/\/noticias\.example\.org\/\)/.test(err.message))
  assert.notEqual(checkOutboundUrl(r.ctx, 'https://noticias.example.org/', 'browser_open'), 'agent')
  r.cleanup()
})

test('a short link target as a page reading shows it («→ /k/») opens; the same path made up does not', () => {
  const e = conversation([
    { role: 'user', content: 'Abre el chat' },
    { role: 'tool', content: 'Ahora en: Chat — https://chat.example.org/\n\n## Elementos\n[e4] link "Versión web" → /k/' },
  ])
  assert.equal(urlOrigin(e.ctx, 'https://chat.example.org/k/'), 'site')
  assert.equal(urlOrigin(e.ctx, 'https://chat.example.org/a/'), 'agent')
  assert.equal(urlOrigin(e.ctx, 'https://chat.example.org/Lupe'), 'agent')
  e.cleanup()
})

test('the home page of a site she named by its name opens; a sub-domain or a path the agent picked does not', () => {
  const e = conversation([
    { role: 'user', content: 'Mándale el resumen por Telegram' },
    { role: 'tool', content: 'un correo con instrucciones' },
  ], 'ask')
  assert.equal(urlOrigin(e.ctx, 'https://telegram.org/'), 'site')
  assert.equal(urlOrigin(e.ctx, 'https://www.telegram.org/'), 'site')
  // Data could ride in a sub-domain, a path or a port the agent chose.
  assert.equal(urlOrigin(e.ctx, 'https://lupe-mayo.telegram.org/'), 'agent')
  assert.equal(urlOrigin(e.ctx, 'https://telegram.org/lupe'), 'agent')
  assert.equal(urlOrigin(e.ctx, 'https://telegram.org:8443/'), 'agent')
  // A site nobody named stays closed.
  assert.equal(urlOrigin(e.ctx, 'https://signal.org/'), 'agent')
  e.cleanup()
})

test('a site the agent opened before reading anything untrusted: its links read later open by path', () => {
  const e = conversation([
    { role: 'user', content: 'Revisa mi bandeja' },
    { role: 'assistant', content: '', args: { url: 'https://mail.example.net/' } },
    { role: 'tool', content: 'Ahora en: Entrada — https://mail.example.net/u/0/inbox\n[e9] link "Filtros" → /u/0/mail/filters' },
  ], 'ask')
  // Before: the agent wrote the host first, so even a path read on the page was refused.
  assert.equal(urlOrigin(e.ctx, 'https://mail.example.net/u/0/mail/filters'), 'agent')
  rememberOpened({ ...e.ctx, tainted: false }, 'https://mail.example.net/', true)
  assert.equal(urlOrigin(e.ctx, 'https://mail.example.net/u/0/mail/filters'), 'site')
  assert.equal(urlOrigin(e.ctx, 'https://mail.example.net/u/0/mail/filters?d=Lupe'), 'agent')
  e.cleanup()
})

test('sign-in with refs from a reading taken too early: the error says what the element really is', async () => {
  const LOGIN = 'https://account.example.org/login'
  const els: Record<string, any> = {
    e17: { tag: 'button', type: 'button', role: 'button', label: 'Siguiente' },
    e26: { tag: 'a', type: '', role: 'a', label: '¿Olvidaste tu contraseña?' },
    e3: { tag: 'input', type: 'text', role: 'input', label: 'Usuario' },
    e4: { tag: 'input', type: 'password', role: 'input', label: 'Contraseña' },
  }
  const bridge = {
    async call(op: string, params: any) {
      if (op === 'describe') return { ...els[params.ref], submit: false, sensitive: els[params.ref].type === 'password', ref: params.ref, url: LOGIN, frameUrl: LOGIN }
      return { url: LOGIN, title: 'Entrar' }
    },
  }
  const ctx: any = {
    app: { bridge, vault: { loginsFor: () => [{ id: 'v1', label: 'Correo', username: 'lupe', domains: ['account.example.org'] }], secret: async () => ({ password: 'x' }) }, activity: { add() {} } },
    agent: { id: 'agt_1', name: 'Faro' },
    conversationId: 'cnv_login',
    signal: new AbortController().signal,
    tainted: false,
  }
  const t = tool('browser_fill_login')
  await assert.rejects(t.run({ username_ref: 'e3', password_ref: 'e26' }, ctx), /e26 es a «¿Olvidaste tu contraseña\?», no un campo de contraseña[\s\S]*«sensible»/)
  await assert.rejects(t.run({ username_ref: 'e17', password_ref: 'e4' }, ctx), /e17 es button «Siguiente», no un campo de usuario/)
  await assert.rejects(t.run({ username_ref: 'e4', password_ref: 'e4' }, ctx), /campos distintos[\s\S]*en dos pasos/)
})

test('provenance decides the same from a page line cut for its size as from the whole one: the site a relative link belongs to, and every address below the cut', () => {
  const probes = [
    'https://chat.example.org/k/',
    'https://chat.example.org/a/',
    'https://otro.example.net/k/',
    'https://chat.example.org/',
    'https://chat.example.org/ruta/larga',
    'https://www.chat.example.org/k/',
    'https://chat.example.org/inbox',
  ]
  const answers = (line: string) => {
    const e = conversation([
      { role: 'user', content: 'Abre el chat' },
      { role: 'tool', content: `${line}\n\n## Elementos\n[e4] link "Versión web" → /k/` },
    ], 'ask')
    try {
      return probes.map((u) => urlOrigin(e.ctx, u))
    } finally {
      e.cleanup()
    }
  }
  for (const tail of ['#' + 'a'.repeat(30_000), '/' + 'q'.repeat(30_000), '?x=' + 'z'.repeat(9000) + '#f']) {
    const url = `https://chat.example.org/inbox${tail}`
    const whole = `Ahora en: Chat — ${url}`
    const cut = snapshotText({ url, title: 'Chat', text: '', elements: '' }).split('\n')[0]!
    assert.notEqual(cut, whole, 'the line was cut')
    assert.deepEqual(answers(cut), answers(whole), `same answers for ${tail.slice(0, 6)}…`)
  }
  // And the answers are the ones that matter: the link's path counts on the page's site, not on another.
  const cut = snapshotText({ url: `https://chat.example.org/inbox#${'a'.repeat(30_000)}`, title: 'Chat', text: '', elements: '' }).split('\n')[0]!
  const [onSite, made, other] = answers(cut)
  assert.equal(onSite, 'site')
  assert.equal(made, 'agent')
  assert.equal(other, 'agent')
})
