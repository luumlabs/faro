import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'

/*
 * The sources under an answer, that she can touch (docs/visual/diseno-articulos.md §1.8, §2.5; api/reader.ts):
 *  - GET /api/reader/source/:messageId?u=… opens a page a step of the turn read or found (web_fetch, a page of the
 *    browser, web_search) in the reader, by that step's message: never another address, never another message;
 *  - GET /api/reader/peek/:messageId?u=… says what the slip says (title, line, site, date, whether it reads here):
 *    no picture, and nothing written in media/.
 * The address may be the step's own, or that page with less (no tracking, no token, no fragment: the app's cleanUrl).
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { LinkPreviews } = await import('../src/services/link-preview.ts')
const { cleanedIn, sourceKey } = await import('../src/api/reader.ts')
import type { Fetcher } from '../src/services/link-preview.ts'
import type { App as AppT } from '../src/app.ts'
import type { ReaderView } from '../../shared/articles.ts'

const ADMIN = 'a'.repeat(32)
const cleanup: (() => void)[] = []
after(() => cleanup.reverse().forEach((f) => f()))

function pngChunk(type: string, data: Buffer): Buffer {
  const named = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const sum = Buffer.alloc(4)
  sum.writeUInt32BE(crc32(named))
  return Buffer.concat([length, named, sum])
}
function png(width: number, height: number): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const rows = Buffer.alloc(height * (1 + width * 3), 0x70)
  for (let y = 0; y < height; y++) rows[y * (1 + width * 3)] = 0
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0))])
}

const bench = (name: string) => readFileSync(new URL(`./fixtures/articulos/${name}`, import.meta.url), 'utf8')
const DAILY = 'https://diario.example/cultura/faro'
const TRACKED = `${DAILY}?utm_source=boletin&edicion=7`
const SHOP = 'https://tienda.example/lampara'
const GALLERY = 'https://revista.example/faros-del-mundo'
const galleryPage = () =>
  `<html lang="es"><title>Faros del mundo</title><body><article>${Array.from({ length: 8 }, (_, i) => `<p>El faro número ${i} se levanta sobre un acantilado y su luz se ve a veinte millas de la costa en las noches claras.</p><figure><img src="https://img.revista.example/faro-${i}.png" width="800" height="600"><figcaption>Faro ${i}</figcaption></figure>`).join('')}</article></body></html>`

function scene(o: { gone?: Set<string>; redirects?: Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-fuentes-'))
  const app = new App({ dataDir: dir })
  cleanup.push(() => {
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'm', reasoning: 'off' } as any)
  // The daily's page, with the line it says of itself (what the slip shows under its title).
  const daily = bench('diario.html').replace('<head>', '<head><meta name="description" content="La linterna vuelve a encenderse tras cuarenta años a oscuras.">')
  const pages: Record<string, Buffer | string> = {
    [DAILY]: daily,
    [`${DAILY}?edicion=7`]: daily,
    [TRACKED]: daily,
    [SHOP]: bench('producto.html'),
    [GALLERY]: galleryPage(),
    'https://diario.example/fotos/torre-anochecer.jpg': png(1200, 630),
    'https://diario.example/fotos/torre-1600.jpg': png(1600, 900),
  }
  for (let i = 0; i < 8; i++) pages[`https://img.revista.example/faro-${i}.png`] = png(400 + i, 300)
  const calls: string[] = []
  const fetch: Fetcher = async (url, _init, maxBytes) => {
    calls.push(url)
    const body = pages[url]
    if (body === undefined || o.gone?.has(url)) throw new Error(`ENOTFOUND ${url}`)
    return { res: new Response(null, { status: 200, headers: { 'content-type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'image/png' } }), bytes: Buffer.from(body).subarray(0, maxBytes), url: o.redirects?.[url] ?? url }
  }
  ;(app as any).previews = new LinkPreviews(join(dir, 'previews'), { fetch })
  const media = () => (existsSync(join(dir, 'media')) ? readdirSync(join(dir, 'media')).sort() : [])
  const previews = () => (existsSync(join(dir, 'previews')) ? readdirSync(join(dir, 'previews')).sort() : [])
  return { app, agent, dir, calls, media, previews }
}

/** A step of a turn, kept as the runtime keeps it: what it read or found, word for word. */
function step(app: AppT, conversationId: string, toolName: string, content: string) {
  return app.conversations.add(conversationId, { role: 'tool', content, toolCallId: `call_${toolName}`, toolName, source: 'tool' })
}
const fetched = (title: string, url: string) => `# ${title}\n${url}\n\nEl texto de la página…`
const searched = (urls: string[]) => `Resultados:\n${urls.map((u, i) => `- Resultado ${i} — ${u}`).join('\n')}`

