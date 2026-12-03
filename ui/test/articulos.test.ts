import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { cardSeed, isProduct, linkRole, metaParts, nextInShelf, opensHere, shelve, storyPhoto, whenWords } from '../src/components/chat/articles.ts'
import { linkCards } from '../src/components/chat/visual/read.ts'
import { dayShort } from '../src/fmt.ts'

/*
 * Articles in the chat as cards (chat/Links.tsx, components/chat/articles.ts; docs/visual/diseno-articulos.md §1.1,
 * §1.2 and §5.2): what of a card the app believes, how the code (never the model) lays them out, the line of facts
 * over each title, and the arrows between them.
 */

const at = (url: string, more: Record<string, unknown> = {}) => ({ url, title: 'Título', ...more })
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

test('a card keeps what the Mac read of its page only in its exact shape', () => {
  const now = new Date()
  const [good] = linkCards([
    at('https://diario.example/a', { ref: 3, kind: 'article', byline: 'Ana López', published: '2026-11-14', minutes: 6, readable: true, quote: 'La linterna se apagó en 1981', lang: 'es', dir: 'ltr' }),
  ])
  assert.deepEqual(good, { url: 'https://diario.example/a', site: 'diario.example', title: 'Título', ref: 3, kind: 'article', byline: 'Ana López', published: '2026-11-14', minutes: 6, readable: true, quote: 'La linterna se apagó en 1981', lang: 'es', dir: 'ltr' })
  const tomorrow = new Date(now.getTime() + 86_400_000 * 5)
  for (const bad of [
    { ref: -1 },
    { ref: 64 },
    { ref: 1.5 },
    { ref: '2' },
    { published: 'mañana' },
    { published: '1980-03-01' },
    { published: tomorrow.toISOString() },
    { published: 'basura' },
    { minutes: 0 },
    { minutes: 500 },
    { minutes: 2.5 },
    { kind: 'video' },
    { lang: 'es ES' },
    { lang: 'español' },
    { dir: 'up' },
    { readable: 'yes' },
    { quote: 7 },
  ]) {
    const [card] = linkCards([at('https://diario.example/b', bad)])
    assert.deepEqual(card, { url: 'https://diario.example/b', site: 'diario.example', title: 'Título' }, JSON.stringify(bad))
  }
  // A date and time a little ahead of this Mac's clock is still today's news; a long line is cut, never refused.
  const [soon] = linkCards([at('https://diario.example/c', { published: new Date(now.getTime() + 3_600_000).toISOString(), byline: 'x'.repeat(200), quote: 'y'.repeat(400) })])
  assert.ok(soon!.published)
  assert.equal(soon!.byline!.length, 80)
  assert.equal(soon!.quote!.length, 280)
  // A card saved before the Mac read articles is shown as before.
  assert.deepEqual(linkCards([at('https://diario.example/d')]), [{ url: 'https://diario.example/d', site: 'diario.example', title: 'Título' }])
})

test('what a link is shown as is decided by what the Mac found the page to be, never by its being a link', () => {
  const page = { url: 'https://x.example/a', site: 'x.example', title: 'Título' }
  // Something to read: the reader has its body.
  assert.equal(linkRole({ ...page, kind: 'article', readable: true }), 'article')
  assert.equal(linkRole({ ...page, kind: 'page', readable: true }), 'article', 'a page with a body to read is read as one')
  // An article the reader has no body for is still a story when there is something of it to show…
  assert.equal(linkRole({ ...page, kind: 'article', readable: false, image: 'img_a' }), 'article')
  assert.equal(linkRole({ ...page, kind: 'article', readable: false, description: 'De qué va.' }), 'article')
  // …and a plain link when there is not: it is never dressed up as a story.
  assert.equal(linkRole({ ...page, kind: 'article', readable: false }), 'link')
  // A home page, a tool, a page whose preview could not be read: a link that opens outside.
  assert.equal(linkRole({ ...page, kind: 'page', readable: false, description: 'Horarios y reservas.' }), 'link')
  assert.equal(linkRole({ ...page, kind: undefined }), 'link', 'nothing could be read of it')
  // A card kept before the Mac knew what a page is: a story when it has its picture, as it was drawn then.
  assert.equal(linkRole({ ...page, image: 'img_a' }), 'article')
  // A product: the Mac says so, or (a card read before the Mac knew what a page is) it has a price.
  assert.equal(linkRole({ ...page, kind: 'product', readable: false }), 'product')
  assert.equal(linkRole({ ...page, price: '12 €' }), 'product')
  assert.equal(isProduct({ kind: 'product' }), true)
  assert.equal(isProduct({ kind: 'article', price: '12 €' }), false)
  assert.equal(isProduct({ price: '12 €' }), true)
  assert.equal(isProduct({}), false)
})

