import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { closeSync, ftruncateSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { crc32, deflateSync } from 'node:zlib'

/*
 * Files, photos, videos and sounds of the Mac in her chat (tools/visual-media.ts, services/shared-media.ts, api/http.ts
 * GET /api/files/:id):
 *   - a video or a sound is told by its bytes, copied a piece at a time, and comes with its length (and a video with a
 *     picture of it); an iPhone's HEIC, a TIFF or a picture too big becomes a JPEG the chat shows;
 *   - her apps get it by the stretch a player asks for, with its own type, and her phone's player opens it with an
 *     address of that one file that stops working in minutes.
 * Finding her files is buscar-archivos.test.ts.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi, byteRange } = await import('../src/api/http.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { macMedia, openPlain } = await import('../src/tools/visual-media.ts')
const { sharedDocumentMime } = await import('../src/services/attachments.ts')
const { mediaByExt } = await import('../src/services/shared-media.ts')
const { photosLibrary } = await import('../src/tools/photos.ts')
const { ToolError } = await import('../src/tools/types.ts')

const ADMIN = 'a'.repeat(32)
const cleanup: (() => void)[] = []
const quickLook = macMedia.quickLook
const exportPhoto = photosLibrary.export
after(() => {
  cleanup.forEach((f) => f())
  Object.assign(macMedia, { quickLook, convert: undefined })
  photosLibrary.export = exportPhoto
})
// Nor Photos: each test says what it would export.
photosLibrary.export = async () => {
  throw new Error('Photos is not asked by the tests')
}
// No test here runs the Mac's own Quick Look or sips: each says what they would make.
macMedia.quickLook = async () => {
  throw new Error('Quick Look is not run by the tests')
}
macMedia.convert = async () => {
  throw new Error('sips is not run by the tests')
}

// ── Bytes of each kind ────────────────────────────────────────────────────────────────────────────────────

const box = (type: string, ...body: Buffer[]) => {
  const inside = Buffer.concat(body)
  const head = Buffer.alloc(8)
  head.writeUInt32BE(8 + inside.length)
  head.write(type, 4, 'latin1')
  return Buffer.concat([head, inside])
}
/** An MP4 (or a MOV, an M4A by its brand) that lasts `seconds`, with its movie header at the end, as a phone writes it. */
function mp4(seconds: number, brand = 'isom', filler = 64): Buffer {
  const mvhd = Buffer.alloc(100)
  mvhd.writeUInt32BE(600, 12)
  mvhd.writeUInt32BE(Math.round(seconds * 600), 16)
  return Buffer.concat([box('ftyp', Buffer.from(`${brand}\0\0\x02\0isommp41`, 'latin1')), box('mdat', Buffer.alloc(filler, 7)), box('moov', box('mvhd', mvhd))])
}
function wav(seconds: number): Buffer {
  const fmt = Buffer.alloc(16)
  fmt.writeUInt16LE(1, 0)
  fmt.writeUInt16LE(1, 2)
  fmt.writeUInt32LE(8000, 4)
  fmt.writeUInt32LE(16_000, 8)
  fmt.writeUInt16LE(2, 12)
  fmt.writeUInt16LE(16, 14)
  const data = Buffer.alloc(16_000 * seconds)
  const chunk = (type: string, body: Buffer) => {
    const head = Buffer.alloc(8)
    head.write(type, 0, 'latin1')
    head.writeUInt32LE(body.length, 4)
    return Buffer.concat([head, body])
  }
  const inside = Buffer.concat([Buffer.from('WAVE', 'latin1'), chunk('fmt ', fmt), chunk('data', data)])
  const riff = Buffer.alloc(8)
  riff.write('RIFF', 0, 'latin1')
  riff.writeUInt32LE(inside.length, 4)
  return Buffer.concat([riff, inside])
}
const MP3_ID3 = Buffer.concat([Buffer.from('ID3\x03\0\0\0\0\0\0', 'latin1'), Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(400, 1)])
const MP3_FRAME = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(400, 1)])
const AAC = Buffer.concat([Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc]), Buffer.alloc(200, 2)])
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84]), Buffer.from('webm', 'latin1'), Buffer.alloc(200, 3)])
const HEIC = box('ftyp', Buffer.from('heic\0\0\0\0mif1heic', 'latin1'))
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1')

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
function pngChunk(type: string, data: Buffer): Buffer {
  const named = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const sum = Buffer.alloc(4)
  sum.writeUInt32BE(crc32(named))
  return Buffer.concat([length, named, sum])
}
/** A PNG of that size; `rows` false gives one whose header says the size and whose picture is a stub (a huge one, cheaply). */
function png(width: number, height: number, rows = true): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const pixels = rows ? Buffer.alloc(height * (1 + width * 3), 0x90) : Buffer.alloc(16)
  if (rows) for (let y = 0; y < height; y++) pixels[y * (1 + width * 3)] = 0
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0))])
}
const segment = (marker: number, payload: Buffer) => {
  const head = Buffer.from([0xff, marker, 0, 0])
  head.writeUInt16BE(payload.length + 2, 2)
  return Buffer.concat([head, payload])
}
function jpeg(width: number, height: number): Buffer {
  const frame = Buffer.alloc(15)
  frame[0] = 8
  frame.writeUInt16BE(height, 1)
  frame.writeUInt16BE(width, 3)
  frame[5] = 3
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
    segment(0xdb, Buffer.alloc(65, 1)),
    segment(0xc0, frame),
    segment(0xc4, Buffer.alloc(20, 1)),
    segment(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])),
    Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd9]),
  ])
}

