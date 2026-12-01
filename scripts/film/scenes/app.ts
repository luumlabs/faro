// La app, viva: capturas REALES de Faro (shots.ts, datos inventados) dentro de una ventana de Mac o de un iPhone, y
// encima lo que pasa de verdad cuando se usa, pintado por el corto: el puntero de Faro que se desliza y pulsa, una
// gráfica que se traza, una respuesta que llega línea a línea, el emblema de un agente que se dibuja, un vídeo que se
// ve, su dedo que dice que sí, una noche que pasa, un cerco de tinta donde hay que mirar. Un faro pequeño se queda abajo
// a la izquierda, y es su haz, al barrer el cuadro, el que trae cada pantalla. El momento de la Mac (mac) es todo
// pintura: la demo de Faro no puede tocar la Mac en la que se rueda.
import { bell, clamp, col, DAY, ease, H, lerp, mix, NIGHT, seg, smooth, tokens, W, wobble, type Pt } from '../engine/core.ts'
import { beam, hand, ink, lampOf, lighthouse, svgPath, type Placement } from '../engine/ink.ts'
import { blob, brush, ellipsePts, glow, paperOver, pen, SANS, sheet, temp, title, wash, type Ctx, type Sheet } from '../engine/paint.ts'
import { APP0, BEATS, beatStart, LAND0, SWEEP, type BeatId } from '../timing.ts'
import type { Lang, Words } from '../text.ts'
import { drawLoop } from './close.ts'
import { beamAngle, lighthouseOnScreen } from './sea.ts'

export type Loader = (path: string) => Promise<Response>
type Rect = [number, number, number, number]
/** Un trazo del emblema de un agente, tal como lo pinta la app (art/marks-data.ts AGENT_ART → `<path>`). */
interface GlyphPath { d: string; fill: string | null; fo: number; stroke: string | null; so: number; w: number }
interface Shot { img: ImageBitmap; rects: Record<string, Rect>; w: number; h: number; extra?: { glyph?: GlyphPath[]; at?: { x: number; y: number } } }
const SHOTS: Record<string, Shot> = {}
let words: Words
let lang: Lang = 'en'
let BG: Sheet
let ALT: Sheet
/** El tamaño de la ventana de la Mac en las capturas (píxeles CSS). */
let MW = 1100
let MH = 688
/** El fondo con su textura de papel ya puesta (para la franja de abajo, donde va el rótulo). */
let BGP: Sheet

const MAC = ['vacio', 'bitacora-a', 'bitacora-b', 'vivo-2', 'vivo-3', 'vivo-5', 'articulos-a', 'articulos-b', 'laminas-a', 'laminas-b', 'laminas-c', 'mac-chat-a', 'mac-chat', 'prueba-a', 'prueba', 'grafica-a', 'grafica-b', 'grafica-c', 'finanzas-a', 'finanzas', 'finanzas-luz', 'lampara-a', 'lampara-b', 'sugiere-a', 'sugiere-b', 'regalo-b', 'significado', 'cofre']
const PHONE = ['ph-regalo', 'ph-archivos-a', 'ph-archivos-b', 'ph-pagar', 'ph-encargo', 'ph-encargo-manana']

export async function initApp(l: Lang, load: Loader, w: Words): Promise<void> {
  words = w
  lang = l
  const meta = (await (await load(`${l}/meta.json`)).json()) as Record<string, { size: { width: number; height: number }; rects: Record<string, Rect>; extra?: Shot['extra'] }>
  MW = meta.vacio.size.width / 2
  MH = meta.vacio.size.height / 2
  const missing = [...MAC, ...PHONE].filter((n) => !meta[n])
  if (missing.length) throw new Error(`faltan capturas (shots.ts --lang ${l}): ${missing.join(', ')}`)
  await Promise.all(
    [...MAC, ...PHONE].map(async (name) => {
      const file = await (await load(`${l}/${name}.png`)).blob()
      const phone = name.startsWith('ph-')
      // cada captura con su tamaño (la Bitácora va en una ventana alta); se guardan a la mitad de los píxeles de la
      // captura, que es su tamaño en píxeles CSS
      const w = meta[name].size.width / 2
      const h = meta[name].size.height / 2
      // las de la Mac se guardan ya reducidas (a 1600 de ancho): más nítidas al pintarlas y más ligeras
      const img = phone ? await createImageBitmap(file) : await createImageBitmap(file, { resizeWidth: 1600, resizeHeight: Math.round((1600 * h) / w), resizeQuality: 'high' })
      SHOTS[name] = { img, rects: meta[name].rects ?? {}, w, h, extra: meta[name].extra }
    })
  )
  // el fondo: papel con un poco de la acuarela de la app, muy bajo
  BG = sheet()
  BG.ctx.fillStyle = DAY.paper
  BG.ctx.fillRect(0, 0, W, H)
  const cloud = (cx: number, cy: number, rx: number, ry: number, color: string, alpha: number, seed: number): void => wash(BG.ctx, blob(ellipsePts(cx, cy, rx, ry, 26), ry * 0.4, seed, 0.004), color, { alpha, bleed: 60, edge: 0.12, grain: 0.5 })
  cloud(300, 230, 620, 210, DAY.sea, 0.2, 1)
  cloud(1640, 820, 600, 220, DAY.sand, 0.3, 2)
  cloud(1500, 160, 520, 150, DAY.light, 0.16, 3)
  cloud(260, 940, 520, 130, DAY.rose, 0.13, 4)
  ALT = sheet()
  BGP = sheet()
  BGP.ctx.drawImage(BG.canvas, 0, 0)
  paperOver(BGP.ctx, 1)
}

// ── El faro pequeño que se queda, y su haz ───────────────────────────────────────────────────────────────────────────
export const KEEPER: Placement = { x: 138, y: 1030, k: 1.05 }
const KEEPER_LAMP = lampOf(KEEPER)
const RAD = Math.PI / 180
/** El ángulo del haz al barrer el cuadro (de arriba a la izquierda a abajo a la derecha, desde la linterna). */
const sweepAngle = (u: number): number => lerp(-106, 12, smooth(u)) * RAD

/** Deja en `ctx` la capa nueva solo por donde ya pasó el haz (el abanico barrido), con el borde corrido. */
function reveal(ctx: Ctx, layer: OffscreenCanvas, u: number): void {
  const m = temp(5)
  m.ctx.filter = 'blur(16px)'
  m.ctx.fillStyle = '#fff'
  m.ctx.beginPath()
  m.ctx.moveTo(KEEPER_LAMP.x, KEEPER_LAMP.y)
  m.ctx.arc(KEEPER_LAMP.x, KEEPER_LAMP.y, 2600, -150 * RAD, sweepAngle(u) - 0.02, false)
  m.ctx.closePath()
  m.ctx.fill()
  m.ctx.filter = 'none'
  m.ctx.globalCompositeOperation = 'source-in'
  m.ctx.drawImage(layer, 0, 0)
  ctx.drawImage(m.canvas, 0, 0)
}

/**
 * `night` (0–1): una noche pasa por el cuadro (el encargo de mañana): la linterna se enciende más y su haz da una
 * vuelta entera, despacio, mientras dura (`turn`, 0–1).
 */
function keeper(ctx: Ctx, frame: number, appear = 1, sweepU = -1, night = 0, turn = 0): void {
  if (appear <= 0) return
  if (sweepU >= 0 && sweepU <= 1) {
    const a = bell(sweepU, 0, 0.12, 0.86, 1)
    beam(ctx, KEEPER_LAMP, sweepAngle(sweepU), 2400, DAY.light, a * 0.95, 'multiply', 10, 0)
  }
  if (night > 0) {
    beam(ctx, KEEPER_LAMP, (-200 + 360 * ease.io(turn)) * RAD, 2400, DAY.light, night * 0.7, 'screen', 12, 0.5)
    glow(ctx, KEEPER_LAMP.x, KEEPER_LAMP.y, 70, DAY.light, night * 0.9, 0.1)
  }
  lighthouse(ctx, KEEPER, { tk: night > 0 ? tokens(1 - night * 0.8) : DAY, lit: 1, alpha: appear, progress: ease.out(appear), washes: smooth(appear), seed: 9 + (Math.floor(frame / 6) % 3) })
}

export const CAPTION_Y = 984
function caption(ctx: Ctx, text: string, alpha: number, night = 0): void {
  title(ctx, text, W / 2, CAPTION_Y, 48, night > 0 ? mix(DAY.ink, NIGHT.ink, night) : DAY.ink, alpha, 0.3)
}

/** La franja de abajo: la ventana se deshace en papel, y ahí van el rótulo y el faro pequeño. */
function band(ctx: Ctx): void {
  const t = temp(4)
  t.ctx.drawImage(BGP.canvas, 0, 0)
  t.ctx.globalCompositeOperation = 'destination-in'
  const g = t.ctx.createLinearGradient(0, 838, 0, 926)
  g.addColorStop(0, 'rgba(0,0,0,0)')
  g.addColorStop(0.55, 'rgba(0,0,0,0.86)')
  g.addColorStop(1, '#000')
  t.ctx.fillStyle = g
  t.ctx.fillRect(0, 0, W, H)
  ctx.drawImage(t.canvas, 0, 0)
}