async function api(app: AppT) {
  const auth = new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: 'k'.repeat(43) })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
  cleanup.push(() => {
    server.closeAllConnections()
    server.close()
  })
  return async (path: string) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${ADMIN}` } })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
}
const q = (u: string) => `?u=${encodeURIComponent(u)}`

test('two sections on one search receipt open offline as different sources with their original text', async () => {
  const { app, agent, calls, previews } = scene()
  const chat = app.conversations.create(agent.id)
  const { runWebResearch } = await import('../src/tools/web-research.ts')
  const { publicMessage } = await import('../src/agents/conversations.ts')
  const result = await runWebResearch(
    { query: 'Swift actor isolation documentation', scale: 'deep', extractTop: 2 },
    { app, agentId: agent.id, conversationId: chat.id },
  )
  const m = app.conversations.add(chat.id, { role: 'tool', toolName: 'web_search', toolCallId: 'swift',
    content: result.content, meta: { searchUrls: result.urls }, source: 'tool' })
  const published = publicMessage(m)
  const read = published.sourceSections?.filter(s => s.read) ?? []
  assert.equal(read.length, 2)
  assert(!('meta' in published))
  const get = await api(app)
  const bodies = new Set<string>()
  for (const s of read) {
    const peek = await get('/api/reader/peek/' + m.id + q(s.url))
    const page = await get('/api/reader/source/' + m.id + q(s.url))
    assert.equal(peek.status, 200)
    assert.equal(page.status, 200)
    assert.deepEqual([peek.json.readable, peek.json.url, peek.json.title], [true, s.url, s.heading])
    assert.deepEqual([page.json.url, page.json.title, page.json.byline], [s.url, s.heading, 'Swift 6.4 · copia local'])
    bodies.add(page.json.blocks[0].runs[0].s)
  }
  assert.equal(bodies.size, 2)
  const other = read[0]!.url.replace(/#.*$/, '#Unobserved-Section')
  assert.equal((await get('/api/reader/source/' + m.id + q(other))).status, 404)
  assert.deepEqual(calls, [])
  assert.deepEqual(previews(), [])
})

test('only a page a step of the turn read or found, by that step: anything else is a 404 with her sentence, and nothing is fetched', async () => {
  const { app, agent, calls } = scene()
  const get = await api(app)
  const c = app.conversations.create(agent.id)
  const read = step(app, c.id, 'web_fetch', fetched('El faro', TRACKED))
  const shown = app.conversations.add(c.id, { role: 'tool', content: `Mostré ${DAILY}`, toolCallId: 'call_x', toolName: 'show_chart', source: 'tool' })
  const hers = app.conversations.add(c.id, { role: 'user', content: `Lee ${DAILY}`, source: 'mac' })
  const answer = app.conversations.add(c.id, { role: 'assistant', content: `Según ${DAILY}…`, source: 'agent' })
  const before = calls.length
  for (const [what, path] of [
    ['her own words', `/api/reader/source/${hers.id}${q(DAILY)}`],
    ['an answer', `/api/reader/source/${answer.id}${q(DAILY)}`],
    ['a tool that does not read', `/api/reader/source/${shown.id}${q(DAILY)}`],
    ['no such message', `/api/reader/source/msg_noexiste${q(DAILY)}`],
    ['another page of the site', `/api/reader/source/${read.id}${q('https://diario.example/cultura/otra')}`],
    ['another site', `/api/reader/source/${read.id}${q('https://diario.example.evil.example/cultura/faro')}`],
    ['a parameter the step never had', `/api/reader/source/${read.id}${q(`${DAILY}?edicion=8`)}`],
    ['a parameter added', `/api/reader/source/${read.id}${q(`${DAILY}?admin=1`)}`],
    ['plain http of it', `/api/reader/source/${read.id}${q('http://diario.example/cultura/faro')}`],
    ['credentials', `/api/reader/source/${read.id}${q('https://user:pw@diario.example/cultura/faro')}`],
    ['not an address', `/api/reader/source/${read.id}${q('javascript:alert(1)')}`],
    ['nothing', `/api/reader/source/${read.id}`],
    ['the slip of another page', `/api/reader/peek/${read.id}${q('https://diario.example/')}`],
    ['the slip of her words', `/api/reader/peek/${hers.id}${q(DAILY)}`],
  ] as const) {
    const r = await get(path)
    assert.equal(r.status, 404, what)
    assert.equal(r.json.error, 'Ese artículo ya no está en la conversación.', what)
  }
  assert.equal(calls.length, before, 'nothing was fetched for them')
  // A hidden step is not there either.
  app.db.run('UPDATE messages SET hidden = 1 WHERE id = ?', read.id)
  assert.equal((await get(`/api/reader/source/${read.id}${q(DAILY)}`)).status, 404)
})

test('the page the step read, as plain blocks in the reader: the address as the step has it or with less, no quote to light', async () => {
  const { app, agent, calls } = scene()
  const get = await api(app)
  const c = app.conversations.create(agent.id)
  const read = step(app, c.id, 'web_fetch', fetched('El faro', TRACKED))
  // As she sees it (without the tracking) and as the step has it: both open it.
  for (const u of [`${DAILY}?edicion=7`, TRACKED]) {
    const r = await get(`/api/reader/source/${read.id}${q(u)}`)
    assert.equal(r.status, 200, `${u}: ${JSON.stringify(r.json)}`)
    const view = r.json as ReaderView
    assert.equal(view.readable, true)
    assert.equal(view.url, new URL(u).href)
    assert.deepEqual([view.site, view.title, view.byline, view.lang], ['diario.example', 'El faro de Hércules vuelve a encenderse', 'Ana López, Luis Pardo', 'es'])
    assert.equal(view.lit, undefined, 'no quote of Faro\'s to light')
    assert.ok(view.blocks.filter((b) => b.t === 'p').length >= 4)
    assert.doesNotMatch(JSON.stringify(view), /"src"|fotos\/torre/)
  }
  // The address the page answered at is fetched, never one the app put together.
  assert.deepEqual([...new Set(calls.filter((u) => !u.includes('/fotos/')))], [`${DAILY}?edicion=7`, TRACKED])
  // A search that found it, and a page of the browser: the same reader.
  const found = step(app, c.id, 'web_search', searched([SHOP, DAILY]))
  const browsed = step(app, c.id, 'browser_open', `Ahora en: El faro — ${DAILY}\n\n## Texto`)
  for (const id of [found.id, browsed.id]) assert.equal(((await get(`/api/reader/source/${id}${q(DAILY)}`)).json as ReaderView).readable, true)
})