/** A zip's central directory (no data needed to read it): each entry a name, made on a Mac with a mode. */
function zip(entries: { name: string; mode?: number; host?: number }[]): Buffer {
  const list = Buffer.concat(
    entries.map(({ name, mode = 0o100644, host = 3 }) => {
      const head = Buffer.alloc(46)
      head.writeUInt32LE(0x02014b50, 0)
      head[4] = 20
      head[5] = host
      const named = Buffer.from(name, 'utf8')
      head.writeUInt16LE(named.length, 28)
      head.writeUInt32LE((mode << 16) >>> 0, 38)
      return Buffer.concat([head, named])
    }),
  )
  const local = Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.alloc(26)])
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(list.length, 12)
  end.writeUInt32LE(local.length, 16)
  return Buffer.concat([local, list, end])
}

// ── The server, an agent and her chat ─────────────────────────────────────────────────────────────────────

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-archivos-'))
  const before = process.env.FARO_WORK_DIR
  process.env.FARO_WORK_DIR = join(dir, 'Trabajo')
  const app = new App({ dataDir: join(dir, 'datos') })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'm', reasoning: 'off' } as any)
  const c = app.conversations.create(agent.id)
  const ctx = { app, agent, conversationId: c.id, runId: 'r', signal: new AbortController().signal, depth: 0, tainted: false }
  const work = join(dir, 'Trabajo', agent.id)
  mkdirSync(work, { recursive: true })
  cleanup.push(() => {
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
    if (before === undefined) delete process.env.FARO_WORK_DIR
    else process.env.FARO_WORK_DIR = before
  })
  const tool = (name: string) => toolsFor(app, agent).find((t) => t.name === name)!
  const media = () => readdirSync(join(dir, 'datos', 'media')).filter((n) => !n.startsWith('.')).sort()
  /** Shows these files as the agent would, and gives the cards and what the model read. */
  const show = async (...items: unknown[]) => {
    const r = await tool('show_chart').run({ charts: [{ type: 'files', items }] }, ctx)
    const chart = r.visual?.kind === 'board' ? (r.visual.charts[0] as any) : undefined
    return { r, cards: (chart?.items ?? []) as any[] }
  }
  /** The visual, in the conversation as a tool's message: from then on her apps may fetch what it hands her. */
  const handed = (r: { content: string; visual?: unknown }) => app.conversations.add(c.id, { role: 'tool', content: r.content, toolCallId: `c${Math.random()}`, toolName: 'show_chart', source: 'tool', meta: { visual: r.visual } })
  return { app, agent, ctx, tool, work, dir, media, show, handed }
}

const listen = (server: Server): Promise<number> => new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
async function serve(app: InstanceType<typeof App>) {
  const auth = new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32) })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await listen(server)
  cleanup.push(() => server.close())
  const get = (path: string, o: { token?: string | null; headers?: Record<string, string>; method?: string } = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, { method: o.method ?? 'GET', headers: { ...(o.token === null ? {} : { authorization: `Bearer ${o.token ?? ADMIN}` }), ...o.headers } })
  return { auth, get }
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

// ── Videos and sounds, by their bytes ─────────────────────────────────────────────────────────────────────

test('each kind of video and sound is told by its first bytes, never by its name', () => {
  const is = (ext: string, bytes: Buffer) => mediaByExt(ext)!.is(bytes)
  assert.ok(is('mp4', mp4(3)))
  assert.ok(is('m4v', mp4(3, 'M4V ')))
  assert.ok(is('mov', mp4(3, 'qt  ')))
  assert.ok(is('mov', box('moov', Buffer.alloc(40))), 'an older QuickTime starts straight with its boxes')
  assert.ok(is('m4a', mp4(3, 'M4A ')))
  assert.ok(is('webm', WEBM))
  assert.ok(is('mp3', MP3_ID3) && is('mp3', MP3_FRAME))
  assert.ok(is('wav', wav(1)))
  assert.ok(is('aac', AAC))
  // A photo in ISO's clothes, a picture, a page or a program named as a video or a sound is none.
  assert.ok(!is('mp4', HEIC))
  assert.ok(!is('mp4', png(4, 4)))
  assert.ok(!is('mov', Buffer.from('<html><script>alert(1)</script></html>')))
  assert.ok(!is('mp3', Buffer.from('MZ\x90\0 un programa', 'latin1')))
  assert.ok(!is('wav', Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP', 'latin1'), Buffer.alloc(20)])))
  assert.ok(!is('webm', Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('matroska', 'latin1'), Buffer.alloc(40)])))
  assert.ok(!is('aac', MP3_FRAME))
  assert.equal(mediaByExt('mkv'), undefined)
  assert.equal(mediaByExt('constructor'), undefined)
})