// ── Ventanas ─────────────────────────────────────────────────────────────────────────────────────────────────────────
export interface Box { x: number; y: number; s: number }
/** El tamaño de una ventana en píxeles CSS. */
interface Dims { w: number; h: number }
/** Dónde mira la cámara: el punto de la pantalla donde cae el punto (fx, fy) de la ventana. */
const EYE = { x: W / 2, y: 446 }
const dimsOf = (name: string): Dims => ({ w: SHOTS[name]?.w ?? MW, h: SHOTS[name]?.h ?? MH })
/** La ventana de la Mac a escala `s`, con su punto (fx, fy) —en fracciones— puesto en el ojo de la cámara. */
const macBox = (s = 1.24, fx = 0.5, fy = 0.5, cx = EYE.x, cy = EYE.y, d: Dims = { w: MW, h: MH }): Box => ({ x: cx - d.w * s * fx, y: cy - d.h * s * fy, s })
const phoneBox = (s: number, cx: number, cy: number, fy = 0.5): Box => ({ x: cx - (393 * s) / 2, y: cy - 852 * s * fy, s })
type Frame = [number, number, number]
/**
 * La cámara quieta (los GIF del README, media.ts --clips): la ventana entera o el iPhone entero en el centro del cuadro.
 * Un acercamiento cambia todos los píxeles de cada fotograma, y un GIF solo guarda lo que cambia.
 */
let LOCK = false
export const lockCamera = (on: boolean): void => {
  LOCK = on
}
/** Escala del iPhone con la cámara quieta, y dónde queda la ventana o el iPhone en el cuadro (para recortarlos). */
export const LOCKED_PHONE = 1.1
export const lockedFrame = (kind: 'mac' | 'phone'): [number, number, number, number] =>
  kind === 'phone' ? [W / 2 - (393 * LOCKED_PHONE) / 2, H / 2 - (852 * LOCKED_PHONE) / 2, 393 * LOCKED_PHONE, 852 * LOCKED_PHONE] : [W / 2 - MW / 2, H / 2 - MH / 2, MW, MH]
/** Un encuadre que se acerca despacio: de (escala, fx, fy) a (escala, fx, fy) a lo largo del momento. */
const move = (tau: number, len: number, a: Frame, b: Frame, d?: Dims): Box => {
  if (LOCK) return macBox(1, 0.5, 0.5, W / 2, H / 2, d)
  const e = ease.io(seg(tau, -0.4, len + 0.3))
  return macBox(Math.exp(lerp(Math.log(a[0]), Math.log(b[0]), e)), lerp(a[1], b[1], e), lerp(a[2], b[2], e), EYE.x, EYE.y, d)
}
/** Lo mismo para el iPhone: de (escala, fy) a (escala, fy), centrado. */
const phoneMove = (e: number, a: [number, number], b: [number, number]): Box =>
  LOCK ? phoneBox(LOCKED_PHONE, W / 2, H / 2) : phoneBox(Math.exp(lerp(Math.log(a[0]), Math.log(b[0]), e)), W / 2, EYE.y, lerp(a[1], b[1], e))
/** Qué fracción del alto del iPhone hay que poner en el ojo para ver el centro de `r` (sin salirse de la pantalla). */
const phoneFocus = (r: Rect, s: number): number => clamp((r[1] + r[3] / 2) / 852, (EYE.y - 40) / (852 * s), 1 - (800 - EYE.y) / (852 * s))

/** Lo que una pantalla pinta dentro de su ventana, en píxeles CSS de la captura. */
interface Inside {
  pt(x: number, y: number): Pt
  s: number
  /** La captura entera. */
  img(name: string, alpha?: number): void
  /** Un trozo de una captura, en su sitio (o desplazado), con su transparencia. */
  part(name: string, r: Rect, alpha?: number, dx?: number, dy?: number, from?: Rect): void
  /** Un trozo que aparece con un borde suave que avanza (0–1) hacia la derecha o hacia abajo. */
  wipe(name: string, r: Rect, p: number, dir?: 'right' | 'down', soft?: number): void
}

function inside(ctx: Ctx, b: Box): Inside {
  const pt = (x: number, y: number): Pt => ({ x: b.x + x * b.s, y: b.y + y * b.s })
  const src = (sh: Shot, r: Rect): Rect => [(r[0] / sh.w) * sh.img.width, (r[1] / sh.h) * sh.img.height, (r[2] / sh.w) * sh.img.width, (r[3] / sh.h) * sh.img.height]
  const part = (name: string, r: Rect, alpha = 1, dx = 0, dy = 0, from: Rect = r): void => {
    if (alpha <= 0) return
    const sh = SHOTS[name]
    const q = src(sh, from)
    ctx.save()
    ctx.globalAlpha *= alpha
    ctx.drawImage(sh.img, q[0], q[1], q[2], q[3], b.x + (r[0] + dx) * b.s, b.y + (r[1] + dy) * b.s, r[2] * b.s, r[3] * b.s)
    ctx.restore()
  }
  return {
    pt,
    s: b.s,
    img: (name, alpha = 1) => part(name, [0, 0, SHOTS[name].w, SHOTS[name].h], alpha),
    part,
    wipe(name, r, p, dir = 'right', soft = 46) {
      if (p <= 0) return
      if (p >= 1) return part(name, r)
      const sh = SHOTS[name]
      const q = src(sh, r)
      const t = temp(6)
      const d: Rect = [b.x + r[0] * b.s, b.y + r[1] * b.s, r[2] * b.s, r[3] * b.s]
      t.ctx.drawImage(sh.img, q[0], q[1], q[2], q[3], d[0], d[1], d[2], d[3])
      t.ctx.globalCompositeOperation = 'destination-in'
      const len = dir === 'right' ? d[2] : d[3]
      const edge = (len + soft) * p - soft
      const g = dir === 'right' ? t.ctx.createLinearGradient(d[0] + edge, 0, d[0] + edge + soft, 0) : t.ctx.createLinearGradient(0, d[1] + edge, 0, d[1] + edge + soft)
      g.addColorStop(0, '#000')
      g.addColorStop(1, 'rgba(0,0,0,0)')
      t.ctx.fillStyle = g
      t.ctx.fillRect(d[0] - 2, d[1] - 2, d[2] + 4, d[3] + 4)
      ctx.drawImage(t.canvas, 0, 0)
    }
  }
}

