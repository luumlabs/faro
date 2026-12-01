import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { pageAt, pageForKey } from '../src/components/chat/carousel.ts'
import { describeStep, words } from '../src/components/chat/steps.ts'
import { readStretch } from '../src/components/chat/thread.ts'
import { workSummary } from '../src/components/chat/work.ts'
import { chartTable } from '../src/components/chat/visual/data.ts'
import { boldParts, galleryImages, isImageId, linkCards, trackItems, visualImages } from '../src/components/chat/visual/read.ts'
import { atRest, bound, pinched, REST, zoomAt, ZOOM_MAX } from '../src/components/chat/zoom.ts'
import type { Message } from '../src/api/store.ts'

/*
 * Links as cards, galleries and a deck's slides (chat/Links.tsx, chat/Media.tsx, chat/Deck.tsx): what of a visual
 * may reach the screen, and the small arithmetic of sliding and magnifying.
 */

test('a card is words, an http(s) address to open and, at most, one of the conversation’s own pictures', () => {
  const cards = linkCards([
    { url: 'https://es.example.org/wiki/Faro', site: 'es.example.org', title: 'Faro', description: 'Torre con luz', note: 'Para empezar', price: '12 €', image: 'img_abc123' },
    { url: 'https://example.org/b', title: '', image: 'https://tracker.example/pixel.png' },
    { url: 'javascript:alert(1)', title: 'no' },
    { url: 'file:///etc/passwd', title: 'no' },
    { url: 'no es una dirección', title: 'no' },
    { title: 'sin dirección' },
    null,
    'https://example.org/c',
  ])
  assert.deepEqual(cards, [
    { url: 'https://es.example.org/wiki/Faro', site: 'es.example.org', title: 'Faro', description: 'Torre con luz', note: 'Para empezar', price: '12 €', image: 'img_abc123' },
    // A picture by its address is never shown (the phone asks no third party for anything); without a title, the site.
    { url: 'https://example.org/b', site: 'example.org', title: 'example.org' },
  ])
  assert.deepEqual(linkCards('x'), [])
  assert.deepEqual(galleryImages([{ image: 'img_a1', caption: 'Una', site: 'fotos.example' }, { image: 'https://fotos.example/a.png' }, { image: '../img_a1' }, 7]), [{ image: 'img_a1', caption: 'Una', site: 'fotos.example' }])
  for (const not of ['img_', 'IMG_abc', 'img_abc/../x', 'https://x.example/img_abc', '', 3, undefined]) assert.equal(isImageId(not), false, String(not))
})