test('a video is kept as it is, with its length and a picture of it, and its card says so', async () => {
  const { app, work, media, show } = setup()
  const film = mp4(83.4, 'isom', 300_000)
  writeFileSync(join(work, 'playa.mp4'), film)
  const looked: { input: string; side: number }[] = []
  macMedia.quickLook = async (input, out, side) => {
    looked.push({ input, side })
    assert.ok(input.startsWith(out) && input.endsWith('/video.mp4'), 'Quick Look gets a name with the extension, in its own folder')
    writeFileSync(`${input}.png`, png(96, 54))
  }
  const { r, cards } = await show({ path: 'playa.mp4', name: 'La playa' })
  assert.equal(cards.length, 1)
  const [card] = cards
  assert.equal(card.name, 'La playa.mp4')
  assert.equal(card.mime, 'video/mp4')
  assert.equal(card.size, film.length)
  assert.equal(card.duration, 83.4)
  assert.match(card.file, /^fil_[a-z0-9]+$/)
  assert.match(card.poster, /^img_[a-z0-9]+$/)
  assert.equal(app.conversations.readImage(card.poster)!.mime, 'image/png')
  assert.equal(looked.length, 1)
  assert.equal(looked[0]!.side, 960)
  // The copy is the file, byte for byte; the folder Quick Look used is gone.
  assert.equal(sha(readFileSync(app.conversations.mediaPath(card.file)!)), sha(film))
  assert.deepEqual(media(), [card.file, `${card.file}.mime`, card.poster, `${card.poster}.mime`].sort())
  assert.match(r.content, /Mostré a tu persona el video «La playa\.mp4»/)
  assert.ok(!JSON.stringify(r.visual).includes(work), 'never where it was on the Mac')

  // Without a picture of it (Quick Look could not), the card goes all the same.
  macMedia.quickLook = async () => {
    throw new Error('no')
  }
  const again = await show('playa.mp4')
  assert.equal(again.cards[0].poster, undefined)
  assert.equal(again.cards[0].duration, 83.4)
})

test('sounds keep their length where their headers say it; the rest is found out by her player', async () => {
  const { work, show } = setup()
  writeFileSync(join(work, 'nota.m4a'), mp4(12, 'M4A '))
  writeFileSync(join(work, 'grabacion.wav'), wav(3))
  writeFileSync(join(work, 'cancion.mp3'), MP3_ID3)
  writeFileSync(join(work, 'raw.aac'), AAC)
  writeFileSync(join(work, 'clip.webm'), WEBM)
  writeFileSync(join(work, 'viejo.mov'), mp4(2, 'qt  '))
  const { cards } = await show('nota.m4a', 'grabacion.wav', 'cancion.mp3', 'raw.aac', 'clip.webm')
  assert.deepEqual(
    cards.map((c) => [c.name, c.mime, c.duration]),
    [
      ['nota.m4a', 'audio/mp4', 12],
      ['grabacion.wav', 'audio/wav', 3],
      ['cancion.mp3', 'audio/mpeg', undefined],
      ['raw.aac', 'audio/aac', undefined],
      ['clip.webm', 'video/webm', undefined],
    ],
  )
  assert.equal((await show('viejo.mov')).cards[0].mime, 'video/quicktime')
})

test('what is not the kind its name says, or weighs more than a phone takes, is refused in a sentence; nothing is left behind', async () => {
  const { work, media, show } = setup()
  const refused = async (path: string, why: RegExp) => {
    const { r, cards } = await show(path)
    assert.deepEqual(cards, [], path)
    assert.match(r.content, why, path)
  }
  writeFileSync(join(work, 'falso.mp4'), Buffer.from('<html><script>alert(1)</script></html>'))
  await refused('falso.mp4', /«falso\.mp4» no es un video de ese tipo: su contenido no es lo que dice su nombre/)
  writeFileSync(join(work, 'falso.mp3'), PDF)
  await refused('falso.mp3', /«falso\.mp3» no es un audio de ese tipo/)
  writeFileSync(join(work, 'foto.mov'), HEIC)
  await refused('foto.mov', /no es un video de ese tipo/)
  // A second name of a video, or a link to one in a closed folder, is not handed on: the same rules as any file.
  writeFileSync(join(work, 'playa.mp4'), mp4(2))
  linkSync(join(work, 'playa.mp4'), join(work, 'otra-playa.mp4'))
  await refused('otra-playa.mp4', /No pude leer «otra-playa\.mp4»/)
  mkdirSync(join(work, '..', '..', 'datos', 'secreto'), { recursive: true })
  writeFileSync(join(work, '..', '..', 'datos', 'secreto', 'privado.mp4'), mp4(2))
  symlinkSync(join(work, '..', '..', 'datos', 'secreto', 'privado.mp4'), join(work, 'enlace.mp4'))
  await refused('enlace.mp4', /«privado\.mp4» está en una carpeta privada/)
  // A video over 1 GB and a document over 100 MB (both only as long as that: sparse files).
  const sparse = (name: string, head: Buffer, size: number) => {
    const fd = openSync(join(work, name), 'w')
    writeSync(fd, head)
    ftruncateSync(fd, size)
    closeSync(fd)
  }
  sparse('largo.mov', mp4(1), 1_000_000_001)
  await refused('largo.mov', /«largo\.mov» pesa más de 1 GB/)
  sparse('enorme.pdf', PDF, 100_000_001)
  await refused('enorme.pdf', /«enorme\.pdf» pesa más de 100 MB/)
  assert.deepEqual(media(), [])
  // Up to those limits it goes: a PDF of 30 MB, copied a piece at a time.
  sparse('grande.pdf', PDF, 30_000_000)
  const { cards } = await show('grande.pdf')
  assert.equal(cards[0].size, 30_000_000)
  assert.equal(cards[0].mime, 'application/pdf')
})

