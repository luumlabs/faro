// Las imágenes del README, hechas con lo mismo que el corto: el mejor fotograma (sin rótulo), las capturas de la Mac
// reducidas y los tres iPhone lado a lado. Todas en PNG de paleta (engine/png8.ts) para que pesen poco. Se escriben en
// work/media-<idioma>/ con los nombres que espera el README; de ahí se copian a mano a .github/media/ (las de inglés,
// que es el idioma del README principal) y a .github/media/es/ (las de español).
// También los GIF de cada momento (--clips → media-<idioma>/tour/), el de la cabecera (--hero-gif), los tres botones
// dibujados (--buttons) y la imagen para compartir el repositorio (--social).
import { vt } from './compositor/bridge.ts'
import { BARS, DAY, FPS, H, NIGHT, W, wobble, type Pt, type Tokens } from './engine/core.ts'
import { beam, boat, lampOf, lighthouse } from './engine/ink.ts'
import { blob, ellipsePts, finish, paperOver, pen, SANS, SERIF, sheet, title, wash } from './engine/paint.ts'
import { gif8 } from './engine/gif8.ts'
import { apng8, png8 } from './engine/png8.ts'
import { drawFilm, setCaptions } from './film.ts'
import { drawBeat, lockCamera, LOCKED_PHONE, lockedFrame, paperBackdrop, phoneBox, phoneWith, shotImage } from './scenes/app.ts'
import { drawLoop } from './scenes/close.ts'
import { drawSea, lockSeaCamera } from './scenes/sea.ts'
import { WORDS, type Lang } from './text.ts'
import { BEATS, type BeatId } from './timing.ts'

type Loader = (path: string) => Promise<Response>
const kb = (n: number): number => Math.round(n / 1000)

/** Reduce una imagen a `w` de ancho y la codifica; si pesa más de `limit`, prueba con menos colores y menos ancho. */
async function fit(src: CanvasImageSource, sw: number, sh: number, widths: number[], limit: number, colorSteps = [256, 192, 128]): Promise<{ png: Uint8Array; w: number; colors: number }> {
  let last: { png: Uint8Array; w: number; colors: number } | null = null
  for (const w of widths) {
    const h = Math.round((w * sh) / sw)
    const s = sheet(w, h)
    s.ctx.imageSmoothingQuality = 'high'
    s.ctx.drawImage(src, 0, 0, w, h)
    const data = s.ctx.getImageData(0, 0, w, h).data
    for (const colors of colorSteps) {
      const png = await png8(data, w, h, colors, 5)
      last = { png, w, colors }
      if (png.length <= limit) return last
    }
  }
  return last!
}

