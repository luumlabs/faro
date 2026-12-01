// La tinta de Faro: los MISMOS trazos que dibuja la app (ui/src/art/Lighthouse.tsx, ActionArt.tsx, chat/Live.tsx),
// leídos de su SVG y pintados en el lienzo con el pulso de una mano. El faro del corto es el de la app.
import { clamp, col, hash, lerp, mix, noise2, smoothPath, type Pt, type Tokens } from './core.ts'
import { GALLERY, LIGHT, ROOF, SHORE, TOWER } from '../../../shared/faro-mark.ts'
import { blob, brush, wash, type Ctx } from './paint.ts'

/** Un `d` de SVG (solo M, L, Q, T y Z en absoluto: lo que usa el arte de Faro) → polilíneas. */
export function svgPath(d: string): Pt[][] {
  const out: Pt[][] = []
  const tok = d.match(/[MLQTZ]|-?\d*\.?\d+/g) ?? []
  let cur: Pt[] = []
  let i = 0
  let cmd = ''
  let last: Pt = { x: 0, y: 0 }
  let ctrl: Pt | null = null
  const num = (): number => Number(tok[i++])
  while (i < tok.length) {
    if (/[MLQTZ]/.test(tok[i])) cmd = tok[i++]
    if (cmd === 'M') {
      if (cur.length > 1) out.push(cur)
      last = { x: num(), y: num() }
      cur = [last]
      ctrl = null
      cmd = 'L'
    } else if (cmd === 'L') {
      last = { x: num(), y: num() }
      cur.push(last)
      ctrl = null
    } else if (cmd === 'Q' || cmd === 'T') {
      const c: Pt = cmd === 'Q' ? { x: num(), y: num() } : ctrl ? { x: 2 * last.x - ctrl.x, y: 2 * last.y - ctrl.y } : last
      const end = { x: num(), y: num() }
      for (let k = 1; k <= 12; k++) {
        const u = k / 12
        cur.push({ x: (1 - u) * (1 - u) * last.x + 2 * (1 - u) * u * c.x + u * u * end.x, y: (1 - u) * (1 - u) * last.y + 2 * (1 - u) * u * c.y + u * u * end.y })
      }
      ctrl = c
      last = end
    } else if (cmd === 'Z') {
      if (cur.length) cur.push({ ...cur[0] })
      if (i < tok.length && !/[MLQTZ]/.test(tok[i])) i++
    } else i++
  }
  if (cur.length > 1) out.push(cur)
  return out
}

/** Reparte puntos cada `step` unidades a lo largo de una polilínea (para que el temblor tenga dónde agarrar). */
function dense(pts: Pt[], step: number): Pt[] {
  const out: Pt[] = [pts[0]]
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]
    const b = pts[i]
    const n = Math.max(1, Math.round(Math.hypot(b.x - a.x, b.y - a.y) / step))
    for (let k = 1; k <= n; k++) out.push({ x: lerp(a.x, b.x, k / n), y: lerp(a.y, b.y, k / n) })
  }
  return out
}

export interface Placement {
  /** Dónde cae el origen del dibujo (en el lienzo) y cuántos píxeles mide una unidad suya. */
  x: number
  y: number
  k: number
  /** Punto del dibujo que va en (x, y). */
  ox?: number
  oy?: number
  rot?: number
  flip?: boolean
}
const place = (p: Placement) => (q: Pt): Pt => {
  let x = (q.x - (p.ox ?? 0)) * p.k * (p.flip ? -1 : 1)
  let y = (q.y - (p.oy ?? 0)) * p.k
  if (p.rot) {
    const c = Math.cos(p.rot)
    const s = Math.sin(p.rot)
    ;[x, y] = [x * c - y * s, x * s + y * c]
  }
  return { x: p.x + x, y: p.y + y }
}

export interface InkOptions {
  color: string
  /** Grosor en unidades del dibujo. */
  width: number
  alpha?: number
  /** Temblor en unidades del dibujo (el feDisplacementMap de la app). */
  tremor?: number
  /** Semilla del pulso: cambia unas pocas veces por segundo y el trazo «hierve». */
  seed?: number
  /** Fracción dibujada (0–1) del conjunto: los trazos se trazan uno tras otro. */
  progress?: number
}