function macWindow(ctx: Ctx, b: Box, draw: (g: Inside) => void, alpha = 1, d: Dims = { w: MW, h: MH }): void {
  if (alpha <= 0) return
  const w = d.w * b.s
  const h = d.h * b.s
  const r = 11 * b.s
  ctx.save()
  ctx.globalAlpha *= alpha
  ctx.save()
  ctx.shadowColor = 'rgba(31,28,23,0.2)'
  ctx.shadowBlur = 60
  ctx.shadowOffsetY = 26
  ctx.fillStyle = DAY.paper
  ctx.beginPath()
  ctx.roundRect(b.x, b.y, w, h, r)
  ctx.fill()
  ctx.restore()
  ctx.save()
  ctx.beginPath()
  ctx.roundRect(b.x, b.y, w, h, r)
  ctx.clip()
  ctx.imageSmoothingQuality = 'high'
  draw(inside(ctx, b))
  ctx.restore()
  ctx.strokeStyle = col(DAY.ink, 0.2)
  ctx.lineWidth = 1.2
  ctx.beginPath()
  ctx.roundRect(b.x, b.y, w, h, r)
  ctx.stroke()
  // los tres botones de la ventana, a tinta
  for (let i = 0; i < 3; i++) {
    ctx.strokeStyle = col(DAY.ink, 0.34)
    ctx.fillStyle = col(DAY.ink, 0.05)
    ctx.lineWidth = 1.1 * b.s
    ctx.beginPath()
    ctx.arc(b.x + (20 + i * 19) * b.s, b.y + 25 * b.s, 5.2 * b.s, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
  }
  ctx.restore()
}

function phone(ctx: Ctx, b: Box, draw: (g: Inside) => void, alpha = 1): void {
  if (alpha <= 0) return
  const w = 393 * b.s
  const h = 852 * b.s
  const bz = 11 * b.s
  ctx.save()
  ctx.globalAlpha *= alpha
  ctx.save()
  ctx.shadowColor = 'rgba(31,28,23,0.26)'
  ctx.shadowBlur = 56
  ctx.shadowOffsetY = 24
  ctx.fillStyle = '#211d18'
  ctx.beginPath()
  ctx.roundRect(b.x - bz, b.y - bz, w + bz * 2, h + bz * 2, 58 * b.s)
  ctx.fill()
  ctx.restore()
  ctx.save()
  ctx.beginPath()
  ctx.roundRect(b.x, b.y, w, h, 47 * b.s)
  ctx.clip()
  ctx.imageSmoothingQuality = 'high'
  draw(inside(ctx, b))
  ctx.restore()
  // la isla
  ctx.fillStyle = '#16130f'
  ctx.beginPath()
  ctx.roundRect(b.x + ((393 - 122) / 2) * b.s, b.y + 12 * b.s, 122 * b.s, 35 * b.s, 18 * b.s)
  ctx.fill()
  ctx.restore()
}

// ── Marcas de tinta sobre la captura ─────────────────────────────────────────────────────────────────────────────────
/** Un cerco a mano alrededor de algo: da una vuelta y un poco más, como quien rodea una palabra. */
function ring(ctx: Ctx, cx: number, cy: number, rx: number, ry: number, p: number, seed = 3, width = 4.2): void {
  if (p <= 0) return
  const pts: Pt[] = []
  for (let i = 0; i <= 44; i++) {
    const a = (-2.5 + (i / 44) * 6.9)
    const grow = 1 + (i / 44) * 0.07
    pts.push({ x: cx + Math.cos(a) * rx * grow, y: cy + Math.sin(a) * ry * grow })
  }
  brush(ctx, pts, { width, color: DAY.lamp, seed, alpha: 0.92, taper: 0.55, shake: 1.6, progress: p })
}
function underline(ctx: Ctx, x0: number, x1: number, y: number, p: number, seed = 5, width = 5): void {
  if (p <= 0) return
  const pts: Pt[] = []
  for (let i = 0; i <= 12; i++) pts.push({ x: lerp(x0, x1, i / 12), y: y + Math.sin(i * 0.9) * 1.6 })
  brush(ctx, pts, { width, color: DAY.lamp, seed, alpha: 0.9, taper: 0.7, shake: 1.2, progress: p })
}
/** Un cerco alrededor de un rectángulo de la captura (en píxeles CSS), con aire alrededor. */
function ringAround(ctx: Ctx, g: Inside, r: Rect, p: number, seed = 7, padX = 12, padY = 6, width = 4.2): void {
  const c = g.pt(r[0] + r[2] / 2, r[1] + r[3] / 2)
  ring(ctx, c.x, c.y, (r[2] / 2 + padX) * g.s, (r[3] / 2 + padY) * g.s, p, seed, width)
}
/** Un subrayado bajo un rectángulo de la captura. */
function underRect(ctx: Ctx, g: Inside, r: Rect, p: number, seed = 5, width = 4.6, from = 0, to = 1): void {
  const a = g.pt(r[0] + r[2] * from - 2, r[1] + r[3] + 3)
  const z = g.pt(r[0] + r[2] * to + 2, r[1] + r[3] + 3)
  underline(ctx, a.x, z.x, a.y, p, seed, width)
}
/** Su dedo en el iPhone: una yema que se posa (`p`, 0–1–0) y el anillo que se abre al tocar (`tap`, 0–1). */
function finger(ctx: Ctx, x: number, y: number, k: number, p: number, tap: number): void {
  if (p <= 0 && tap <= 0) return
  ctx.save()
  if (p > 0) {
    const g = ctx.createRadialGradient(x, y, 0, x, y, 17 * k)
    g.addColorStop(0, col(DAY.ink, 0.13 * p))
    g.addColorStop(0.6, col(DAY.ink, 0.06 * p))
    g.addColorStop(1, col(DAY.ink, 0))
    ctx.fillStyle = g
    ctx.beginPath()
    ctx.arc(x, y, 17 * k, 0, Math.PI * 2)
    ctx.fill()
  }
  if (tap > 0 && tap < 1) {
    ctx.globalAlpha = 0.6 * (1 - tap)
    ctx.strokeStyle = DAY.ink
    ctx.lineWidth = 1.6 * k
    ctx.beginPath()
    ctx.arc(x, y, lerp(8, 26, ease.out(tap)) * k, 0, Math.PI * 2)
    ctx.stroke()
  }
  ctx.restore()
}
/** Una aguada de luz de la lámpara sobre algo (la tarjeta que se acaba de aprobar): la tiñe, no la tapa. */
function lampWash(ctx: Ctx, g: Inside, r: Rect, a: number): void {
  if (a <= 0) return
  const c = g.pt(r[0] + r[2] / 2, r[1] + r[3] / 2)
  wash(ctx, blob(ellipsePts(c.x, c.y, (r[2] / 2 + 14) * g.s, (r[3] / 2 + 12) * g.s, 26), 9 * g.s, 6, 0.01), DAY.light, { alpha: 0.34 * a, bleed: 18, edge: 0.3, grain: 0.4 })
}

// ── Los momentos ─────────────────────────────────────────────────────────────────────────────────────────────────────
const R = (name: string, key: string, fallback: Rect): Rect => SHOTS[name]?.rects[key] ?? fallback
/** El chat vacío con el faro de la app; su haz gira (lo pinta el corto: en la captura está quieto). */
function vacio(ctx: Ctx, t: number, alpha = 1): void {
  const b = macBox()
  macWindow(ctx, b, (g) => {
    g.img('vacio')
    const l = R('vacio', 'light', [588, 238.6, 104, 104])
    const lamp = g.pt(l[0] + l[2] * 0.5, l[1] + l[3] * 0.3)
    // el haz de la app: 250 % del dibujo, con su máscara radial
    beam(ctx, lamp, beamAngle(t) * 0.55 + 2.2, l[2] * 1.25 * g.s, DAY.light, 0.9, 'multiply', 2)
  }, alpha)
}

// ── El momento de la Mac, pintado entero: una hoja de cálculo sin marca que Faro rellena, su píldora y su chat ──────
interface Invoice { day: number; who: string; cents: number }
const INVOICES: Invoice[] = [
  { day: 1, who: 'Luz del Estrecho', cents: 4630 },
  { day: 3, who: 'Fibra Atlántica', cents: 3900 },
  { day: 7, who: 'Papelería Tinta', cents: 3140 },
  { day: 12, who: 'Deportes Cumbre', cents: 9500 },
  { day: 18, who: 'Taller de Cerámica', cents: 4410 },
  { day: 22, who: 'Farmacia Sol', cents: 3800 },
  { day: 28, who: 'Librería La Brújula', cents: 5499 },
]
/** Las filas que Faro escribe delante de nosotros (las otras ya estaban), y cuándo pulsa en cada una. */
const PRESSES = [1.3, 2.0, 2.6]
const FIRST_NEW = INVOICES.length - PRESSES.length
const SHEET = { x: 150, y: 150, w: 880, h: 600 }
const SHEET_ROW = 58
const sheetRowY = (i: number): number => SHEET.y + 150 + i * SHEET_ROW
const COLS = [SHEET.x + 46, SHEET.x + 236, SHEET.x + SHEET.w - 50]
/** La ventana pequeña de Faro en el momento de la Mac (píxeles CSS). */
const CHAT = { w: 690, h: 300 }
const moneyOf = (cents: number): string => new Intl.NumberFormat(lang === 'es' ? 'es-ES' : 'en-GB', { style: 'currency', currency: 'EUR' }).format(cents / 100)
const dateOf = (day: number): string => (lang === 'es' ? `${String(day).padStart(2, '0')}/10` : `${day} Oct`)

/** Un rectángulo de esquinas redondas a pluma, con el pulso de la mano. */
function inkBox(ctx: Ctx, x: number, y: number, w: number, h: number, r: number, seed: number, width = 2.2, alpha = 0.8): void {
  const pts: Pt[] = []
  const side = (ax: number, ay: number, bx: number, by: number): void => {
    const n = Math.max(4, Math.round(Math.hypot(bx - ax, by - ay) / 40))
    for (let i = 0; i < n; i++) pts.push({ x: lerp(ax, bx, i / n), y: lerp(ay, by, i / n) })
  }
  side(x + r, y, x + w - r, y)
  side(x + w, y + r, x + w, y + h - r)
  side(x + w - r, y + h, x + r, y + h)
  side(x, y + h - r, x, y + r)
  pts.push({ ...pts[0] }, { ...pts[1] })
  ctx.save()
  ctx.globalAlpha *= alpha
  pen(ctx, wobble(pts, 1.6, 0.02, seed), DAY.ink, width, seed, 0.8)
  ctx.restore()
}
/** Texto que se escribe de izquierda a derecha (`p`, 0–1), en la sans de la app con cifras tabulares. */
function written(ctx: Ctx, text: string, x: number, y: number, size: number, color: string, p: number, align: CanvasTextAlign = 'left', weight = 400): void {
  if (p <= 0) return
  ctx.save()
  ctx.font = `${weight} ${size}px ${SANS}`
  ;(ctx as unknown as { fontVariantNumeric: string }).fontVariantNumeric = 'tabular-nums'
  ctx.textAlign = align
  ctx.textBaseline = 'middle'
  const w = ctx.measureText(text).width
  const x0 = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x
  if (p < 1) {
    ctx.beginPath()
    ctx.rect(x0 - 2, y - size, (w + 4) * p, size * 2)
    ctx.clip()
  }
  ctx.fillStyle = color
  ctx.fillText(text, x, y)
  ctx.restore()
}

/** La píldora que pone Faro arriba mientras usa la Mac (native/macctl Overlay.swift): tinta, su punto de luz y «Parar». */
function pill(ctx: Ctx, cx: number, cy: number, alpha: number): { esc: [number, number, number] } {
  const text = words.mac.pill
  const k = 1.5
  ctx.save()
  ctx.font = `600 ${13 * k}px ${SANS}`
  const tw = ctx.measureText(text).width
  ctx.font = `600 ${12 * k}px ${SANS}`
  const sw = ctx.measureText(words.mac.stop).width + 22 * k
  const w = 14 * k + 8 * k + 10 * k + tw + 10 * k + sw + 9 * k
  const h = 40 * k
  const x = cx - w / 2
  const y = cy - h / 2
  ctx.globalAlpha *= alpha
  ctx.save()
  ctx.shadowColor = 'rgba(31,28,23,0.25)'
  ctx.shadowBlur = 24
  ctx.shadowOffsetY = 8
  ctx.fillStyle = col(DAY.ink, 0.86)
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, 20 * k)
  ctx.fill()
  ctx.restore()
  // el punto de luz de Faro
  ctx.fillStyle = DAY.lamp
  ctx.beginPath()
  ctx.arc(x + 14 * k + 4 * k, cy, 4 * k, 0, Math.PI * 2)
  ctx.fill()
  ctx.font = `600 ${13 * k}px ${SANS}`
  ctx.textBaseline = 'middle'
  ctx.fillStyle = DAY.raised
  const tx = x + 14 * k + 8 * k + 10 * k
  ctx.fillText(text, tx, cy + 1)
  const at = text.indexOf('Esc')
  const escX = tx + ctx.measureText(text.slice(0, Math.max(0, at))).width
  const escW = ctx.measureText('Esc').width
  // «Parar»
  const bx = tx + tw + 10 * k
  ctx.fillStyle = col(DAY.raised, 0.18)
  ctx.beginPath()
  ctx.roundRect(bx, cy - 11 * k, sw, 22 * k, 11 * k)
  ctx.fill()
  ctx.font = `600 ${12 * k}px ${SANS}`
  ctx.fillStyle = DAY.raised
  ctx.textAlign = 'center'
  ctx.fillText(words.mac.stop, bx + sw / 2, cy + 1)
  ctx.restore()
  return { esc: [escX + escW / 2, cy, escW] }
}

