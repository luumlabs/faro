import { fstatSync, readSync } from 'node:fs'

/*
 * Videos, sounds and photos of the Mac that Faro hands her in the chat (tools/visual-media.ts): which ones, told by
 * their first bytes and never by their name alone, and what a card says of them (how long a video or a sound lasts).
 *
 * A video or a sound is kept as it is and served with its own type, so her phone plays it in the chat (api/http.ts
 * GET /api/files/:id). A photo the chat cannot show as it is (an iPhone's HEIC, a TIFF, a BMP) becomes a JPEG first
 * (services/picture-fit.ts pictureAsJpeg).
 */

export type MediaKind = 'video' | 'audio'

const ascii = (b: Buffer, from: number, to: number) => (b.length >= to ? b.toString('latin1', from, to) : '')

/** ISO media brands of still pictures (HEIC, AVIF, a camera's raw): an ISO file of these is a photo, not a video. */
const STILL_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1', 'avif', 'avis', 'crx '])

/** An ISO media file (MP4, M4V, M4A, MOV of today): an `ftyp` box first, of a brand that moves. */
function isoMedia(head: Buffer): boolean {
  if (ascii(head, 4, 8) !== 'ftyp' || head.readUInt32BE(0) < 12) return false
  return !STILL_BRANDS.has(ascii(head, 8, 12))
}

/** A QuickTime movie: an ISO one, or an older one that starts straight with its boxes. */
function quickTime(head: Buffer): boolean {
  if (isoMedia(head)) return true
  return head.length >= 8 && head.readUInt32BE(0) >= 8 && ['moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(ascii(head, 4, 8))
}

/** A WebM: the EBML header, of the «webm» kind (a Matroska file of another kind is not). */
function webm(head: Buffer): boolean {
  return head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3 && head.subarray(0, 64).includes('webm')
}

/** An MP3: its ID3 tag, or the header of a layer III frame (sync, a known version, a bitrate and a rate). */
function mpegAudio(head: Buffer): boolean {
  if (ascii(head, 0, 3) === 'ID3') return head[3]! >= 2 && head[3]! <= 4
  if (head.length < 4 || head[0] !== 0xff || (head[1]! & 0xe0) !== 0xe0) return false
  const version = (head[1]! >> 3) & 3
  const layer = (head[1]! >> 1) & 3
  const bitrate = head[2]! >> 4
  const rate = (head[2]! >> 2) & 3
  return version !== 1 && layer === 1 && bitrate !== 0 && bitrate !== 15 && rate !== 3
}

/** A WAV: a RIFF file of the WAVE kind. */
function wave(head: Buffer): boolean {
  return ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 12) === 'WAVE'
}

/** Raw AAC: an ADTS frame header (sync, layer 0). */
function adts(head: Buffer): boolean {
  return head.length >= 7 && head[0] === 0xff && (head[1]! & 0xf6) === 0xf0
}

/** By extension: what a video or a sound must be inside, and the type it is served as. */
const MEDIA: Record<string, { kind: MediaKind; mime: string; is: (head: Buffer) => boolean }> = {
  mp4: { kind: 'video', mime: 'video/mp4', is: isoMedia },
  m4v: { kind: 'video', mime: 'video/mp4', is: isoMedia },
  mov: { kind: 'video', mime: 'video/quicktime', is: quickTime },
  webm: { kind: 'video', mime: 'video/webm', is: webm },
  m4a: { kind: 'audio', mime: 'audio/mp4', is: isoMedia },
  mp3: { kind: 'audio', mime: 'audio/mpeg', is: mpegAudio },
  wav: { kind: 'audio', mime: 'audio/wav', is: wave },
  aac: { kind: 'audio', mime: 'audio/aac', is: adts },
}

/** Every type a video or a sound is served as: anything else Faro hands her is served as plain bytes. */
export const MEDIA_TYPES = new Set(Object.values(MEDIA).map((m) => m.mime))

/** A video or a sound by its extension (what its bytes must then be), or undefined. */
export function mediaByExt(ext: string): { kind: MediaKind; mime: string; is: (head: Buffer) => boolean } | undefined {
  return Object.hasOwn(MEDIA, ext) ? MEDIA[ext] : undefined
}