/** Pinta unos trazos del arte de Faro en su sitio, con el pulso de la mano. */
export function ink(ctx: Ctx, paths: Pt[][], p: Placement, o: InkOptions): void {
  const { color, width, alpha = 0.82, tremor = 0.55, seed = 9, progress = 1 } = o
  if (progress <= 0) return
  const to = place(p)
  const n = paths.length
  paths.forEach((path, i) => {
    const local = clamp(progress * n * 1.15 - i)
    if (local <= 0) return
    const pts = dense(path, 2.2).map((q) => {
      // el mismo ruido para todo el dibujo (como el filtro de la app): desplaza según dónde está el punto
      const dx = noise2(q.x * 0.11, q.y * 0.11, seed) * tremor
      const dy = noise2(q.x * 0.11 + 40, q.y * 0.11 + 17, seed + 3) * tremor
      return to({ x: q.x + dx, y: q.y + dy })
    })
    brush(ctx, pts, { width: width * p.k, color, alpha, seed: seed * 7 + i, taper: 0.28, shake: 0, progress: local })
  })
}

/** Una aguada del arte de Faro: polígono del dibujo con el borde corrido. */
export function inkWash(ctx: Ctx, pts: Pt[], p: Placement, color: string, alpha: number, seed = 3, bleed = 1.1): void {
  const to = place(p)
  const world = dense([...pts, pts[0]], 3).map(to)
  wash(ctx, blob(world, 1.6 * p.k, seed, 0.03 / Math.max(0.4, p.k)), color, { alpha, bleed: Math.max(1.2, bleed * p.k), edge: 0.3, grain: 0.35 })
}

const poly = (s: string): Pt[] => s.trim().split(/\s+/).map((q) => ({ x: Number(q.split(',')[0]), y: Number(q.split(',')[1]) }))
const ellipse = (cx: number, cy: number, rx: number, ry: number, n = 22): Pt[] => Array.from({ length: n }, (_, i) => ({ x: cx + Math.cos((i / n) * Math.PI * 2) * rx, y: cy + Math.sin((i / n) * Math.PI * 2) * ry }))

// The film keeps the same lamp and base anchors across its shots.
const MARK_SCALE = 4.75
const LAMP_HEIGHT = (21.6 - 8.2) * MARK_SCALE

export interface LighthouseOptions {
  tk: Tokens
  /** 0 apagado … 1 encendido (la aguada de la linterna). */
  lit?: number
  /** Cuánto se ve (la tinta y las aguadas). */
  alpha?: number
  /** Fracción dibujada de la tinta (para que se trace sola). */
  progress?: number
  /** Las aguadas (0–1). */
  washes?: number
  ground?: boolean
  seed?: number
}

/** El faro de la app. `p.x, p.y` es donde cae el punto (60, 100): el pie de la torre. */
export function lighthouse(ctx: Ctx, p: Placement, o: LighthouseOptions): void {
  const { tk, lit = 1, alpha = 1, progress = 1, washes = 1, ground = true } = o
  ctx.save()
  ctx.translate(p.x, p.y)
  ctx.scale(p.k * MARK_SCALE, p.k * MARK_SCALE)
  ctx.translate(-12, -21.6)
  if (progress < 1) {
    ctx.beginPath()
    ctx.rect(0, 0, 24, 24 * clamp(progress))
    ctx.clip()
  }
  ctx.globalAlpha *= alpha
  ctx.fillStyle = tk.ink
  for (const d of [ROOF, GALLERY, TOWER]) ctx.fill(new Path2D(d))
  if (ground) ctx.fill(new Path2D(SHORE))
  ctx.globalAlpha *= washes * lerp(0.35, 1, lit)
  ctx.fillStyle = tk.warn
  ctx.fill(new Path2D(LIGHT))
  ctx.restore()
}

export const lampOf = (p: Placement): Pt => ({ x: p.x, y: p.y - LAMP_HEIGHT * p.k })

/**
 * El haz de la app: dos cuñas opuestas con un degradado radial (lh-beam). De noche se suma a la imagen (screen) y de
 * día la tiñe (multiply), como en la app. `reach` es el alcance en píxeles.
 */