test('the code lays the stories out: up to three each show their picture wide; in a longer list only the first does', () => {
  assert.deepEqual([0].map((i) => storyPhoto(i, 1)), ['wide'])
  assert.deepEqual([0, 1, 2].map((i) => storyPhoto(i, 3)), ['wide', 'wide', 'wide'])
  assert.deepEqual([0, 1, 2, 3].map((i) => storyPhoto(i, 4)), ['wide', 'thumb', 'thumb', 'thumb'])
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((i) => storyPhoto(i, 6)), ['wide', 'thumb', 'thumb', 'thumb', 'thumb', 'thumb'])
  // A visual's links, parted into what each is, each with its place as the model wrote it (its key and its order).
  const item = (n: number, more: Record<string, unknown> = {}) => ({ url: `https://x.example/${n}`, site: 'x.example', title: `T${n}`, ...more })
  const shelf = shelve([item(0, { kind: 'page' }), item(1, { kind: 'article', readable: true }), item(2, { kind: 'product' }), item(3), item(4, { kind: 'article', readable: true })])
  assert.deepEqual(shelf.articles.map((p) => p.index), [1, 4])
  assert.deepEqual(shelf.products.map((p) => p.index), [2])
  assert.deepEqual(shelf.links.map((p) => p.index), [0, 3])
  assert.deepEqual(shelve([]), { articles: [], products: [], links: [] })
})

test('the line over a title: the site, when, and the minutes only for what is read here', () => {
  const today = new Date()
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  const old = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 20)
  assert.equal(whenWords(ymd(today)), 'hoy')
  assert.equal(whenWords(ymd(yesterday)), 'ayer')
  assert.equal(whenWords(ymd(old)), dayShort(old))
  // With its hour: how long ago. Minutes, not hours: three hours before one in the morning are «ayer» (fmt.ts ago).
  assert.match(whenWords(new Date(Date.now() - 5 * 60_000).toISOString()) ?? '', /^hace /)
  // In the future (a date ahead of the clock): the date, never «hace».
  const ahead = new Date(Date.now() + 26 * 3_600_000)
  assert.equal(whenWords(ahead.toISOString()), dayShort(ahead))
  assert.equal(whenWords(undefined), undefined)
  assert.equal(whenWords('no es una fecha'), undefined)
  assert.deepEqual(metaParts({ url: 'https://d.example/a', site: 'd.example', title: 'x', published: ymd(today), minutes: 6, readable: true }), ['d.example', 'hoy', '6 min'])
  assert.deepEqual(metaParts({ url: 'https://d.example/a', site: 'd.example', title: 'x', minutes: 6, readable: false }), ['d.example'], 'what opens outside says no minutes')
  assert.deepEqual(metaParts({ url: 'https://d.example/a', site: 'd.example', title: 'x' }), ['d.example'])
})

