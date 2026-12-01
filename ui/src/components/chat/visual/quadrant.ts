import { fit, textWidth, wrapTwo } from './geometry.ts'
import { plotHeight } from './layout.ts'
import { finite } from './plot.ts'
import type { QuadrantChart, Tone } from './types.ts'

/*
 * A 2×2 matrix laid out on a sheet (chat/plot/Quadrant.tsx): two axes of ink that cross, each with the name of its
 * measure at its end; four fields of faint wash that meet at them, each with its name in a corner; and the points,
 * each with its name beside it. Pure arithmetic: automatic 0–100 or symmetric data domains, a name for every point
 * placed where it touches no other and inside its own point's field (the axes are walls to a name: it goes to the
 * other side of its dot, in two lines, or off on a short line of ink, before it ever crosses one; and it is never
 * written over the crossing), pushed out with a short line of ink back to its point when the place beside it is taken,
 * and left out of the picture when there is no place at all (the light and the table still say it), and `<Explore>`
 * hit-testing.
 */

/** The letters: a point's name, a field's (serif italics) and an axis'. Nothing is smaller than 11 px. */
export const QUAD = { label: 11.5, field: 12.5, axis: 11.5 } as const
/** A point's name is a medium sans, a hair wider than the sans geometry.ts counts; a field's serif italics a hair narrower. */
const WIDE = 1.04
const NARROW = 0.96

export interface PlacedQuadrantPoint {
  i: number
  label: string
  /** The name as it is written (empty when it was left out of the picture), whole or cut, and in the lines it is written in. */
  labelFit: string
  lines: string[]
  detail?: string
  /** Its wash: 0 when it is ink (a dot, or a ring), else 1 sea, 2 light, 3 rose: only the tone she gave. */
  tone: number
  /** She gave it a tone: its blot is loaded. */
  told: boolean
  /** A blot of wash under its dot: only when she gave it a tone (a wash means a tone and nothing else). */
  blot: boolean
  /** A hollow ring of ink round its dot: the size of a point she gave no tone (its radius is `r`). */
  ring: boolean
  /** Its name had no room in its own field and is written across an axis (never over the crossing). */
  crosses: boolean
  xVal: number
  yVal: number
  size?: number
  px: number
  py: number
  r: number
  lx: number
  ly: number
  anchor: 'start' | 'middle' | 'end'
  /** A short line of ink from the dot to its name, when the name stands off from it: x1, y1, x2, y2. */
  leader?: [number, number, number, number]
  quadrant: string
}

/** A name written on the sheet: its baseline and its anchor. */
export interface QuadrantName {
  text: string
  x: number
  y: number
  anchor: 'start' | 'middle' | 'end'
}

export interface QuadrantField {
  x: number
  y: number
  w: number
  h: number
  /** 1 sea (top left), 2 light (top right), 3 rose (bottom left), 4 sand (bottom right). */
  tone: number
  name?: QuadrantName
}

export interface QuadrantLayout {
  W: number
  H: number
  /** The room round the plot: the field's edges are at f.l, W − f.r, f.t and H − f.b. */
  f: { l: number; r: number; t: number; b: number }
  xDomain: [number, number]
  yDomain: [number, number]
  midX: number
  midY: number
  mx: number
  my: number
  x: (v: number) => number
  y: (v: number) => number
  quadrants: [string, string, string, string]
  /** The four fields, top left first. */
  fields: QuadrantField[]
  /** The axes: where each is drawn from and to (the tip is its last point), and its name. */
  axes: { x: { x0: number; x1: number; y: number; name?: QuadrantName }; y: { y0: number; y1: number; x: number; name?: QuadrantName } }
  points: PlacedQuadrantPoint[]
}

const r1 = (v: number) => Math.round(v * 10) / 10

/** Overflow-safe midpoint for any finite [lo, hi], even near ±Number.MAX_VALUE. */
export function safeMid(lo: number, hi: number): number {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return 0
  return lo / 2 + hi / 2
}