/** The photo kinds the chat shows once the Mac made them a JPEG, by extension and checked against their first bytes. */
const CONVERTED: Record<string, (head: Buffer) => boolean> = {
  heic: (h) => ascii(h, 4, 8) === 'ftyp' && STILL_BRANDS.has(ascii(h, 8, 12)),
  heif: (h) => ascii(h, 4, 8) === 'ftyp' && STILL_BRANDS.has(ascii(h, 8, 12)),
  tif: (h) => ascii(h, 0, 4) === 'II*\0' || ascii(h, 0, 4) === 'MM\0*',
  tiff: (h) => ascii(h, 0, 4) === 'II*\0' || ascii(h, 0, 4) === 'MM\0*',
  bmp: (h) => ascii(h, 0, 2) === 'BM' && h.length >= 26,
}

/** Whether a file named `ext` is a photo the chat shows once it is a JPEG; `head` (its first bytes) says it really is one. */
export function convertedPicture(ext: string, head?: Buffer): boolean {
  return Object.hasOwn(CONVERTED, ext) && (!head || CONVERTED[ext]!(head))
}

/** `length` bytes of an open file from `at` (fewer at its end). */
function readAt(fd: number, at: number, length: number): Buffer {
  const out = Buffer.alloc(length)
  return out.subarray(0, readSync(fd, out, 0, length, at))
}

/** The first bytes of an open file: what its kind is told by. */
export function headOf(fd: number, length = 65_536): Buffer {
  return readAt(fd, 0, length)
}

/** An ISO file's boxes, from `from` to `to`, as their type and where their contents are; at most `max` of them. */
function* boxes(fd: number, from: number, to: number, max = 4096): Generator<{ type: string; start: number; end: number }> {
  let at = from
  for (let n = 0; n < max && at + 8 <= to; n++) {
    const h = readAt(fd, at, 16)
    if (h.length < 8) return
    let size = h.readUInt32BE(0)
    let header = 8
    if (size === 1) {
      if (h.length < 16) return
      size = Number(h.readBigUInt64BE(8))
      header = 16
    } else if (size === 0) size = to - at
    if (size < header || at + size > to) return
    yield { type: ascii(h, 4, 8), start: at + header, end: at + size }
    at += size
  }
}

/** How long an ISO video or sound lasts, in seconds, from its movie header (moov › mvhd). */
function isoDuration(fd: number, size: number): number | undefined {
  for (const box of boxes(fd, 0, size)) {
    if (box.type !== 'moov') continue
    for (const inner of boxes(fd, box.start, box.end)) {
      if (inner.type !== 'mvhd') continue
      const h = readAt(fd, inner.start, 32)
      if (h.length < 20) return undefined
      const long = h[0] === 1
      if (long && h.length < 32) return undefined
      const scale = h.readUInt32BE(long ? 20 : 12)
      const length = long ? Number(h.readBigUInt64BE(24)) : h.readUInt32BE(16)
      // All ones: the length is not known.
      return scale && length && length !== 0xffffffff ? length / scale : undefined
    }
    return undefined
  }
  return undefined
}

/** How long a WAV lasts, in seconds: its data's size over its bytes a second. */
function waveDuration(fd: number, size: number): number | undefined {
  let rate = 0
  let at = 12
  for (let n = 0; n < 64 && at + 8 <= size; n++) {
    const h = readAt(fd, at, 20)
    if (h.length < 8) return undefined
    const type = ascii(h, 0, 4)
    const length = h.readUInt32LE(4)
    if (type === 'fmt ' && h.length >= 20) rate = h.readUInt32LE(16)
    if (type === 'data') return rate ? length / rate : undefined
    at += 8 + length + (length % 2)
  }
  return undefined
}

/**
 * How long a video or a sound lasts, in seconds (to the tenth), read from its own headers in the open file `fd`;
 * undefined where its kind does not say it up front (an MP3, a WebM, raw AAC: her phone's player finds it out when it
 * plays).
 */
export function mediaDuration(fd: number, ext: string): number | undefined {
  try {
    const size = fstatSync(fd).size
    const seconds = ext === 'wav' ? waveDuration(fd, size) : ['mp4', 'm4v', 'mov', 'm4a'].includes(ext) ? isoDuration(fd, size) : undefined
    return seconds && Number.isFinite(seconds) && seconds > 0 && seconds < 1e7 ? Math.round(seconds * 10) / 10 : undefined
  } catch {
    return undefined
  }
}