test('a file is copied from the one opened and checked, a piece at a time, and a file that grows past its limit is not kept', async () => {
  const { app, work, media } = setup()
  const big = Buffer.alloc(3_000_000)
  for (let i = 0; i < big.length; i++) big[i] = (i * 31) % 251
  writeFileSync(join(work, 'datos.bin'), big)
  const fd = openSync(join(work, 'datos.bin'), 'r')
  try {
    const kept = await app.conversations.keepShared(fd, 5_000_000, 'video/mp4')
    assert.ok(kept !== 'heavy')
    assert.equal(kept.size, big.length)
    assert.equal(sha(readFileSync(app.conversations.mediaPath(kept.id)!)), sha(big))
    assert.equal(readFileSync(`${app.conversations.mediaPath(kept.id)!}.mime`, 'utf8'), 'video/mp4')
    // A type that is not a video's or a sound's is never written beside it.
    const plain = await app.conversations.keepShared(fd, 5_000_000, 'text/html')
    assert.ok(plain !== 'heavy')
    assert.ok(!media().includes(`${plain.id}.mime`))
    // More bytes than allowed (it grew since it was measured): nothing of it stays.
    const before = media()
    assert.equal(await app.conversations.keepShared(fd, 1_000_000), 'heavy')
    assert.deepEqual(media(), before)
  } finally {
    closeSync(fd)
  }
})

test('a chat deleted or erased while a video is being copied keeps no copy of it, and the call says so in a sentence', async () => {
  const { app, ctx, work, media, show } = setup()
  writeFileSync(join(work, 'largo.mp4'), mp4(4, 'isom', 2_000_000))
  // Stopped (deleting the chat stops its run): the copy ends where it is and leaves nothing.
  const fd = openSync(join(work, 'largo.mp4'), 'r')
  try {
    const stop = new AbortController()
    stop.abort()
    await assert.rejects(app.conversations.keepShared(fd, 5_000_000, 'video/mp4', stop.signal))
    assert.deepEqual(media(), [])
  } finally {
    closeSync(fd)
  }
  // «Borrar todo» took the copy away just as it ended: no raw error, nothing left beside it.
  const keepShared = app.conversations.keepShared
  app.conversations.keepShared = async function (...args) {
    const kept = await keepShared.apply(this, args)
    if (kept !== 'heavy') rmSync(app.conversations.mediaPath(kept.id)!)
    return kept
  }
  const erased = await show('largo.mp4')
  assert.deepEqual(erased.cards, [])
  assert.match(erased.r.content, /No pude guardar «largo\.mp4»/)
  assert.deepEqual(media(), [])
  app.conversations.keepShared = keepShared
  // The chat deleted while its picture was being made: neither the video nor its picture stay in media/.
  macMedia.quickLook = async (input) => {
    app.conversations.delete(ctx.conversationId)
    writeFileSync(`${input}.png`, png(32, 18))
  }
  await assert.rejects(show('largo.mp4'), /Conversación no encontrada/)
  assert.deepEqual(media(), [])
})

// ── Photos the chat shows once they are a JPEG ────────────────────────────────────────────────────────────

test('an iPhone’s HEIC, a TIFF and a BMP become a JPEG by the Mac and are shown as pictures; what is not one is never handed to sips', async () => {
  const { app, work, show } = setup()
  const given: { input: Buffer; side: number | undefined }[] = []
  macMedia.convert = async (input, output, side) => {
    given.push({ input: readFileSync(input), side })
    // As it is, an iPhone's 12 MP is more than her phone is given at once; at 3072 px it fits.
    writeFileSync(output, side ? jpeg(side, (side * 3) / 4) : jpeg(4032, 3024))
  }
  const heic = Buffer.concat([HEIC, Buffer.alloc(500, 9)])
  writeFileSync(join(work, 'IMG_0042.HEIC'), heic)
  writeFileSync(join(work, 'escaneo.tiff'), Buffer.concat([Buffer.from('II*\0', 'latin1'), Buffer.alloc(100)]))
  writeFileSync(join(work, 'viejo.bmp'), Buffer.concat([Buffer.from('BM', 'latin1'), Buffer.alloc(100)]))
  const { cards } = await show('IMG_0042.HEIC', 'escaneo.tiff', 'viejo.bmp')
  assert.equal(cards.length, 3)
  for (const card of cards) {
    assert.equal(card.mime, 'image/jpeg')
    assert.match(card.image, /^img_[a-z0-9]+$/)
    assert.equal(app.conversations.readImage(card.image)!.mime, 'image/jpeg')
  }
  assert.equal(cards[0].name, 'IMG_0042.heic')
  // sips read the bytes that were checked, from a copy of its own.
  assert.deepEqual(given[0]!.input, heic)
  assert.deepEqual(given.map((g) => g.side), [undefined, 3072, undefined, 3072, undefined, 3072])

  given.length = 0
  writeFileSync(join(work, 'nota.heic'), Buffer.from('<svg onload="alert(1)"/>'))
  writeFileSync(join(work, 'nota.tif'), PDF)
  const bad = await show('nota.heic', 'nota.tif')
  assert.deepEqual(bad.cards, [])
  assert.match(bad.r.content, /«nota\.heic» no es una foto de ese tipo/)
  assert.match(bad.r.content, /«nota\.tif» no es una foto de ese tipo/)
  assert.deepEqual(given, [])

  // sips could not read it: said, and nothing shown.
  macMedia.convert = async () => {
    throw new Error('sips: unable to render')
  }
  assert.match((await show('IMG_0042.HEIC')).r.content, /No pude convertir «IMG_0042\.HEIC» en una foto que se vea en el chat/)
})