/** Overflow-safe min/max over finite numbers; never overflows on extreme coordinates. */
function safeAxis(values: readonly number[], in0100: boolean): { min: number; max: number; mid: number; norm: (v: number) => number } {
  if (in0100 || !values.length) {
    return {
      min: 0,
      max: 100,
      mid: 50,
      norm: (v: number) => Math.max(0, Math.min(1, v / 100)),
    }
  }
  const lo = Math.min(...values)
  const hi = Math.max(...values)
  const mid = safeMid(lo, hi)
  // Scale by 0.125 before subtracting/padding so ±1.79e308 never overflows IEEE-754 doubles to Infinity.
  const S = 0.125
  const sLo = lo * S
  const sHi = hi * S
  const sMid = sLo + (sHi - sLo) / 2
  const sSpan = sHi - sLo
  const sPad = (sSpan || Math.abs(sMid) || 1.25) * 0.14
  const sHalf = Math.max(1e-12, sSpan / 2 + sPad)
  const min = Number.isFinite(lo - (sPad / S)) ? lo - sPad / S : lo
  const max = Number.isFinite(hi + (sPad / S)) ? hi + sPad / S : hi
  return {
    min,
    max,
    mid,
    norm: (v: number) => {
      if (!Number.isFinite(v)) return 0.5
      const u = 0.5 + (v * S - sMid) / (2 * sHalf)
      return Number.isFinite(u) ? Math.max(0, Math.min(1, u)) : 0.5
    },
  }
}

/** The wash a tone she gave means (good sea, warning and accent light, bad rose); 0 when it is none or only neutral. */
function pointTone(tone: Tone | undefined): number {
  if (tone === 'good') return 1
  if (tone === 'warning' || tone === 'accent') return 2
  if (tone === 'bad') return 3
  return 0
}

interface Box {
  x0: number
  y0: number
  x1: number
  y1: number
}

const touches = (a: Box, b: Box, pad = 0) => a.x0 < b.x1 + pad && a.x1 + pad > b.x0 && a.y0 < b.y1 + pad && a.y1 + pad > b.y0

/** Where a name may stand round its point: eight ways out, nearest first, each ring further than the one before. */
const WAYS: [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, -1],
  [0, 1],
  [0.71, -0.71],
  [-0.71, -0.71],
  [0.71, 0.71],
  [-0.71, 0.71],
  [0.92, -0.38],
  [-0.92, -0.38],
  [0.92, 0.38],
  [-0.92, 0.38],
]
const RINGS = [4, 12, 22, 36, 52]
/** How far off an axis a name stays (the axis is a wall to it). */
const AXIS_AIR = 7
/** A name's box is this tall: the letters, their ascenders and descenders, and a hair of air. */
const LH = 13

/** The line of ink from the edge of a dot to its name: to the nearest point of the words, stopping a hair short of the letters. */
function leaderOf(d: { px: number; py: number; r: number }, b: Box): [number, number, number, number] | undefined {
  const [nx, ny] = [Math.max(b.x0, Math.min(d.px, b.x1)), Math.max(b.y0, Math.min(d.py, b.y1))]
  const len = Math.hypot(nx - d.px, ny - d.py)
  if (!(len > d.r + 5)) return undefined
  const [ux, uy] = [(nx - d.px) / len, (ny - d.py) / len]
  return [r1(d.px + ux * (d.r + 1.5)), r1(d.py + uy * (d.r + 1.5)), r1(nx - ux * 2.5), r1(ny - uy * 2.5)]
}