test('a source\'s pictures are the conversation\'s own, noted on its step: the same ones the second time, gone with it', async () => {
  const { app, agent, media, calls } = scene()
  const get = await api(app)
  const c = app.conversations.create(agent.id)
  const read = step(app, c.id, 'web_fetch', fetched('Faros', GALLERY))
  const first = await get(`/api/reader/source/${read.id}${q(GALLERY)}`)
  assert.equal(first.status, 200, JSON.stringify(first.json))
  const view = first.json as ReaderView
  const ids = view.blocks.flatMap((b) => (b.t === 'figure' ? [b.image] : []))
  assert.equal(ids.length, 6, 'six at most, as a card\'s')
  for (const id of ids) assert.match(id, /^img_[a-z0-9]+$/)
  assert.deepEqual((app.conversations.message(read.id)!.meta as any).reader, { [String(sourceKey(GALLERY))]: ids })
  assert.ok(sourceKey(GALLERY) >= 100, 'past the numbers of a visual\'s cards')
  const files = media()
  const asked = calls.length
  assert.deepEqual((await get(`/api/reader/source/${read.id}${q(GALLERY)}`)).json, view)
  assert.deepEqual(media(), files)
  assert.equal(calls.length, asked)
  assert.equal(app.conversations.sweepMedia(0), 0)
  app.conversations.delete(c.id)
  for (const id of ids) assert.ok(!media().includes(id), id)
})

test('the slip: its title, its line, its site and date, whether it reads here; never a picture, nothing in media/', async () => {
  const { app, agent, media } = scene()
  const get = await api(app)
  const c = app.conversations.create(agent.id)
  const read = step(app, c.id, 'web_search', searched([TRACKED, SHOP]))
  const r = await get(`/api/reader/peek/${read.id}${q(`${DAILY}?edicion=7`)}`)
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.deepEqual(Object.keys(r.json).sort(), ['datesVerified', 'description', 'minutes', 'published', 'readable', 'site', 'title', 'url', 'v'])
  assert.deepEqual([r.json.site, r.json.readable, r.json.published, r.json.minutes], ['diario.example', true, '2026-11-14T07:30:00.000Z', 1])
  assert.equal(typeof r.json.title, 'string')
  assert.equal(r.json.description, 'La linterna vuelve a encenderse tras cuarenta años a oscuras.')
  const shop = await get(`/api/reader/peek/${read.id}${q(SHOP)}`)
  assert.deepEqual([shop.json.site, shop.json.readable, shop.json.minutes], ['tienda.example', false, undefined])
  assert.doesNotMatch(JSON.stringify([r.json, shop.json]), /img_|image|\.png|\.jpg/)
  assert.deepEqual(media(), [], 'nothing of the conversation\'s media is written by a slip')
  // A source that is not read here opens outside: the reader says so.
  assert.deepEqual((await get(`/api/reader/source/${read.id}${q(SHOP)}`)).json, { v: 1, readable: false, url: SHOP })
})