function macMoment(ctx: Ctx, tau: number, len: number): void {
  // la cámara se acerca un poco, despacio
  const z = LOCK ? 1 : lerp(1, 1.045, ease.io(seg(tau, -0.4, len + 0.3)))
  ctx.save()
  ctx.translate(960, 420)
  ctx.scale(z, z)
  ctx.translate(-960, -420)
  // la barra de menús, una línea de tinta
  pen(ctx, wobble(Array.from({ length: 30 }, (_, i) => ({ x: lerp(40, 1880, i / 29), y: 44 })), 1.2, 0.02, 31), DAY.ink, 1.6, 31, 0.6)
  // la hoja de cálculo: un marco de tinta sobre papel, sin marca de nadie
  ctx.save()
  ctx.shadowColor = 'rgba(31,28,23,0.16)'
  ctx.shadowBlur = 50
  ctx.shadowOffsetY = 22
  ctx.fillStyle = DAY.raised
  ctx.beginPath()
  ctx.roundRect(SHEET.x, SHEET.y, SHEET.w, SHEET.h, 14)
  ctx.fill()
  ctx.restore()
  wash(ctx, blob(ellipsePts(SHEET.x + 140, SHEET.y + 40, 220, 60, 20), 18, 41, 0.01), DAY.sea, { alpha: 0.18, bleed: 26, edge: 0.2, grain: 0.4 })
  inkBox(ctx, SHEET.x, SHEET.y, SHEET.w, SHEET.h, 14, 3)
  for (let i = 0; i < 3; i++) {
    ctx.strokeStyle = col(DAY.ink, 0.4)
    ctx.lineWidth = 1.6
    ctx.beginPath()
    ctx.arc(SHEET.x + 30 + i * 26, SHEET.y + 30, 7.5, 0, Math.PI * 2)
    ctx.stroke()
  }
  written(ctx, words.mac.sheet, SHEET.x + SHEET.w / 2, SHEET.y + 31, 21, DAY.soft, 1, 'center', 600)
  pen(ctx, wobble([{ x: SHEET.x + 20, y: SHEET.y + 62 }, { x: SHEET.x + SHEET.w - 20, y: SHEET.y + 62 }], 1, 0.02, 7), DAY.ink, 1.2, 7, 0.5)
  // la cabecera y las filas
  const head = SHEET.y + 104
  written(ctx, words.mac.cols[0], COLS[0], head, 19, DAY.faint, 1, 'left', 600)
  written(ctx, words.mac.cols[1], COLS[1], head, 19, DAY.faint, 1, 'left', 600)
  written(ctx, words.mac.cols[2], COLS[2], head, 19, DAY.faint, 1, 'right', 600)
  pen(ctx, wobble([{ x: SHEET.x + 30, y: head + 24 }, { x: SHEET.x + SHEET.w - 30, y: head + 24 }], 1, 0.02, 8), DAY.ink, 1.6, 8, 0.6)
  // la fila en la que está: una pincelada de luz debajo, no un recuadro
  INVOICES.forEach((_, i) => {
    if (i < FIRST_NEW) return
    const at = PRESSES[i - FIRST_NEW]
    const a = bell(tau, at - 0.35, at - 0.1, at + 0.55, at + 0.85)
    if (a <= 0) return
    const y = sheetRowY(i)
    brush(ctx, [{ x: SHEET.x + 30, y: y + 2 }, { x: SHEET.x + SHEET.w / 2, y: y - 1 }, { x: SHEET.x + SHEET.w - 30, y: y + 3 }], { width: SHEET_ROW * 0.72, color: DAY.light, seed: 50 + i, alpha: 0.42 * a, taper: 0.4, shake: 2, progress: ease.out(seg(tau, at - 0.35, at)) })
  })
  INVOICES.forEach((v, i) => {
    const y = sheetRowY(i)
    const p = i < FIRST_NEW ? 1 : ease.io(seg(tau, PRESSES[i - FIRST_NEW] + 0.05, PRESSES[i - FIRST_NEW] + 0.5))
    written(ctx, dateOf(v.day), COLS[0], y, 21, DAY.ink, p)
    written(ctx, v.who, COLS[1], y, 21, DAY.ink, seg(p, 0.1, 0.8))
    written(ctx, moneyOf(v.cents), COLS[2], y, 21, DAY.ink, seg(p, 0.4, 1), 'right')
    if (i < INVOICES.length - 1) pen(ctx, wobble([{ x: SHEET.x + 30, y: y + SHEET_ROW / 2 }, { x: SHEET.x + SHEET.w - 30, y: y + SHEET_ROW / 2 }], 0.8, 0.02, 20 + i), DAY.ink, 1, 20 + i, 0.5)
  })
  // el chat de Faro, en una ventana pequeña a la derecha (la columna del centro de la app, que es lo que se ve en una
  // ventana estrecha): lo que pidió y, al acabar, lo que hizo
  const said = R('mac-chat', 'said', [428, 118, 418, 44])
  const col0 = Math.max(0, said[0] + said[2] - CHAT.w + 24)
  const b = { x: 1110, y: 236, s: 1 }
  macWindow(ctx, b, (g) => {
    g.part('mac-chat-a', [0, 0, CHAT.w, CHAT.h], 1, 0, 0, [col0, 0, CHAT.w, CHAT.h])
    const p = ease.io(seg(tau, 3.0, 3.6))
    if (p > 0) {
      const top = said[1] + said[3] + 6
      const a = g.pt(0, top)
      ctx.save()
      ctx.beginPath()
      ctx.rect(a.x, a.y, CHAT.w * g.s, (CHAT.h - top) * g.s * p)
      ctx.clip()
      g.part('mac-chat', [0, top, CHAT.w, CHAT.h - top], 1, 0, 0, [col0, top, CHAT.w, CHAT.h - top])
      ctx.restore()
    }
    // y, un momento después, el chat se pone su título corto (agents/titles.ts)
    const who = R('mac-chat', 'who', [456, 54, 187, 32])
    const head: Rect = [0, who[1] - 4, CHAT.w, who[3] + 8]
    g.part('mac-chat', head, smooth(seg(tau, 3.7, 4.1)), 0, 0, [col0, head[1], CHAT.w, head[3]])
  }, 1, CHAT)
  // la píldora de Faro, arriba en el centro
  const show = smooth(seg(tau, 0.1, 0.5)) * (1 - smooth(seg(tau, 3.85, 4.2)) * 0.5)
  const { esc } = pill(ctx, 960, 92, show)
  // el puntero de Faro: de fila en fila
  const cell = (i: number): Pt => ({ x: COLS[2] - 40, y: sheetRowY(i) + 6 })
  let at = cell(FIRST_NEW - 1)
  PRESSES.forEach((p, k) => {
    const from = k ? cell(FIRST_NEW + k - 1) : { x: 820, y: 420 }
    const go = ease.io(seg(tau, p - 0.55, p - 0.05))
    if (tau >= p - 0.55) at = { x: lerp(from.x, cell(FIRST_NEW + k).x, go), y: lerp(from.y, cell(FIRST_NEW + k).y, go) - Math.sin(go * Math.PI) * 10 }
  })
  if (tau < PRESSES[0] - 0.55) at = { x: 820, y: 420 }
  const press = Math.max(...PRESSES.map((p) => bell(tau, p, p + 0.12, p + 0.3, p + 0.55)))
  hand(ctx, at.x, at.y, 2.1, press, DAY.lamp, DAY.raised, seg(tau, 0.5, 0.9) * (1 - seg(tau, 3.2, 3.6)))
  // «Esc»: un cerco de tinta
  ring(ctx, esc[0], esc[1], esc[2] / 2 + 16, 24, ease.io(seg(tau, 3.0, 3.7)), 11)
  ctx.restore()
}

