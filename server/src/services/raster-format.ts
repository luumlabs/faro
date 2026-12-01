/**
 * Anthropic's 5 MiB is measured on the base64 that is sent, which is a third bigger than the picture: the largest
 * picture whose base64 still fits (4 characters per 3 bytes). A 4.4 MB PNG is over it, and would be refused every turn.
 */
export const MODEL_IMAGE_MAX_BYTES = Math.floor(5_242_880 / 4) * 3
export const MODEL_IMAGE_MAX_SIDE = 8000

const MIME = { jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' } as const
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** The picture format the first bytes are, whatever its address or its header say. */
export function rasterKind(b: Buffer): 'jpeg' | 'png' | 'gif' | 'webp' | undefined {
  const ascii = (from: number, to: number) => b.toString('latin1', from, to)
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg'
  if (b.length >= 8 && b.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png'
  if (b.length >= 6 && /^GIF8[79]a$/.test(ascii(0, 6))) return 'gif'
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp'
  return undefined
}

/** Width and height a raster says it has, or undefined when its header cannot be read. */
export function rasterSize(b: Buffer): { width: number; height: number } | undefined {
  try {
    const kind = rasterKind(b)
    if (kind === 'png') return b.length >= 24 ? { width: b.readUInt32BE(16), height: b.readUInt32BE(20) } : undefined
    if (kind === 'gif') return b.length >= 10 ? { width: b.readUInt16LE(6), height: b.readUInt16LE(8) } : undefined
    if (kind === 'webp') {
      const id = b.toString('latin1', 12, 16)
      if (id === 'VP8X' && b.length >= 30) return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) }
      if (id === 'VP8 ' && b.length >= 30) return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff }
      if (id === 'VP8L' && b.length >= 25) {
        const bits = b.readUInt32LE(21)
        return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) }
      }
      return undefined
    }
    if (kind === 'jpeg') {
      // The first frame header (SOF0–SOF15, except DHT, JPG and DAC) holds the size.
      for (let i = 2; i + 9 < b.length; ) {
        if (b[i] !== 0xff) return undefined
        const marker = b[i + 1]!
        if (marker === 0xff) {
          i++
          continue
        }
        if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
          i += 2
          continue
        }
        const length = b.readUInt16BE(i + 2)
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) }
        if (marker === 0xda || length < 2) return undefined
        i += 2 + length
      }
    }
  } catch {}
  return undefined
}

/** The picture as every provider takes it, with the type its bytes are; undefined when it is not one. */
export function modelReady(data: Buffer): { data: Buffer; mime: string } | undefined {
  const kind = rasterKind(data)
  if (!kind || data.length > MODEL_IMAGE_MAX_BYTES) return undefined
  // A header this cannot read is not a reason to leave the picture out: only a size known to be too big is.
  const size = rasterSize(data)
  if (size && (size.width > MODEL_IMAGE_MAX_SIDE || size.height > MODEL_IMAGE_MAX_SIDE)) return undefined
  return { data, mime: MIME[kind] }
}
