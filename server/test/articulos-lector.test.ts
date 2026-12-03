import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

/*
 * Faro's own article reader (services/article.ts, services/article-reader.ts) and what the Mac keeps of it next to a
 * page's preview (services/link-preview.ts):
 *  - a bench of twelve pages written by hand with the structure of the kinds of sites she reads: what each one is,
 *    who wrote it, when, in which language and direction, and where its body starts;
 *  - pages made to hold the reader (megabytes of openings that never close, nesting, structured data that is huge or
 *    broken, a srcset of ten thousand pictures, addresses that run code): each ends at once, and nothing that is not
 *    an http(s) address comes out;
 *  - the thread: a reader that never ends is stopped at its time and the server keeps answering; a third page waits;
 *  - a quote is found however it is spaced, quoted, hyphenated or cased, and only when it is there;
 *  - the body is kept a week next to its preview, swept and erased with it, never kept by an incognito chat.
 */

process.env.FARO_SECRETS = 'file'

const { extractArticle, quoteIn, locate, plainOf, docText, ARTICLE } = await import('../src/services/article.ts')
const { readArticleOffThread, articleReaders, ARTICLE_READER } = await import('../src/services/article-reader.ts')
const { LinkPreviews } = await import('../src/services/link-preview.ts')
const { App } = await import('../src/app.ts')
import type { Fetcher } from '../src/services/link-preview.ts'
import type { ArticleDoc } from '../src/services/article.ts'

const FIXTURES = new URL('./fixtures/articulos/', import.meta.url)
const page = (name: string) => readFileSync(new URL(name, FIXTURES), 'utf8')
const NOW = Date.parse('2026-11-16T12:00:00Z')

/** Every address the reader gives back, in a run or as a figure. */
function addresses(doc: ArticleDoc | undefined): string[] {
  return (doc?.blocks ?? []).flatMap((b) => ('runs' in b ? b.runs.flatMap((r) => (r.href ? [r.href] : [])) : b.t === 'figure' ? [b.src] : []))
}
/** The first paragraph of the body: where the article starts. */
const firstParagraph = (doc: ArticleDoc | undefined) => plainOf(doc?.blocks.find((b) => b.t === 'p') ?? { t: 'hr' })

// ── The bench ───────────────────────────────────────────────────────────────────────────────────────────────

interface Expected {
  readable: boolean
  kind: 'article' | 'product' | 'page'
  starts?: string
  blocks?: [number, number]
  byline?: string
  published?: string
  lang?: string
  dir?: 'ltr' | 'rtl'
  /** Words that are chrome around the article, never in its body. */
  never?: string[]
}

const BENCH: Record<string, Expected> = {
  // A daily: <article>, JSON-LD NewsArticle with two authors, a lead figure with a srcset, nav, ads, related, footer.
  'diario.html': { readable: true, kind: 'article', starts: 'La linterna del faro se apagó en 1981', blocks: [7, 9], byline: 'Ana López, Luis Pardo', published: '2026-11-14T07:30:00.000Z', lang: 'es', never: ['Lo más leído', 'Publicidad', 'Compartir en redes', 'Te puede interesar', 'Todos los derechos', 'Por Ana López'] },
  // A paper whose body is only marked itemprop=articleBody, next to a box of other stories with more text than it.
  'itemprop.html': { readable: true, kind: 'article', starts: 'For more than half a century', blocks: [7, 9], byline: 'Margaret Hale', published: '2026-11-12', lang: 'en-GB', never: ['Elsewhere in the paper', 'standfirst', 'News'] },
  // Medium: the body in a <section>, no <article>, a figure and a <pre> in it.
  'medium.html': { readable: true, kind: 'article', starts: 'I took the job because it sounded romantic', blocks: [7, 8], byline: 'Sam Rivers', published: '2026-10-03T16:05:00.000Z', lang: 'en', never: ['Sign in', 'About'] },
  // WordPress: comments and a sidebar beside the post, an entry header with the title, a footer of categories.
  'wordpress.html': { readable: true, kind: 'article', starts: 'La lente de Fresnel es la parte más delicada', blocks: [7, 9], byline: 'Carmen Ruiz', published: '2026-09-21T10:00:00.000Z', lang: 'es-MX', never: ['comentarios', 'microfibra', 'Entradas recientes', 'WordPress', 'Publicado por'] },
  // Wikipedia: <main role=main>, an infobox, a table of contents, [editar] links, footnotes, a navbox and references.
  'wikipedia.html': { readable: true, kind: 'article', starts: 'La Torre de Hércules es un faro situado', blocks: [6, 8], lang: 'es', dir: 'ltr', never: ['[1]', 'editar', 'Índice', 'Faros de España', 'Fuente de ejemplo', 'Para otros usos', 'Ubicación', 'Referencias'] },
  // Substack: JSON-LD without a body, a subscription box in the middle of the post.
  'substack.html': { readable: true, kind: 'article', starts: 'The cottage sits forty steps below the lamp', blocks: [5, 7], byline: 'Iris Calder', published: '2026-11-02T09:00:00.000Z', lang: 'en', never: ['Thanks for reading', 'Privacy'] },
  // AMP: an ⚡ page, its picture an <amp-img>, its article inside an @graph.
  'amp.html': { readable: true, kind: 'article', starts: 'O Farol da Barra, em Salvador', blocks: [5, 7], byline: 'João Mendes', published: '2026-11-10T16:20:00.000Z', lang: 'pt-BR', never: ['Jornal da Costa ©'] },
  // Arabic, right to left.
  'rtl.html': { readable: true, kind: 'article', starts: 'افتتح في مدينة الإسكندرية', blocks: [5, 7], byline: 'ليلى حسن', published: '2026-11-08T09:00:00.000Z', lang: 'ar', dir: 'rtl', never: ['الرئيسية', 'جميع الحقوق'] },
  // A paywall: two paragraphs before the wall, «isAccessibleForFree»: "False".
  'muro.html': { readable: false, kind: 'article', byline: 'Pilar Gómez', published: '2026-11-15T06:00:00.000Z', lang: 'es' },
  // A product: JSON-LD Product, a long description, a price.
  'producto.html': { readable: false, kind: 'product', lang: 'es' },
  // A video page: og:type video.other, a player and one line.
  'video.html': { readable: false, kind: 'page', lang: 'es', never: ['Precioso'] },
  // A single-page app: an empty <body> its scripts fill.
  'spa.html': { readable: false, kind: 'page', lang: 'en' },
}