export function beam(ctx: Ctx, at: Pt, angle: number, reach: number, color: string, strength: number, mode: 'screen' | 'multiply' | 'source-over' = 'screen', soft = 0, back = 0.6): void {
  if (strength <= 0) return
  ctx.save()
  ctx.globalCompositeOperation = mode
  if (soft > 0) ctx.filter = `blur(${soft}px)`
  ctx.translate(at.x, at.y)
  ctx.rotate(angle)
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, reach)
  g.addColorStop(0, col(color, 0.85 * strength))
  g.addColorStop(0.55, col(color, 0.22 * strength))
  g.addColorStop(1, col(color, 0))
  ctx.fillStyle = g
  ctx.beginPath()
  ctx.moveTo(0, 0)
  ctx.lineTo(reach, (-34 / 150) * reach)
  ctx.lineTo(reach, (34 / 150) * reach)
  ctx.closePath()
  ctx.fill()
  if (back > 0) {
    ctx.globalAlpha *= back
    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.lineTo(-reach, (-22 / 150) * reach)
    ctx.lineTo(-reach, (22 / 150) * reach)
    ctx.closePath()
    ctx.fill()
  }
  ctx.restore()
}

// ── El bote (ActionArt «sail»: el que cruza mientras Faro navega) y quien va en él ───────────────────────────────────
const BOAT_HULL = svgPath('M46 52 L74 52 L68 62 L52 62 Z')
const BOAT_HULL_FILL = poly('46,52 74,52 68,62 52,62')

export interface BoatOptions {
  tk: Tokens
  /** 0 = remando encorvada, 1 = erguida mirando la luz. */
  hope?: number
  /** La vela, izada (0–1): de noche va recogida. */
  sail?: number
  /** El farolillo de a bordo (0–1). */
  lantern?: number
  seed?: number
  alpha?: number
}

