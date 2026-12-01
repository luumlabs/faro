// Noche en el mar, el faro que se enciende, el haz que ordena lo que flota y el amanecer que trae consigo.
// Un solo «mundo» (1920×1080) visto por una cámara; se pinta de noche o de día con los colores de la app
// (tokens.css: su modo oscuro y su modo claro), y el paso de uno a otro lo hace el propio haz al girar.
import { bell, clamp, col, DAY, ease, H, lerp, mix, NIGHT, noise1, rng, seg, smooth, W, type Pt, type Tokens } from '../engine/core.ts'
import { beam, boat, ink, lampOf, lighthouse, svgPath, type Placement } from '../engine/ink.ts'
import { blob, ellipsePts, glow, sheet, temp, wash, type Ctx, type Sheet } from '../engine/paint.ts'
import { BEAM_START, DAWN0, DAWN1, LAMP_ON, LAND0, OMEGA, sweepAt } from '../timing.ts'

export const HORIZON = 560
/** El faro en el mundo: el pie de la torre, y lo que mide una unidad de su dibujo. */
export const LH: Placement = { x: 1420, y: 553, k: 1.7 }
const LAMP = lampOf(LH)
const RAD = Math.PI / 180

// ── La cámara ────────────────────────────────────────────────────────────────────────────────────────────────────────
export interface Cam { x: number; y: number; z: number }
const KEYS: [number, number, number, number][] = [
  // muy cerca del bote: ella, su farolillo y lo que tiene alrededor
  [0, 640, 676, 2.2],
  [2.3, 640, 676, 2.14],
  // …y hacia atrás, despacio, hasta ver cuánto hay
  [LAMP_ON - 0.7, 960, 548, 1.0],
  [LAMP_ON + 2.8, 960, 548, 1.03],
  // baja a ver de cerca lo que hace el haz
  [LAMP_ON + 4.7, 770, 736, 1.44],
  [LAMP_ON + 7.4, 790, 742, 1.48],
  [LAMP_ON + 11.0, 1050, 566, 1.12],
  // y sigue al bote hasta el faro
  [DAWN1 - 0.4, 1352, 492, 3.25],
  [LAND0 + 0.3, 1420, 472, 4.25],
]
/**
 * La cámara quieta (el GIF de la cabecera del README, media.ts --hero-gif): ni se acerca ni se mece, porque un GIF solo
 * guarda lo que cambia de un fotograma a otro. Sin ella (null, lo de siempre) manda KEYS.
 */
let LOCKED: Cam | null = null
export const lockSeaCamera = (c: Cam | null): void => {
  LOCKED = c
}
export function camera(t: number): Cam {
  if (LOCKED) return LOCKED
  let i = 0
  while (i < KEYS.length - 2 && t > KEYS[i + 1][0]) i++
  const a = KEYS[i]
  const b = KEYS[i + 1]
  const u = smooth(seg(t, a[0], b[0]))
  const z = Math.exp(lerp(Math.log(a[3]), Math.log(b[3]), u))
  // al acercarse, la posición sigue al zoom (y no al tiempo): el punto de destino no «resbala»
  const w = a[3] === b[3] ? u : (1 / a[3] - 1 / z) / (1 / a[3] - 1 / b[3])
  // un vaivén muy lento, como quien mira desde otra barca (se apaga al llegar a tierra)
  const sway = 1 - smooth(seg(t, DAWN0 + 6, DAWN1))
  return { x: lerp(a[1], b[1], w) + (Math.sin(t * 0.41) * 5 * sway) / z, y: lerp(a[2], b[2], w) + (Math.sin(t * 0.57 + 1) * 3.4 * sway) / z, z }
}
const S = (c: Cam, x: number, y: number): Pt => ({ x: (x - c.x) * c.z + W / 2, y: (y - c.y) * c.z + H / 2 })
/** Lo cerca que está algo que flota: 0 en el horizonte, ~1 en primer término. */
const depth = (y: number): number => lerp(0.2, 1.22, clamp((y - HORIZON) / 400))