test('the arrows go from one thing to the next in the order they are read, and leave the list at its ends', () => {
  assert.equal(nextInShelf('ArrowRight', 0, 6), 1)
  assert.equal(nextInShelf('ArrowDown', 0, 6), 1)
  assert.equal(nextInShelf('ArrowLeft', 3, 6), 2)
  assert.equal(nextInShelf('ArrowUp', 3, 6), 2)
  // At the ends the key is the page's: it scrolls as it always does.
  assert.equal(nextInShelf('ArrowDown', 5, 6), undefined)
  assert.equal(nextInShelf('ArrowRight', 5, 6), undefined)
  assert.equal(nextInShelf('ArrowUp', 0, 6), undefined)
  assert.equal(nextInShelf('ArrowLeft', 0, 6), undefined)
  assert.equal(nextInShelf('Home', 3, 5), 0)
  assert.equal(nextInShelf('End', 0, 5), 4)
  assert.equal(nextInShelf('a', 0, 5), undefined)
  assert.equal(nextInShelf('ArrowRight', 0, 0), undefined)
})

test('the same article has the same watercolour wherever it falls; a card opens here only when the reader has a body for it', () => {
  assert.equal(cardSeed('https://diario.example/a'), cardSeed('https://diario.example/a'))
  for (const url of ['https://a.example', 'https://b.example/x', 'https://c.example/y?z=1']) {
    const s = cardSeed(url)
    assert.ok(Number.isInteger(s) && s >= 0 && s < 12, url)
  }
  const card = { url: 'https://d.example/a', site: 'd.example', title: 'x' }
  assert.equal(opensHere({ ...card, ref: 0, readable: true }, 'msg_1'), true)
  assert.equal(opensHere({ ...card, ref: 0, readable: false }, 'msg_1'), false)
  assert.equal(opensHere({ ...card, readable: true }, 'msg_1'), false, 'without its number nobody can name it')
  assert.equal(opensHere({ ...card, ref: 0, readable: true }, undefined), false, 'outside a conversation')
})

test('a card is an article with its title as a button, never a link around it, and nothing of the page is HTML', () => {
  const links = readFileSync(new URL('../src/chat/Links.tsx', import.meta.url), 'utf8')
  assert.match(links, /<article\b/)
  // The title is one button, written once and placed in every form's heading (a story, a thing, a plain link).
  assert.match(links, /const title = \(\s*<button/)
  assert.equal(links.match(/<h3 className="ac-title">\{title\}<\/h3>/g)?.length, 3)
  assert.doesNotMatch(links, /<a\s/, 'the card is not a link')
  assert.doesNotMatch(links, /ui\/Icon/, 'its controls are drawn by hand')
})

test('product prices can wrap between thousands groups while preserving the shop’s precise cents', async () => {
  const { shopPriceParts } = await import('../src/fmt.ts')
  const legacy = '12.999.999,95 USD'
  const chunks = shopPriceParts(legacy, false)
  assert.equal(chunks.join(''), legacy)
  assert.ok(chunks.includes('999,95'))
  const exact = shopPriceParts('99999999999999.90000001 CAD', true)
  assert.equal(exact.join('').replace(/[^0-9]/g, ''), '9999999999999990000001')
  assert.ok(exact.join('').includes('CAD'))
  for (const code of ['BHD', 'KWD']) {
    const three = shopPriceParts('12999.125 ' + code, true)
    assert.ok(three.some(part => /999[.,]125/.test(part)))
  }
  assert.equal(shopPriceParts('0 EUR', true).join('').replace(/[^0-9]/g, ''), '0')
})

test('a recent update and its original publication keep distinct labels across midnight', () => {
  const card = { url: 'https://example.org/a', site: 'example.org', title: 'Report', published: '2026-06-02', modified: '2026-06-03', datesVerified: true as const }
  const before = new Date(2026, 5, 3, 23, 59)
  const after = new Date(2026, 5, 4, 0, 1)
  assert.deepEqual(metaParts(card, before), ['example.org', 'Publicado ayer', 'Actualizado hoy'])
  assert.deepEqual(metaParts(card, after), ['example.org', 'Publicado el 2 jun', 'Actualizado ayer'])
  assert.deepEqual(metaParts({ ...card, published: undefined }, after), ['example.org', 'Actualizado ayer'])
  assert.deepEqual(metaParts({ ...card, modified: undefined, datesVerified: undefined }, before), ['example.org', 'ayer'])
})