/** El bote de la app con una persona dentro. `p.x, p.y`: el centro del casco en la línea de flotación (60, 60). */
export function boat(ctx: Ctx, p: Placement, o: BoatOptions): void {
  const { tk, hope = 0, sail = 0, seed = 9, alpha = 1, lantern = 0 } = o
  const at: Placement = { ...p, ox: 60, oy: 60 }
  const to = place(at)
  const fill = (pts: Pt[], color: string, a = 1): void => {
    ctx.save()
    ctx.globalAlpha *= a
    ctx.fillStyle = color
    ctx.fill(smoothPath(pts.map(to), true))
    ctx.restore()
  }
  // a este tamaño la tinta va más fina que en el dibujito de la app (allí mide 26 puntos): el mismo trazo, otra pluma
  const pen = 0.46
  ctx.save()
  ctx.globalAlpha *= alpha
  // el palo y la vela (recogida de noche; se iza cuando llega la luz)
  ink(ctx, svgPath('M60 52 L60 26'), at, { color: tk.ink, width: pen, seed, alpha: 0.55, tremor: 0.25 })
  if (sail > 0.02) {
    const top = lerp(46, 26, sail)
    const tip: Pt[] = [{ x: 60, y: 48 }, { x: 60, y: top }, { x: lerp(62, 76, sail), y: 48 }]
    ctx.save()
    ctx.globalAlpha *= Math.min(1, sail * 1.6)
    ctx.fillStyle = tk.sand
    ctx.beginPath()
    tip.map(to).forEach((q, i) => (i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y)))
    ctx.closePath()
    ctx.fill()
    ink(ctx, [[...tip, tip[0]]], at, { color: tk.ink, width: pen, seed, alpha: 0.8, tremor: 0.3 })
    ctx.restore()
  }
  // la persona: sentada a popa, vencida hacia delante; con la luz se endereza y alza la mano
  // (`hope` por debajo de cero: más vencida todavía)
  const lean = lerp(0.5, 0.05, hope)
  const hip = { x: 53.4, y: 52.6 }
  const sh = { x: hip.x + Math.sin(lean) * 7.6, y: hip.y - Math.cos(lean) * 7.6 }
  const head = { x: sh.x + Math.sin(lean * 1.5) * 3.3, y: sh.y - Math.cos(lean * 1.5) * 3.3 - 0.3 }
  const body: Pt[] = [{ x: hip.x - 2.6, y: hip.y + 0.4 }, { x: hip.x - 2.2, y: lerp(hip.y, sh.y, 0.55) }, { x: sh.x - 2.5, y: sh.y + 0.3 }, { x: sh.x, y: sh.y - 1.5 }, { x: sh.x + 2.4, y: sh.y + 0.6 }, { x: lerp(sh.x, hip.x, 0.5) + 3.2, y: lerp(sh.y, hip.y, 0.55) }, { x: hip.x + 3.4, y: hip.y + 0.4 }]
  fill(body, mix(tk.rose, tk.ink, 0.22))
  ink(ctx, [[...body.slice(0, 7)]], at, { color: tk.ink, width: pen * 0.9, seed, alpha: 0.75, tremor: 0.2 })
  const headPts = ellipse(head.x, head.y, 2.25, 2.4, 14)
  fill(headPts, mix(tk.sand, tk.ink, 0.38))
  ink(ctx, [[...headPts, headPts[0], headPts[1]]], at, { color: tk.ink, width: pen * 0.9, seed, alpha: 0.75, tremor: 0.15 })
  const up = Math.max(0, hope)
  const elbow = { x: lerp(sh.x + 2.6, sh.x + 3.6, up), y: lerp(sh.y + 4.0, sh.y + 0.6, up) }
  const hand = { x: lerp(sh.x + 5.0, sh.x + 6.2, up), y: lerp(sh.y + 5.6, sh.y - 2.6, up) }
  ink(ctx, [[{ x: sh.x + 1.0, y: sh.y + 1.1 }, elbow, hand]], at, { color: tk.ink, width: pen * 1.1, seed, alpha: 0.8, tremor: 0.15 })
  // el casco
  ctx.fillStyle = tk.rose
  ctx.beginPath()
  BOAT_HULL_FILL.map(to).forEach((q, i) => (i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y)))
  ctx.closePath()
  ctx.fill()
  ink(ctx, BOAT_HULL, at, { color: tk.ink, width: pen * 1.15, seed, tremor: 0.3 })
  ink(ctx, svgPath('M49.5 55.2 L70.5 55.2'), at, { color: tk.ink, width: pen * 0.7, seed, alpha: 0.4, tremor: 0.3 })
  if (lantern > 0.01) {
    const l = to({ x: 69.6, y: 48.4 })
    ink(ctx, svgPath('M69.6 52 L69.6 49.8'), at, { color: tk.ink, width: pen * 0.8, seed, alpha: 0.6, tremor: 0.1 })
    const g = ctx.createRadialGradient(l.x, l.y, 0, l.x, l.y, 24 * p.k)
    g.addColorStop(0, col(tk.lamp, 0.5 * lantern))
    g.addColorStop(0.25, col(tk.lamp, 0.14 * lantern))
    g.addColorStop(1, col(tk.lamp, 0))
    ctx.globalCompositeOperation = 'screen'
    ctx.fillStyle = g
    ctx.fillRect(l.x - 24 * p.k, l.y - 24 * p.k, 48 * p.k, 48 * p.k)
    ctx.globalCompositeOperation = 'source-over'
    ctx.fillStyle = col('#f3cf9c', 0.95 * lantern)
    ctx.beginPath()
    ctx.arc(l.x, l.y, 0.95 * p.k, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.restore()
}

// ── El puntero de Faro (chat/Live.tsx `Hand`: flecha color lámpara con borde de papel, y su anillo al pulsar) ─────────
const HAND = svgPath('M2 1.5 L2 18.5 L6.3 14.7 L9.4 21.6 L12.5 20.2 L9.4 13.4 L15 13.4 Z')[0]

/** `press`: 0 suelto … 1 pulsando (el anillo se abre despacio). `k`: tamaño (1 = el de la app, 18×23). */
export function hand(ctx: Ctx, x: number, y: number, k: number, press: number, lamp: string, paper: string, alpha = 1): void {
  if (alpha <= 0) return
  ctx.save()
  ctx.globalAlpha *= alpha
  if (press > 0.01) {
    ctx.globalAlpha *= 0.7 * press
    ctx.strokeStyle = lamp
    ctx.lineWidth = 1.5 * k
    ctx.beginPath()
    ctx.arc(x, y, 11 * k * lerp(0.4, 1, press), 0, Math.PI * 2)
    ctx.stroke()
    ctx.globalAlpha = alpha
  }
  ctx.translate(x - 2 * k, y - 1.5 * k)
  ctx.scale(k, k)
  ctx.beginPath()
  HAND.forEach((q, i) => (i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y)))
  ctx.closePath()
  ctx.shadowColor = 'rgba(0,0,0,0.3)'
  ctx.shadowBlur = 1.5 * k
  ctx.shadowOffsetY = 1 * k
  ctx.fillStyle = lamp
  ctx.fill()
  ctx.shadowColor = 'transparent'
  ctx.lineJoin = 'round'
  ctx.lineWidth = 1.4
  ctx.strokeStyle = paper
  ctx.stroke()
  ctx.restore()
}

/** Azar estable por elemento, para repartir cosas. */
export const pick = (i: number, seed: number, a: number, b: number): number => lerp(a, b, hash(i, seed))