export async function makeMedia(lang: Lang, load: Loader, hero: number, loop: boolean): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const dir = `media-${lang}`
  const save = async (name: string, r: { png: Uint8Array; w: number; colors: number }): Promise<void> => {
    await vt.write(`${dir}/${name}`, r.png)
    out[name] = `${kb(r.png.length)} KB · ${r.w} px · ${r.colors} colores`
  }
  // el mejor fotograma, sin rótulo
  const { canvas, ctx } = sheet(W, H)
  setCaptions(false)
  drawFilm(ctx, hero, Math.round(hero * FPS))
  setCaptions(true)
  await save('hero.png', await fit(canvas, W, H, [1600], 590_000, [256, 200, 160, 128, 96]))
  // las capturas de la Mac (1280×800 a doble densidad → lo más anchas que quepan en 340 KB); la Bitácora y el modelo,
  // también de noche (para el <picture> del README)
  const shots: [string, string][] = [
    ['bitacora.png', 'bitacora-b'], ['bitacora-noche.png', 'bitacora-noche'], ['correo.png', 'correo'], ['recuerda.png', 'regalo-b'],
    ['cofre.png', 'cofre'], ['ajustes.png', 'ajustes'], ['modelo.png', 'modelo'], ['modelo-noche.png', 'modelo-noche'],
  ]
  for (const [name, from] of shots) {
    const file = await load(`readme-${lang}/${from}.png`)
    if (!file.ok) {
      out[name] = `falta la captura ${from} (shots.ts --readme --lang ${lang})`
      continue
    }
    const img = await createImageBitmap(await file.blob())
    await save(name, await fit(img, img.width, img.height, [1600, 1440, 1280], 340_000))
  }
  // tres pantallas del iPhone, lado a lado, sobre el papel de la app
  const PW = 1760
  const PH = 1180
  const comp = sheet(PW, PH)
  comp.ctx.drawImage(paperBackdrop(), 0, 0, W, H, 0, 0, PW, PH)
  const names = ['ph-bitacora', 'ph-regalo', 'ph-finanzas']
  for (const [i, n] of names.entries()) {
    const img = await createImageBitmap(await (await load(`readme-${lang}/${n}.png`)).blob())
    phoneWith(comp.ctx, phoneBox(1.18, PW / 2 + (i - 1) * 560, PH / 2 - 6), img)
  }
  await save('iphone.png', await fit(comp.canvas, PW, PH, [1760, 1600, 1440], 485_000))
  if (loop) {
    // el haz barriendo, en bucle: el cierre del corto, con el faro en su papel (una vuelta entera del haz)
    const LW = 800
    const LH = 450
    // seis pasos por segundo, como gira el haz en la app, y una vuelta cada ocho segundos
    const fps = 6
    const n = 48
    const small = sheet(LW, LH)
    const frames: Uint8ClampedArray[] = []
    for (let i = 0; i < n; i++) {
      drawLoop(ctx, i / n)
      small.ctx.imageSmoothingQuality = 'high'
      small.ctx.drawImage(canvas, 0, 0, LW, LH)
      frames.push(small.ctx.getImageData(0, 0, LW, LH).data)
    }
    const png = await apng8(frames, LW, LH, fps, 64, 0)
    await vt.write(`${dir}/faro-loop.png`, png)
    out['faro-loop.png'] = `${kb(png.length)} KB · ${n} fotogramas`
  }
  return out
}

// ── Los GIF de cada momento (--clips) ────────────────────────────────────────────────────────────────────────────────
interface Clip {
  name: string
  beats: BeatId[]
  /** La ventana de la Mac, el iPhone (con 24 px de papel alrededor) o el cuadro entero. */
  frame: 'mac' | 'phone' | 'desk'
  /** Segundos quieto al final, antes de volver al principio. */
  hold: number
  /** Segundos quieto al final de cada momento antes de pasar al siguiente (en el corto, lo que dura el barrido). */
  between?: number
  colors: number
  /** Bytes como mucho. */
  budget: number
}
const CLIPS: Clip[] = [
  { name: 'navega', beats: ['vivo'], frame: 'mac', hold: 1.5, colors: 128, budget: 3_500_000 },
  { name: 'laminas', beats: ['laminas', 'lampara'], frame: 'mac', hold: 1.2, between: 0.7, colors: 128, budget: 3_200_000 },
  { name: 'mac', beats: ['mac'], frame: 'desk', hold: 1.2, colors: 96, budget: 2_500_000 },
  { name: 'pagar', beats: ['pagar'], frame: 'phone', hold: 1.2, colors: 96, budget: 2_000_000 },
  { name: 'encargo', beats: ['encargo'], frame: 'phone', hold: 1.0, colors: 96, budget: 3_000_000 },
  { name: 'dinero', beats: ['grafica', 'finanzas'], frame: 'mac', hold: 1.2, between: 0.9, colors: 128, budget: 3_000_000 },
  { name: 'sugiere', beats: ['sugiere'], frame: 'mac', hold: 1.4, colors: 96, budget: 2_000_000 },
  { name: 'archivos', beats: ['archivos'], frame: 'phone', hold: 1.2, colors: 128, budget: 2_500_000 },
]
/** Diez fotogramas por segundo (10 centésimas cada uno). */
const CLIP_FPS = 10
/** Desde dónde se ve cada momento: sin su barrido del haz (lo que pasa empieza hacia el segundo). */
const CLIP_FROM = 0.6
const FADE = 0.4

