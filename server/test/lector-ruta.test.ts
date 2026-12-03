import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'

/*
 * Faro's reader as the app asks for it (api/reader.ts): GET /api/reader/:messageId/:ref.
 *  - It opens only a card Faro showed in one of her conversations, by the visual's message and the card's number:
 *    anything else is a 404 with her sentence, never a fetch.
 *  - The body comes as plain blocks; a figure is a picture of the conversation (img_…), never an address, at most
 *    six; the same pictures the second time, nothing new in media/; they go with the conversation and no sweep
 *    takes them before.
 *  - What does not read answers { readable: false, url } (the app opens it outside); a page that no longer answers
 *    is a 502 with her sentence; an incognito chat leaves no article behind.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { LinkPreviews } = await import('../src/services/link-preview.ts')
const { linkByRef } = await import('../src/tools/visual-schema.ts')
const { READER } = await import('../src/api/reader.ts')
const { plainOf } = await import('../src/services/article.ts')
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
const GALLERY = 'https://revista.example/faros-del-mundo'
const SHOP = 'https://tienda.example/lampara'
const EMPTY = 'https://atlas.example/'
const QUOTE = 'La linterna del faro se apagó en 1981 y nadie volvió a encenderla'
const LONG = 'https://xinwen.example/dengta'
/** An article at the reader's ceilings in a script of three bytes a letter: 600 blocks, all its words, its links. */
const longPage = () => {
  const words = '灯塔的光在夜里照亮了海面，船只沿着它回到港口。'
  const body = Array.from({ length: 600 }, (_, i) => (i % 25 === 0 ? `<h2>第${i}章 ${words}</h2>` : `<p>第${i}段：${words.repeat(8)}<a href="https://xinwen.example/dengta/${i}/${'a'.repeat(60)}">链接</a></p>`)).join('')
  return `<html lang="zh"><title>灯塔</title><body><article>${body}</article></body></html>`
}

/** An article with eight pictures in its body, each a figure. */
const galleryPage = () =>
  `<html lang="es"><title>Faros del mundo</title><body><article>${Array.from({ length: 8 }, (_, i) => `<p>El faro número ${i} se levanta sobre un acantilado y su luz se ve a veinte millas de la costa en las noches claras.</p><figure><img src="https://img.revista.example/faro-${i}.png" width="800" height="600"><figcaption>Faro ${i}</figcaption></figure>`).join('')}</article></body></html>`