test('no picture of the conversation is ever an address: every <img> shows what the media cache or her own attachment gave', () => {
  for (const file of ['Links.tsx', 'Media.tsx', 'Visual.tsx', 'Slides.tsx', 'Deck.tsx', 'plot/Large.tsx', 'Outline.tsx']) {
    const source = readFileSync(new URL(`../src/chat/${file}`, import.meta.url), 'utf8')
    for (const tag of source.match(/<img\b[^>]*\/>/g) ?? []) assert.match(tag, /src=\{(url|picture\.url)\}/, `${file}: ${tag}`)
    assert.doesNotMatch(source, /dangerouslySetInnerHTML|background(Image)?:\s*[`'"]?url\(/, file)
  }
  // …and those two names are the media cache's object URL (or the data of what she has just attached), nothing else.
  assert.match(readFileSync(new URL('../src/chat/Links.tsx', import.meta.url), 'utf8'), /const picture = useMedia\(item\.image\)/)
  assert.match(readFileSync(new URL('../src/chat/Media.tsx', import.meta.url), 'utf8'), /return \{ url: media\.url \?\? image\.preview, failed: media\.failed \}/)
})

test('a picture a gallery or a slide shows in its place is not shown again, loose, under the same turn', () => {
  const message = (m: Partial<Message>): Message => ({ id: 'm', seq: 1, conversationId: 'c', role: 'tool', content: '', source: 'tool', hidden: false, createdAt: '', ...m }) as Message
  const made = message({ id: 't1', seq: 1, toolName: 'image_generate', images: [{ id: 'img_a', mime: 'image/png' }, { id: 'img_b', mime: 'image/png' }, { id: 'img_c', mime: 'image/png' }] })
  const gallery = { v: 1, kind: 'board', locale: 'es', charts: [{ type: 'gallery', images: [{ image: 'img_a', caption: 'Una' }, { image: 'img_b' }] }] }
  assert.deepEqual(visualImages(gallery), ['img_a', 'img_b'])
  assert.deepEqual(readStretch({ messages: [made] }, 'c').pictures.map((p) => p.id), ['img_a', 'img_b', 'img_c'])
  assert.deepEqual(readStretch({ messages: [made, message({ id: 't2', seq: 2, toolName: 'show_chart', visual: gallery })] }, 'c').pictures.map((p) => p.id), ['img_c'])
  const deck = { v: 1, kind: 'deck', locale: 'es', deck: { title: 'x', slides: [{ layout: 'title', title: 'x', image: 'img_c' }, { layout: 'image', image: '' }, { layout: 'chart', chart: { type: 'gallery', images: [{ image: 'img_b' }] } }, { layout: 'bullets', title: 'y', bullets: [], image: 'https://x.example/a.png' }] } }
  assert.deepEqual(visualImages(deck), ['img_c', 'img_b'])
  assert.deepEqual(visualImages({ v: 1, kind: 'board', charts: [{ type: 'links', items: [{ url: 'https://example.org', image: 'img_z' }] }] }), [])
  assert.deepEqual(visualImages(undefined), [])
})

test('the work line says what was made: links, pictures or a chart', () => {
  const args = (charts: unknown[]) => JSON.stringify({ charts })
  assert.equal(words('show_chart', args([{ type: 'links', items: [] }]))[0], 'links')
  // A gallery is pictures shown, counted as show_image counts them (ui/test/trabajo-visuales.test.ts).
  assert.equal(words('show_chart', args([{ type: 'Galería', images: [] }]))[0], 'showimage')
  assert.equal(words('show_chart', args([{ type: 'bar' }]))[0], 'chart')
  // Links beside a chart: a board of different pieces, said as a board.
  assert.equal(words('show_chart', args([{ type: 'links' }, { type: 'bar' }]))[0], 'mixed')
  // Arguments still arriving, or none: a chart, like any other.
  assert.equal(words('show_chart', '{"charts":[{"type":"li')[0], 'chart')
  assert.equal(words('show_chart')[0], 'chart')
  assert.equal(words('show_slides', args([{ type: 'links' }]))[0], 'slides')
  const step = (charts: unknown[]) => describeStep({ id: 's', name: 'show_chart', args: { title: 'Para leer', charts }, pending: false }, new Map(), true)
  assert.equal(step([{ type: 'links', items: [] }]).title, 'Preparé unos enlaces')
  assert.equal(step([{ type: 'gallery', images: [{ image: 'img_a' }, { image: 'img_b' }, { image: 'img_c' }] }]).title, 'Te mostré 3 imágenes')
  assert.equal(step([{ type: 'bar' }]).title, 'Preparé una gráfica')
  const turn = [
    { id: 'a', seq: 1, conversationId: 'c', role: 'assistant', content: '', source: 'agent', hidden: false, createdAt: '', toolCalls: [{ id: 'k1', name: 'show_chart', arguments: args([{ type: 'links', items: [] }]) }] },
    { id: 'r', seq: 2, conversationId: 'c', role: 'tool', content: 'Mostré a tu persona 3 artículos como historias con tu nota (2 con foto).', toolCallId: 'k1', toolName: 'show_chart', source: 'tool', hidden: false, createdAt: '' },
  ] as Message[]
  assert.equal(workSummary(turn).text, 'Preparé unos enlaces')
})

test('links and galleries have their words as a table too, for whoever reads the numbers', () => {
  const links = chartTable({ type: 'links', items: [{ url: 'https://example.org/a', site: 'example.org', title: 'Uno', note: 'Por esto' }] }, 'es-ES')
  assert.deepEqual(links.rows, [['Uno', 'Por esto', 'https://example.org/a']])
  assert.deepEqual(chartTable({ type: 'gallery', images: [{ image: 'img_a', caption: 'La costa' }] }, 'es-ES').rows, [['1', 'La costa']])
})

test('a slide’s line keeps its **bold** as bold and everything else as plain text', () => {
  assert.deepEqual(boldParts('Vuelo de **1 h 20** desde **Madrid**.'), [
    { text: 'Vuelo de ', bold: false },
    { text: '1 h 20', bold: true },
    { text: ' desde ', bold: false },
    { text: 'Madrid', bold: true },
    { text: '.', bold: false },
  ])
  assert.deepEqual(boldParts('sin marcas'), [{ text: 'sin marcas', bold: false }])
  // A mark left open, or with nothing in it, is text: nothing is swallowed.
  assert.deepEqual(boldParts('2 ** 3 = 8'), [{ text: '2 ** 3 = 8', bold: false }])
  assert.deepEqual(boldParts('**** y **<b>x</b>**'), [{ text: '**** y ', bold: false }, { text: '<b>x</b>', bold: true }])
  assert.deepEqual(boldParts(''), [])
})

test('a plan and a timeline are the same track of stops', () => {
  // «Today» is told, so the dates read the same whenever the test runs.
  const now = new Date(2026, 10, 23)
  assert.deepEqual(
    trackItems({ type: 'steps', style: 'numbered', items: [{ title: 'Pedir presupuestos', status: 'done' }, { title: 'Contratar', detail: 'Falta la fecha', status: 'doing' }, { title: 'Mudanza', date: '2026-11-29' }, { title: ' ' }] }, 'es-ES', now),
    [
      { mark: '1', title: 'Pedir presupuestos', state: 'done' },
      { mark: '2', title: 'Contratar', detail: 'Falta la fecha', state: 'doing' },
      { mark: '3', title: 'Mudanza', when: '29 nov', dated: true },
    ],
  )
  assert.deepEqual(trackItems({ type: 'steps', style: 'checklist', items: [{ title: 'Pan', status: 'todo' }] }, 'es-ES', now), [{ mark: '', title: 'Pan', state: 'todo' }])
  assert.deepEqual(trackItems({ type: 'timeline', events: [{ date: 'Semana 1', title: 'Llegada', done: true }, { date: '2026-12-06', title: 'Belém' }] }, 'es-ES', now), [
    { mark: '', title: 'Llegada', when: 'Semana 1', state: 'done' },
    { mark: '', title: 'Belém', when: '6 dic', dated: true },
  ])
  assert.deepEqual(trackItems({ type: 'steps', style: 'numbered', items: 'no' as never }, 'es-ES', now), [])
})

test('a strip of pages: where it is, and where a key takes it', () => {
  assert.equal(pageAt(0, 353, 9), 0)
  assert.equal(pageAt(170, 353, 9), 0)
  assert.equal(pageAt(180, 353, 9), 1)
  assert.equal(pageAt(353 * 8 + 40, 353, 9), 8)
  // Past either end (the bounce of a phone) is still the first or the last page; a strip not yet measured is the first.
  assert.equal(pageAt(-60, 353, 9), 0)
  assert.equal(pageAt(99_999, 353, 9), 8)
  assert.equal(pageAt(500, 0, 9), 0)
  assert.equal(pageAt(500, 353, 0), 0)
  assert.equal(pageForKey('ArrowRight', 3, 9), 4)
  assert.equal(pageForKey('ArrowRight', 8, 9), 8)
  assert.equal(pageForKey('ArrowLeft', 0, 9), 0)
  assert.equal(pageForKey('PageDown', 0, 9), 1)
  assert.equal(pageForKey('Home', 5, 9), 0)
  assert.equal(pageForKey('End', 5, 9), 8)
  assert.equal(pageForKey('End', 0, 0), 0)
  for (const other of ['a', 'Enter', ' ', 'ArrowUp', 'Escape']) assert.equal(pageForKey(other, 3, 9), undefined)
})

test('a picture seen large: it grows around her fingers and never leaves its box', () => {
  // A wide picture in a phone's tall box: as wide as the box, a band across its middle.
  const box = { w: 390, h: 700 }
  const picture = { w: 390, h: 260 }

  // Magnified at a point, that point stays where it is on the screen.
  const at = zoomAt(REST, 2.5, 100, -40)
  assert.equal(at.scale, 2.5)
  const under = (v: typeof at, px: number, py: number) => [(px - v.x) / v.scale, (py - v.y) / v.scale]
  assert.deepEqual(under(at, 100, -40), under(REST, 100, -40))
  assert.equal(zoomAt(REST, 99, 0, 0).scale, ZOOM_MAX)
  assert.deepEqual(zoomAt(at, 1, 100, -40).scale, 1)

  // Two fingers that open to twice their distance double it; moving both drags it along.
  const start = { view: REST, distance: 100, cx: 0, cy: 0 }
  assert.deepEqual(pinched(start, 200, 0, 0), { scale: 2, x: 0, y: 0 })
  assert.deepEqual(pinched(start, 200, 30, -10), { scale: 2, x: 30, y: -10 })
  assert.equal(pinched(start, 10, 0, 0).scale, 1)
  assert.equal(pinched({ ...start, distance: 0 }, 50, 0, 0).scale, 1)

  // At rest it sits in the middle whatever was asked; magnified, it moves only up to its own edges.
  assert.deepEqual(bound({ scale: 1, x: 80, y: -300 }, box, picture), REST)
  const dragged = bound({ scale: 3, x: 5000, y: -5000 }, box, picture)
  assert.deepEqual(dragged, { scale: 3, x: (390 * 3 - 390) / 2, y: -(260 * 3 - 700) / 2 })
  // Narrower than its box even when magnified: it does not move that way at all.
  assert.equal(bound({ scale: 2, x: 0, y: 90 }, box, picture).y, 0)
  assert.equal(bound({ scale: 9, x: 0, y: 0 }, box, picture).scale, ZOOM_MAX)
  assert.equal(atRest({ scale: 1.03, x: 2, y: 0 }), true)
  assert.equal(atRest({ scale: 1.2, x: 0, y: 0 }), false)
})