test('the bench: twelve kinds of page, each read as what it is, with its author, its date, its language and where its body starts', () => {
  assert.equal(readdirSync(FIXTURES).filter((f) => f.endsWith('.html')).length, 12)
  for (const [name, want] of Object.entries(BENCH)) {
    const { facts, doc } = extractArticle(page(name), 'https://site.example/seccion/articulo', NOW)
    const at = (what: string) => `${name}: ${what}`
    assert.equal(facts.readable, want.readable, at('readable'))
    assert.equal(facts.kind, want.kind, at('kind'))
    assert.equal(facts.byline, want.byline, at('byline'))
    assert.equal(facts.published, want.published, at('published'))
    assert.equal(facts.lang, want.lang, at('lang'))
    assert.equal(facts.dir, want.dir, at('dir'))
    if (want.readable) {
      assert.ok(facts.minutes! >= 1 && facts.minutes! <= 120, at('minutes'))
      assert.ok(firstParagraph(doc).startsWith(want.starts!), at(`starts with «${firstParagraph(doc).slice(0, 50)}»`))
      const n = doc!.blocks.length
      assert.ok(n >= want.blocks![0] && n <= want.blocks![1], at(`${n} blocks`))
    } else assert.equal(facts.minutes, undefined, at('no minutes when it does not read'))
    const text = doc ? docText(doc) : ''
    for (const chrome of want.never ?? []) assert.ok(!text.includes(chrome), at(`«${chrome}» is not the article`))
    for (const address of addresses(doc)) assert.match(address, /^https?:\/\//, at(address))
  }
})

test('the body keeps its shape as plain blocks: headings, quotes, lists, code, figures with their caption; links only to http(s)', () => {
  const daily = extractArticle(page('diario.html'), 'https://diario.example/cultura/faro', NOW).doc!
  // The page's own title (its <h1>) is not repeated as the first heading.
  assert.ok(!daily.blocks.some((b) => b.t === 'h' && plainOf(b) === 'El faro de Hércules vuelve a encenderse'))
  assert.equal(daily.title, 'El faro de Hércules vuelve a encenderse')
  // The widest picture of the srcset, made absolute; its caption from <figcaption>.
  assert.deepEqual(daily.blocks.find((b) => b.t === 'figure'), { t: 'figure', src: 'https://diario.example/fotos/torre-1600.jpg', caption: 'La torre, al anochecer del jueves.' })
  assert.deepEqual(daily.blocks.find((b) => b.t === 'h'), { t: 'h', level: 2, runs: [{ s: 'Un mecanismo de 1850' }] })
  assert.ok(daily.blocks.some((b) => b.t === 'quote' && plainOf(b).startsWith('«Cuando volvió a girar')))
  const linked = daily.blocks.find((b) => 'runs' in b && b.runs.some((r) => r.href))!
  assert.ok('runs' in linked)
  assert.deepEqual(linked.runs.filter((r) => r.href || r.i), [{ s: 'piezas del museo', href: 'https://museo.example.org/optica' }, { s: 'hechas a mano', i: true }])
  const medium = extractArticle(page('medium.html'), 'https://medium.example/@sam/keeper', NOW).doc!
  assert.deepEqual(medium.blocks.find((b) => b.t === 'pre'), { t: 'pre', s: '06:00  lamp off\n18:42  lamp on' })
  const press = extractArticle(page('wordpress.html'), 'https://blog.example/limpiar', NOW).doc!
  assert.deepEqual(press.blocks.filter((b) => b.t === 'li').map((b) => [plainOf(b), b.t === 'li' && b.ordered, b.t === 'li' && b.depth]), [['Pincel de pelo de marta', false, 0], ['Paño de algodón sin pelusa', false, 0], ['Alcohol isopropílico', false, 0]])
  const amp = extractArticle(page('amp.html'), 'https://jornal.example.com.br/cidade/farol', NOW).doc!
  assert.deepEqual(amp.blocks[0], { t: 'figure', src: 'https://img.jornal.example.com.br/farol-barra.jpg' })
  // A body's words: none of the page's markup, control or direction characters.
  for (const doc of [daily, medium, press, amp]) assert.doesNotMatch(JSON.stringify(doc), /<[a-z/]|[\u0000-\u0008​-‏‪-‮⁦-⁩]/i)
})

test('what a page claims is checked: a date outside 1990–now+2 days, a byline that is an address, a language that is not one', () => {
  const p = (n: number) => Array.from({ length: n }, (_, i) => `<p>Párrafo ${i}: la linterna giraba despacio sobre la bahía mientras los barcos volvían al puerto.</p>`).join('')
  const read = (head: string) => extractArticle(`<html ${head}><body><article>${p(8)}</article></body></html>`, 'https://x.example/a', NOW).facts
  assert.equal(read('><meta property="article:published_time" content="2031-01-01T00:00:00Z"').published, undefined)
  assert.equal(read('><meta property="article:published_time" content="1985-05-01"').published, undefined)
  assert.equal(read('><meta property="article:published_time" content="ayer por la tarde"').published, undefined)
  // Day and month in that order are not guessed: «05/11/2026» is May in one country and November in another.
  assert.equal(read('><meta name="date" content="05/11/2026"').published, undefined)
  assert.equal(read('><meta name="date" content="2026-11-17"').published, undefined)
  assert.equal(read('><meta name="pubdate" content="2026-11-17"').published, '2026-11-17')
  // An RFC 2822 date, as a server or a feed writes it, is read as it is; an ISO one may have a space for its T.
  assert.equal(read('><meta name="pubdate" content="Sat, 14 Nov 2026 09:30:00 GMT"').published, '2026-11-14T09:30:00.000Z')
  assert.equal(read('><meta name="pubdate" content="2026-11-14 09:30:00Z"').published, '2026-11-14T09:30:00.000Z')
  assert.equal(read('><meta name="author" content="https://facebook.example/ana"').byline, undefined)
  assert.equal(read('><meta name="author" content="Ana‮ López">').byline, 'Ana López')
  assert.equal(read('lang="es_ES"').lang, 'es-ES')
  assert.equal(read('lang="not a language"').lang, undefined)
  assert.equal(read('lang="he"').dir, 'rtl')
  assert.equal(read('lang="en" dir="sideways"').dir, undefined)
})

// ── Pages made to hold the reader ───────────────────────────────────────────────────────────────────────────

const paragraphs = (n: number) => Array.from({ length: n }, (_, i) => `<p>Párrafo ${i}: la linterna giraba despacio sobre la bahía mientras los barcos volvían al puerto antes de la tormenta.</p>`).join('')

test('hostile pages end at once, read right, and give back nothing but http(s) addresses', () => {
  const pictures = Array.from({ length: 10_000 }, (_, i) => `https://cdn.example/f/${i}.jpg ${400 + i}w`).join(', ')
  const hostile: Record<string, { html: string; readable: boolean }> = {
    'three megabytes of <div> that never close': { html: '<div>'.repeat(600_000), readable: false },
    'fifty thousand nested tags around the article': { html: `<html><body><article>${'<div><span>'.repeat(25_000)}${paragraphs(6)}${'</span></div>'.repeat(25_000)}</article></body></html>`, readable: true },
    'a JSON-LD of two megabytes and a broken one': { html: `<html><body><article>${paragraphs(6)}</article><script type="application/ld+json">{"@type":"NewsArticle","articleBody":"${'x'.repeat(2_000_000)}"}</script><script type="application/ld+json">{"@type": "NewsArticle", "headline": </script></body></html>`, readable: true },
    'a srcset of ten thousand pictures': { html: `<article><figure><img srcset="${pictures}"></figure>${paragraphs(6)}</article>`, readable: true },
    'addresses that run code or carry data': {
      html: `<article><p>Mira <a href="javascript:alert(1)">esto</a>, <a href=" JaVaScRiPt:alert(2)">eso</a> y <a href="data:text/html,<script>x</script>">aquello</a>.</p><img src="data:image/png;base64,iVBORw0KGgo=" width="800" height="600"><figure><img src="javascript:alert(3)"><img src="https://x.example/dibujo.svg"></figure><a href="vbscript:x">vb</a>${paragraphs(6)}</article>`,
      readable: true,
    },
    'openings with quotes that never close': { html: `<p>${'<a "'.repeat(300_000)}`, readable: false },
    'two million «<»': { html: '<'.repeat(2_000_000), readable: false },
    'comments that never close': { html: `${paragraphs(6)}${'<!--'.repeat(500_000)}`, readable: true },
  }
  for (const [name, { html, readable }] of Object.entries(hostile)) {
    const start = performance.now()
    const r = extractArticle(html, 'https://site.example/a', NOW)
    const ms = performance.now() - start
    assert.ok(ms < 1000, `${name}: ${Math.round(ms)} ms`)
    assert.equal(r.facts.readable, readable, name)
    const out = JSON.stringify(r)
    assert.doesNotMatch(out, /javascript:|data:|vbscript:/i, name)
    for (const address of addresses(r.doc)) assert.match(address, /^https?:\/\/[^\s]+$/, `${name}: ${address}`)
    assert.ok(out.length < 400_000, `${name}: ${out.length} characters`)
  }
  // The srcset gives its widest picture within what is read of it; the made-up addresses are words, not links.
  const set = extractArticle(hostile['a srcset of ten thousand pictures']!.html, 'https://site.example/a', NOW).doc!
  assert.match((set.blocks[0] as { src: string }).src, /^https:\/\/cdn\.example\/f\/\d+\.jpg$/)
  const code = extractArticle(hostile['addresses that run code or carry data']!.html, 'https://site.example/a', NOW).doc!
  assert.equal(plainOf(code.blocks[0]!), 'Mira esto, eso y aquello.')
  assert.ok(!code.blocks.some((b) => b.t === 'figure'), 'no picture from data:, javascript: or an SVG')
})

test('a long page is kept within its ceilings: blocks, words, runs and figures', () => {
  const huge = `<article>${Array.from({ length: 2000 }, (_, i) => `<p><b>${i}</b> ${'palabra '.repeat(40)}<a href="https://e.example/${i}">enlace</a> <i>fin</i></p><figure><img src="https://img.example/${i}.jpg"></figure>`).join('')}</article>`
  const doc = extractArticle(huge, 'https://site.example/a', NOW).doc!
  assert.ok(doc.blocks.length <= ARTICLE.blocks)
  assert.ok(docText(doc).length <= ARTICLE.textChars + ARTICLE.blocks)
  assert.ok(doc.blocks.filter((b) => b.t === 'figure').length <= ARTICLE.figures)
  assert.ok(doc.blocks.reduce((n, b) => n + ('runs' in b ? b.runs.length : 0), 0) <= ARTICLE.runs)
})

// ── The thread ──────────────────────────────────────────────────────────────────────────────────────────────

test('the thread: a page is read off the server, and one that never ends is stopped at 3 s while the server keeps answering', async () => {
  const real = await readArticleOffThread(page('diario.html'), 'https://diario.example/cultura/faro')
  assert.equal(real.facts.readable, true)
  assert.equal(real.facts.byline, 'Ana López, Luis Pardo')
  assert.ok(firstParagraph(real.doc).startsWith('La linterna del faro'))

  assert.equal(ARTICLE_READER.ms, 3000)
  let ticks = 0
  const beat = setInterval(() => ticks++, 10)
  const start = performance.now()
  await assert.rejects(readArticleOffThread('<p>x</p>', 'https://x.example/', { reader: new URL('data:text/javascript,for(;;){}') }), /took too long/)
  const ms = performance.now() - start
  clearInterval(beat)
  assert.ok(ms >= 2900 && ms < 6000, `stopped after ${Math.round(ms)} ms`)
  assert.ok(ticks >= 100, `the server's thread answered ${ticks} times meanwhile`)
  assert.deepEqual(articleReaders(), { running: 0, waiting: 0 })
})

test('the thread: two pages at a time, the third waits its turn; a page that eats memory dies alone; a cancelled one stops', async () => {
  const forever = new URL('data:text/javascript,for(;;){}')
  const started = performance.now()
  const ended: number[] = []
  const reads = [0, 1, 2].map(() => readArticleOffThread('<p>x</p>', 'https://x.example/', { reader: forever, timeoutMs: 400 }).catch(() => ended.push(performance.now() - started)))
  await new Promise((r) => setTimeout(r, 50))
  assert.deepEqual(articleReaders(), { running: 2, waiting: 1 })
  await Promise.all(reads)
  ended.sort((a, b) => a - b)
  assert.ok(ended[2]! >= 750, `the third ended at ${Math.round(ended[2]!)} ms, after the first two`)
  assert.deepEqual(articleReaders(), { running: 0, waiting: 0 })

  const greedy = new URL('data:text/javascript,const all=[];for(;;)all.push(new Array(1e6).fill(Math.random()))')
  await assert.rejects(readArticleOffThread('<p>x</p>', 'https://x.example/', { reader: greedy, timeoutMs: 20_000 }), /memory|failed|without an answer/)
  const cancelled = new AbortController()
  setTimeout(() => cancelled.abort(), 50)
  await assert.rejects(readArticleOffThread('<p>x</p>', 'https://x.example/', { reader: forever, signal: cancelled.signal }), /cancelled/)
  // One waiting in the queue goes when its request does, and never runs.
  const held = [0, 1].map(() => readArticleOffThread('<p>x</p>', 'https://x.example/', { reader: forever, timeoutMs: 300 }).catch(() => undefined))
  const leaving = new AbortController()
  const third = readArticleOffThread('<p>x</p>', 'https://x.example/', { reader: forever, signal: leaving.signal })
  assert.deepEqual(articleReaders(), { running: 2, waiting: 1 })
  leaving.abort()
  await assert.rejects(third, /cancelled/)
  assert.deepEqual(articleReaders(), { running: 2, waiting: 0 })
  await Promise.all(held)
})

// ── Quotes ──────────────────────────────────────────────────────────────────────────────────────────────────

test('a quote is found however it is spaced, quoted, hyphenated or cased, and only when it is there', () => {
  const text = 'El 3 de mayo, la linterna se apagó en 1981 y “nadie” volvió a en­cenderla — dijo el farero.\nY el segundo párrafo empieza así.'
  assert.ok(quoteIn(text, 'la  linterna se APAGÓ en 1981 y "nadie" volvió a encenderla'))
  assert.ok(quoteIn(text, '«La linterna se apagó en 1981 y «nadie» volvió a encenderla - dijo el farero.»'))
  assert.ok(quoteIn(text, '…volvió a encenderla — dijo el farero…'))
  // NFKC: a ligature and full-width letters are the letters they stand for.
  assert.ok(quoteIn('La ﬁesta del faro', 'la fiesta del faro'))
  assert.ok(quoteIn('ＦＡＲＯ de noche', 'faro de noche'))
  assert.ok(!quoteIn(text, 'la linterna se encendió en 1981'))
  // Across two paragraphs with a word left out: not what the page says.
  assert.ok(!quoteIn(text, 'dijo el farero. El segundo párrafo empieza'))
  assert.ok(!quoteIn(text, '   '))
  assert.ok(!quoteIn(text, '«»'))
  // An accent written apart (a letter and U+0301) is the same accent, in the quote or in the page; never no accent.
  const cafe = 'El café de la esquina abrió en 1981 y nadie lo cerró.'
  assert.ok(quoteIn(cafe, 'El café de la esquina abrió en 1981'.normalize('NFD')))
  assert.ok(quoteIn(cafe.normalize('NFD'), 'el CAFÉ de la esquina abrió'))
  assert.ok(!quoteIn(cafe, 'El cafe de la esquina abrio'))
  assert.ok(!quoteIn(cafe.normalize('NFD'), 'El cafe de la esquina abrio'))
})

test('locate: the block and the offsets that, on that block\'s own text, give back the quote', () => {
  const blocks = [
    { t: 'h' as const, level: 2 as const, runs: [{ s: 'Un mecanismo' }] },
    { t: 'p' as const, runs: [{ s: 'La óptica, fabricada en ' }, { s: 'París', b: true as const }, { s: ' a mediados del siglo XIX, pesa casi dos­ toneladas.' }] },
    { t: 'figure' as const, src: 'https://x.example/a.jpg', caption: 'La lente vista desde abajo' },
  ]
  const lit = locate(blocks, 'fabricada en parís a mediados del siglo xix, pesa casi dos toneladas')!
  assert.equal(lit.block, 1)
  assert.equal(plainOf(blocks[1]!).slice(lit.from, lit.to), 'fabricada en París a mediados del siglo XIX, pesa casi dos­ toneladas')
  const cap = locate(blocks, '«la lente vista»')!
  assert.deepEqual(cap, { block: 2, from: 0, to: 14 })
  assert.equal(locate(blocks, 'no está'), undefined)
  // Characters beyond the BMP keep their place.
  const emoji = [{ t: 'p' as const, runs: [{ s: '🌊 Olas de 🌊 dos metros' }] }]
  const wave = locate(emoji, 'de 🌊 dos')!
  assert.equal(plainOf(emoji[0]!).slice(wave.from, wave.to), 'de 🌊 dos')
  // A quote with its accents written apart finds the page's; on a page that writes them apart, its offsets hold the marks.
  assert.deepEqual(locate(blocks, 'La óptica, fabricada en París'.normalize('NFD')), { block: 1, from: 0, to: 29 })
  const apart = [{ t: 'p' as const, runs: [{ s: 'Dijo: «el café de la esquina abrió en 1981».'.normalize('NFD') }] }]
  const cafe = locate(apart, 'café de la esquina abrió')!
  assert.equal(plainOf(apart[0]!).slice(cafe.from, cafe.to), 'café de la esquina abrió'.normalize('NFD'))
})

// ── Kept with the preview ─────────────────────────────────────────────────────────────────────────────────

const ARTICLE_URL = 'https://diario.example/cultura/faro'
function web(pages: Record<string, string>) {
  const calls: string[] = []
  const fetch: Fetcher = async (url, _init, maxBytes) => {
    calls.push(url)
    const body = pages[url]
    if (body === undefined) throw new Error(`ENOTFOUND ${url}`)
    return { res: new Response(null, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }), bytes: Buffer.from(body).subarray(0, maxBytes), url }
  }
  return { fetch, calls }
}
const inThread = async (html: string, base: string) => extractArticle(html, base, NOW)
const hash = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 40)

