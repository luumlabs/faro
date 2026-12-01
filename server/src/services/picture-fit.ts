import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { MODEL_IMAGE_MAX_BYTES, MODEL_IMAGE_MAX_SIDE, rasterKind, rasterSize } from './raster-format.ts'
import { convertedPicture } from './shared-media.ts'

/*
 * A picture she attaches, as the models take it. Providers read JPEG, PNG, GIF and WebP (not HEIC, which an iPhone's
 * camera or an AirDrop brings), and some refuse any picture over about 5 MB. So a HEIC photo becomes a JPEG and a
 * picture over PICTURE_MAX_BYTES is shrunk once, here, when it arrives, instead of failing every later turn of the chat.
 * macOS uses sips and Linux uses libvips. An unreadable picture stays available in its original form.
 */

/** Above this, a picture is shrunk (Anthropic refuses over 5 MB of base64: about 3,9 MB of picture). */
export const PICTURE_MAX_BYTES = MODEL_IMAGE_MAX_BYTES
export type Picture = { data: Buffer; mime: string }
export type Convert = (input: string, output: string, side: number | undefined) => Promise<void>

function systemConverter(data: Buffer): Convert | undefined {
  const linux = process.platform === 'linux'
  if (!linux && process.platform !== 'darwin') return undefined
  // libvips also has document loaders. Only pass recognized raster images to the Linux decoder.
  if (linux && !rasterKind(data) && !['heic', 'tiff', 'bmp'].some(ext => convertedPicture(ext, data))) return undefined
  return (input, output, side) => new Promise((resolve, reject) => {
    const size = side ?? MODEL_IMAGE_MAX_SIDE
    const args = linux
      ? ['--size', `${size}x${size}>`, '--output', `${output}[Q=85,strip]`, input]
      : ['-s', 'format', 'jpeg', '-s', 'formatOptions', '85', ...(side ? ['-Z', String(side)] : []), input, '--out', output]
    execFile(linux ? '/usr/bin/vipsthumbnail' : '/usr/bin/sips', args, {
      timeout: 30_000, env: { PATH: '/usr/bin:/bin', TMPDIR: dirname(input), VIPS_CONCURRENCY: '2' },
    }, error => error ? reject(error) : resolve())
  })
}

// ImageIO can report success after writing only a JPEG header when a decoder is unavailable.
function decodedJpegSize(data: Buffer) {
  if (rasterKind(data) !== 'jpeg' || data.readUInt16BE(data.length - 2) !== 0xffd9) return undefined
  const size = rasterSize(data)
  return size?.width && size.height && data.includes(Buffer.from([0xff, 0xda])) ? size : undefined
}

/** The same picture in a form every provider takes: HEIC → JPEG; over PICTURE_MAX_BYTES → a JPEG of at most 2048 px (1280 px if that is still big). */
export async function fitPicture(picture: Picture, convert?: Convert): Promise<Picture> {
  const heic = picture.mime === 'image/heic' || picture.mime === 'image/heif'
  const size = rasterSize(picture.data)
  const tooWide = size && Math.max(size.width, size.height) > MODEL_IMAGE_MAX_SIDE
  if (!heic && !tooWide && picture.data.length <= PICTURE_MAX_BYTES) return picture
  const render = convert ?? systemConverter(picture.data)
  if (!render) return picture
  // A folder of its own, named at random and private to this process: no predictable path to swap.
  const dir = await mkdtemp(join(tmpdir(), 'faro-picture-')).catch(() => undefined)
  if (!dir) return picture
  try {
    const input = join(dir, 'in')
    const output = join(dir, 'out.jpg')
    await writeFile(input, picture.data, { mode: 0o600 })
    let best: Picture | undefined
    for (const side of heic && !tooWide && picture.data.length <= PICTURE_MAX_BYTES ? [undefined, 2048, 1280] : [2048, 1280]) {
      await render(input, output, side)
      const data = await readFile(output)
      const size = decodedJpegSize(data)
      if (!size) continue
      best = { data, mime: 'image/jpeg' }
      if (data.length <= PICTURE_MAX_BYTES && Math.max(size.width, size.height) <= MODEL_IMAGE_MAX_SIDE) break
    }
    // Never worse than what she sent: a conversion that came out bigger and was not needed for the format is dropped.
    return best && (heic || tooWide || best.data.length < picture.data.length) ? best : picture
  } catch {
    return picture
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * Convert a photo for chat at each requested size until it fits. A missing system converter or unreadable
 * image returns undefined. The original bytes are decoded from a temporary directory owned by this process.
 */
export async function pictureAsJpeg(data: Buffer, fits: (jpeg: Buffer) => boolean, convert?: Convert, sides: (number | undefined)[] = [undefined, 3072, 2048]): Promise<Buffer | undefined> {
  const render = convert ?? systemConverter(data)
  if (!render) return undefined
  const dir = await mkdtemp(join(tmpdir(), 'faro-picture-')).catch(() => undefined)
  if (!dir) return undefined
  try {
    const input = join(dir, 'in')
    const output = join(dir, 'out.jpg')
    await writeFile(input, data, { mode: 0o600 })
    for (const side of sides) {
      await render(input, output, side)
      const jpeg = await readFile(output)
      if (decodedJpegSize(jpeg) && fits(jpeg)) return jpeg
    }
    return undefined
  } catch {
    return undefined
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}
