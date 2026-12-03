import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { domainToUnicode } from 'node:url'
import { crc32 } from 'node:zlib'
import { language } from '../i18n/index.ts'
import { articleHeaders, safeFetch } from '../tools/netguard.ts'
import { appleGuideHeaders } from '../tools/official-docs.ts'
import { decodeEntities, lowerAscii } from '../tools/web.ts'
import { rasterKind } from './model-images.ts'
import { factsOf, NOT_WORDS, type ArticleDoc, type ArticleFacts } from './article.ts'
import { readArticleOffThread, type ArticleRead } from './article-reader.ts'

/*
 * What a link looks like before she opens it: its title, a line about it and its picture, read by the Mac so that
 * her phone never asks a third party for anything and nothing of the page ever runs.
 *
 *  - The page and its picture are fetched through the same guard as web_fetch (tools/netguard.ts): http(s) only,
 *    public addresses only, every redirect checked, a ceiling on time and size.
 *  - A picture is what its bytes say it is (JPEG, PNG, GIF or WebP; never SVG, never what a header claims), within
 *    a ceiling of bytes and pixels, and it is rebuilt from the parts that draw it: metadata, comments, colour
 *    profiles and anything after its end are left out. It is not decoded here: the app's own sandboxed web view
 *    does that, as for any picture, and it gets it from Faro's server with her token like the rest of the chat.
 *  - A page's words are outside content: plain text, without control or direction characters, cut short. They are
 *    shown to her and never returned to a model.
 *  - What was read is kept on disk for a while (a week; a failure, an hour), so showing the same link again asks
 *    nobody.
 *  - A page that is an article is read once more, in a thread of its own with a time and memory ceiling
 *    (services/article-reader.ts): who wrote it, when, and its body for Faro's reader. Its body is kept next to its
 *    preview (`.doc`) for the same week, and goes with the rest at «Borrar todo». Only cards ask for previews, so
 *    only the pages of cards are read this way, never every page the agent reads.
 */

// ── Pictures by their bytes ───────────────────────────────────────────────────────────────────────────────

export interface Raster {
  data: Buffer
  mime: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'
  width: number
  height: number
}

export const IMAGE_MAX_BYTES = 5_000_000
/** More pixels than these and the picture is not shown: decoding it would take a phone's memory (four bytes a pixel). */
const MAX_SIDE = 10_000
export const IMAGE_MAX_PIXELS = 12_000_000
/** An animation of more frames than these is not shown either. */
const MAX_FRAMES = 300

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const ascii = (b: Buffer, from: number, to: number) => b.toString('latin1', from, to)

export { rasterKind }

/** The EXIF orientation (1–8) of a JPEG's APP1 payload, or 0: the one thing in it that changes how the picture is drawn. */
function exifOrientation(p: Buffer): number {
  if (p.length < 20 || ascii(p, 0, 6) !== 'Exif\0\0') return 0
  const tiff = p.subarray(6)
  const little = ascii(tiff, 0, 2) === 'II'
  if (!little && ascii(tiff, 0, 2) !== 'MM') return 0
  const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at))
  const ifd = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4)
  if (ifd + 2 > tiff.length) return 0
  const count = Math.min(u16(ifd), 64)
  for (let n = 0; n < count; n++) {
    const at = ifd + 2 + n * 12
    if (at + 12 > tiff.length) return 0
    if (u16(at) === 0x0112 && u16(at + 2) === 3) {
      const value = u16(at + 8)
      return value >= 1 && value <= 8 ? value : 0
    }
  }
  return 0
}