// ── El haz ───────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Ángulo (lienzo) de la cuña principal: nace arriba a la izquierda y baja, barriendo hacia el espectador. */
export const beamAngle = (t: number): number => (180 - BEAM_START) * RAD - Math.max(0, OMEGA * (t - LAMP_ON - 0.5)) * RAD
const HALF = Math.atan(34 / 150)
const HALF_BACK = Math.atan(22 / 150)
const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a))
/** Cuánta luz del haz cae en un punto del mundo (0–1). */
function lit(t: number, x: number, y: number): number {
  const on = seg(t, LAMP_ON, LAMP_ON + 1.4)
  if (on <= 0) return 0
  const a = Math.atan2(y - LAMP.y, x - LAMP.x)
  const th = beamAngle(t)
  const d = Math.abs(wrap(a - th))
  const d2 = Math.abs(wrap(a - th - Math.PI))
  const main = 1 - smooth(seg(d, HALF * 0.45, HALF * 1.2))
  const back = (1 - smooth(seg(d2, HALF_BACK * 0.45, HALF_BACK * 1.2))) * 0.6
  const far = 1 - smooth(seg(Math.hypot(x - LAMP.x, y - LAMP.y), 700, 1900)) * 0.55
  return Math.max(main, back) * far * on
}
/** Inclinación bajo el horizonte (grados) de un punto visto desde la linterna: para saber cuándo le llega el haz. */
const phiOf = (x: number, y: number): number => {
  const a = Math.atan2(y - LAMP.y, LAMP.x - x) / RAD
  return a < BEAM_START ? a + 360 : a
}

// ── Lo que flota ─────────────────────────────────────────────────────────────────────────────────────────────────────
type Kind = 'sobre' | 'factura' | 'nota' | 'ventana' | 'aviso'
interface Floating { kind: Kind; x: number; y: number; rot: number; ph: number; seed: number; size: number; at: number; len: number; hero: boolean }
const SHAPES: Record<Kind, { body: Pt[]; lines: Pt[][]; water: number }> = {
  sobre: { body: svgPath('M-50 -32 L50 -32 L50 32 L-50 32 Z')[0], lines: [], water: 20 },
  factura: { body: svgPath('M-30 -46 L30 -46 L30 40 L22 46 L14 40 L6 46 L-2 40 L-10 46 L-18 40 L-26 46 L-30 40 Z')[0], lines: ['M-20 -32 L18 -32', 'M-20 -20 L8 -20', 'M-20 -8 L15 -8', 'M-2 10 L20 10'].flatMap(svgPath), water: 30 },
  nota: { body: svgPath('M-34 -34 L34 -34 L34 18 L18 34 L-34 34 Z')[0], lines: ['M34 18 L18 18 L18 34', 'M-22 -17 L20 -17', 'M-22 -3 L10 -3'].flatMap(svgPath), water: 22 },
  ventana: { body: svgPath('M-52 -22 L52 -22 L52 34 L-52 34 Z')[0], lines: ['M-46 -22 L-42 -36 L-20 -36 L-16 -22', 'M-40 -6 L28 -6', 'M-40 8 L8 8'].flatMap(svgPath), water: 22 },
  aviso: { body: svgPath('M-40 -26 L40 -26 Q46 -26 46 -20 L46 14 Q46 20 40 20 L-14 20 L-26 32 L-24 20 L-40 20 Q-46 20 -46 14 L-46 -20 Q-46 -26 -40 -26 Z')[0], lines: ['M-30 -10 L24 -10', 'M-30 4 L6 4'].flatMap(svgPath), water: 20 },
}
const CHECK = svgPath('M-7 0 L-2 6 L8 -8')
const BIRD_L = svgPath('M0 0 Q-9 -9 -20 -4')
const BIRD_R = svgPath('M0 0 Q9 -9 20 -4')
const BOAT0 = { x: 600, y: 700 }
const BOAT1 = { x: 1322, y: 572 }
let FLOAT: Floating[] = []

function scatter(): void {
  const r = rng(2026)
  const kinds: Kind[] = ['sobre', 'factura', 'nota', 'ventana', 'aviso', 'sobre', 'factura', 'nota', 'aviso', 'sobre']
  const out: Floating[] = []
  const add = (kind: Kind, x: number, y: number, hero: boolean, size = 1): void => {
    out.push({ kind, x, y, rot: (r() - 0.5) * 0.5, ph: r() * 6.28, seed: Math.floor(r() * 1000), size: size * (0.85 + r() * 0.3), at: sweepAt(phiOf(x, y)) + r() * 0.3, len: hero ? 3.0 : 2.3, hero })
  }
  // los tres que se ven de cerca cuando pasa el haz
  add('sobre', 925, 800, true, 1.5)
  add('factura', 450, 812, true, 1.45)
  add('nota', 700, 872, true, 1.4)
  // los que rodean el bote al empezar
  add('aviso', 800, 682, false, 1.15)
  add('ventana', 395, 668, false, 1.1)
  add('nota', 520, 742, false, 1.0)
  add('factura', 772, 760, false, 1.05)
  let guard = 0
  while (out.length < 58 && guard++ < 4000) {
    const y = HORIZON + 22 + Math.pow(r(), 1.35) * 440
    const x = -60 + r() * 2040
    if (Math.abs(x - BOAT0.x) < 150 && Math.abs(y - BOAT0.y) < 62) continue
    if (x > 1210 && x < 1700 && y < 618) continue
    if (out.some((o) => Math.abs(o.x - x) < 78 * depth(y) + 26 && Math.abs(o.y - y) < 40 * depth(y) + 12)) continue
    add(kinds[out.length % kinds.length], x, y, false)
  }
  FLOAT = out.sort((a, b) => a.y - b.y)
}

