// GIF animado (GIF89a), escrito a mano como png8.ts: aquí no hay ffmpeg, gifski ni gifsicle, y el corto se basta solo.
// Para que pese poco y no parpadee:
//  · una sola paleta para todos los fotogramas (png8.ts `palette`, con uno de cada seis), con el índice 0 libre para
//    la transparencia;
//  · tramado ORDENADO (Bayer 8×8), no por difusión de error: el mismo píxel recibe siempre el mismo índice, así que lo
//    que no se mueve no titila de un fotograma a otro;
//  · cada fotograma guarda solo el rectángulo que cambia, con lo que no cambia transparente (se queda lo de debajo);
//  · LZW con la tabla de códigos que vuelve a empezar al llegar a 4096, y el bucle de NETSCAPE2.0.
import { palette, type Palette } from './png8.ts'

/** La matriz de Bayer 8×8, en umbrales de -0,5 a 0,5. */
const BAYER8 = (() => {
  const m = new Float32Array(64)
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 8; x++) {
      let v = 0
      for (let bit = 0, xx = x, yy = y ^ x; bit < 3; bit++, xx >>= 1, yy >>= 1) v = (v << 2) | ((yy & 1) << 1) | (xx & 1)
      m[y * 8 + x] = (v + 0.5) / 64 - 0.5
    }
  return m
})()

/** Los píxeles RGBA → índices de la paleta (desplazados en uno: el 0 es el transparente). */
function indexed(d: Uint8ClampedArray, w: number, h: number, p: Palette, dither: number): Uint8Array {
  const out = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const t = BAYER8[(y & 7) * 8 + (x & 7)] * dither
      const r = Math.min(255, Math.max(0, d[i] + t))
      const g = Math.min(255, Math.max(0, d[i + 1] + t))
      const b = Math.min(255, Math.max(0, d[i + 2] + t))
      out[y * w + x] = 1 + p.lookup[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)]
    }
  }
  return out
}

/** Bytes que crecen sin copiar en cada paso. */
class Bytes {
  buf = new Uint8Array(1 << 16)
  n = 0
  push(...v: number[]): void {
    for (const b of v) this.byte(b)
  }
  byte(b: number): void {
    if (this.n === this.buf.length) {
      const next = new Uint8Array(this.buf.length * 2)
      next.set(this.buf)
      this.buf = next
    }
    this.buf[this.n++] = b
  }
  word(v: number): void {
    this.byte(v & 255)
    this.byte((v >> 8) & 255)
  }
  bytes(v: Uint8Array): void {
    for (const b of v) this.byte(b)
  }
  done(): Uint8Array {
    return this.buf.slice(0, this.n)
  }
}

// el diccionario de LZW: (prefijo, siguiente índice) → código, con una «generación» para vaciarlo sin borrarlo
const dict = new Int32Array(4096 * 256)
let gen = 0

/** LZW de GIF: códigos de anchura variable, empaquetados en bloques de 255 bytes. */
function lzw(out: Bytes, pixels: Uint8Array, minCode: number): void {
  out.byte(minCode)
  const clear = 1 << minCode
  const end = clear + 1
  if (++gen >= 1 << 19) {
    dict.fill(0)
    gen = 1
  }
  let next = end + 1
  let width = minCode + 1
  let acc = 0
  let bits = 0
  const block = new Uint8Array(255)
  let used = 0
  const flushByte = (b: number): void => {
    block[used++] = b
    if (used === 255) {
      out.byte(255)
      out.bytes(block)
      used = 0
    }
  }
  const emit = (code: number): void => {
    acc |= code << bits
    bits += width
    while (bits >= 8) {
      flushByte(acc & 255)
      acc >>>= 8
      bits -= 8
    }
  }
  emit(clear)
  if (!pixels.length) {
    emit(end)
  } else {
    let prefix = pixels[0]
    for (let i = 1; i < pixels.length; i++) {
      const k = pixels[i]
      const key = (prefix << 8) | k
      const hit = dict[key]
      if (hit >>> 12 === gen) {
        prefix = hit & 4095
        continue
      }
      emit(prefix)
      if (next < 4096) {
        dict[key] = (gen << 12) | next
        next++
        if (next > 1 << width && width < 12) width++
      } else {
        // la tabla está llena: se vuelve a empezar
        emit(clear)
        if (++gen >= 1 << 19) {
          dict.fill(0)
          gen = 1
        }
        next = end + 1
        width = minCode + 1
      }
      prefix = k
    }
    emit(prefix)
    emit(end)
  }
  if (bits > 0) flushByte(acc & 255)
  if (used) {
    out.byte(used)
    out.bytes(block.subarray(0, used))
  }
  out.byte(0)
}

