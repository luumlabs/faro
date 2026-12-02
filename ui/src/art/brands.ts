import type { BrandId, MarkRef } from '../finanzas/marks.ts'
import { AGENT_ART, arc, c, draw, f, GLYPHS, k, O, poly, R, ring, rot, sealSpecs, seedOf, shift, star, T, w as wash, type Spec, type Stroke, type Tone } from './marks-data.ts'

/*
 * Las marcas, interpretadas: lo que cada una tiene de reconocible (su forma, su color), vuelto a dibujar con la
 * mano de Faro como quien apunta un logotipo en un cuaderno, con pluma y un pincel. Todo sale de geometría
 * sencilla escrita aquí: ningún trazado, imagen ni tipografía de nadie. Las letras son las del alfabeto de
 * marks-data.ts.
 *
 * Una marca solo se pone al lado de su propio nombre, para decir de qué servicio es un movimiento, una cuenta o una
 * conexión. Nunca en lo que es de Faro (cabeceras, tarjetas de permiso, avisos, el icono).
 */

/** La aguada de una marca lleva más pigmento que la de un objeto: su color es lo que se reconoce. La tinta, casi toda. */
const w = (tone: Tone, d: string, o = 0.9): Spec => wash(tone, d, Math.min(1.3, o * (tone === 'ink' ? 1.4 : 1.14)))
/** Una ficha de color (el fondo de tantas marcas) y un disco. */
const tile = (tone: Tone, o = 0.86, r = 4.4) => w(tone, R(3, 3, 18, 18, r), o)
const disc = (tone: Tone, o = 0.86, r = 9.2) => w(tone, O(12, 12, r), o)
/** Una línea blanca sobre color, y una del color del papel sobre tinta. */
const wl = (d: string, sw = 1.5, o = 0.96) => c('white', d, sw, o)
const pl = (d: string, sw = 1.5) => c('paper', d, sw, 0.96)
/** Rayos desde un centro. */
function rays(cx: number, cy: number, from: number, to: number, count: number, turn = -90): string {
  let d = ''
  for (let i = 0; i < count; i++) {
    const a = ((turn + (360 * i) / count) * Math.PI) / 180
    const at = (r: number) => `${(cx + r * Math.cos(a)).toFixed(2)} ${(cy + r * Math.sin(a)).toFixed(2)}`
    d += `M${at(from)}L${at(to)}`
  }
  return d
}
const CLOUD = 'M6.6 18.4Q3 18.4 3 15.2Q3 12.4 5.8 12Q6.2 8 10 7.6Q13.2 7.4 14.6 10Q15.6 9.4 16.8 9.6Q19.4 10 19.6 12.6Q21.4 13.4 21.2 15.6Q21 18.4 18 18.4Z'
const PAGE = 'M6 3.6L14.2 3.6L18.4 7.8L18.4 20.4L6 20.4Z'
const PIN = 'M12 20.6Q5.8 13.4 5.8 9.6Q5.8 3.8 12 3.8Q18.2 3.8 18.2 9.6Q18.2 13.4 12 20.6Z'
const PAYPAL_P = 'M6.8 19L8.8 5L13.4 5Q17 5.2 16.4 8.6Q15.8 12 11.8 12L8 12'
const CHASE = [8.2, 3, 15.8, 3, 20.8, 8, 8.2, 8]

// Para los proveedores de IA.
/** Una cápsula de pie: media anchura `r`, largo `L`, centrada en (cx, cy). */
function capsule(cx: number, cy: number, r: number, L: number): string {
  const t = cy - L / 2
  const b = cy + L / 2
  return `M${cx - r} ${t + r}Q${cx - r} ${t} ${cx} ${t}Q${cx + r} ${t} ${cx + r} ${t + r}L${cx + r} ${b - r}Q${cx + r} ${b} ${cx} ${b}Q${cx - r} ${b} ${cx - r} ${b - r}Z`
}
/** El nudo de OpenAI: seis eslabones inclinados, girados de 60 en 60 alrededor del centro, con el hueco en medio. */
const knot = (out: number, r: number, L: number) => [0, 1, 2, 3, 4, 5].map((i) => rot(rot(capsule(12, 12 - out, r, L), 30, 12, 12 - out), i * 60)).join('')
/** La chispa de Claude: rayos desiguales [ángulo, alcance] desde un centro pequeño. */
const SPARK = (
  [
    [-94, 10],
    [-62, 5.8],
    [-34, 8.6],
    [-2, 6.4],
    [28, 9.8],
    [58, 5.6],
    [86, 8.4],
    [120, 9.6],
    [150, 6],
    [182, 9],
    [214, 6.2],
    [244, 9.2],
  ] as const
)
  .map(([a, to]) => {
    const r = (a * Math.PI) / 180
    const p = (d: number) => `${(12 + d * Math.cos(r)).toFixed(2)} ${(12 + d * Math.sin(r)).toFixed(2)}`
    return `M${p(1.2)}L${p(to)}`
  })
  .join('')
