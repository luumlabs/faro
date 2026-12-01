// El cierre: un último barrido deja el papel limpio y, mientras barre, el faro pequeño ya sube al centro y crece, con
// su haz girando; debajo, el nombre, una línea y dónde vive. El bote, ya en tierra, descansa a su pie.
import { bell, DAY, ease, H, lerp, seg, smooth, W } from '../engine/core.ts'
import { beam, boat, lampOf, lighthouse, type Placement } from '../engine/ink.ts'
import { blob, ellipsePts, SANS, sheet, title, wash, type Ctx, type Sheet } from '../engine/paint.ts'
import { CLOSE0, SWEEP } from '../timing.ts'
import type { Words } from '../text.ts'
import { background, caption, KEEPER, KEEPER_LAMP, lastScreen, reveal, sweepAngle } from './app.ts'

let ALT: Sheet
let WASH: Sheet
const HOME: Placement = { x: W / 2, y: 566, k: 4.1 }

/** La aguada de luz sobre la que la app pone su faro (la del chat vacío), a lo grande. */
function glowWash(): Sheet {
  const s = sheet()
  const cloud = (cx: number, cy: number, rx: number, ry: number, color: string, alpha: number, seed: number): void => wash(s.ctx, blob(ellipsePts(cx, cy, rx, ry, 30), ry * 0.42, seed, 0.004), color, { alpha, bleed: 38, edge: 0.22, grain: 0.55 })
  cloud(1010, 430, 640, 190, DAY.light, 0.5, 1)
  cloud(560, 470, 420, 120, DAY.sand, 0.5, 2)
  cloud(1420, 520, 360, 80, DAY.sea, 0.26, 3)
  cloud(900, 590, 520, 46, DAY.sand, 0.4, 4)
  return s
}

/** El faro en su papel con el haz en un punto de su vuelta (0–1): para el bucle del README. Sin grano ni rótulos. */
export function drawLoop(ctx: Ctx, phase: number): void {
  // papel liso (sin su textura): lo que no cambia de un fotograma a otro no pesa
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.globalAlpha = 1
  ctx.fillStyle = DAY.paper
  ctx.fillRect(0, 0, W, H)
  WASH ??= glowWash()
  ctx.drawImage(WASH.canvas, 0, 0)
  const p: Placement = { x: W / 2, y: 790, k: 5.2 }
  beam(ctx, lampOf(p), phase * Math.PI * 2, 150 * p.k, DAY.light, 0.9, 'multiply', 3.6)
  boat(ctx, { x: p.x - 29 * p.k, y: p.y + 0.2 * p.k, k: p.k * 0.5, rot: -0.04 }, { tk: DAY, hope: 1, sail: 1 })
  lighthouse(ctx, p, { tk: DAY, lit: 1 })
}

/** El faro pequeño camino del centro (0 = en su esquina, 1 = en casa). */
function rising(tau: number): Placement {
  // empieza a subir mientras el haz todavía barre: sin un segundo de papel vacío entre la app y el nombre
  const e = ease.io(seg(tau, 0.3, 2.0))
  const k = Math.exp(lerp(Math.log(KEEPER.k), Math.log(HOME.k), e))
  const w = (1 / KEEPER.k - 1 / k) / (1 / KEEPER.k - 1 / HOME.k)
  return { x: lerp(KEEPER.x, HOME.x, w), y: lerp(KEEPER.y, HOME.y, w), k }
}

/** El papel del cierre en un instante: la aguada de luz, el faro que sube con su haz, el bote, el nombre. */
function closing(ctx: Ctx, tau: number, frame: number, words: Words): void {
  background(ctx)
  WASH ??= glowWash()
  ctx.globalAlpha = smooth(seg(tau, 0.4, 2.5))
  ctx.drawImage(WASH.canvas, 0, 0)
  ctx.globalAlpha = 1
  const p = rising(tau)
  const k = p.k
  const lamp = lampOf(p)
  // su haz, el de la app: gira despacio y tiñe el papel
  const turn = -2.2 + (tau - SWEEP) * 0.34
  beam(ctx, lamp, turn, 150 * k, DAY.light, 0.9 * smooth(seg(tau, 0.6, 2.0)), 'multiply', Math.max(2, 0.7 * k))
  // el bote, varado a su pie
  const rest = smooth(seg(tau, 1.6, 2.8))
  if (rest > 0) boat(ctx, { x: p.x - 29 * k, y: p.y + 0.2 * k, k: k * 0.5, rot: -0.04 }, { tk: DAY, hope: 1, sail: 1, alpha: rest, seed: 9 + (Math.floor(frame / 6) % 3) })
  // el nombre, la línea y dónde vive
  const t0 = SWEEP + 1.2
  title(ctx, 'Faro', W / 2, 722, 132, DAY.ink, smooth(seg(tau, t0, t0 + 1.1)), 1)
  title(ctx, words.line, W / 2, 826, 40, DAY.soft, smooth(seg(tau, t0 + 0.8, t0 + 1.9)), 0.3)
  const a = smooth(seg(tau, t0 + 1.6, t0 + 2.6))
  if (a > 0) {
    ctx.save()
    ctx.globalAlpha = a
    // en la sans de la app, con aire entre letras, y con sus nombres tal como se escriben
    ctx.font = `500 23px ${SANS}`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ;(ctx as unknown as { letterSpacing: string }).letterSpacing = '2.2px'
    ctx.fillStyle = DAY.faint
    ctx.fillText(words.where, W / 2 + 1, 902)
    ctx.restore()
  }
}

export function drawClose(ctx: Ctx, t: number, frame: number, words: Words): void {
  ALT ??= sheet()
  const tau = t - CLOSE0
  const seed = 9 + (Math.floor(frame / 6) % 3)
  if (tau < SWEEP) {
    // el último barrido: la última pantalla, y por donde pasó el haz el papel del cierre, con el faro ya subiendo
    lastScreen(ctx, t)
    closing(ALT.ctx, tau, frame, words)
    reveal(ctx, ALT.canvas, tau / SWEEP)
    const u = tau / SWEEP
    beam(ctx, KEEPER_LAMP, sweepAngle(u), 2400, DAY.light, bell(u, 0, 0.12, 0.86, 1) * 0.95, 'multiply', 10, 0)
    lighthouse(ctx, rising(tau), { tk: DAY, lit: 1, seed })
    caption(ctx, words.beats.cofre, 1 - smooth(seg(tau, 0, 0.45)))
    return
  }
  closing(ctx, tau, frame, words)
  lighthouse(ctx, rising(tau), { tk: DAY, lit: 1, seed })
}