/** El emblema del agente propuesto, trazo a trazo, en su hueco de la tarjeta. */
function glyph(ctx: Ctx, g: Inside, paths: GlyphPath[], r: Rect, p: number): void {
  if (p <= 0) return
  const k = (r[2] / 24) * g.s
  const o = g.pt(r[0], r[1])
  const tone = (v: string | null): string => {
    const m = v?.match(/--(?:wash-)?([a-z]+)/)?.[1] ?? 'ink'
    return (DAY as unknown as Record<string, string>)[m] ?? DAY.ink
  }
  const n = paths.length
  paths.forEach((q, i) => {
    const local = clamp(p * n * 1.1 - i)
    if (local <= 0) return
    if (q.fill && q.fill !== 'none') {
      ctx.save()
      ctx.translate(o.x, o.y)
      ctx.scale(k, k)
      ctx.globalAlpha *= q.fo * smooth(local)
      ctx.fillStyle = tone(q.fill)
      ctx.fill(new Path2D(q.d))
      ctx.restore()
    }
    if (q.stroke && q.stroke !== 'none') ink(ctx, svgPath(q.d), { x: o.x, y: o.y, k }, { color: tone(q.stroke), width: q.w, alpha: q.so, tremor: 0.12, seed: 21 + i, progress: local })
  })
}

/**
 * Su puntero (tinta: el de Faro es color lámpara) llega a `at` entre `t0` y `t1` y se queda ahí, leyendo: la luz del
 * faro de la app cae donde se para.
 */
function lookAt(ctx: Ctx, g: Inside, at: { x: number; y: number }, tau: number, t0: number, t1: number): void {
  const go = ease.io(seg(tau, t0, t1))
  const q = g.pt(lerp(at.x + 170, at.x, go), lerp(at.y + 110, at.y, go))
  hand(ctx, q.x, q.y, 1.6 * g.s, 0, DAY.ink, DAY.raised, smooth(seg(tau, t0 - 0.2, t0 + 0.15)))
}

/** Una captura del iPhone a escala `s` y centrada en (fy): el marco y lo que pasa dentro. */
const PH = (name: string, key: string, fallback: Rect): Rect => R(name, key, fallback)