test('a whole picture too big for her phone is made smaller by the Mac; one that is not what its name says is still refused', async () => {
  const { work, show } = setup()
  const sides: (number | undefined)[] = []
  macMedia.convert = async (_input, output, side) => {
    sides.push(side)
    writeFileSync(output, side ? jpeg(side, Math.round(side * 0.75)) : jpeg(8064, 6048))
  }
  writeFileSync(join(work, 'panorama.png'), png(6000, 4000, false))
  const { cards } = await show('panorama.png')
  assert.equal(cards[0].mime, 'image/jpeg')
  // As it is first (too big still), then at 3072 px: the first that fits.
  assert.deepEqual(sides, [undefined, 3072])
  writeFileSync(join(work, 'otra.jpg'), png(8, 8))
  const wrong = await show('otra.jpg')
  assert.deepEqual(wrong.cards, [])
  assert.match(wrong.r.content, /no es una imagen entera de ese tipo/)
  assert.deepEqual(sides, [undefined, 3072], 'a picture of another kind never reaches sips')
})

test('a video or a photo of her Photos library is shown as one of the Mac’s: Photos exports it, and nothing of the export stays', async () => {
  const { dir, show } = setup()
  macMedia.quickLook = async () => {
    throw new Error('no')
  }
  const folders = () => readdirSync(join(dir, 'datos', 'media')).filter((n) => n.startsWith('.fotos-'))
  const exported: { id: string; folder: string }[] = []
  photosLibrary.export = async (id, folder) => {
    exported.push({ id, folder })
    writeFileSync(join(folder, 'IMG_0001.mov'), mp4(7, 'qt  '))
  }
  const { cards } = await show({ path: 'fotos:A1B2-C3D4/L0/001', name: 'La playa' })
  assert.equal(cards.length, 1)
  assert.equal(cards[0].mime, 'video/quicktime')
  assert.equal(cards[0].name, 'La playa.mov')
  assert.equal(cards[0].duration, 7)
  assert.equal(exported[0]!.id, 'A1B2-C3D4/L0/001')
  assert.ok(exported[0]!.folder.startsWith(realpathSync(join(dir, 'datos', 'media'))), 'into a folder of Faro’s own, where a box does not write')
  assert.deepEqual(folders(), [])
  // A photo comes as Photos renders it (a JPEG, her edits in it) and is shown as a picture.
  photosLibrary.export = async (_id, folder) => writeFileSync(join(folder, 'IMG_0002.jpeg'), jpeg(64, 48))
  const photo = await show('fotos:E5F6/L0/001')
  assert.equal(photo.cards[0].mime, 'image/jpeg')
  assert.match(photo.cards[0].image, /^img_[a-z0-9]+$/)
  assert.equal(photo.cards[0].name, 'IMG_0002.jpeg')
  // Gone from Photos, or Photos said no: in its own sentence; Photos gave nothing: said too.
  photosLibrary.export = async () => {
    throw new ToolError('No encontré ese elemento en Fotos: puede que se haya borrado o movido.')
  }
  assert.match((await show('fotos:E5F6/L0/001')).r.content, /No encontré ese elemento en Fotos/)
  photosLibrary.export = async () => undefined
  assert.match((await show('fotos:E5F6/L0/001')).r.content, /Fotos no me dio «fotos:E5F6\/L0\/001»/)
  assert.deepEqual(folders(), [])
  // What is not an id of Photos is never asked of it.
  const before = exported.length
  assert.match((await show('fotos:../../secreto')).r.content, /No encuentro el archivo «fotos:\.\.\/\.\.\/secreto»/)
  assert.equal(exported.length, before)
})

// ── Documents she would expect ────────────────────────────────────────────────────────────────────────────