/** Un destello de cuatro puntas con los lados hacia dentro (Gemini); `b` los mete más o menos. */
function sparkle(cx: number, cy: number, r: number, b = 0.2): string {
  const q = (x: number, y: number) => `${(cx + x * r).toFixed(2)} ${(cy + y * r).toFixed(2)}`
  return `M${q(0, -1)}Q${q(b, -b)} ${q(1, 0)}Q${q(b, b)} ${q(0, 1)}Q${q(-b, b)} ${q(-1, 0)}Q${q(-b, -b)} ${q(0, -1)}Z`
}
/** Su mitad de arriba a la derecha: por donde Gemini se vuelve violeta. */
function sparkleHalf(cx: number, cy: number, r: number, b = 0.2): string {
  const q = (x: number, y: number) => `${(cx + x * r).toFixed(2)} ${(cy + y * r).toFixed(2)}`
  return `M${q(0, -1)}Q${q(b, -b)} ${q(1, 0)}Q${q(b, b)} ${q(0.18, 0.18)}Q${q(-0.04, 0.04)} ${q(-0.18, -0.18)}Q${q(-b * 0.6, -b)} ${q(0, -1)}Z`
}
const WHALE = 'M2.4 14.4Q2.4 9.4 8.2 9.2Q13 9.2 15.4 12.6Q16.6 13.6 17.2 11Q17.4 8.4 15.4 5Q18 6 18.6 7.4Q19.2 5.6 21.4 4.8Q21.2 10 20 13.6Q18.6 18.4 13.6 18.6Q8 19 4.6 17.6Q2.4 16.6 2.4 14.4Z'
const WHALE_BELLY = 'M4.6 16.4Q9 17.6 14 16.8Q17.4 16 18.8 13.4Q18.4 17.8 13.6 18.2Q8 18.6 4.6 17.2Z'
/** El casco de una góndola: bajo y largo, la popa un poco alzada y la proa alta. */
const GONDOLA = 'M2.4 10.4Q3.2 17.2 8 17.8L14.4 17.8Q18.2 17 18.8 8.8Q16.4 12.8 11.2 13Q5.6 13 2.4 10.4Z'
/** La llama: dos orejas largas, la cara larga y el hocico abajo. */
const LLAMA = 'M7.8 21.4L8 15.4Q6.2 14.4 6.1 11.4Q6 8.6 8.4 7.4L7.6 3.9Q7.4 2.3 8.8 2.5Q10.1 2.8 10.3 6.5Q12 6 13.7 6.5Q13.9 2.8 15.2 2.5Q16.6 2.3 16.4 3.9L15.6 7.4Q18 8.6 17.9 11.4Q17.8 14.4 16 15.4L16.2 21.4'