/** A minimal EXIF segment that says only how the picture is turned. */
function orientationSegment(orientation: number): Buffer {
  return Buffer.from([0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
}

function cleanJpeg(b: Buffer): Raster | undefined {
  const rest: Buffer[] = []
  let jfif: Buffer | undefined
  let orientation = 0
  let width = 0
  let height = 0
  let frames = 0
  let scans = 0
  let i = 2
  while (i + 1 < b.length) {
    if (b[i] !== 0xff) return undefined
    const marker = b[i + 1]!
    if (marker === 0xff) {
      i++
      continue
    }
    if (marker === 0xd9) {
      if (!scans || !width || !height) return undefined
      // Rebuilt in order: the start, JFIF, how it is turned, then every part that draws it, and its end.
      const parts = [b.subarray(0, 2), ...(jfif ? [jfif] : []), ...(orientation > 1 ? [orientationSegment(orientation)] : []), ...rest, b.subarray(i, i + 2)]
      return { data: Buffer.concat(parts), mime: 'image/jpeg', width, height }
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2
      continue
    }
    if (i + 3 >= b.length) return undefined
    const length = b.readUInt16BE(i + 2)
    const end = i + 2 + length
    if (length < 2 || end > b.length) return undefined
    const segment = b.subarray(i, end)
    if (marker === 0xda) {
      // A scan: its header, then its data up to the next marker (a stuffed FF00 and the restart markers are data).
      let j = end
      while (j + 1 < b.length && !(b[j] === 0xff && b[j + 1] !== 0x00 && b[j + 1] !== 0xff && !(b[j + 1]! >= 0xd0 && b[j + 1]! <= 0xd7))) j++
      if (j + 1 >= b.length) return undefined
      rest.push(b.subarray(i, j))
      scans++
      i = j
      continue
    }
    if (marker >= 0xe0 && marker <= 0xef) {
      // Application data: only what a decoder needs to get the colours right. EXIF, XMP, profiles, thumbnails go.
      if (marker === 0xe0 && !jfif && ascii(segment, 4, 9) === 'JFIF\0') jfif = segment
      else if (marker === 0xee && ascii(segment, 4, 9) === 'Adobe') rest.push(segment)
      else if (marker === 0xe1 && !orientation) orientation = exifOrientation(segment.subarray(4))
    } else if (marker !== 0xfe) {
      // A frame header (every SOFn but the tables that share its range) says the size. One, before any scan: with
      // two, which size is the picture's depends on who decodes it, and the one checked here may not be that one.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (length < 8 || frames++ || scans) return undefined
        height = b.readUInt16BE(i + 5)
        width = b.readUInt16BE(i + 7)
      }
      rest.push(segment)
    }
    i = end
  }
  return undefined
}

/** The PNG chunks that draw the picture; text, time, EXIF, profiles and animation frames are left out. */
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'sBIT', 'pHYs', 'bKGD'])

function cleanPng(b: Buffer): Raster | undefined {
  const out: Buffer[] = [PNG_SIGNATURE]
  let width = 0
  let height = 0
  let data = false
  let i = 8
  while (i + 12 <= b.length) {
    const length = b.readUInt32BE(i)
    const end = i + 12 + length
    if (end > b.length) return undefined
    const type = ascii(b, i + 4, i + 8)
    if ((i === 8) !== (type === 'IHDR')) return undefined
    if (crc32(b.subarray(i + 4, i + 8 + length)) !== b.readUInt32BE(i + 8 + length)) return undefined
    if (type === 'IHDR') {
      if (length !== 13) return undefined
      width = b.readUInt32BE(i + 8)
      height = b.readUInt32BE(i + 12)
    }
    if (type === 'IDAT') data = true
    if (PNG_KEEP.has(type)) out.push(b.subarray(i, end))
    if (type === 'IEND') return data && width && height ? { data: Buffer.concat(out), mime: 'image/png', width, height } : undefined
    i = end
  }
  return undefined
}

function cleanGif(b: Buffer): Raster | undefined {
  if (b.length < 13) return undefined
  const width = b.readUInt16LE(6)
  const height = b.readUInt16LE(8)
  const table = (packed: number) => (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0)
  /** Where a run of data sub-blocks ends (after its zero-length terminator), or -1 when it never does. */
  const blocksEnd = (from: number) => {
    let j = from
    while (j < b.length) {
      const n = b[j]!
      j += 1 + n
      if (n === 0) return j <= b.length ? j : -1
    }
    return -1
  }
  let i = 13 + table(b[10]!)
  if (i > b.length) return undefined
  const out: Buffer[] = [b.subarray(0, i)]
  let frames = 0
  while (i < b.length) {
    const kind = b[i]
    if (kind === 0x3b) return frames && width && height ? { data: Buffer.concat([...out, b.subarray(i, i + 1)]), mime: 'image/gif', width, height } : undefined
    if (kind === 0x2c) {
      if (i + 10 > b.length) return undefined
      // A frame is a part of the screen its header declared, never more: its own size is what a decoder allocates.
      if (b.readUInt16LE(i + 1) + b.readUInt16LE(i + 5) > width || b.readUInt16LE(i + 3) + b.readUInt16LE(i + 7) > height) return undefined
      const end = blocksEnd(i + 10 + table(b[i + 9]!) + 1)
      if (end < 0 || frames >= MAX_FRAMES) return undefined
      out.push(b.subarray(i, end))
      frames++
      i = end
      continue
    }
    if (kind !== 0x21) return undefined
    const end = blocksEnd(i + 2)
    if (end < 0) return undefined
    // Timing and transparency, and how many times it loops, stay; comments, text and other applications' data go.
    if (b[i + 1] === 0xf9 || (b[i + 1] === 0xff && ascii(b, i + 3, i + 14) === 'NETSCAPE2.0')) out.push(b.subarray(i, end))
    i = end
  }
  return undefined
}

/** The size a WebP bitstream says it has (the one a decoder allocates), whatever the file's canvas says; undefined when it is not one. */
function bitstreamSize(id: string, body: Buffer): { width: number; height: number } | undefined {
  if (id === 'VP8 ') {
    if (body.length < 10 || body[3] !== 0x9d || body[4] !== 0x01 || body[5] !== 0x2a) return undefined
    return { width: body.readUInt16LE(6) & 0x3fff, height: body.readUInt16LE(8) & 0x3fff }
  }
  if (body.length < 5 || body[0] !== 0x2f) return undefined
  const bits = body.readUInt32LE(1)
  return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) }
}

