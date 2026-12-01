import { randomBytes } from 'node:crypto'
import { crc32, deflateSync } from 'node:zlib'

/* Pictures for tests, made here by their bytes: a PNG of any size that Faro's own checks accept (invented, nothing real in it). */

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function chunk(type: string, data: Buffer): Buffer {
  const named = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const sum = Buffer.alloc(4)
  sum.writeUInt32BE(crc32(named))
  return Buffer.concat([length, named, sum])
}

/** A PNG `width` × `height`. `noise`: bytes that do not compress (a big file from few pixels). `comment` / `tail`: what a clean copy must drop. */
export function png(width: number, height: number, o: { noise?: boolean; comment?: string; tail?: Buffer } = {}): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const stride = 1 + width * 3
  const rows = o.noise ? randomBytes(height * stride) : Buffer.alloc(height * stride, 0x80)
  for (let y = 0; y < height; y++) rows[y * stride] = 0
  const extra = o.comment ? [chunk('tEXt', Buffer.from(`Comment\0${o.comment}`, 'latin1'))] : []
  return Buffer.concat([SIGNATURE, chunk('IHDR', header), ...extra, chunk('IDAT', deflateSync(rows, { level: o.noise ? 0 : 6 })), chunk('IEND', Buffer.alloc(0)), o.tail ?? Buffer.alloc(0)])
}
