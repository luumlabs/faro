import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ACCEPT, ATTACHED_MAX_BYTES, FILE_LIMIT, FILE_MAX_BYTES, IMAGE_LIMIT, IMAGE_MAX_BYTES, docKind, docRefs, imageMime, pickAttachments, shortName, sizeParts } from '../src/components/chat/attach.ts'
import { localFor, mergeLoaded, sameWords, type Mergeable } from '../src/api/messages-merge.ts'
import { outsideKey, outsideSource } from '../src/components/approval-model.ts'
import { TOOL_KIND } from '../src/components/chat/steps.ts'
import es from '../src/i18n/es/index.ts'
import en from '../src/i18n/en/index.ts'

/*
 * What may be attached to a message (src/components/chat/attach.ts): pictures and documents, picked together from
 * the «+», a paste or a drop; the server's own limits, said before sending; and what a document's chip shows, in
 * the composer, in her bubble and when the conversation is loaded again.
 */

const file = (name: string, type: string, size = 1000) => ({ name, type, size })
const names = (list: { file: { name: string } }[]) => list.map((x) => x.file.name)

test('pictures: only what the server takes — png, jpeg, webp, gif, heic', () => {
  assert.equal(imageMime(file('a.png', 'image/png')), 'image/png')
  assert.equal(imageMime(file('a.jpg', 'image/jpg')), 'image/jpeg')
  assert.equal(imageMime(file('a.JPEG', 'IMAGE/JPEG')), 'image/jpeg')
  assert.equal(imageMime(file('IMG_0001.HEIC', '')), 'image/heic', 'a phone photo often has no type, only its name')
  assert.equal(imageMime(file('foto.heif', 'image/heif')), 'image/heic')
  assert.equal(imageMime(file('IMG_2.HEIF', '')), 'image/heic')
  for (const bad of [file('a.svg', 'image/svg+xml'), file('a.pdf', 'application/pdf'), file('a.tiff', 'image/tiff'), file('notes.txt', ''), file('a.png', 'text/html')]) assert.equal(imageMime(bad), undefined, bad.name)
})

test('documents: known by their name, whatever type the system gives them', () => {
  assert.equal(docKind(file('Factura.PDF', 'application/pdf')), 'pdf')
  assert.equal(docKind(file('carta.docx', '')), 'word')
  assert.equal(docKind(file('carta.doc', 'application/msword')), 'word')
  assert.equal(docKind(file('carta.rtf', 'text/rtf')), 'word')
  assert.equal(docKind(file('gastos.xlsx', '')), 'sheet')
  // A CSV on a machine with Excel says it is an Excel file; on an iPhone it may say nothing.
  assert.equal(docKind(file('movimientos.csv', 'application/vnd.ms-excel')), 'sheet')
  assert.equal(docKind(file('movimientos.csv', '')), 'sheet')
  assert.equal(docKind(file('notas.md', '')), 'text')
  assert.equal(docKind(file('datos.json', 'application/json')), 'text')
  assert.equal(docKind(file('receta.html', 'text/html')), 'web')
  for (const bad of ['foto.png', 'viejo.xls', 'presupuesto.numbers', 'sin extension', 'instalar.exe', 'fotos.zip', '']) assert.equal(docKind({ name: bad }), undefined, bad)
})

test('picked together: pictures and documents from one choice, each to its own place, in order', () => {
  const picked = pickAttachments([file('a.png', 'image/png'), file('factura.pdf', 'application/pdf'), file('IMG_2.HEIC', ''), file('gastos.csv', 'text/csv'), file('carta.docx', '')])
  assert.deepEqual(names(picked.images), ['a.png', 'IMG_2.HEIC'])
  assert.deepEqual(picked.images.map((x) => x.mime), ['image/png', 'image/heic'])
  assert.deepEqual(names(picked.docs), ['factura.pdf', 'gastos.csv', 'carta.docx'])
  assert.deepEqual(picked.docs.map((x) => x.kind), ['pdf', 'sheet', 'word'])
  assert.equal(picked.refused, undefined)
  assert.deepEqual(pickAttachments([]), { images: [], docs: [] })
})

test('six pictures and five documents at most, counting what is already attached; the first reason something was left out', () => {
  const eight = Array.from({ length: 8 }, (_, i) => file(`${i}.png`, 'image/png'))
  const all = pickAttachments(eight)
  assert.equal(all.images.length, IMAGE_LIMIT)
  assert.equal(all.refused, 'count')
  assert.equal(pickAttachments(eight, { images: 4, docs: 0, bytes: 0 }).images.length, 2)
  const seven = Array.from({ length: 7 }, (_, i) => file(`${i}.pdf`, 'application/pdf'))
  const papers = pickAttachments(seven)
  assert.equal(papers.docs.length, FILE_LIMIT)
  assert.equal(papers.refused, 'docCount')
  assert.equal(pickAttachments(seven, { images: 6, docs: 3, bytes: 0 }).docs.length, 2, 'six pictures already there leave the documents their room')
  // Full of documents, a picture still goes in (and the other way round).
  const mixed = pickAttachments([file('otro.pdf', ''), file('a.png', 'image/png')], { images: 0, docs: FILE_LIMIT, bytes: 0 })
  assert.deepEqual([names(mixed.images), names(mixed.docs), mixed.refused], [['a.png'], [], 'docCount'])
  assert.equal(pickAttachments([file('b.png', 'image/png')]).refused, undefined)
})