const BEAT: Record<BeatId, (ctx: Ctx, tau: number, len: number) => void> = {
  // La Bitácora entera: arriba lo que le dice, abajo «Lo que viene», que se despliega mientras la cámara baja.
  dia(ctx, tau, len) {
    const d = dimsOf('bitacora-a')
    const c = R('bitacora-a', 'coming', [344, 900, 592, 25])
    const top = clamp((EYE.y - 90) / (d.h * 1.3), 0, 1)
    const low = clamp((c[1] + 150) / d.h, top, 1)
    macWindow(ctx, move(tau, len, [1.3, 0.5, top], [1.38, 0.5, low], d), (g) => {
      g.img('bitacora-a')
      g.wipe('bitacora-b', [0, c[1] - 6, d.w, d.h - c[1] + 6], ease.io(seg(tau, 1.05, 2.5)), 'down', 70)
    }, 1, d)
  },
  // El chat con la página en vivo: el puntero de Faro se desliza y pulsa, la página cambia.
  vivo(ctx, tau, len) {
    const st = R('vivo-2', 'stage', [344, 249, 592, 401])
    const b = move(tau, len, [1.34, 0.5, 0.52], [1.62, (st[0] + st[2] / 2) / MW, (st[1] + st[3] * 0.56) / MH])
    const scroll = ease.io(seg(tau, 1.0, 1.7))
    const turn = ease.io(seg(tau, 2.72, 3.25))
    macWindow(ctx, b, (g) => {
      g.img('vivo-2')
      // lo de alrededor (la línea que cuenta lo que hace) cambia con la página
      g.img('vivo-3', seg(tau, 1.1, 1.6))
      // la página se desplaza dentro de su marco
      ctx.save()
      const a = g.pt(st[0], st[1])
      ctx.beginPath()
      ctx.roundRect(a.x, a.y, st[2] * g.s, st[3] * g.s, 10 * g.s)
      ctx.clip()
      const inner: Rect = [st[0] + 1, st[1] + 1, st[2] - 2, st[3] - 2]
      if (scroll < 1) g.part('vivo-2', inner, 1, 0, -scroll * st[3] * 0.72)
      if (scroll > 0) g.part('vivo-3', inner, 1, 0, (1 - scroll) * st[3] * 0.72)
      g.wipe('vivo-5', inner, turn, 'down', 60)
      ctx.restore()
      // el puntero de Faro: color lámpara con borde de papel, y su anillo al pulsar
      const link = lang === 'es' ? LINK.es : LINK.en
      const p0 = { x: st[0] + st[2] * 0.7, y: st[1] + st[3] * 0.78 }
      const p1 = { x: st[0] + st[2] * link[0], y: st[1] + st[3] * link[1] }
      const p2 = { x: st[0] + st[2] * 0.56, y: st[1] + st[3] * 0.6 }
      const go = ease.io(seg(tau, 1.55, 2.45))
      const away = ease.io(seg(tau, 3.05, 3.8))
      const at = { x: lerp(lerp(p0.x, p1.x, go), p2.x, away), y: lerp(lerp(p0.y, p1.y, go), p2.y, away) - Math.sin(go * Math.PI) * 14 }
      const q = g.pt(at.x, at.y)
      hand(ctx, q.x, q.y, 1.9 * g.s, bell(tau, 2.45, 2.7, 2.85, 3.25), DAY.lamp, DAY.raised, seg(tau, 0.9, 1.3))
      // «Tomar el control»: un cerco de tinta
      const tk = R('vivo-2', 'take', [344, 660, 137, 32])
      ringAround(ctx, g, tk, ease.io(seg(tau, 2.2, 3.1)), 4, 13, 9)
    })
  },
  // El mosaico de artículos y el Lector al lado del chat, con la cita iluminada.
  articulos(ctx, tau, len) {
    const d = dimsOf('articulos-a')
    const lead = R('articulos-a', 'lead', [320, 180, 600, 220])
    const b0 = move(tau, 2.3, [1.18, 0.5, 0.5], [1.32, 0.5, clamp((lead[1] + lead[3] * 0.55) / d.h, 0.34, 0.66)], d)
    const b1 = LOCK ? b0 : macBox(1.26, 0.61, 0.46, EYE.x, EYE.y, d)
    const pan = ease.io(seg(tau, 2.0, 2.95))
    const b: Box = { x: lerp(b0.x, b1.x, pan), y: lerp(b0.y, b1.y, pan), s: lerp(b0.s, b1.s, pan) }
    macWindow(ctx, b, (g) => {
      g.img('articulos-a')
      const target = { x: lead[0] + lead[2] * 0.46, y: lead[1] + lead[3] * 0.56 }
      const from = { x: target.x + 190, y: target.y + 110 }
      const go = ease.io(seg(tau, 0.95, 1.8))
      const q = g.pt(lerp(from.x, target.x, go), lerp(from.y, target.y, go))
      hand(ctx, q.x, q.y, 1.7 * g.s, bell(tau, 1.82, 1.96, 2.08, 2.32), DAY.ink, DAY.raised, seg(tau, 0.75, 1.05) * (1 - seg(tau, 2.15, 2.4)))
      g.wipe('articulos-b', [0, 0, d.w, d.h], ease.io(seg(tau, 2.02, 2.8)), 'right', 120)
      underRect(ctx, g, R('articulos-b', 'lit', [740, 360, 400, 42]), ease.io(seg(tau, 2.85, Math.min(len - 0.3, 3.85))), 8, 4.4, 0.02, 0.96)
    }, 1, d)
  },
  // Presentación en láminas y lámina de elección interactiva: avanza a la segunda y elige la ruta recomendada.
  laminas(ctx, tau, len) {
    const dk = R('laminas-a', 'deck', [254, 150, 592, 410])
    const fy = clamp((dk[1] + dk[3] * 0.5) / MH, 0.35, 0.65)
    macWindow(ctx, move(tau, len, [1.3, 0.5, fy], [1.48, 0.5, fy]), (g) => {
      g.img('laminas-a')
      g.wipe('laminas-b', [0, 0, MW, MH], ease.io(seg(tau, 1.25, 1.9)), 'right', 90)
      const dkB = R('laminas-b', 'deck', dk)
      const dkC = R('laminas-c', 'deck', dkB)
      const opt = R('laminas-b', 'opt', [290, 310, 520, 68])
      g.part('laminas-c', dkB, smooth(seg(tau, 2.95, 3.45)), 0, 0, dkC)
      lampWash(ctx, g, opt, smooth(seg(tau, 3.05, 3.75)) * 0.85)
      const nx = R('laminas-a', 'next', [810, 530, 28, 28])
      const p0 = { x: nx[0] + 130, y: nx[1] + 65 }
      const p1 = { x: nx[0] + nx[2] * 0.5, y: nx[1] + nx[3] * 0.5 }
      const p2 = { x: opt[0] + opt[2] * 0.45, y: opt[1] + opt[3] * 0.55 }
      const go1 = ease.io(seg(tau, 0.6, 1.12))
      const go2 = ease.io(seg(tau, 1.85, 2.7))
      const x = tau < 1.6 ? lerp(p0.x, p1.x, go1) : lerp(p1.x, p2.x, go2)
      const y = tau < 1.6 ? lerp(p0.y, p1.y, go1) : lerp(p1.y, p2.y, go2) - Math.sin(go2 * Math.PI) * 14
      const click = Math.max(bell(tau, 1.12, 1.22, 1.32, 1.48), bell(tau, 2.72, 2.86, 2.98, 3.22))
      const vis = seg(tau, 0.45, 0.75) * (1 - seg(tau, 3.55, 3.9))
      const q = g.pt(x, y)
      hand(ctx, q.x, q.y, 1.7 * g.s, click, DAY.ink, DAY.raised, vis)
    })
  },
  // Usa las apps de la Mac (pintado: la demo de Faro no puede tocar la Mac en la que se rueda).
  mac(ctx, tau, len) {
    macMoment(ctx, tau, len)
  },
  // Prueba visual paso a paso (show_image mode: 'proof'): la cámara baja de Paso 1 a Paso 2.
  prueba(ctx, tau, len) {
    const d = dimsOf('prueba')
    const c1 = R('prueba', 'card1', [254, 150, 592, 340])
    const c2 = R('prueba', 'card2', [254, 540, 592, 340])
    const fy0 = clamp((c1[1] + c1[3] * 0.5) / d.h, 0.25, 0.75)
    const fy1 = clamp((c2[1] + c2[3] * 0.45) / d.h, fy0, 0.78)
    macWindow(ctx, move(tau, len, [1.34, 0.5, fy0], [1.42, 0.5, fy1], d), (g) => {
      g.img('prueba-a')
      const b2 = R('prueba', 'badge2', [c2[0], c2[1] - 28, 68, 22])
      const top2 = Math.min(b2[1], c2[1]) - 10
      g.wipe('prueba', [0, top2, d.w, d.h - top2], ease.io(seg(tau, 1.0, 2.0)), 'down', 72)
      lampWash(ctx, g, c2, smooth(seg(tau, 2.05, 2.8)) * 0.6)
      underRect(ctx, g, R('prueba', 'badge1', [c1[0], c1[1] - 28, 68, 22]), ease.io(seg(tau, 0.55, 1.15)), 5, 4.2)
      underRect(ctx, g, b2, ease.io(seg(tau, 1.85, 2.5)), 9, 4.2)
    }, 1, d)
  },
  // Una gráfica se traza en la conversación, y ella la explora: su puntero llega al día más alto (el de la nómina) y la
  // luz del faro cae sobre él, con su ficha (lo demás se retira bajo un velo de papel).
  grafica(ctx, tau, len) {
    macWindow(ctx, move(tau, len, [1.36, 0.5, 0.5], [1.52, 0.5, 0.54]), (g) => {
      g.img('grafica-a')
      const l = R('grafica-b', 'line', [254, 222, 592, 260])
      g.wipe('grafica-b', [l[0] + 44, l[1] - 4, l[2] - 44, l[3] - 22], ease.io(seg(tau, 0.6, 1.55)), 'right', 30)
      // la luz, solo sobre la gráfica (debajo, la respuesta sigue igual)
      const v = R('grafica-c', 'vis', [254, 150, 592, 333])
      g.part('grafica-c', [v[0] - 4, v[1] - 4, v[2] + 8, v[3] + 8], smooth(seg(tau, 1.85, 2.15)))
      const at = SHOTS['grafica-c'].extra?.at ?? { x: 572, y: 314 }
      lookAt(ctx, g, at, tau, 1.3, 1.85)
    })
  },
  // Finanzas: lo que tiene, la marea de su neto, que se traza de izquierda a derecha, y el pulso del mes; ella lee la
  // marea con su puntero y la cifra grande pasa a ser la de ese día.
  finanzas(ctx, tau, len) {
    macWindow(ctx, move(tau, len, [1.3, 0.5, 0.43], [1.42, 0.5, 0.4]), (g) => {
      g.img('finanzas-a')
      const td = R('finanzas', 'tide', [16, 207, 1068, 116])
      g.wipe('finanzas', [0, td[1] - 14, MW, td[3] + 18], ease.io(seg(tau, 0.5, 1.5)), 'right', 80)
      const pu = R('finanzas', 'pulse', [254, 411, 592, 106])
      g.wipe('finanzas', [pu[0] - 8, pu[1] - 14, pu[2] + 16, pu[3] + 18], ease.io(seg(tau, 0.75, 1.65)), 'right', 50)
      g.img('finanzas-luz', smooth(seg(tau, 1.95, 2.25)))
      const at = SHOTS['finanzas-luz'].extra?.at ?? { x: 887, y: 230 }
      lookAt(ctx, g, at, tau, 1.45, 1.95)
    })
  },
  // La lámpara de la cabecera del chat: dice cuánto le queda al modelo y, al tocarla, despliega su hoja.
  lampara(ctx, tau, len) {
    const tr = R('lampara-a', 'trigger', [920, 14, 140, 30])
    const sh = R('lampara-b', 'sheet', [720, 52, 352, 230])
    const fx1 = clamp((sh[0] + sh[2] * 0.45) / MW, 0.48, 0.72)
    const fy1 = clamp((sh[1] + sh[3] * 0.46) / MH, 0.22, 0.42)
    macWindow(ctx, move(tau, len, [1.34, 0.56, 0.34], [1.66, fx1, fy1]), (g) => {
      g.img('lampara-a')
      const target = { x: tr[0] + tr[2] * 0.48, y: tr[1] + tr[3] * 0.58 }
      const from = { x: target.x - 160, y: target.y + 120 }
      const go = ease.io(seg(tau, 0.55, 1.2))
      const q = g.pt(lerp(from.x, target.x, go), lerp(from.y, target.y, go))
      hand(ctx, q.x, q.y, 1.65 * g.s, bell(tau, 1.22, 1.34, 1.46, 1.66), DAY.ink, DAY.raised, seg(tau, 0.4, 0.7) * (1 - seg(tau, 1.55, 1.8)))
      g.wipe('lampara-b', [Math.max(0, sh[0] - 28), 0, MW - Math.max(0, sh[0] - 28), Math.min(MH, sh[1] + sh[3] + 36)], ease.io(seg(tau, 1.34, 1.95)), 'down', 56)
      underRect(ctx, g, R('lampara-b', 'figure', [744, 74, 210, 40]), ease.io(seg(tau, 2.0, 2.75)), 15, 4.6, 0, 0.88)
    })
  },
  // Faro propone un agente: su emblema se dibuja, ella pulsa «Crear» y aparece su chat.
  sugiere(ctx, tau, len) {
    const card = R('sugiere-a', 'card', [344, 260, 592, 300])
    const fy = (card[1] + card[3] * 0.5) / MH
    // con el chat nuevo, la cámara sube a su nombre y su saludo
    const b0 = move(tau, len, [1.3, 0.5, fy], [1.44, 0.5, fy])
    const b1 = LOCK ? b0 : macBox(1.5, 0.5, 0.3)
    const up = ease.io(seg(tau, 2.7, 3.6))
    const b: Box = { x: lerp(b0.x, b1.x, up), y: lerp(b0.y, b1.y, up), s: lerp(b0.s, b1.s, up) }
    macWindow(ctx, b, (g) => {
      g.img('sugiere-a')
      const m = R('sugiere-a', 'mark', [360, 300, 28, 28])
      glyph(ctx, g, SHOTS['sugiere-a'].extra?.glyph ?? [], m, ease.io(seg(tau, 0.9, 2.0)))
      // ella pulsa «Crear» (su puntero, en tinta: el de Faro es el color de la lámpara)
      const cr = R('sugiere-a', 'create', [344, 520, 90, 34])
      const target = { x: cr[0] + cr[2] * 0.55, y: cr[1] + cr[3] * 0.6 }
      const go = ease.io(seg(tau, 1.6, 2.35))
      const from = { x: target.x + 180, y: target.y + 90 }
      const q = g.pt(lerp(from.x, target.x, go), lerp(from.y, target.y, go))
      hand(ctx, q.x, q.y, 1.7 * g.s, bell(tau, 2.4, 2.5, 2.6, 2.85), DAY.ink, DAY.raised, seg(tau, 1.4, 1.7) * (1 - seg(tau, 2.7, 2.9)))
      // su chat nuevo, con su saludo
      g.wipe('sugiere-b', [0, 0, MW, MH], ease.io(seg(tau, 2.75, 3.45)), 'right', 120)
    })
  },
  // Una pregunta, y la respuesta llega línea a línea.
  recuerda(ctx, tau, len) {
    macWindow(ctx, move(tau, len, RECUERDA[0], RECUERDA[1]), (g) => recuerda(g, tau))
  },
  // La misma conversación, en la Mac y en el bolsillo.
  bolsillo(ctx, tau) {
    const e = ease.io(seg(tau, 0.1, 1.6))
    const from = move(9, 2.9, RECUERDA[0], RECUERDA[1])
    const to = macBox(1.12, 0.5, 0.5, 760, 452)
    macWindow(ctx, { x: lerp(from.x, to.x, e), y: lerp(from.y, to.y, e), s: lerp(from.s, to.s, e) }, (g) => recuerda(g, 9))
    const pe = ease.out(seg(tau, 0.4, 1.9))
    phone(ctx, phoneBox(0.96, lerp(2260, 1612, pe), 452), (g) => g.img('ph-regalo'), 1)
  },
  // En el iPhone: le pide las fotos del Teide de su Mac, y llegan una foto y un vídeo que se ve allí mismo.
  archivos(ctx, tau, len) {
    const film = PH('ph-archivos-b', 'frame', [20, 420, 300, 169])
    const s1 = 1.3
    const e = ease.io(seg(tau, -0.4, len + 0.3))
    const b = phoneMove(e, [0.99, 0.5], [s1, phoneFocus(film, s1)])
    phone(ctx, b, (g) => {
      g.img('ph-archivos-a')
      g.wipe('ph-archivos-b', [0, 0, 393, 852], ease.io(seg(tau, 0.95, 1.85)), 'down', 90)
      // el vídeo se ve: el haz del faro gira dentro de su marco, y una línea de tinta cuenta cuánto lleva
      const play = seg(tau, 1.9, len + 0.6)
      if (play > 0) {
        const a = g.pt(film[0], film[1])
        const loop = temp(8)
        drawLoop(loop.ctx, (tau - 1.9) / 8)
        ctx.save()
        ctx.beginPath()
        ctx.roundRect(a.x, a.y, film[2] * g.s, film[3] * g.s, 12 * g.s)
        ctx.clip()
        ctx.globalAlpha = smooth(seg(tau, 1.9, 2.2))
        const fit = Math.max((film[2] * g.s) / W, (film[3] * g.s) / H)
        ctx.drawImage(loop.canvas, a.x + (film[2] * g.s - W * fit) / 2, a.y + (film[3] * g.s - H * fit) / 2, W * fit, H * fit)
        ctx.restore()
        const y = film[1] + film[3] - 7
        const from = g.pt(film[0] + 12, y)
        const to = g.pt(film[0] + film[2] - 12, y)
        ctx.save()
        ctx.globalAlpha = smooth(seg(tau, 1.9, 2.1))
        pen(ctx, [from, to], col(DAY.raised, 0.75), 3 * g.s, 61, 0.4)
        ctx.restore()
        brush(ctx, [from, { x: lerp(from.x, to.x, 0.5), y: from.y - 1 }, to], { width: 3.4 * g.s, color: DAY.lamp, seed: 62, alpha: 0.95, taper: 0.2, shake: 0.6, progress: Math.max(0.02, play * 0.85) })
      }
      // y ella toca el botón de quedárselo («Guardar»; «Compartir» donde hay hoja de compartir)
      const sh = PH('ph-archivos-b', 'share', [280, 600, 90, 30])
      const c = g.pt(sh[0] + sh[2] / 2, sh[1] + sh[3] / 2)
      finger(ctx, c.x, c.y, g.s, bell(tau, 2.45, 2.65, 2.85, 3.1), seg(tau, 2.7, 3.15))
    })
  },
  // Pagar ya: la tarjeta con el total y el sitio; ella toca «Pagar · Face ID», y la tarjeta se ilumina.
  pagar(ctx, tau, len) {
    const card = PH('ph-pagar', 'card', [20, 300, 353, 380])
    const s1 = 1.5
    const e = ease.io(seg(tau, -0.4, len + 0.3))
    const b = phoneMove(e, [0.99, 0.5], [s1, phoneFocus(card, s1)])
    phone(ctx, b, (g) => {
      g.img('ph-pagar')
      lampWash(ctx, g, card, smooth(seg(tau, 2.1, 2.9)))
      const yes = PH('ph-pagar', 'yes', [24, 600, 200, 44])
      const c = g.pt(yes[0] + yes[2] * 0.4, yes[1] + yes[3] / 2)
      finger(ctx, c.x, c.y, g.s, bell(tau, 1.6, 1.8, 2.0, 2.3), seg(tau, 1.9, 2.4))
      ringAround(ctx, g, PH('ph-pagar', 'proof', [230, 610, 60, 24]), ease.io(seg(tau, 2.0, 2.8)), 7, 10, 5, 3.6)
    })
  },
  // Comprar mañana con un sí de hoy: la tarjeta con su tope; ella dice que sí; pasa una noche; a las 9, el pago hecho.
  encargo(ctx, tau, len) {
    const card = PH('ph-encargo', 'card', [20, 280, 353, 460])
    const done = PH('ph-encargo-manana', 'done', [20, 420, 353, 140])
    const s1 = 1.4
    const e = ease.io(seg(tau, -0.4, 3.4))
    const night = ease.io(seg(tau, 3.0, 3.6))
    const morning = phoneFocus(done, 1.45)
    const b0 = phoneMove(e, [1.05, 0.5], [s1, phoneFocus(card, s1)])
    const b1 = phoneMove(ease.io(seg(tau, 3.6, len + 0.3)), [1.38, morning], [1.48, morning])
    const b: Box = { x: lerp(b0.x, b1.x, night), y: lerp(b0.y, b1.y, night), s: lerp(b0.s, b1.s, night) }
    phone(ctx, b, (g) => {
      const day2 = ease.io(seg(tau, 3.8, 4.4))
      if (day2 < 1) {
        // con el cambio de encuadre ya a oscuras, la tarjeta se va a su sitio de la mañana
        g.img('ph-encargo')
        underRect(ctx, g, PH('ph-encargo', 'cap', [120, 330, 90, 22]), ease.io(seg(tau, 1.0, 1.8)), 5, 4)
        const yes = PH('ph-encargo', 'yes', [24, 680, 200, 44])
        const c = g.pt(yes[0] + yes[2] * 0.4, yes[1] + yes[3] / 2)
        finger(ctx, c.x, c.y, g.s, bell(tau, 1.65, 1.85, 2.0, 2.3), seg(tau, 1.9, 2.4))
        ringAround(ctx, g, PH('ph-encargo', 'proof', [230, 690, 60, 24]), ease.io(seg(tau, 2.0, 2.6)), 9, 10, 5, 3.6)
        lampWash(ctx, g, card, smooth(seg(tau, 2.2, 2.7)) * (1 - night))
      }
      g.wipe('ph-encargo-manana', [0, 0, 393, 852], day2, 'down', 120)
      // a la mañana siguiente, el pago, subrayado
      underRect(ctx, g, PH('ph-encargo-manana', 'paid', [20, 440, 353, 40]), ease.io(seg(tau, 4.4, 5.3)), 13, 4.4, 0.2, 0.92)
    })
  },
  // Búsqueda semántica en esta Mac (bge-m3): «En uso» rodeado en tinta, «nada sale de tu Mac» subrayado.
  significado(ctx, tau, len) {
    const ln = R('significado', 'line', [398, 420, 484, 44])
    const fy = clamp((ln[1] + 28) / MH, 0.32, 0.72)
    macWindow(ctx, move(tau, len, [1.36, 0.5, fy], [1.62, 0.5, fy]), (g) => {
      g.img('significado')
      ringAround(ctx, g, R('significado', 'state', [760, 430, 56, 22]), ease.io(seg(tau, 0.9, 1.7)), 6, 11, 6, 4.0)
      underRect(ctx, g, R('significado', 'nothing', [490, 486, 150, 20]), ease.io(seg(tau, 1.7, 2.65)), 12, 4.5)
    })
  },
  // El Cofre: lo que guarda, y lo que promete.
  cofre(ctx, tau, len) {
    macWindow(ctx, move(tau, len, [1.36, 0.5, 0.46], [1.6, 0.5, 0.38]), (g) => {
      g.img('cofre')
      const l = R('cofre', 'lead', [398, 122, 484, 27])
      // la promesa, subrayada: «…nunca las veo.» / «…I never see them.»
      const tail = lang === 'es' ? COFRE.es : COFRE.en
      const a = g.pt(l[0] + l[2] * tail[0], l[1] + l[3] + 3)
      const z = g.pt(l[0] + l[2] * tail[1], l[1] + l[3] + 3)
      underline(ctx, a.x, z.x, a.y, ease.io(seg(tau, 1.25, 2.1)), 5, 4.6)
    })
  },
}
/** Dónde está, en cada idioma, el enlace que pulsa el puntero de Faro (fracción del marco de la página en vivo). */
const LINK = { es: [0.118, 0.378], en: [0.104, 0.173] }
/** Dónde empieza y acaba «…nunca las veo.» en la primera línea del Cofre (fracción de su ancho). */
const COFRE = { es: [0.47, 0.705], en: [0.49, 0.73] }

