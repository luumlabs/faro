import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dragCloses, findQuote, litRuns, pinchScale, plainOf, readerForm, readerView, remainingMinutes, SCALES, snapScale, stepScale, textFragment } from '../src/components/chat/reader.ts'

/*
 * Faro's reader (chat/Reader.tsx, components/chat/reader.ts; docs/visual/diseno-articulos.md §1.5 and §5.2): what of
 * the Mac's answer is drawn, where the sentence Faro quoted is lit, the letter's sizes, the passage the web opens on,
 * and where the reader stands on each screen.
 */

const view = (more: Record<string, unknown> = {}) => ({
  v: 1,
  readable: true,
  url: 'https://diario.example/cultura/faro',
  site: 'diario.example',
  title: 'El faro vuelve a encenderse',
  blocks: [
    { t: 'p', runs: [{ s: 'La linterna se apagó en ' }, { s: '1981', b: true }, { s: ' y nadie volvió a encenderla.' }] },
    { t: 'h', level: 2, runs: [{ s: 'La torre' }] },
    { t: 'p', runs: [{ s: 'Un enlace', href: 'https://otro.example/x' }, { s: ' y otro', href: 'javascript:alert(1)' }] },
  ],
  toc: [{ block: 1, text: 'La torre' }],
  ...more,
})

test('the reader draws only what it recognises, in its shape, and never an address of a picture', () => {
  const read = readerView(view({
    byline: 'Ana López',
    published: '2026-11-14',
    minutes: 6,
    lang: 'es',
    dir: 'ltr',
    lead: 'img_abc1',
    note: 'Te lo enseño por la fecha.',
    lit: { block: 1, from: 0, to: 27 },
    blocks: [
      { t: 'video', src: 'https://x.example/v.mp4' },
      { t: 'p', runs: [{ s: 'La linterna se apagó en ' }, { s: '1981', b: true }] },
      { t: 'figure', image: 'https://tracker.example/p.png' },
      { t: 'figure', image: 'img_fig1', caption: 'La torre de noche' },
      { t: 'h', level: 4, runs: [{ s: 'Sub' }] },
      { t: 'li', ordered: true, depth: 3, runs: [{ s: 'uno' }] },
      { t: 'p', runs: [{ s: 'Un enlace', href: 'https://otro.example/x' }, { s: ' y otro', href: 'javascript:alert(1)' }, { s: '' }, 7] },
      { t: 'pre', s: 'x'.repeat(9000) },
      { t: 'hr' },
    ],
    toc: [{ block: 4, text: 'Sub' }, { block: 0, text: 'apunta a lo que no se dibuja' }, { block: 99, text: 'no existe' }],
  }))
  assert.ok(read && read.readable)
  if (!read || !read.readable) return
  assert.deepEqual(read.blocks.map((b) => b.t), ['p', 'figure', 'h', 'li', 'p', 'pre', 'hr'])
  assert.deepEqual(read.blocks[1], { t: 'figure', image: 'img_fig1', caption: 'La torre de noche' })
  assert.deepEqual(read.blocks[2], { t: 'h', level: 3, runs: [{ s: 'Sub' }] })
  assert.deepEqual(read.blocks[3], { t: 'li', ordered: true, depth: 1, runs: [{ s: 'uno' }] })
  assert.deepEqual(read.blocks[4], { t: 'p', runs: [{ s: 'Un enlace', href: 'https://otro.example/x' }, { s: ' y otro' }] })
  assert.equal((read.blocks[5] as { s: string }).s.length, 8000)
  // The quote and the headings follow their blocks to where they are drawn; one that points at nothing is left out.
  assert.deepEqual(read.lit, { block: 0, from: 0, to: 27 })
  assert.deepEqual(read.toc, [{ block: 2, text: 'Sub' }])
  assert.equal(read.lead, 'img_abc1')
  assert.equal(read.minutes, 6)
  // A quote whose offsets do not fit its block is not lit.
  const wrong = readerView(view({ lit: { block: 0, from: 10, to: 900 } }))
  assert.ok(wrong && wrong.readable && wrong.lit === undefined)
  // What is not a reader's answer is nothing; what cannot be read here says so with its address.
  assert.equal(readerView({ v: 2 }), undefined)
  assert.equal(readerView(view({ url: 'javascript:alert(1)' })), undefined)
  assert.deepEqual(readerView({ v: 1, readable: false, url: 'https://tienda.example/x' }), { v: 1, readable: false, url: 'https://tienda.example/x' })
  const leadless = readerView(view({ lead: 'https://x.example/a.png' }))
  assert.ok(leadless?.readable && !('lead' in leadless), 'a picture is one of the conversation’s or none')
})