/** An animation frame's bitstreams, each within the frame's own size, and the frame within the canvas. */
function frameFits(body: Buffer, canvas: { width: number; height: number }): boolean {
  if (body.length < 16) return false
  const frame = { width: 1 + body.readUIntLE(6, 3), height: 1 + body.readUIntLE(9, 3) }
  if (2 * body.readUIntLE(0, 3) + frame.width > canvas.width || 2 * body.readUIntLE(3, 3) + frame.height > canvas.height) return false
  for (let i = 16; i + 8 <= body.length; ) {
    const id = ascii(body, i, i + 4)
    const length = body.readUInt32LE(i + 4)
    if (i + 8 + length > body.length) return false
    if (id === 'VP8 ' || id === 'VP8L') {
      const size = bitstreamSize(id, body.subarray(i + 8, i + 8 + length))
      if (!size || size.width > frame.width || size.height > frame.height) return false
    }
    i += 8 + length + (length % 2)
  }
  return true
}

function cleanWebp(b: Buffer): Raster | undefined {
  const out: Buffer[] = []
  let width = 0
  let height = 0
  let picture = false
  let frames = 0
  let i = 12
  while (i + 8 <= b.length) {
    const id = ascii(b, i, i + 4)
    const length = b.readUInt32LE(i + 4)
    const end = i + 8 + length
    if (end > b.length) return undefined
    const body = b.subarray(i + 8, end)
    // Chunks are padded to an even size.
    const chunk = length % 2 ? Buffer.concat([b.subarray(i, end), Buffer.alloc(1)]) : b.subarray(i, end)
    if (id === 'VP8X') {
      if (length < 10) return undefined
      width = 1 + body.readUIntLE(4, 3)
      height = 1 + body.readUIntLE(7, 3)
      // The header no longer announces the profile, EXIF and XMP chunks that are left out below.
      const header = Buffer.from(chunk)
      header[8] = header[8]! & ~0x2c
      out.push(header)
    } else if (id === 'VP8 ' || id === 'VP8L') {
      // The picture's own size, never only the canvas's word for it: one picture, no bigger than its canvas.
      const size = bitstreamSize(id, body)
      if (!size || picture || (width && (size.width > width || size.height > height))) return undefined
      if (!width) ({ width, height } = size)
      picture = true
      out.push(chunk)
    } else if (id === 'ANMF') {
      if (!width || frames++ >= MAX_FRAMES || !frameFits(body, { width, height })) return undefined
      picture = true
      out.push(chunk)
    } else if (id === 'ALPH' || id === 'ANIM') out.push(chunk)
    i = end + (length % 2)
  }
  if (!picture || !width || !height) return undefined
  const chunks = Buffer.concat(out)
  const head = Buffer.alloc(12)
  head.write('RIFF', 0, 'latin1')
  head.writeUInt32LE(4 + chunks.length, 4)
  head.write('WEBP', 8, 'latin1')
  return { data: Buffer.concat([head, chunks]), mime: 'image/webp', width, height }
}

/**
 * The picture these bytes are, rebuilt from the parts that draw it, or undefined when they are not a whole JPEG,
 * PNG, GIF or WebP of a sane size (an SVG, an HTML page, a file cut short, a decompression bomb).
 */
export function cleanImage(bytes: Buffer): Raster | undefined {
  if (bytes.length > IMAGE_MAX_BYTES) return undefined
  let image: Raster | undefined
  try {
    const kind = rasterKind(bytes)
    image = kind === 'jpeg' ? cleanJpeg(bytes) : kind === 'png' ? cleanPng(bytes) : kind === 'gif' ? cleanGif(bytes) : kind === 'webp' ? cleanWebp(bytes) : undefined
  } catch {
    // A length that points outside the file: not a picture.
    return undefined
  }
  if (!image || image.width > MAX_SIDE || image.height > MAX_SIDE || image.width * image.height > IMAGE_MAX_PIXELS) return undefined
  return image
}

// ── A page's own words ────────────────────────────────────────────────────────────────────────────────────

/** A page's text as one plain line, at most `max` characters. */
export function plainLine(raw: string, max: number): string {
  const s = decodeEntities(raw.slice(0, max * 8)).replace(NOT_WORDS, ' ').replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s
}

/** The scripts a name in her phone's own letters may be written in: not one that has lookalikes of Latin letters. */
const READABLE_SCRIPTS: readonly [script: string, test: RegExp][] = [
  ['Latin', /\p{Script=Latin}/u],
  // Chinese, Japanese and Korean mix in one name legitimately (Han with kana, hangul or bopomofo).
  ['CJK', /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u],
  ['Arabic', /\p{Script=Arabic}/u],
  ['Hebrew', /\p{Script=Hebrew}/u],
  ['Thai', /\p{Script=Thai}/u],
  ['Devanagari', /\p{Script=Devanagari}/u],
]