// ── Los telones (lo que no cambia: cielo, mar, tierra), uno de noche y otro de día ───────────────────────────────────
let BACK_NIGHT: Sheet
let BACK_DAY: Sheet
interface Wave { x: number; y: number; w: number; ph: number; a: number }
let WAVES: Wave[] = []
let STARS: { x: number; y: number; r: number; ph: number }[] = []

function backdrop(tk: Tokens, day: boolean): Sheet {
  const s = sheet()
  const c = s.ctx
  c.fillStyle = tk.paper
  c.fillRect(0, 0, W, H)
  const r = rng(day ? 71 : 33)
  const cloud = (cx: number, cy: number, rx: number, ry: number, color: string, alpha: number, seed: number): void => wash(c, blob(ellipsePts(cx, cy, rx, ry, 26), ry * 0.45, seed, 0.004), color, { alpha, bleed: 46, edge: 0.18, grain: 0.5 })
  if (day) {
    // el cielo del amanecer: las aguadas de la app (mar, arena, luz, rosa) en bandas anchas, como en la Bitácora
    cloud(420, 250, 760, 150, tk.sea, 0.5, 1)
    cloud(1500, 200, 620, 130, tk.sea, 0.42, 2)
    cloud(980, 360, 880, 110, tk.sand, 0.5, 3)
    cloud(300, 470, 620, 80, tk.light, 0.5, 4)
    cloud(1250, 480, 700, 70, tk.rose, 0.34, 5)
    cloud(760, 520, 520, 46, tk.light, 0.42, 6)
  } else {
    // la noche: papel oscuro y el mar de la app en modo oscuro, en nubes bajas
    cloud(500, 240, 820, 170, tk.sea, 0.42, 1)
    cloud(1480, 170, 640, 140, tk.sea, 0.3, 2)
    cloud(1000, 420, 900, 120, tk.sea, 0.5, 3)
    cloud(300, 500, 560, 60, mix(tk.sea, tk.ink, 0.12), 0.4, 4)
    cloud(1500, 505, 620, 50, mix(tk.sea, tk.ink, 0.1), 0.34, 5)
  }
  // el mar
  const g = c.createLinearGradient(0, HORIZON, 0, H)
  if (day) {
    g.addColorStop(0, mix(tk.sea, tk.paper, 0.3))
    g.addColorStop(0.5, mix(tk.sea, tk.paper, 0.12))
    g.addColorStop(1, mix(tk.sea, tk.ink, 0.1))
  } else {
    g.addColorStop(0, mix(tk.sea, tk.paper, 0.22))
    g.addColorStop(0.45, mix(tk.sea, tk.sunk, 0.5))
    g.addColorStop(1, mix(tk.sea, tk.sunk, 0.86))
  }
  const seaPts: Pt[] = []
  for (let x = -40; x <= W + 40; x += 60) seaPts.push({ x, y: HORIZON + noise1(x / 190, 4) * 2.2 })
  seaPts.push({ x: W + 40, y: H + 40 }, { x: -40, y: H + 40 })
  c.save()
  c.filter = 'blur(3px)'
  c.fillStyle = g
  c.beginPath()
  seaPts.forEach((q, i) => (i ? c.lineTo(q.x, q.y) : c.moveTo(q.x, q.y)))
  c.closePath()
  c.fill()
  c.restore()
  for (let i = 0; i < 16; i++) {
    const y = HORIZON + 26 + Math.pow(r(), 1.2) * 470
    const d = depth(y)
    cloud(r() * W, y, (260 + r() * 420) * (0.6 + d * 0.5), (7 + r() * 16) * d, day ? (i % 3 ? mix(tk.paper, tk.sea, 0.25) : mix(tk.sea, tk.ink, 0.16)) : i % 3 ? mix(tk.sea, tk.ink, 0.1) : tk.sunk, day ? 0.42 : 0.4, 20 + i)
  }
  // la punta de tierra donde está el faro
  const land: Pt[] = [{ x: 1196, y: 566 }, { x: 1262, y: 557 }, { x: 1330, y: 552.5 }, { x: 1420, y: 551 }, { x: 1508, y: 552 }, { x: 1590, y: 556 }, { x: 1668, y: 561 }, { x: 1720, y: 567 }, { x: 1600, y: 572 }, { x: 1330, y: 573 }]
  wash(c, blob(land, 1.4, 12, 0.02), day ? tk.sand : mix(tk.sunk, tk.sea, 0.25), { alpha: day ? 0.85 : 0.96, bleed: 3, edge: 0.4, grain: day ? 0.5 : 0.2 })
  return s
}