/** Whether that line passes over anything taken (other than the dot it starts at): the other points and names. */
function leaderCrosses(d: { px: number; py: number; r: number }, b: Box, taken: readonly Box[], own: Box): boolean {
  const l = leaderOf(d, b)
  if (!l) return false
  for (let t = 0.2; t <= 0.9; t += 0.1) {
    const [x, y] = [l[0] + (l[2] - l[0]) * t, l[1] + (l[3] - l[1]) * t]
    if (taken.some((o) => o !== own && x > o.x0 && x < o.x1 && y > o.y0 && y < o.y1)) return true
  }
  return false
}

export function layoutQuadrant(c: QuadrantChart, W: number): QuadrantLayout {
  const raw = Array.isArray(c.points) ? c.points.filter((p) => p && typeof p.label === 'string' && finite(p.x) && finite(p.y)) : []
  // A sheet with many points starts taller: there are more names to stand beside their points. And it grows, a little at
  // a time, while a name has still no place: better a taller sheet than a point nobody can name.
  const base = plotHeight(W, 0.64, 210, 320) + Math.round(Math.min(240, Math.max(0, raw.length - 6) * 15))
  const most = Math.max(base, Math.min(600, base + 200))
  let out = build(c, W, base)
  // A name that is left out, cut, or written across an axis still asks for room.
  const wanting = (l: QuadrantLayout) => l.points.some((p, i) => !p.lines.length || p.crosses || (p.lines.some((t) => t.endsWith('…')) && !String(raw[i]?.label).endsWith('…')))
  for (let H = base + 40; H <= most && wanting(out); H += 40) out = build(c, W, H)
  return out
}