test('the article is kept a week next to its preview (0600), read from there by the reader, swept and erased with it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-articulos-'))
  try {
    let now = Date.now()
    const { fetch, calls } = web({ [ARTICLE_URL]: page('diario.html') })
    const previews = new LinkPreviews(dir, { fetch, now: () => now, read: inThread })
    const first = await previews.page(ARTICLE_URL)
    assert.equal(first.facts?.readable, true)
    assert.ok(first.doc!.blocks.length > 5)
    const doc = join(dir, `${hash(`page ${ARTICLE_URL}`)}.doc`)
    assert.ok(existsSync(doc))
    assert.equal(statSync(doc).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(readFileSync(doc, 'utf8')), first.doc)
    // The reader reads what is kept: nobody is asked again.
    const read = await previews.article(ARTICLE_URL)
    assert.deepEqual(read, { finalUrl: ARTICLE_URL, facts: first.facts, doc: first.doc })
    assert.deepEqual((await previews.page(ARTICLE_URL)).doc, first.doc)
    const pages = () => calls.filter((c) => c === ARTICLE_URL).length
    assert.equal(pages(), 1)
    // A body that went missing is read again with its page.
    rmSync(doc)
    assert.equal((await previews.article(ARTICLE_URL))?.facts.readable, true)
    assert.equal(pages(), 2)
    assert.ok(existsSync(doc))
    // Past its week, the sweep takes the body with the rest.
    for (const name of readdirSync(dir)) utimesSync(join(dir, name), new Date(now - 9 * 86_400_000), new Date(now - 9 * 86_400_000))
    previews.sweep()
    assert.deepEqual(readdirSync(dir), [])
    // «Borrar todo» takes everything.
    now += 1000
    await previews.page(ARTICLE_URL)
    assert.ok(existsSync(doc))
    previews.erase()
    assert.ok(!existsSync(dir))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('what is past its week goes on its own, when Faro starts and every five minutes, even when nothing new is kept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-articulos-barrido-'))
  const app = new App({ dataDir: dir, realMac: false })
  const previewsDir = join(dir, 'previews')
  const kept = () => (existsSync(previewsDir) ? readdirSync(previewsDir).sort() : [])
  const timers: { ms: number; fn: () => void }[] = []
  const { setTimeout: realTimeout, setInterval: realInterval } = globalThis
  try {
    let now = Date.now()
    const { fetch } = web({ [ARTICLE_URL]: page('diario.html') })
    ;(app as any).previews = new LinkPreviews(previewsDir, { fetch, now: () => now, read: inThread })
    const aged = () => {
      for (const name of readdirSync(previewsDir)) utimesSync(join(previewsDir, name), new Date(now - 9 * 86_400_000), new Date(now - 9 * 86_400_000))
    }
    await app.previews.page(ARTICLE_URL)
    assert.ok(kept().some((n) => n.endsWith('.doc')))
    aged()
    // Read again past its week without keeping anything (an incognito chat, her reader): nothing is swept by that.
    await app.previews.page(ARTICLE_URL, { keep: false })
    await app.previews.article(ARTICLE_URL, { keep: false })
    assert.ok(kept().some((n) => n.endsWith('.doc')))
    ;(globalThis as any).setTimeout = (fn: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms === 15_000) timers.push({ ms, fn })
      return realTimeout(fn, ms, ...rest)
    }
    ;(globalThis as any).setInterval = (fn: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms === 5 * 60_000) timers.push({ ms, fn })
      return realInterval(fn, ms, ...rest)
    }
    try {
      await app.start()
    } finally {
      Object.assign(globalThis, { setTimeout: realTimeout, setInterval: realInterval })
    }
    // Shortly after it starts, with the pictures nothing refers to.
    for (const t of timers.filter((t) => t.ms === 15_000)) t.fn()
    assert.deepEqual(kept(), [])
    // And every five minutes.
    now += 1000
    await app.previews.page(ARTICLE_URL)
    aged()
    for (const t of timers.filter((t) => t.ms === 5 * 60_000)) t.fn()
    assert.deepEqual(kept(), [])
  } finally {
    Object.assign(globalThis, { setTimeout: realTimeout, setInterval: realInterval })
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an incognito chat reads the article and keeps nothing; a preview kept before articles were read is read again once', async () => {
  const quiet = mkdtempSync(join(tmpdir(), 'faro-articulos-quiet-'))
  const dir = mkdtempSync(join(tmpdir(), 'faro-articulos-v1-'))
  try {
    const { fetch, calls } = web({ [ARTICLE_URL]: page('diario.html') })
    const incognito = new LinkPreviews(quiet, { fetch, read: inThread })
    assert.equal((await incognito.page(ARTICLE_URL, { keep: false })).facts?.readable, true)
    assert.equal((await incognito.article(ARTICLE_URL, { keep: false }))?.facts.readable, true)
    assert.ok(!existsSync(quiet) || readdirSync(quiet).length === 0, 'nothing on disk')

    // A preview of the first version: title and picture, no article.
    writeFileSync(join(dir, `${hash(`page ${ARTICLE_URL}`)}.json`), JSON.stringify({ v: 1, at: Date.now(), ok: true, final: ARTICLE_URL, title: 'Viejo', image: false }))
    const previews = new LinkPreviews(dir, { fetch, read: inThread })
    const again = await previews.page(ARTICLE_URL)
    assert.equal(again.facts?.readable, true)
    assert.equal(again.title, 'El faro de Hércules vuelve a encenderse')
    assert.equal(calls.filter((c) => c === ARTICLE_URL).length, 3)
    await previews.page(ARTICLE_URL)
    assert.equal(calls.filter((c) => c === ARTICLE_URL).length, 3, 'once')
  } finally {
    rmSync(quiet, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a page whose article could not be read keeps its preview for an hour, not a week; what is not HTML is not read as one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-articulos-fail-'))
  try {
    let now = Date.now()
    const { fetch, calls } = web({ [ARTICLE_URL]: page('diario.html') })
    let fail = true
    const read = async (html: string, base: string) => {
      if (fail) throw new Error('the article took too long')
      return extractArticle(html, base, NOW)
    }
    const previews = new LinkPreviews(dir, { fetch, now: () => now, read })
    const first = await previews.page(ARTICLE_URL)
    assert.equal(first.ok, true)
    assert.equal(first.facts, undefined)
    assert.equal(first.title, 'El faro de Hércules vuelve a encenderse')
    await previews.page(ARTICLE_URL)
    const pages = () => calls.filter((c) => c === ARTICLE_URL).length
    assert.equal(pages(), 1)
    fail = false
    now += 3_700_000
    assert.equal((await previews.page(ARTICLE_URL)).facts?.readable, true)
    assert.equal(pages(), 2)

    // A JSON answer is no page to read an article in.
    let asked = 0
    const json: Fetcher = async (url, _init, maxBytes) => ({ res: new Response(null, { status: 200, headers: { 'content-type': 'application/json' } }), bytes: Buffer.from('{"p":"<p>hola</p>"}').subarray(0, maxBytes), url })
    const plain = new LinkPreviews(join(dir, 'json'), { fetch: json, read: async (h, b) => (asked++, extractArticle(h, b)) })
    assert.equal((await plain.page('https://api.example/x')).facts, undefined)
    assert.equal(asked, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('variant names, images and offers belong to the product selected by the page URL', () => {
  const family = 'https://shop.example/recorder'
  const make = (size: string, amount: string, availability: string) => ({
    '@type': 'Product', name: 'Portable recorder', size, url: family + '?size=' + encodeURIComponent(size),
    image: '/pictures/' + size.split(' ')[0] + '.jpg',
    offers: { '@type': 'Offer', price: amount, priceCurrency: 'CAD', availability },
  })
  const small = make('32 GB', '31.00', 'InStock')
  const large = make('64 GB', '0', 'OutOfStock')
  const group = { '@type': 'ProductGroup', name: 'Portable recorder', hasVariant: [small, large] }
  const html = '<script type="application/ld+json">' + JSON.stringify(group) + '</script>'
  const { facts } = extractArticle(html, large.url, NOW)
  assert.equal(facts.kind, 'product')
  assert.deepEqual(facts.product, {
    title: 'Portable recorder · 64 GB', image: 'https://shop.example/pictures/64.jpg', price: '0 CAD',
    availability: 'OutOfStock', offerReadAt: new Date(NOW).toISOString(),
  })
  for (const item of [small, large]) {
    const single = '<script type="application/ld+json">' + JSON.stringify(item) + '</script>'
    assert.equal(extractArticle(single, item.url, NOW).facts.product?.title, 'Portable recorder · ' + item.size)
  }
  const unmatched = extractArticle(html, family + '?size=unknown', NOW).facts.product
  assert.deepEqual(unmatched, { title: group.name, offerReadAt: new Date(NOW).toISOString() })
})

test('a marketplace listing and an article that mentions a product do not inherit that offer', () => {
  const sku = { '@type': 'Product', url: '/32', name: '32 GB', offers: { '@type': 'Offer', price: 4, priceCurrency: 'USD' } }
  for (const page of [{ '@type': 'CollectionPage', mainEntity: { '@type': 'ItemList' } }, { '@type': 'Article', headline: 'What we tested' }]) {
    const html = '<script type="application/ld+json">' + JSON.stringify({ '@graph': [page, sku] }) + '</script>'
    assert.equal(extractArticle(html, 'https://shop.example/guide', NOW).facts.product, undefined)
  }
})

test('generic shop metadata never fills the offer of an unidentified variant', () => {
  const family = 'https://shop.example/cup'
  const small = { '@type': 'Product', name: 'Small cup', url: family, offers: { '@type': 'Offer', url: family + '#small', price: 11, priceCurrency: 'CLP' } }
  const large = { '@type': 'Product', name: 'Large cup', url: family, offers: { '@type': 'Offer', url: family + '#large', price: 42, priceCurrency: 'CLP' } }
  const html = '<meta property="og:type" content="product"><meta property="product:price:amount" content="11"><meta property="product:price:currency" content="CLP">' +
    '<script type="application/ld+json">' + JSON.stringify({ '@graph': [small, large] }) + '</script>'
  assert.equal(extractArticle(html, family + '#large', NOW).facts.product?.price, '42 CLP')
  const missing = extractArticle(html, family + '#medium', NOW).facts
  assert.equal(missing.product, undefined)
  assert.equal(missing.productListing, true)
})

test('a publication, an edit and an event in the prose have separate meanings', () => {
  const page = (metadata: string, body = '') => extractArticle('<html><head>' + metadata + '</head><body><article>' +
    '<h1>Harbor report</h1>' + body + '</article></body></html>', 'https://example.org/report', NOW)
  const ld = (data: Record<string, unknown>) => '<script type="application/ld+json">' + JSON.stringify({ '@type': 'Article', ...data }) + '</script>'
  const onlyEdit = page(ld({ dateModified: '2025-06-04' }))
  assert.equal(onlyEdit.facts.modified, '2025-06-04')
  assert.equal(onlyEdit.facts.published, undefined)
  assert.equal(onlyEdit.publicationDate, undefined)
  const marked = page('', '<time datetime="2024-03-01">Concert date</time><time itemprop="datePublished" datetime="2024-04-02"></time><time itemprop="dateModified" datetime="2025-06-04"></time>')
  assert.equal(marked.facts.published, '2024-04-02')
  assert.equal(marked.facts.modified, '2025-06-04')
  assert.equal(page(ld({ datePublished: '2025-06-04', dateModified: '2024-06-01' })).facts.modified, undefined)
  assert.equal(page(ld({ dateModified: '2025-02-30' })).facts.modified, undefined)
  const review = page(ld({ '@type': 'Review', datePublished: '2024-04-02', dateModified: '2025-06-04', author: { name: 'Example editorial team' }, reviewBody: 'Our review of a product priced at USD 179.' }))
  assert.equal(review.facts.kind, 'article')
  assert.equal(review.facts.byline, 'Example editorial team')
  assert.equal(review.facts.modified, '2025-06-04')
})


test('editorial dates belong to the article opened by the reader', () => {
  const url = 'https://press.example/harbor'
  const other = { '@type': 'NewsArticle', url: '/concert', headline: 'Summer concert', datePublished: '2024-08-16' }
  const current = { '@type': 'NewsArticle', url, headline: 'Harbor report' }
  const scan = (graph: object[], body = '') => extractArticle('<head><script type="application/ld+json">' +
    JSON.stringify({ '@graph': graph }) + '</script></head><article><h1>Harbor report</h1>' + body + '</article>', url, NOW)
  const date = '<time itemprop="datePublished" datetime="2024-08-16"></time>'
  for (const embedded of [
    '<div itemscope itemtype="https://schema.org/Comment">' + date + '</div>',
    '<aside>' + date + '</aside>',
    '<article>' + date + '</article>',
  ]) {
    const read = scan([other, current], embedded)
    assert.equal(read.facts.published, undefined)
    assert.equal(read.publicationDate, undefined)
  }
  const ownDate = '2024-09-20'
  assert.equal(scan([other, { ...current, datePublished: ownDate }]).facts.published, ownDate)
  assert.equal(scan([other, current], '<header><time itemprop="datePublished" datetime="' + ownDate + '"></time></header>').facts.published, ownDate)
  assert.equal(scan([other, { ...current, url: url + '?edition=2', headline: 'Another edition', datePublished: ownDate }]).facts.published, undefined)
})