test('slides and Apple’s documents are handed on; a zip never is, whatever its list says it holds', async () => {
  const { work, show, media } = setup()
  const pk = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(60)])
  for (const name of ['charla.pptx', 'charla.key', 'carta.pages', 'cuentas.numbers']) writeFileSync(join(work, name), pk)
  const { cards } = await show('charla.pptx', 'charla.key', 'carta.pages', 'cuentas.numbers')
  assert.deepEqual(cards.map((c) => c.mime), ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/vnd.apple.keynote', 'application/vnd.apple.pages', 'application/vnd.apple.numbers'])
  writeFileSync(join(work, 'falsa.key'), PDF)
  assert.deepEqual((await show('falsa.key')).cards, [])

  // What an extractor unpacks from a zip is not always what its list says (a second list hidden in its comment, a
  // name that differs from the one its data carries, a mode that makes a link or a program): one a page wrote could
  // reach her Mac as a page, a script or a link out of its folder. So none is handed on, not even one of PDFs.
  const before = media()
  writeFileSync(join(work, 'viaje.zip'), zip([{ name: 'viaje/', mode: 0o40755 }, { name: 'viaje/billete.pdf' }, { name: 'viaje/foto.HEIC' }]))
  writeFileSync(join(work, 'factura.zip'), zip([{ name: 'factura.pdf', mode: 0o100755, host: 0 }]))
  for (const name of ['viaje.zip', 'factura.zip']) {
    const r = await show(name)
    assert.deepEqual(r.cards, [], name)
    assert.match(r.r.content, /no es un documento, una imagen, un video ni un audio que pueda enseñar/, name)
    assert.doesNotMatch(r.r.content, /ZIP/, 'the list of what can be shown does not name it')
  }
  assert.equal(sharedDocumentMime('viaje.zip', zip([{ name: 'a.pdf' }])), undefined)
  assert.deepEqual(media(), before, 'what was refused left nothing in media/')
})

// ── Serving: by stretches, with its type, and the address her player uses ───────────────────────────────────

test('a Range header gets its one stretch; past the end is 416; anything else is the whole file', () => {
  assert.deepEqual(byteRange('bytes=0-1', 100), [0, 1])
  assert.deepEqual(byteRange('bytes=10-', 100), [10, 99])
  assert.deepEqual(byteRange('bytes=-5', 100), [95, 99])
  assert.deepEqual(byteRange('bytes=-500', 100), [0, 99])
  assert.deepEqual(byteRange('bytes=90-500', 100), [90, 99])
  assert.equal(byteRange('bytes=100-', 100), 'unsatisfiable')
  assert.equal(byteRange('bytes=-0', 100), 'unsatisfiable')
  assert.equal(byteRange(undefined, 100), undefined)
  assert.equal(byteRange('bytes=5-2', 100), undefined)
  assert.equal(byteRange('bytes=0-1,5-6', 100), undefined)
  assert.equal(byteRange('items=0-1', 100), undefined)
})

test('her apps get a video by stretches, with its own type and nothing that could run; a document stays plain bytes', async () => {
  const { app, ctx, work, show, handed } = setup()
  macMedia.quickLook = async () => {
    throw new Error('no')
  }
  const film = mp4(5, 'isom', 10_000)
  writeFileSync(join(work, 'clip.mp4'), film)
  writeFileSync(join(work, 'recibo.pdf'), PDF)
  const { r, cards } = await show('clip.mp4', 'recibo.pdf')
  const [video, doc] = cards
  const { get } = await serve(app)
  // Not before a tool's message hands it to her.
  assert.equal((await get(`/api/files/${video.file}`)).status, 404)
  handed(r)

  const whole = await get(`/api/files/${video.file}`)
  assert.equal(whole.status, 200)
  assert.equal(whole.headers.get('content-type'), 'video/mp4')
  assert.equal(whole.headers.get('accept-ranges'), 'bytes')
  assert.equal(whole.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(whole.headers.get('content-security-policy'), "default-src 'none'; sandbox")
  assert.equal(whole.headers.get('cache-control'), 'no-store')
  assert.equal(Number(whole.headers.get('content-length')), film.length)
  assert.deepEqual(Buffer.from(await whole.arrayBuffer()), film)

  const first = await get(`/api/files/${video.file}`, { headers: { range: 'bytes=0-1' } })
  assert.equal(first.status, 206)
  assert.equal(first.headers.get('content-range'), `bytes 0-1/${film.length}`)
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), film.subarray(0, 2))
  const tail = await get(`/api/files/${video.file}`, { headers: { range: 'bytes=-16' } })
  assert.equal(tail.status, 206)
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), film.subarray(-16))
  const middle = await get(`/api/files/${video.file}`, { headers: { range: 'bytes=100-' } })
  assert.equal(middle.headers.get('content-range'), `bytes 100-${film.length - 1}/${film.length}`)
  assert.deepEqual(Buffer.from(await middle.arrayBuffer()), film.subarray(100))
  const past = await get(`/api/files/${video.file}`, { headers: { range: `bytes=${film.length}-` } })
  assert.equal(past.status, 416)
  assert.equal(past.headers.get('content-range'), `bytes */${film.length}`)
  const head = await get(`/api/files/${video.file}`, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(Number(head.headers.get('content-length')), film.length)

  const paper = await get(`/api/files/${doc.file}`)
  assert.equal(paper.headers.get('content-type'), 'application/octet-stream')
  assert.deepEqual(Buffer.from(await paper.arrayBuffer()), PDF)
  assert.equal((await get(`/api/files/${doc.file}`, { headers: { range: 'bytes=0-3' } })).status, 206)
  assert.equal((await get(`/api/files/${video.file}`, { token: null })).status, 401)
  // Deleting the chat takes it away.
  app.conversations.delete(ctx.conversationId)
  assert.equal((await get(`/api/files/${video.file}`)).status, 404)
})