export const BRAND_ART: Record<BrandId, readonly Spec[]> = {
  // ── Quien cobra ──
  uber: [w('ink', R(2.4, 5, 19.2, 14, 3.6), 0.9), pl(T('Uber', 12, 8.7, 6.6, { center: true }), 1.3)],
  ubereats: [w('ink', R(2.8, 2.8, 18.4, 18.4, 4.2), 0.9), pl(T('Uber', 12, 5.6, 5.2, { center: true }), 1.15), c('green', T('Eats', 12, 12.8, 5.2, { center: true }), 1.2, 1)],
  lyft: [w('pink', R(2.8, 4.4, 18.4, 15.2, 5), 0.86), wl(T('lyft', 12.4, 7.4, 7.6, { center: true, slant: 0.1, gap: 1.1 }), 1.5)],
  cabify: [tile('violet'), wl(T('cabify', 12, 9, 5, { center: true, gap: 0.7 }), 1.1)],
  bolt: [tile('green'), wl(T('Bolt', 12, 8.2, 7.4, { center: true }), 1.5)],
  amazon: [k(T('a', 12, -1.2, 15, { center: true }), 1.7, 0.9), c('orange', 'M4 17.4Q11.4 22 19.4 17', 1.8, 0.95), c('orange', 'M16.6 15.8L19.8 16.6L18.2 19.6', 1.5, 0.95)],
  apple: [
    w('grey', 'M12 8.4Q9.8 6.8 7.8 7.4Q4.8 8.4 5 12.6Q5.2 16.8 7.8 19.2Q9.2 20.6 10.8 19.8Q12 19.2 13.2 19.8Q14.8 20.6 16.2 19.2Q17.8 17.6 18.4 15.6Q16 14.6 16 12Q16 9.8 18 8.8Q16.4 6.8 14.4 7.4Q13 7.8 12 8.4Z', 0.55),
    k('M12 8.2Q9.8 6.6 7.6 7.2Q4.4 8.2 4.6 12.6Q4.9 17 7.6 19.6Q9.2 21 10.8 20.2Q12 19.6 13.2 20.2Q14.8 21 16.4 19.6Q18.2 17.8 18.9 15.6Q16.4 14.6 16.4 12Q16.4 9.8 18.4 8.6Q16.6 6.6 14.4 7.2Q13 7.6 12 8.2'),
    k('M12.2 6.2Q12.2 3.8 15 2.8Q15 5.4 12.2 6.2'),
  ],
  google: [c('red', arc(12, 12, 7.4, 205, 318), 2.7), c('amber', arc(12, 12, 7.4, 150, 205), 2.7), c('green', arc(12, 12, 7.4, 45, 150), 2.7), c('blue', `${arc(12, 12, 7.4, 2, 45)}M19.6 12L12.4 12`, 2.7)],
  microsoft: [w('red', R(3.8, 3.8, 7.6, 7.6, 0.5), 0.85), w('green', R(12.6, 3.8, 7.6, 7.6, 0.5), 0.85), w('sky', R(3.8, 12.6, 7.6, 7.6, 0.5), 0.85), w('amber', R(12.6, 12.6, 7.6, 7.6, 0.5), 0.9)],
  spotify: [disc('green', 0.9), c('dark', 'M6.4 9.6Q12 7.2 18 10.2', 1.7), c('dark', 'M7.2 13Q12 11.2 16.8 13.6', 1.5), c('dark', 'M8.2 16.2Q12 14.9 15.6 16.6', 1.3)],
  netflix: [w('red', 'M5.6 3.6L9.2 3.6L9.2 20.4L5.6 20.4Z', 0.8), w('red', 'M14.8 3.6L18.4 3.6L18.4 20.4L14.8 20.4Z', 0.8), w('red', 'M5.6 3.6L9.2 3.6L18.4 20.4L14.8 20.4Z', 0.95)],
  disney: [disc('navy', 0.9), c('sky', 'M3.8 13.4Q9.6 2.6 20.4 9', 1.4), wl(T('D', 6.4, 10.6, 7.4), 1.6), wl('M16 12.2L16 17.4M13.4 14.8L18.6 14.8', 1.5)],
  hbo: [w('violet', O(12, 12, 10, 6.8), 0.4), k(T('HBO', 12, 8.2, 7.6, { center: true }), 1.8, 0.92), f('ink', O(18.3, 12, 1.05))],
  youtube: [w('red', R(2.4, 5.4, 19.2, 13.2, 4.6), 0.9), f('white', 'M9.8 8.8L15.6 12L9.8 15.2Z', 0.96)],
  starbucks: [
    disc('pine', 0.92, 9.6),
    wl(ring(12, 12, 7.6), 0.8, 0.8),
    wl('M10.1 8.4L10.3 6.8L11.2 7.6L12 6.4L12.8 7.6L13.7 6.8L13.9 8.4', 0.9),
    wl(ring(12, 10.3, 1.5), 0.9),
    wl('M10.3 9.4Q8.6 11.6 9.6 14Q10.2 15.6 9.2 17.2M13.7 9.4Q15.4 11.6 14.4 14Q13.8 15.6 14.8 17.2', 1),
    wl('M8 11.4Q6 12.8 6.6 15Q7.2 16.6 8.6 16M16 11.4Q18 12.8 17.4 15Q16.8 16.6 15.4 16', 1),
    wl('M10.8 13.4Q12 14.6 13.2 13.4', 0.9),
  ],
  mcdonalds: [w('red', R(3, 3, 18, 18, 4.4), 0.86), c('amber', 'M5.6 18.2Q6 6 8.8 6Q11.2 6 12 14.6Q12.8 6 15.2 6Q18 6 18.4 18.2', 2.4, 1)],
  burgerking: [w('orange', 'M4.2 9.6Q4.8 3.8 12 3.8Q19.2 3.8 19.8 9.6Z', 0.92), w('orange', 'M4.2 14.6L19.8 14.6Q19.2 20 12 20Q4.8 20 4.2 14.6Z', 0.92), c('red', 'M4.4 12.1L19.6 12.1', 2.6, 0.95)],
  dominos: [w('red', poly([15.4, 2.6, 21.4, 8.6, 15.4, 14.6, 9.4, 8.6]), 0.9), w('blue', poly([8.6, 9.4, 14.6, 15.4, 8.6, 21.4, 2.6, 15.4]), 0.9), f('white', O(15.4, 8.6, 1.5)), f('white', O(6.8, 15.4, 1.3)), f('white', O(10.4, 15.4, 1.3))],
  mercadona: [
    w('green', 'M4.6 10.6L19.4 10.6L17.6 19.4L6.4 19.4Z', 0.8),
    c('green', 'M7.6 10.4Q8.2 4.4 12 4.4Q15.8 4.4 16.4 10.4', 1.7),
    f('orange', O(9, 13.4, 1.15)),
    f('orange', O(12, 13.4, 1.15)),
    f('orange', O(15, 13.4, 1.15)),
    f('orange', O(10.4, 16.6, 1.15)),
    f('orange', O(13.6, 16.6, 1.15)),
  ],
  carrefour: [w('red', 'M2.6 12L9.8 4.8Q7.4 8.4 7.4 12Q7.4 15.6 9.8 19.2Z', 0.9), w('blue', 'M21.4 12L14.4 4.8L14.4 8.6Q12.6 8 11.2 9.4Q10 10.6 10 12Q10 13.4 11.2 14.6Q12.6 16 14.4 15.4L14.4 19.2Z', 0.9)],
  lidl: [w('blue', R(3, 3, 18, 18, 1.6), 0.86), w('amber', O(12, 12, 7.2), 1), c('red', ring(12, 12, 7.4), 1.3), c('navy', T('Lidl', 12, 9.3, 5.4, { center: true }), 1.2, 1)],
  aldi: [w('navy', R(3.6, 3, 16.8, 18, 3), 0.9), c('orange', R(5.6, 5, 12.8, 14, 2), 1, 0.95), c('sky', 'M8 17.4L12 7L16 17.4M9.6 13.8L14.4 13.8', 1.8, 1)],
  elcorteingles: [w('pine', poly([2.8, 4.6, 21.4, 12, 2.8, 19.4]), 0.9), wl('M5 10.4L11.6 11.2M5 13.6L9.6 13.4', 1, 0.85)],
  walmart: [disc('blue', 0.85, 9.6), c('amber', rays(12, 12, 3.2, 7.2, 6), 2.2, 1)],
  costco: [c('red', T('Costco', 12, 6, 6.2, { center: true, slant: 0.14, squeeze: 0.78, gap: 0.5 }), 1.5, 0.95), c('blue', 'M9 15.8L20.4 15.8M10 18L20.4 18M11 20.2L20.4 20.2', 1.1)],
  target: [c('red', ring(12, 12, 7.8), 2.8, 0.92), f('red', O(12, 12, 3.1), 0.95)],
  wholefoods: [disc('pine', 0.9, 9.6), wl(ring(12, 9.8, 2.7), 1.3), wl('M12.6 6.8Q13.4 4.6 15.8 4.8Q15.2 7 12.6 6.8', 1), wl('M6.8 15L17.2 15M8.2 17.8L15.8 17.8', 1.2, 0.85)],
  instacart: [
    w('orange', 'M12 21Q6.2 14.4 7.2 10.8Q8 8.2 12 8.2Q16 8.2 16.8 10.8Q17.8 14.4 12 21Z', 0.92),
    w('green', 'M12 8.6Q8.8 6.8 8.2 3.4Q11.2 4 12 7Q12.8 4 15.8 3.4Q15.2 6.8 12 8.6Z', 0.92),
  ],
  doordash: [c('red', 'M3.4 8.4L14.2 8.4Q19.8 8.4 19.8 12.2Q19.8 16 14.2 16L11.2 16L8.2 12.4L13.6 12.4', 2.6, 0.92)],
  glovo: [tile('amber', 0.95), w('green', 'M12 19.6Q7.2 13.6 7.2 10.6Q7.2 6 12 6Q16.8 6 16.8 10.6Q16.8 13.6 12 19.6Z', 0.95), f('white', O(12, 10.6, 1.9))],
  zara: [k(T('ZARA', 12, 5.6, 12.8, { center: true, squeeze: 0.5, gap: -0.3 }), 1.2, 0.9)],
  hm: [c('red', T('H', 2.6, 6.8, 10, { slant: 0.16 }), 2, 0.95), c('red', T('&', 10.2, 11.8, 5, {}), 1.2, 0.95), c('red', T('M', 13.6, 6.8, 10, { slant: 0.16 }), 2, 0.95)],
  ikea: [w('blue', R(2.2, 5, 19.6, 14, 1.4), 0.9), w('amber', O(12, 12, 8.6, 5.6), 1), c('navy', T('IKEA', 12, 9.6, 4.8, { center: true }), 1.25, 1)],
  nike: [f('ink', 'M21.6 7.4L8.6 13.2Q5.6 14.4 5.2 12.6Q5 11.4 6.6 9.2Q2.8 12.8 3 15.8Q3.4 18.6 7.6 16.6Z', 0.9)],
  adidas: [c('ink', 'M5.2 19L3.8 16.6', 2.8, 0.9), c('ink', 'M11.6 19L7.8 12.2', 2.8, 0.9), c('ink', 'M18.2 19L11.8 7.6', 2.8, 0.9)],
  ebay: [c('red', T('e', 1.8, 6.6, 7.4), 1.7), c('blue', T('b', 7.2, 6.6, 7.4), 1.7), c('amber', T('a', 12.8, 6.6, 7.4), 1.7), c('green', T('y', 18.4, 6.6, 7.4), 1.7)],
  airbnb: [
    c('coral', 'M12 16.6C10.4 18.8 8 20.6 5.8 19.4C3.6 18 4.4 15.4 5.4 13.2C7 9.8 9.6 4.8 12 4C14.4 4.8 17 9.8 18.6 13.2C19.6 15.4 20.4 18 18.2 19.4C16 20.6 13.6 18.8 12 16.6', 1.7, 0.95),
    c('coral', 'M12 16.6C10.4 14.6 9.4 12.9 9.6 11.4C9.8 10 10.8 9.2 12 9.2C13.2 9.2 14.2 10 14.4 11.4C14.6 12.9 13.6 14.6 12 16.6', 1.7, 0.95),
  ],
  booking: [tile('navy', 0.9), wl(T('B', 6.4, 6.6, 10.8), 1.9), f('sky', O(17.4, 16.2, 1.6), 1)],
  iberia: [w('red', 'M3.6 19.8Q5.6 8 20 3.8Q18 12.6 12.8 19.8Z', 0.9), w('amber', 'M4.2 19.8Q10 15.6 15.8 13.2Q14.6 16.6 12.6 19.8Z', 1)],
  ryanair: [tile('navy', 0.9), c('amber', 'M8 18.6L8 6.4Q14.8 4.4 17.2 9.4Q14.6 12.6 12.6 18.6Z', 1.4, 1), c('amber', 'M10.4 8.6L10.4 16.6M12.6 8.8L12.2 14.4M14.6 9.6L13.6 12.4', 0.9, 1)],
  repsol: [w('orange', 'M3.6 10Q4.4 3.4 12 3.4Q19.6 3.4 20.4 10Z', 0.95), w('red', 'M3.2 11.6L20.8 11.6L20.4 14.8L3.6 14.8Z', 0.9), w('navy', 'M4.2 16.4L19.8 16.4Q17.6 20.8 12 20.8Q6.4 20.8 4.2 16.4Z', 0.9)],
  shell: [
    w('amber', 'M12 20L5.6 17.4Q2.6 13 4.4 8.6Q7 3.6 12 3.6Q17 3.6 19.6 8.6Q21.4 13 18.4 17.4Z', 1),
    c('red', 'M12 20.2L5.6 17.6Q2.4 13 4.2 8.6Q7 3.4 12 3.4Q17 3.4 19.8 8.6Q21.6 13 18.4 17.6Z', 1.5, 0.95),
    c('red', 'M12 18.6L12 6M11.4 18.4L8 7M12.6 18.4L16 7M10.8 18L5.2 10.6M13.2 18L18.8 10.6', 0.9, 0.9),
  ],
  bp: [w('green', star(12, 12, 9.8, 7, 9), 0.9), w('lime', star(12, 12, 7, 4.6, 9, -70), 0.95), w('amber', O(12, 12, 3.4), 1), f('white', O(12, 12, 1.3))],
  movistar: [c('sky', 'M4.2 17.4Q3.4 7.4 7.8 7.4Q10.8 7.4 12 13.6Q13.2 7.4 16.2 7.4Q20.6 7.4 19.8 17.4', 3, 0.95)],
  vodafone: [disc('red', 0.9, 9.6), wl(ring(11.4, 13.6, 3.3), 2.4), wl('M13.6 10.6Q13.2 7.2 16.6 5.6', 2.4)],
  orange: [w('orange', R(3.2, 3.2, 17.6, 17.6, 0.8), 0.95), wl(T('orange', 11.2, 13.4, 4, { center: true, gap: 0.5 }), 0.95)],
  verizon: [k(T('v', 2.6, 3, 14.4), 1.8, 0.9), c('red', 'M12.6 10L15.2 13.6L20.8 4.2', 2.1, 0.95)],
  att: [disc('sky', 0.9, 9.6), wl('M4.6 8.4Q12 5.2 19.4 8.4', 1.5), wl('M3 12.4Q12 9.4 21 12.4', 1.8), wl('M4.4 16.6Q12 14 19.6 16.6', 1.5)],
  tmobile: [c('pink', 'M6 8.6L6 5.6L18 5.6L18 8.6M12 5.6L12 18.6M9.2 18.6L14.8 18.6', 2.2, 0.95), f('pink', R(2.8, 11.2, 3.2, 3.2, 0.3)), f('pink', R(18, 11.2, 3.2, 3.2, 0.3))],
  paypal: [c('sky', shift(PAYPAL_P, 2.8, 2.4), 2.4, 0.95), c('navy', PAYPAL_P, 2.4, 0.95)],
  venmo: [tile('sky', 0.92), wl('M6.6 7.4L10.4 17.4Q15.8 11.6 16.6 6.2', 2.3)],
  cashapp: [tile('green', 0.9, 5), wl(T('S', 12, 6.6, 10.8, { center: true }), 1.8), wl('M12 4.8L12 6.4M12 17.6L12 19.2', 1.6)],
  visa: [c('navy', T('VISA', 12.4, 8, 8, { center: true, slant: 0.2, gap: 1 }), 1.7, 0.95), c('amber', 'M3.2 9.4Q4.6 7.8 6 8.6', 1.9, 1)],
  mastercard: [w('red', O(8.4, 12, 6.6), 0.9), w('amber', O(15.6, 12, 6.6), 0.85)],
  amex: [w('blue', R(3, 3, 18, 18, 1.4), 0.9), wl(T('AM', 12, 5.6, 5.6, { center: true }), 1.4), wl(T('EX', 12, 13, 5.6, { center: true }), 1.4)],

  // ── Los bancos ──
  chase: [0, 90, 180, 270].map((turn) => w('blue', rot(poly(CHASE), turn), 0.9)),
  bankofamerica: [c('blue', 'M3.4 13L10.4 9.4M3.4 16.4L10.4 12.8M3.4 19.8L10.4 16.2', 2, 0.92), c('red', 'M12.4 8.4L20.6 4.2M12.4 11.8L20.6 7.6M12.4 15.2L20.6 11', 2, 0.92)],
  wellsfargo: [w('red', R(3, 3, 18, 18, 1.2), 0.9), c('amber', T('WELLS', 12, 6.6, 4.4, { center: true, squeeze: 0.86, gap: 0.6 }), 1.05, 1), c('amber', T('FARGO', 12, 13.2, 4.4, { center: true, squeeze: 0.86, gap: 0.6 }), 1.05, 1)],
  citi: [c('navy', T('citi', 12, 9.6, 9.4, { center: true, gap: 1 }), 1.7, 0.95), c('red', 'M7.4 9.8Q12.2 3.2 17.4 9.6', 1.7, 0.95)],
  capitalone: [c('navy', T('One', 11.2, 10.6, 7.2, { center: true, slant: 0.12 }), 1.6, 0.95), c('red', 'M6.4 9.8Q13.6 2.4 21.2 6.2Q16.2 6 12.6 9', 1.6, 0.95)],
  usbank: [w('red', 'M4 4.4L16 4.4L16 13Q16 18 10 20Q4 18 4 13Z', 0.9), wl(T('us', 10, 4.6, 9.4, { center: true }), 1.6), c('blue', 'M19.4 5.4L19.4 16.6', 2.2, 0.92)],
  discover: [k(T('D', 3.2, 7.4, 9.2), 1.7, 0.9), w('orange', O(15.8, 12, 5.6), 0.95), w('amber', O(14.6, 10.8, 2.6), 0.6)],
  schwab: [w('sky', R(3, 3, 18, 18, 1.2), 0.92), wl(T('charles', 11.4, 5.8, 4.2, { center: true, slant: 0.16, squeeze: 0.8, gap: 0.5 }), 0.85, 0.9), wl(T('SCHWAB', 12, 13, 4.6, { center: true, squeeze: 0.7, gap: 0.7 }), 1.1)],
  santander: [
    w('red', 'M12 3.2Q14.8 6.4 13.6 9.6Q16.6 8.2 16 5Q19.6 8.6 18.6 12.2Q20.8 13.2 20.8 15.2Q20.6 20.6 12 20.8Q3.4 20.6 3.2 15.2Q3.2 13.2 5.4 12.2Q4.4 8.6 8 5Q7.4 8.2 10.4 9.6Q9.2 6.4 12 3.2Z', 0.92),
    wl('M6 14.6Q12 11.4 18 14.6', 1.1, 0.9),
  ],
  bbva: [w('sky', O(12, 12, 10.6, 5.6), 0.3), c('navy', T('BBVΛ', 12, 8.6, 6.8, { center: true, gap: 0.8 }), 1.7, 0.95)],
  caixabank: [w('blue', star(11.6, 9.4, 8, 3.1, 5, -84), 0.95), f('red', O(8, 18.6, 2.1), 0.95), f('amber', O(15.4, 19, 2.1), 1)],
  sabadell: [disc('sky', 0.92, 9.6), wl(T('S', 12, 6.4, 11.2, { center: true }), 2)],
  ing: [c('navy', T('ING', 9.4, 8.2, 7.6, { center: true }), 1.7, 0.95), w('orange', 'M17.4 6.2Q20.6 6.4 21.2 10Q21.8 14.4 19.4 17.8Q17.6 15.2 16.8 12Q16.2 8.6 17.4 6.2Z', 0.95)],
  n26: [w('teal', O(12, 12, 10.4, 6.4), 0.3), k(T('N26', 12, 7.2, 8, { center: true }), 1.6, 0.9), k('M9.4 18.2L21 18.2', 1.4)],
  revolut: [w('sky', O(12.4, 12, 8, 9), 0.4), k(T('R', 12, 5.4, 13, { center: true }), 2.3, 0.92)],
  wise: [tile('lime', 0.95, 4.8), c('dark', 'M5 12.8L8.8 8.4L6 8.4M8.8 8.4L19 8.4L13.4 18.6M5 12.8L16.4 12.8', 1.7, 0.92)],
  monzo: [c('sky', 'M5 18.6L5 8', 2.8), c('coral', 'M5.2 7.4L11.6 13.4', 2.8), c('amber', 'M12.4 13.4L18.8 7.4', 2.8), c('green', 'M19 8L19 18.6', 2.8)],
  barclays: [
    w(
      'sky',
      'M12 4Q10.4 4 9.8 5.4L8.2 5.8L9.8 6.6Q9.8 8 10.8 8.8Q7 7.4 3.2 8.4Q4.4 9.6 5.6 9.9Q4.2 10.8 3.6 12.2Q5.4 12.2 6.4 11.9Q5.6 13.2 5.8 14.8Q7.6 14 8.6 13Q9 15.4 10 16.6L9 19.8L12 18.4L15 19.8L14 16.6Q15 15.4 15.4 13Q16.4 14 18.2 14.8Q18.4 13.2 17.6 11.9Q18.6 12.2 20.4 12.2Q19.8 10.8 18.4 9.9Q19.6 9.6 20.8 8.4Q17 7.4 13.2 8.8Q14.2 8 14.2 6.4Q14 4 12 4Z',
      0.95,
    ),
  ],
  hsbc: [w('red', poly([2.4, 12, 7.4, 6.8, 7.4, 17.2]), 0.92), w('red', poly([21.6, 12, 16.6, 6.8, 16.6, 17.2]), 0.92), w('red', poly([7.4, 6.8, 16.6, 6.8, 12, 12]), 0.92), w('red', poly([7.4, 17.2, 16.6, 17.2, 12, 12]), 0.92)],
  deutschebank: [c('navy', R(4, 4, 16, 16, 0.4), 2.1, 0.95), c('navy', 'M8.8 16.6L15.2 7.4', 2.4, 0.95)],
  bnp: [w('pine', R(3, 3, 18, 18, 3), 0.92), f('white', star(7.2, 16.6, 2, 0.8, 4)), f('white', star(10.4, 12, 2.2, 0.9, 4)), f('white', star(14.6, 8.6, 2.3, 0.95, 4)), f('white', star(18.2, 6, 1.6, 0.7, 4))],
  unicredit: [disc('red', 0.92, 9.6), wl('M8.2 10.8L13.2 7L13.2 17.6', 2.1), wl('M13.4 11.6L17.2 9.8', 1.5)],
  nubank: [c('violet', 'M5 16.8L5 10.8Q5 7.2 8.4 7.2Q11.8 7.2 11.8 10.8L11.8 13.2Q11.8 16.8 15.4 16.8Q19 16.8 19 13.2L19 7.4', 2.6, 0.95)],
  mercadopago: [w('sky', O(12, 12, 9.8, 7.2), 0.92), k(ring(12, 12, 9.8, 7.2), 1.1, 0.6), wl('M6 12.6Q8.8 9.4 11.6 11.4L14 13.6', 1.4), wl('M18 12.6Q15.2 9.4 12.8 10.8L10.6 13', 1.4)],

  // ── Las conexiones ──
  notion: [k(R(4.2, 4, 15.8, 16.2, 2.4), 1.5, 0.9), k('M9 16.6L9 7.8L15 16.4L15 7.6', 2.1, 0.92), k('M7.4 16.8L10.4 16.8M7.6 7.8L9.4 7.8M13.6 7.4L16.4 7.4', 1, 0.8)],
  todoist: [tile('red', 0.9, 4.8), wl('M6.2 8.4L9.4 10.4L17.6 6.4', 1.6), wl('M6.2 12.2L9.4 14.2L17.6 10.2', 1.6), wl('M6.2 16L9.4 18L17.6 14', 1.6)],
  // Un presupuesto: la Y de YNAB en blanco sobre su azul; PocketSmith, su P sobre verde azulado.
  ynab: [tile('blue', 0.9), wl(T('Y', 12, 6.4, 11.2, { center: true }), 2)],
  pocketsmith: [tile('teal', 0.9), wl(T('P', 12, 6.4, 11.2, { center: true }), 2)],
  linear: [disc('violet', 0.9, 9.6), wl('M4 13.4L10.6 20', 1.2), wl('M4.6 9.4L14.6 19.4', 1.2), wl('M6.8 6.2L17.8 17.2', 1.2)],
  atlassian: [w('sky', 'M3.6 19.8L8.6 10.6Q11.6 14.6 11.8 19.8Z', 0.92), w('blue', 'M11.6 3.6L20.6 19.8L13.8 19.8Q13.6 11.6 9.2 8Z', 0.92)],
  github: [disc('ink', 0.9, 9.6), f('paper', 'M8 17.4Q5.6 14.8 6.6 11.4Q6 9.4 6.8 7.4Q8.6 7.6 9.8 8.6Q12 8 14.2 8.6Q15.4 7.6 17.2 7.4Q18 9.4 17.4 11.4Q18.4 14.8 16 17.4Q14.6 18.4 14.4 20.8L9.6 20.8Q9.4 18.4 8 17.4Z', 0.96)],
  gitlab: [w('orange', 'M12 20.6L3.2 13.4L5.6 4.8L8.2 11.2L15.8 11.2L18.4 4.8L20.8 13.4Z', 0.95), w('red', 'M12 20.6L8.2 11.2L15.8 11.2Z', 0.75)],
  slack: [c('sky', 'M9.2 4.4L9.2 13.4', 2.8), c('amber', 'M14.8 10.6L14.8 19.6', 2.8), c('green', 'M10.6 9.2L19.6 9.2', 2.8), c('pink', 'M4.4 14.8L13.4 14.8', 2.8)],
  gmail: [c('blue', 'M4.6 18.4L4.6 7.6', 2.5), c('green', 'M19.4 7.6L19.4 18.4', 2.5), c('red', 'M4.8 7L12 12.8L19.2 7', 2.5)],
  gcal: [c('blue', 'M4 20L4 4L20 4', 2.3), c('amber', 'M20 5.6L20 15.6', 2.3), c('green', 'M5.6 20L15.6 20', 2.3), f('red', poly([16.8, 21, 21, 16.8, 21, 21])), k(T('31', 12, 8.6, 7, { center: true }), 1.5, 0.9)],
  gdrive: [c('green', 'M9.4 4.4L3.6 14.8', 3), c('amber', 'M14.2 4.4L20.4 15', 3), c('blue', 'M6.4 19L18.6 19', 3)],
  gdocs: [w('blue', PAGE, 0.9), wl('M8.8 11L15.6 11M8.8 14L15.6 14M8.8 17L13 17', 1.2)],
  gsheets: [w('green', PAGE, 0.9), wl(`${R(8.6, 10.4, 7.2, 7, 0.3)}M8.6 13.9L15.8 13.9M12.2 10.4L12.2 17.4`, 1.1)],
  gslides: [w('amber', PAGE, 0.95), wl(R(8.6, 11, 7.2, 5.2, 0.3), 1.3)],
  gmaps: [w('red', PIN, 0.92), f('white', O(12, 9.6, 2.5))],
  bigquery: [w('sky', poly([12, 2.8, 20, 7.4, 20, 16.6, 12, 21.2, 4, 16.6, 4, 7.4]), 0.92), wl(ring(11.4, 11.4, 3.4), 1.6), wl('M14 14L17 17', 1.8)],
  dropbox: [
    [7.6, 6.4],
    [16.4, 6.4],
    [7.6, 12],
    [16.4, 12],
    [12, 17.8],
  ].map(([x, y]) => w('blue', poly([x! - 4.2, y!, x!, y! - 2.7, x! + 4.2, y!, x!, y! + 2.7]), 0.92)),
  box: [c('blue', T('box', 12, 5.6, 10, { center: true }), 2.1, 0.95)],
  stripe: [tile('violet', 0.92), wl(T('S', 12, 6.4, 11.2, { center: true, slant: 0.08 }), 2.1)],
  square: [k(R(4, 4, 16, 16, 3.8), 2.3, 0.92), k(R(9.2, 9.2, 5.6, 5.6, 0.8), 1.7, 0.92)],
  shopify: [w('green', 'M6 7.6L17 6.6L19.4 20L5 20.6Z', 0.92), c('green', 'M9 9Q9 3.8 12 3.8Q14.4 3.8 14.6 8', 1.4), wl(T('S', 12, 9.4, 8.2, { center: true, slant: 0.08 }), 1.6)],
  canva: [w('teal', O(10.4, 11.4, 8.4), 0.85), w('violet', O(14.6, 13.6, 7.2), 0.7), wl('M16 8.6Q14.6 6.4 12 6.6Q7.6 7.2 7.4 12.2Q7.4 17.2 11.6 17.4Q14.4 17.4 16.2 14.8', 1.8)],
  figma: [w('red', R(6.2, 2.8, 5.8, 6, 2.7), 0.92), w('coral', R(12, 2.8, 5.8, 6, 2.7), 0.92), w('violet', R(6.2, 9, 5.8, 6, 2.7), 0.92), w('sky', O(14.9, 12, 3), 0.95), w('green', R(6.2, 15.2, 5.8, 6, 2.8), 0.92)],
  trello: [tile('blue', 0.9, 3.6), f('white', R(6.2, 6.2, 4.6, 11, 1), 0.96), f('white', R(13.2, 6.2, 4.6, 7, 1), 0.96)],
  asana: [w('coral', O(12, 7.4, 3.7), 0.95), w('coral', O(6.6, 16.2, 3.7), 0.95), w('coral', O(17.4, 16.2, 3.7), 0.95)],
  monday: [c('red', 'M4.6 16.4L8 8.6', 3.2, 0.95), c('amber', 'M10.8 16.4L14.2 8.6', 3.2, 1), f('green', O(18.6, 15.6, 2), 1)],
  clickup: [c('pink', 'M6 10.4L12 5L18 10.4', 2.7, 0.95), c('violet', 'M5.4 15.2Q12 21.6 18.6 15.2', 2.7, 0.95)],
  airtable: [w('amber', poly([12, 3.4, 20.8, 7, 12, 10.6, 3.2, 7]), 1), w('sky', poly([3.2, 9, 11, 12.2, 11, 20.6, 3.2, 17]), 0.92), w('coral', poly([13, 12.2, 20.8, 9, 20.8, 17, 13, 20.6]), 0.92)],
  zapier: [c('orange', rays(12, 12, 2.4, 8.8, 8), 2.2, 0.95)],
  outlook: [w('sky', R(9.6, 5.2, 11.6, 13.6, 1.4), 0.85), wl('M10.6 6.6L15.6 11L20.6 6.6', 1.1, 0.9), w('blue', R(2.8, 6.6, 10.6, 10.8, 1.8), 0.95), wl(ring(8.1, 12, 2.6, 3), 1.6)],
  onedrive: [w('sky', CLOUD, 0.92), w('blue', 'M6.6 18.4Q3 18.4 3 15.2Q3 12.4 5.8 12Q9 11.6 11 14L14.6 18.4Z', 0.75)],
  teams: [w('violet', O(18.4, 8.6, 2.4), 0.8), w('violet', R(15.4, 11.6, 5.8, 6.8, 2), 0.7), w('violet', R(3, 6, 12.6, 12.6, 2.4), 0.95), wl(T('T', 9.3, 8.8, 7, { center: true }), 1.7)],
  telegram: [disc('sky', 0.92, 9.6), f('white', 'M5.4 11.8L18.4 6.4L16.2 18L12.4 15.2L10.4 17.2L10 13.6Z', 0.96), c('sky', 'M10 13.6L16 8.8', 0.9, 0.95)],
  proton: [w('violet', R(3, 4.8, 18, 14.6, 3), 0.92), wl('M4.6 8.8L12 14.6L19.4 8.8', 1.6)],
  obsidian: [w('violet', poly([10.4, 2.8, 16.8, 6.4, 19.2, 13.6, 14.4, 21.2, 8.4, 20.2, 4.8, 13.6, 6.6, 7]), 0.92), wl('M10.4 3.4L11.6 11L18.6 13.6M11.6 11L5.4 13.6M11.6 11L14.2 20.6', 0.9, 0.7)],
  cloudflare: [w('orange', 'M3.4 17.8Q3.2 14.6 6.4 14.2Q7 9.4 11.6 9.2Q15.6 9.2 16.6 13L16.2 17.8Z', 0.95), w('amber', 'M17.2 17.8L17.8 13.4Q20.8 13.4 21.2 16.2Q21.2 17.8 20.2 17.8Z', 1)],
  vercel: [w('ink', poly([12, 4.4, 20.8, 19.4, 3.2, 19.4]), 0.92)],
  netlify: [w('teal', poly([12, 3, 21, 12, 12, 21, 3, 12]), 0.92), wl('M8 12L16 12M10 8.4L12 12L14 8.4M10 15.6L12 12L14 15.6', 1.1, 0.9)],
  supabase: [w('green', 'M13.2 2.8L4.4 13.8L11 13.8L10.8 21.2L19.6 10.2L13 10.2Z', 0.95)],
  huggingface: [w('orange', O(5.6, 17.4, 2.7), 0.95), w('orange', O(18.4, 17.4, 2.7), 0.95), w('amber', O(12, 11.4, 8.4), 1), f('dark', O(9, 9.8, 1.15)), f('dark', O(15, 9.8, 1.15)), c('dark', 'M8.6 13.4Q12 17 15.4 13.4', 1.4)],
  hubspot: [c('orange', ring(13.6, 13.8, 4), 2.3, 0.95), c('orange', 'M13.6 9.4L13.6 6M10.2 11.4L6 8M10.8 16.8L8.2 19.4', 1.6, 0.95), f('orange', O(13.6, 4.8, 1.8)), f('orange', O(5.2, 7.2, 1.8)), f('orange', O(7.4, 20.2, 1.4))],
  salesforce: [w('sky', 'M6.6 18.6Q2.8 18 3.2 14.4Q3.4 12 5.6 11.4Q5.4 7.6 8.8 6.6Q11.4 6 13 8Q14.6 6.2 17 7Q19.6 8 19.4 10.8Q21.6 12 21.2 14.8Q20.8 18 17.4 18.2Q15.4 20 12.6 18.8Q9.6 20.4 6.6 18.6Z', 0.95), wl('M7 13.4Q9.4 11.4 12 13.4Q14.6 15.4 17 13.4', 1.2, 0.9)],
  intercom: [tile('blue', 0.9, 4.6), wl('M7.6 9L7.6 13.4M10.6 7.6L10.6 14.4M13.4 7.6L13.4 14.4M16.4 9L16.4 13.4', 1.5), wl('M6.6 16.4Q12 19.8 17.4 16.4', 1.4)],
  homeassistant: [w('sky', 'M12 3L20.8 11.4L20.8 19.4Q20.8 20.8 19.4 20.8L4.6 20.8Q3.2 20.8 3.2 19.4L3.2 11.4Z', 0.95), wl('M12 20L12 10.8M12 16L8.8 13M12 13.8L15.2 11.2', 1.3), f('white', O(12, 9.8, 1.4)), f('white', O(8.2, 12.4, 1.3)), f('white', O(15.8, 10.6, 1.3))],
  brave: [w('orange', 'M12 21Q5.6 17.4 4.6 9.6L6 6.6L5.2 5L8.4 4.4L9.6 3.2L14.4 3.2L15.6 4.4L18.8 5L18 6.6L19.4 9.6Q18.4 17.4 12 21Z', 0.95), wl('M9 9.4L12 10.4L15 9.4M12 10.4L12 14M9.6 14.6L12 16.4L14.4 14.6', 1.1)],

  // ── Los proveedores de IA (y lo que cobran) ──
  openai: [k(knot(4.6, 2.5, 9.6), 1.7, 0.92)],
  chatgpt: [tile('teal', 0.92, 4.8), wl(knot(3.8, 2.1, 8), 1.45)],
  anthropic: [c('orange', SPARK, 2.4, 0.97), c('coral', SPARK, 2.4, 0.62), w('coral', O(12, 12, 2.2), 0.6)],
  gemini: [w('blue', sparkle(12, 12, 9.8, 0.22), 0.92), w('violet', sparkleHalf(12, 12, 9), 0.88)],
  xai: [k(arc(12, 12, 7.6, 165, 468), 2.2), k('M3.6 20.6L15.6 8.6', 2.4, 0.92)],
  deepseek: [w('blue', WHALE, 0.92), w('sky', WHALE_BELLY, 0.8), f('white', O(6.2, 12.4, 1.15), 0.96), wl('M3.4 14.6Q5.2 15.6 7.6 15', 1, 0.8)],
  groq: [w('orange', R(3, 3, 18, 18, 5), 0.6), w('red', R(3.4, 3.4, 17.2, 17.2, 5), 0.62), wl(T('g', 12, 5.2, 11.2, { center: true }), 2.3)],
  venice: [w('red', GONDOLA, 0.95), k('M18.8 8.8Q19.8 6 18.6 3.2Q18.2 2.6 17.6 3', 1.7), k('M19.2 5L21.2 4.6M19.4 7L21.2 6.8', 1.3), c('sky', 'M2.8 20.4Q5.4 19 8 20.4Q10.6 21.8 13.2 20.4Q15.8 19 18.4 20.4', 1.7)],
  openrouter: [
    disc('violet', 0.6, 9.6),
    k('M5.2 12L8.8 12Q11.2 12 12.8 9Q14 6.8 16.4 6.8L17 6.8', 1.9),
    k('M5.2 12L8.8 12Q11.2 12 12.8 15Q14 17.2 16.4 17.2L17 17.2', 1.9),
    k('M14.8 4.8L18 6.8L14.8 8.8', 1.9),
    k('M14.8 15.2L18 17.2L14.8 19.2', 1.9),
  ],
  commandcode: [tile('ink', 0.92, 4.8), pl('M7.2 8.4L11.2 12L7.2 15.6', 2), pl('M12.6 15.6L17 15.6', 2)],
  opencode: [w('ink', R(8.8, 10.6, 6.4, 6.2, 0.3), 0.24), k(R(6.9, 5, 10.2, 14, 0.5), 3, 0.92)],
  ollama: [w('sand', `${LLAMA}Z`, 0.95), k(LLAMA, 1.6), k(O(12, 13.4, 3.4, 2.2), 1.2), f('ink', O(9.3, 9.9, 1)), f('ink', O(14.7, 9.9, 1)), f('ink', O(12, 12.8, 1, 0.68))],
  lmstudio: [tile('violet', 0.9, 4.6), wl('M6.6 8L14.4 8', 1.9), wl('M9.6 12L17.4 12', 1.9), wl('M6.6 16L13 16', 1.9)],
}

// ── Del nombre de un dibujo a sus trazos ──

const drawn = new Map<string, Stroke[]>()

/** Los trazos de un dibujo, ya pasados por la mano. Cada uno se calcula una vez y se guarda. */
export function strokesOf(mark: MarkRef): Stroke[] {
  const key = mark.kind === 'seal' ? `seal:${mark.tone}:${mark.letters}` : `${mark.kind}:${mark.id}`
  let strokes = drawn.get(key)
  if (!strokes) {
    const seed = seedOf(key)
    strokes = draw(mark.kind === 'brand' ? BRAND_ART[mark.id] : mark.kind === 'glyph' ? GLYPHS[mark.id] : mark.kind === 'agent' ? AGENT_ART[mark.id] : sealSpecs(mark.tone, mark.letters, seed), seed)
    // Los sellos salen de nombres de fuera: que nadie pueda llenar la memoria a base de nombres.
    if (drawn.size > 600) drawn.clear()
    drawn.set(key, strokes)
  }
  return strokes
}