test('the quoted sentence is lit across the runs it spans, bold or not, cut at its exact edges', () => {
  const runs = [{ s: 'La linterna se apagó en ' }, { s: '1981', b: true as const }, { s: ' y nadie volvió.' }]
  assert.equal(plainOf({ t: 'p', runs }), 'La linterna se apagó en 1981 y nadie volvió.')
  const pieces = litRuns(runs, 12, 30)
  assert.deepEqual(pieces, [
    { s: 'La linterna ', lit: false },
    { s: 'se apagó en ', lit: true },
    { s: '1981', b: true, lit: true },
    { s: ' y', lit: true },
    { s: ' nadie volvió.', lit: false },
  ])
  assert.equal(pieces.filter((p) => p.lit).map((p) => p.s).join(''), plainOf({ t: 'p', runs }).slice(12, 30))
  assert.deepEqual(litRuns(runs, 0, 0).map((p) => p.lit), [false, false, false])
})

test('a passage she selected is found again in the body, whatever its spaces and capitals', () => {
  const blocks = readerView(view())!
  if (!blocks.readable) return
  assert.deepEqual(findQuote(blocks.blocks, 'apagó en   1981 Y NADIE'), { block: 0, from: 15, to: 36 })
  assert.deepEqual(findQuote(blocks.blocks, '«…la torre…»'), { block: 1, from: 0, to: 8 })
  assert.equal(findQuote(blocks.blocks, 'no está en el artículo'), undefined)
  assert.equal(findQuote(blocks.blocks, '   '), undefined)
})

test('the letter: five steps, a pinch between 1 and 2 that settles on the nearest', () => {
  assert.deepEqual([...SCALES], [1, 1.15, 1.3, 1.6, 2])
  assert.equal(pinchScale(1.3, 3), 2)
  assert.equal(pinchScale(1.3, 0.2), 1)
  assert.equal(pinchScale(1.15, 1.2), 1.38)
  assert.equal(snapScale(1.38), 1.3)
  assert.equal(snapScale(1.5), 1.6)
  assert.equal(snapScale(7), 2)
  assert.equal(stepScale(1.3, 1), 1.6)
  assert.equal(stepScale(2, 1), 2)
  assert.equal(stepScale(1, -1), 1)
  assert.equal(stepScale(1.38, -1), 1.15, 'from between two steps, the one below the nearest')
})

test('«abrir en la web» opens on the passage: its first and last words, encoded', () => {
  assert.equal(textFragment('https://d.example/a#arriba', 'La linterna se apagó en 1981, y nadie volvió a encenderla'), 'https://d.example/a#:~:text=La%20linterna%20se,volvi%C3%B3%20a%20encenderla')
  assert.equal(textFragment('https://d.example/a', 'Tres palabras-justas, sí'), 'https://d.example/a#:~:text=Tres%20palabras%2Djustas%2C%20s%C3%AD')
  assert.equal(textFragment('https://d.example/a', '«…cuatro palabras de cita…»'), 'https://d.example/a#:~:text=cuatro%20palabras,de%20cita')
  assert.equal(textFragment('https://d.example/a', '   '), 'https://d.example/a')
})

test('what is left to read, and where the reader stands on each screen', () => {
  assert.equal(remainingMinutes(0, 6), 6)
  assert.equal(remainingMinutes(0.5, 6), 3)
  assert.equal(remainingMinutes(0.95, 6), 1)
  assert.equal(remainingMinutes(1, 6), 0)
  assert.equal(remainingMinutes(-3, 6), 6)
  // A panel beside the chat from 1180 px; a centred sheet between; a sheet from below on the phone; over a layer, always a sheet.
  assert.equal(readerForm(1240, false), 'panel')
  assert.equal(readerForm(1180, false), 'panel')
  assert.equal(readerForm(1179, false), 'mid')
  assert.equal(readerForm(768, false), 'mid')
  assert.equal(readerForm(720, false), 'sheet')
  assert.equal(readerForm(375, false), 'sheet')
  assert.equal(readerForm(1240, true), 'mid')
  assert.equal(readerForm(375, true), 'sheet')
  // The sheet goes when dragged far enough down, or flicked.
  assert.equal(dragCloses(130, 1000), true)
  assert.equal(dragCloses(60, 80), true)
  assert.equal(dragCloses(60, 400), false)
  assert.equal(dragCloses(-200, 100), false)
})

test('the reader draws a page’s words as text, its links only to http(s), its pictures only through the media cache', () => {
  // Its code, without the comments that name the elements it draws.
  const reader = readFileSync(new URL('../src/chat/Reader.tsx', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert.doesNotMatch(reader, /dangerouslySetInnerHTML|background(Image)?:\s*[`'"]?url\(/)
  for (const tag of reader.match(/<img\b[^>]*\/>/g) ?? []) assert.match(tag, /src=\{(url|picture\.url)\}/, tag)
  for (const tag of reader.match(/<a\b[^>]*>/g) ?? []) assert.match(tag, /href=\{safe/, tag)
  assert.doesNotMatch(reader, /ui\/Icon/, 'its controls are drawn by hand')
})


test('a moved page keeps the original citation and does not display the destination article under it', () => {
  const original = { v: 1, readable: false, url: 'https://daily.example/harbor', movedToSite: 'archive.example' }
  assert.deepEqual(readerView({ ...original, published: '2020-01-01', blocks: view().blocks }), original)
})