test('her player opens a video with an address of that one file, from that caller, for minutes; nothing else opens with it', async () => {
  const { app, ctx, work, show, handed } = setup()
  macMedia.quickLook = async () => {
    throw new Error('no')
  }
  writeFileSync(join(work, 'a.mp4'), mp4(2))
  writeFileSync(join(work, 'b.mp4'), mp4(3))
  writeFileSync(join(work, 'acta.pdf'), PDF)
  const { r, cards } = await show('a.mp4', 'b.mp4', 'acta.pdf')
  const [a, b, doc] = cards
  const { auth, get } = await serve(app)
  // Asked with her token, only for a video or a sound a tool's message handed her.
  assert.equal((await get(`/api/files/${a.file}/link`)).status, 404)
  handed(r)
  assert.equal((await get(`/api/files/${doc.file}/link`)).status, 404)
  assert.equal((await get(`/api/files/${a.file}/link`, { token: null })).status, 401)
  const link = await (await get(`/api/files/${a.file}/link`)).json()
  assert.match(link.path, new RegExp(`^/api/files/${a.file}\\?mt=`))
  assert.ok(link.expiresAt > Date.now() + 15 * 60_000 && link.expiresAt <= Date.now() + 20 * 60_000)

  // The player sends no header: the address is enough, by stretches too.
  const played = await get(link.path, { token: null, headers: { range: 'bytes=0-7' } })
  assert.equal(played.status, 206)
  assert.equal(played.headers.get('content-type'), 'video/mp4')
  const mt = new URL(link.path, 'http://x').searchParams.get('mt')!
  // Not another file, not another route, not altered, not out of date.
  assert.equal((await get(`/api/files/${b.file}?mt=${encodeURIComponent(mt)}`, { token: null })).status, 401)
  assert.equal((await get(`/api/files/${a.file}/link?mt=${encodeURIComponent(mt)}`, { token: null })).status, 401)
  assert.equal((await get(`/api/approvals?mt=${encodeURIComponent(mt)}`, { token: null })).status, 401)
  const [stamp, caller, signature] = mt.split('.')
  assert.equal((await get(`/api/files/${a.file}?mt=${Number(stamp) + 60_000}.${caller}.${signature}`, { token: null })).status, 401)
  assert.equal((await get(`/api/files/${a.file}?mt=${stamp}.${caller}.${signature!.slice(0, -2)}AA`, { token: null })).status, 401)
  assert.equal((await get(`/api/files/${a.file}?mt=${encodeURIComponent(auth.mediaToken({ kind: 'desktop', strong: false }, a.file, -1).token)}`, { token: null })).status, 401)
  assert.equal((await get(`/api/files/${a.file}?mt=nada`, { token: null })).status, 401)
  // Signed by another start of the server (another key): stale.
  const other = new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32) })
  assert.equal((await get(`/api/files/${a.file}?mt=${encodeURIComponent(other.mediaToken({ kind: 'desktop', strong: false }, a.file).token)}`, { token: null })).status, 401)
  // The Mac's address works on this Mac only: a request that claims to come through the tailnet gets nothing.
  assert.equal((await get(link.path, { token: null, headers: { 'x-faro-tailnet-user': 'ella', 'x-faro-tailnet-node': 'iphone', 'x-faro-proxy-key': 'x'.repeat(32) } })).status, 403)

  // A phone's address is its own: it stops with the phone, and one paired through the tailnet works only through it.
  const ts = new Date().toISOString()
  const add = (id: string, via: string | null) =>
    app.db.run('INSERT INTO devices (id, name, platform, public_key, token_hash, secure_enclave, revoked, last_seen_at, created_at, paired_via) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, ?)', id, 'iPhone', 'ios', 'PK', `h-${id}`, ts, ts, via)
  add('dev_local', 'local')
  add('dev_tunel', 'tailnet')
  const phone = (deviceId: string) => auth.mediaToken({ kind: 'device', deviceId, name: 'iPhone', publicKey: 'PK' }, a.file).token
  const local = phone('dev_local')
  assert.equal((await get(`/api/files/${a.file}?mt=${encodeURIComponent(local)}`, { token: null })).status, 200)
  assert.equal((await get(`/api/files/${a.file}?mt=${encodeURIComponent(phone('dev_tunel'))}`, { token: null })).status, 401)
  assert.equal((await get(`/api/files/${a.file}?mt=${encodeURIComponent(phone('dev_nadie'))}`, { token: null })).status, 401)
  app.db.run("UPDATE devices SET revoked = 1, revoked_reason = 'removed' WHERE id = 'dev_local'")
  const gone = await get(`/api/files/${a.file}?mt=${encodeURIComponent(local)}`, { token: null })
  assert.equal(gone.status, 401)
  assert.equal((await gone.json()).code, 'revoked')
  // Gone with the chat: the address opens nothing.
  app.conversations.delete(ctx.conversationId)
  assert.equal((await get(link.path, { token: null })).status, 404)
})