/** Cuánta noche hay (0–1) en un instante de un momento: la que pasa en el encargo, entre hoy y mañana a las 9. */
function nightOf(id: BeatId, tau: number): number {
  return id === 'encargo' ? bell(tau, 2.6, 3.05, 3.4, 3.85) : 0
}

const RECUERDA: [Frame, Frame] = [[1.4, 0.5, 0.43], [1.84, 0.5, 0.315]]
/** `tau` grande = ya respondida. */
function recuerda(g: Inside, tau: number): void {
  g.img('regalo-b')
  if (tau > 3) return
  const a = R('regalo-b', 'answer', [344, 184, 592, 79])
  // antes de responder: el hueco, tomado del papel de más abajo
  const lines = Math.max(1, Math.round(a[3] / 27))
  const lh = a[3] / lines
  for (let k = 0; k < lines; k++) {
    const p = ease.io(seg(tau, 0.95 + k * 0.48, 1.6 + k * 0.48))
    const row: Rect = [a[0] - 2, a[1] + k * lh - 1, a[2] + 4, lh + 1]
    if (p < 1) g.part('regalo-b', row, 1, 0, 0, [row[0], row[1] + 300, row[2], row[3]])
    g.wipe('regalo-b', row, p, 'right', 36)
  }
}

function background(ctx: Ctx): void {
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
  ctx.filter = 'none'
  ctx.drawImage(BG.canvas, 0, 0)
  paperOver(ctx, 1)
}