export function initSea(): void {
  scatter()
  BACK_NIGHT = backdrop(NIGHT, false)
  BACK_DAY = backdrop(DAY, true)
  const r = rng(404)
  WAVES = Array.from({ length: 150 }, () => {
    const y = HORIZON + 10 + Math.pow(r(), 1.5) * 470
    return { x: r() * 2200 - 140, y, w: (26 + r() * 86) * depth(y), ph: r() * 6.28, a: 0.45 + r() * 0.55 }
  })
  STARS = Array.from({ length: 110 }, () => ({ x: r() * W, y: 120 + Math.pow(r(), 0.8) * 400, r: 0.7 + r() * 1.3, ph: r() * 6.28 }))
}

// ── El bote ──────────────────────────────────────────────────────────────────────────────────────────────────────────
const SAIL0 = sweepAt(17.4) + 1.7
const GO0 = SAIL0 + 1.2
const GO1 = DAWN1 - 0.9
function boatAt(t: number): { x: number; y: number; k: number; u: number } {
  const u = ease.io(seg(t, GO0, GO1))
  // una curva suave: primero hacia el horizonte, luego a la orilla
  const x = lerp(BOAT0.x, BOAT1.x, u) + Math.sin(u * Math.PI) * -40
  const y = lerp(BOAT0.y, BOAT1.y, Math.pow(u, 0.8))
  // se hace pequeño con la distancia, hasta quedar a la medida del faro
  return { x, y, k: lerp(5.4, 1.1, Math.pow(u, 0.7)), u }
}

