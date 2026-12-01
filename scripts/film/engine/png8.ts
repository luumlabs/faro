// PNG de paleta (8 bits) y APNG, escritos a mano: para que las imágenes del README pesen poco sin depender de
// ninguna herramienta de fuera (aquí no hay pngquant ni ffmpeg). Cuantiza por corte de mediana, con un tramado
// ordenado muy leve para que los degradados no hagan bandas, y comprime con el zlib del navegador (CompressionStream).

const CRC = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const v = new DataView(out.buffer)
  v.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  v.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}
const deflate = async (raw: Uint8Array): Promise<Uint8Array> => new Uint8Array(await new Response(new Blob([raw as BlobPart]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer())
const join = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}
const SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]

export interface Palette { colors: Uint8Array; lookup: Uint8Array }

/** La paleta de un conjunto de imágenes (RGBA): corte de mediana sobre un histograma de 5 bits por canal. */
export function palette(images: Uint8ClampedArray[], max = 256): Palette {
  const n = 32768
  const count = new Uint32Array(n)
  const sum = new Float64Array(n * 3)
  for (const d of images) {
    for (let i = 0; i < d.length; i += 4) {
      const b = ((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3)
      count[b]++
      sum[b * 3] += d[i]
      sum[b * 3 + 1] += d[i + 1]
      sum[b * 3 + 2] += d[i + 2]
    }
  }
  interface Box { bins: number[]; pop: number }
  const used: number[] = []
  for (let b = 0; b < n; b++) if (count[b]) used.push(b)
  const ch = (b: number, c: number): number => (c === 0 ? b >> 10 : c === 1 ? (b >> 5) & 31 : b & 31)
  const boxes: Box[] = [{ bins: used, pop: used.reduce((s, b) => s + count[b], 0) }]
  while (boxes.length < max) {
    // parte la caja más «gorda» (gente × anchura) por su eje más largo, a la mitad de su gente
    let best = -1
    let bestScore = 0
    let axis = 0
    boxes.forEach((box, i) => {
      if (box.bins.length < 2) return
      for (let c = 0; c < 3; c++) {
        let lo = 31
        let hi = 0
        for (const b of box.bins) { const v = ch(b, c); if (v < lo) lo = v; if (v > hi) hi = v }
        // el verde pesa más (el ojo lo distingue mejor)
        const score = (hi - lo) * (c === 1 ? 1.25 : 1) * Math.sqrt(box.pop)
        if (score > bestScore) { bestScore = score; best = i; axis = c }
      }
    })
    if (best < 0) break
    const box = boxes[best]
    box.bins.sort((a, b) => ch(a, axis) - ch(b, axis))
    let acc = 0
    let cut = 0
    while (cut < box.bins.length - 1 && acc + count[box.bins[cut]] <= box.pop / 2) acc += count[box.bins[cut++]]
    cut = Math.max(1, cut)
    const left = box.bins.slice(0, cut)
    const right = box.bins.slice(cut)
    const lp = left.reduce((s, b) => s + count[b], 0)
    boxes[best] = { bins: left, pop: lp }
    boxes.push({ bins: right, pop: box.pop - lp })
  }
  const colors = new Uint8Array(boxes.length * 3)
  const lookup = new Uint8Array(n)
  boxes.forEach((box, i) => {
    let r = 0
    let g = 0
    let b2 = 0
    for (const b of box.bins) { r += sum[b * 3]; g += sum[b * 3 + 1]; b2 += sum[b * 3 + 2]; lookup[b] = i }
    colors[i * 3] = Math.round(r / box.pop)
    colors[i * 3 + 1] = Math.round(g / box.pop)
    colors[i * 3 + 2] = Math.round(b2 / box.pop)
  })
  // los colores que no salieron en la muestra van al más parecido de la paleta
  for (let b = 0; b < n; b++) {
    if (count[b]) continue
    const r = ((b >> 10) << 3) + 4
    const g = (((b >> 5) & 31) << 3) + 4
    const bl = ((b & 31) << 3) + 4
    let bi = 0
    let bd = Infinity
    for (let i = 0; i < boxes.length; i++) {
      const d = (colors[i * 3] - r) ** 2 + (colors[i * 3 + 1] - g) ** 2 * 1.4 + (colors[i * 3 + 2] - bl) ** 2
      if (d < bd) { bd = d; bi = i }
    }
    lookup[b] = bi
  }
  return { colors, lookup }
}

/** Los píxeles (RGBA) → índices de paleta, fila a fila con su byte de filtro, listos para comprimir. */
function rows(d: Uint8ClampedArray, w: number, h: number, p: Palette, dither: number, x0 = 0, y0 = 0, rw = w, rh = h): Uint8Array {
  const out = new Uint8Array((rw + 1) * rh)
  for (let y = 0; y < rh; y++) {
    const o = y * (rw + 1)
    out[o] = 0
    for (let x = 0; x < rw; x++) {
      const i = ((y0 + y) * w + x0 + x) * 4
      const t = dither ? (BAYER[((y0 + y) & 3) * 4 + ((x0 + x) & 3)] / 16 - 0.47) * dither : 0
      const r = Math.min(255, Math.max(0, d[i] + t))
      const g = Math.min(255, Math.max(0, d[i + 1] + t))
      const b = Math.min(255, Math.max(0, d[i + 2] + t))
      out[o + 1 + x] = p.lookup[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)]
    }
  }
  return out
}
function header(w: number, h: number): Uint8Array {
  const ihdr = new Uint8Array(13)
  const v = new DataView(ihdr.buffer)
  v.setUint32(0, w)
  v.setUint32(4, h)
  ihdr[8] = 8
  ihdr[9] = 3
  return chunk('IHDR', ihdr)
}