/** El rectángulo del cuadro que se guarda en el GIF. */
function cropOf(frame: Clip['frame']): [number, number, number, number] {
  if (frame === 'desk') return [0, 0, W, H]
  const [x, y, w, h] = lockedFrame(frame)
  const m = frame === 'phone' ? 11 * LOCKED_PHONE + 24 : 14
  return [x - m, y - m, w + m * 2, h + m * 2]
}

export async function makeClips(lang: Lang, only: string[] | null): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const { canvas, ctx } = sheet(W, H)
  lockCamera(true)
  try {
    for (const clip of CLIPS) {
      if (only && !only.includes(clip.name)) continue
      // los instantes de cada momento, a su velocidad, y un fundido corto entre uno y otro
      const shots: { id: BeatId; tau: number; mixWith?: { id: BeatId; tau: number; a: number } }[] = []
      clip.beats.forEach((id, k) => {
        const len = BEATS.find((b) => b.id === id)!.len
        const n = Math.round((len - CLIP_FROM) * CLIP_FPS)
        for (let i = 0; i < n; i++) shots.push({ id, tau: CLIP_FROM + i / CLIP_FPS })
        const next = clip.beats[k + 1]
        if (!next) return
        for (let i = 0; i < Math.round((clip.between ?? 0) * CLIP_FPS); i++) shots.push({ id, tau: len })
        for (let i = 1; i <= FADE * CLIP_FPS; i++) shots.push({ id, tau: len, mixWith: { id: next, tau: CLIP_FROM, a: i / (FADE * CLIP_FPS + 1) } })
      })
      const [cx, cy, cw, ch] = cropOf(clip.frame)
      const paint = (s: (typeof shots)[number]): void => {
        drawBeat(ctx, s.id, s.tau)
        if (s.mixWith) {
          const t = sheet(W, H)
          drawBeat(t.ctx, s.mixWith.id, s.mixWith.tau)
          ctx.globalAlpha = s.mixWith.a
          ctx.drawImage(t.canvas, 0, 0)
          ctx.globalAlpha = 1
        }
      }
      const widths = clip.frame === 'phone' ? [480, 420, 380] : [960, 860, 760]
      let best: { gif: Uint8Array; w: number; colors: number } | null = null
      for (const ow of widths) {
        const oh = Math.round((ow * ch) / cw)
        const small = sheet(ow, oh)
        const grab = (): Uint8ClampedArray => {
          small.ctx.imageSmoothingQuality = 'high'
          small.ctx.drawImage(canvas, cx, cy, cw, ch, 0, 0, ow, oh)
          return small.ctx.getImageData(0, 0, ow, oh).data
        }
        const frames: Uint8ClampedArray[] = []
        for (const s of shots) {
          paint(s)
          frames.push(grab())
        }
        // quieto un momento al final, y de vuelta al principio con un fundido corto: un bucle limpio
        const last = frames[frames.length - 1]
        for (let i = 0; i < clip.hold * CLIP_FPS; i++) frames.push(last)
        const firstFrame = frames[0]
        for (let i = 1; i <= FADE * CLIP_FPS; i++) {
          const a = i / (FADE * CLIP_FPS + 1)
          const f = new Uint8ClampedArray(last.length)
          for (let j = 0; j < f.length; j++) f[j] = last[j] * (1 - a) + firstFrame[j] * a
          frames.push(f)
        }
        for (const colors of [clip.colors, 96, 64].filter((c, i, all) => c <= clip.colors && all.indexOf(c) === i)) {
          const gif = gif8(frames, ow, oh, { delay: 100 / CLIP_FPS, colors })
          best = { gif, w: ow, colors }
          vt.log({ step: 'gif', name: clip.name, w: ow, colors, kb: Math.round(gif.length / 1000) })
          if (gif.length <= clip.budget) break
        }
        if (best && best.gif.length <= clip.budget) break
      }
      await vt.write(`media-${lang}/tour/${clip.name}.gif`, best!.gif)
      out[`tour/${clip.name}.gif`] = `${kb(best!.gif.length)} KB · ${best!.w} px · ${best!.colors} colores · ${(shots.length / CLIP_FPS + clip.hold + FADE).toFixed(1)} s`
    }
  } finally {
    lockCamera(false)
  }
  return out
}