/**
 * A Latin letter as a name really has it: a plain letter, or one with an accent on it (é, ñ, ü, ç). A letter of another
 * shape that passes for a plain one («ɡ», «ɑ», «ı», «ł») is not: «ɡoogle.com» is all Latin and is not Google.
 */
const plainLatin = (ch: string) => /^[a-z][\u0300-\u030c\u0327\u0328]*$/.test(ch.normalize('NFD'))

/** Whether every label of a host in Unicode is written in one script, and one that cannot pass for Latin letters. */
function oneReadableScript(host: string): boolean {
  return host.split('.').every((label) => {
    const letters = [...label].filter((ch) => /\p{L}/u.test(ch))
    const script = (ch: string) => {
      const found = READABLE_SCRIPTS.find(([, test]) => test.test(ch))?.[0] ?? 'other'
      return found === 'Latin' && !plainLatin(ch) ? 'other' : found
    }
    const used = new Set(letters.map(script))
    return used.size <= 1 && !used.has('other')
  })
}

/**
 * The name a link is known by: its host as the address has it, readable («www.» off). A name in other letters is shown
 * in them only when each label of it is written in one script that cannot pass for Latin (Chinese, Arabic, Thai…):
 * «аpple.com» with a Cyrillic «а», a name all in Cyrillic or Greek lookalikes, or one with a Latin letter of another
 * shape («ɡoogle.com») stays as its ASCII form («xn--pple-43d.com»), the one the address really has, as the chat's own
 * links show it (ui/src/components/markdown.ts).
 */
export function siteName(url: string): string {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '')
    const shown = domainToUnicode(host)
    return shown && shown !== host && oneReadableScript(shown) ? shown : host
  } catch {
    return ''
  }
}

/** A normal HTTPS upgrade, a tracking tag or a trailing slash can lead to the same document.
 * A different article or edition must not lend its content to the original citation. */
export function sameArticleAddress(original: string, final: string): boolean {
  if (original === final) return true
  const normalize = (url: URL) => {
    url.hash = ''
    url.pathname = url.pathname.replace(/\/+$/, '') || '/'
    for (const key of [...url.searchParams.keys()]) if (/^utm_/i.test(key)) url.searchParams.delete(key)
    url.searchParams.sort()
    return url.href
  }
  const asked = new URL(original), arrived = new URL(final)
  if (asked.protocol === 'http:' && arrived.protocol === 'https:' && !asked.port) asked.protocol = 'https:'
  const otherSection = arrived.hash && asked.hash && arrived.hash !== asked.hash
  return !otherSection && normalize(asked) === normalize(arrived)
}

export interface PageWords {
  title?: string
  description?: string
  /** Addresses of pictures the page offers for itself, the best first. */
  images: string[]
}

const TITLE_MAX = 140
const DESCRIPTION_MAX = 240
/** How much of a page is read for its preview: what describes it is in its head. */
const PAGE_READ_CHARS = 600_000
const TAG_MAX = 4000

/** Where the tag opened at `lt` closes (its «>» outside quotes), within a sane length; -1 when it does not. */
function tagEnd(html: string, lt: number): number {
  const limit = Math.min(html.length, lt + TAG_MAX)
  let quote = ''
  for (let i = lt + 1; i < limit; i++) {
    const ch = html[i]!
    if (quote) {
      if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '>') return i
  }
  return -1
}

/** A tag's attributes, the first of each name winning. One walk over its text. */
function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {}
  const blank = (ch: string | undefined) => ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r' || ch === '\f'
  let i = 0
  while (i < tag.length) {
    while (i < tag.length && (blank(tag[i]) || tag[i] === '/')) i++
    const start = i
    while (i < tag.length && !blank(tag[i]) && tag[i] !== '=' && tag[i] !== '/') i++
    const name = tag.slice(start, i).toLowerCase()
    while (i < tag.length && blank(tag[i])) i++
    if (tag[i] !== '=') {
      if (name) out[name] ??= ''
      continue
    }
    i++
    while (i < tag.length && blank(tag[i])) i++
    let value: string
    const quote = tag[i]
    if (quote === '"' || quote === "'") {
      const close = tag.indexOf(quote, i + 1)
      const end = close === -1 ? tag.length : close
      value = tag.slice(i + 1, end)
      i = end + 1
    } else {
      const from = i
      while (i < tag.length && !blank(tag[i])) i++
      value = tag.slice(from, i)
    }
    if (name) out[name] ??= value
  }
  return out
}

/**
 * Names in an address or a tag's class and id that say «this is not the picture of the page»: icons, sprites, protection
 * badges, trackers, ads. Never its alt text, which is the page's words about what is in the picture («Silicon Valley»,
 * «Operating theatre»), and the plain words only as whole names (never «operating» for «rating»).
 */