// ── Pintar lo que flota ──────────────────────────────────────────────────────────────────────────────────────────────
function floating(ctx: Ctx, c: Cam, f: Floating, t: number, tk: Tokens, night: boolean, boil: number): void {
  const d = depth(f.y) * f.size
  const u = (t - f.at) / f.len
  if (u >= 1.7) return
  const drift = -t * 2.1 * depth(f.y) + Math.sin(t * 0.21 + f.ph) * 7 * d
  const calm = 1 - ease.out(seg(u, 0, 0.22))
  const lift = ease.out(seg(u, 0, 0.3))
  const bobY = Math.sin(t * 0.9 + f.ph) * 2.6 * d * calm
  const wx = f.x + drift
  const wy = f.y + bobY - lift * 20 * d
  const p = S(c, wx, wy)
  const k = 0.92 * d * c.z
  if (p.x < -160 || p.x > W + 160 || p.y > H + 120) return
  const shape = SHAPES[f.kind]
  const light = night ? Math.max(lit(t, wx, f.y), lift) : 1
  const gone = seg(u, 0.68, 0.98)
  const at: Placement = { x: p.x, y: p.y, k: k * (1 - gone * 0.45), rot: (f.rot + Math.sin(t * 0.6 + f.ph) * 0.06) * calm }
  const seed = f.seed + boil
  const waterY = S(c, 0, f.y + Math.sin(t * 0.9 + f.ph) * 1.2).y + shape.water * 0.42 * k
  // el pájaro de papel: el sobre, ya respondido, se va volando hacia la luz
  if (f.kind === 'sobre' && u > 0.56) {
    const v = seg(u, 0.56, 1.7)
    const e = ease.io(v)
    const from = S(c, wx, f.y - 20 * d)
    const to = S(c, LAMP.x - 14, LAMP.y + 6)
    const bx = lerp(from.x, to.x, e)
    const by = lerp(from.y, to.y, e) - Math.sin(e * Math.PI) * 120 * c.z * (0.4 + depth(f.y) * 0.5)
    const bk = k * lerp(0.62, 0.16, e)
    const flap = Math.sin(t * 7 + f.ph) * 0.42
    const a = bell(v, 0, 0.1, 0.8, 1)
    const color = night ? '#f3ead8' : tk.ink
    ink(ctx, BIRD_L, { x: bx, y: by, k: bk, rot: -flap }, { color, width: 2.6, alpha: a * 0.95, seed, tremor: 0.5 })
    ink(ctx, BIRD_R, { x: bx, y: by, k: bk, rot: flap }, { color, width: 2.6, alpha: a * 0.95, seed, tremor: 0.5 })
    if (u > 0.7) return
  }
  // la chispa: lo que ya está en orden se va con la luz
  if (f.kind !== 'sobre' && u > 0.62) {
    const v = seg(u, 0.62, 1.7)
    const e = ease.io(v)
    const from = S(c, wx, f.y - 20 * d)
    const to = S(c, LAMP.x, LAMP.y)
    const sx = lerp(from.x, to.x, e)
    const sy = lerp(from.y, to.y, e) - Math.sin(e * Math.PI) * 70 * c.z * (0.3 + depth(f.y) * 0.5)
    const a = bell(v, 0, 0.12, 0.75, 1)
    if (night) glow(ctx, sx, sy, (9 + 9 * d) * c.z * (1 - e * 0.5), '#f3cf9c', a * 0.9, 0.05)
    else {
      ctx.fillStyle = col(tk.lamp, a * 0.7)
      ctx.beginPath()
      ctx.arc(sx, sy, 2.2 * c.z, 0, Math.PI * 2)
      ctx.fill()
    }
  }
  if (gone >= 1) return
  ctx.save()
  ctx.globalAlpha *= 1 - gone
  // la sombra en el agua
  {
    ctx.fillStyle = col(night ? NIGHT.sunk : mix(DAY.sea, DAY.ink, 0.3), (night ? 0.5 : 0.28) * (1 - lift * 0.5))
    ctx.beginPath()
    ctx.ellipse(p.x, waterY + 3 * k, 50 * k, 5.5 * k, 0, 0, Math.PI * 2)
    ctx.fill()
  }
  // lo que queda bajo el agua no se ve
  ctx.beginPath()
  ctx.rect(p.x - 140 * k, p.y - 160 * k, 280 * k, waterY - (p.y - 160 * k))
  ctx.clip()
  const paperCol = night ? mix(mix(NIGHT.sand, NIGHT.sea, 0.25), '#f1e7d2', 0.16 + light * 0.84) : DAY.raised
  const inkCol = night ? mix(NIGHT.ink, '#3a332a', smooth(light)) : DAY.ink
  const to = (q: Pt): Pt => {
    const cs = Math.cos(at.rot ?? 0)
    const sn = Math.sin(at.rot ?? 0)
    return { x: at.x + (q.x * cs - q.y * sn) * at.k, y: at.y + (q.x * sn + q.y * cs) * at.k }
  }
  let scale = 1
  let off: Pt = { x: 0, y: 0 }
  const mid = seg(u, 0.2, 0.56)
  if (f.kind === 'nota' && u > 0) {
    // el recordatorio se posa en su día: una hoja de calendario se dibuja alrededor y la nota baja a su casilla
    const e = ease.io(mid)
    scale = lerp(1, 0.4, e)
    off = { x: lerp(0, 11.5, e), y: lerp(0, 11, e) }
    const grid = ['M-46 -40 L46 -40 L46 44 L-46 44 Z', 'M-46 -22 L46 -22', 'M-46 0 L46 0', 'M-46 22 L46 22', 'M-23 -22 L-23 44', 'M0 -22 L0 44', 'M23 -22 L23 44', 'M-28 -47 L-28 -35', 'M28 -47 L28 -35'].flatMap(svgPath)
    if (mid > 0) {
      // la hoja aparece entera (papel claro) y sus líneas se trazan; arriba, la tira del mes
      const page = smooth(seg(mid, 0, 0.22))
      ctx.save()
      ctx.globalAlpha *= page
      ctx.fillStyle = night ? '#f1e7d2' : DAY.raised
      ctx.beginPath()
      svgPath('M-46 -40 L46 -40 L46 44 L-46 44 Z')[0].forEach((q, i) => { const s2 = to(q); i ? ctx.lineTo(s2.x, s2.y) : ctx.moveTo(s2.x, s2.y) })
      ctx.fill()
      ctx.fillStyle = col(night ? '#c98a4e' : tk.rose, 0.85)
      ctx.beginPath()
      svgPath('M-46 -40 L46 -40 L46 -22 L-46 -22 Z')[0].forEach((q, i) => { const s2 = to(q); i ? ctx.lineTo(s2.x, s2.y) : ctx.moveTo(s2.x, s2.y) })
      ctx.fill()
      ctx.restore()
      ink(ctx, grid, at, { color: night ? '#3a332a' : DAY.ink, width: 2, alpha: 0.72 * page, seed, progress: ease.out(seg(mid, 0.05, 0.7)), tremor: 0.8 })
    }
  }
  const body = shape.body.map((q) => ({ x: q.x * scale + off.x, y: q.y * scale + off.y }))
  ctx.fillStyle = f.kind === 'nota' && mid > 0.6 ? mix(paperCol, tk.light, seg(mid, 0.6, 1) * 0.75) : paperCol
  ctx.beginPath()
  body.forEach((q, i) => { const s2 = to(q); i ? ctx.lineTo(s2.x, s2.y) : ctx.moveTo(s2.x, s2.y) })
  ctx.closePath()
  ctx.fill()
  const w = f.hero ? 2.1 : 2.6
  const a0 = night ? lerp(0.5, 0.85, light) : 0.8
  const scaled: Placement = { ...at, x: to(off).x, y: to(off).y, k: at.k * scale }
  ink(ctx, [shape.body], scaled, { color: inkCol, width: w, alpha: a0, seed, tremor: 0.9 })
  if (shape.lines.length) ink(ctx, shape.lines, scaled, { color: inkCol, width: w * 0.85, alpha: a0 * 0.7, seed, tremor: 0.7 })
  if (f.kind === 'sobre') {
    // la solapa se cierra y un punto de lacre la sella
    const e = ease.io(mid)
    const v = lerp(6, -31, e)
    ink(ctx, [[{ x: -50, y: -32 }, { x: 0, y: v }, { x: 50, y: -32 }]], at, { color: inkCol, width: w, alpha: a0 * (1 - e * 0.6), seed, tremor: 0.6 })
    if (e > 0.5) {
      const q = to({ x: 0, y: 2 })
      ctx.fillStyle = col(tk.lamp, seg(e, 0.5, 1))
      ctx.beginPath()
      ctx.arc(q.x, q.y, 6.5 * at.k, 0, Math.PI * 2)
      ctx.fill()
    }
  } else if (f.kind === 'factura') {
    // se sella: un cerco de tinta y su visto bueno
    if (mid > 0) {
      const q = to({ x: 6, y: 20 })
      const ring = ellipsePts(0, 0, 17, 17, 22)
      ink(ctx, [[...ring, ring[0], ring[1]]], { x: q.x, y: q.y, k: at.k, rot: -0.3 }, { color: night ? '#55735a' : tk.ok, width: 3, alpha: 0.95, seed, progress: ease.out(seg(mid, 0, 0.55)), tremor: 0.8 })
      ink(ctx, CHECK, { x: q.x, y: q.y, k: at.k * 1.1 }, { color: night ? '#55735a' : tk.ok, width: 3.4, alpha: 0.95, seed, progress: ease.out(seg(mid, 0.45, 1)), tremor: 0.5 })
    }
  } else if (f.kind === 'ventana') {
    // las pestañas de más se cierran: queda una, y en orden
    const e = ease.io(mid)
    for (const [i, x0] of [-12, 22].entries()) ink(ctx, svgPath(`M${x0} -22 L${x0 + 4} -36 L${x0 + 24} -36 L${x0 + 28} -22`), at, { color: inkCol, width: w, alpha: a0 * (1 - seg(e, i * 0.3, 0.6 + i * 0.3)), seed, tremor: 0.7 })
    if (mid > 0.4) ink(ctx, CHECK, { x: to({ x: 30, y: 16 }).x, y: to({ x: 30, y: 16 }).y, k: at.k * 1.2 }, { color: night ? '#55735a' : tk.ok, width: 3.2, alpha: 0.95, seed, progress: ease.out(seg(mid, 0.4, 1)), tremor: 0.5 })
  } else if (f.kind === 'aviso') {
    // el aviso pendiente (un punto del color de lo que falla) pasa a estar atendido
    const q = to({ x: 40, y: -24 })
    ctx.fillStyle = mix(night ? '#c8623a' : tk.warn, night ? '#6f9a76' : tk.ok, ease.io(mid))
    ctx.globalAlpha *= night ? lerp(0.75, 1, light) : 1
    ctx.beginPath()
    ctx.arc(q.x, q.y, 9 * at.k, 0, Math.PI * 2)
    ctx.fill()
  } else if (f.kind === 'nota' && mid > 0.75) {
    ink(ctx, CHECK, { x: to({ x: -22, y: -30 }).x, y: to({ x: -22, y: -30 }).y, k: at.k * 0.9 }, { color: night ? '#55735a' : tk.ok, width: 3.4, alpha: 0.95, seed, progress: ease.out(seg(mid, 0.75, 1)), tremor: 0.5 })
  }
  ctx.restore()
}