/** Una imagen RGBA → PNG de paleta. `dither`: cuánto tramado (en niveles de 0–255; 0 = ninguno). */
export async function png8(d: Uint8ClampedArray, w: number, h: number, colors = 256, dither = 6): Promise<Uint8Array> {
  const p = palette([d], colors)
  return join([SIGNATURE, header(w, h), chunk('PLTE', p.colors), chunk('IDAT', await deflate(rows(d, w, h, p, dither))), chunk('IEND', new Uint8Array(0))])
}

/**
 * Varios fotogramas RGBA del mismo tamaño → APNG en bucle, con una sola paleta. De cada fotograma solo se guarda el
 * rectángulo que cambia respecto al anterior.
 */
export async function apng8(frames: Uint8ClampedArray[], w: number, h: number, fps: number, colors = 128, dither = 5): Promise<Uint8Array> {
  const p = palette(frames.filter((_, i) => i % 3 === 0), colors)
  const parts: Uint8Array[] = [SIGNATURE, header(w, h)]
  const actl = new Uint8Array(8)
  new DataView(actl.buffer).setUint32(0, frames.length)
  parts.push(chunk('acTL', actl), chunk('PLTE', p.colors))
  let seq = 0
  let prev: Uint8Array | null = null
  for (const [k, f] of frames.entries()) {
    const idx = rows(f, w, h, p, dither)
    // el rectángulo que cambia (en el primero, todo)
    let x0 = 0
    let y0 = 0
    let x1 = w - 1
    let y1 = h - 1
    if (prev) {
      x0 = w; y0 = h; x1 = -1; y1 = -1
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (idx[y * (w + 1) + 1 + x] !== prev[y * (w + 1) + 1 + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y }
      if (x1 < 0) { x0 = 0; y0 = 0; x1 = 0; y1 = 0 }
    }
    const rw = x1 - x0 + 1
    const rh = y1 - y0 + 1
    const sub = new Uint8Array((rw + 1) * rh)
    for (let y = 0; y < rh; y++) sub.set(idx.subarray((y0 + y) * (w + 1) + 1 + x0, (y0 + y) * (w + 1) + 1 + x0 + rw), y * (rw + 1) + 1)
    const fctl = new Uint8Array(26)
    const v = new DataView(fctl.buffer)
    v.setUint32(0, seq++)
    v.setUint32(4, rw)
    v.setUint32(8, rh)
    v.setUint32(12, x0)
    v.setUint32(16, y0)
    v.setUint16(20, 1)
    v.setUint16(22, fps)
    fctl[24] = 0
    fctl[25] = 0
    parts.push(chunk('fcTL', fctl))
    const z = await deflate(sub)
    if (k === 0) parts.push(chunk('IDAT', z))
    else {
      const fd = new Uint8Array(4 + z.length)
      new DataView(fd.buffer).setUint32(0, seq++)
      fd.set(z, 4)
      parts.push(chunk('fdAT', fd))
    }
    prev = idx
  }
  parts.push(chunk('IEND', new Uint8Array(0)))
  return join(parts)
}
