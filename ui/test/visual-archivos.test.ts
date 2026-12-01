import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { words } from '../src/components/chat/steps.ts'
import { chartTable } from '../src/components/chat/visual/data.ts'
import { fileCards } from '../src/components/chat/visual/read.ts'
import { keptName } from '../src/components/chat/attach.ts'
import esChat from '../src/i18n/es/chat.ts'
import enChat from '../src/i18n/en/chat.ts'

/*
 * The files Faro hands her in the chat (a visual's `files`, chat/Media.tsx FileCards): what of a card may reach the
 * screen, and that a document's bytes only ever leave by her hand.
 */

test('a file card is a name, a plain type, a size and the id the Mac keeps it under: a document, or a picture of the conversation', () => {
  const cards = fileCards([
    { name: 'Recibo de Apple Music.pdf', mime: 'application/pdf', size: 48_211, file: 'fil_abc123' },
    { name: 'grafica.png', mime: 'image/png', size: 9_000, image: 'img_def456' },
    // A type that could run as a page is saved as plain bytes; a size nobody can read is none.
    { name: 'pagina.html', mime: 'text/html', size: -3, file: 'fil_html01' },
    { name: 'dibujo.svg', mime: 'image/svg+xml', size: 'mucho', file: 'fil_svg001' },
    { name: 'hoja.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: 1200, file: 'fil_xlsx01' },
    // Without an id of the Mac's own, or without a name, there is nothing to open.
    { name: 'suelto.pdf', mime: 'application/pdf', size: 10 },
    { name: 'ruta.pdf', mime: 'application/pdf', size: 10, file: '../../faro.db' },
    { name: 'web.pdf', mime: 'application/pdf', size: 10, file: 'https://example.org/a.pdf' },
    { name: 'foto.png', mime: 'image/png', size: 10, image: 'https://example.org/a.png' },
    { name: '  ', mime: 'application/pdf', size: 10, file: 'fil_abc123' },
    { mime: 'application/pdf', size: 10, file: 'fil_abc123' },
    null,
    'fil_abc123',
  ])
  assert.deepEqual(cards, [
    { name: 'Recibo de Apple Music.pdf', mime: 'application/pdf', size: 48_211, file: 'fil_abc123' },
    { name: 'grafica.png', mime: 'image/png', size: 9_000, image: 'img_def456' },
    { name: 'pagina.html', mime: 'application/octet-stream', size: 0, file: 'fil_html01' },
    { name: 'dibujo.svg', mime: 'application/octet-stream', size: 0, file: 'fil_svg001' },
    { name: 'hoja.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: 1200, file: 'fil_xlsx01' },
  ])
  assert.deepEqual(fileCards('x'), [])
  assert.deepEqual(fileCards(undefined), [])
})

test('the line of a turn that only hands files says so, and the files have their table of names', () => {
  const args = (charts: unknown[]) => JSON.stringify({ charts })
  assert.equal(words('show_chart', args([{ type: 'files', items: [] }]))[0], 'files')
  assert.equal(words('show_chart', args([{ type: 'Archivos', items: [] }]))[0], 'files')
  // Files beside a chart, or a picture of the page and the files with it: a board of different pieces, said as a
  // board (never as a chart that was not made, nor as only one of its pieces).
  assert.equal(words('show_chart', args([{ type: 'files' }, { type: 'bar' }]))[0], 'mixed')
  assert.equal(words('show_chart', args([{ type: 'gallery', images: ['screen'] }, { type: 'files', items: [] }]))[0], 'mixed')
  const table = chartTable({ type: 'files', items: [{ name: 'a.pdf', mime: 'application/pdf', size: 1, file: 'fil_a' }, { name: 'b.png', mime: 'image/png', size: 2, image: 'img_b' }] }, 'es')
  assert.deepEqual(table?.rows, [['1', 'a.pdf'], ['2', 'b.png']])
})

test('a document’s bytes are fetched with her token and leave by her hand: never an address, a frame or a page of this app', () => {
  const media = readFileSync(new URL('../src/chat/Media.tsx', import.meta.url), 'utf8')
  // Fetched from the Mac's own route for what Faro showed, as bytes (with how much has come), and given to the share
  // sheet or saved.
  assert.match(media, /const keptPath = \(item: FileCard\) => \(item\.file \? `\/api\/files\/\$\{item\.file\}` : item\.image \? `\/api\/media\/\$\{item\.image\}` : undefined\)/)
  assert.match(media, /\.download\(path, \(p\) => setPart\(Math\.floor\(p \* 100\)\)\)\s*\.then\(\(bytes\) => \{\s*const blob = new Blob\(\[bytes\], \{ type: item\.mime \}\)\s*kept\.current = blob\s*return sendOut\(blob, name\)/)
  assert.doesNotMatch(media, /<iframe|<embed|<object|window\.open|location\.(href|assign)|dangerouslySetInnerHTML/)
  // The one address made for a save is a download's, and is let go.
  assert.match(media, /a\.download = name/)
  assert.match(media, /URL\.revokeObjectURL\(url\)/)
})

test('a photo leaves under its own name, with the extension of what it is: a HEIC the Mac made a JPEG is kept as one', () => {
  assert.equal(keptName('Atardecer.heic', 'image/jpeg'), 'Atardecer.jpg')
  assert.equal(keptName('escaneo.TIFF', 'image/jpeg'), 'escaneo.jpg')
  assert.equal(keptName('Playa.jpg', 'image/jpeg'), 'Playa.jpg')
  assert.equal(keptName('Playa.JPEG', 'image/jpeg'), 'Playa.JPEG')
  assert.equal(keptName('grafica.png', 'image/png'), 'grafica.png')
  assert.equal(keptName('Panorámica de la bahía', 'image/webp'), 'Panorámica de la bahía.webp')
  // Anything that is not a picture keeps its name as it is.
  assert.equal(keptName('Recibo de Apple Music.pdf', 'application/pdf'), 'Recibo de Apple Music.pdf')
  assert.equal(keptName('nota.m4a', 'audio/mp4'), 'nota.m4a')
  assert.equal(keptName('raro.bin', 'application/octet-stream'), 'raro.bin')
})

test('a photo handed over is the photo itself: the chat’s own picture and viewer, its name and size, and «Guardar»; several read as the gallery', () => {
  const media = readFileSync(new URL('../src/chat/Media.tsx', import.meta.url), 'utf8')
  const body = (from: string, to: string) => media.slice(media.indexOf(from), media.indexOf(to))
  // Photos first, as photos; videos, sounds and documents keep their rows, in their order.
  const cards = body('export function FileCards(', '\u0000')
  assert.match(cards, /const photos = items\.filter\(\(item\) => item\.image\)\s*const rest = items\.filter\(\(item\) => !item\.image\)/)
  assert.match(cards, /\{photos\.length > 0 && <Photos items=\{photos\}[^>]*\/>\}\s*\{rest\.length > 0 && \(\s*<ul className="files" aria-label=\{label\}>\s*\{rest\.map\(/)
  // Laid out as the gallery visual is (`.rail`, its count and what is left over), one viewer for all of them.
  const photos = body('function Photos(', 'export function FileCards(')
  assert.match(photos, /<ul className="photos rail" data-n=\{Math\.min\(items\.length, 5\)\} data-rest=\{items\.length % 3\}/)
  assert.match(photos, /\(item\): PictureRef => \(\{ id: item\.image!, mime: item\.mime, caption: item\.name, name: item\.name \}\)/)
  assert.match(photos, /<PictureViewer images=\{pictures\} start=\{open\} onClose=/)
  assert.match(photos, /whole=\{items\.length === 1\}/)
  // Each one: the chat's Picture (a tap opens the viewer), its name, its size, and keeping it as any file of hers.
  const card = body('function PhotoCard(', 'function Photos(')
  assert.match(card, /<Picture image=\{picture\} onOpen=\{onOpen\} \/>/)
  assert.match(card, /const about = keepingWords\(state, part, t\('chat\.archivoNoDisponible'\)\) \?\? \(item\.size > 0 \? sizeWords\(item\.size\) : ''\)/)
  assert.match(card, /<figcaption className="file-foot">\s*<span className="file-words">\s*<span className="file-name" title=\{item\.name\}>[\s\S]*?\{about && <span className="file-about">\{about\}<\/span>\}/)
  assert.match(card, /const \{ state, part, keep \} = useKeep\(item, media\.url\)/)
  assert.match(card, /<button type="button" className=\{`file-act\$\{state === 'busy' \? ' busy' : ''\}`\} onClick=\{keep\}>\s*\{t\(shares \? 'chat\.compartirImagen' : 'chat\.guardarImagen'\)\}/)
  // A document's row is a document's: no picture, nothing «Ver».
  const row = body('function FileRow(', 'function PhotoCard(')
  assert.doesNotMatch(row, /item\.image|verArchivo|'image'/)
  for (const c of [esChat, enChat] as Record<string, unknown>[]) assert.equal(c.verArchivo, undefined)
  // On a wide screen the photos take the gallery's grid: rows of three, what is left over in a row of two.
  const css = readFileSync(new URL('../src/styles/visual.css', import.meta.url), 'utf8')
  assert.match(css, /\.gallery:not\(\[data-n='1'\]\),\s*\.photos:not\(\[data-n='1'\]\) \{\s*grid-template-columns: repeat\(6, minmax\(0, 1fr\)\);/)
  assert.match(css, /\.photos\[data-n='1'\] \.photo \.pic \{\s*aspect-ratio: var\(--shape, 4 \/ 3\);/)
})

test('keeping a picture hands on the bytes already here, inside the tap: never by fetching its own address back', () => {
  const media = readFileSync(new URL('../src/chat/Media.tsx', import.meta.url), 'utf8')
  // The page's rules refuse a fetch of a blob: address (index.html connect-src): the viewer's «Guardar» did nothing.
  assert.doesNotMatch(media, /fetch\(/)
  assert.match(media, /held = api\(\)\.mediaBlob\(url\)/)
  assert.match(media, /const ready = state === 'ready' \? kept\.current : held \? api\(\)\.mediaBlob\(held\) : undefined/)
  assert.match(media, /onClick=\{\(\) => url && sendPicture\(url, shown\?\.name\)\}/)
  assert.doesNotMatch(readFileSync(new URL('../index.html', import.meta.url), 'utf8'), /connect-src[^;]*blob:/, 'the page’s rules stay as they were')
})