const NOT_THE_PICTURE = /sprite|logo|icon|avatar|pixel|spacer|blank|badge|emoji|button|banner|tracking|\bads?\b|1x1|applecare|warranty|(?<![a-z0-9])(?:protection|assurance|insurance|rating|stars?)(?![a-z0-9])|prime[-_]?logo|nav[-_]|transparent[-_]?pixel|grey[-_]?pixel/i
const HERO_IMG_ID = /^(?:landingimage|imgblkfront|main-image|product-image|primary-image)$/i

function absolute(raw: string | undefined, base: string): string | undefined {
  if (!raw) return undefined
  try {
    const u = new URL(decodeEntities(raw.trim()), base)
    return /^https?:$/.test(u.protocol) ? u.href : undefined
  } catch {
    return undefined
  }
}

const squash = (s: string) => s.normalize('NFD').toLowerCase().replace(/[^a-z0-9]/g, '')

/**
 * «Torre de Hércules - Wikipedia, la enciclopedia libre» → «Torre de Hércules»: a site's own name at the end of a
 * title says nothing the card's source does not already say.
 */
function withoutSite(title: string, base: string, ownName: string | undefined): string {
  const m = /^(.*\S)\s+[-|–—·]\s+(\S.*)$/.exec(title)
  if (!m) return title
  const labels = siteName(base).split('.')
  // The label that names the site: the one before its ending («wikipedia» in es.wikipedia.org, «bbc» in bbc.co.uk).
  const own = labels.at(labels.length > 2 && labels.at(-2)!.length <= 3 ? -3 : -2) ?? ''
  const tail = squash(m[2]!)
  return [squash(own), squash(ownName ?? '')].some((name) => name.length >= 3 && tail.includes(name)) ? m[1]! : title
}

/**
 * What a page says of itself (Open Graph, Twitter cards, its title and description) and the pictures it offers:
 * the ones it names for sharing, then the first pictures of its body that look like content. One walk forward over
 * its HTML: a tag is read once and the walk goes on after it, so openings that never close cost nothing.
 */