// ── El mundo, de noche o de día ──────────────────────────────────────────────────────────────────────────────────────
/** Cuánto queda del telón (cielo y mar): al final se va y solo queda el papel con el faro dibujado. */
const settle = (t: number): number => smooth(seg(t, DAWN1 - 0.6, LAND0 - 0.2))

function world(ctx: Ctx, t: number, frame: number, night: boolean, c: Cam): void {
  const tk = night ? NIGHT : DAY
  const boil = Math.floor(frame / 5)
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.globalAlpha = 1
  ctx.fillStyle = tk.paper
  ctx.fillRect(0, 0, W, H)
  const fade = night ? 0 : settle(t)
  // el telón, visto por la cámara
  const vw = W / c.z
  const vh = H / c.z
  ctx.globalAlpha = 1 - fade
  ctx.drawImage((night ? BACK_NIGHT : BACK_DAY).canvas, c.x - vw / 2, c.y - vh / 2, vw, vh, 0, 0, W, H)
  ctx.globalAlpha = 1
  const on = seg(t, LAMP_ON, LAMP_ON + 1.6)
  if (night) {
    for (const s of STARS) {
      const p = S(c, s.x, s.y)
      if (p.x < 0 || p.x > W || p.y < 0 || p.y > H) continue
      ctx.fillStyle = col(NIGHT.ink, (0.16 + 0.34 * (0.5 + 0.5 * Math.sin(t * 0.8 + s.ph))) * (1 - on * 0.35))
      ctx.beginPath()
      ctx.arc(p.x, p.y, s.r * Math.sqrt(c.z), 0, Math.PI * 2)
      ctx.fill()
    }
  }
  // las olas: trazos cortos de tinta que van y vienen; donde cae el haz, brillan
  ctx.lineCap = 'round'
  for (const wv of WAVES) {
    const d = depth(wv.y)
    const x = ((wv.x - t * 5 * d + Math.sin(t * 0.3 + wv.ph) * 12 * d + 2400) % 2200) - 140
    const y = wv.y + Math.sin(t * 0.7 + wv.ph) * 1.8 * d
    const p = S(c, x, y)
    if (p.x < -120 || p.x > W + 120 || p.y < -20 || p.y > H + 20) continue
    const w = wv.w * c.z
    const l = night ? lit(t, x, y) : 0
    ctx.strokeStyle = night ? mix(NIGHT.ink, '#f3cf9c', l, (0.1 + l * 0.5) * wv.a) : col(DAY.ink, 0.13 * wv.a * (1 - fade * 0.75))
    ctx.lineWidth = Math.max(1, (1.1 + d * 1.5) * c.z * (night ? 1 + l * 0.6 : 1))
    ctx.beginPath()
    ctx.moveTo(p.x - w / 2, p.y)
    ctx.quadraticCurveTo(p.x - w * 0.12, p.y - 4.5 * d * c.z, p.x + w * 0.16, p.y)
    ctx.quadraticCurveTo(p.x + w * 0.36, p.y + 2.4 * d * c.z, p.x + w / 2, p.y - 0.5 * d * c.z)
    ctx.stroke()
  }
  // el faro (el de la app): apenas una silueta hasta que se enciende
  const lh: Placement = { x: S(c, LH.x, LH.y).x, y: S(c, LH.x, LH.y).y, k: LH.k * c.z }
  const lamp = S(c, LAMP.x, LAMP.y)
  if (night && on > 0) {
    glow(ctx, lamp.x, lamp.y, 150 * c.z, '#e9b872', on * 0.6, 0.02)
    glow(ctx, lamp.x, lamp.y, 34 * c.z, '#fff1d6', on * 0.9, 0.05)
  }
  lighthouse(ctx, lh, { tk, lit: on, alpha: night ? lerp(0.2, 1, on) : 1, seed: 9 + (boil % 3), washes: night ? lerp(0.5, 1, on) : 1, ground: !night })
  // lo que flota, de lejos a cerca, con el bote en su sitio
  const b = boatAt(t)
  const bob = Math.sin(t * 0.85) * 2.4 * (b.k / 5.4)
  const hope = ease.io(seg(t, sweepAt(17.4) - 0.2, sweepAt(17.4) + 2.2))
  const sail = ease.io(seg(t, SAIL0, SAIL0 + 1.8))
  let drawn = false
  const drawBoat = (): void => {
    drawn = true
    const p = S(c, b.x, b.y + bob)
    const k = b.k * c.z
    // su sombra en el agua
    ctx.fillStyle = col(night ? NIGHT.sunk : mix(DAY.sea, DAY.ink, 0.35), (night ? 0.55 : 0.3) * (1 - fade * 0.6))
    ctx.beginPath()
    ctx.ellipse(p.x, p.y + 3.2 * k, 17 * k, 1.9 * k, 0, 0, Math.PI * 2)
    ctx.fill()
    const lantern = night ? (0.75 + 0.25 * noise1(t * 3.1, 5)) * lerp(1, 0.3, smooth(seg(t, LAMP_ON - 4.6, LAMP_ON - 0.8))) * (1 - seg(t, sweepAt(17.4), sweepAt(17.4) + 2.5)) : 0
    boat(ctx, { x: p.x, y: p.y, k, rot: Math.sin(t * 0.62) * 0.03 }, { tk, hope: hope - (1 - hope) * 0.5 * smooth(seg(t, 2.5, LAMP_ON - 1)), sail, lantern, seed: 9 + (boil % 3) })
    // la estela, mientras navega
    const moving = bell(b.u, 0.02, 0.15, 0.9, 1)
    if (moving > 0) {
      ctx.strokeStyle = col(tk.ink, 0.22 * moving)
      ctx.lineWidth = Math.max(1, 0.5 * k)
      for (let i = 0; i < 3; i++) {
        const x0 = p.x - (16 + i * 9) * k
        ctx.beginPath()
        ctx.moveTo(x0, p.y + (2.4 + i * 0.7) * k)
        ctx.quadraticCurveTo(x0 - 5 * k, p.y + (1.4 + i * 0.7) * k, x0 - (10 + i * 2) * k, p.y + (2.6 + i * 0.7) * k)
        ctx.stroke()
      }
    }
  }
  for (const f of FLOAT) {
    if (!drawn && f.y > b.y) drawBoat()
    floating(ctx, c, f, t, tk, night, boil % 4)
  }
  if (!drawn) drawBoat()
}