test('a file is opened through no link at all: a folder on the way swapped for one after the check opens nothing', { skip: process.platform !== 'darwin' && 'O_NOFOLLOW_ANY is the Mac’s' }, () => {
  const { work, dir } = setup()
  const closed = join(dir, 'datos', 'privado')
  mkdirSync(closed, { recursive: true })
  writeFileSync(join(closed, 'informe.pdf'), PDF)
  mkdirSync(join(work, 'd'))
  writeFileSync(join(work, 'd', 'informe.pdf'), PDF)
  // The path as agentFile resolved and allowed it, while `d` was a folder of the agent's…
  const path = join(realpathSync(work), 'd', 'informe.pdf')
  const open = openPlain(path)
  assert.ok(open)
  closeSync(open.fd)
  // …and `d` a link into a closed folder by the time it is opened (a box's loop can keep swapping them).
  renameSync(join(work, 'd'), join(work, 'd.real'))
  symlinkSync(closed, join(work, 'd'))
  assert.equal(openPlain(path), undefined)
  // A pipe put in its place is not waited for.
  rmSync(join(work, 'd'))
  mkdirSync(join(work, 'd'))
  execFileSync('/usr/bin/mkfifo', [path])
  assert.equal(openPlain(path), undefined)
})

test('what her apps fetch is the file Faro kept: never a link, a second name or a pipe put in media/ since', async () => {
  const { app, dir, work, show, handed } = setup()
  writeFileSync(join(work, 'informe.pdf'), PDF)
  const { r, cards } = await show('informe.pdf')
  handed(r)
  const { get } = await serve(app)
  const id = cards[0].file
  const kept = app.conversations.mediaPath(id)!
  // A closed file of Faro's that a box in automatic mode can name (it may write in Faro's data folder) but not read.
  const closed = join(dir, 'datos', 'tailscale', 'tailscaled.state')
  mkdirSync(join(closed, '..'), { recursive: true })
  writeFileSync(closed, '{"_machinekey":"privkey:SECRETO"}')
  const swapped = async (path: string, make: () => void) => {
    rmSync(path, { force: true })
    make()
    const res = await get(path === kept ? `/api/files/${id}` : `/api/media/${path.split('/').pop()}`)
    assert.equal(res.status, 404, path)
    assert.doesNotMatch(await res.text(), /SECRETO/)
  }
  await swapped(kept, () => symlinkSync(closed, kept))
  await swapped(kept, () => linkSync(closed, kept))
  // A picture of the conversation, the same.
  const picture = app.conversations.saveImage(png(4, 4), 'image/png')
  const pictured = app.conversations.mediaPath(picture.id)!
  assert.equal((await get(`/api/media/${picture.id}`)).status, 200)
  await swapped(pictured, () => symlinkSync(closed, pictured))
  assert.equal(app.conversations.readImage(picture.id), undefined)
  await swapped(pictured, () => linkSync(closed, pictured))

  // The type beside a file, made a pipe: never waited for (it would hold the whole server); the file goes as plain bytes.
  rmSync(kept)
  writeFileSync(kept, PDF)
  execFileSync('/usr/bin/mkfifo', [`${kept}.mime`])
  const plain = await get(`/api/files/${id}`)
  assert.equal(plain.status, 200)
  assert.equal(plain.headers.get('content-type'), 'application/octet-stream')
  assert.deepEqual(Buffer.from(await plain.arrayBuffer()), PDF)

  // On the Mac, the folder itself swapped for a link: nothing is served through it.
  if (process.platform === 'darwin') {
    const folder = join(dir, 'datos', 'media')
    renameSync(folder, `${folder}.real`)
    symlinkSync(`${folder}.real`, folder)
    assert.equal((await get(`/api/files/${id}`)).status, 404)
    assert.equal(app.conversations.readImage(picture.id), undefined)
  }
})

test('a folder a video’s picture was being made in, left by a crash, goes with the next sweep and with «Borrar todo»', async () => {
  const { app, dir } = setup()
  const left = join(dir, 'datos', 'media', '.cartel-abc123')
  mkdirSync(left)
  writeFileSync(join(left, 'video.mp4'), mp4(1))
  app.sweepMedia(60_000)
  assert.ok(readdirSync(join(dir, 'datos', 'media')).includes('.cartel-abc123'), 'not while it may still be in use')
  const old = Date.now() / 1000 - 3600
  utimesSync(left, old, old)
  app.sweepMedia(60_000)
  assert.ok(!readdirSync(join(dir, 'datos', 'media')).includes('.cartel-abc123'))
  const privacy = readFileSync(new URL('../src/gate/privacy.ts', import.meta.url), 'utf8')
  assert.ok(privacy.includes("|^\\.(cartel|fotos)-/.test(f))"), '«Borrar todo» takes it too, and a photo’s export folder')
})