export interface GifOptions {
  /** Centésimas de segundo entre fotograma y fotograma (10 fps → 10; 12,5 fps → 8). */
  delay: number
  /** Colores de la paleta (sin contar el transparente): 255 como mucho. */
  colors?: number
  /** Cuánto tramado, en niveles de 0–255. */
  dither?: number
}

/** Fotogramas RGBA del mismo tamaño → GIF animado en bucle. */
export function gif8(frames: Uint8ClampedArray[], w: number, h: number, o: GifOptions): Uint8Array {
  const colors = Math.min(255, o.colors ?? 128)
  const p = palette(frames.filter((_, i) => i % 6 === 0), colors)
  const count = p.colors.length / 3 + 1
  let depth = 1
  while (1 << depth < count) depth++
  const out = new Bytes()
  for (const c of 'GIF89a') out.byte(c.charCodeAt(0))
  out.word(w)
  out.word(h)
  // con paleta global de 2^depth colores
  out.byte(0x80 | ((depth - 1) << 4) | (depth - 1))
  out.byte(0)
  out.byte(0)
  const table = new Uint8Array((1 << depth) * 3)
  table.set(p.colors, 3)
  out.bytes(table)
  // en bucle, para siempre
  out.push(0x21, 0xff, 11)
  for (const c of 'NETSCAPE2.0') out.byte(c.charCodeAt(0))
  out.push(3, 1, 0, 0, 0)
  let prev: Uint8Array | null = null
  const minCode = Math.max(2, depth)
  for (const f of frames) {
    const idx = indexed(f, w, h, p, o.dither ?? 10)
    // el rectángulo que cambia (en el primero, todo); lo que no cambia dentro de él, transparente
    let x0 = 0
    let y0 = 0
    let x1 = w - 1
    let y1 = h - 1
    if (prev) {
      x0 = w
      y0 = h
      x1 = -1
      y1 = -1
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++)
          if (idx[y * w + x] !== prev[y * w + x]) {
            if (x < x0) x0 = x
            if (x > x1) x1 = x
            if (y < y0) y0 = y
            if (y > y1) y1 = y
          }
      if (x1 < 0) {
        x0 = 0
        y0 = 0
        x1 = 0
        y1 = 0
      }
    }
    const rw = x1 - x0 + 1
    const rh = y1 - y0 + 1
    const sub = new Uint8Array(rw * rh)
    for (let y = 0; y < rh; y++)
      for (let x = 0; x < rw; x++) {
        const v = idx[(y0 + y) * w + x0 + x]
        sub[y * rw + x] = prev && prev[(y0 + y) * w + x0 + x] === v ? 0 : v
      }
    // control: no se deshace (se queda debajo), con transparente, y su espera
    out.push(0x21, 0xf9, 4, (1 << 2) | 1)
    out.word(o.delay)
    out.push(0, 0)
    out.byte(0x2c)
    out.word(x0)
    out.word(y0)
    out.word(rw)
    out.word(rh)
    out.byte(0)
    lzw(out, sub, minCode)
    prev = idx
  }
  out.byte(0x3b)
  return out.done()
}