let ALT: Sheet
/** El haz sobre la imagen: de noche se suma; de día tiñe el papel, como en la app. */
function drawBeam(ctx: Ctx, t: number, c: Cam, day: number): void {
  const on = seg(t, LAMP_ON + 0.2, LAMP_ON + 2)
  if (on <= 0) return
  const lamp = S(c, LAMP.x, LAMP.y)
  const th = beamAngle(t)
  const reach = 2300 * Math.max(1, c.z * 0.8)
  if (day < 1) beam(ctx, lamp, th, reach, '#f0c078', on * (1 - day) * 0.82, 'screen', 9 * c.z)
  if (day > 0) beam(ctx, lamp, th, reach * 0.55, DAY.light, on * day * 0.8, 'multiply', 3 * c.z)
}

/** La escena entera: noche, haz, amanecer. Devuelve cuánto día hay ya (para las franjas y el acabado). */
export function drawSea(ctx: Ctx, t: number, frame: number): number {
  ALT ??= sheet()
  const c = camera(t)
  if (t >= DAWN1) {
    world(ctx, t, frame, false, c)
    drawBeam(ctx, t, c, 1)
    return 1
  }
  world(ctx, t, frame, true, c)
  if (t <= DAWN0) {
    drawBeam(ctx, t, c, 0)
    return 0
  }
  // el día llega detrás de las dos cuñas del haz: dos abanicos que se abren desde la linterna
  world(ALT.ctx, t, frame, false, c)
  const lamp = S(c, LAMP.x, LAMP.y)
  const th = beamAngle(t)
  const m = temp(5)
  m.ctx.filter = `blur(${Math.round(22 * Math.sqrt(c.z))}px)`
  m.ctx.fillStyle = '#fff'
  for (const [from, to] of [[Math.PI / 2, th], [-Math.PI / 2, th + Math.PI]]) {
    m.ctx.beginPath()
    m.ctx.moveTo(lamp.x, lamp.y)
    m.ctx.arc(lamp.x, lamp.y, 4200, from, to, true)
    m.ctx.closePath()
    m.ctx.fill()
  }
  m.ctx.filter = 'none'
  m.ctx.globalCompositeOperation = 'source-in'
  m.ctx.drawImage(ALT.canvas, 0, 0)
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.globalAlpha = 1
  ctx.drawImage(m.canvas, 0, 0)
  // la última rendija de noche no se cierra de golpe: se deshace
  const melt = smooth(seg(t, DAWN1 - 2.2, DAWN1 - 0.4))
  if (melt > 0) {
    ctx.globalAlpha = melt
    ctx.drawImage(ALT.canvas, 0, 0)
    ctx.globalAlpha = 1
  }
  const day = seg(t, DAWN0, DAWN1)
  drawBeam(ctx, t, c, day * 0.5)
  return day
}

/** Dónde y a qué tamaño queda el faro en pantalla en el instante `t` (para que la app lo recoja). */
export function lighthouseOnScreen(t: number): Placement {
  const c = camera(t)
  const p = S(c, LH.x, LH.y)
  return { x: p.x, y: p.y, k: LH.k * c.z }
}
export const beamOnScreen = (t: number): number => beamAngle(t)