function scene(o: { gone?: Set<string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-lector-'))
  const app = new App({ dataDir: dir })
  cleanup.push(() => {
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'm', reasoning: 'off' } as any)
  const pages: Record<string, Buffer | string> = {
    [DAILY]: bench('diario.html'),
    [SHOP]: bench('producto.html'),
    [EMPTY]: bench('spa.html'),
    [GALLERY]: galleryPage(),
    [LONG]: longPage(),
    'https://diario.example/fotos/torre-anochecer.jpg': png(1200, 630),
    'https://diario.example/fotos/torre-1600.jpg': png(1600, 900),
  }
  for (let i = 0; i < 8; i++) pages[`https://img.revista.example/faro-${i}.png`] = png(400 + i, 300)
  const calls: string[] = []
  const fetch: Fetcher = async (url, _init, maxBytes) => {
    calls.push(url)
    const body = pages[url]
    if (body === undefined || o.gone?.has(url)) throw new Error(`ENOTFOUND ${url}`)
    return { res: new Response(null, { status: 200, headers: { 'content-type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'image/png' } }), bytes: Buffer.from(body).subarray(0, maxBytes), url }
  }
  ;(app as any).previews = new LinkPreviews(join(dir, 'previews'), { fetch })
  return { app, agent, dir, calls, media: () => (existsSync(join(dir, 'media')) ? readdirSync(join(dir, 'media')).sort() : []) }
}

/** Shows the cards as the agent would, and keeps the tool's message as the runtime does; its id. */
async function shown(app: AppT, agent: any, conversationId: string, items: unknown[]): Promise<string> {
  const ctx = { app, agent, conversationId, runId: 'r', signal: new AbortController().signal, depth: 0, tainted: false }
  const r = await toolsFor(app, agent).find((t) => t.name === 'show_chart')!.run({ charts: [{ type: 'links', items }] }, ctx as any)
  assert.ok(r.visual, r.content)
  return app.conversations.add(conversationId, { role: 'tool', content: r.content, toolCallId: 'call_1', toolName: 'show_chart', source: 'tool', meta: { visual: r.visual } }).id
}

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

test('only a card Faro showed: anything else is a 404 with her sentence, and nothing is fetched', async () => {
  const { app, agent, calls } = scene()
  const get = await api(app)
  const c = app.conversations.create(agent.id)
  const visual = await shown(app, agent, c.id, [{ url: DAILY }])
  const hers = app.conversations.add(c.id, { role: 'user', content: `Mira ${DAILY}`, source: 'mac' })
  const plain = app.conversations.add(c.id, { role: 'tool', content: 'Resultado', toolCallId: 'call_2', toolName: 'web_fetch', source: 'tool' })
  const before = calls.length
  for (const path of [`/api/reader/${hers.id}/0`, `/api/reader/${plain.id}/0`, '/api/reader/msg_noexiste/0', `/api/reader/${visual}/1`, `/api/reader/${visual}/64`, `/api/reader/${visual}/x`, `/api/reader/${visual}/-1`, `/api/reader/${visual}/0.5`]) {
    const r = await get(path)
    assert.equal(r.status, 404, path)
    assert.equal(r.json.error, 'Ese artículo ya no está en la conversación.', path)
  }
  assert.equal(calls.length, before, 'nothing was fetched for them')
})

test('the body as plain blocks: its pictures are the conversation\'s own, six at most, the same ones the second time', async () => {
  const { app, agent, calls, media } = scene()
  const get = await api(app)
  const c = app.conversations.create(agent.id)
  const id = await shown(app, agent, c.id, [{ url: DAILY, note: 'Te lo enseño por la fecha', quote: QUOTE }, { url: GALLERY }])
  const r = await get(`/api/reader/${id}/0`)
  assert.equal(r.status, 200, JSON.stringify(r.json))
  const view = r.json as ReaderView
  assert.equal(view.readable, true)
  assert.deepEqual([view.url, view.site, view.title, view.byline, view.published, view.minutes, view.lang, view.note], [DAILY, 'diario.example', 'El faro de Hércules vuelve a encenderse', 'Ana López, Luis Pardo', '2026-11-14T07:30:00.000Z', 1, 'es', 'Te lo enseño por la fecha'])
  // The card's picture leads; the body's figure is another picture of the conversation.
  assert.match(view.lead ?? '', /^img_[a-z0-9]+$/)
  const figures = view.blocks.filter((b) => b.t === 'figure')
  assert.equal(figures.length, 1)
  assert.match(figures[0]!.t === 'figure' ? figures[0]!.image : '', /^img_[a-z0-9]+$/)
  assert.equal(app.conversations.readImage(figures[0]!.t === 'figure' ? figures[0]!.image : '')!.mime, 'image/png')
  // No address of a picture, and no src, ever reaches the app.
  const json = JSON.stringify(view)
  assert.doesNotMatch(json, /"src"|fotos\/torre/)
  // Where the quote is: the light finds it.
  assert.ok(view.lit)
  assert.equal(plainOf(view.blocks[view.lit!.block]!).slice(view.lit!.from, view.lit!.to), QUOTE)
  assert.deepEqual(view.toc, [{ block: view.blocks.findIndex((b) => b.t === 'h'), text: 'Un mecanismo de 1850' }])
  for (const b of view.blocks) if ('runs' in b) for (const run of b.runs) if (run.href) assert.match(run.href, /^https?:\/\//)

  // The second reading: the same pictures, nothing new on disk, nobody asked again.
  const files = media()
  const asked = calls.length
  const again = await get(`/api/reader/${id}/0`)
  assert.deepEqual(again.json, r.json)
  assert.deepEqual(media(), files)
  assert.equal(calls.length, asked)

  // Eight figures in the body: six are brought, the others are not there.
  const many = (await get(`/api/reader/${id}/1`)).json as ReaderView
  assert.equal(many.blocks.filter((b) => b.t === 'figure').length, READER.figures)
  assert.deepEqual(many.blocks.filter((b) => b.t === 'figure').map((b) => (b.t === 'figure' ? b.caption : '')), ['Faro 0', 'Faro 1', 'Faro 2', 'Faro 3', 'Faro 4', 'Faro 5'])
  // The seventh and eighth are never asked for (the first was asked once more: it is also the card's picture).
  assert.deepEqual([...new Set(calls.filter((u) => u.startsWith('https://img.revista.example/')))].sort(), Array.from({ length: READER.figures }, (_, i) => `https://img.revista.example/faro-${i}.png`))
})

test('an article weighs at most its 400 KB in bytes, however many each letter takes: it ends earlier, never inside a block', async () => {
  const { app, agent } = scene()
  const get = await api(app)
  const c = app.conversations.create(agent.id)
  const id = await shown(app, agent, c.id, [{ url: LONG }])
  const r = await get(`/api/reader/${id}/0`)
  assert.equal(r.status, 200, JSON.stringify(r.json))
  const view = r.json as ReaderView
  const bytes = Buffer.byteLength(JSON.stringify(view))
  assert.ok(bytes <= READER.viewBytes, `${bytes} bytes`)
  assert.ok(view.blocks.length > 300 && view.blocks.length < 600, `${view.blocks.length} blocks`)
  // Every paragraph it keeps is whole, and its headings are those of the blocks it keeps.
  for (const b of view.blocks) if (b.t === 'p') assert.match(plainOf(b), /^第\d+段：(灯塔的光在夜里照亮了海面，船只沿着它回到港口。){8}链接$/)
  assert.ok(view.toc.length > 0 && view.toc.every((h) => view.blocks[h.block]?.t === 'h'))
})

test('the pictures live and die with the conversation: a sweep leaves them, deleting it takes them', async () => {
  const { app, agent, media } = scene()
  const get = await api(app)
  const c = app.conversations.create(agent.id)
  const other = app.conversations.create(agent.id)
  const id = await shown(app, agent, c.id, [{ url: GALLERY }])
  const view = (await get(`/api/reader/${id}/0`)).json as ReaderView
  const ids = view.blocks.flatMap((b) => (b.t === 'figure' ? [b.image] : []))
  assert.equal(ids.length, 6)
  // An old sweep of orphans (everything older than now): they are referenced, they stay.
  assert.equal(app.conversations.sweepMedia(0), 0)
  for (const image of ids) assert.ok(media().includes(image), image)
  // The visual's message says which ones, without telling the apps (no notice for a reading).
  assert.deepEqual((app.conversations.message(id)!.meta as any).reader, { 0: ids })
  // Another conversation's deletion leaves them; this one's takes them.
  app.conversations.delete(other.id)
  for (const image of ids) assert.ok(media().includes(image), image)
  app.conversations.delete(c.id)
  for (const image of ids) assert.ok(!media().includes(image), image)
})

test('what does not read is said so (the app opens it outside); a page that no longer answers is a 502 with her sentence', async () => {
  const gone = new Set<string>()
  const { app, agent, calls } = scene({ gone })
  const get = await api(app)
  const c = app.conversations.create(agent.id)
  const id = await shown(app, agent, c.id, [{ url: SHOP }, { url: EMPTY }, { url: DAILY, price: '3 €' }])
  // The shop and the empty page open outside. A suggested price on a newspaper article leaves its reader available.
  const asked = calls.length
  for (const [ref, url] of [[0, SHOP], [1, EMPTY]] as const) assert.deepEqual((await get(`/api/reader/${id}/${ref}`)).json, { v: 1, readable: false, url })
  assert.equal(calls.length, asked)
  const editorial = await get(`/api/reader/${id}/2`)
  assert.equal(editorial.json.readable, true)
  assert.equal(editorial.json.url, DAILY)
  // A card of a visual kept before cards knew whether they read: asked, and answered as it is now.
  const old = app.conversations.add(c.id, { role: 'tool', content: 'Mostré', toolCallId: 'call_9', toolName: 'show_chart', source: 'tool', meta: { visual: { v: 1, kind: 'board', locale: 'es', charts: [{ type: 'links', items: [{ url: EMPTY, site: 'atlas.example', title: 'Atlas', ref: 0 }, { url: 'https://caido.example/nota', site: 'caido.example', title: 'Caído', ref: 1 }] }] } } })
  assert.deepEqual((await get(`/api/reader/${old.id}/0`)).json, { v: 1, readable: false, url: EMPTY })
  gone.add('https://caido.example/nota')
  const failed = await get(`/api/reader/${old.id}/1`)
  assert.equal(failed.status, 502)
  assert.equal(failed.json.error, 'No pude traer el artículo ahora.')
})

test('an incognito chat reads the article and leaves no article behind on the Mac', async () => {
  const { app, agent, dir } = scene()
  const get = await api(app)
  const c = app.conversations.create(agent.id, 'chat', '', true)
  const id = await shown(app, agent, c.id, [{ url: DAILY }])
  const view = (await get(`/api/reader/${id}/0`)).json as ReaderView
  assert.equal(view.readable, true)
  assert.ok(view.blocks.length > 5)
  const kept = existsSync(join(dir, 'previews')) ? readdirSync(join(dir, 'previews')) : []
  assert.deepEqual(kept.filter((n) => n.endsWith('.doc') || n.endsWith('.json')), [])
})


test('opening a saved card repairs its dates and preserves the rest of its visual', async () => {
  const { app, agent } = scene()
  const get = await api(app)
  const chat = app.conversations.create(agent.id)
  const id = await shown(app, agent, chat.id, [{ url: GALLERY }, { url: DAILY, note: 'Opening of the harbor' }])
  const meta = app.conversations.message(id)!.meta!
  for (const ref of [0, 1]) {
    const card = linkByRef(meta.visual, ref)!
    card.published = '2020-01-01'
    delete card.datesVerified
  }
  app.conversations.updateMessage(id, { meta })
  const getCard = (ref: number) => linkByRef(app.conversations.message(id)!.meta!.visual, ref)!
  const secondBefore = getCard(1)
  const first = await get('/api/reader/' + id + '/0')
  assert.equal(first.status, 200)
  assert.equal(first.json.datesVerified, true)
  assert.equal(first.json.published, undefined)
  assert.deepEqual([getCard(0).published, getCard(0).datesVerified], [undefined, true])
  assert.deepEqual(getCard(1), secondBefore)
  const second = await get('/api/reader/' + id + '/1')
  assert.equal(second.status, 200)
  assert.equal(getCard(1).published, '2026-11-14T07:30:00.000Z')
  assert.equal(getCard(1).note, secondBefore.note)
  const saved = app.conversations.message(id)!.meta
  await get('/api/reader/' + id + '/1')
  assert.deepEqual(app.conversations.message(id)!.meta, saved)
})
