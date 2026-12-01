import { pictureAsJpeg } from './picture-fit.ts'
import { modelReady, rasterKind, rasterSize } from './raster-format.ts'
export { MODEL_IMAGE_MAX_BYTES, MODEL_IMAGE_MAX_SIDE, modelReady, rasterKind, rasterSize } from './raster-format.ts'

/*
 * A picture a tool returns (a connector, a plugin) is shown to the model as it came, when every provider takes it:
 * JPEG, PNG, GIF or WebP, by its own bytes, of at most 5 MB of base64 (MODEL_IMAGE_MAX_BYTES) and 8000 px a side
 * (Anthropic's limits, the strictest).
 * Anything else would make the provider refuse every later request of the chat (it is replayed until a summary):
 *   - another picture (HEIC, TIFF, BMP, one too big) is redrawn with the base’s image converter, as a JPEG of at most 4096 px;
 *   - an SVG is not drawn (it can name files and addresses to fetch), and what cannot be redrawn is left out, and
 *     the model is told so.
 */

const isSvg = (data: Buffer, mime: string) => /svg/i.test(mime) || /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!doctype svg[^>]*>\s*)?<svg[\s>]/i.test(data.subarray(0, 4096).toString('utf8'))

/** A tool's picture as the model can be shown it, or why it is left out. */
export async function forModel(data: Buffer, mime: string): Promise<{ data: Buffer; mime: string } | { left: string }> {
  const ready = modelReady(data)
  if (ready) return ready
  const what = rasterKind(data) ? `${(data.length / 1_000_000).toFixed(1)} MB` : mime || 'tipo desconocido'
  if (isSvg(data, mime)) return { left: 'SVG' }
  const fits = (bytes: Buffer) => {
    const size = rasterSize(bytes)
    return !!modelReady(bytes) && !!size && Math.max(size.width, size.height) <= 4096
  }
  const sides = rasterKind(data) ? [4096, 2048, 1280] : [undefined, 4096, 2048, 1280]
  const redrawn = await pictureAsJpeg(data, fits, undefined, sides)
  const again = redrawn && modelReady(redrawn)
  return again || { left: what }
}