test('a page that no longer answers is a 502 with her sentence; an incognito chat leaves nothing of it behind', async () => {
  const gone = new Set([GALLERY])
  const { app, agent, previews } = scene({ gone })
  const get = await api(app)
  const c = app.conversations.create(agent.id)
  const read = step(app, c.id, 'web_fetch', fetched('Faros', GALLERY))
  for (const kind of ['source', 'peek']) {
    const r = await get(`/api/reader/${kind}/${read.id}${q(GALLERY)}`)
    assert.equal(r.status, 502, kind)
    assert.equal(r.json.error, 'No pude traer el artículo ahora.')
  }
  const secret = app.conversations.create(agent.id, 'chat', '', true)
  const hidden = step(app, secret.id, 'web_fetch', fetched('El faro', DAILY))
  const before = previews()
  assert.equal(((await get(`/api/reader/peek/${hidden.id}${q(DAILY)}`)).json).readable, true)
  assert.equal(((await get(`/api/reader/source/${hidden.id}${q(DAILY)}`)).json as ReaderView).readable, true)
  assert.deepEqual(previews(), before, 'no page kept for an incognito chat')
})

test('cleanedIn: the same page with less, never another one', () => {
  const words = `Leí https://a.example/x/y?utm_source=n&id=3#frag y también (https://b.example/z/). Fin.`
  assert.equal(cleanedIn(words, 'https://a.example/x/y?id=3'), true)
  assert.equal(cleanedIn(words, 'https://a.example/x/y'), true)
  assert.equal(cleanedIn(words, 'https://a.example/x/y#frag'), true)
  assert.equal(cleanedIn(words, 'https://b.example/z'), true, 'a final «/» aside, and the bracket after it is not the address')
  assert.equal(cleanedIn(words, 'https://a.example/x/y?id=4'), false)
  assert.equal(cleanedIn(words, 'https://a.example/x/y#otro'), false)
  assert.equal(cleanedIn(words, 'https://a.example/x'), false)
  assert.equal(cleanedIn(words, 'https://a.example:8443/x/y'), false)
  assert.equal(cleanedIn(words, 'http://a.example/x/y'), false)
  assert.equal(cleanedIn(words, 'https://c.example/x/y'), false)
  assert.equal(cleanedIn(words, 'no es una dirección'), false)
})


test('a citation never takes the dates or body of another publisher or edition after a redirect', async () => {
  for (const [final, moved] of [
    ['https://edition.example/other-page', true],
    [DAILY + '?edicion=2', true],
    [DAILY + '/?utm_source=archive', false],
  ] as const) {
    const { app, agent } = scene({ redirects: { [DAILY]: final } })
    const get = await api(app)
    const chat = app.conversations.create(agent.id)
    const found = step(app, chat.id, 'web_fetch', 'Fuente ' + DAILY)
    for (const route of ['peek', 'source']) {
      const reply = await get('/api/reader/' + route + '/' + found.id + q(DAILY))
      assert.equal(reply.status, 200)
      assert.equal(reply.json.url, DAILY)
      if (moved) {
        assert.deepEqual(reply.json, { v: 1, readable: false, url: DAILY, movedToSite: new URL(final).hostname,
          ...(route === 'peek' ? { site: new URL(DAILY).hostname } : {}) })
      } else {
        assert.equal(reply.json.readable, true)
        assert.equal(reply.json.published, '2026-11-14T07:30:00.000Z')
      }
    }
  }
})


test('a temporary redirect that ends is recovered without clearing the preview cache', async () => {
  const other = 'https://archive.example/different-article'
  const redirects: Record<string, string> = { [DAILY]: other }
  const { app, agent, calls } = scene({ redirects })
  const get = await api(app)
  const chat = app.conversations.create(agent.id)
  const found = step(app, chat.id, 'web_fetch', 'Fuente ' + DAILY)
  const peekPath = '/api/reader/peek/' + found.id + q(DAILY)
  assert.equal((await get(peekPath)).json.movedToSite, 'archive.example')
  assert.equal((await app.previews.article(other))?.finalUrl, other)
  assert.equal(calls.includes(other), false, 'the destination is available from its own cache entry')
  delete redirects[DAILY]
  const before = calls.filter(u => u === DAILY).length
  const recovered = await get('/api/reader/source/' + found.id + q(DAILY))
  assert.equal(recovered.json.readable, true)
  assert.equal(recovered.json.url, DAILY)
  assert.equal(recovered.json.published, '2026-11-14T07:30:00.000Z')
  const next = await get(peekPath)
  assert.equal(next.json.readable, true)
  assert.equal(next.json.movedToSite, undefined)
  assert.equal(calls.filter(u => u === DAILY).length, before + 1)
})