/** El faro de tinta baja a su sitio y resulta ser el de la app. */
export function drawLanding(ctx: Ctx, t: number, frame: number): void {
  const tau = t - LAND0
  const len = APP0 - LAND0
  ctx.fillStyle = DAY.paper
  ctx.fillRect(0, 0, W, H)
  ctx.globalAlpha = seg(tau, 0.2, 1.6)
  ctx.drawImage(BG.canvas, 0, 0)
  ctx.globalAlpha = 1
  paperOver(ctx, 1)
  const win = smooth(seg(tau, 1.15, 2.15))
  vacio(ctx, t, win)
  // el faro grande: del final de la escena del mar a su sitio en la ventana
  const from = lighthouseOnScreen(LAND0)
  const l = R('vacio', 'light', [588, 238.6, 104, 104])
  const b = macBox()
  const k1 = (l[2] / 120) * b.s
  const to = { x: b.x + (l[0] + l[2] * 0.5) * b.s, y: b.y + (l[1] + (100 / 120) * l[3]) * b.s }
  const e = ease.io(seg(tau, 0.05, 1.5))
  const k = Math.exp(lerp(Math.log(from.k), Math.log(k1), e))
  const w = (1 / from.k - 1 / k) / (1 / from.k - 1 / k1)
  const p: Placement = { x: lerp(from.x, to.x, w), y: lerp(from.y, to.y, w), k }
  const fade = 1 - smooth(seg(tau, 1.95, 2.35))
  if (fade > 0) {
    const lamp = lampOf(p)
    beam(ctx, lamp, beamAngle(t), 150 * k, DAY.light, 0.8 * fade, 'multiply', Math.max(2, 0.6 * k))
    lighthouse(ctx, p, { tk: DAY, lit: 1, alpha: fade, seed: 9 + (Math.floor(frame / 5) % 3) })
  }
  ctx.globalAlpha = win
  band(ctx)
  ctx.globalAlpha = 1
  keeper(ctx, frame, seg(tau, 1.6, len - 0.05))
  caption(ctx, words.home, smooth(seg(tau, 0.9, 1.9)))
}

/** Una pantalla de la app en su instante (el fondo incluido: cada capa es opaca). */
function screen(ctx: Ctx, i: number, tau: number, t: number): void {
  background(ctx)
  if (i < 0) vacio(ctx, t)
  else BEAT[BEATS[i].id](ctx, tau, BEATS[i].len)
  band(ctx)
}

/** La noche que pasa por el cuadro: el papel y lo que hay en él con la luz baja (los colores de noche de la app). */
function dusk(ctx: Ctx, night: number): void {
  if (night <= 0) return
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.globalCompositeOperation = 'multiply'
  ctx.globalAlpha = night * 0.82
  ctx.fillStyle = mix(NIGHT.paper, NIGHT.sea, 0.35)
  ctx.fillRect(0, 0, W, H)
  ctx.restore()
}

/** Un momento de la app, solo (sin el faro pequeño ni el rótulo): para los GIF del README (media.ts --clips). */
export function drawBeat(ctx: Ctx, id: BeatId, tau: number): void {
  const i = BEATS.findIndex((b) => b.id === id)
  background(ctx)
  BEAT[id](ctx, tau, BEATS[i].len)
  dusk(ctx, nightOf(id, tau))
}

export function drawApp(ctx: Ctx, t: number, frame: number): void {
  let i = BEATS.length - 1
  while (i > 0 && t < beatStart(i)) i--
  const beat = BEATS[i]
  const tau = t - beatStart(i)
  const sweeping = beat.sweep && tau < SWEEP
  if (sweeping) {
    // lo anterior, quieto donde quedó, y lo nuevo por donde ya pasó el haz
    screen(ctx, i - 1, i > 0 ? BEATS[i - 1].len : 0, t)
    screen(ALT.ctx, i, tau, t)
    reveal(ctx, ALT.canvas, tau / SWEEP)
  } else screen(ctx, i, tau, t)
  const night = nightOf(beat.id, tau)
  dusk(ctx, night)
  keeper(ctx, frame, 1, sweeping ? tau / SWEEP : -1, night, seg(tau, 2.6, 3.85))
  // el rótulo cambia con el barrido (si es el mismo que el anterior, se queda)
  const prev = i > 0 ? words.beats[BEATS[i - 1].cap] : words.home
  const now = words.beats[beat.cap]
  if (prev === now) caption(ctx, now, 1, night)
  else {
    caption(ctx, prev, 1 - smooth(seg(tau, 0, 0.4)))
    caption(ctx, now, smooth(seg(tau, 0.45, 1.0)), night)
  }
}

/** La última pantalla de la app, quieta, para que el cierre la barra. */
export function lastScreen(ctx: Ctx, t: number): void {
  const i = BEATS.length - 1
  screen(ctx, i, BEATS[i].len, t)
}
export { background, caption, keeper, phone, phoneBox, reveal, sweepAngle, KEEPER_LAMP }
/** Una captura cualquiera dentro del marco del iPhone (para las imágenes del README). */
export function phoneWith(ctx: Ctx, b: Box, img: ImageBitmap): void {
  phone(ctx, b, () => ctx.drawImage(img, b.x, b.y, 393 * b.s, 852 * b.s))
}
export const paperBackdrop = (): OffscreenCanvas => BGP.canvas
/** Una captura tal cual (para la imagen de compartir). */
export const shotImage = (name: string): ImageBitmap => SHOTS[name].img