test('refused with its own reason: a kind Faro cannot read, and programs or compressed files', () => {
  assert.equal(pickAttachments([file('presupuesto.numbers', ''), file('b.png', 'image/png')]).refused, 'type')
  assert.equal(pickAttachments([file('viejo.xls', 'application/vnd.ms-excel')]).refused, 'type')
  assert.equal(pickAttachments([file('a.svg', 'image/svg+xml')]).refused, 'type')
  for (const name of ['instalar.exe', 'Faro.dmg', 'fotos.zip', 'copia.tar.gz', 'script.sh', 'factura.pdf.exe', 'x.7z']) assert.equal(pickAttachments([file(name, '')]).refused, 'program', name)
  // What was good in the same choice still goes in.
  const some = pickAttachments([file('fotos.zip', 'application/zip'), file('factura.pdf', 'application/pdf')])
  assert.deepEqual([names(some.docs), some.refused], [['factura.pdf'], 'program'])
})

test('too heavy: a picture, a document, or everything together — the request has a size', () => {
  assert.equal(pickAttachments([file('big.png', 'image/png', IMAGE_MAX_BYTES + 1)]).refused, 'size')
  assert.equal(pickAttachments([file('big.pdf', 'application/pdf', FILE_MAX_BYTES + 1)]).refused, 'docSize')
  assert.equal(pickAttachments([file('justo.pdf', 'application/pdf', FILE_MAX_BYTES)]).refused, undefined)
  const heavy = [file('1.jpg', 'image/jpeg', 9_000_000), file('informe.pdf', '', 9_000_000), file('3.jpg', 'image/jpeg', 9_000_000), file('nota.txt', '', 1000)]
  const picked = pickAttachments(heavy)
  assert.deepEqual([names(picked.images), names(picked.docs), picked.refused], [['1.jpg'], ['informe.pdf', 'nota.txt'], 'total'])
  assert.ok([...picked.images, ...picked.docs].reduce((n, x) => n + x.file.size, 0) <= ATTACHED_MAX_BYTES)
  assert.equal(pickAttachments([file('a.pdf', '', 5_000_000)], { images: 2, docs: 0, bytes: 16_000_000 }).refused, 'total', 'what is already attached counts')
  // base64 makes them a third larger: still under the server's 30 MB.
  assert.ok((ATTACHED_MAX_BYTES * 4) / 3 < 30_000_000)
})

test('a paste or a drop offers what the system has: files with no type, a folder, a screenshot', () => {
  // Dragged from the Finder: a CSV with no type, a folder (no extension, no size), and a screenshot from the clipboard.
  const dropped = pickAttachments([file('extracto.csv', '', 4200), file('Documentos', '', 0), file('image.png', 'image/png', 90_000)])
  assert.deepEqual([names(dropped.images), names(dropped.docs), dropped.refused], [['image.png'], ['extracto.csv'], 'type'])
})

test('every refusal has its sentence, in plain words, with its limit', () => {
  const chat = es.chat as unknown as Record<string, string>
  for (const key of ['tipoNoAdmitido', 'programaOComprimido', 'imagenGrande', 'archivoGrande', 'adjuntosGrandes', 'maxImagenes', 'maxArchivos', 'noPudeLeerElArchivo']) assert.ok(chat[key], key)
  assert.match(chat.maxArchivos!, /\{n\}/)
  assert.match(chat.archivoGrande!, /\{mb\} MB/)
  // The composer names a sentence for every reason there is.
  const composer = readFileSync(new URL('../src/chat/Composer.tsx', import.meta.url), 'utf8')
  for (const why of ['type', 'program', 'size', 'docSize', 'total', 'count', 'docCount']) assert.match(composer, new RegExp(`\\b${why}: 'chat\\.\\w+'`), why)
})

test('the «+» offers pictures and documents at once (on the iPhone: Photos and Files)', () => {
  const offered = ACCEPT.split(',')
  for (const picture of ['image/png', 'image/jpeg', 'image/heic', '.heic']) assert.ok(offered.includes(picture), picture)
  for (const doc of ['.pdf', '.docx', '.xlsx', '.csv', '.txt', '.md', '.json', '.rtf', '.html', 'application/pdf', 'text/plain', 'text/csv']) assert.ok(offered.includes(doc), doc)
  // Everything offered by extension is something that would be taken.
  for (const ext of offered.filter((x) => x.startsWith('.'))) assert.ok(imageMime({ name: `a${ext}` }) || docKind({ name: `a${ext}` }), ext)
  for (const never of ['.exe', '.zip', '.xls', '*/*']) assert.ok(!offered.includes(never), never)
})