function build(c: QuadrantChart, W: number, H: number): QuadrantLayout {
  const raw = Array.isArray(c.points) ? c.points.filter((p) => p && typeof p.label === 'string' && finite(p.x) && finite(p.y)) : []
  const quads: [string, string, string, string] = Array.isArray(c.quadrants) && c.quadrants.length === 4 ? [c.quadrants[0] ?? '', c.quadrants[1] ?? '', c.quadrants[2] ?? '', c.quadrants[3] ?? ''] : ['', '', '', '']
  // The axes' tips and the name of the vertical one go in the margins: the fields start below and inside them.
  const f = { l: 12, r: 20, t: c.yLabel ? 30 : 18, b: 14 }
  const [x0, x1, y0, y1] = [f.l, W - f.r, f.t, H - f.b]
  const plotW = Math.max(80, x1 - x0)
  const plotH = Math.max(80, y1 - y0)

  const in0100 = raw.length > 0 && raw.every((p) => p.x >= 0 && p.x <= 100 && p.y >= 0 && p.y <= 100)
  const ax = safeAxis(
    raw.map((p) => p.x),
    in0100,
  )
  const ay = safeAxis(
    raw.map((p) => p.y),
    in0100,
  )
  const [xMin, xMax, midX] = [ax.min, ax.max, ax.mid]
  const [yMin, yMax, midY] = [ay.min, ay.max, ay.mid]

  const sizes = raw.map((p) => p.size).filter(finite)
  const maxSize = Math.max(1e-9, ...sizes)
  const sized = sizes.length > 0
  /** A dot of ink; with a tone a blot of wash, with a size alone a ring of ink: as wide across as its size's root. */
  const radius = (sz: number | undefined, round: boolean) => {
    if (!round) return 3.8
    if (!finite(sz) || !sizes.length) return sized ? 5 : 6.5
    const ratio = sz <= 0 ? 0 : sz >= maxSize ? 1 : sz / maxSize
    return 5 + 8 * Math.sqrt(Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0)
  }
  const inset = 14
  const innerW = Math.max(10, plotW - inset * 2)
  const innerH = Math.max(10, plotH - inset * 2)
  const x = (v: number) => x0 + inset + ax.norm(v) * innerW
  const y = (v: number) => y1 - inset - ay.norm(v) * innerH
  const mx = r1(x(midX))
  const my = r1(y(midY))

  // The four fields meet at the axes; each has its name in its own corner, in the room its half of the sheet leaves.
  const half = Math.max(40, Math.min(mx - x0, x1 - mx) - 20)
  const fieldName = (text: string, at: Omit<QuadrantName, 'text'>): QuadrantName | undefined => (text ? { text: fit(text, QUAD.field, half), ...at } : undefined)
  const fields: QuadrantField[] = [
    { x: x0, y: y0, w: mx - x0, h: my - y0, tone: 1, name: fieldName(quads[0], { x: r1(x0 + 10), y: r1(y0 + 17), anchor: 'start' }) },
    { x: mx, y: y0, w: x1 - mx, h: my - y0, tone: 2, name: fieldName(quads[1], { x: r1(x1 - 10), y: r1(y0 + 17), anchor: 'end' }) },
    { x: x0, y: my, w: mx - x0, h: y1 - my, tone: 3, name: fieldName(quads[2], { x: r1(x0 + 10), y: r1(y1 - 9), anchor: 'start' }) },
    { x: mx, y: my, w: x1 - mx, h: y1 - my, tone: 4, name: fieldName(quads[3], { x: r1(x1 - 10), y: r1(y1 - 9), anchor: 'end' }) },
  ]
  // The axes: out to a little past the fields, so each ends in the margin with its arrow and its name beside it.
  const axes: QuadrantLayout['axes'] = {
    x: { x0, x1: r1(x1 + 8), y: my },
    y: { y0: r1(c.yLabel ? y0 - 16 : y0 - 8), y1: r1(y1 + 2), x: mx, name: c.yLabel ? { text: fit(c.yLabel, QUAD.axis, Math.max(40, W - mx - 22)), x: r1(mx + 9), y: r1(y0 - 12), anchor: 'start' } : undefined },
  }

  const box = (n: QuadrantName | undefined, size: number, k: number): Box[] => {
    if (!n) return []
    const w = textWidth(n.text, size) * k
    const left = n.anchor === 'start' ? n.x : n.anchor === 'end' ? n.x - w : n.x - w / 2
    return [{ x0: left - 3, y0: n.y - 11, x1: left + w + 3, y1: n.y + 4 }]
  }
  const reserved: Box[] = fields.flatMap((q) => box(q.name, QUAD.field, NARROW))

  const dots = raw.map((p, i) => {
    const told = pointTone(p.tone)
    // A wash means a tone she gave, and nothing else: a size alone is a ring of ink, so no point wears the colour of its field.
    const blot = told !== 0
    const ring = !blot && sized && finite(p.size)
    const quadIx = p.y >= midY ? (p.x < midX ? 0 : 1) : p.x < midX ? 2 : 3
    return {
      i,
      p,
      told,
      blot,
      ring,
      px: r1(x(p.x)),
      py: r1(y(p.y)),
      r: r1(radius(p.size, blot || ring)),
      quadIx,
      tone: told,
    }
  })
  // The name of the horizontal axis is written at its right end, over the line, or under it, or a little further in,
  // wherever no point is.
  if (c.xLabel) {
    const text = fit(c.xLabel, QUAD.axis, Math.max(40, x1 - mx - 14))
    const w = textWidth(text, QUAD.axis) * WIDE
    const at = (y: number, back: number): QuadrantName => ({ text, x: r1(x1 - 4 - back), y: r1(y), anchor: 'end' })
    const clash = (n: QuadrantName) => dots.some((d) => touches({ x0: d.px - d.r - 2, y0: d.py - d.r - 2, x1: d.px + d.r + 2, y1: d.py + d.r + 2 }, { x0: n.x - w - 3, y0: n.y - 11, x1: n.x + 3, y1: n.y + 4 }))
    const spots = [0, 16, 32, 48, 64, 80, 96, 112].flatMap((back) => [at(my - 7, back), at(my + 17, back)]).filter((n) => n.x - w > mx + 6)
    axes.x.name = spots.find((n) => !clash(n)) ?? at(my - 7, 0)
  }
  reserved.push(...box(axes.x.name, QUAD.axis, WIDE))
  const dotBox = (d: (typeof dots)[number]): Box => ({ x0: d.px - d.r - 2, y0: d.py - d.r - 2, x1: d.px + d.r + 2, y1: d.py + d.r + 2 })

  // Each name where it touches nothing: the dots, the other names, the names of the fields and of the axis. The points
  // with the most neighbours choose first, so an isolated one never takes the only place a crowded one had.
  const crowd = (d: (typeof dots)[number]) => dots.filter((o) => o !== d && Math.hypot(o.px - d.px, o.py - d.py) < 80).length
  const order = dots.map((d) => d).sort((a, b) => crowd(b) - crowd(a) || b.p.label.length - a.p.label.length || a.i - b.i)
  const sheet: Box = { x0: x0 + 2, y0: y0 + 2, x1: x1 - 2, y1: y1 - 2 }
  // The axes are walls: a name stays in its own point's field, a hair off them, so no name reads as belonging to the next
  // field. Only when its field has no room at all may it cross one, and the crossing itself is never written over.
  const field = (q: number): Box => ({ x0: q % 2 === 0 ? sheet.x0 : mx + AXIS_AIR, x1: q % 2 === 0 ? mx - AXIS_AIR : sheet.x1, y0: q < 2 ? sheet.y0 : my + AXIS_AIR, y1: q < 2 ? my - AXIS_AIR : sheet.y1 })
  const crossing: Box = { x0: mx - 12, y0: my - 12, x1: mx + 12, y1: my + 12 }
  const within = (b: Box, f: Box) => b.x0 >= f.x0 - 0.01 && b.x1 <= f.x1 + 0.01 && b.y0 >= f.y0 - 0.01 && b.y1 <= f.y1 + 0.01
  const taken: Box[] = [...reserved, ...dots.map(dotBox)]
  /** Where each point's own box is in `taken`: a line of ink starts inside it. */
  const ownAt = (d: (typeof dots)[number]) => taken[reserved.length + d.i]!
  type Placed = { lines: string[]; lx: number; ly: number; anchor: 'start' | 'middle' | 'end'; leader?: [number, number, number, number]; crosses: boolean }
  const placedAt = new Map<number, Placed>()
  /** The cheapest place for a point's name in `bounds`: every way a name can be written (whole on a line, in two lines, or cut) and everywhere round its point, nearer first. */
  const search = (d: (typeof dots)[number], bounds: Box, across: boolean): { cost: number; box: Box; ring: number; way: [number, number]; lines: string[] } | undefined => {
    const room = Math.max(64, Math.min(150, plotW * 0.44))
    const whole = (lines: string[]) => !lines.some((l) => l.endsWith('…'))
    const size = QUAD.label * WIDE
    const tries = [
      { lines: [d.p.label], cost: 0 },
      { lines: wrapTwo(d.p.label, size, 112), cost: 14 },
      { lines: wrapTwo(d.p.label, size, 84), cost: 34 },
      { lines: wrapTwo(d.p.label, size, 84), cost: 70 },
      { lines: [fit(d.p.label, QUAD.label, 60)], cost: 100 },
    ].filter((t) => (t.cost === 0 ? textWidth(t.lines[0]!, QUAD.label) * WIDE <= room : true) && (t.cost >= 70 || whole(t.lines)))
    let best: { cost: number; box: Box; ring: number; way: [number, number]; lines: string[] } | undefined
    for (const t of tries) {
      const lw = Math.max(...t.lines.map((l) => textWidth(l, QUAD.label) * WIDE))
      const lh = LH + (t.lines.length - 1) * LH
      for (let ring = 0; ring < RINGS.length; ring++) {
        for (let k = 0; k < WAYS.length; k++) {
          const [dx, dy] = WAYS[k]!
          const g = RINGS[ring]!
          const [qx, qy] = [d.px + dx * (d.r + g), d.py + dy * (d.r + g)]
          let bx0 = dx > 0.3 ? qx : dx < -0.3 ? qx - lw : qx - lw / 2
          let by0 = dy < -0.3 ? qy - lh : dy > 0.3 ? qy : qy - lh / 2
          // A name over or under its point may slide along the edge of its room, so a point near it still has one.
          const [sx, sy] = [Math.max(bounds.x0, Math.min(bx0, bounds.x1 - lw)), Math.max(bounds.y0, Math.min(by0, bounds.y1 - lh))]
          const slid = (sx !== bx0 ? 1 : 0) + (sy !== by0 ? 1 : 0)
          if (slid && ((dx !== 0 && sx !== bx0) || (dy !== 0 && sy !== by0))) continue
          ;[bx0, by0] = [sx, sy]
          const b: Box = { x0: bx0, y0: by0, x1: bx0 + lw, y1: by0 + lh }
          if (b.x0 < bounds.x0 - 0.01 || b.x1 > bounds.x1 + 0.01 || b.y0 < bounds.y0 - 0.01 || b.y1 > bounds.y1 + 0.01) continue
          if (taken.some((o) => touches(b, o, 0.5))) continue
          // Across an axis (only when the field has no room): the name has its paper edge, but it is the last resort; and never over the crossing.
          const over = (b.y0 < my && b.y1 > my) || (b.x0 < mx && b.x1 > mx)
          if ((over && !across) || touches(b, crossing)) continue
          // A line of ink that crosses another point or name is worse than one that does not.
          const crossed = ring > 0 && leaderCrosses(d, b, taken, ownAt(d)) ? 25 : 0
          const cost = t.cost + ring * 40 + k * 3 + (over ? 60 : 0) + slid * 6 + crossed
          if (!best || cost < best.cost) best = { cost, box: b, ring, way: [dx, dy], lines: t.lines }
        }
      }
    }
    return best
  }
  const settle = (d: (typeof dots)[number], best: NonNullable<ReturnType<typeof search>>) => {
    const b = best.box
    const anchor = best.way[0] > 0.3 ? 'start' : best.way[0] < -0.3 ? 'end' : 'middle'
    const leader = best.ring > 0 ? leaderOf(d, b) : undefined
    placedAt.set(d.i, { lines: best.lines, lx: r1(anchor === 'start' ? b.x0 : anchor === 'end' ? b.x1 : (b.x0 + b.x1) / 2), ly: r1(b.y0 + 10), anchor, leader, crosses: !within(b, field(d.quadIx)) })
    taken.push(b)
  }
  // First every name inside its own field; then, for those whose field had no room, wherever the sheet has some.
  for (const d of order) {
    const best = search(d, field(d.quadIx), false)
    if (best) settle(d, best)
  }
  for (const d of order) {
    if (placedAt.has(d.i)) continue
    const best = search(d, sheet, true)
    if (best) settle(d, best)
  }

  const points: PlacedQuadrantPoint[] = dots.map((d) => {
    const at = placedAt.get(d.i)
    return {
      i: d.i,
      label: d.p.label,
      labelFit: at ? at.lines.join(' ') : '',
      lines: at?.lines ?? [],
      detail: d.p.detail,
      tone: d.tone,
      told: d.told !== 0,
      blot: d.blot,
      ring: d.ring,
      crosses: at?.crosses ?? false,
      xVal: d.p.x,
      yVal: d.p.y,
      size: d.p.size,
      px: d.px,
      py: d.py,
      r: d.r,
      lx: at?.lx ?? d.px,
      ly: at?.ly ?? d.py,
      anchor: at?.anchor ?? 'middle',
      leader: at?.leader,
      quadrant: quads[d.quadIx] ?? '',
    }
  })

  return { W, H, f, xDomain: [xMin, xMax], yDomain: [yMin, yMax], midX, midY, mx, my, x, y, quadrants: quads, fields, axes, points }
}