export function readPage(html: string, base: string): PageWords {
  const text = html.length > PAGE_READ_CHARS ? html.slice(0, PAGE_READ_CHARS) : html
  const lower = lowerAscii(text)
  const meta = new Map<string, string>()
  const heroImgs: string[] = []
  const inBody: string[] = []
  let shared: string | undefined
  let title: string | undefined
  let tags = 0
  let from = 0
  for (let lt = lower.indexOf('<', from); lt !== -1 && tags < 3500; lt = lower.indexOf('<', from)) {
    from = lt + 1
    const skip = ['script', 'style', 'template'].find((n) => lower.startsWith(n, lt + 1))
    if (skip || lower.startsWith('!--', lt + 1)) {
      // What these hold is not the page's markup: on to where they close, or to the end when they never do.
      const close = lower.indexOf(skip ? `</${skip}` : '-->', lt + 1)
      if (close === -1) break
      from = close + 3
      continue
    }
    const name = ['meta', 'title', 'link', 'img'].find((n) => lower.startsWith(n, lt + 1))
    if (!name || /[a-z0-9]/.test(lower[lt + 1 + name.length] ?? '')) continue
    // Counted before it is read: a run of openings that never close ends the walk instead of being read one by one.
    tags++
    const gt = tagEnd(text, lt)
    if (gt === -1) continue
    from = gt + 1
    if (name === 'title') {
      const close = lower.indexOf('</title', gt + 1)
      if (close !== -1 && title === undefined) title = text.slice(gt + 1, Math.min(close, gt + 1 + TITLE_MAX * 8))
      continue
    }
    const a = attributes(text.slice(lt + 1 + name.length, gt))
    if (name === 'meta') {
      const key = (a.property || a.name || a.itemprop || '').toLowerCase()
      if (key && a.content && !meta.has(key)) meta.set(key, a.content)
    } else if (name === 'link') {
      if (/\bimage_src\b/i.test(a.rel ?? '')) shared ??= a.href
    } else if (heroImgs.length < 2 || inBody.length < 3) {
      const dynMatch = a['data-a-dynamic-image'] ? /https?:\/\/[^"'\s\\]+/.exec(decodeEntities(a['data-a-dynamic-image'])) : null
      const hires = a['data-old-hires'] && !a['data-old-hires'].startsWith('data:') ? a['data-old-hires'] : dynMatch?.[0]
      const rawSrc = hires || (a.src && !a.src.startsWith('data:') ? a.src : a['data-src'])
      const isHero = Boolean(hires || HERO_IMG_ID.test(a.id ?? '') || (a.itemprop ?? '').toLowerCase() === 'image')
      const small = (v: string | undefined, min: number) => v !== undefined && /^\d+$/.test(v) && Number(v) < min
      const hint = `${rawSrc ?? ''} ${a.class ?? ''} ${a.id ?? ''}`
      if (rawSrc && !small(a.width, 200) && !small(a.height, 120) && !NOT_THE_PICTURE.test(hint) && !/\.svg(\?|$)/i.test(rawSrc)) {
        if (isHero && heroImgs.length < 2) heroImgs.push(rawSrc)
        else if (inBody.length < 3) inBody.push(rawSrc)
      }
    }
  }
  const first = (...keys: string[]) => keys.map((k) => meta.get(k)).find((v) => v && v.trim())
  const line = (raw: string | undefined, max: number) => (raw ? plainLine(raw, max) || undefined : undefined)
  const images = [first('og:image:secure_url'), first('og:image'), first('og:image:url'), first('twitter:image'), first('twitter:image:src'), shared, ...heroImgs, ...inBody].flatMap((raw) => absolute(raw, base) ?? [])
  const named = line(first('og:title', 'twitter:title') ?? title, TITLE_MAX)
  return {
    title: named && withoutSite(named, base, line(first('og:site_name'), TITLE_MAX)),
    description: line(first('og:description', 'twitter:description', 'description'), DESCRIPTION_MAX),
    images: [...new Set(images)].slice(0, 4),
  }
}

/** A page's bytes as text, in the encoding it declares (its header, or a `charset` in its first lines); UTF-8 otherwise. */
export function decodePage(bytes: Buffer, contentType: string): string {
  const declared = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1] ?? /charset\s*=\s*["']?([\w-]+)/i.exec(ascii(bytes, 0, Math.min(bytes.length, 2048)))?.[1]
  if (declared && !/^utf-?8$/i.test(declared)) {
    try {
      return new TextDecoder(declared).decode(bytes)
    } catch {
      // An encoding nobody knows: read as UTF-8.
    }
  }
  return new TextDecoder().decode(bytes)
}

// ── Fetching and keeping ──────────────────────────────────────────────────────────────────────────────────

export interface Preview {
  /** The address it ended at, after its redirects (the one asked for when nothing answered). */
  final: string
  /** The page answered (2xx). */
  ok: boolean
  title?: string
  description?: string
  image?: Raster
  /** What the page is, who wrote it and when, and whether Faro's reader has a body for it (services/article.ts). */
  facts?: ArticleFacts
  /** Its body, as plain blocks: what a card's quote is checked in, and what the reader shows. */
  doc?: ArticleDoc
  /** An HTML page whose article could not be read this time (its thread failed): kept for an hour, not a week. */
  unread?: true
  /** An older cached date can be shown without assigning it to publication. Recheck on access. */
  legacyArticleDates?: true
}

/** Reads a page's article off the server's thread (services/article-reader.ts), or says why not. */
export type ArticleReader = (html: string, base: string, signal: AbortSignal) => Promise<ArticleRead>

export type Fetcher = (url: string, init: RequestInit, maxBytes: number) => Promise<{ res: Response; bytes: Buffer; url: string }>

const USER_AGENT = articleHeaders['user-agent']
const FETCH_MS = 12_000
const KEEP_MS = 7 * 86_400_000
const KEEP_FAILED_MS = 3_600_000
const KEEP_ENTRIES = 300
/** What the kept previews may weigh on disk, their pictures together. */
const KEEP_BYTES = 150_000_000
const SWEEP_EVERY_MS = 6 * 3_600_000
/** …and after this many new ones, whatever the hour: a burst of links does not wait for the next sweep. */
const SWEEP_EVERY_KEPT = 40
/** A card's picture is at least this big: smaller ones are icons and tracking pixels. */
const CARD_MIN = { width: 200, height: 120 }
const ANY_SIZE = { width: 16, height: 16 }

interface Kept {
  v: 3 | 4
  at: number
  ok: boolean
  final: string
  title?: string
  description?: string
  image: boolean
  facts?: ArticleFacts
  /** Its body is in the `.doc` next to it. */
  doc?: boolean
  unread?: boolean
}

/** What a kept preview leaves on disk: its words, its picture and its article's body. */
const SUFFIXES = ['.json', '.img', '.doc']

export class LinkPreviews {
  private flying = new Map<string, Promise<Preview>>()
  private swept = 0
  private keptSince = 0
  /** Counts erasures: a fetch that began before one is not kept when it ends. */
  private era = 0
  private dir: string
  private fetch: Fetcher
  private now: () => number
  private maxBytes: number
  private readArticle: ArticleReader

  constructor(dir: string, o: { fetch?: Fetcher; now?: () => number; maxBytes?: number; read?: ArticleReader } = {}) {
    this.dir = dir
    this.fetch = o.fetch ?? safeFetch
    this.now = o.now ?? Date.now
    this.maxBytes = o.maxBytes ?? KEEP_BYTES
    this.readArticle = o.read ?? ((html, base, signal) => readArticleOffThread(html, base, { signal }))
  }

  /** A page's preview. `keep: false` (an incognito chat) reads what is kept and leaves nothing new behind. */
  page(url: string, o: { signal?: AbortSignal; keep?: boolean } = {}): Promise<Preview> {
    return this.once('page', url, o, (signal) => this.fetchPage(url, signal))
  }

  /**
   * A card's article for Faro's reader: what is kept of it, or the page read again when its body is not kept (an
   * incognito chat keeps nothing; a week is over; its thread failed last time). Undefined when the page cannot be
   * read now.
   */
  async article(url: string, o: { signal?: AbortSignal; keep?: boolean } = {}): Promise<ArticleRead | undefined> {
    const kept = this.kept(`page ${url}`)
    if (kept?.ok && !kept.legacyArticleDates && kept.facts && (kept.doc || !kept.facts.readable)) return { finalUrl: kept.final, facts: kept.facts, ...(kept.doc ? { doc: kept.doc } : {}) }
    const page = await this.once('page', url, { ...o, fresh: true }, (signal) => this.fetchPage(url, signal))
    return page.ok && page.facts ? { finalUrl: page.final, facts: page.facts, ...(page.doc ? { doc: page.doc } : {}) } : undefined
  }

  /** A picture by its address, checked and rebuilt like a card's. */
  async picture(url: string, o: { signal?: AbortSignal; keep?: boolean } = {}): Promise<Raster | undefined> {
    const read = await this.once('picture', url, o, async (signal) => {
      const image = await this.fetchImage(url, signal, ANY_SIZE)
      return { final: url, ok: !!image, image }
    })
    return read.image
  }

  private async once(kind: 'page' | 'picture', url: string, o: { signal?: AbortSignal; keep?: boolean; fresh?: boolean }, read: (signal: AbortSignal) => Promise<Preview>): Promise<Preview> {
    const key = `${kind} ${url}`
    const kept = this.kept(key)
    if (kept && !o.fresh && !kept.legacyArticleDates) return kept
    let flight = this.flying.get(key)
    if (!flight) {
      const era = this.era
      const flightSignal = AbortSignal.timeout(FETCH_MS)
      flight = read(flightSignal)
        .catch((): Preview => ({ final: url, ok: false }))
        .then((preview) => {
          // An unavailable publisher must not erase the only readable copy of an older article.
          if (kept?.legacyArticleDates && (!preview.ok || !preview.facts)) return kept
          if (o.keep !== false && !flightSignal.aborted && era === this.era) {
            // A redirect can disappear on the next opening. Keep the destination at its own address.
            const canonical = kind === 'page' && preview.ok && !sameArticleAddress(url, preview.final)
            this.keep(canonical ? 'page ' + preview.final : key, preview)
          }
          return preview
        })
        .finally(() => {
          if (this.flying.get(key) === flight) this.flying.delete(key)
        })
      this.flying.set(key, flight)
    }
    if (!o.signal) return flight
    if (o.signal.aborted) return { final: url, ok: false }
    return new Promise<Preview>((resolve) => {
      const onAbort = () => resolve({ final: url, ok: false })
      o.signal!.addEventListener('abort', onAbort, { once: true })
      flight!.then((res) => {
        o.signal!.removeEventListener('abort', onAbort)
        resolve(res)
      })
    })
  }

  private async fetchPage(url: string, signal: AbortSignal): Promise<Preview> {
    const lang = language().lang
    const { res, bytes, url: final } = await this.fetch(url, { headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml;q=0.9,image/*;q=0.6,*/*;q=0.3', 'accept-language': lang === 'es' ? 'es,en;q=0.6' : `${lang},es;q=0.6`, ...appleGuideHeaders(url) }, signal }, IMAGE_MAX_BYTES + 1)
    if (!res.ok) return { final, ok: false }
    // A link straight to a picture is its own preview.
    if (rasterKind(bytes)) return { final, ok: true, image: cleanImage(bytes) }
    const type = res.headers.get('content-type') ?? ''
    const html = decodePage(bytes, type)
    // Some fetchers return a URL without its fragment even when no redirect took place.
    const requested = new URL(url)
    const answered = new URL(final)
    if (!answered.hash && requested.hash && requested.href.split('#')[0] === answered.href) answered.hash = requested.hash
    const address = answered.href
    const words = readPage(html, address)
    // A family's general preview can depict a different variant. Read its identity before choosing any image.
    const read = !type || /html|xml/i.test(type) ? await this.readArticle(html, address, signal).catch(() => 'unread' as const) : undefined
    const product = read && read !== 'unread' && read.facts.kind === 'product' ? read.facts.product : undefined
    const listing = read && read !== 'unread' && read.facts.productListing
    const images = product ? (product.image ? [product.image] : []) : listing ? [] : words.images
    let image: Raster | undefined
    for (const candidate of images) {
      if (signal.aborted) break
      image = await this.fetchImage(candidate, signal, CARD_MIN).catch(() => undefined)
      if (image) break
    }
    const preview: Preview = { final: address, ok: true, title: words.title, description: words.description, image }
    if (read === 'unread') preview.unread = true
    else if (read) {
      preview.facts = read.facts
      if (read.doc) preview.doc = read.doc
    }
    return preview
  }

  private async fetchImage(url: string, signal: AbortSignal, min: { width: number; height: number }): Promise<Raster | undefined> {
    const { res, bytes } = await this.fetch(url, { headers: { 'user-agent': USER_AGENT, accept: 'image/webp,image/png,image/jpeg,image/gif;q=0.9,image/*;q=0.5' }, signal }, IMAGE_MAX_BYTES + 1)
    if (!res.ok) return undefined
    const image = cleanImage(bytes)
    return image && image.width >= min.width && image.height >= min.height ? image : undefined
  }

  private file(key: string, suffix: string): string {
    return join(this.dir, `${createHash('sha256').update(key).digest('hex').slice(0, 40)}${suffix}`)
  }

  private kept(key: string): Preview | undefined {
    try {
      const k = JSON.parse(readFileSync(this.file(key, '.json'), 'utf8')) as Kept
      if (typeof k.final !== 'string' || !URL.canParse(k.final) || !/^https?:\/\//i.test(k.final)) return undefined
      // One kept before articles were read (v1) is read again, once.
      if ((k.v !== 3 && k.v !== 4) || this.now() - k.at > (k.ok && !k.unread && k.facts?.kind !== 'product' ? KEEP_MS : KEEP_FAILED_MS)) return undefined
      // Older releases could store a different publisher's page at the address of a temporary redirect.
      if (key.startsWith('page ') && !sameArticleAddress(key.slice(5), k.final)) return undefined
      // What is kept is checked again as it is read: a file changed on disk is never served as a picture.
      const image = k.image ? cleanImage(readFileSync(this.file(key, '.img'))) : undefined
      const preview: Preview = { final: k.final, ok: k.ok, title: k.title, description: k.description, image }
      const facts = factsOf(k.facts)
      if (facts) preview.facts = facts
      if (k.v === 3 && (facts?.kind === 'article' || facts?.published)) preview.legacyArticleDates = true
      if (facts && k.doc) {
        const doc = JSON.parse(readFileSync(this.file(key, '.doc'), 'utf8')) as ArticleDoc
        if (doc?.v === 1 && Array.isArray(doc.blocks)) preview.doc = doc
        // A body that went missing is read again with its page.
        else if (facts.readable) return undefined
      }
      return preview
    } catch {
      return undefined
    }
  }

  private keep(key: string, p: Preview) {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      const k: Kept = { v: 4, at: this.now(), ok: p.ok, final: p.final, title: p.title, description: p.description, image: !!p.image, ...(p.facts ? { facts: p.facts } : {}), ...(p.doc ? { doc: true } : {}), ...(p.unread ? { unread: true } : {}) }
      if (p.image) writeFileSync(this.file(key, '.img'), p.image.data, { mode: 0o600 })
      if (p.doc) writeFileSync(this.file(key, '.doc'), JSON.stringify(p.doc), { mode: 0o600 })
      else rmSync(this.file(key, '.doc'), { force: true })
      writeFileSync(this.file(key, '.json'), JSON.stringify(k), { mode: 0o600 })
      if (++this.keptSince >= SWEEP_EVERY_KEPT || this.now() - this.swept > SWEEP_EVERY_MS) this.sweep()
    } catch {
      // A preview that cannot be kept is fetched again next time.
    }
  }

  /** «Borrar todo»: every kept preview goes, and what is still being fetched is not kept when it arrives. */
  erase() {
    this.era++
    this.flying.clear()
    this.swept = 0
    this.keptSince = 0
    try {
      rmSync(this.dir, { recursive: true, force: true })
    } catch {}
  }

  /** What is past its time goes, and beyond a ceiling (how many, and how much they weigh) the oldest go first. */
  sweep() {
    this.swept = this.now()
    this.keptSince = 0
    const size = (name: string) => {
      try {
        return statSync(join(this.dir, name)).size
      } catch {
        return 0
      }
    }
    let entries: { name: string; at: number }[] = []
    try {
      entries = readdirSync(this.dir).filter((n) => n.endsWith('.json')).map((name) => ({ name, at: statSync(join(this.dir, name)).mtimeMs }))
    } catch {
      return
    }
    entries.sort((a, b) => b.at - a.at)
    let bytes = 0
    for (const [i, e] of entries.entries()) {
      for (const suffix of SUFFIXES) bytes += size(e.name.replace(/\.json$/, suffix))
      if (i < KEEP_ENTRIES && bytes <= this.maxBytes && this.now() - e.at <= KEEP_MS) continue
      for (const suffix of SUFFIXES) rmSync(join(this.dir, e.name.replace(/\.json$/, suffix)), { force: true })
    }
  }
}