// ── La cabecera del README (--hero-gif) ──────────────────────────────────────────────────────────────────────────────
/** El tramo del corto que se ve en la cabecera: se enciende el faro y su haz pone en orden el mar. */
const HERO = { from: 9.4, to: 16.4, fps: 12.5, fade: 0.5, budget: 5_000_000 }

/**
 * El GIF de la cabecera: ese tramo del mar con la cámara quieta (la del instante en que se enciende el faro), sin
 * rótulos, recortado a la franja del panorámico. El grano no cambia de un fotograma a otro y el temblor de la tinta va
 * cada 0,4 s: un GIF solo guarda lo que cambia, y eso es lo que pesa.
 */
export async function makeHeroGif(lang: Lang): Promise<Record<string, string>> {
  const { canvas, ctx } = sheet(W, H)
  const n = Math.round((HERO.to - HERO.from) * HERO.fps)
  const [cx, cy, cw, ch] = [0, BARS, W, H - BARS * 2]
  lockSeaCamera({ x: 960, y: 548, z: 1 })
  let best: { gif: Uint8Array; w: number; colors: number } | null = null
  try {
    for (const ow of [960, 860, 760]) {
      const oh = Math.round((ow * ch) / cw)
      const small = sheet(ow, oh)
      const frames: Uint8ClampedArray[] = []
      for (let i = 0; i < n; i++) {
        const t = HERO.from + i / HERO.fps
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        ctx.globalAlpha = 1
        ctx.globalCompositeOperation = 'source-over'
        ctx.filter = 'none'
        ctx.clearRect(0, 0, W, H)
        drawSea(ctx, t, 5 * Math.floor(t / 0.4))
        paperOver(ctx, 0.9)
        finish(ctx, { frame: 0, bars: 0, vignette: 0.62, grain: 0.085 })
        small.ctx.imageSmoothingQuality = 'high'
        small.ctx.drawImage(canvas, cx, cy, cw, ch, 0, 0, ow, oh)
        frames.push(small.ctx.getImageData(0, 0, ow, oh).data)
      }
      // y de vuelta al principio con un fundido corto: un bucle limpio
      const last = frames[frames.length - 1]
      const first = frames[0]
      const k = Math.round(HERO.fade * HERO.fps)
      for (let i = 1; i <= k; i++) {
        const a = i / (k + 1)
        const f = new Uint8ClampedArray(last.length)
        for (let j = 0; j < f.length; j++) f[j] = last[j] * (1 - a) + first[j] * a
        frames.push(f)
      }
      for (const colors of [96, 80, 64]) {
        const gif = gif8(frames, ow, oh, { delay: Math.round(100 / HERO.fps), colors })
        best = { gif, w: ow, colors }
        vt.log({ step: 'gif', name: 'hero', w: ow, colors, kb: Math.round(gif.length / 1000) })
        if (gif.length <= HERO.budget) break
      }
      if (best && best.gif.length <= HERO.budget) break
    }
  } finally {
    lockSeaCamera(null)
  }
  await vt.write(`media-${lang}/hero.gif`, best!.gif)
  return { 'hero.gif': `${kb(best!.gif.length)} KB · ${best!.w} px · ${best!.colors} colores · ${(HERO.to - HERO.from + HERO.fade).toFixed(1)} s` }
}