test('a chip: the name cut in the middle with its extension showing, and the size in KB or MB', () => {
  assert.equal(shortName('factura.pdf'), 'factura.pdf')
  const cut = shortName('Presupuesto reforma cocina y baño definitivo 2026.pdf')
  assert.equal(cut, 'Presupuesto reform…2026.pdf')
  assert.ok([...cut].length <= 28)
  assert.ok(shortName('Declaración de la renta del ejercicio 2025 - borrador.xlsx').endsWith('.xlsx'))
  assert.ok(shortName('un nombre larguísimo sin ninguna extensión al final').includes('…'))
  // Never half an emoji or half an accent.
  assert.doesNotMatch(shortName(`${'📄'.repeat(40)}.pdf`), /�/)
  assert.deepEqual(sizeParts(300), { unit: 'kb', n: 1 })
  assert.deepEqual(sizeParts(239_600), { unit: 'kb', n: 240 })
  assert.deepEqual(sizeParts(1_240_000), { unit: 'mb', n: 1.2 })
  assert.deepEqual(sizeParts(10_000_000), { unit: 'mb', n: 10 })
  assert.deepEqual(sizeParts(999_000_000), { unit: 'mb', n: 999 })
  assert.deepEqual(sizeParts(1_420_000_000), { unit: 'gb', n: 1.4 })
})

test('reload: a stored message\'s documents become the same chips; anything malformed is left out', () => {
  const stored = [
    { id: 'fil_a', name: 'factura.pdf', mime: 'application/pdf', size: 120_000, kind: 'pdf', read: 'ok', chars: 900 },
    { id: 'fil_b', name: 'gastos.xlsx', size: 48_000, kind: 'sheet' },
  ]
  assert.deepEqual(docRefs(stored), [
    { id: 'fil_a', name: 'factura.pdf', size: 120_000, kind: 'pdf' },
    { id: 'fil_b', name: 'gastos.xlsx', size: 48_000, kind: 'sheet' },
  ])
  // A kind this version does not know is drawn by its name; no name, no chip; no files, no chips.
  assert.deepEqual(docRefs([{ id: 'fil_c', name: 'tabla.csv', size: 10, kind: 'slides' }, { id: 'fil_d', size: 3 }, null, 'x']), [{ id: 'fil_c', name: 'tabla.csv', size: 10, kind: 'sheet' }])
  assert.deepEqual(docRefs(undefined), [])
  assert.deepEqual(docRefs({}), [])
})

test('her bubble with a document gives its place only to the stored message with the same words and the same attachments', () => {
  const local: Mergeable = { id: 'local:a', role: 'user', content: 'mira esto', files: [{ id: 'local:f0' }], pending: true }
  const same: Mergeable = { id: 'm9', role: 'user', content: 'mira esto', files: [{ id: 'fil_a' }] }
  const bare: Mergeable = { id: 'm8', role: 'user', content: 'mira esto' }
  assert.equal(sameWords(same, local), true)
  assert.equal(sameWords(bare, local), false, 'an older message with the same words and no document is not this one')
  assert.equal(localFor([bare, local], same)?.id, 'local:a')
  assert.equal(localFor([local], bare), undefined)
  // The reload that brings the stored copy takes the bubble's place once; one that brings only the bare one does not.
  assert.deepEqual(mergeLoaded([bare, same], [bare, local], [bare, local]).map((m) => m.id), ['m8', 'm9'])
  assert.deepEqual(mergeLoaded([bare], [bare, local], [bare, local]).map((m) => m.id), ['m8', 'local:a'])
})

test('a permission asked after she attached a document says where the outside text came from: a file she attached', () => {
  const hers = (extra: object = {}) => ({ role: 'user', source: 'mac', ...extra })
  // Her message brought the document and nothing else was read since.
  assert.equal(outsideSource(true, [hers({ files: [{ id: 'fil_a' }] }), { role: 'assistant' }]), 'unArchivoAdjunto')
  // The agent read on in it: the same words.
  assert.equal(outsideKey('attachment_read'), 'unArchivoAdjunto')
  assert.equal(outsideSource(true, [hers(), { role: 'tool', toolName: 'attachment_read' }]), 'unArchivoAdjunto')
  // A page read after her document is the newer source; no document and nothing read is the general warning.
  assert.equal(outsideSource(true, [hers({ files: [{ id: 'fil_a' }] }), { role: 'tool', toolName: 'web_fetch' }]), 'unaWeb')
  assert.equal(outsideSource(true, [hers()]), 'deFuera')
  assert.equal(outsideSource(false, [hers({ files: [{ id: 'fil_a' }] })]), null)
  for (const cat of [es, en]) assert.equal(typeof (cat.approvalCard as Record<string, unknown>).unArchivoAdjunto, 'string')
  // In the line of what Faro did, reading on in her file has its own words.
  assert.equal(TOOL_KIND.attachment_read, 'attachment')
})