// ── La imagen para compartir (--social) ──────────────────────────────────────────────────────────────────────────────
/** 1280×640, lo importante dentro de x 60–1220, y 40–600: el faro y su nombre a la izquierda, el encargo a la derecha. */
export async function makeSocial(lang: Lang): Promise<Record<string, string>> {
  const words = WORDS[lang]
  const SW = 1280
  const SH = 640
  const { canvas, ctx } = sheet(SW, SH)
  ctx.drawImage(paperBackdrop(), 0, 0, W, (W * SH) / SW, 0, 0, SW, SH)
  const cloud = (cx: number, cy: number, rx: number, ry: number, color: string, alpha: number, seed: number): void => wash(ctx, blob(ellipsePts(cx, cy, rx, ry, 26), ry * 0.42, seed, 0.006), color, { alpha, bleed: 30, edge: 0.2, grain: 0.5 })
  cloud(360, 170, 330, 110, DAY.light, 0.5, 1)
  cloud(230, 250, 200, 50, DAY.sand, 0.45, 2)
  cloud(470, 268, 180, 30, DAY.sea, 0.25, 3)
  const p = { x: 352, y: 300, k: 2.05 }
  beam(ctx, lampOf(p), -2.75, 150 * p.k, DAY.light, 0.9, 'multiply', 2)
  boat(ctx, { x: p.x - 29 * p.k, y: p.y + 0.2 * p.k, k: p.k * 0.5, rot: -0.04 }, { tk: DAY, hope: 1, sail: 1 })
  lighthouse(ctx, p, { tk: DAY, lit: 1 })
  title(ctx, 'Faro', 352, 392, 112, DAY.ink, 1, 1)
  // la línea, en la serif, del tamaño que quepa en su columna
  let size = 34
  ctx.font = `400 ${size}px ${SERIF}`
  while (ctx.measureText(words.social.line).width > 600 && size > 24) ctx.font = `400 ${--size}px ${SERIF}`
  title(ctx, words.social.line, 352, 478, size, DAY.soft, 1, 0.2)
  ctx.save()
  ctx.font = `500 22px ${SANS}`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ;(ctx as unknown as { letterSpacing: string }).letterSpacing = '2px'
  ctx.fillStyle = DAY.faint
  ctx.fillText(words.social.where, 353, 540)
  ctx.restore()
  // el iPhone con la tarjeta de comprar por adelantado: «un asistente que pregunta antes de pagar»
  phoneWith(ctx, phoneBox(0.66, 960, SH / 2), shotImage('ph-encargo'))
  const jpg = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.86 })).arrayBuffer())
  await vt.write(`media-${lang}/social.jpg`, jpg)
  return { 'social.jpg': `${kb(jpg.length)} KB · ${SW}×${SH}` }
}

// ── Los botones dibujados de la cabecera (--buttons) ─────────────────────────────────────────────────────────────────
/** Una píldora de papel con un contorno de tinta que tiembla y la palabra en la sans; la lámpara solo en «Descargar». */
function button(label: string, tk: Tokens, accent: boolean, seed: number): OffscreenCanvas {
  const BW = 520
  const BH = 120
  const { canvas, ctx } = sheet(BW, BH)
  const x = 10
  const y = 12
  const w = BW - 20
  const h = BH - 24
  const r = h / 2
  ctx.fillStyle = accent ? tk.lamp : tk.raised
  ctx.globalAlpha = accent ? 0.92 : 1
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, r)
  ctx.fill()
  ctx.globalAlpha = 1
  const pts: Pt[] = []
  for (let i = 0; i <= 64; i++) {
    const a = (i / 64) * Math.PI * 2
    const cx = Math.cos(a) > 0 ? x + w - r : x + r
    pts.push({ x: cx + Math.cos(a) * r, y: y + r + Math.sin(a) * r })
  }
  pen(ctx, wobble(pts, 1.4, 0.03, seed), accent ? tk.lampInk : tk.ink, 3, seed, 0.6)
  ctx.font = `600 40px ${SANS}`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = accent ? tk.raised : tk.ink
  ctx.fillText(label, BW / 2, BH / 2 + 2)
  return canvas
}

export async function makeButtons(lang: Lang): Promise<Record<string, string>> {
  const words = WORDS[lang]
  const out: Record<string, string> = {}
  const list: [string, string, boolean][] = [['btn-mac', words.buttons.mac, true], ['btn-iphone', words.buttons.iphone, false], ['btn-film', words.buttons.film, false]]
  for (const [i, [name, label, accent]] of list.entries()) {
    for (const [suffix, tk] of [['', DAY], ['-dark', NIGHT]] as const) {
      // con su transparencia (va sobre el blanco o el negro de GitHub): un PNG normal, que con tan poco pesa poco
      const c = button(label, tk, accent, 30 + i)
      const png = new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer())
      await vt.write(`media-${lang}/${name}${suffix}.png`, png)
      out[`${name}${suffix}.png`] = `${kb(png.length)} KB`
    }
  }
  return out
}
